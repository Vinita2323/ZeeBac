/**
 * Canonical category key, character-for-character identical to
 * `toCategorySlug` in backend/src/models/Category.js.
 *
 * KEEP IN SYNC with that function. The customer app sends slugs rather than
 * display names so that renaming a category in the admin panel cannot strand a
 * screen the customer already has open, and so casing or spacing differences
 * never split one category into two.
 */
export const toCategorySlug = (name) =>
  String(name || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

export default toCategorySlug;
