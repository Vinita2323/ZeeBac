import Category, { cleanCategoryName, toCategorySlug } from '../models/Category.js';
import Vendor from '../models/Vendor.js';
import logger from './logger.js';

/**
 * Categories the platform starts with on an empty database.
 *
 * This is not the old hardcoded list: nothing reads it at request time. It is
 * only the first-run content of the Category collection, after which the admin
 * owns the list entirely -- rename, reorder, retire or add, no deploy involved.
 */
const BOOTSTRAP_CATEGORIES = [
  { name: 'Groceries & Supermarkets', icon: 'local_grocery_store' },
  { name: 'Restaurants & Cafes', icon: 'restaurant' },
  { name: 'Fashion & Apparel', icon: 'apparel' },
  { name: 'Electronics', icon: 'devices' },
  { name: 'Health & Pharmacy', icon: 'local_pharmacy' },
  { name: 'Beauty & Personal Care', icon: 'spa' },
  { name: 'Home & Furniture', icon: 'chair' },
  { name: 'Other', icon: 'more_horiz' },
];

/**
 * Fills the Category collection from the bootstrap list and from whatever
 * vendors already have stored, so an existing database keeps every category
 * its vendors are using. Idempotent: safe to run on every boot.
 *
 * @returns {Promise<{created: number, fromVendors: number}>}
 */
export const seedCategories = async ({ createdBy = null } = {}) => {
  const existing = await Category.find().select('slug').lean();
  const known = new Set(existing.map((c) => c.slug));

  // name/slug are derived here rather than read off a new Category(): the
  // pre('validate') hook that fills slug has not run on an unsaved document,
  // so doc.slug would still be undefined while de-duplicating.
  const queue = (raw, extra) => {
    const name = cleanCategoryName(raw);
    const slug = toCategorySlug(name);
    if (!slug || known.has(slug)) return false; // blank, or a casing/spacing variant
    known.add(slug);
    toCreate.push({ name, slug, createdBy, ...extra });
    return true;
  };

  // Bootstrap entries keep their intended order and icons.
  const toCreate = [];
  BOOTSTRAP_CATEGORIES.forEach((c, i) => queue(c.name, { icon: c.icon, displayOrder: i * 10 }));
  const bootstrapCount = toCreate.length;

  // Anything vendors already use that the bootstrap list does not cover. These
  // sort after the bootstrap entries; an admin can reorder them afterwards.
  const used = await Vendor.distinct('category', { category: { $nin: [null, ''] } });
  let order = BOOTSTRAP_CATEGORIES.length * 10;
  for (const raw of used) {
    queue(raw, { displayOrder: (order += 10) });
  }

  if (toCreate.length) {
    await Category.insertMany(toCreate, { ordered: false });
    logger.info(`[seedCategories] Created ${toCreate.length} categor(ies).`);
  }

  return { created: toCreate.length, fromVendors: toCreate.length - bootstrapCount };
};

/**
 * Active category names, in the order the admin arranged them. The single
 * source for every category dropdown and strip in the apps.
 */
export const listActiveCategoryNames = async () => {
  const cats = await Category.find({ isActive: true })
    .sort({ displayOrder: 1, name: 1 })
    .select('name')
    .lean();
  return cats.map((c) => c.name);
};

export default { seedCategories, listActiveCategoryNames };
