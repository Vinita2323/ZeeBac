import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Wallet from '../models/Wallet.js';
import SubscriptionPlan from '../models/SubscriptionPlan.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import { paySubscriptionFromWallet, createSubscriptionRazorpayOrder } from './vendor.controller.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn() }));
vi.mock('../utils/razorpay.util.js', () => ({
  getRazorpayInstance: vi.fn(() => ({
    orders: { create: vi.fn(async (o) => ({ id: `order_${Date.now()}`, amount: o.amount, currency: o.currency })) },
  })),
  verifyRazorpaySignature: vi.fn(() => true),
  fetchVerifiedPaymentAmount: vi.fn(async () => 0),
}));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

// A hidden legacy "1 Month" plan and an admin-created 30-day plan share the "1 Month" label.
const setup = async () => {
  await SubscriptionPlan.create({ name: 'Old 1 Month', planType: '1 Month', durationDays: 30, pricing: { independentStore: 499, chainBrand: 999 }, isActive: false });
  const picked = await SubscriptionPlan.create({
    name: 'Starter 30', planType: '1 Month', tierCode: 'STARTER_30_AB12', durationDays: 30,
    pricing: { independentStore: 299, chainBrand: 599 }, freeOrdersPerMonth: 100, extraChargePerOrder: 2, isActive: true,
  });
  const vendor = await Vendor.create({
    zeebacId: 'ZBV-PICK1', storeName: 'Pick Store', ownerName: 'Owner', phone: '9876500001',
    shopType: 'Independent Store', status: 'Verified', subscription: { status: 'NONE' },
  });
  await Wallet.create({ ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId, balance: 5000 });
  return { vendor, picked };
};

describe('vendor picks a specific plan', () => {
  it('wallet purchase charges the exact plan picked, not another plan with the same label', async () => {
    const { vendor, picked } = await setup();
    const res = makeRes();
    await paySubscriptionFromWallet({ user: { id: String(vendor._id) }, body: { planId: String(picked._id), planType: picked.planType } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const pay = await SubscriptionPayment.findOne({ vendorId: vendor._id });
    expect(pay.amount).toBe(299);
    expect(String(pay.planId)).toBe(String(picked._id));
    const v = await Vendor.findById(vendor._id);
    expect(v.subscription.planName).toBe('Starter 30');
    expect(v.subscription.freeOrdersPerMonth).toBe(100);
  });

  it('Razorpay order uses the picked plan price', async () => {
    const { vendor, picked } = await setup();
    const res = makeRes();
    await createSubscriptionRazorpayOrder({ user: { id: String(vendor._id) }, body: { planId: String(picked._id), planType: picked.planType } }, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect((await SubscriptionPayment.findOne({ vendorId: vendor._id })).amount).toBe(299);
  });

  it('refuses a plan the admin has hidden', async () => {
    const { vendor, picked } = await setup();
    await SubscriptionPlan.updateOne({ _id: picked._id }, { isActive: false });
    const res = makeRes();
    await paySubscriptionFromWallet({ user: { id: String(vendor._id) }, body: { planId: String(picked._id) } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(await SubscriptionPayment.countDocuments()).toBe(0);
  });
});
