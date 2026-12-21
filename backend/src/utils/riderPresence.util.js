import DeliveryPartner from '../models/DeliveryPartner.js';
import { getIO } from '../socket/socket.js';
import logger from './logger.js';
import { sendPushToTokens } from '../services/notification.service.js';
import { accountPushTokens } from './pushMessage.util.js';

// Riders with no app activity (orders poll, GPS update or socket connect) for this long
// are switched OFFLINE automatically — unless they are on an active delivery.
export const RIDER_INACTIVE_MS = Number(process.env.RIDER_INACTIVE_MINUTES || 10) * 60 * 1000;
const SWEEP_INTERVAL_MS = 2 * 60 * 1000;
// A rider who has push turned on can still be reached with the app closed —
// the order offer rings their phone. Taking them offline after 10 minutes of
// no app activity meant a closed app stopped getting order pushes almost at
// once. They stay online this long instead (or until they go offline).
export const RIDER_PUSH_INACTIVE_MS = Number(process.env.RIDER_PUSH_INACTIVE_HOURS || 12) * 60 * 60 * 1000;

/** Cheap heartbeat — records that the rider app is alive. Never throws. */
export const touchRiderLastSeen = (riderId) =>
  DeliveryPartner.updateOne({ _id: riderId }, { $set: { lastSeenAt: new Date() } }).catch(() => {});

/**
 * Send a new delivery order alert ONLY to riders who can take it right now:
 * approved, online, no active order. (Previously broadcast to every connected socket.)
 *
 * Goes out over BOTH channels:
 *  - the socket, which only reaches a rider whose app is open; and
 *  - FCM, which reaches the phone whether the app is open, backgrounded or
 *    closed.
 *
 * The push used to be missing entirely, so an online rider with the app shut
 * learnt about an offer only by opening the app and finding it -- usually after
 * somebody else had taken it.
 */
export const emitNewDeliveryOrderToOnlineRiders = async (payload) => {
  let riders = [];
  try {
    riders = await DeliveryPartner.find({
      isOnline: true,
      applicationStatus: 'APPROVED',
      $or: [{ activeOrderId: null }, { activeOrderId: { $exists: false } }],
    })
      .select('_id fcmTokens')
      .lean();
  } catch (err) {
    logger.warn(`[riderPresence] could not load online riders: ${err.message}`);
    return 0;
  }
  if (!riders.length) return 0;

  try {
    getIO().to(riders.map((r) => `rider_${r._id}`)).emit('delivery:new_order', payload);
  } catch (err) {
    // No socket server (tests, worker process). The push below still goes out:
    // it is the channel that matters for a closed app, so it must not be
    // skipped just because the socket is unavailable.
    logger.warn(`[riderPresence] new order socket emit skipped: ${err.message}`);
  }

  const orderId = payload?.orderId || payload?.order?.orderId || '';
  const storeName = payload?.storeName || payload?.order?.storeName || 'a store';
  const payout = Number(payload?.payout ?? payload?.order?.deliveryPayout ?? 0);
  const distanceKm = payload?.distanceKm ?? payload?.order?.deliveryDistanceKm;

  const earn = payout > 0 ? ` · Earn ₹${Math.round(payout)}` : '';
  const dist = Number.isFinite(Number(distanceKm)) && Number(distanceKm) > 0
    ? ` · ${Number(distanceKm).toFixed(1)} km`
    : '';

  sendPushToTokens({
    tokens: riders.flatMap((r) => accountPushTokens(r.fcmTokens)),
    title: '🛵 New delivery request!',
    message: `Pickup from ${storeName}${earn}${dist}. Open to accept.`,
    ownerModel: DeliveryPartner,
    data: {
      // `kind` lets the service worker raise this as a sticky, actionable alert
      // rather than one more line in the notification shade.
      kind: 'NEW_DELIVERY_ORDER',
      type: 'rider_order',
      recipientType: 'delivery',
      role: 'delivery',
      orderId: String(orderId),
      url: '/delivery/dashboard',
      tag: `zeebac-delivery-order-${orderId}`,
    },
  }).catch((err) => logger.warn(`[riderPresence] new order push skipped: ${err.message}`));

  return riders.length;
};

/** Switch inactive riders offline. Returns number of riders updated. */
export const sweepInactiveRiders = async (now = new Date()) => {
  const idleSince = (cutoff) => ({
    $or: [
      { lastSeenAt: { $lt: cutoff } },
      // Riders who were online before lastSeenAt existed: fall back to last document update
      { lastSeenAt: { $exists: false }, updatedAt: { $lt: cutoff } },
      { lastSeenAt: null, updatedAt: { $lt: cutoff } },
    ],
  });
  const hasPush = { 'fcmTokens.0': { $exists: true } };
  const noPush = { 'fcmTokens.0': { $exists: false } };
  const filter = {
    isOnline: true,
    $and: [
      { $or: [{ activeOrderId: null }, { activeOrderId: { $exists: false } }] },
      {
        $or: [
          { $and: [noPush, idleSince(new Date(now.getTime() - RIDER_INACTIVE_MS))] },
          { $and: [hasPush, idleSince(new Date(now.getTime() - RIDER_PUSH_INACTIVE_MS))] },
        ],
      },
    ],
  };
  const stale = await DeliveryPartner.find(filter).select('_id').lean();
  if (!stale.length) return 0;

  // A rider whose app is open keeps a live socket in their own room. Treat that as
  // presence: the orders poll only runs on the dashboard, so a rider sitting on the
  // profile or earnings screen used to be switched offline without doing anything.
  const connectedIds = new Set();
  try {
    const rooms = getIO().sockets.adapter.rooms;
    for (const r of stale) {
      if (rooms.get(`rider_${r._id}`)?.size) connectedIds.add(String(r._id));
    }
  } catch {
    /* socket not initialised (tests) */
  }
  if (connectedIds.size) {
    await DeliveryPartner.updateMany(
      { _id: { $in: [...connectedIds] } },
      { $set: { lastSeenAt: now } }
    ).catch(() => {});
  }

  const ids = stale.filter((r) => !connectedIds.has(String(r._id))).map((r) => r._id);
  if (!ids.length) return 0;
  await DeliveryPartner.updateMany({ _id: { $in: ids }, ...filter }, { $set: { isOnline: false, status: 'OFFLINE' } });

  try {
    const io = getIO();
    io.to(ids.map((id) => `rider_${id}`)).emit('delivery:auto_offline', {
      isOnline: false,
      message: 'You were set Offline due to inactivity. Go Online again to receive orders.',
    });
  } catch {
    /* socket not initialised (tests) */
  }
  logger.info(`[riderPresence] Auto-offline ${ids.length} inactive rider(s)`);
  return ids.length;
};

export const startRiderPresenceSweep = () => {
  const run = () => sweepInactiveRiders().catch((err) => logger.warn(`[riderPresence] sweep failed: ${err.message}`));
  run();
  const timer = setInterval(run, SWEEP_INTERVAL_MS);
  timer.unref?.();
  return timer;
};
