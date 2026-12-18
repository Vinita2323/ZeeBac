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
});

categorySchema.index({ displayOrder: 1, name: 1 });

const Category = mongoose.model('Category', categorySchema);
export default Category;
