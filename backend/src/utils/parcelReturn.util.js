/**
 * A parcel that is with the rider when its order is cancelled or refused.
 *
 * The order is closed at once (refund, charge), but the job is not: the rider
 * keeps it on screen, takes the parcel back to the store and enters the code the
 * store reads out. Only then are they paid and free for the next order. Store
 * and admin are told where the parcel is at both ends.
 */
import crypto from 'crypto';
import Order from '../models/Order.js';
import Vendor from '../models/Vendor.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import DeliveryPayoutConfig from '../models/DeliveryPayoutConfig.js';
import { calculateDeliveryPayout } from './deliveryPayout.util.js';
import { creditRiderForReturnTrip } from './riderCredit.util.js';
import { runInTransaction } from './sellerSettlement.util.js';
import { notifyRider } from './riderNotify.util.js';
import { notifyAdmins } from './adminNotification.js';
import { sendNotification } from '../services/notification.service.js';
import { getIO } from '../socket/socket.js';
import logger from './logger.js';

export const PARCEL_WITH_RIDER_STAGES = ['PICKED_UP', 'OUT_FOR_DELIVERY', 'ARRIVED_AT_CUSTOMER'];
const MAX_WRONG_CODES = 5;
const LOCK_MINUTES = 10;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export class ParcelReturnError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const emitTo = (rooms, event, payload) => {
  try {
    const io = getIO();
    rooms.forEach((room) => io.to(room).emit(event, payload));
  } catch {
    // socket not up (tests / boot): the screens also poll
  }
};
const vendorRooms = (order) => [`vendor_${order.vendorId}`, `vendor:${order.vendorId}`];

/** Why the parcel is coming back, in words for the store, admin and rider. */
const whatHappened = (order) => {
  if (order.orderStatus === 'FAILED_DELIVERY') {
    const reason = String(order.cancellationReason || '').replace(/^Returned at delivery:\s*/, '');
    return `Order #${order.orderId} could not be delivered${reason ? ` (${reason})` : ''}.`;
  }
  return order.cancelledBy === 'CUSTOMER'
    ? `The customer cancelled order #${order.orderId}.`
    : `Order #${order.orderId} was cancelled by Zeebac.`;
};

/**
 * Called by cancelOrder inside its transaction, before the order is saved. Marks
 * the parcel as with the rider and freezes what the trip will pay.
 * @returns {Promise<boolean>} false when no rider holds the parcel
 */
export const beginParcelReturn = async ({ order, session }) => {
  const { riderId, phone } = order.riderDetails || {};
  if (!riderId && !phone) return false;
  const rider = await DeliveryPartner.findOne(riderId ? { _id: riderId } : { phone })
    .select('name phone vehicleNo activeOrderId')
    .session(session || null);
  if (!rider) return false;

  const config = await DeliveryPayoutConfig.getEffectiveConfig();
  if (!(Number(order.deliveryPayout) > 0)) {
    const info = calculateDeliveryPayout(order.deliveryDistanceKm || 2.0, config);
    order.deliveryPayout = info.totalPayout;
    order.deliveryDistanceKm = info.distanceKm;
    order.deliveryPayoutBreakdown = info;
  }
  const deliveryPay = r2(order.deliveryPayout);
  const returnCharge = r2(config.cancelledReturnCharge);
  order.parcelReturn = {
    status: 'WITH_RIDER',
    otp: String(crypto.randomInt(1000, 10000)),
    riderId: rider._id,
    riderName: rider.name,
    riderPhone: rider.phone,
    startedAt: new Date(),
    deliveryPay,
    returnCharge,
    riderEarning: r2(deliveryPay + returnCharge),
  };
  // Still on the job. Never pulled off another delivery they have already begun.
  await DeliveryPartner.updateOne(
    { _id: rider._id, $or: [{ activeOrderId: order._id }, { activeOrderId: null }] },
    { $set: { activeOrderId: order._id, status: 'BUSY' } },
    session ? { session } : {}
  );
  return true;
};

const tellVendor = async (order, title, message) => {
  const vendor = await Vendor.findById(order.vendorId).select('fcmTokens').lean();
  await sendNotification({
    recipientId: order.vendorId,
    recipientType: 'vendor',
    fcmTokens: vendor?.fcmTokens || [],
    type: 'system',
    title,
    message,
    referenceId: order._id,
    referenceType: 'Order',
    url: `/vendor/orders/${order.orderId}`,
    data: { orderId: String(order.orderId), role: 'vendor' },
    // Goods are on the move: this must land whatever the preferences say.
    bypassPreferences: true,
  });
};
const tellAdmins = (order, title, message) =>
  notifyAdmins('PARCEL_RETURN', title, message, {
    referenceId: order._id,
    referenceType: 'Order',
    url: `/admin/orders?order=${encodeURIComponent(order.orderId)}`,
    data: { orderId: String(order.orderId) },
  });
const quietly = (promise, what) => promise.catch((err) => logger.warn(`[ParcelReturn] ${what}: ${err.message}`));

/** After the cancellation is committed: tell rider, store and admin. */
export const announceParcelReturnStarted = async (order) => {
  const pr = order.parcelReturn;
  const what = whatHappened(order);
  const store = await Vendor.findById(order.vendorId).select('storeName phone businessContactNumber address').lean().catch(() => null);
  const storeName = store?.storeName || order.storeName || 'the store';
  const storePhone = store?.businessContactNumber || store?.phone || '';
  const storeAddress = [store?.address?.fullAddress, store?.address?.city].filter(Boolean).join(', ');

  notifyRider({
    riderId: pr.riderId,
    type: 'rider_order',
    title: `Order #${order.orderId} cancelled. Take it back to the store`,
    message: `${what} Do not deliver it. Return the parcel to ${storeName}${storeAddress ? `, ${storeAddress}` : ''}${storePhone ? `. Phone ${storePhone}` : ''}. Ask the store for the return OTP to get ₹${pr.riderEarning}.`,
    referenceId: order._id,
    referenceType: 'Order',
    data: { orderId: String(order.orderId), kind: 'RIDER_PARCEL_RETURN' },
  });

  const riderText = `${pr.riderName}${pr.riderPhone ? ` (${pr.riderPhone})` : ''}`;
  const where = `${what} The parcel is now with delivery partner ${riderText}, who is bringing it back to ${storeName}.`;
  const payload = {
    orderId: order.orderId,
    _id: order._id,
    orderStatus: order.orderStatus,
    riderName: pr.riderName,
    riderPhone: pr.riderPhone,
    message: where,
  };
  emitTo([...vendorRooms(order), 'admins'], 'order:returning', payload);
  quietly(tellVendor(order, `Parcel of order #${order.orderId} is being returned`, `${where} Give the return OTP only after you have the parcel in hand.`), 'store alert');
  quietly(tellAdmins(order, `Parcel of order #${order.orderId} is with the rider`, where), 'admin alert');
};

/**
 * The parcel is back at the store: close the job, pay the rider, free them.
 * One transaction, so a rider is never freed unpaid or paid twice.
 */
const closeParcelReturn = async ({ orderId, closedBy, closedById, note }) => {
  const order = await runInTransaction(async (session) => {
    const opts = { new: true, ...(session ? { session } : {}) };
    const claimed = await Order.findOneAndUpdate(
      { _id: orderId, 'parcelReturn.status': 'WITH_RIDER' },
      { $set: { 'parcelReturn.status': 'RETURNED', 'parcelReturn.returnedAt': new Date(), 'parcelReturn.closedBy': closedBy, 'parcelReturn.closedById': closedById, 'parcelReturn.note': note || '' } },
      opts
    );
    if (!claimed) throw new ParcelReturnError('This parcel is already marked as returned.', 'ALREADY_RETURNED', 409);
    await creditRiderForReturnTrip({ order: claimed, session });
    const rider = await DeliveryPartner.findById(claimed.parcelReturn.riderId).select('isOnline').session(session || null);
    await DeliveryPartner.updateOne(
      { _id: claimed.parcelReturn.riderId, activeOrderId: claimed._id },
      { $set: { activeOrderId: null, status: rider?.isOnline ? 'AVAILABLE' : 'OFFLINE' } },
      session ? { session } : {}
    );
    return claimed;
  });

  const pr = order.parcelReturn;
  notifyRider({
    riderId: pr.riderId,
    type: 'rider_payout',
    title: `₹${pr.riderEarning} added to your earnings`,
    message: `The parcel of order #${order.orderId} is back at ${order.storeName || 'the store'}. You are free to take the next order.`,
    referenceId: order._id,
    referenceType: 'Order',
  });
  const message =
    closedBy === 'ADMIN'
      ? `Zeebac marked the parcel of order #${order.orderId} as returned to ${order.storeName || 'the store'}.`
      : `${pr.riderName} handed the parcel of order #${order.orderId} back to ${order.storeName || 'the store'}.`;
  const payload = { orderId: order.orderId, _id: order._id, orderStatus: order.orderStatus, parcelReturned: true, message };
  emitTo([...vendorRooms(order), 'admins'], 'order:status_update', payload);
  // The rider has had their own message; this only refreshes their screen.
  emitTo([`rider_${pr.riderId}`, `rider:${pr.riderId}`], 'order:status_update', { ...payload, message: undefined });
  quietly(tellVendor(order, `Parcel of order #${order.orderId} returned`, message), 'store alert');
  quietly(tellAdmins(order, `Parcel of order #${order.orderId} is back at the store`, message), 'admin alert');
  logger.info(`[ParcelReturn] ${order.orderId} returned (${closedBy}); rider ${pr.riderId} earned ₹${pr.riderEarning}`);
  return order;
};

/** The rider is at the store and enters the code the store read out. */
export const returnParcelWithCode = async ({ orderId, riderId, code }) => {
  const order = await Order.findById(orderId).select('+parcelReturn.otp');
  if (!order || String(order.parcelReturn?.riderId || '') !== String(riderId)) {
    throw new ParcelReturnError('This parcel is not assigned to you.', 'NOT_YOUR_PARCEL', 403);
  }
  if (order.parcelReturn.status !== 'WITH_RIDER') {
    throw new ParcelReturnError('This parcel is already marked as returned.', 'ALREADY_RETURNED', 409);
  }
  if (!/^\d{4}$/.test(code)) {
    throw new ParcelReturnError('Enter the 4-digit return OTP from the store.', 'OTP_REQUIRED');
  }

  // The code proves the store has its goods and pays the rider, so it must not be
  // guessable. The try is counted before it is checked, so parallel guesses count too.
  const now = new Date();
  const attempt = await Order.findOneAndUpdate(
    {
      _id: order._id,
      'parcelReturn.status': 'WITH_RIDER',
      $or: [{ 'parcelReturn.lockedUntil': null }, { 'parcelReturn.lockedUntil': { $lte: now } }],
    },
    { $inc: { 'parcelReturn.otpAttempts': 1 }, $set: { 'parcelReturn.lockedUntil': null } },
    { new: true }
  ).select('+parcelReturn.otp');
  if (!attempt) {
    throw new ParcelReturnError(`Too many wrong codes. Try again after ${LOCK_MINUTES} minutes or call support.`, 'OTP_LOCKED', 429);
  }
  if (code !== attempt.parcelReturn.otp) {
    if (attempt.parcelReturn.otpAttempts >= MAX_WRONG_CODES) {
      await Order.updateOne(
        { _id: order._id },
        { $set: { 'parcelReturn.otpAttempts': 0, 'parcelReturn.lockedUntil': new Date(now.getTime() + LOCK_MINUTES * 60000) } }
      );
    }
    throw new ParcelReturnError('Wrong return OTP. Please check the code with the store.', 'OTP_INVALID');
  }
  return closeParcelReturn({ orderId: order._id, closedBy: 'RIDER', closedById: riderId });
};

/** Admin closes it when the code cannot be used, e.g. the store is shut or has no phone. */
export const returnParcelByAdmin = ({ orderId, adminId, note }) =>
  closeParcelReturn({ orderId, closedBy: 'ADMIN', closedById: adminId, note });
