/**
 * Pure helpers for the return flow: who may return what, by when, and who pays.
 * No DB writes — the controllers do that. Kept pure so it is cheap to test.
 */
import { r2 } from './orderPricing.util.js';
import { isRestaurantVendor } from './pointsPolicy.util.js';

/** Stages at which a customer may still cancel a non-restaurant order. */
export const CUSTOMER_CANCELLABLE_STAGES = ['PLACED', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP'];

/**
 * Restaurants start cooking immediately, so they stay cancel-on-PLACED-only.
 * Every other merchant lets the customer cancel until a rider has the parcel.
 */
export const customerCancellableStages = (vendor) =>
  isRestaurantVendor(vendor) ? ['PLACED'] : CUSTOMER_CANCELLABLE_STAGES;

export const canCustomerCancel = (order, vendor) =>
  customerCancellableStages(vendor).includes(order?.orderStatus);

/**
 * The return window for one order line.
 * A product is returnable only when the seller said so; the window is the
 * product's own, falling back to the admin default.
 */
export const resolveReturnWindowDays = (product, rewardConfig) => {
  const policy = product?.returnPolicy || {};
  if (policy.isReturnable !== true) return 0;
  // `returnWindowDays` defaults to null, meaning "use the admin default".
  // Number(null) is 0, so the old check treated that as a deliberate zero-day
  // window and every product with the default came back returnable for no days
  // at all — the return screen then said the window had closed on day one.
  // Only a value the seller actually set counts as their own window.
  const raw = policy.returnWindowDays;
  const hasOwnWindow = raw !== null && raw !== undefined && raw !== '';
  const own = hasOwnWindow ? Number(raw) : NaN;
  if (Number.isFinite(own) && own >= 0) return own;
  const fallback = Number(rewardConfig?.defaultReturnWindowDays);
  return Number.isFinite(fallback) && fallback >= 0 ? fallback : 7;
};

export const returnWindowExpiry = (deliveredAt, days) => {
  const base = deliveredAt ? new Date(deliveredAt) : null;
  if (!base || Number.isNaN(base.getTime()) || !(days > 0)) return null;
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
};

/**
 * Is this order still inside its return window, and which of its lines can
 * actually come back? `products` maps productId → the Product document.
 *
 * @returns {{ eligible: boolean, reason: string, windowExpiresAt: Date|null,
 *             lines: Array<{ index, returnable, windowDays, expiresAt, reason }> }}
 */
/**
 * When the order was actually handed over. The rider records it on
 * riderDetails.deliveredAt; a store pickup has no rider, so we fall back to the
 * last update. The return window is measured from this moment.
 */
export const orderDeliveredAt = (order) =>
  order?.riderDetails?.deliveredAt || order?.deliveredAt || order?.updatedAt || null;

export const evaluateOrderReturnEligibility = ({ order, products = new Map(), rewardConfig, now = new Date() }) => {
  const deny = (reason) => ({ eligible: false, reason, windowExpiresAt: null, lines: [] });

  if (rewardConfig && rewardConfig.enableReturns === false) return deny('Returns are currently disabled');
  if (!order) return deny('Order not found');
  if (order.orderStatus !== 'DELIVERED') return deny('Only a delivered order can be returned');
  const deliveredAt = orderDeliveredAt(order);
  if (!deliveredAt) return deny('This order has no delivery date recorded');

  const lines = (order.items || []).map((item, index) => {
    const key = String(item.productId || '');
    const product = products.get?.(key) || products[key];
    const windowDays = resolveReturnWindowDays(product, rewardConfig);
    const expiresAt = returnWindowExpiry(deliveredAt, windowDays);
    const alreadyReturned = Number(item.returnedQuantity) || 0;
    const available = Math.max(0, (Number(item.quantity) || 0) - alreadyReturned);

    let reason = '';
    let returnable = true;
    if (!product) {
      returnable = false;
      reason = 'This product is no longer listed';
    } else if (product.returnPolicy?.isReturnable !== true) {
      returnable = false;
      reason = 'This product is not returnable';
    } else if (!expiresAt || expiresAt <= now) {
      returnable = false;
      reason = windowDays > 0 ? `Return window of ${windowDays} days has closed` : 'No return window on this product';
    } else if (available <= 0) {
      returnable = false;
      reason = 'Already returned';
    }

    return {
      index,
      productId: key,
      name: item.name,
      returnable,
      windowDays,
      expiresAt,
      availableQuantity: available,
      policyNote: product?.returnPolicy?.policyNote || '',
      reason,
    };
  });

  const openLines = lines.filter((l) => l.returnable);
  if (openLines.length === 0) {
    return { eligible: false, reason: 'No item in this order can be returned', windowExpiresAt: null, lines };
  }

  // The order stays open until its longest-dated returnable line closes.
  const windowExpiresAt = openLines.reduce(
    (latest, l) => (!latest || (l.expiresAt && l.expiresAt > latest) ? l.expiresAt : latest),
    null
  );
  return { eligible: true, reason: '', windowExpiresAt, lines };
};

/**
 * What admin charges to collect a return from the customer's home. Deliberately
 * unrelated to the order's own delivery charge: this is a fresh service the
 * customer is buying now, and returning to the store instead costs nothing.
 */
export const resolveReturnPickupFee = (rewardConfig) => {
  const fee = Number(rewardConfig?.returnPickupFee);
  return Number.isFinite(fee) && fee >= 0 ? r2(fee) : 49;
};

/**
 * The two ways a customer can send an item back, with what each costs. Shown on
 * the return screen so the fee is visible before they commit to anything.
 */
export const returnPickupOptions = (rewardConfig) => [
  {
    mode: 'RIDER',
    label: 'Get it picked up from home',
    fee: resolveReturnPickupFee(rewardConfig),
    description: 'A rider collects it from your address. Pickup charges apply and are paid now.',
  },
  {
    mode: 'IN_STORE',
    label: 'Return at store',
    fee: 0,
    description: 'Drop it at the store yourself and show your return code. No charges.',
  },
];

/**
 * Read the customer's chosen mode, accepting the plainer words the apps use.
 * Returns null for anything unrecognised so the caller can reject it rather than
 * silently defaulting someone into a fee they did not pick.
 */
export const normalizeReturnPickupMode = (input) => {
  const raw = String(input || '').trim().toUpperCase();
  if (['RIDER', 'HOME', 'HOME_PICKUP', 'PICKUP'].includes(raw)) return 'RIDER';
  if (['IN_STORE', 'STORE', 'SELF', 'SELF_DROP', 'DROP_OFF'].includes(raw)) return 'IN_STORE';
  return null;
};

/**
 * The shop a customer must take an in-store return to. Snapshotted onto the
 * request so a later edit of the seller's profile cannot move the goalposts.
 */
export const buildReturnLocation = (order, vendor) => {
  const snap = order?.storeLocation || {};
  const addr = vendor?.address || {};
  const coordinates = Array.isArray(snap.coordinates) && snap.coordinates.length === 2
    ? snap.coordinates
    : Array.isArray(vendor?.location?.coordinates) && vendor.location.coordinates.length === 2
      ? vendor.location.coordinates
      : undefined;

  return {
    storeName: snap.storeName || vendor?.storeName || order?.storeName || '',
    fullAddress: snap.fullAddress || addr.fullAddress || addr.street || '',
    landmark: snap.landmark || addr.landmark || '',
    city: snap.city || addr.city || '',
    state: snap.state || addr.state || '',
    pincode: snap.pincode || addr.pincode || '',
    phone: snap.phone || vendor?.phone || '',
    coordinates,
    hours: snap.hours || '',
  };
};

/**
 * What a set of returned units is worth.
 *
 * Each requested line is { index, quantity }. Tax comes back in proportion to
 * the units returned, using the GST frozen on that order line at checkout, so a
 * later rate change cannot alter an old refund.
 */
export const computeRefundForItems = ({ order, requested = [], rewardConfig }) => {
  const items = order?.items || [];
  const lines = [];
  let itemsAmount = 0;
  let taxAmount = 0;
  let pointsReversal = 0;

  for (const req of requested) {
    const item = items[req.index];
    if (!item) continue;
    const delivered = Number(item.quantity) || 0;
    const alreadyReturned = Number(item.returnedQuantity) || 0;
    const quantity = Math.max(0, Math.min(Number(req.quantity) || 0, delivered - alreadyReturned));
    if (quantity <= 0) continue;

    const share = delivered > 0 ? quantity / delivered : 0;
    const price = Number(item.price) || 0;
    // An inclusive-priced line already contains its GST, so refunding the line
    // value refunds the tax with it — do not add it a second time.
    const lineRefund = r2(price * quantity);
    const taxRefund = item.priceIncludesGst ? 0 : r2((Number(item.taxAmount) || 0) * share);
    const linePoints = r2((Number(item.cashbackPoints) || 0) * share);

    itemsAmount = r2(itemsAmount + lineRefund);
    taxAmount = r2(taxAmount + taxRefund);
    pointsReversal = r2(pointsReversal + linePoints);

    lines.push({
      productId: item.productId,
      name: item.name,
      image: item.image,
      sku: item.sku || '',
      variant: item.variant || '',
      price,
      quantity,
      lineRefund,
      taxRefund,
      pointsReversal: linePoints,
    });
  }

  // Delivery was actually performed, so its charge is kept unless admin says otherwise.
  const everyUnitReturned =
    lines.length > 0 &&
    items.every((item, i) => {
      const asked = lines.find((_, li) => requested[li]?.index === i);
      const quantity = asked?.quantity || 0;
      return quantity + (Number(item.returnedQuantity) || 0) >= (Number(item.quantity) || 0);
    });
  const deliveryRefund =
    rewardConfig?.refundDeliveryChargeOnReturn && everyUnitReturned ? r2(order?.deliveryCharge || 0) : 0;

  // Points the customer redeemed on this order come back in proportion to the
  // share of the order's item value that is being returned.
  const orderItemTotal = r2(items.reduce((sum, it) => sum + (Number(it.price) || 0) * (Number(it.quantity) || 0), 0));
  const valueShare = orderItemTotal > 0 ? itemsAmount / orderItemTotal : 0;
  const pointsRefund = r2((Number(order?.pointsRedeemed) || 0) * valueShare);

  // The platform fee is NEVER refunded: the platform performed its service when
  // the order was taken. It is reported so the customer can be shown plainly why
  // the refund is smaller than what they paid.
  const platformFeeRetained = r2(order?.platformFee || 0);

  // The customer paid part of the bill with points; refund only the cash part.
  const grossRefund = r2(itemsAmount + taxAmount + deliveryRefund);
  const totalAmount = r2(Math.max(0, grossRefund - pointsRefund));

  return {
    lines,
    itemsAmount,
    taxAmount,
    deliveryRefund,
    platformFeeRetained,
    totalAmount,
    pointsReversal,
    pointsRefund,
    fullReturn: everyUnitReturned,
  };
};

/**
 * Who refunds the customer, and how.
 *
 * Whoever held the money pays it back: an online payment was captured by admin
 * through Razorpay, so admin refunds to source; COD cash sat in the seller's
 * till, so the customer's wallet is credited and the seller's ledger is debited.
 */
export const resolveRefundBearer = (order) => {
  const paidOnline = order?.razorpay?.status === 'CAPTURED' && order?.paymentStatus === 'PAID';
  if (paidOnline) {
    return { bearer: 'ADMIN', method: 'ORIGINAL', note: 'Refunded to the original payment method' };
  }
  return { bearer: 'SELLER', method: 'WALLET', note: 'Credited to the Zeebac wallet; seller ledger debited' };
};
