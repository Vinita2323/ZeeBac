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
 * Active categories, in the order the admin arranged them, with the icon they
 * chose. The single source for every category strip in the apps -- nothing
 * downstream may invent, reorder or re-label an entry.
 */
export const listActiveCategories = async () => {
  const cats = await Category.find({ isActive: true })
    .sort({ displayOrder: 1, name: 1 })
    .select('name slug icon displayOrder showInStrip')
    .lean();
  return cats.map((c) => ({
    name: c.name,
    slug: c.slug,
    icon: c.icon || 'category',
    displayOrder: c.displayOrder ?? 0,
    // Placement, not visibility: false means it lives behind "All Categories"
    // rather than in the top strip.
    showInStrip: c.showInStrip !== false,
  }));
};

/** Names only, for the places that just need a list of strings. */
export const listActiveCategoryNames = async () => (await listActiveCategories()).map((c) => c.name);

/**
 * Every active category with its active sub-categories, admin order preserved.
 *
 * Product filing is not limited to the one category a seller registered under:
 * a manufacturer may produce across several, and a general store stocks goods
 * from most of them. Restricting the picker to the registered category's own
 * sub-list meant those sellers simply could not file a product where it
 * belonged.
 */
export const listAllCategoriesWithSubcategories = async () => {
  const cats = await Category.find({ isActive: true })
    .sort({ displayOrder: 1, name: 1 })
    .select('name slug icon displayOrder subcategories')
    .lean();

  return cats.map((c) => ({
    name: c.name,
    slug: c.slug,
    icon: c.icon || 'category',
    subcategories: (c.subcategories || [])
      .filter((sub) => sub.isActive !== false)
      .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.name.localeCompare(b.name))
      .map((sub) => ({ name: sub.name, slug: sub.slug })),
  }));
};

/**
 * Resolves whatever the client sent -- a slug, or a display name in any
 * casing -- to the stored category. Clients send the slug so that renaming a
 * category in the admin panel does not break links a customer already has
 * open, but a name is still accepted for older callers.
 *
 * @returns {Promise<{name: string, slug: string, icon: string} | null>}
 */
export const resolveCategory = async (input) => {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const cat = await Category.findOne({ slug: toCategorySlug(raw) }).select('name slug icon').lean();
  return cat ? { name: cat.name, slug: cat.slug, icon: cat.icon || 'category' } : null;
};

/**
 * The product sub-categories a seller filed under `categoryName` may use.
 *
 * One list, owned by the admin, shared by every seller in that category --
 * which is the whole point: two electronics shops should file a charger under
 * the same name, or customer-facing filtering never works.
 *
 * @returns {Promise<{category: string|null, subcategories: {name: string, slug: string}[]}>}
 */
export const listSubcategoriesFor = async (categoryName) => {
  const slug = toCategorySlug(categoryName);
  if (!slug) return { category: null, subcategories: [] };

  const cat = await Category.findOne({ slug }).select('name subcategories').lean();
  if (!cat) return { category: null, subcategories: [] };

  const subs = (cat.subcategories || [])
    .filter((sub) => sub.isActive !== false)
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.name.localeCompare(b.name))
    .map((sub) => ({ name: sub.name, slug: sub.slug }));

  return { category: cat.name, subcategories: subs };
};

export default {
  seedCategories,
  listActiveCategories,
  listActiveCategoryNames,
  listAllCategoriesWithSubcategories,
  resolveCategory,
  listSubcategoriesFor,
};
