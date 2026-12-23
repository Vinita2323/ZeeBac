/**
 * Zeebac Points – cancellation charge & redemption rules.
 *
 * 1. Cancelling before Out for Delivery is free for every store type.
 * 2. After Out for Delivery (customer cancels in the app, or the rider returns the order
 *    because the customer is unavailable / refused):
 *      restaurant / instant food → the full order amount
 *      every other store         → the order's delivery charge only (nothing if delivery was free)
 * 3. The charge is kept back from an online payment first; anything the payment does not cover
 *    (COD, or an order part-paid with points) is deducted from the points wallet.
 * 4. If the customer does not have enough points the balance goes negative (e.g. 200 - 500 = -300).
 * 5. A customer can redeem points only when their balance is at least the minimum (default 100).
 */
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import RewardConfig from '../models/RewardConfig.js';
import User from '../models/User.js';
import { r2 } from './orderPricing.util.js';

export const LATE_CANCEL_STAGES = ['OUT_FOR_DELIVERY', 'ARRIVED_AT_CUSTOMER'];
export const DEFAULT_MIN_REDEEMABLE_POINTS = 100;

const RESTAURANT_RE = /restaurant|caf[eé]|dining|cloud\s*kitchen|dhaba|eatery|bakery|sweet\s*shop|fast\s*food|food\s*court|\bqsr\b|instant\s*food/i;

/** Restaurant / instant food store? Grocery & packaged-food stores are NOT restaurants. */
export const isRestaurantVendor = (vendor) => {
  if (!vendor) return false;
  const text = [vendor.category, vendor.subCategory, vendor.businessCategory, vendor.storeType].filter(Boolean).join(' ');
  return RESTAURANT_RE.test(text);
};

export const isCodDeliveryOrder = (order) =>
  order?.fulfillmentType === 'delivery' && ['CASH', 'COD', 'Cash'].includes(order?.paymentMethod);

export const isOnlinePaidOrder = (order) => order?.razorpay?.status === 'CAPTURED' && order?.paymentStatus === 'PAID';

/** Online money still held for this order, i.e. not already refunded or being refunded. */
export const onlineAmountHeld = (order) => {
  if (!isOnlinePaidOrder(order)) return 0;
  const paid = Number(order.razorpay.amountPaid || order.finalPayableAmount || 0);
  const pending = (order.refunds || []).filter((r) => r.status === 'PENDING').reduce((sum, r) => sum + Number(r.amount || 0), 0);
  return Math.max(0, r2(paid - Number(order.refundedAmount || 0) - pending));
};

/**
 * The whole bill: points used + money payable. `totalAmount` is NOT the bill on orders placed
 * from the cart; it holds the item total without delivery, packaging, fees and tax.
 */
const fullBillAmount = (order) =>
  r2(Number(order.finalPayableAmount || 0) + Number(order.pointsRedeemed || 0)) || r2(order.totalAmount);

/**
 * What a cancel/return would cost the customer right now (pure, no DB writes), and where it is taken from.
 * @returns {{ applies: boolean, amount: number, fromPayment: number, fromPoints: number,
 *             basis: 'ENTIRE_ORDER'|'DELIVERY_CHARGE'|null, reason: string }}
 */
export const computeLateCancellationPenalty = (order, vendor) => {
  const none = (reason, basis = null) => ({ applies: false, amount: 0, fromPayment: 0, fromPoints: 0, basis, reason });
  if (order?.fulfillmentType !== 'delivery') return none('Not a delivery order');
  if (!LATE_CANCEL_STAGES.includes(order.orderStatus)) {
    return none('Order is not out for delivery yet, so cancelling is free');
  }
  const paidByPoints = Number(order.pointsRedeemed || 0) > 0 && r2(order.finalPayableAmount) === 0;
  if (!isCodDeliveryOrder(order) && !isOnlinePaidOrder(order) && !paidByPoints) {
    return none('No cash-on-delivery, online or points payment to charge against');
  }

  const isFood = isRestaurantVendor(vendor);
  const basis = isFood ? 'ENTIRE_ORDER' : 'DELIVERY_CHARGE';
  const amount = isFood ? fullBillAmount(order) : r2(order.deliveryCharge);
  if (!(amount > 0)) return none('Delivery was free on this order, so nothing is charged', basis);

  const fromPayment = Math.min(amount, onlineAmountHeld(order));
  return {
    applies: true,
    amount,
    fromPayment,
    fromPoints: r2(amount - fromPayment),
    basis,
    reason: isFood
      ? 'Food order closed after Out for Delivery: full order amount charged'
      : 'Order closed after Out for Delivery: delivery charge collected',
  };
};

/**
 * Records the charge on the order and deducts its points part from the wallet. Balance may go negative.
 * Idempotent per order (order.lateCancellationPenalty.applied + unique WalletTransaction key).
 * Mutates order.lateCancellationPenalty — caller saves the order (same session).
 * @param {object} p.charge  result of computeLateCancellationPenalty, taken BEFORE the status changed
 * @param {string} p.stage   orderStatus at that moment
 */
export const applyLateCancellationPenalty = async ({ order, charge, stage, session = null, actor = 'CUSTOMER' }) => {
  if (order.lateCancellationPenalty?.applied) {
    return { applied: false, duplicate: true, amount: 0, fromPayment: 0, fromPoints: 0 };
  }
  const { applies, ...details } = charge;
  if (!applies) {
    order.lateCancellationPenalty = { ...details, applied: false, stage };
    return { ...details, applied: false };
  }

  let balanceAfter;
  if (charge.fromPoints > 0) {
    const opts = session ? { session } : {};
    const customer = await User.findById(order.customerId).select('zeebacId').session(session || null);
    const ownerType = { $in: ['User', 'user', 'Customer', 'customer'] };
    // Upsert without any welcome balance: a missing wallet starts at 0 and goes to -amount.
    const wallet = await Wallet.findOneAndUpdate(
      { ownerId: order.customerId, ownerType },
      { $inc: { balance: -charge.fromPoints }, $setOnInsert: { ownerType: 'User', ownerZeebacId: customer?.zeebacId || 'USER' } },
      { ...opts, upsert: true, new: true }
    );
    balanceAfter = r2(wallet.balance);
    await WalletTransaction.create(
      [
        {
          walletId: wallet._id,
          ownerId: order.customerId,
          ownerType: 'User',
          type: 'debit',
          category: 'cancellation_penalty',
          amount: charge.fromPoints,
          balanceAfter,
          referenceId: order._id,
          referenceType: 'Order',
          description: `${charge.fromPoints} points deducted: Order ${order.orderId} closed after Out for Delivery (${
            charge.basis === 'ENTIRE_ORDER' ? 'full order amount' : 'delivery charge'
          })`,
          idempotencyKey: `LATE_CANCEL_PENALTY:${order._id}`,
        },
      ],
      opts
    );
  }

  order.lateCancellationPenalty = { ...details, applied: true, stage, actor, appliedAt: new Date(), balanceAfter };
  return { ...details, applied: true };
};

// ─── Minimum redemption ─────────────────────────────────────────────────────

export const getMinRedeemablePoints = async () => {
  const cfg = await RewardConfig.findOne().select('minRedeemablePoints').lean();
  const v = Number(cfg?.minRedeemablePoints);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_MIN_REDEEMABLE_POINTS;
};

/** null when allowed, otherwise a customer-facing message. */
export const redemptionBlockedReason = (balance, minPoints) => {
  const bal = r2(balance || 0);
  if (bal < minPoints) {
    return `You need at least ${minPoints} Zeebac Points to redeem. Your balance is ${bal} points.`;
  }
  return null;
};
