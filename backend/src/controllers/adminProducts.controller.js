import mongoose from 'mongoose';
import Product from '../models/Product.js';
import Vendor from '../models/Vendor.js';
import logger from '../utils/logger.js';
import { writeAudit } from '../utils/sellerSettlement.util.js';
import {
  parseVariantsInput,
  assertProductMrp,
  VariantError,
  syncProductFromVariants,
} from '../utils/productVariant.util.js';

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeBusinessType = (raw) => {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'manufacturer') return 'Manufacturer';
  if (val === 'wholesaler') return 'Wholesaler';
  if (val === 'distributor') return 'Distributor';
  return 'Retailer';
};

const isPastExpiryDate = (raw) => {
  if (!raw) return false;
  const str = String(raw).trim();
  if (!str) return false;
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const parsed = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(str);
  if (Number.isNaN(parsed.getTime())) return false;
  parsed.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return parsed < today;
};

const parseBool = (v, fallback) => {
  if (v === undefined || v === null || v === '') return fallback;
  return v === true || v === 'true' || v === '1' || v === 1;
};

const parseNonNegNum = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const VENDOR_POPULATE_FIELDS =
  'storeName ownerName phone email zeebacId businessType retailerSubtype shopType category status applicationStatus storeLogo address';

// GET /api/admin/products
export const getAdminProducts = async (req, res) => {
  try {
    const {
      search = '',
      businessType = '',
      vendorId = '',
      category = '',
      status = '',
      page = 1,
      limit = 20,
    } = req.query;

    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

    // Fetch all vendors once (small set) for businessType filtering, vendor filter dropdown, and stats.
    const allVendors = await Vendor.find({})
      .select('storeName ownerName zeebacId phone businessType status')
      .sort({ storeName: 1 })
      .lean();

    const vendorTypeMap = new Map();
    const vendorsByType = {
      Manufacturer: [],
      Wholesaler: [],
      Distributor: [],
      Retailer: [],
    };
    for (const v of allVendors) {
      const bType = normalizeBusinessType(v.businessType);
      vendorTypeMap.set(String(v._id), bType);
      vendorsByType[bType].push(v._id);
    }

    const query = {};
    const normalizedType = String(businessType || '').trim();
    if (normalizedType && normalizedType.toUpperCase() !== 'ALL') {
      const canonical = normalizeBusinessType(normalizedType);
      const matchingIds = vendorsByType[canonical] || [];
      query.vendorId = { $in: matchingIds };
    }

    if (vendorId && vendorId !== 'ALL' && mongoose.Types.ObjectId.isValid(vendorId)) {
      const vid = new mongoose.Types.ObjectId(vendorId);
      if (query.vendorId?.$in) {
        const allowed = new Set(query.vendorId.$in.map(String));
        query.vendorId = allowed.has(String(vid)) ? vid : { $in: [] };
      } else {
        query.vendorId = vid;
      }
    }

    if (category && category !== 'ALL') {
      query.category = category;
    }

    const normStatus = String(status || '').trim().toLowerCase();
    if (normStatus === 'active') query.isActive = true;
    else if (normStatus === 'inactive') query.isActive = false;
    else if (normStatus === 'out_of_stock') query.stock = { $lte: 0 };
    else if (normStatus === 'low_stock') query.stock = { $gt: 0, $lte: 10 };

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const rx = new RegExp(escapeRegex(trimmedSearch), 'i');
      const matchedVendorIds = allVendors
        .filter(
          (v) =>
            rx.test(v.storeName || '') ||
            rx.test(v.ownerName || '') ||
            rx.test(v.zeebacId || '') ||
            rx.test(v.phone || '')
        )
        .map((v) => v._id);

      const orClause = [
        { name: rx },
        { productId: rx },
        { sku: rx },
        { barcode: rx },
        { brand: rx },
        { category: rx },
        { batchNumber: rx },
      ];
      if (matchedVendorIds.length > 0) {
        orClause.push({ vendorId: { $in: matchedVendorIds } });
      }
      query.$or = orClause;
    }

    const [products, total, allStatsRows, categories] = await Promise.all([
      Product.find(query)
        .populate('vendorId', VENDOR_POPULATE_FIELDS)
        .sort({ createdAt: -1 })
        .skip((parsedPage - 1) * parsedLimit)
        .limit(parsedLimit),
      Product.countDocuments(query),
      Product.find({}).select('vendorId isActive stock').lean(),
      Product.distinct('category'),
    ]);

    const stats = {
      total: allStatsRows.length,
      active: 0,
      inactive: 0,
      outOfStock: 0,
      lowStock: 0,
      byBusinessType: {
        Retailer: 0,
        Manufacturer: 0,
        Wholesaler: 0,
        Distributor: 0,
      },
    };
    for (const row of allStatsRows) {
      if (row.isActive === false) stats.inactive += 1;
      else stats.active += 1;
      const stockNum = Number(row.stock) || 0;
      if (stockNum <= 0) stats.outOfStock += 1;
      else if (stockNum <= 10) stats.lowStock += 1;
      const bType = vendorTypeMap.get(String(row.vendorId)) || 'Retailer';
      stats.byBusinessType[bType] = (stats.byBusinessType[bType] || 0) + 1;
    }

    const formatted = products.map((p) => {
      const obj = p.toObject({ getters: true });
      if (obj.vendorId && typeof obj.vendorId === 'object') {
        obj.vendor = {
          ...obj.vendorId,
          normalizedBusinessType: normalizeBusinessType(obj.vendorId.businessType),
        };
      } else {
        obj.vendor = null;
      }
      return obj;
    });

    return res.status(200).json({
      success: true,
      data: formatted,
      meta: {
        total,
        page: parsedPage,
        limit: parsedLimit,
        totalPages: Math.ceil(total / parsedLimit) || 1,
      },
      stats,
      filters: {
        categories: categories.filter(Boolean).sort((a, b) => a.localeCompare(b)),
        vendors: allVendors.map((v) => ({
          _id: v._id,
          storeName: v.storeName || v.ownerName || 'Unnamed Store',
          zeebacId: v.zeebacId,
          businessType: normalizeBusinessType(v.businessType),
        })),
      },
    });
  } catch (error) {
    logger.error(`Error in getAdminProducts: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to load products' });
  }
};

// GET /api/admin/products/:id
export const getAdminProductById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }
    const product = await Product.findById(id).populate('vendorId', VENDOR_POPULATE_FIELDS);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const obj = product.toObject({ getters: true });
    if (obj.vendorId && typeof obj.vendorId === 'object') {
      obj.vendor = {
        ...obj.vendorId,
        normalizedBusinessType: normalizeBusinessType(obj.vendorId.businessType),
      };
    }
    return res.status(200).json({ success: true, data: obj });
  } catch (error) {
    logger.error(`Error in getAdminProductById: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to load product details' });
  }
};

// PATCH /api/admin/products/:id
export const updateAdminProduct = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }
    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const updates = req.body || {};
    const before = {
      name: product.name,
      price: product.price,
      mrp: product.mrp,
      stock: product.stock,
      isActive: product.isActive,
      category: product.category,
      cashbackPercentage: product.cashbackPercentage,
    };

    if (updates.name !== undefined) {
      const trimmed = String(updates.name).trim();
      if (!trimmed) return res.status(400).json({ success: false, message: 'Product name cannot be empty' });
      product.name = trimmed;
    }
    if (updates.description !== undefined) product.description = String(updates.description);
    if (updates.category !== undefined) product.category = String(updates.category).trim() || 'General';
    if (updates.brand !== undefined) product.brand = String(updates.brand).trim();
    if (updates.sku !== undefined) product.sku = String(updates.sku).trim();
    if (updates.barcode !== undefined) product.barcode = String(updates.barcode).trim();
    if (updates.productId !== undefined) product.productId = String(updates.productId).trim();
    if (updates.unit !== undefined) product.unit = String(updates.unit).trim() || 'Pcs';
    if (updates.batchNumber !== undefined) product.batchNumber = String(updates.batchNumber).trim();
    if (updates.isActive !== undefined) product.isActive = parseBool(updates.isActive, product.isActive);
    if (updates.isHighlight !== undefined) product.isHighlight = parseBool(updates.isHighlight, product.isHighlight);

    if (updates.expiryDate !== undefined) {
      const nextExp = String(updates.expiryDate || '').trim();
      const prevExp = String(product.expiryDate || '').trim().split('T')[0];
      if (nextExp && nextExp.split('T')[0] !== prevExp && isPastExpiryDate(nextExp)) {
        return res.status(400).json({ success: false, message: 'Expiry date cannot be in the past.' });
      }
      product.expiryDate = nextExp;
    }

    if (updates.cashbackPercentage !== undefined) {
      const rate = Math.max(0, Math.min(100, Number(updates.cashbackPercentage) || 0));
      product.cashbackPercentage = rate;
      if (!product.branding) product.branding = {};
      product.branding.cashbackPercentage = rate;
    }

    // Variants handling (reuses the same validator/normalizer as vendor updates)
    let hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
    if (updates.variants !== undefined) {
      let parsedVariants;
      try {
        parsedVariants = parseVariantsInput(updates.variants, { existing: product.variants });
      } catch (err) {
        if (err instanceof VariantError) {
          return res.status(err.status || 400).json({ success: false, message: err.message });
        }
        throw err;
      }
      if (parsedVariants !== null) {
        product.variants = parsedVariants;
        hasVariants = parsedVariants.length > 0;
      }
    }

    if (updates.price !== undefined && !hasVariants) {
      const p = Number(updates.price);
      if (!Number.isFinite(p) || p < 0) return res.status(400).json({ success: false, message: 'Invalid price' });
      product.price = p;
    }
    if (updates.mrp !== undefined && !hasVariants) {
      const m = updates.mrp === '' || updates.mrp === null ? null : Number(updates.mrp);
      product.mrp = Number.isFinite(m) && m >= 0 ? m : undefined;
    }
    if (updates.wholesalePrice !== undefined) {
      const wp = updates.wholesalePrice === '' || updates.wholesalePrice === null ? undefined : Number(updates.wholesalePrice);
      product.wholesalePrice = wp !== undefined && Number.isFinite(wp) && wp >= 0 ? wp : undefined;
    }
    if (updates.discountPrice !== undefined) {
      const dp = updates.discountPrice === '' || updates.discountPrice === null ? undefined : Number(updates.discountPrice);
      product.discountPrice = dp !== undefined && Number.isFinite(dp) && dp >= 0 ? dp : undefined;
    }
    if (updates.stock !== undefined && !hasVariants) {
      const s = Number(updates.stock);
      if (!Number.isFinite(s) || s < 0) return res.status(400).json({ success: false, message: 'Invalid stock' });
      product.stock = s;
    }

    if (hasVariants) {
      syncProductFromVariants(product);
    }

    try {
      assertProductMrp(product.price, product.mrp);
    } catch (err) {
      if (err instanceof VariantError) {
        return res.status(err.status || 400).json({ success: false, message: err.message });
      }
      return res.status(400).json({ success: false, message: err.message });
    }

    // Taxation fields
    if (updates.taxation && typeof updates.taxation === 'object') {
      const existingTax = product.taxation?.toObject?.() || product.taxation || {};
      const nextApplicable = parseBool(updates.taxation.gstApplicable, existingTax.gstApplicable !== false);
      const nextMode = (updates.taxation.gstMode ?? existingTax.gstMode) === 'FLAT' ? 'FLAT' : 'PERCENTAGE';
      const nextType = (updates.taxation.taxType ?? existingTax.taxType) === 'IGST' ? 'IGST' : 'CGST_SGST';
      product.taxation = {
        gstApplicable: nextApplicable,
        hsnCode: String(updates.taxation.hsnCode ?? existingTax.hsnCode ?? '').trim().toUpperCase(),
        gstMode: nextMode,
        flatTaxAmount: nextMode === 'FLAT' ? parseNonNegNum(updates.taxation.flatTaxAmount, parseNonNegNum(existingTax.flatTaxAmount)) : 0,
        priceIncludesGst: parseBool(updates.taxation.priceIncludesGst, Boolean(existingTax.priceIncludesGst)),
        taxType: nextType,
        cessPercentage: parseNonNegNum(updates.taxation.cessPercentage, parseNonNegNum(existingTax.cessPercentage)),
      };
      const rawRate = updates.gst !== undefined ? parseNonNegNum(updates.gst) : parseNonNegNum(product.gst);
      product.gst = !nextApplicable || nextMode === 'FLAT' ? 0 : rawRate;
    } else if (updates.gst !== undefined) {
      product.gst = parseNonNegNum(updates.gst, 0);
    }

    // Return policy fields
    if (updates.returnPolicy && typeof updates.returnPolicy === 'object') {
      const existingRp = product.returnPolicy?.toObject?.() || product.returnPolicy || {};
      const isReturnable = parseBool(updates.returnPolicy.isReturnable, existingRp.isReturnable !== false);
      const days = Number(updates.returnPolicy.returnWindowDays ?? existingRp.returnWindowDays);
      product.returnPolicy = {
        isReturnable,
        returnWindowDays: isReturnable && Number.isFinite(days) && days >= 0 ? Math.min(90, days) : null,
        policyNote: String(updates.returnPolicy.policyNote ?? existingRp.policyNote ?? '').trim().slice(0, 300),
      };
    }

    // Warehouse location (optional)
    if (updates.warehouseLocation && typeof updates.warehouseLocation === 'object') {
      const existingLoc = product.warehouseLocation?.toObject?.() || product.warehouseLocation || {};
      product.warehouseLocation = {
        zone: String(updates.warehouseLocation.zone ?? existingLoc.zone ?? '').trim(),
        rack: String(updates.warehouseLocation.rack ?? existingLoc.rack ?? '').trim(),
        shelf: String(updates.warehouseLocation.shelf ?? existingLoc.shelf ?? '').trim(),
        bin: String(updates.warehouseLocation.bin ?? existingLoc.bin ?? '').trim(),
        binCode: String(updates.warehouseLocation.binCode ?? existingLoc.binCode ?? '').trim().toUpperCase(),
      };
    }

    await product.save();
    await product.populate('vendorId', VENDOR_POPULATE_FIELDS);

    await writeAudit(req, {
      action: 'PRODUCT_UPDATED',
      entityType: 'Product',
      entityId: product._id,
      vendorId: product.vendorId?._id || product.vendorId,
      before,
      after: {
        name: product.name,
        price: product.price,
        mrp: product.mrp,
        stock: product.stock,
        isActive: product.isActive,
        category: product.category,
        cashbackPercentage: product.cashbackPercentage,
      },
      meta: { name: product.name, ...(req.auditMeta || {}) },
    });

    const obj = product.toObject({ getters: true });
    if (obj.vendorId && typeof obj.vendorId === 'object') {
      obj.vendor = {
        ...obj.vendorId,
        normalizedBusinessType: normalizeBusinessType(obj.vendorId.businessType),
      };
    }

    return res.status(200).json({
      success: true,
      message: 'Product updated successfully',
      data: obj,
    });
  } catch (error) {
    logger.error(`Error in updateAdminProduct: ${error.message}`);
    if (error.name === 'ValidationError') {
      const firstMsg = Object.values(error.errors || {})[0]?.message || error.message;
      return res.status(400).json({ success: false, message: firstMsg });
    }
    return res.status(500).json({ success: false, message: error.message || 'Failed to update product' });
  }
};

// PATCH /api/admin/products/:id/toggle
export const toggleAdminProductStatus = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }
    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const before = product.isActive;
    product.isActive = !before;
    await product.save();

    await writeAudit(req, {
      action: 'PRODUCT_STATUS_CHANGED',
      entityType: 'Product',
      entityId: product._id,
      vendorId: product.vendorId,
      before: { isActive: before },
      after: { isActive: product.isActive },
      meta: { name: product.name, ...(req.auditMeta || {}) },
    });

    return res.status(200).json({
      success: true,
      message: `Product ${product.isActive ? 'activated' : 'deactivated'}`,
      data: { _id: product._id, isActive: product.isActive },
    });
  } catch (error) {
    logger.error(`Error in toggleAdminProductStatus: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to toggle product status' });
  }
};
