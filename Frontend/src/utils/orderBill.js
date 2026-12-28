import { getOrderGstLabel } from './orderGst';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** 1234.5 -> "1,234.50"; 1234 -> "1,234" */
export const formatBillAmount = (n) => {
  const v = r2(n);
  return v.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
};

/**
 * Shown when no GST was recorded on the order. Names no GST amount, because a
 * seller without a GSTIN must not claim to have collected GST.
 */
export const NO_SEPARATE_TAX_NOTE = 'Item prices are inclusive of all taxes.';

/** Every amount that makes up an order's bill, exactly as it was charged. */
export const getOrderBill = (order) => {
  const isPickup = order.fulfillmentType === 'pickup';
  const subtotal = order.itemTotal || (order.items || []).reduce((s, it) => s + it.price * it.quantity, 0);
  const points = r2(order.pointsRedeemed);
  const payable = r2(order.finalPayableAmount ?? order.totalAmount);

  const charges = [{ label: 'Items Subtotal', amount: r2(subtotal) }];
  if (!isPickup || order.deliveryCharge > 0) {
    charges.push({ label: 'Delivery Charge', amount: r2(order.deliveryCharge), freeWhenZero: true });
  }
  if (order.packagingCharge > 0) charges.push({ label: 'Packaging & Handling', amount: r2(order.packagingCharge) });
  if (order.platformFee > 0) charges.push({ label: 'Platform Fee', amount: r2(order.platformFee) });
  if (order.taxAmount > 0) charges.push({ label: getOrderGstLabel(order, 'GST'), amount: r2(order.taxAmount), isGst: true });
  if (order.tipAmount > 0) charges.push({ label: 'Delivery Partner Tip', amount: r2(order.tipAmount) });

  return {
    charges,
    includedTax: r2(order.includedTaxAmount),
    hasGst: order.taxAmount > 0 || order.includedTaxAmount > 0,
    // order.totalAmount is the items only, without GST or fees.
    total: r2(payable + points),
    points,
    payable,
    payableLabel: ['PAID', 'REFUNDED'].includes(order.paymentStatus) ? 'Amount Paid' : 'Amount Payable',
  };
};

/** Cashback on an order: what was actually credited once settled, else what was promised. */
export const getOrderCashback = (order) => r2(order?.cashbackIssued ?? order?.totalCashbackPoints);

export const PAYMENT_METHOD_LABELS = {
  CASH: 'Cash',
  ONLINE: 'Online',
  RAZORPAY: 'Online',
  UPI_INTENT: 'UPI to Store',
  ZEEBAC_POINTS: 'Zeebac Points',
};

/** A pickup order paid by UPI straight to the store, which the store has not confirmed yet. */
export const isStoreUpiUnconfirmed = (order) =>
  order?.fulfillmentType === 'pickup' &&
  order?.paymentMethod === 'UPI_INTENT' &&
  !['PAID', 'REFUNDED'].includes(order?.paymentStatus) &&
  !['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'].includes(order?.orderStatus);

/** The customer has sent their UTR and is waiting for the store to confirm the money. */
export const isWaitingForStoreToConfirm = (order) =>
  isStoreUpiUnconfirmed(order) && Boolean(order?.upiDetails?.submittedUtr);

/** The shop's current name and address. Customers are never shown its phone number. */
export const getOrderStore = (order) => ({
  name:
    order.storeContact?.name ||
    (typeof order.vendorId === 'object' && order.vendorId?.storeName) ||
    order.storeName ||
    'Partner Store',
  address: order.storeContact?.address || '',
});
