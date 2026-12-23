/**
 * Single cancellation path used by admin, store, customer and rider ("customer refused / returned").
 * In one transaction:
 *   1. refund of points the customer redeemed on this order
 *   2. status change + rider released, or sent back to the store if they hold the parcel
 *   3. refund of an online payment to the customer's Zeebac wallet, less any charge
 *   4. the rest of the charge deducted from points
 * The charge applies only after Out for Delivery, see pointsPolicy.util.js.
 */
import Order from '../models/Order.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { creditWallet } from './wallet.util.js';
import { applyLateCancellationPenalty, computeLateCancellationPenalty, onlineAmountHeld } from './pointsPolicy.util.js';
import { restoreOrderStock } from './orderStock.util.js';
import { runInTransaction } from './sellerSettlement.util.js';
import { sendNotification } from '../services/notification.service.js';
import logger from './logger.js';
import { notifyRider } from './riderNotify.util.js';
import { announceParcelReturnStarted, beginParcelReturn, PARCEL_WITH_RIDER_STAGES } from './parcelReturn.util.js';

export class CancellationError extends Error {
  constructor(message, code = 'CANCEL_NOT_ALLOWED', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const TERMINAL = ['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'];

/**
 * @param {object} p
 * @param {import('mongoose').Document} p.order
 * @param {'CUSTOMER'|'VENDOR'|'ADMIN'|'SYSTEM'} p.cancelledBy
 * @param {string} p.reason
 * @param {boolean} p.chargeCustomer  apply the late-cancel charge (customer-initiated cancel/return)
 * @param {'CANCELLED'|'FAILED_DELIVERY'} [p.finalStatus]
 * @param {string} [p.actor]  label stored on the penalty (CUSTOMER / RIDER / ADMIN)
 * @param {string} [p.actorId]
 * @param {number} [p.maxCharge]  the charge the customer agreed to; a higher one is refused instead of applied
 */
export const cancelOrder = async ({ order, cancelledBy, reason, chargeCustomer, finalStatus = 'CANCELLED', actor, actorId, maxCharge }) => {
  if (TERMINAL.includes(order.orderStatus)) {
    throw new CancellationError(`Order is already ${order.orderStatus.replaceAll('_', ' ').toLowerCase()}`, 'ALREADY_CLOSED');
  }

  const vendor = await Vendor.findById(order.vendorId).select('category subCategory businessCategory storeType storeName');
  let penalty = { applied: false, amount: 0, fromPayment: 0, fromPoints: 0 };
  let pointsRefunded = 0;
  let walletRefunded = 0;
  let parcelReturning = false;

  await runInTransaction(async (session) => {
    // Re-read inside the transaction so two concurrent cancels can't both pass.
    const fresh = await Order.findById(order._id).session(session || null);
    if (!fresh || TERMINAL.includes(fresh.orderStatus)) {
      throw new CancellationError('Order was already closed', 'ALREADY_CLOSED');
    }

    const stage = fresh.orderStatus;
    const charge = chargeCustomer ? computeLateCancellationPenalty(fresh, vendor) : null;
    if (charge && maxCharge !== undefined && charge.amount > maxCharge) {
      throw new CancellationError(
        `This order is now out for delivery. Cancelling it costs ₹${charge.amount}. Please check and confirm again.`,
        'CHARGE_CHANGED',
        409
      );
    }
    const heldOnline = onlineAmountHeld(fresh);

    if (fresh.pointsRedeemed > 0) {
      const customer = await User.findById(fresh.customerId).select('zeebacId').session(session || null);
      await creditWallet({
        session,
        ownerId: fresh.customerId,
        ownerType: 'User',
        ownerZeebacId: customer?.zeebacId,
        amount: fresh.pointsRedeemed,
        category: 'refund',
        description: `Refund of ${fresh.pointsRedeemed} Zeebac Points for cancelled Order ${fresh.orderId}`,
        referenceId: fresh._id,
        referenceType: 'Order',
      });
      pointsRefunded = fresh.pointsRedeemed;
    }

    if (charge?.fromPayment > 0) {
      // The part of the online payment kept back as the charge.
      fresh.paymentForfeited = {
        forfeited: true,
        amount: charge.fromPayment,
        reason: String(reason || '').trim(),
        at: new Date(),
      };
    }

    // Put back any stock taken when the store accepted the order.
    await restoreOrderStock(fresh, { session, reason: finalStatus === 'FAILED_DELIVERY' ? 'Returned by rider' : 'Order cancelled' });

    fresh.orderStatus = finalStatus;
    fresh.cancellationReason = String(reason || '').trim();
    fresh.cancelledBy = cancelledBy;
    fresh.cancelledAt = new Date();
    // The rider has the parcel: they stay on the job until the store has it back.
    parcelReturning = PARCEL_WITH_RIDER_STAGES.includes(stage) && (await beginParcelReturn({ order: fresh, session }));
    await fresh.save(session ? { session } : {});

    // Otherwise release the rider (if any) so they can take the next order.
    const riderPhone = fresh.riderDetails?.phone;
    if (riderPhone && !parcelReturning) {
      const rider = await DeliveryPartner.findOne({ phone: riderPhone, activeOrderId: fresh._id })
        .select('isOnline')
        .session(session || null);
      if (rider) {
        if (finalStatus === 'CANCELLED') {
          notifyRider({ riderId: rider._id, type: 'rider_order', title: `Order #${fresh.orderId} cancelled`, message: `${fresh.cancellationReason || 'The order was cancelled'}. You are free to take the next order.`, referenceId: fresh._id, referenceType: 'Order' });
        }
        await DeliveryPartner.updateOne(
          { _id: rider._id, activeOrderId: fresh._id },
          { $set: { activeOrderId: null, status: rider.isOnline ? 'AVAILABLE' : 'OFFLINE' } },
          session ? { session } : {}
        );
      }
    }

    // Online-paid order → what was paid goes back to the customer's Zeebac
    // wallet straight away (₹1 = 1 point), less any charge kept back.
    if (heldOnline > 0) {
      const amount = Math.round((heldOnline - (charge?.fromPayment || 0)) * 100) / 100;
      if (amount > 0) {
        const customer = await User.findById(fresh.customerId).select('zeebacId').session(session || null);
        await creditWallet({
          session,
          ownerId: fresh.customerId,
          ownerType: 'User',
          ownerZeebacId: customer?.zeebacId,
          amount,
          category: 'refund',
          description: `Refund of ₹${amount} to wallet for cancelled Order ${fresh.orderId}`,
          referenceId: fresh._id,
          referenceType: 'Order',
          idempotencyKey: `order-cancel-refund:${fresh._id}`,
        });
        fresh.refunds = fresh.refunds || [];
        fresh.refunds.push({
          refundId: `WALLET-${fresh.orderId}`,
          amount,
          status: 'PROCESSED',
          reason: `Order cancelled: ${fresh.cancellationReason}`,
          initiatedBy: actorId || undefined,
          processedAt: new Date(),
        });
        fresh.refundedAmount = Math.round((Number(fresh.refundedAmount || 0) + amount) * 100) / 100;
        fresh.paymentStatus = 'REFUNDED';
        await fresh.save(session ? { session } : {});
        walletRefunded = amount;
      }
    }

    // Last, so the wallet history shows the refunds before the deduction.
    if (charge) {
      penalty = await applyLateCancellationPenalty({ order: fresh, charge, stage, session, actor: actor || cancelledBy });
      await fresh.save(session ? { session } : {});
    }

    // Copy the committed state onto the caller's document.
    order.set(fresh.toObject());
  });

  if (parcelReturning) {
    announceParcelReturnStarted(order).catch((err) => logger.warn(`[Cancel] parcel return alerts failed: ${err.message}`));
  }

  if (walletRefunded > 0) {
    sendNotification({
      recipientId: order.customerId,
      recipientType: 'user',
      type: 'credit',
      title: 'Refund added to your wallet',
      message: `₹${walletRefunded} for cancelled order #${order.orderId} is now in your Zeebac wallet.`,
      referenceId: order._id,
      referenceType: 'transaction',
    }).catch((err) => logger.warn(`[Cancel] refund notification failed: ${err.message}`));
  }

  return { order, penalty, pointsRefunded, walletRefunded, parcelReturning };
};
