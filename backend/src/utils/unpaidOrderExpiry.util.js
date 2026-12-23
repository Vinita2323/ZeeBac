// Abandoned-checkout cleanup.
//
// An order row is written BEFORE the customer pays, because Razorpay (delivery)
// and the store UPI intent (pickup) both need an order id and amount to attach
// the payment to. If the customer closes the payment sheet without paying, that
// row would otherwise sit at PLACED / PENDING forever and keep showing up in the
// app as a live order the customer never paid for.
//
// This sweep cancels those rows once they are old enough. Points redeemed at
// checkout are refunded by cancelOrder, stock was never taken (the store only
// takes stock when it accepts, and it never sees an unpaid order), and a paid
// order can never be caught here because the filter requires PENDING.
import Order from '../models/Order.js';
import { cancelOrder } from './orderCancellation.util.js';
import { sendNotification } from '../services/notification.service.js';
import { getIO } from './../socket/socket.js';
import logger from './logger.js';

// How long a customer gets to finish paying before the order is dropped.
export const UNPAID_ORDER_TTL_MINUTES = Number(process.env.UNPAID_ORDER_TTL_MINUTES || 30);

const UNPAID_METHODS = ['ONLINE', 'RAZORPAY', 'UPI', 'UPI_INTENT'];

/** Orders waiting on a payment that was started but never completed. */
export const findExpiredUnpaidOrders = (now = Date.now(), ttlMinutes = UNPAID_ORDER_TTL_MINUTES) => {
  const cutoff = new Date(now - ttlMinutes * 60 * 1000);
  return Order.find({
    paymentStatus: 'PENDING',
    paymentMethod: { $in: UNPAID_METHODS },
    orderStatus: 'PLACED',
    'razorpay.status': { $ne: 'CAPTURED' },
    createdAt: { $lt: cutoff },
    // The customer says they paid the store and the store has yet to answer:
    // cancelling now could drop an order that really was paid for.
    'upiDetails.submittedUtr': { $in: [null, ''] },
    // The store said "not received": give the customer a full window to fix it.
    $or: [{ 'upiDetails.notReceivedAt': null }, { 'upiDetails.notReceivedAt': { $lt: cutoff } }],
  }).limit(200);
};

export const expireUnpaidOrders = async ({ now = Date.now(), ttlMinutes = UNPAID_ORDER_TTL_MINUTES } = {}) => {
  const stale = await findExpiredUnpaidOrders(now, ttlMinutes);
  let cancelled = 0;

  for (const order of stale) {
    try {
      await cancelOrder({
        order,
        cancelledBy: 'SYSTEM',
        reason: 'Payment was not completed in time, so the order was not placed.',
        chargeCustomer: false,
      });
      cancelled += 1;

      try {
        const payload = {
          orderId: order.orderId,
          orderStatus: 'CANCELLED',
          paymentStatus: order.paymentStatus,
          cancellationReason: order.cancellationReason,
        };
        getIO().to(`user_${order.customerId}`).emit('order:status', payload);
        getIO().to(`user:${order.customerId}`).emit('order:status', payload);
      } catch {
        // socket not up (tests / boot) — the next app refresh picks up the change
      }

      sendNotification({
        recipientId: order.customerId,
        recipientType: 'user',
        type: 'system',
        title: 'Order not placed',
        message: `We did not receive the payment for order #${order.orderId}, so it was not placed. Your items are still in your cart.`,
        referenceId: order._id,
        referenceType: 'Order',
      }).catch(() => {});
    } catch (err) {
      logger.warn(`[unpaidOrderExpiry] could not cancel ${order.orderId}: ${err.message}`);
    }
  }

  if (cancelled > 0) logger.info(`[unpaidOrderExpiry] cancelled ${cancelled} unpaid order(s) older than ${ttlMinutes}m`);
  return { scanned: stale.length, cancelled };
};

let sweepTimer = null;

export const startUnpaidOrderExpirySweep = ({ intervalMs = 5 * 60 * 1000, firstRunDelayMs = 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const run = () => expireUnpaidOrders().catch((e) => logger.warn(`[unpaidOrderExpiry] ${e.message}`));
  setTimeout(run, firstRunDelayMs).unref?.();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
  logger.info(`[unpaidOrderExpiry] sweep scheduled every 5m (TTL ${UNPAID_ORDER_TTL_MINUTES}m)`);
};
