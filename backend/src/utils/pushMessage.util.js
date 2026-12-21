/**
 * One phone, one alert. Everything that decides how many times a push shows up
 * on a device lives here.
 */
import mongoose from 'mongoose';

// One push token per account: the device that registered last. Two tokens of
// the same browser can carry different installation ids (Firebase resets its
// installation but the browser keeps its push subscription), so they cannot
// be told apart as one device and every alert arrived twice.
const MAX_DEVICES = 1;

// A web FCM token is "<installation id>:<secret>". When a browser's token is
// refreshed the installation id stays, so two tokens sharing it are one phone.
const deviceOf = (token) => String(token).split(':')[0];

/**
 * Shape check for an FCM registration token ("<installation id>:<secret>").
 * The app once saved its login JWT (eyJ…) in place of a device token; that can
 * never receive a push and made Firebase reject the request as invalid.
 */
export const isLikelyFcmToken = (raw) => {
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (!t || t.length > 4096) return false;
  // A JWT (login token) is "eyJ…" in three dot-separated parts. FCM tokens
  // never contain dots.
  if (/^eyJ/.test(t) || t.includes('.')) return false;
  return true;
};

/** Drop repeated tokens and older tokens of the same device (newest is last). */
export const uniqueDeviceTokens = (tokens) => {
  const byDevice = new Map();
  for (const token of tokens || []) if (token && isLikelyFcmToken(token)) byDevice.set(deviceOf(token), token);
  return [...byDevice.values()];
};

/**
 * The token(s) to push to for ONE account: only its newest valid token.
 * Accounts saved before the one-token rule can still hold several; sending to
 * just the latest keeps them from getting each alert twice.
 */
export const accountPushTokens = (tokens) => {
  const valid = (tokens || []).filter((t) => t && isLikelyFcmToken(t));
  return valid.length ? [valid[valid.length - 1]] : [];
};

/**
 * Build an FCM multicast that is shown exactly once on every platform.
 *
 * There is deliberately no top-level `notification` (nor `webpush.notification`).
 * With one, Firebase's web SDK shows the alert by itself AND hands it to our
 * service worker, which shows it again. Browsers get title/body in `data` and
 * the service worker displays it; Android and iOS get their own alert blocks.
 */
/**
 * Alerts that ring like a phone call when the app is closed: a store's new
 * order and a rider's delivery offer. On Android they go to the
 * `zeebac_new_orders` channel, which the native app creates with its own
 * ringtone (res/raw/order_ring) and heads-up importance. Web browsers ignore
 * this block and keep using the service worker.
 */
export const RING_CHANNEL_ID = 'zeebac_new_orders';
export const RING_SOUND = 'order_ring';
// RIDER_ORDER_ASSIGNED: an admin handed this rider an order — they must act on it.
const RINGING_KINDS = new Set(['NEW_ORDER', 'NEW_DELIVERY_ORDER', 'RIDER_ORDER_ASSIGNED']);
export const isRingingPush = (data = {}) => RINGING_KINDS.has(data.kind);

export const buildPushMessage = ({ tokens, title, body, data = {}, android = {}, ring = isRingingPush(data) }) => ({
  tokens,
  // FCM rejects the whole push if any data value is not a string.
  data: Object.fromEntries(
    Object.entries({ ...data, title, body })
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  ),
  android: {
    priority: 'high',
    ...(ring ? { ttl: 2 * 60 * 1000 } : {}),
    notification: {
      title,
      body,
      sound: 'default',
      ...android,
      ...(ring
        ? {
            channelId: RING_CHANNEL_ID,
            sound: RING_SOUND,
            notificationPriority: 'PRIORITY_MAX',
            visibility: 'PUBLIC',
            defaultVibrateTimings: true,
            ...(data.tag ? { tag: data.tag } : {}),
          }
        : {}),
    },
  },
  apns: {
    ...(ring ? { headers: { 'apns-priority': '10' } } : {}),
    payload: { aps: { alert: { title, body }, sound: 'default', ...(ring ? { 'interruption-level': 'time-sensitive' } : {}) } },
  },
  webpush: { headers: { Urgency: 'high' } },
});

/**
 * Remember a device for push. It replaces the same device's older token, is
 * taken off any other account of this kind that last used the phone, and only
 * the latest few devices are kept.
 */
export const saveDeviceToken = async (Model, accountId, rawToken) => {
  const token = String(rawToken).trim();
  if (!isLikelyFcmToken(token)) return false;
  const _id = new mongoose.Types.ObjectId(String(accountId));
  const now = { $ifNull: ['$fcmTokens', []] };
  await Model.collection.updateMany({ _id: { $ne: _id }, fcmTokens: token }, { $pull: { fcmTokens: token } });
  await Model.collection.updateOne({ _id }, [{
    $set: {
      fcmTokens: {
        $slice: [{
          $concatArrays: [
            {
              $filter: {
                input: now,
                as: 't',
                cond: { $ne: [{ $arrayElemAt: [{ $split: ['$$t', ':'] }, 0] }, { $literal: deviceOf(token) }] },
              },
            },
            [{ $literal: token }],
          ],
        }, -MAX_DEVICES],
      },
    },
  }]);
  return true;
};
