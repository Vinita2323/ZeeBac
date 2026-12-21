import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import OrderUsage from '../models/OrderUsage.js';
import SubscriptionCycle from '../models/SubscriptionCycle.js';
import SubscriptionPlan, { toPlanView } from '../models/SubscriptionPlan.js';
import RewardConfig from '../models/RewardConfig.js';
import { recordCompletedOrderUsage, reverseOrderUsage } from '../utils/orderUsage.util.js';
import { collectVendorDues, runDuesSweep, refreshVendorDuesState } from '../utils/orderDues.util.js';
import { creditWallet } from '../utils/wallet.util.js';
import { runInTransaction } from '../utils/sellerSettlement.util.js';
import { createOrder } from './order.controller.js';
import { getVendorOrderDues, payVendorOrderDues, getVendorSubscriptionPlans } from './vendor.controller.js';
import { updateAdminSubscriptionPlan, updateSubscriptionSettings, getAdminSubscriptionPlans } from './admin.controller.js';

const { sendNotification } = vi.hoisted(() => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../services/notification.service.js', () => ({ sendNotification }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  await clearCollections();
  sendNotification.mockClear();
});

const DAY = 86400000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const adminReq = (extra = {}) => ({ user: { id: '64b000000000000000000001', role: 'admin' }, params: {}, body: {}, query: {}, ...extra });

let seq = 0;
// Vendor with a bucketed wallet (the modern wallet that can never go negative).
const makeVendor = async ({ freeOrders = 0, rate = 6, cash = 0, earned = 0, purchased = 0, planId } = {}) => {
  const anchor = new Date(Date.now() - 2 * DAY);
  const vendor = await Vendor.create({
    storeName: `Dues Store ${++seq}`,
    ownerName: 'Owner',
    zeebacId: `ZBV-D${seq}${Math.floor(Math.random() * 1000)}`,
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    status: 'Verified',
    subscription: {
      planType: '1 Month', status: 'ACTIVE', startDate: anchor, cycleAnchor: anchor,
      expiresAt: new Date(Date.now() + 30 * DAY), tierCode: 'INDEPENDENT', planName: 'Independent Seller',
      planId: planId ? String(planId) : undefined, freeOrdersPerMonth: freeOrders, extraChargePerOrder: rate,
    },
  });
  await Wallet.create({
    ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId,
    balance: cash + earned + purchased, cashEarnings: cash, earnedCoins: earned, purchasedPoints: purchased, bucketsVersion: 1,
  });
  return vendor;
};
const fakeOrder = (vendor) => ({
  _id: new mongoose.Types.ObjectId(),
  vendorId: vendor._id,
  orderId: `ORD-D-${++seq}`,
  orderStatus: 'DELIVERED',
  riderDetails: { deliveredAt: new Date() },
});
const deliverMany = async (vendor, n) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await recordCompletedOrderUsage(fakeOrder(vendor)));
  return out;
};
const wallet = (vendorId) => Wallet.findOne({ ownerId: vendorId });
const feeDebits = (vendorId) => WalletTransaction.find({ ownerId: vendorId, category: 'extra_order_fee', type: 'debit' });
const setLimit = (n) => RewardConfig.updateOne({}, { $set: { maxUnpaidOrderDues: n } }, { upsert: true });
const creditMoney = (vendor, amount, category = 'payment_received') =>
  runInTransaction((session) =>
    creditWallet({ session, ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId, amount, category, description: 'test credit' })
  );

describe('unpaid extra-order charges', () => {
  it('records a charge as unpaid when the wallet is short, and shows it in the dues snapshot', async () => {
    await setLimit(100);
    const vendor = await makeVendor({ cash: 0 });
    const [r] = await deliverMany(vendor, 1);
    expect(r.usage.classification).toBe('EXTRA');
    expect(r.usage.chargeStatus).toBe('PENDING');

    const state = await refreshVendorDuesState(vendor._id);
    expect(state.pendingAmount).toBe(6);
    expect(state.pendingCount).toBe(1);
    expect(state.ordersPaused).toBe(false);
    expect((await wallet(vendor._id)).balance).toBe(0); // never negative
  });

  it('earned coins can never pay order fees', async () => {
    await setLimit(100);
    const vendor = await makeVendor({ earned: 500 });
    await deliverMany(vendor, 2);
    const r = await collectVendorDues(vendor._id);
    expect(r.charged).toBe(0);
    expect((await wallet(vendor._id)).earnedCoins).toBe(500);
  });

  it('pauses NEW online orders at the admin limit, without affecting existing orders', async () => {
    await setLimit(12);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 2); // ₹12 unpaid
    const state = await refreshVendorDuesState(vendor._id);
    expect(state.ordersPaused).toBe(true);
    expect(sendNotification.mock.calls.some(([n]) => /paused/i.test(n.title))).toBe(true);

    const customer = await User.create({ name: 'Cust', phone: `8${Math.floor(100000000 + Math.random() * 899999999)}`, zeebacId: 'ZBC-D1', status: 'Active' });
    const res = makeRes();
    await createOrder({ user: { id: String(customer._id) }, body: { vendorZeebacId: vendor.zeebacId, items: [{ name: 'X', price: 10, quantity: 1 }] } }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('VENDOR_ORDERS_PAUSED');
    expect(res.json.mock.calls[0][0].message).toMatch(/temporarily not accepting online orders/);

    // An order that was already placed can still be delivered and counted while paused.
    const r = await recordCompletedOrderUsage(fakeOrder(vendor));
    expect(r.usage).toBeTruthy();
    expect(await OrderUsage.countDocuments({ vendorId: vendor._id })).toBe(3);
  });

  it('a limit of 0 never pauses orders', async () => {
    await setLimit(0);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 5);
    expect((await refreshVendorDuesState(vendor._id)).ordersPaused).toBe(false);
  });

  it('automatically collects unpaid charges when money is credited, then resumes orders', async () => {
    await setLimit(12);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 3); // ₹18 unpaid
    expect((await refreshVendorDuesState(vendor._id)).ordersPaused).toBe(true);

    await creditMoney(vendor, 50); // customer payment → cash earnings
    await wait(4000); // debounced collection runs ~3s after the credit

    expect(await OrderUsage.countDocuments({ vendorId: vendor._id, chargeStatus: 'PENDING' })).toBe(0);
    expect(await OrderUsage.countDocuments({ vendorId: vendor._id, chargeStatus: 'DEDUCTED' })).toBe(3);
    const w = await wallet(vendor._id);
    expect(w.balance).toBe(32);
    expect(w.cashEarnings).toBe(32);
    const debits = await feeDebits(vendor._id);
    expect(debits).toHaveLength(3);
    expect(debits.every((d) => /collected automatically \(wallet credit\)/.test(d.description))).toBe(true);
    const v = await Vendor.findById(vendor._id);
    expect(v.orderDues.ordersPaused).toBe(false);
    expect(v.orderDues.pendingAmount).toBe(0);
  }, 20000);

  it('earned-coin credits do not trigger collection', async () => {
    await setLimit(100);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 1);
    await creditMoney(vendor, 50, 'points_redeemed'); // earned coins
    await wait(3500);
    expect(await OrderUsage.countDocuments({ vendorId: vendor._id, chargeStatus: 'PENDING' })).toBe(1);
  }, 15000);

  it('collects oldest first and stops when money runs out (partial collection)', async () => {
    await setLimit(1000);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 4); // 4 × ₹6
    await Wallet.updateOne({ ownerId: vendor._id }, { $set: { cashEarnings: 13, balance: 13 } });
    const r = await collectVendorDues(vendor._id);
    expect(r.charged).toBe(2);
    expect(r.amount).toBe(12);
    expect(r.remaining).toBe(12);
    expect((await wallet(vendor._id)).balance).toBe(1);
  });

  it('never deducts a charge twice, even with many collections at once', async () => {
    await setLimit(1000);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 5); // ₹30 unpaid
    await Wallet.updateOne({ ownerId: vendor._id }, { $set: { cashEarnings: 1000, balance: 1000 } });

    await Promise.all([
      collectVendorDues(vendor._id, { trigger: 'a' }),
      collectVendorDues(vendor._id, { trigger: 'b' }),
      runDuesSweep(),
      runDuesSweep(),
      collectVendorDues(vendor._id, { trigger: 'c' }),
    ]);
    await collectVendorDues(vendor._id);

    expect((await wallet(vendor._id)).balance).toBe(970);
    expect(await feeDebits(vendor._id)).toHaveLength(5);
    expect(await OrderUsage.countDocuments({ vendorId: vendor._id, chargeStatus: 'DEDUCTED' })).toBe(5);
  });

  it('daily sweep collects dues for every vendor that can now pay', async () => {
    await setLimit(1000);
    const a = await makeVendor({ cash: 0 });
    const b = await makeVendor({ cash: 0 });
    await deliverMany(a, 2);
    await deliverMany(b, 1);
    await Wallet.updateOne({ ownerId: a._id }, { $set: { purchasedPoints: 100, balance: 100 } });
    const r = await runDuesSweep();
    expect(r.vendors).toBe(2);
    expect(r.charged).toBe(2);
    expect(await OrderUsage.countDocuments({ vendorId: b._id, chargeStatus: 'PENDING' })).toBe(1);
  });

  it('a refund of an unpaid-charge order cancels the due instead of charging it', async () => {
    await setLimit(6);
    const vendor = await makeVendor({ cash: 0 });
    const [r] = await deliverMany(vendor, 1);
    expect((await refreshVendorDuesState(vendor._id)).ordersPaused).toBe(true);
    await reverseOrderUsage({ orderId: r.usage.orderId, reason: 'refunded' });
    await wait(50);
    const v = await Vendor.findById(vendor._id);
    expect(v.orderDues.pendingAmount).toBe(0);
    expect(v.orderDues.ordersPaused).toBe(false);
    expect(await feeDebits(vendor._id)).toHaveLength(0);
  });

  it('vendor endpoints show dues with history and let the vendor pay now', async () => {
    await setLimit(1000);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 2);
    const req = { user: { id: String(vendor._id) } };

    const r1 = makeRes();
    await getVendorOrderDues(req, r1);
    const d = r1.json.mock.calls[0][0].data;
    expect(d.pendingAmount).toBe(12);
    expect(d.pending).toHaveLength(2);
    expect(d.shortfall).toBe(12);

    const r2 = makeRes();
    await payVendorOrderDues(req, r2);
    expect(r2.json.mock.calls[0][0].message).toMatch(/Not enough balance/);

    await Wallet.updateOne({ ownerId: vendor._id }, { $set: { cashEarnings: 20, balance: 20 } });
    const r3 = makeRes();
    await payVendorOrderDues(req, r3);
    expect(r3.json.mock.calls[0][0].message).toMatch(/All pending charges are cleared/);

    const r4 = makeRes();
    await getVendorOrderDues(req, r4);
    const after = r4.json.mock.calls[0][0].data;
    expect(after.pendingAmount).toBe(0);
    expect(after.history.filter((h) => h.category === 'extra_order_fee')).toHaveLength(2);
  });

  it('changing the admin limit pauses vendors immediately', async () => {
    await setLimit(1000);
    const vendor = await makeVendor({ cash: 0 });
    await deliverMany(vendor, 2);
    await refreshVendorDuesState(vendor._id);
    const res = makeRes();
    await updateSubscriptionSettings(adminReq({ body: { maxUnpaidOrderDues: 10 } }), res);
    expect(res.json.mock.calls[0][0].data.maxUnpaidOrderDues).toBe(10);
    expect((await Vendor.findById(vendor._id)).orderDues.ordersPaused).toBe(true);
  });
});

describe('dynamic plan benefits', () => {
  const makePlan = () =>
    SubscriptionPlan.create({
      name: 'Independent Seller', planType: '1 Month', tierCode: 'INDEPENDENT', durationDays: 30,
      pricing: { independentStore: 499, chainBrand: 499 }, freeOrdersPerMonth: 150, extraChargePerOrder: 6,
      features: ['150 free completed online orders every billing cycle', '₹6 per completed order after the free limit (deducted from wallet)', 'Listed on Customer Map & Search'],
      description: '₹499/month · 150 free orders · ₹6/extra order',
    });

  it('builds the order-limit lines from live settings and drops stale typed copies', async () => {
    const view = toPlanView(await makePlan());
    expect(view.displayFeatures).toEqual([
      '150 free completed online orders every billing cycle',
      '₹6 per completed order after the free limit (deducted from wallet)',
      'Listed on Customer Map & Search',
    ]);
    expect(view.customFeatures).toEqual(['Listed on Customer Map & Search']);
    // Old typed description is replaced by the live summary
    expect(view.description).toBe(view.summary);
    expect(view.summary).toBe('₹499 for 30 days · 150 free orders · ₹6/extra order');
  });

  it('admin edit updates the plan text everywhere and the limits of current subscribers', async () => {
    const plan = await makePlan();
    const vendor = await makeVendor({ freeOrders: 150, rate: 6, cash: 100, planId: plan._id });
    await deliverMany(vendor, 1); // creates the open cycle with the old limits

    const res = makeRes();
    await updateAdminSubscriptionPlan(adminReq({ params: { id: plan._id }, body: { freeOrdersPerMonth: 200, extraChargePerOrder: 4 } }), res);
    const body = res.json.mock.calls[0][0];
    expect(body.subscribersUpdated).toBe(1);
    expect(body.data.displayFeatures[0]).toBe('200 free completed online orders every billing cycle');
    expect(body.data.displayFeatures[1]).toBe('₹4 per completed order after the free limit (deducted from wallet)');

    const v = await Vendor.findById(vendor._id);
    expect(v.subscription.freeOrdersPerMonth).toBe(200);
    expect(v.subscription.extraChargePerOrder).toBe(4);
    const cycle = await SubscriptionCycle.findOne({ vendorId: vendor._id });
    expect(cycle.freeLimit).toBe(200);
    expect(cycle.extraRate).toBe(4);
    expect(sendNotification.mock.calls.some(([n]) => /plan updated/.test(n.title))).toBe(true);

    // Vendor & admin plan lists show the new numbers
    const vr = makeRes();
    await getVendorSubscriptionPlans({ user: { id: String(vendor._id) } }, vr);
    expect(vr.json.mock.calls[0][0].data[0].displayFeatures[0]).toMatch(/^200 free/);
    const ar = makeRes();
    await getAdminSubscriptionPlans(adminReq(), ar);
    expect(ar.json.mock.calls[0][0].data.plans.find((p) => String(p._id) === String(plan._id)).displayFeatures[0]).toMatch(/^200 free/);
  });

  it('unlimited plans say so', async () => {
    const plan = await makePlan();
    plan.freeOrdersPerMonth = null;
    expect(toPlanView(plan).displayFeatures[0]).toBe('Unlimited completed online orders every billing cycle');
  });
});

describe('Paying charges from sales money', () => {
  it('Pay now takes the charge from the sales balance when the wallet is empty', async () => {
    const { default: SellerLedger } = await import('../models/SellerLedger.js');
    const { getSellerBalance } = await import('../utils/sellerSettlement.util.js');
    const vendor = await makeVendor({ freeOrders: 0, rate: 10 });
    await deliverMany(vendor, 1);
    expect((await OrderUsage.findOne({ vendorId: vendor._id })).chargeStatus).toBe('PENDING');
    await SellerLedger.create({ vendorId: vendor._id, type: 'ORDER_CREDIT', amount: 620, status: 'AVAILABLE', idempotencyKey: `T:${vendor._id}` });

    const res = makeRes();
    await payVendorOrderDues({ user: { id: String(vendor._id), role: 'vendor' }, body: {} }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.data.remaining).toBe(0);
    expect(body.data.fromSales).toBe(10);
    expect(body.message).toContain('sales balance');
    expect((await OrderUsage.findOne({ vendorId: vendor._id })).chargeStatus).toBe('DEDUCTED');
    expect((await getSellerBalance(vendor._id)).withdrawable).toBe(610);

    // Paying again never takes it twice
    await payVendorOrderDues({ user: { id: String(vendor._id), role: 'vendor' }, body: {} }, makeRes());
    expect((await getSellerBalance(vendor._id)).withdrawable).toBe(610);
  });
});
