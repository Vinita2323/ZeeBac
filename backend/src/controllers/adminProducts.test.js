import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import {
  getAdminProducts,
  getAdminProductById,
  updateAdminProduct,
  toggleAdminProductStatus,
} from './adminProducts.controller.js';

beforeAll(async () => {
  await connectTestDb();
}, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  await clearCollections();
  vi.restoreAllMocks();
});

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

const adminId = new mongoose.Types.ObjectId();
const adminReq = (over = {}) => ({
  user: { id: String(adminId), role: 'admin', name: 'Test Admin' },
  params: {},
  body: {},
  query: {},
  ip: '127.0.0.1',
  ...over,
});

const createVendor = (over = {}) =>
  Vendor.create({
    zeebacId: `ZV${Math.floor(10000 + Math.random() * 89999)}`,
    storeName: 'Default Store',
    ownerName: 'Owner',
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    businessType: 'Retailer',
    status: 'Verified',
    applicationStatus: 'APPROVED',
    ...over,
  });

const futureDate = (days = 30) => {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().split('T')[0];
};

const pastDate = (days = 10) => {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().split('T')[0];
};

describe('adminProducts.controller', () => {
  it('lists products from all vendor types including suspended/unverified vendors and inactive products', async () => {
    const retailer = await createVendor({ storeName: 'City Mart', businessType: 'Retailer', status: 'Verified' });
    const mfg = await createVendor({ storeName: 'Apex Factory', businessType: 'Manufacturer', status: 'Pending', applicationStatus: 'PENDING_REVIEW' });
    const wholesaler = await createVendor({ storeName: 'Bulk Hub', businessType: 'Wholesaler', status: 'Suspended' });
    const distributor = await createVendor({ storeName: 'Fast Dist', businessType: 'Distributor', status: 'Verified' });

    await Product.create([
      { vendorId: retailer._id, name: 'Retail Tea', price: 100, mrp: 120, category: 'Grocery', stock: 5, isActive: true },
      { vendorId: mfg._id, name: 'Steel Rod', price: 500, mrp: 600, category: 'Industrial', stock: 50, isActive: true },
      { vendorId: wholesaler._id, name: 'Bulk Rice', price: 1200, mrp: 1500, category: 'Grocery', stock: 0, isActive: false },
      { vendorId: distributor._id, name: 'Carton Oil', price: 900, mrp: 1000, category: 'FMCG', stock: 25, isActive: true },
    ]);

    const resAll = makeRes();
    await getAdminProducts(adminReq(), resAll);
    expect(resAll.status).toHaveBeenCalledWith(200);
    const bodyAll = resAll.json.mock.calls[0][0];
    expect(bodyAll.data).toHaveLength(4);
    expect(bodyAll.stats.total).toBe(4);
    expect(bodyAll.stats.active).toBe(3);
    expect(bodyAll.stats.inactive).toBe(1);
    expect(bodyAll.stats.outOfStock).toBe(1);
    expect(bodyAll.stats.lowStock).toBe(1);
    expect(bodyAll.stats.byBusinessType).toEqual({
      Retailer: 1,
      Manufacturer: 1,
      Wholesaler: 1,
      Distributor: 1,
    });

    // Filter by businessType = Manufacturer
    const resMfg = makeRes();
    await getAdminProducts(adminReq({ query: { businessType: 'Manufacturer' } }), resMfg);
    expect(resMfg.json.mock.calls[0][0].data.map((p) => p.name)).toEqual(['Steel Rod']);

    // Filter by vendor storeName search
    const resSearch = makeRes();
    await getAdminProducts(adminReq({ query: { search: 'Bulk Hub' } }), resSearch);
    expect(resSearch.json.mock.calls[0][0].data.map((p) => p.name)).toEqual(['Bulk Rice']);

    // Filter by vendorId + category + status
    const resCombo = makeRes();
    await getAdminProducts(
      adminReq({ query: { vendorId: String(retailer._id), category: 'Grocery', status: 'low_stock' } }),
      resCombo
    );
    expect(resCombo.json.mock.calls[0][0].data.map((p) => p.name)).toEqual(['Retail Tea']);
  });

  it('fetches full product detail by id and handles invalid/missing IDs', async () => {
    const vendor = await createVendor({ storeName: 'Alpha Goods', businessType: 'Distributor' });
    const product = await Product.create({
      vendorId: vendor._id,
      name: 'Alpha Widget',
      price: 250,
      mrp: 300,
      sku: 'AW-001',
      barcode: '123456789',
      category: 'Hardware',
      stock: 15,
    });

    const resOk = makeRes();
    await getAdminProductById(adminReq({ params: { id: String(product._id) } }), resOk);
    expect(resOk.status).toHaveBeenCalledWith(200);
    const data = resOk.json.mock.calls[0][0].data;
    expect(data.name).toBe('Alpha Widget');
    expect(data.vendor.storeName).toBe('Alpha Goods');
    expect(data.vendor.normalizedBusinessType).toBe('Distributor');

    const resBad = makeRes();
    await getAdminProductById(adminReq({ params: { id: 'not-an-id' } }), resBad);
    expect(resBad.status).toHaveBeenCalledWith(400);

    const resMiss = makeRes();
    await getAdminProductById(adminReq({ params: { id: String(new mongoose.Types.ObjectId()) } }), resMiss);
    expect(resMiss.status).toHaveBeenCalledWith(404);
  });

  it('updates product fields, variants, taxation, returnPolicy and writes audit log', async () => {
    const vendor = await createVendor({ storeName: 'Nova Foods', businessType: 'Retailer' });
    const existingExpiry = pastDate(5);
    const product = await Product.create({
      vendorId: vendor._id,
      name: 'Old Name',
      price: 100,
      mrp: 120,
      stock: 10,
      expiryDate: existingExpiry,
      variants: [
        { label: '500 g', price: 100, mrp: 120, stock: 10, isActive: true },
      ],
    });
    const origVariantId = String(product.variants[0]._id);

    // Untouched existing past expiry should NOT block editing other fields
    const resUpdate = makeRes();
    await updateAdminProduct(
      adminReq({
        params: { id: String(product._id) },
        body: {
          name: 'Updated Name',
          category: 'Organic',
          expiryDate: existingExpiry,
          cashbackPercentage: 8,
          isHighlight: true,
          variants: [
            { _id: origVariantId, label: '500 g', price: 110, mrp: 140, stock: 12, isActive: true },
            { label: '1 kg', price: 200, mrp: 250, stock: 8, isActive: true },
            { label: '2 kg', price: 380, mrp: 450, stock: 5, isActive: false },
          ],
          gst: 12,
          taxation: { gstApplicable: true, hsnCode: '0902', gstMode: 'PERCENTAGE', taxType: 'CGST_SGST', priceIncludesGst: true },
          returnPolicy: { isReturnable: true, returnWindowDays: 7, policyNote: 'Sealed pack only' },
          warehouseLocation: { zone: 'A', rack: 'R2', shelf: 'S1', bin: 'B4', binCode: 'a-r2-s1-b4' },
        },
      }),
      resUpdate
    );

    expect(resUpdate.status).toHaveBeenCalledWith(200);
    const updated = resUpdate.json.mock.calls[0][0].data;
    expect(updated.name).toBe('Updated Name');
    expect(updated.category).toBe('Organic');
    expect(updated.cashbackPercentage).toBe(8);
    expect(updated.isHighlight).toBe(true);
    // Synced from active variants only (12 + 8 = 20, cheapest = 110 / mrp 140)
    expect(updated.price).toBe(110);
    expect(updated.mrp).toBe(140);
    expect(updated.stock).toBe(20);
    expect(String(updated.variants[0]._id)).toBe(origVariantId);
    expect(updated.taxation.hsnCode).toBe('0902');
    expect(updated.gst).toBe(12);
    expect(updated.returnPolicy.returnWindowDays).toBe(7);
    expect(updated.warehouseLocation.binCode).toBe('A-R2-S1-B4');

    const audit = await AdminAuditLog.findOne({ action: 'PRODUCT_UPDATED', entityId: product._id });
    expect(audit).toBeTruthy();
    expect(audit.before.name).toBe('Old Name');
    expect(audit.after.name).toBe('Updated Name');

    // Reject changing expiry date to a different past date
    const resPastExp = makeRes();
    await updateAdminProduct(
      adminReq({
        params: { id: String(product._id) },
        body: { expiryDate: pastDate(2) },
      }),
      resPastExp
    );
    expect(resPastExp.status).toHaveBeenCalledWith(400);
    expect(resPastExp.json.mock.calls[0][0].message).toMatch(/past/i);

    // Accept future expiry date
    const nextExp = futureDate(60);
    const resFutureExp = makeRes();
    await updateAdminProduct(
      adminReq({
        params: { id: String(product._id) },
        body: { expiryDate: nextExp },
      }),
      resFutureExp
    );
    expect(resFutureExp.status).toHaveBeenCalledWith(200);
    expect(resFutureExp.json.mock.calls[0][0].data.expiryDate).toBe(nextExp);

    // Reject MRP < price on non-variant product
    const simple = await Product.create({ vendorId: vendor._id, name: 'Simple', price: 100, mrp: 120, stock: 5 });
    const resBadMrp = makeRes();
    await updateAdminProduct(
      adminReq({
        params: { id: String(simple._id) },
        body: { price: 150, mrp: 120 },
      }),
      resBadMrp
    );
    expect(resBadMrp.status).toHaveBeenCalledWith(400);
    expect(resBadMrp.json.mock.calls[0][0].message).toMatch(/MRP/i);
  });

  it('toggles product active status and writes audit log', async () => {
    const vendor = await createVendor({ storeName: 'Quick Shop', businessType: 'Wholesaler' });
    const product = await Product.create({ vendorId: vendor._id, name: 'Item X', price: 50, mrp: 60, stock: 10, isActive: true });

    const resOff = makeRes();
    await toggleAdminProductStatus(adminReq({ params: { id: String(product._id) } }), resOff);
    expect(resOff.status).toHaveBeenCalledWith(200);
    expect(resOff.json.mock.calls[0][0].data.isActive).toBe(false);

    const audit = await AdminAuditLog.findOne({ action: 'PRODUCT_STATUS_CHANGED', entityId: product._id });
    expect(audit).toBeTruthy();
    expect(audit.before.isActive).toBe(true);
    expect(audit.after.isActive).toBe(false);

    const resOn = makeRes();
    await toggleAdminProductStatus(adminReq({ params: { id: String(product._id) } }), resOn);
    expect(resOn.json.mock.calls[0][0].data.isActive).toBe(true);
  });
});
