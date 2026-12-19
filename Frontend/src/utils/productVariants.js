// Figures for a product sold in options (sizes, weights, colours). Mirrors
// deriveFromVariants in backend/src/utils/productVariant.util.js.

export const onSaleVariants = (product) =>
  (product?.variants || []).filter((v) => v && v.isActive !== false);

const num = (v) => Number(v) || 0;
const range = (values) => {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? `₹${min}` : `₹${min} – ₹${max}`;
};

/**
 * Price, MRP and total stock taken from the options, or null when no option
 * has a price yet. The cheapest option on sale sets `price` and `mrp`.
 */
export const variantSummary = (variants) => {
  const priced = (variants || []).filter((v) => v && num(v.price) > 0);
  if (!priced.length) return null;
  const onSale = priced.filter((v) => v.isActive !== false);
  const shown = onSale.length ? onSale : priced;
  const mrpOf = (v) => num(v.mrp) || num(v.price);
  const cheapest = shown.reduce((a, b) => (num(b.price) < num(a.price) ? b : a));
  return {
    price: num(cheapest.price),
    mrp: mrpOf(cheapest),
    stock: onSale.reduce((sum, v) => sum + num(v.stock), 0),
    priceText: range(shown.map((v) => num(v.price))),
    mrpText: range(shown.map(mrpOf)),
  };
};
