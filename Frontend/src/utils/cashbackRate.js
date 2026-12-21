// The cashback % a product earns, as the server computes it: the store rate
// is the default and a product rate only ever raises it. A product left at 0
// or unset earns the store rate. (The admin minimum is already folded into the
// store rate, which can't be set below it.)
export const effectiveCashbackRate = (product, vendor) => {
  const own = Math.max(
    Number(product?.cashbackPercentage) || 0,
    Number(product?.branding?.cashbackPercentage) || 0,
    Number(product?.cashbackRate) || 0
  );
  const store = Number(vendor?.cashbackRate) || 0;
  return Math.max(0, Math.min(100, Math.max(own, store)));
};
