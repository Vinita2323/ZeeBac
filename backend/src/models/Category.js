import mongoose from 'mongoose';

/**
 * A business category a vendor can be listed under.
 *
 * Categories used to be a hardcoded SEED_CATEGORIES array merged with
 * `Vendor.distinct('category')`. That had no owner: nobody could add, rename or
 * retire one without a deploy, and because `distinct` does no normalisation a
 * stray "Electronics " or "electronics" became a permanent separate category in
 * every dropdown. They are records now, so an admin owns the list.
 */

/** Canonical form used for uniqueness: case- and spacing-insensitive. */
export const toCategorySlug = (name) =>
  String(name || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** Display form: trimmed, inner whitespace collapsed. */
export const cleanCategoryName = (name) => String(name || '').trim().replace(/\s+/g, ' ');

/**
 * A product sub-category inside a business category -- "Men's Wear" inside
 * "Fashion & Apparel". This is the list a seller picks from when adding a
 * product, and it used to be `getDefaultCategoriesForVendor()`: nine
 * hardcoded keyword groups in vendor.controller.js, matched with
 * `category.includes('fash')`. Renaming a business category could silently
 * swap a seller's whole product list for the generic fallback, and no admin
 * could change any of it without a deploy.
 */
const subcategorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true },
    displayOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { _id: true, timestamps: false }
);

const categorySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    // Derived from name. Unique, so "Electronics", "electronics " and
    // "ELECTRONICS" cannot coexist as three categories.
    slug: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    // Material Symbols name, shown in the customer category strip.
    icon: {
      type: String,
      default: 'category',
      trim: true,
    },
    // Lower sorts first; ties fall back to name.
    displayOrder: {
      type: Number,
      default: 0,
    },
    // Retired rather than deleted: a category in use by vendors must keep
    // resolving, but must not be offered to new ones.
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    // Whether this category gets a chip in the customer's top strip. The
    // strip only fits a handful; the rest are one tap away behind "All
    // Categories", the way a quick-commerce app does it. Nothing is hidden
    // either way -- this is placement, not visibility, which is `isActive`.
    showInStrip: {
      type: Boolean,
      default: true,
    },
    // Product sub-categories offered to every seller filed under this
    // category. Empty is fine: the seller then files products under the
    // category itself.
    subcategories: {
      type: [subcategorySchema],
      default: [],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
    },
  },
  { timestamps: true }
);

// Arity 0 so mongoose runs it as a synchronous hook. Nothing here is async,
// and the next-callback form was not receiving a callback on this path.
categorySchema.pre('validate', function setSlug() {
  if (this.name) {
    this.name = cleanCategoryName(this.name);
    this.slug = toCategorySlug(this.name);
  }
  // Same normalisation for sub-categories, so "Men's Wear" and "mens wear"
  // cannot coexist inside one category.
  if (Array.isArray(this.subcategories)) {
    for (const sub of this.subcategories) {
      if (sub?.name) {
        sub.name = cleanCategoryName(sub.name);
        sub.slug = toCategorySlug(sub.name);
      }
    }
  }
});

categorySchema.index({ displayOrder: 1, name: 1 });

const Category = mongoose.model('Category', categorySchema);
export default Category;
