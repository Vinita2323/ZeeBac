import { getMessaging } from 'firebase-admin/messaging';
import { firebaseInitialized } from '../config/firebase.admin.js';
import Vendor from '../models/Vendor.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { buildPushMessage, accountPushTokens } from '../utils/pushMessage.util.js';
import logger from '../utils/logger.js';

/*
 * "Test order alert" for stores and riders: sends a real ringing push to every
 * device registered on the signed-in account and reports what Firebase said
 * for each one. A store or rider can see straight away whether their phone is
 * set up, instead of finding out when a real order goes unnoticed.
 */
const DEAD = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

const makeHandler = (Model, { kind, url, title, message }) => async (req, res) => {
  try {
    if (!firebaseInitialized) {
      return res.status(503).json({ success: false, code: 'PUSH_OFF', message: 'Push is not configured on the server.' });
    }
    const acc = await Model.findById(req.user.id).select('fcmTokens').lean();
    const tokens = accountPushTokens(acc?.fcmTokens || []);
    if (!tokens.length) {
      return res.status(200).json({
        success: false,
        code: 'NO_DEVICE',
        message: 'This phone is not registered for notifications yet.',
        data: { devices: 0, delivered: 0 },
      });
    }
    const response = await getMessaging().sendEachForMulticast(buildPushMessage({
      tokens,
      title,
      body: message,
      // A fresh notificationId per tap: the page and the service worker dedup
      // pushes by it (falling back to title+body, which never changes for a
      // test), so without it every test after the first was swallowed as a
      // repeat and nothing rang. The fixed tag still makes a new test replace
      // the previous one in the tray instead of stacking.
      data: { kind, url, tag: `zeebac-push-test-${req.user.id}`, notificationId: `push-test-${req.user.id}-${Date.now()}`, test: 'true' },
      android: { icon: 'ic_notification', color: '#1e5d90' },
    }));
    const dead = [];
    response.responses.forEach((r, i) => { if (DEAD.has(r.error?.code)) dead.push(tokens[i]); });
    if (dead.length) {
      await Model.updateOne({ _id: req.user.id }, { $pull: { fcmTokens: { $in: dead } } }).catch(() => {});
    }
    const delivered = response.successCount;
    return res.status(200).json({
      success: delivered > 0,
      code: delivered > 0 ? 'SENT' : 'ALL_DEVICES_EXPIRED',
      message: delivered > 0
        ? `Test alert sent to ${delivered} device${delivered === 1 ? '' : 's'}. It should ring now.`
        : 'Every saved device had expired and was removed. Allow notifications again on this phone.',
      data: { devices: tokens.length, delivered, removed: dead.length },
    });
  } catch (err) {
    logger.error(`[pushTest] ${err.message}`);
    return res.status(500).json({ success: false, message: 'Could not send the test alert' });
  }
};

export const vendorPushTest = makeHandler(Vendor, {
  kind: 'NEW_ORDER',
  url: '/vendor/orders',
  title: '🔔 Test order alert',
  message: 'This is how a new order will ring on this phone.',
});

export const riderPushTest = makeHandler(DeliveryPartner, {
  kind: 'NEW_DELIVERY_ORDER',
  url: '/delivery/dashboard',
  title: '🛵 Test delivery alert',
  message: 'This is how a new delivery request will ring on this phone.',
});
