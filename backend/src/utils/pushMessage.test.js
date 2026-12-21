import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import { buildPushMessage, saveDeviceToken, uniqueDeviceTokens } from './pushMessage.util.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const account = async (fcmTokens) => {
  const _id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id, phone: String(_id), zeebacId: String(_id), ...(fcmTokens ? { fcmTokens } : {}) });
  return _id;
};
const tokensOf = async (_id) => (await User.collection.findOne({ _id })).fcmTokens;

describe('one phone, one alert', () => {
  it('keeps only the newest token of each device', () => {
    expect(uniqueDeviceTokens(['a:1', 'b:1', 'a:2', 'b:1', null, 'plain'])).toEqual(['a:2', 'b:1', 'plain']);
    expect(uniqueDeviceTokens(undefined)).toEqual([]);
  });

  it('never carries the block that makes browsers show it a second time', () => {
    const m = buildPushMessage({ tokens: ['a'], title: 'T', body: 'B', data: { n: 1, skip: null } });
    expect(m.notification).toBeUndefined();
    expect(m.webpush.notification).toBeUndefined();
    expect(m.data).toEqual({ n: '1', title: 'T', body: 'B' });
    expect(m.android.notification).toMatchObject({ title: 'T', body: 'B' });
  });

  it('an account keeps only the token saved last, and a token lives on one account only', async () => {
    const a = await account(['x:old', 'y:1', 'x:older']);
    const b = await account();
    await saveDeviceToken(User, a, 'x:new');
    await saveDeviceToken(User, a, 'x:new');
    expect(await tokensOf(a)).toEqual(['x:new']);
    await saveDeviceToken(User, a, 'z:1');
    expect(await tokensOf(a)).toEqual(['z:1']);
    await saveDeviceToken(User, b, 'z:1');
    expect(await tokensOf(a)).toEqual([]);
    expect(await tokensOf(b)).toEqual(['z:1']);
  });

  it('pushes go only to the newest token of an account that still holds several', async () => {
    const { accountPushTokens } = await import('./pushMessage.util.js');
    expect(accountPushTokens(['a:1', 'b:1', null, 'eyJ.x.y'])).toEqual(['b:1']);
    expect(accountPushTokens(undefined)).toEqual([]);
  });
});

describe('ringing new-order pushes', () => {
  it('a new store order or delivery offer goes to the ringing Android channel', async () => {
    const { buildPushMessage, RING_CHANNEL_ID, RING_SOUND } = await import('./pushMessage.util.js');
    for (const kind of ['NEW_ORDER', 'NEW_DELIVERY_ORDER']) {
      const msg = buildPushMessage({ tokens: ['a:b'], title: 'T', body: 'B', data: { kind, tag: 't1' } });
      expect(msg.android.notification.channelId).toBe(RING_CHANNEL_ID);
      expect(msg.android.notification.sound).toBe(RING_SOUND);
      expect(msg.android.notification.tag).toBe('t1');
      expect(msg.notification).toBeUndefined();
    }
  });

  it('other pushes and ring:false keep the default sound', async () => {
    const { buildPushMessage } = await import('./pushMessage.util.js');
    const plain = buildPushMessage({ tokens: ['a:b'], title: 'T', body: 'B', data: { type: 'credit' } });
    expect(plain.android.notification.channelId).toBeUndefined();
    expect(plain.android.notification.sound).toBe('default');
    expect(plain.apns.headers).toBeUndefined();
    const paused = buildPushMessage({ tokens: ['a:b'], title: 'T', body: 'B', data: { kind: 'NEW_ORDER' }, ring: false });
    expect(paused.android.notification.channelId).toBeUndefined();
  });
});
