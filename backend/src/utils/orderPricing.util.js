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
 * GSTIN sanity check — 15 chars: 2 state digits, 10-char PAN, entity digit,
 * 'Z', checksum. Used to decide whether a seller may collect GST at all.
 */
export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export const isGstRegistered = (vendor) => {
  const gstin = String(vendor?.gstNumber || '').trim().toUpperCase();
  return GSTIN_REGEX.test(gstin);
};

export const gstinStateCode = (gstin) => String(gstin || '').trim().slice(0, 2);

/**
 * Tax on ONE line, honouring the product's taxation settings.
 *
 * `line` takes { price, quantity, gstPercentage, taxation }, where `taxation` is
 * the product's subdoc: { gstApplicable, gstMode, flatTaxAmount,
 * priceIncludesGst, cessPercentage, hsnCode }.
 *
 * Three ways a line can be taxed:
 *   - not applicable        → no tax, taxType NONE
 *   - FLAT                  → flatTaxAmount × quantity
 *   - PERCENTAGE (default)  → rate % of the taxable value
 *
 * And two ways the price can be quoted:
 *   - exclusive (default) → tax is ADDED to the line; taxableValue = lineTotal
 *   - inclusive           → tax is EXTRACTED from the line; the customer pays
 *                           lineTotal either way, so it must not be added again.
 */
export const computeLineTax = ({ line = {}, taxPercent = 0, taxEnabled = true, sellerRegistered = true, interState = false } = {}) => {
  const quantity = Number(line?.quantity) || 0;
  const lineTotal = r2((Number(line?.price) || 0) * quantity);
  const tx = line?.taxation || {};
  const hsnCode = String(tx.hsnCode || '').trim().toUpperCase();

  // An unregistered seller must not collect GST separately, the platform may
  // have tax switched off, and the product may simply be marked not applicable.
  const applicable = tx.gstApplicable !== false;
  if (!taxEnabled || !sellerRegistered || !applicable) {
    return {
      lineTotal,
      taxableValue: lineTotal,
      gstPercentage: 0,
      taxAmount: 0,
      addedTax: 0,
      includedTax: 0,
      cessPercentage: 0,
      cessAmount: 0,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: 0,
      taxType: 'NONE',
      priceIncludesGst: false,
      hsnCode,
    };
  }

  const priceIncludesGst = Boolean(tx.priceIncludesGst);
  const cessPercentage = Math.max(0, Number(tx.cessPercentage) || 0);
  const isFlat = tx.gstMode === 'FLAT';

  let taxableValue;
  let taxAmount;
  let gstPercentage;

  if (isFlat) {
    // A fixed rupee levy per unit. Inclusive means it was already inside the
    // listed price, so it comes out of the line rather than on top of it.
    const flat = r2(Math.max(0, Number(tx.flatTaxAmount) || 0) * quantity);
    taxAmount = priceIncludesGst ? r2(Math.min(flat, lineTotal)) : flat;
    taxableValue = priceIncludesGst ? r2(lineTotal - taxAmount) : lineTotal;
    // Effective rate, recorded so returns and displays have a percentage.
    gstPercentage = taxableValue > 0 ? r2((taxAmount / taxableValue) * 100) : 0;
  } else {
    gstPercentage = resolveLineGstRate(line?.gstPercentage, taxPercent);
    const totalRate = gstPercentage + cessPercentage;
    if (priceIncludesGst) {
      // Back out the tax: taxable = gross ÷ (1 + rate).
      taxableValue = totalRate > 0 ? r2(lineTotal / (1 + totalRate / 100)) : lineTotal;
      taxAmount = r2(taxableValue * (gstPercentage / 100));
    } else {
      taxableValue = lineTotal;
      taxAmount = r2(lineTotal * (gstPercentage / 100));
    }
  }

  const cessAmount = cessPercentage > 0 ? r2(taxableValue * (cessPercentage / 100)) : 0;

  // Intra-state supply splits in half as CGST + SGST; inter-state is one IGST.
  const taxType = interState ? 'IGST' : 'CGST_SGST';
  const half = r2(taxAmount / 2);
  const cgstAmount = interState ? 0 : half;
  // Put any rounding paisa on SGST so the two halves always sum to taxAmount.
  const sgstAmount = interState ? 0 : r2(taxAmount - half);
  const igstAmount = interState ? taxAmount : 0;

  return {
    lineTotal,
    taxableValue,
    gstPercentage,
    taxAmount,
    // What gets ADDED to the bill vs what was already inside the price.
    addedTax: priceIncludesGst ? 0 : r2(taxAmount + cessAmount),
    includedTax: priceIncludesGst ? r2(taxAmount + cessAmount) : 0,
    cessPercentage,
    cessAmount,
    cgstAmount,
    sgstAmount,
    igstAmount,
    taxType,
    priceIncludesGst,
    hsnCode,
  };
};

/**
 * GST across all cart lines.
 *
 * `lines` take { price, quantity, gstPercentage, taxation } — gstPercentage
 * being the product's own rate, or undefined/null to fall back to the admin rate.
 *
 * Returns `taxAmount` (the tax ADDED to the bill — exclusive-priced lines only)
 * and `includedTaxAmount` (tax already sitting inside inclusive-priced lines,
 * recorded for the invoice and never added to the total a second time).
 */
export const computeItemsTax = ({ lines = [], taxPercent = 0, taxEnabled = true, sellerRegistered = true, interState = false } = {}) => {
  const priced = (lines || []).map((line) =>
    computeLineTax({ line, taxPercent, taxEnabled, sellerRegistered, interState })
  );
  const itemTotal = r2(priced.reduce((sum, l) => sum + l.lineTotal, 0));
  const addedTax = r2(priced.reduce((sum, l) => sum + l.addedTax, 0));
  const includedTaxAmount = r2(priced.reduce((sum, l) => sum + l.includedTax, 0));
  const totalTax = r2(addedTax + includedTaxAmount);
  // A single headline rate for display and for older records: the blended rate
  // across the cart. With one rate in the cart it equals that rate exactly.
  const taxableTotal = r2(priced.reduce((sum, l) => sum + l.taxableValue, 0));
  const taxPercentage = taxableTotal > 0 ? r2((totalTax / taxableTotal) * 100) : 0;
  return { lines: priced, itemTotal, taxAmount: addedTax, includedTaxAmount, totalTax, taxPercentage };
};

/**
 * `items` (optional) are the cart lines, each { price, quantity, gstPercentage },
 * and give per-product GST. Without them the admin rate is applied to the whole
 * item total, which is what callers that have no line detail still get.
 */
export const computeOrderCharges = ({ itemTotal, items: lines, fulfillmentType, vendor, rewardConfig, tip = 0, deliveryStateCode = '' }) => {
  const cfg = getPricingConfig(rewardConfig);
  const taxEnabled = cfg.taxPercent > 0 || Boolean(rewardConfig?.enableOrderTax);
  const hasLines = Array.isArray(lines) && lines.length > 0;

  // A seller without a valid GSTIN must not collect GST separately.
  const sellerRegistered = isGstRegistered(vendor);
  const sellerStateCode = gstinStateCode(vendor?.gstNumber);
  // Inter-state only when we know both states and they differ; when the
  // delivery state is unknown we treat it as intra-state (the common case).
  const interState = Boolean(
    sellerStateCode && deliveryStateCode && String(deliveryStateCode).slice(0, 2) !== sellerStateCode
  );

  const tax = hasLines
    ? computeItemsTax({ lines, taxPercent: cfg.taxPercent, taxEnabled, sellerRegistered, interState })
    : {
        lines: [],
        taxAmount: sellerRegistered ? r2((r2(itemTotal) * cfg.taxPercent) / 100) : 0,
        includedTaxAmount: 0,
        taxPercentage: sellerRegistered ? cfg.taxPercent : 0,
      };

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
    includedTaxAmount: tax.includedTaxAmount || 0,
    taxPercentage: tax.taxPercentage,
    taxLines: tax.lines,
    tipAmount,
    grossTotal,
    sellerCommissionPercent: cfg.sellerCommissionPercent,
    sellerRegistered,
    sellerStateCode,
    interState,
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

// ── GST state codes (place of supply) ────────────────────────────────────────
// The first two digits of a GSTIN. Used to decide CGST+SGST vs IGST.
export const GST_STATE_CODES = {
  'JAMMU AND KASHMIR': '01', 'HIMACHAL PRADESH': '02', 'PUNJAB': '03', 'CHANDIGARH': '04',
  'UTTARAKHAND': '05', 'HARYANA': '06', 'DELHI': '07', 'RAJASTHAN': '08', 'UTTAR PRADESH': '09',
  'BIHAR': '10', 'SIKKIM': '11', 'ARUNACHAL PRADESH': '12', 'NAGALAND': '13', 'MANIPUR': '14',
  'MIZORAM': '15', 'TRIPURA': '16', 'MEGHALAYA': '17', 'ASSAM': '18', 'WEST BENGAL': '19',
  'JHARKHAND': '20', 'ODISHA': '21', 'CHHATTISGARH': '22', 'MADHYA PRADESH': '23',
  'GUJARAT': '24', 'DADRA AND NAGAR HAVELI AND DAMAN AND DIU': '26', 'MAHARASHTRA': '27',
  'KARNATAKA': '29', 'GOA': '30', 'LAKSHADWEEP': '31', 'KERALA': '32', 'TAMIL NADU': '33',
  'PUDUCHERRY': '34', 'ANDAMAN AND NICOBAR ISLANDS': '35', 'TELANGANA': '36',
  'ANDHRA PRADESH': '37', 'LADAKH': '38', 'OTHER TERRITORY': '97',
};

/**
 * State name (or a code already) → two-digit GST state code. Returns '' when
 * the state is unknown, which callers read as "treat as intra-state".
 */
export const resolveStateCode = (state) => {
  const raw = String(state || '').trim();
  if (!raw) return '';
  if (/^[0-9]{2}$/.test(raw)) return raw;
  const key = raw.toUpperCase().replace(/[.&]/g, '').replace(/\s+/g, ' ').trim();
  if (GST_STATE_CODES[key]) return GST_STATE_CODES[key];
  const alias = { 'ORISSA': '21', 'PONDICHERRY': '34', 'NEW DELHI': '07', 'J&K': '01', 'UTTARANCHAL': '05' };
  return alias[key] || '';
};
