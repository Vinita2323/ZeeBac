/**
 * Refer & earn on cart orders.
 *
 * The referrer is paid once an order placed by the friend they invited has been
 * delivered, its return period has ended, and none of it was returned. No request
 * happens at the moment a return period ends, so a periodic sweep finds these orders.
 */
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Referral from '../models/Referral.js';
import ReturnRequest from '../models/ReturnRequest.js';
import RewardConfig from '../models/RewardConfig.js';
import User from '../models/User.js';
import { sendNotification } from '../services/notification.service.js';
import { evaluateOrderReturnEligibility } from './returnPolicy.util.js';
import { payReferralBonus } from './referral.util.js';
import { runInTransaction } from './sellerSettlement.util.js';
import logger from './logger.js';

// Orders placed before this rule existed do not pay a bonus, so the first run
// cannot pay out for the whole order history at once.
export const REFERRAL_ORDERS_FROM = new Date('2026-12-19T00:00:00+05:30');

// A return that ended this way never took anything back.
const RETURN_DID_NOT_HAPPEN = ['REJECTED', 'CANCELLED', 'PICKUP_FAILED'];

/** Delivered, past its return period, and with no return open or completed. */
export const isOrderFinalForReferral = async (order, { rewardConfig, now = new Date() } = {}) => {
  if (order.orderStatus !== 'DELIVERED') return false;
  const returned = await ReturnRequest.exists({ orderId: order._id, status: { $nin: RETURN_DID_NOT_HAPPEN } });
  if (returned) return false;
  const products = await Product.find({ _id: { $in: order.items.map((i) => i.productId).filter(Boolean) } })
    .select('returnPolicy')
    .lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  return !evaluateOrderReturnEligibility({ order, products: byId, rewardConfig, now }).eligible;
};

/** Pays every referral bonus that has become due. Returns how many were paid. */
export const runReferralOrderSweep = async (now = new Date()) => {
  const waiting = await Referral.find({ status: 'Signed Up', referredUserId: { $ne: null } }).select('referredUserId').lean();
  if (waiting.length === 0) return 0;

  const [orders, rewardConfig] = await Promise.all([
    Order.find({
      customerId: { $in: waiting.map((r) => r.referredUserId) },
      orderStatus: 'DELIVERED',
      paymentStatus: { $nin: ['FAILED', 'REFUNDED'] },
      createdAt: { $gte: REFERRAL_ORDERS_FROM },
    })
      .select('orderId customerId orderStatus items riderDetails.deliveredAt updatedAt finalPayableAmount')
      .sort({ createdAt: 1 })
      .lean(),
    RewardConfig.findOne(),
  ]);

  const paidFor = new Set();
  if (rewardConfig?.referralEnabled === false) return 0;
  const minOrder = Number(rewardConfig?.referralMinOrderAmount || 0);
  for (const order of orders) {
    const customerKey = String(order.customerId);
    if (paidFor.has(customerKey)) continue;
    // Below the admin's minimum order value: this one does not qualify.
    if (minOrder > 0 && Number(order.finalPayableAmount || 0) < minOrder) continue;
    try {
      if (!(await isOrderFinalForReferral(order, { rewardConfig, now }))) continue;
      const customer = await User.findById(order.customerId);
      if (!customer) continue;
      const award = await runInTransaction((session) => payReferralBonus({ session, customer }));
      if (!award) continue;
      paidFor.add(customerKey);
      logger.info(`[referralOrderSweep] Bonus paid for order ${order.orderId}`);
      await sendNotification({
        recipientId: award.referrerId,
        recipientType: 'customer',
        fcmTokens: award.referrerFcmTokens,
        type: 'referral',
        title: 'Referral Bonus Credited!',
        message: `₹${award.rewardAmount} has been added to your wallet because ${award.customerName || 'your friend'} completed an order using your referral!`,
        icon: 'group_add',
        referenceId: award.referralId,
        referenceType: 'Referral',
      });
      if (award.refereeReward > 0) {
        await sendNotification({
          recipientId: award.refereeId,
          recipientType: 'customer',
          fcmTokens: customer.fcmTokens || [],
          type: 'referral',
          title: 'Welcome Bonus Credited!',
          message: `₹${award.refereeReward} has been added to your wallet for joining ZeeBac with a friend's referral code.`,
          icon: 'redeem',
          referenceId: award.referralId,
          referenceType: 'Referral',
        });
      }
    } catch (e) {
      logger.error(`[referralOrderSweep] ${order.orderId}: ${e.message}`);
    }
  }
  return paidFor.size;
};

let sweepTimer = null;
export const startReferralOrderSweep = ({ intervalMs = 60 * 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const run = () => runReferralOrderSweep().catch((e) => logger.warn(`[referralOrderSweep] ${e.message}`));
  setTimeout(run, 30 * 1000).unref?.();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
  logger.info('[referralOrderSweep] running every hour');
};
