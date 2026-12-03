// Single source of truth for cart/checkout charges.
// - Delivery fee, platform fee: set by ADMIN (RewardConfig) → admin's share
// - GST: the rate on each PRODUCT (Product.gst), charged per line. The admin's
//   orderGstTaxPercent is only the fallback for a line whose product carries no
//   rate, and enableOrderTax switches tax off for the whole platform.
// - Packaging: set by each SELLER (vendor.deliverySettings.packagingCharge) → seller's share
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const getPricingConfig = (rewardConfig) => {
  const c = rewardConfig || {};
  const taxEnabled = Boolean(c.enableOrderTax);
  return {
    deliveryCharge: Math.max(0, Number(c.orderDeliveryCharge ?? 40)),
    freeDeliveryAbove: Math.max(0, Number(c.orderFreeDeliveryAbove ?? 0)),
    platformFeeFixed: Math.max(0, Number(c.orderPlatformFeeFixed ?? 0)),
    platformFeePercent: Math.max(0, Number(c.orderPlatformFeePercent ?? 0)),
    taxPercent: taxEnabled && Number.isFinite(Number(c.orderGstTaxPercent)) ? Number(c.orderGstTaxPercent) : 0,
    sellerCommissionPercent: Math.max(0, Number(c.sellerCommissionPercent ?? 0)),
  };
};

/**
 * The GST rate that applies to one line: the product's own rate when it has one
 * (0% is a real answer and is respected), otherwise the admin's fallback rate.
 */
export const resolveLineGstRate = (productRate, fallbackPercent = 0) => {
  // null, undefined and '' mean "this product has no rate" — note Number(null)
  // is 0, which would otherwise read as a deliberate 0% and skip the fallback.
  const given = productRate !== null && productRate !== undefined && productRate !== '';
  const rate = Number(productRate);
  if (given && Number.isFinite(rate) && rate >= 0) return rate;
  const fallback = Number(fallbackPercent);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
};

/**
 * GST per cart line, charged on top of the line value (prices are tax-exclusive
 * at checkout, which is how Order.taxAmount has always been recorded).
 *
 * `lines` take { price, quantity, gstPercentage } — gstPercentage being the
 * product's own rate, or undefined/null to fall back to the admin rate.
 * Returns the per-line tax (to store on the order) and the totals.
 */
export const computeItemsTax = ({ lines = [], taxPercent = 0, taxEnabled = true } = {}) => {
  const priced = (lines || []).map((line) => {
    const lineTotal = r2((Number(line?.price) || 0) * (Number(line?.quantity) || 0));
    const gstPercentage = taxEnabled ? resolveLineGstRate(line?.gstPercentage, taxPercent) : 0;
    return { lineTotal, gstPercentage, taxAmount: r2((lineTotal * gstPercentage) / 100) };
  });
  const itemTotal = r2(priced.reduce((sum, l) => sum + l.lineTotal, 0));
  const taxAmount = r2(priced.reduce((sum, l) => sum + l.taxAmount, 0));
  // A single headline rate for display and for older records: the blended rate
  // across the cart. With one rate in the cart it equals that rate exactly.
  const taxPercentage = itemTotal > 0 ? r2((taxAmount / itemTotal) * 100) : 0;
  return { lines: priced, itemTotal, taxAmount, taxPercentage };
};

/**
 * `items` (optional) are the cart lines, each { price, quantity, gstPercentage },
 * and give per-product GST. Without them the admin rate is applied to the whole
 * item total, which is what callers that have no line detail still get.
 */
export const computeOrderCharges = ({ itemTotal, items: lines, fulfillmentType, vendor, rewardConfig, tip = 0 }) => {
  const cfg = getPricingConfig(rewardConfig);
  const taxEnabled = cfg.taxPercent > 0 || Boolean(rewardConfig?.enableOrderTax);
  const hasLines = Array.isArray(lines) && lines.length > 0;
  const tax = hasLines
    ? computeItemsTax({ lines, taxPercent: cfg.taxPercent, taxEnabled })
    : { lines: [], taxAmount: r2((r2(itemTotal) * cfg.taxPercent) / 100), taxPercentage: cfg.taxPercent };

  const items = r2(itemTotal);
  const isDelivery = fulfillmentType === 'delivery';

  const deliveryCharge = isDelivery && !(cfg.freeDeliveryAbove > 0 && items >= cfg.freeDeliveryAbove) ? r2(cfg.deliveryCharge) : 0;
  const packagingCharge = isDelivery ? r2(Math.max(0, Number(vendor?.deliverySettings?.packagingCharge || 0))) : 0;
  const platformFee = r2(cfg.platformFeeFixed + (items * cfg.platformFeePercent) / 100);
  const taxAmount = tax.taxAmount;
  const tipAmount = isDelivery && Number(tip) > 0 ? r2(tip) : 0;
  const grossTotal = r2(items + packagingCharge + deliveryCharge + platformFee + taxAmount + tipAmount);

  return {
    itemTotal: items,
    deliveryCharge,
    packagingCharge,
    platformFee,
    taxAmount,
    taxPercentage: tax.taxPercentage,
    taxLines: tax.lines,
    tipAmount,
    grossTotal,
    sellerCommissionPercent: cfg.sellerCommissionPercent,
  };
};

// Seller share of an order (money admin owes the seller).
//   sellerGross   = itemTotal + packaging
//   − pointsRedeemed (paid to the store as coins in its wallet — see coinFlows.util.js)
//   − admin commission (% of the CASH part only: sellerGross − coin-paid part)
//   − Razorpay fee incl. GST (online only)
// Admin keeps: delivery + platform fee + GST + tip, minus the gateway fee it recovers from the seller.
export const computeSellerShare = ({ order, gatewayFee = 0, commissionPercent = 0 }) => {
  const sellerGross = r2(Number(order.itemTotal || 0) + Number(order.packagingCharge || 0));
  const points = r2(order.pointsRedeemed || 0);
  // Coin-paid part of the store's share is credited to the store as coins (coinFlows.util),
  // so only the cash part is settled in money — and commission applies to that cash part only.
  const coinPortion = r2(Math.min(points, sellerGross));
  const cashPortion = r2(sellerGross - coinPortion);
  const commissionAmount = r2((cashPortion * Number(commissionPercent || 0)) / 100);
  const fee = r2(gatewayFee);
  const sellerPayable = Math.max(0, r2(cashPortion - commissionAmount - fee));
  const grossTotal = r2(
    Number(order.itemTotal || 0) +
      Number(order.packagingCharge || 0) +
      Number(order.deliveryCharge || 0) +
      Number(order.platformFee || 0) +
      Number(order.taxAmount || 0) +
      Number(order.tipAmount || 0)
  );
  const customerPaid = r2(order.finalPayableAmount || 0);
  const adminShare = r2(customerPaid - fee - sellerPayable);
  return { sellerGross, pointsRedeemed: points, coinPortion, cashPortion, commissionPercent: Number(commissionPercent || 0), commissionAmount, gatewayFee: fee, sellerPayable, grossTotal, customerPaid, adminShare };
};
