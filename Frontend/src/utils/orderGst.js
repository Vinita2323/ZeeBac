// Reads the GST an order actually charged, from the rate stored on each line at
// checkout (Order.items[].gstPercentage / taxAmount — see backend
// utils/orderPricing.util.js). Older orders have no per-line GST; for those the
// order's single taxAmount / taxPercentage is used, so bills stay readable.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * GST on an order grouped by rate.
 * Returns { total, slabs: [{ rate, taxableValue, tax }], hasLineDetail, isMixed }.
 */
export const getOrderGstBreakdown = (order) => {
  const items = order?.items || [];
  const orderTax = r2(order?.taxAmount);
  const hasLineDetail = items.some((it) => Number(it?.taxAmount) > 0 || Number(it?.gstPercentage) > 0);

  if (!hasLineDetail) {
    const rate = Number(order?.taxPercentage) || 0;
    return {
      total: orderTax,
      slabs: orderTax > 0 ? [{ rate, taxableValue: r2(order?.itemTotal), tax: orderTax }] : [],
      hasLineDetail: false,
      isMixed: false,
    };
  }

  const byRate = new Map();
  for (const it of items) {
    const rate = Number(it?.gstPercentage) || 0;
    const taxableValue = r2((Number(it?.price) || 0) * (Number(it?.quantity) || 0));
    const tax = r2(it?.taxAmount);
    const cur = byRate.get(rate) || { rate, taxableValue: 0, tax: 0 };
    cur.taxableValue = r2(cur.taxableValue + taxableValue);
    cur.tax = r2(cur.tax + tax);
    byRate.set(rate, cur);
  }

  const slabs = [...byRate.values()].filter((s) => s.tax > 0).sort((a, b) => a.rate - b.rate);
  return {
    total: r2(slabs.reduce((sum, s) => sum + s.tax, 0)) || orderTax,
    slabs,
    hasLineDetail: true,
    isMixed: slabs.length > 1,
  };
};

/** One short label for a bill row: "GST (5%)" or "GST (as per item)". */
export const getOrderGstLabel = (order, prefix = 'Taxes & GST') => {
  const { slabs, isMixed } = getOrderGstBreakdown(order);
  if (isMixed) return `${prefix} (as per item)`;
  const rate = slabs.length > 0 ? slabs[0].rate : Number(order?.taxPercentage) || 0;
  return `${prefix} (${rate}%)`;
};
