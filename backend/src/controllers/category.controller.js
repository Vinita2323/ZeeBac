import Category, { cleanCategoryName, toCategorySlug } from '../models/Category.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import { seedCategories } from '../utils/category.util.js';
import logger from '../utils/logger.js';

// How many vendors sit in each category, so the admin can see what a rename or
// a delete would affect before doing it.
const countsByCategoryName = async (names) => {
  if (!names.length) return {};
  const rows = await Vendor.aggregate([
    { $match: { category: { $in: names } } },
    { $group: { _id: '$category', count: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, r.count]));
};

// GET /admin/categories — the full list, inactive included.
export const getAdminCategories = async (req, res) => {
  try {
    const categories = await Category.find().sort({ displayOrder: 1, name: 1 }).lean();
    const counts = await countsByCategoryName(categories.map((c) => c.name));

    res.status(200).json({
      success: true,
      data: categories.map((c) => ({ ...c, vendorCount: counts[c.name] || 0 })),
    });
  } catch (error) {
    logger.error(`[getAdminCategories] ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// POST /admin/categories
export const createCategory = async (req, res) => {
  try {
    const name = cleanCategoryName(req.body?.name);
    if (!name) {
      return res.status(400).json({ success: false, message: 'Category name is required' });
    }
    if (name.length > 60) {
      return res.status(400).json({ success: false, message: 'Category name must be 60 characters or fewer' });
    }

    const slug = toCategorySlug(name);
    if (!slug) {
      return res.status(400).json({ success: false, message: 'Category name must contain at least one letter or number' });
    }

    const clash = await Category.findOne({ slug });
    if (clash) {
      // Reported rather than silently merged, so the admin knows the existing
      // one differs only in casing or spacing.
      return res.status(409).json({
        success: false,
        code: 'CATEGORY_EXISTS',
        message: `"${clash.name}" already exists.`,
      });
    }

    const last = await Category.findOne().sort({ displayOrder: -1 }).select('displayOrder').lean();
    const category = await Category.create({
      name,
      icon: req.body?.icon?.trim() || 'category',
      displayOrder: Number.isFinite(Number(req.body?.displayOrder))
        ? Number(req.body.displayOrder)
        : (last?.displayOrder || 0) + 10,
      isActive: req.body?.isActive !== false,
      showInStrip: req.body?.showInStrip !== false,
      createdBy: req.user?.id,
    });

    logger.info(`[createCategory] "${category.name}" created by admin ${req.user?.id}`);
    res.status(201).json({ success: true, data: category });
  } catch (error) {
    logger.error(`[createCategory] ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// PATCH /admin/categories/:id
// A rename rewrites every vendor on the old name. Without that the vendors
// would keep a string no category record matches, and drop out of the
// customer-facing list entirely.
export const updateCategory = async (req, res) => {
  try {
    const category = await Category.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const previousName = category.name;
    let renamedVendors = 0;

    if (req.body?.name !== undefined) {
      const name = cleanCategoryName(req.body.name);
      if (!name) {
        return res.status(400).json({ success: false, message: 'Category name is required' });
      }
      const slug = toCategorySlug(name);
      if (!slug) {
        return res.status(400).json({ success: false, message: 'Category name must contain at least one letter or number' });
      }
      const clash = await Category.findOne({ slug, _id: { $ne: category._id } });
      if (clash) {
        return res.status(409).json({
          success: false,
          code: 'CATEGORY_EXISTS',
          message: `"${clash.name}" already exists.`,
        });
      }
      category.name = name;
    }

    if (req.body?.icon !== undefined) category.icon = String(req.body.icon).trim() || 'category';
    if (req.body?.isActive !== undefined) category.isActive = Boolean(req.body.isActive);
    if (req.body?.showInStrip !== undefined) category.showInStrip = Boolean(req.body.showInStrip);
    if (req.body?.displayOrder !== undefined && Number.isFinite(Number(req.body.displayOrder))) {
      category.displayOrder = Number(req.body.displayOrder);
    }

    await category.save();

    if (category.name !== previousName) {
      const result = await Vendor.updateMany({ category: previousName }, { $set: { category: category.name } });
      renamedVendors = result.modifiedCount || 0;
      logger.info(`[updateCategory] "${previousName}" -> "${category.name}", moved ${renamedVendors} vendor(s)`);
    }

    res.status(200).json({ success: true, data: category, renamedVendors });
  } catch (error) {
    logger.error(`[updateCategory] ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// DELETE /admin/categories/:id
// Refused while vendors are still listed under it, unless ?reassignTo=<id>
// moves them first. Deleting regardless would leave those stores pointing at a
// category that no longer exists.
export const deleteCategory = async (req, res) => {
  try {
    const category = await Category.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const inUse = await Vendor.countDocuments({ category: category.name });
    const reassignToId = req.query?.reassignTo || req.body?.reassignTo;

    if (inUse > 0 && !reassignToId) {
      return res.status(409).json({
        success: false,
        code: 'CATEGORY_IN_USE',
        vendorCount: inUse,
        message: `${inUse} vendor(s) are listed under "${category.name}". Move them to another category first, or deactivate this one instead.`,
      });
    }

    let movedVendors = 0;
    if (inUse > 0) {
      const target = await Category.findById(reassignToId);
      if (!target) {
        return res.status(400).json({ success: false, message: 'The category to move these vendors to was not found' });
      }
      if (String(target._id) === String(category._id)) {
        return res.status(400).json({ success: false, message: 'Cannot move vendors into the category being deleted' });
      }
      const result = await Vendor.updateMany({ category: category.name }, { $set: { category: target.name } });
      movedVendors = result.modifiedCount || 0;
    }

    await category.deleteOne();
    logger.info(`[deleteCategory] "${category.name}" deleted by admin ${req.user?.id}, moved ${movedVendors} vendor(s)`);

    res.status(200).json({ success: true, message: 'Category deleted', movedVendors });
  } catch (error) {
    logger.error(`[deleteCategory] ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// PUT /admin/categories/reorder — body: { ids: [categoryId, ...] } in display order
export const reorderCategories = async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (!ids || !ids.length) {
      return res.status(400).json({ success: false, message: 'An ordered list of category ids is required' });
    }

    await Category.bulkWrite(
      ids.map((id, index) => ({
        updateOne: { filter: { _id: id }, update: { $set: { displayOrder: index * 10 } } },
      }))
    );

    const categories = await Category.find().sort({ displayOrder: 1, name: 1 }).lean();
    res.status(200).json({ success: true, data: categories });
  } catch (error) {
    logger.error(`[reorderCategories] ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// POST /admin/categories/seed — pull in anything vendors use that is missing.
export const seedCategoriesFromVendors = async (req, res) => {
  try {
    const result = await seedCategories({ createdBy: req.user?.id });
    res.status(200).json({
      success: true,
      message: result.created ? `Added ${result.created} categor(ies).` : 'Nothing to add — every category is already listed.',
      data: result,
    });
  } catch (error) {
    logger.error(`[seedCategoriesFromVendors] ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Product sub-categories ───────────────────────────────────────────────
//
// The list a seller picks from when adding a product. Managed on the same
// admin page as the business categories they belong to, because they are one
// system: a sub-category only means anything inside its parent category.

const findCategoryOr404 = async (id, res) => {
  const category = await Category.findById(id);
  if (!category) {
    res.status(404).json({ success: false, message: 'Category not found' });
    return null;
  }
  return category;
};

// POST /admin/categories/:id/subcategories
export const addSubcategory = async (req, res) => {
  try {
    const category = await findCategoryOr404(req.params.id, res);
    if (!category) return;

    const name = cleanCategoryName(req.body?.name);
    if (!name) {
      return res.status(400).json({ success: false, message: 'Sub-category name is required' });
    }
    if (name.length > 60) {
      return res.status(400).json({ success: false, message: 'Sub-category name is too long (max 60 characters)' });
    }

    const slug = toCategorySlug(name);
    if (category.subcategories.some((s) => s.slug === slug)) {
      return res.status(409).json({
        success: false,
        code: 'SUBCATEGORY_EXISTS',
        message: `"${name}" already exists under ${category.name}.`,
      });
    }

    const maxOrder = category.subcategories.reduce((m, s) => Math.max(m, s.displayOrder ?? 0), 0);
    category.subcategories.push({ name, slug, displayOrder: maxOrder + 10, isActive: true });
    await category.save();

    logger.info(`[addSubcategory] "${name}" added under "${category.name}"`);
    res.status(201).json({ success: true, data: category.toObject() });
  } catch (error) {
    logger.error(`[addSubcategory] ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// PATCH /admin/categories/:id/subcategories/:subId
export const updateSubcategory = async (req, res) => {
  try {
    const category = await findCategoryOr404(req.params.id, res);
    if (!category) return;

    const sub = category.subcategories.id(req.params.subId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Sub-category not found' });
    }

    const previousName = sub.name;

    if (req.body?.name !== undefined) {
      const name = cleanCategoryName(req.body.name);
      if (!name) {
        return res.status(400).json({ success: false, message: 'Sub-category name is required' });
      }
      const slug = toCategorySlug(name);
      if (category.subcategories.some((s) => s.slug === slug && String(s._id) !== String(sub._id))) {
        return res.status(409).json({
          success: false,
          code: 'SUBCATEGORY_EXISTS',
          message: `"${name}" already exists under ${category.name}.`,
        });
      }
      sub.name = name;
      sub.slug = slug;
    }
    if (req.body?.isActive !== undefined) sub.isActive = Boolean(req.body.isActive);
    if (req.body?.displayOrder !== undefined) sub.displayOrder = Number(req.body.displayOrder) || 0;

    await category.save();

    // A rename has to follow the products already filed under the old name,
    // or those products drop out of every sub-category filter at once. Only
    // products belonging to vendors in this category are touched, so an
    // unrelated shop using the same word for its own thing is left alone.
    let renamedProducts = 0;
    if (previousName !== sub.name) {
      const vendorIds = await Vendor.find({ category: category.name }).distinct('_id');
      if (vendorIds.length) {
        const result = await Product.updateMany(
          { vendorId: { $in: vendorIds }, category: previousName },
          { $set: { category: sub.name } }
        );
        renamedProducts = result.modifiedCount || 0;
      }
      logger.info(`[updateSubcategory] "${previousName}" -> "${sub.name}" (${renamedProducts} product(s) moved)`);
    }

    res.status(200).json({ success: true, data: category.toObject(), renamedProducts });
  } catch (error) {
    logger.error(`[updateSubcategory] ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// DELETE /admin/categories/:id/subcategories/:subId
export const deleteSubcategory = async (req, res) => {
  try {
    const category = await findCategoryOr404(req.params.id, res);
    if (!category) return;

    const sub = category.subcategories.id(req.params.subId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Sub-category not found' });
    }

    // Products keep their stored category string, so deleting here removes the
    // option from future pickers without silently re-filing anyone's catalogue.
    // Tell the admin how many products that affects so it is not a surprise.
    const vendorIds = await Vendor.find({ category: category.name }).distinct('_id');
    const productCount = vendorIds.length
      ? await Product.countDocuments({ vendorId: { $in: vendorIds }, category: sub.name })
      : 0;

    if (productCount > 0 && req.query.force !== 'true') {
      return res.status(409).json({
        success: false,
        code: 'SUBCATEGORY_IN_USE',
        productCount,
        message: `${productCount} product(s) are filed under "${sub.name}". Hide it instead, or delete with force=true.`,
      });
    }

    sub.deleteOne();
    await category.save();

    res.status(200).json({ success: true, data: category.toObject(), productCount });
  } catch (error) {
    logger.error(`[deleteSubcategory] ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// PUT /admin/categories/:id/subcategories/reorder  { order: [subId, ...] }
export const reorderSubcategories = async (req, res) => {
  try {
    const category = await findCategoryOr404(req.params.id, res);
    if (!category) return;

    const order = Array.isArray(req.body?.order) ? req.body.order : null;
    if (!order) {
      return res.status(400).json({ success: false, message: 'order must be an array of sub-category ids' });
    }

    order.forEach((subId, i) => {
      const sub = category.subcategories.id(subId);
      if (sub) sub.displayOrder = i * 10;
    });
    await category.save();

    res.status(200).json({ success: true, data: category.toObject() });
  } catch (error) {
    logger.error(`[reorderSubcategories] ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};
