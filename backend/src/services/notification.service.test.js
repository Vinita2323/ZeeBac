import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import Notification from '../models/Notification.js';

const sendEachForMulticast = vi.fn().mockResolvedValue({ responses: [], successCount: 0 });

vi.mock('../config/firebase.admin.js', () => ({ firebaseInitialized: true }));
vi.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ sendEachForMulticast }),
}));
vi.mock('../socket/socket.js', () => ({
  getIO: () => ({ to: () => ({ emit: vi.fn() }) }),
}));

const { sendNotification } = await import('./notification.service.js');

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  sendEachForMulticast.mockClear();
  await clearCollections();
});

let seq = 0;
const makeCustomer = (preferences) =>
  User.create({
    zeebacId: `ZBC-N${++seq}`,
    name: 'Pref Tester',
    phone: `98${String(seq).padStart(8, '0')}`,
    role: 'customer',
    fcmTokens: ['token-a'],
    ...(preferences ? { preferences } : {}),
  });

const send = (recipient, extra = {}) =>
  sendNotification({
    recipientId: recipient._id,
    recipientType: 'customer',
    fcmTokens: recipient.fcmTokens,
    type: 'credit',
    title: 'Cashback credited',
    message: '₹50 added to your wallet',
    ...extra,
  });

describe('sendNotification push preference gate', () => {
  it('sends the push when the customer has push notifications on', async () => {
    const customer = await makeCustomer({ pushNotifications: true });
    await send(customer);
    expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
  });

  it('sends the push when the customer has no stored preference (schema default)', async () => {
    const customer = await makeCustomer();
    await send(customer);
    expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
  });

  it('skips the push when the customer has switched push notifications off', async () => {
    const customer = await makeCustomer({ pushNotifications: false });
    await send(customer);
    expect(sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('still records the in-app notification when the push is muted', async () => {
    const customer = await makeCustomer({ pushNotifications: false });
    await send(customer);
    const rows = await Notification.find({ recipientId: customer._id }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Cashback credited');
  });

  it('sends a bypassPreferences push even when the customer muted pushes', async () => {
    const customer = await makeCustomer({ pushNotifications: false });
    await send(customer, { bypassPreferences: true });
    expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
  });

  it('uses preloaded preferences without reading the user again', async () => {
    const customer = await makeCustomer({ pushNotifications: true });
    await send(customer, { recipientPreferences: { pushNotifications: false } });
    expect(sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('never gates a vendor, who has no such preference', async () => {
    await sendNotification({
      recipientId: (await makeCustomer({ pushNotifications: false }))._id,
      recipientType: 'vendor',
      fcmTokens: ['token-v'],
      type: 'approval',
      title: 'New order',
      message: 'An order is waiting',
    });
    expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
  });
});
