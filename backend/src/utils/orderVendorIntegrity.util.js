import mongoose from 'mongoose';

/**
 * Does every item on this order actually belong to the shop the order names?
 *
 * The order's vendor arrives from the client (`vendorZeebacId`). When a cart
 * lost track of its store, the app substituted a hardcoded placeholder id that
 * happened to be a real, live shop — so the order was filed against a merchant
 * who had never stocked the item, the true seller never saw it, and on delivery
 * the innocent merchant's coin wallet would have funded the customer's cashback.
 *
 * A catalogue product records who sells it, so the product is the authority.
 * Lines with no catalogue match (manual or off-catalogue entries) cannot be
 * checked and are ignored — this only ever reports a definite conflict.
 *
 * @returns {Array<{ productId, name, belongsTo }>} offending lines; empty = fine.
 */
export const findForeignOrderItems = (products = [], vendorId) => {
  if (!vendorId) return [];
  const owner = String(vendorId);
  return (products || [])
    .filter((p) => p?.vendorId && String(p.vendorId) !== owner)
    .map((p) => ({
      productId: String(p._id),
      name: p.name || 'Unnamed product',
      belongsTo: String(p.vendorId),
    }));
};

/**
 * Same check, for an order that already exists. Loads the catalogue rows the
 * order's lines point at and compares their owner with the order's vendor.
 */
export const findForeignItemsOnOrder = async (order, { session = null } = {}) => {
  const ids = (order?.items || [])
    .map((i) => i?.productId)
    .filter(Boolean)
    .map((id) => (typeof id === 'object' && id?._id ? id._id : id))
    .filter((id) => mongoose.Types.ObjectId.isValid(String(id)));

  if (ids.length === 0) return [];

  const Product = mongoose.model('Product');
  const query = Product.find({ _id: { $in: ids } }).select('vendorId name');
  if (session) query.session(session);
  const products = await query;

  return findForeignOrderItems(products, order.vendorId);
};

/** One-line summary for a log entry. */
export const describeForeignItems = (foreign = []) =>
  foreign.map((f) => `${f.name}:${f.productId} (sold by ${f.belongsTo})`).join(', ');
