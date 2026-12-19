import Notification from '../models/Notification.js';
import { firebaseInitialized } from '../config/firebase.admin.js';
import { getMessaging } from 'firebase-admin/messaging';
import { getIO } from '../socket/socket.js';
import logger from '../utils/logger.js';

/**
 * Has this recipient switched push notifications off?
 *
 * Only customers have the preference (`User.preferences.pushNotifications`);
 * vendors, riders and admins have no such switch, so they are never gated.
 *
 * The preference silences the *device push* only. The in-app notification row
 * and the live socket event are always written, so turning pushes off never
 * costs the customer a record of what happened — they just stop getting the
 * phone popup, which is exactly what the switch promises.
 */
const isPushMuted = async (recipientType, recipientId, preloadedPreferences) => {
  if (recipientType && recipientType !== 'customer') return false;
  if (!recipientId) return false;

  try {
    let preferences = preloadedPreferences;
    if (!preferences) {
      const User = (await import('../models/User.js')).default;
      const user = await User.findById(recipientId).select('preferences').lean();
      preferences = user?.preferences;
    }
    // Absent preference means the schema default (true), so only an explicit
    // `false` mutes. A lookup that finds nothing must not silence a push.
    return preferences?.pushNotifications === false;
  } catch (prefErr) {
    logger.warn(`sendNotification: preference check failed, sending anyway (${prefErr.message})`);
    return false;
  }
};

/**
 * Push one alert to many devices at once, with no per-recipient Notification row.
 *
 * For broadcasts where only the first taker matters -- a delivery offer going
 * out to every free rider -- writing a stored notification per recipient would
 * fill each rider's list with orders somebody else took, and fire one FCM call
 * per rider. This sends a single multicast and stores nothing.
 *
 * Expired tokens are pulled from whichever accounts hold them, so a broadcast
 * cleans up after itself the way sendNotification does.
 *
 * @returns {Promise<number>} devices the push reached
 */
export const sendPushToTokens = async ({
  tokens = [], title, message, data = {}, ownerModel = null,
}) => {
  const unique = [...new Set((tokens || []).filter(Boolean))];
  if (!firebaseInitialized || unique.length === 0) return 0;

  // FCM caps a multicast at 500 tokens.
  const BATCH = 500;
  let delivered = 0;
  const invalidTokens = [];

  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = unique.slice(i, i + BATCH);
    try {
      const response = await getMessaging().sendEachForMulticast({
        tokens: batch,
        notification: { title, body: message },
        data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? '')])),
        android: {
          priority: 'high',
          notification: { icon: 'ic_notification', color: '#1e5d90', sound: 'default' },
        },
        webpush: {
          headers: { Urgency: 'high' },
          notification: {
            title,
            body: message,
            icon: '/Logo (6).png',
            badge: '/Logo (6).png',
            requireInteraction: true,
            vibrate: [400, 150, 400, 150, 400],
            data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? '')])),
          },
        },
      });
      delivered += response.successCount;
      response.responses.forEach((resp, idx) => {
        const code = resp.error?.code;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          invalidTokens.push(batch[idx]);
        }
      });
    } catch (err) {
      logger.warn(`sendPushToTokens: batch failed (${err.message})`);
    }
  }

  if (invalidTokens.length && ownerModel) {
    try {
      await ownerModel.updateMany(
        { fcmTokens: { $in: invalidTokens } },
        { $pull: { fcmTokens: { $in: invalidTokens } } }
      );
      logger.info(`FCM: cleaned up ${invalidTokens.length} expired broadcast token(s)`);
    } catch (cleanErr) {
      logger.warn(`FCM broadcast token cleanup error: ${cleanErr.message}`);
    }
  }

  logger.info(`FCM broadcast: sent to ${delivered}/${unique.length} devices`);
  return delivered;
};

/**
 * Send notification to a user/vendor
 * - Saves to MongoDB (In-App notification history)
 * - Sends FCM push notification (phone popup)
 * 
 * @param {Object} params
 * @param {string} params.recipientId - MongoDB ObjectId of recipient
 * @param {string} params.recipientType - 'customer' | 'vendor' | 'admin'
 * @param {string[]} params.fcmTokens - Array of FCM tokens
 * @param {string} params.type - 'approval' | 'credit' | 'referral' | 'system' | 'promotion'
 * @param {string} params.title - Notification title
 * @param {string} params.message - Notification body
 * @param {string} params.icon - Material icon name
 * @param {string} params.referenceId - Related entity ID (optional)
 * @param {string} params.referenceType - 'transaction' | 'cashback_request' | 'vendor' (optional)
 * @param {boolean} params.bypassPreferences - Send the push even when the customer
 *        has switched push notifications off. Reserve this for messages the
 *        customer cannot afford to miss (delivery handover codes, security
 *        alerts, payment failures) — not for anything promotional.
 * @param {Object} params.recipientPreferences - Already-loaded `user.preferences`,
 *        passed by callers that have the document in hand to save a round trip.
 */
export const sendNotification = async ({
  recipientId,
  recipientType,
  fcmTokens = [],
  type,
  title,
  message,
  icon = 'notifications',
  referenceId,
  referenceType,
  data = {},
  url,
  bypassPreferences = false,
  recipientPreferences = null,
}) => {
  try {
    // FCM only accepts string values in `data` — a single number would make Firebase reject the whole push.
    const pushData = Object.fromEntries(
      Object.entries({ ...data, ...(url ? { url } : {}) })
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
    );
    // The in-app row has to carry `url` as well, not just the FCM push. The
    // notification list reads `notif.data.url` to decide where a tap goes, so a
    // `url` that only reached `pushData` made the in-app notification dead
    // while the phone-shade version of the very same alert deep-linked fine.
    const storedData = url ? { ...data, url } : data;

    // 1. Save to MongoDB (In-App history)
    const notification = await Notification.create({
      recipientId,
      recipientType,
      type,
      title,
      message,
      icon,
      referenceId,
      referenceType,
      data: storedData,
    });

    // 2. Push the notification over the live socket connection so the
    // notification bell updates instantly instead of waiting on polling.
    try {
      const idStr = String(recipientId);
      const room = recipientType === 'vendor' ? `vendor_${idStr}` : recipientType === 'delivery' ? `rider_${idStr}` : `user_${idStr}`;
      getIO().to(room).emit('new_notification', notification);
    } catch (ioErr) {
      logger.warn(`sendNotification: socket emit skipped (${ioErr.message})`);
    }

    // 3. Send FCM Push Notification (if tokens exist, firebase is initialized,
    //    and the recipient has not muted pushes).
    const pushMuted =
      !bypassPreferences && (await isPushMuted(recipientType, recipientId, recipientPreferences));
    if (pushMuted) {
      logger.info(
        `FCM: skipped for ${recipientType || 'customer'} ${recipientId} — push notifications are off in their preferences`
      );
    }

    if (!pushMuted && firebaseInitialized && fcmTokens && fcmTokens.length > 0) {
      const response = await getMessaging().sendEachForMulticast({
        tokens: fcmTokens,
        notification: {
          title,
          body: message,
        },
        data: {
          type: type || 'credit',
          recipientId: String(recipientId),
          recipientType: recipientType || 'customer',
          notificationId: String(notification._id),
          icon: icon || 'notifications',
          referenceId: referenceId ? String(referenceId) : '',
          referenceType: referenceType || '',
          ...pushData,
        },
        android: {
          priority: 'high',
          notification: {
            icon: 'ic_notification',
            color: '#1e5d90',
            sound: 'default',
          },
        },
        webpush: {
          headers: {
            Urgency: 'high',
          },
          notification: {
            title,
            body: message,
            icon: '/Logo (6).png',
            badge: '/Logo (6).png',
            requireInteraction: true,
            vibrate: [200, 100, 200, 100, 200],
            data: {
              type: type || 'credit',
              recipientId: String(recipientId),
              recipientType: recipientType || 'customer',
              notificationId: String(notification._id),
              icon: icon || 'notifications',
              referenceId: referenceId ? String(referenceId) : '',
              referenceType: referenceType || '',
              ...pushData,
            },
          },
        },
      });

      const failed = response.responses.filter(r => !r.success);
      if (failed.length > 0) {
        logger.warn(`FCM: ${failed.length} notifications failed to send`);

        // Automatically clean up expired / unregistered tokens
        const invalidTokens = [];
        response.responses.forEach((resp, idx) => {
          if (!resp.success && resp.error) {
            const errCode = resp.error.code;
            if (
              errCode === 'messaging/registration-token-not-registered' ||
              errCode === 'messaging/invalid-registration-token'
            ) {
              invalidTokens.push(fcmTokens[idx]);
            }
          }
        });

        if (invalidTokens.length > 0 && recipientId) {
          try {
            if (recipientType === 'vendor') {
              const Vendor = (await import('../models/Vendor.js')).default;
              await Vendor.findByIdAndUpdate(recipientId, {
                $pull: { fcmTokens: { $in: invalidTokens } },
              });
            } else if (recipientType === 'delivery') {
              const DeliveryPartner = (await import('../models/DeliveryPartner.js')).default;
              await DeliveryPartner.findByIdAndUpdate(recipientId, {
                $pull: { fcmTokens: { $in: invalidTokens } },
              });
            } else if (recipientType === 'admin') {
              const AdminUser = (await import('../models/AdminUser.js')).default;
              await AdminUser.findByIdAndUpdate(recipientId, {
                $pull: { fcmTokens: { $in: invalidTokens } },
              });
            } else {
              const User = (await import('../models/User.js')).default;
              await User.findByIdAndUpdate(recipientId, {
                $pull: { fcmTokens: { $in: invalidTokens } },
              });
            }
            logger.info(`FCM: Cleaned up ${invalidTokens.length} expired tokens for ${recipientType} ${recipientId}`);
          } catch (cleanErr) {
            logger.warn(`FCM token cleanup error: ${cleanErr.message}`);
          }
        }
      }
      logger.info(`FCM: Sent to ${response.successCount}/${fcmTokens.length} devices`);
    }

    // Returned so a caller can tell a stored notification from a swallowed
    // failure. Nothing comes back from the catch below, which is how
    // notifyAdmins reports a partial delivery instead of a false success.
    return notification;
  } catch (error) {
    // Notification failure should NOT break the main flow
    logger.error(`sendNotification error: ${error.message}`);
  }
};
