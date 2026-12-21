// A new order must reach the store's phone — and an assigned order the rider's
// phone — while the app is closed. These go through the real notification
// service and the real database; only Firebase itself is faked, so the test
// sees exactly the FCM message that would leave the server.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import mongoose from 'mongoose';

const sent = [];
vi.mock('../config/firebase.admin.js', () => ({ firebaseInitialized: true, default: {} }));
vi.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({
    sendEachForMulticast: async (msg) => {
      sent.push(msg);
      return { successCount: msg.tokens.length, failureCount: 0, responses: msg.tokens.map(() => ({ success: true })) };
    },
  }),
}));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

const { connectTestDb, disconnectTestDb, clearCollections } = await import('../test/dbSetup.js');
const Vendor = (await import('../models/Vendor.js')).default;
const DeliveryPartner = (await import('../models/DeliveryPartner.js')).default;
const { announcePaidOrder } = await import('./orderPayment.util.js');
const { notifyRider } = await import('./riderNotify.util.js');
const { saveDeviceToken, isLikelyFcmToken } = await import('./pushMessage.util.js');
const { sweepInactiveRiders } = await import('./riderPresence.util.js');
const { vendorPushTest } = await import('../controllers/pushTest.controller.js');

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);
beforeEach(() => { sent.length = 0; });

const waitFor = async (fn) => {
  for (let i = 0; i < 60; i += 1) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
};

const VENDOR_TOKEN = 'vendorPhone1:APA91bVENDORtoken';
const RIDER_TOKEN = 'riderPhone1:APA91bRIDERtoken';

describe('push for a new order and an assigned order', () => {
  it('an order paid online rings the store phone (it used to send no device tokens at all)', async () => {
    const vendorId = new mongoose.Types.ObjectId();
    await Vendor.collection.insertOne({ _id: vendorId, storeName: 'Test Store', isStoreOpen: true, fcmTokens: [VENDOR_TOKEN] });

    await announcePaidOrder({
      _id: new mongoose.Types.ObjectId(), orderId: 'ZBC-PUSH1', vendorId, customerId: new mongoose.Types.ObjectId(),
      finalPayableAmount: 250, totalAmount: 250, fulfillmentType: 'pickup', items: [],
    });

    const msg = await waitFor(() => sent.find((m) => m.data?.orderId === 'ZBC-PUSH1'));
    expect(msg).toBeTruthy();
    expect(msg.tokens).toEqual([VENDOR_TOKEN]);
    expect(msg.data.kind).toBe('NEW_ORDER');
    expect(msg.android.priority).toBe('high');
    expect(msg.android.notification.channelId).toBe('zeebac_new_orders');
    expect(msg.android.notification.sound).toBe('order_ring');
  });

  it('an order an admin assigns rings the rider phone', async () => {
    const riderId = new mongoose.Types.ObjectId();
    await DeliveryPartner.collection.insertOne({ _id: riderId, riderId: 'RDR-PU1', phone: '9100000001', name: 'R', fcmTokens: [RIDER_TOKEN] });

    notifyRider({
      riderId, type: 'rider_order', title: 'New order assigned: #ZBC-PUSH2', message: 'Pick up from Test Store.',
      data: { orderId: 'ZBC-PUSH2', kind: 'RIDER_ORDER_ASSIGNED', tag: 'zeebac-delivery-order-ZBC-PUSH2' },
    });

    const msg = await waitFor(() => sent.find((m) => m.data?.orderId === 'ZBC-PUSH2'));
    expect(msg).toBeTruthy();
    expect(msg.tokens).toEqual([RIDER_TOKEN]);
    expect(msg.android.notification.channelId).toBe('zeebac_new_orders');
    expect(msg.data.url || msg.data.link || '').toContain('/delivery');
  });

  it('a login token is never saved as a device token', async () => {
    const riderId = new mongoose.Types.ObjectId();
    await DeliveryPartner.collection.insertOne({ _id: riderId, riderId: 'RDR-PU2', phone: '9100000002', name: 'R2', fcmTokens: [] });
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6IjEyMyJ9.c2lnbmF0dXJl';
    expect(isLikelyFcmToken(jwt)).toBe(false);
    expect(await saveDeviceToken(DeliveryPartner, riderId, jwt)).toBe(false);
    expect(await saveDeviceToken(DeliveryPartner, riderId, RIDER_TOKEN)).toBe(true);
    expect((await DeliveryPartner.collection.findOne({ _id: riderId })).fcmTokens).toEqual([RIDER_TOKEN]);
  });

  it('a rider with push stays online with the app closed; one without push goes offline', async () => {
    const now = new Date();
    const idle = new Date(now.getTime() - 30 * 60 * 1000); // 30 minutes without the app open
    const withPush = new mongoose.Types.ObjectId();
    const withoutPush = new mongoose.Types.ObjectId();
    await DeliveryPartner.collection.insertMany([
      { _id: withPush, riderId: 'RDR-SW1', phone: '9100000003', isOnline: true, status: 'AVAILABLE', lastSeenAt: idle, fcmTokens: [RIDER_TOKEN] },
      { _id: withoutPush, riderId: 'RDR-SW2', phone: '9100000004', isOnline: true, status: 'AVAILABLE', lastSeenAt: idle, fcmTokens: [] },
    ]);
    await sweepInactiveRiders(now);
    expect((await DeliveryPartner.collection.findOne({ _id: withPush })).isOnline).toBe(true);
    expect((await DeliveryPartner.collection.findOne({ _id: withoutPush })).isOnline).toBe(false);
  });

  it('"Test order alert" says when the phone is not registered, and rings it when it is', async () => {
    const call = (id) => new Promise((resolve) => {
      vendorPushTest({ user: { id: String(id) } }, { status() { return this; }, json(b) { resolve(b); return this; } });
    });
    const bare = new mongoose.Types.ObjectId();
    await Vendor.collection.insertOne({ _id: bare, zeebacId: 'ZBV-PT1', phone: '9200000001', storeName: 'No Phone', fcmTokens: [] });
    expect(await call(bare)).toMatchObject({ success: false, code: 'NO_DEVICE' });

    const ready = new mongoose.Types.ObjectId();
    await Vendor.collection.insertOne({ _id: ready, zeebacId: 'ZBV-PT2', phone: '9200000002', storeName: 'Has Phone', fcmTokens: [VENDOR_TOKEN] });
    const res = await call(ready);
    expect(res).toMatchObject({ success: true, code: 'SENT', data: { delivered: 1 } });
    const msg = sent.at(-1);
    expect(msg.tokens).toEqual([VENDOR_TOKEN]);
    expect(msg.android.notification.channelId).toBe('zeebac_new_orders');
  });
});
