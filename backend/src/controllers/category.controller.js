import Category, { cleanCategoryName, toCategorySlug } from '../models/Category.js';
import Vendor from '../models/Vendor.js';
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
