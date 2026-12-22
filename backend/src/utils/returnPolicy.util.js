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

/** What admin owes a rider who made the trip and found the item did not match. */
export const resolveFailedReturnRiderPayment = (rewardConfig) => {
  const fee = Number(rewardConfig?.failedReturnRiderPayment);
  return Number.isFinite(fee) && fee >= 0 ? r2(fee) : 30;
};

/** The flat fee admin pays a rider for a completed return pickup. */
export const resolveRiderReturnEarning = (rewardConfig) => {
  const fee = Number(rewardConfig?.riderReturnEarning);
  return Number.isFinite(fee) && fee >= 0 ? r2(fee) : 30;
};

/**
 * Did the customer's money go straight to the seller, never touching ZeeBac?
 *
 * Three ways that happens: the customer scanned the seller's own UPI QR for a
 * delivery order (UPI_INTENT), they paid at the counter by UPI when collecting a
 * store pickup, or they paid that pickup in cash. In all three the seller has
 * the money in their own account or till, so ZeeBac has nothing to refund and no
 * seller credit to reverse — the seller hands it back in person.
 *
 * Mirrors getCollectionMode() in sellerSettlement.util.js, which decides the same
 * question from the settlement side; kept pure here so the return screens can ask
 * it without loading the settlement machinery.
 */
export const isSellerDirectPayment = (order) => {
  const method = order?.paymentMethod;
  // Cart payments land in admin's Razorpay account, pickup or delivery alike.
  if (method === 'ONLINE' || method === 'RAZORPAY') return false;
  // Points are ZeeBac's own currency and are settled centrally.
  if (method === 'ZEEBAC_POINTS') return false;
  // Collected at the shop: counter UPI or cash, either way into the seller's hands.
  if (order?.fulfillmentType === 'pickup') return true;
  // COD on a delivery: the rider collects it on admin's behalf.
  if (method === 'CASH') return false;
  return true; // UPI_INTENT — paid directly to the seller's VPA
};

/**
 * The two ways a customer can send an item back, with what each costs, and
 * whether each is actually open to them on this order.
 *
 * Home pickup is withdrawn in two cases, both of which would otherwise leave the
 * customer worse off or the money in the wrong hands:
 *
 *   1. The order was paid straight to the seller. There is no ZeeBac-held money
 *      to refund, so the return has to end at the seller's counter, where they
 *      hand the money back themselves.
 *   2. The eligible refund would not exceed the pickup fee. Paying ₹49 to
 *      recover ₹30 is not a service worth selling, so only the free store
 *      drop-off is offered.
 *
 * `estimatedRefund` is the cash the customer would get back. Pass it where it is
 * known (a specific set of lines); leave it undefined to describe the order
 * before any item has been picked, and rule 2 is simply not applied yet.
 */
export const returnPickupOptions = (rewardConfig, { order, estimatedRefund } = {}) => {
  const fee = resolveReturnPickupFee(rewardConfig);
  const sellerDirect = order ? isSellerDirectPayment(order) : false;
  const belowFee =
    Number.isFinite(Number(estimatedRefund)) && r2(Number(estimatedRefund)) <= fee;

  let riderUnavailableReason = '';
  if (sellerDirect) {
    riderUnavailableReason =
      'You paid this order directly to the store, so they refund you in person at the counter.';
  } else if (belowFee) {
    riderUnavailableReason = `The ₹${fee} pickup charge is not less than your ₹${r2(
      Number(estimatedRefund)
    )} refund, so home pickup is not worth it. A store drop-off is free.`;
  }

  return [
    {
      mode: 'RIDER',
      label: 'Get it picked up from home',
      fee,
      description: 'A rider collects it from your address. Pickup charges apply and are paid now.',
      available: !riderUnavailableReason,
      unavailableReason: riderUnavailableReason,
    },
    {
      mode: 'IN_STORE',
      label: 'Return at store',
      fee: 0,
      description: sellerDirect
        ? 'Drop it at the store yourself. The store checks it and refunds you on the spot.'
        : 'Drop it at the store yourself and show your return code. No charges.',
      available: true,
      unavailableReason: '',
    },
  ];
};

/**
 * Why this order's customer may not use home pickup, or '' when they may.
 * The single source of truth for that rule, so the return screen and the
 * endpoint that creates the request cannot disagree about it.
 */
export const riderPickupBlockedReason = (args) =>
  returnPickupOptions(args.rewardConfig, args).find((o) => o.mode === 'RIDER')?.unavailableReason || '';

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
 * Whoever held the money pays it back:
 *   - captured online through admin's Razorpay → admin refunds to source;
 *   - paid straight to the seller's own UPI or till → the seller refunds in
 *     person, by UPI or cash, and it is recorded rather than moved by us. No
 *     wallet credit and no admin-funded refund: ZeeBac never held this money,
 *     and crediting the wallet would pay the customer twice;
 *   - COD cash the rider collected on admin's behalf and passed to the seller's
 *     ledger → the customer's wallet is credited and that ledger is debited.
 */
export const resolveRefundBearer = (order) => {
  const paidOnline = order?.razorpay?.status === 'CAPTURED' && order?.paymentStatus === 'PAID';
  if (paidOnline) {
    return { bearer: 'ADMIN', method: 'ORIGINAL', note: 'Refunded to the original payment method' };
  }
  if (isSellerDirectPayment(order)) {
    return {
      bearer: 'SELLER',
      method: 'SELLER_DIRECT',
      note: 'Refunded by the store directly, by UPI or cash, at their counter',
    };
  }
  return { bearer: 'SELLER', method: 'WALLET', note: 'Credited to the Zeebac wallet; seller ledger debited' };
};

const UPI_ID_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/**
 * Where the customer wants a return refunded, as they type it on the return
 * form. Admin pays it by hand, so it must be complete and well-formed: a UPI
 * ID, or a bank account with holder name, number and IFSC.
 *
 * @returns {{ ok: true, value: object } | { ok: false, message: string }}
 */
export const normalizeRefundPayoutDestination = (input) => {
  const type = String(input?.type || '').trim().toUpperCase();
  if (type === 'UPI') {
    const upiId = String(input.upiId || '').trim();
    if (!UPI_ID_RE.test(upiId)) return { ok: false, message: 'Enter a valid UPI ID for your refund, like name@okaxis' };
    return { ok: true, value: { type: 'UPI', upiId } };
  }
  if (type === 'BANK') {
    const accountHolderName = String(input.accountHolderName || '').trim().slice(0, 100);
    const accountNumber = String(input.accountNumber || '').replace(/\s+/g, '');
    const ifscCode = String(input.ifscCode || '').trim().toUpperCase();
    const bankName = String(input.bankName || '').trim().slice(0, 100);
    if (accountHolderName.length < 2) return { ok: false, message: 'Enter the account holder name for your refund' };
    if (!/^\d{9,18}$/.test(accountNumber)) return { ok: false, message: 'Enter a valid bank account number (9–18 digits)' };
    if (!IFSC_RE.test(ifscCode)) return { ok: false, message: 'Enter a valid IFSC code, like SBIN0001234' };
    return { ok: true, value: { type: 'BANK', accountHolderName, accountNumber, ifscCode, bankName } };
  }
  return { ok: false, message: 'Tell us where to send your refund: a UPI ID or a bank account' };
};
