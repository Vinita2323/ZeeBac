import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import AdminUser from '../models/AdminUser.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Referral from '../models/Referral.js';
import ReturnRequest from '../models/ReturnRequest.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import RewardConfig from '../models/RewardConfig.js';
import { recordReferralSignup } from './referral.util.js';
import { REFERRAL_ORDERS_FROM, runReferralOrderSweep } from './referralOrderSweep.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn().mockResolvedValue(true) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const DAY = 24 * 60 * 60 * 1000;
const deliveredAt = new Date(REFERRAL_ORDERS_FROM.getTime() + DAY);
const after = (days) => new Date(deliveredAt.getTime() + days * DAY);

const setup = async ({ orderStatus = 'DELIVERED', placedAt = REFERRAL_ORDERS_FROM, returnable = true } = {}) => {
  await AdminUser.collection.insertOne({ role: 'super_admin', createdAt: new Date() });
  const referrer = await User.create({ zeebacId: 'ZBC-1', name: 'Rahul', phone: '8600000001', status: 'Active' });
  const friend = await User.create({ zeebacId: 'ZBC-2', name: 'Asha', phone: '8600000002', status: 'Active', referredBy: referrer._id });
  await Referral.create({ referrerId: referrer._id, referrerCode: 'RAHU1', referredUserId: friend._id, referredPhone: friend.phone, rewardAmount: 150 });
  const vendorId = new mongoose.Types.ObjectId();
  const product = await Product.create({ stock: 100, vendorId, name: 'Rice', price: 100, returnPolicy: { isReturnable: returnable, returnWindowDays: 7 } });
  const orderId = new mongoose.Types.ObjectId();
  await Order.collection.insertOne({
    _id: orderId, orderId: 'ZBC-T1', customerId: friend._id, vendorId, orderStatus, paymentStatus: 'PAID',
    items: [{ productId: product._id, name: 'Rice', price: 100, quantity: 1 }],
    riderDetails: { deliveredAt }, createdAt: placedAt, updatedAt: deliveredAt,
  });
  const balance = async () => (await Wallet.findOne({ ownerId: referrer._id, ownerType: 'User' }))?.balance || 0;
  const friendBalance = async () => (await Wallet.findOne({ ownerId: friend._id, ownerType: 'User' }))?.balance || 0;
  const addReturn = (status) => ReturnRequest.collection.insertOne({ returnId: 'RET-1', orderId, status });
  return { balance, friendBalance, addReturn, referrer };
};

describe('Referral bonus on cart orders', () => {
  it('waits for the return period to end, then pays exactly once', async () => {
    const { balance } = await setup();
    expect(await runReferralOrderSweep(after(6))).toBe(0);
    expect(await balance()).toBe(0);
    expect(await runReferralOrderSweep(after(8))).toBe(1);
    expect(await runReferralOrderSweep(after(9))).toBe(0);
    expect(await balance()).toBe(150);
  });

  it('pays right after delivery when nothing in the order can be returned', async () => {
    const { balance } = await setup({ returnable: false });
    await runReferralOrderSweep(after(0.01));
    expect(await balance()).toBe(150);
  });

  it.each(['REQUESTED', 'COMPLETED'])('does not pay while a return is %s', async (status) => {
    const { balance, addReturn } = await setup();
    await addReturn(status);
    await runReferralOrderSweep(after(30));
    expect(await balance()).toBe(0);
  });

  it('still pays when the return was rejected', async () => {
    const { balance, addReturn } = await setup();
    await addReturn('REJECTED');
    await runReferralOrderSweep(after(8));
    expect(await balance()).toBe(150);
  });

  it('does not pay for an undelivered order or one placed before the rule began', async () => {
    const a = await setup({ orderStatus: 'CANCELLED' });
    await runReferralOrderSweep(after(30));
    expect(await a.balance()).toBe(0);
    await clearCollections();
    const b = await setup({ placedAt: new Date(REFERRAL_ORDERS_FROM.getTime() - DAY) });
    await runReferralOrderSweep(after(30));
    expect(await b.balance()).toBe(0);
  });
});

describe('Admin referral settings', () => {
  it('pays the admin amounts to both the referrer and the new user', async () => {
    await RewardConfig.create({ referralReward: 80, refereeReward: 40 });
    const { balance, friendBalance } = await setup();
    expect(await runReferralOrderSweep(after(8))).toBe(1);
    expect(await balance()).toBe(80);
    expect(await friendBalance()).toBe(40);
    expect(await Referral.findOne()).toMatchObject({ rewardAmount: 80, refereeRewardAmount: 40, status: 'Converted' });
  });

  it('skips orders under the minimum order value', async () => {
    await RewardConfig.create({ referralMinOrderAmount: 500 });
    const { balance } = await setup();
    await Order.collection.updateOne({}, { $set: { finalPayableAmount: 100 } });
    await runReferralOrderSweep(after(8));
    expect(await balance()).toBe(0);
    await Order.collection.updateOne({}, { $set: { finalPayableAmount: 600 } });
    await runReferralOrderSweep(after(8));
    expect(await balance()).toBe(150);
  });

  it('pays nothing while the programme is switched off', async () => {
    await RewardConfig.create({ referralEnabled: false });
    const { balance } = await setup();
    await runReferralOrderSweep(after(8));
    expect(await balance()).toBe(0);
  });

  it('stops recording referrals once a person reaches the limit, or when switched off', async () => {
    const cfg = await RewardConfig.create({ referralMaxPerReferrer: 1 });
    const { referrer } = await setup(); // already has one referral
    const next = await User.create({ zeebacId: 'ZBC-3', name: 'Nisha', phone: '8600000003', status: 'Active' });
    expect(await recordReferralSignup({ referrerDoc: referrer, referralCode: 'RAHU1', user: next })).toBeNull();
    cfg.referralMaxPerReferrer = 0;
    await cfg.save();
    expect(await recordReferralSignup({ referrerDoc: referrer, referralCode: 'RAHU1', user: next })).toBeTruthy();
    cfg.referralEnabled = false;
    await cfg.save();
    const another = await User.create({ zeebacId: 'ZBC-4', name: 'Ravi', phone: '8600000004', status: 'Active' });
    expect(await recordReferralSignup({ referrerDoc: referrer, referralCode: 'RAHU1', user: another })).toBeNull();
  });
});

describe('Referral on/off switch for the app', () => {
  const call = async (fn, query = {}) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await fn({ query }, res);
    return res;
  };

  it('reports the programme and its amounts, and refuses codes while it is off', async () => {
    const { getReferralProgramStatus, validateReferralCode } = await import('../controllers/referral.controller.js');
    const cfg = await RewardConfig.create({ referralReward: 90, refereeReward: 30, referralMinOrderAmount: 200 });
    await User.create({ zeebacId: 'ZBC-9', name: 'Rahul K', phone: '8600000009', status: 'Active', referralCode: 'RAHUL9' });

    let res = await call(getReferralProgramStatus);
    expect(res.body.data).toEqual({ enabled: true, referrerReward: 90, refereeReward: 30, minOrderAmount: 200 });
    expect((await call(validateReferralCode, { code: 'RAHUL9' })).statusCode).toBe(200);

    cfg.referralEnabled = false;
    await cfg.save();
    res = await call(getReferralProgramStatus);
    expect(res.body.data).toMatchObject({ enabled: false, referrerReward: 0, refereeReward: 0 });
    const blocked = await call(validateReferralCode, { code: 'RAHUL9' });
    expect(blocked.statusCode).toBe(410);
    expect(blocked.body.code).toBe('REFERRAL_DISABLED');
  });
});
