/**
 * One phone, one alert. Everything that decides how many times a push shows up
 * on a device lives here.
 */
import mongoose from 'mongoose';

const MAX_DEVICES = 10;

// A web FCM token is "<installation id>:<secret>". When a browser's token is
// refreshed the installation id stays, so two tokens sharing it are one phone.
const deviceOf = (token) => String(token).split(':')[0];

/** Drop repeated tokens and older tokens of the same device (newest is last). */
export const uniqueDeviceTokens = (tokens) => {
  const byDevice = new Map();
  for (const token of tokens || []) if (token) byDevice.set(deviceOf(token), token);
  return [...byDevice.values()];
};

/**
 * Build an FCM multicast that is shown exactly once on every platform.
 *
 * There is deliberately no top-level `notification` (nor `webpush.notification`).
 * With one, Firebase's web SDK shows the alert by itself AND hands it to our
 * service worker, which shows it again. Browsers get title/body in `data` and
 * the service worker displays it; Android and iOS get their own alert blocks.
 */
export const buildPushMessage = ({ tokens, title, body, data = {}, android = {} }) => ({
  tokens,
  // FCM rejects the whole push if any data value is not a string.
  data: Object.fromEntries(
    Object.entries({ ...data, title, body })
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  ),
  android: { priority: 'high', notification: { title, body, sound: 'default', ...android } },
  apns: { payload: { aps: { alert: { title, body }, sound: 'default' } } },
  webpush: { headers: { Urgency: 'high' } },
});

/**
 * Remember a device for push. It replaces the same device's older token, is
 * taken off any other account of this kind that last used the phone, and only
 * the latest few devices are kept.
 */
export const saveDeviceToken = async (Model, accountId, rawToken) => {
  const token = String(rawToken).trim();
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
};
