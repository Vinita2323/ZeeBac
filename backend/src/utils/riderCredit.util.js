import mongoose from 'mongoose';
import DeliveryPartner from '../models/DeliveryPartner.js';
import Order from '../models/Order.js';
import DeliveryPayoutConfig from '../models/DeliveryPayoutConfig.js';
import { calculateDeliveryPayout } from './deliveryPayout.util.js';
import { notifyRider } from './riderNotify.util.js';
import logger from './logger.js';

// ─────────────────────────────────────────────────────────────
// Rider credit for a delivered order — ATOMIC and IDEMPOTENT.
//
// One findOneAndUpdate does $inc (earnings, deliveries, COD cash) + $push (ledger)
// and only matches if this order has not been credited yet. This replaces the
// old load → mutate → rider.save() flow, which could silently lose the credit
// (e.g. a failed/conflicting save after the order was already marked DELIVERED).
// ─────────────────────────────────────────────────────────────

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const isCashOrder = (order) =>
  ['CASH', 'COD', 'Cash', 'cash', 'cod'].includes(order?.paymentMethod);

/**
 * @returns updated rider doc (lean) when credited now, or null if this order was already credited.
 */
export const creditRiderForDeliveredOrder = async ({ riderId, order, deliveryPayout, tip = 0, collectedCash = 0, session = null }) => {
  const payout = r2(r2(deliveryPayout) + r2(tip));
  const cash = r2(collectedCash);
  const now = new Date();

  const entries = [];
  // Newest first (matches the old unshift order: payout on top, then cash)
  entries.push({
    orderId: order.orderId,
    amount: payout,
    type: 'DELIVERY_PAYOUT',
    description: `Delivery payout for Order #${order.orderId} (${order.storeName || 'Store'}) • ${order.deliveryDistanceKm || 2.0} km${tip > 0 ? ` (incl. ₹${tip} customer tip)` : ''}`,
    distanceKm: order.deliveryDistanceKm || 2.0,
    breakdown: { ...(order.deliveryPayoutBreakdown || {}), tipAmount: r2(tip) },
    date: now,
  });
  if (cash > 0) {
    entries.push({
      orderId: order.orderId,
      amount: cash,
      type: 'COD_CASH_COLLECTED',
      description: `COD Cash collected on Order #${order.orderId}`,
      date: now,
    });
  }

  const inc = { completedDeliveries: 1, totalEarnings: payout };
  if (cash > 0) inc.cashInHand = cash;

  const updated = await DeliveryPartner.findOneAndUpdate(
    {
      _id: riderId,
      earningsLedger: { $not: { $elemMatch: { orderId: order.orderId, type: 'DELIVERY_PAYOUT' } } },
    },
    {
      $inc: inc,
      $push: { earningsLedger: { $each: entries, $position: 0 } },
      $set: { activeOrderId: null },
    },
    { new: true, session: session || undefined }
  ).lean();

  if (updated) {
    logger.info(`[RiderCredit] Rider ${riderId} credited ₹${payout}${cash > 0 ? ` + COD cash ₹${cash}` : ''} for ${order.orderId}`);
  }
  return updated;
};

/**
 * The rider made the trip but the customer cancelled, refused or was unavailable: pay the trip
 * like a delivery, so admin settles it in the normal payout run (no tip, no delivery count).
 * Idempotent per order.
 * @returns the trip payout amount
 */
export const creditRiderForReturnTrip = async ({ riderId, order, reason }) => {
  let payout = Number(order.deliveryPayout);
  if (!payout || payout <= 0) {
    const info = calculateDeliveryPayout(order.deliveryDistanceKm || 2.0, await DeliveryPayoutConfig.getEffectiveConfig());
    payout = info.totalPayout;
    order.deliveryPayout = payout;
    order.deliveryDistanceKm = info.distanceKm;
    order.deliveryPayoutBreakdown = info;
    await order.save();
  }
  payout = r2(payout);
  const result = await DeliveryPartner.updateOne(
    { _id: riderId, earningsLedger: { $not: { $elemMatch: { orderId: order.orderId, type: 'DELIVERY_PAYOUT' } } } },
    {
      $push: {
        earningsLedger: {
          $each: [
            {
              orderId: order.orderId,
              amount: payout,
              type: 'DELIVERY_PAYOUT',
              description: `Return trip payout for Order #${order.orderId} (${order.storeName}) • ${reason}`,
              distanceKm: order.deliveryDistanceKm || 2.0,
              breakdown: { ...(order.deliveryPayoutBreakdown || {}), tipAmount: 0, failedDelivery: true },
              date: new Date(),
            },
          ],
          $position: 0,
        },
      },
      $inc: { totalEarnings: payout },
    }
  );
  if (result.modifiedCount) {
    notifyRider({ riderId, type: 'rider_payout', title: `Return trip paid: ₹${payout}`, message: `Order #${order.orderId} was returned (${reason}). The trip is added to your earnings.`, referenceId: order._id, referenceType: 'Order' });
  }
  return payout;
};

// Only repair recent misses, so very old historical/test orders are never re-credited.
const RECONCILE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Self-heal: credit any recently DELIVERED order assigned to this rider whose payout
 * never reached the rider's ledger. Safe to call repeatedly (idempotent).
 * @returns number of orders repaired
 */
export const reconcileRiderDeliveredOrders = async (rider) => {
  if (!rider?._id) return 0;
  const since = new Date(Date.now() - RECONCILE_WINDOW_MS);
  const creditedIds = new Set(
    (rider.earningsLedger || []).filter((e) => e.type === 'DELIVERY_PAYOUT').map((e) => e.orderId)
  );

  const idStr = String(rider._id);
  const idMatch = mongoose.isValidObjectId(idStr) ? [idStr, new mongoose.Types.ObjectId(idStr)] : [idStr];
  const orders = await Order.find({
    orderStatus: 'DELIVERED',
    'riderDetails.riderId': { $in: idMatch },
    'riderDetails.deliveredAt': { $gte: since },
  }).lean();

  let repaired = 0;
  for (const order of orders) {
    if (creditedIds.has(order.orderId)) continue;
    const collectedCash = isCashOrder(order) ? r2(order.finalPayableAmount || order.totalAmount || 0) : 0;
    const done = await creditRiderForDeliveredOrder({
      riderId: rider._id,
      order,
      deliveryPayout: Number(order.deliveryPayout) || 0,
      tip: Number(order.tipAmount) || 0,
      collectedCash,
    });
    if (done) {
      repaired += 1;
      logger.warn(`[RiderCredit] Repaired missing rider credit for delivered order ${order.orderId} (rider ${rider._id})`);
    }
  }
  return repaired;
};
