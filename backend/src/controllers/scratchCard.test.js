import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import Transaction from '../models/Transaction.js';
import RewardConfig from '../models/RewardConfig.js';
import Wallet from '../models/Wallet.js';
import Order from '../models/Order.js';
import WalletTransaction from '../models/WalletTransaction.js';
import { claimScratchCard, getRewardData } from './user.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const call = (fn, userId) => new Promise((resolve) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); return this; } };
  fn({ user: { id: String(userId), role: 'customer' }, body: {}, query: {} }, res);
});

let n = 0;
const pay = async (customer, vendor, { status = 'Approved', daysAgo = 0 } = {}) => {
  n += 1;
  const t = await Transaction.create({
    transactionId: `TX-SC-${n}`, customerId: customer._id, vendorId: vendor._id,
    type: 'merchant_payment', initiatedBy: 'customer', amount: 100, cashbackPercent: 0, cashbackAmount: 0,
    source: 'merchant_payment', status,
  });
  if (daysAgo) {
    await Transaction.collection.updateOne({ _id: t._id }, { $set: { createdAt: new Date(Date.now() - daysAgo * 864e5) } });
  }
};

const setup = async (cfg = {}) => {
  await RewardConfig.create({ milestoneInterval: 2, minScratchReward: 10, maxScratchReward: 10, isActive: true, ...cfg });
  const customer = await User.create({ name: 'SC', phone: '7811199001', zeebacId: 'ZBC-SC1' });
  const vendor = await Vendor.create({ zeebacId: 'ZBV-SC1', ownerName: 'V', storeName: 'V', phone: '9811199001', status: 'Verified' });
  return { customer, vendor };
};

describe('scratch cards', () => {
  it('a delivered app order counts as a payment; cancelled and unpaid ones do not', async () => {
    const { customer, vendor } = await setup();
    const base = { customerId: customer._id, vendorId: vendor._id, createdAt: new Date(), updatedAt: new Date() };
    await Order.collection.insertMany([
      { ...base, orderId: 'ZBC-RW1', orderStatus: 'DELIVERED', paymentStatus: 'PAID' },
      { ...base, orderId: 'ZBC-RW2', orderStatus: 'CANCELLED', paymentStatus: 'PAID' },
      { ...base, orderId: 'ZBC-RW3', orderStatus: 'PLACED', paymentStatus: 'PENDING' },
    ]);
    let r = await call(getRewardData, customer._id);
    expect(r.body.data.progress).toMatchObject({ paymentsCount: 1, availableCards: 0 });
    expect(r.body.data.streak.days).toBe(1);
    await Order.collection.insertOne({ ...base, orderId: 'ZBC-RW4', orderStatus: 'DELIVERED', paymentStatus: 'PAID' });
    r = await call(getRewardData, customer._id);
    expect(r.body.data.progress).toMatchObject({ paymentsCount: 2, availableCards: 1 });
  });

  it('only approved payments count, and the server reports progress', async () => {
    const { customer, vendor } = await setup();
    await pay(customer, vendor);
    await pay(customer, vendor, { status: 'Rejected' });
    await pay(customer, vendor, { status: 'Pending' });
    let r = await call(getRewardData, customer._id);
    expect(r.body.data.progress).toMatchObject({ paymentsCount: 1, availableCards: 0, paymentsToNextCard: 1, milestoneInterval: 2 });
    await pay(customer, vendor);
    r = await call(getRewardData, customer._id);
    expect(r.body.data.progress).toMatchObject({ paymentsCount: 2, availableCards: 1, paymentsInCurrentCycle: 0 });
  });

  it('two taps at the same time pay one card once', async () => {
    const { customer, vendor } = await setup();
    await pay(customer, vendor); await pay(customer, vendor);
    const results = await Promise.all([call(claimScratchCard, customer._id), call(claimScratchCard, customer._id), call(claimScratchCard, customer._id)]);
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    expect(results.filter((x) => x.status === 400)).toHaveLength(2);
    const wallet = await Wallet.findOne({ ownerId: customer._id });
    expect(wallet.balance).toBe(10);
    expect(await WalletTransaction.countDocuments({ ownerId: customer._id, category: 'scratch_card_reward' })).toBe(1);
    expect((await User.findById(customer._id)).scratchCardsClaimed).toBe(1);
  });

  it('a claim does not overwrite a wallet change made by something else', async () => {
    const { customer, vendor } = await setup();
    await pay(customer, vendor); await pay(customer, vendor);
    await Wallet.create({ ownerId: customer._id, ownerType: 'User', ownerZeebacId: 'ZBC-SC1', balance: 100 });
    await Promise.all([
      call(claimScratchCard, customer._id),
      Wallet.updateOne({ ownerId: customer._id }, { $inc: { balance: 50 } }),
    ]);
    expect((await Wallet.findOne({ ownerId: customer._id })).balance).toBe(160);
  });

  it('is refused while the programme is paused', async () => {
    const { customer, vendor } = await setup({ isActive: false });
    await pay(customer, vendor); await pay(customer, vendor);
    const r = await call(claimScratchCard, customer._id);
    expect(r.status).toBe(403);
    expect(await Wallet.countDocuments({ ownerId: customer._id })).toBe(0);
  });

  it('streak counts consecutive days with a payment, ending today or yesterday', async () => {
    const { customer, vendor } = await setup();
    await pay(customer, vendor, { daysAgo: 1 });
    await pay(customer, vendor, { daysAgo: 2 });
    await pay(customer, vendor, { daysAgo: 2 });
    await pay(customer, vendor, { daysAgo: 4 });
    let r = await call(getRewardData, customer._id);
    expect(r.body.data.streak).toEqual({ days: 2, paidToday: false });
    await pay(customer, vendor);
    r = await call(getRewardData, customer._id);
    expect(r.body.data.streak).toEqual({ days: 3, paidToday: true });
  });

  it('no payments: no streak', async () => {
    const { customer } = await setup();
    const r = await call(getRewardData, customer._id);
    expect(r.body.data.streak.days).toBe(0);
  });
});
