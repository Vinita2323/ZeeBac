import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Wallet from '../models/Wallet.js';
import SubscriptionPlan from '../models/SubscriptionPlan.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import SubscriptionCycle from '../models/SubscriptionCycle.js';
import {
  createSubscriptionRazorpayOrder,
  verifySubscriptionRazorpayPayment,
  paySubscriptionFromWallet,
  getVendorSubscriptionStatus,
} from './vendor.controller.js';
import { adminActivateVendorSubscription } from './admin.controller.js';
import { activateDueSubscriptions, runSubscriptionActivationSweep } from '../utils/subscriptionQueue.util.js';
import { getOrCreateCycle } from '../utils/orderUsage.util.js';
import { getVendorSubscriptionState } from '../utils/subscription.util.js';

vi.mock('../utils/razorpay.util.js', () => ({
  getRazorpayInstance: vi.fn(() => ({
    orders: { create: vi.fn(async (o) => ({ id: `order_${Date.now()}_${Math.random().toString(36).slice(2)}`, amount: o.amount, currency: o.currency })) },
  })),
  verifyRazorpaySignature: vi.fn((_o, _p, sig) => sig === 'valid_mock_signature'),
  fetchVerifiedPaymentAmount: vi.fn(async () => 499), // INDEPENDENT tier price
}));
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => {}) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);
beforeEach(() => SubscriptionPlan.seedDefaultsIfEmpty());

const DAY = 24 * 60 * 60 * 1000;
const days = (ms) => Math.round(ms / DAY);
const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

// Seeded tiers: INDEPENDENT ₹499 (150 free, ₹6), ESTABLISHED ₹799 (200, ₹5),
// ENTERPRISE ₹999 (300, ₹4), BRAND ₹1499 (500, ₹4) — all 30 days
const TIER = {
  INDEPENDENT: { free: 150, extra: 6 },
  ESTABLISHED: { free: 200, extra: 5 },
  ENTERPRISE: { free: 300, extra: 4 },
  BRAND: { free: 500, extra: 4 },
};

let seq = 0;
/** Vendor on `tier` with `daysLeft` remaining (negative = already expired). */
const makeVendor = async ({ tier = 'ESTABLISHED', daysLeft = 10, status = 'ACTIVE', balance = 20000 } = {}) => {
  seq += 1;
  const now = Date.now();
  const sub = status === 'NONE'
    ? { status: 'NONE' }
    : {
        status,
        planType: '1 Month',
        planName: tier,
        price: 0,
        tierCode: tier,
        freeOrdersPerMonth: TIER[tier].free,
        extraChargePerOrder: TIER[tier].extra,
        startDate: new Date(now - (30 - daysLeft) * DAY),
        cycleAnchor: new Date(now - (30 - daysLeft) * DAY),
        expiresAt: new Date(now + daysLeft * DAY),
        paymentId: `seed-${seq}`,
      };
  const v = await Vendor.create({
    zeebacId: `ZBV-Q${seq}`, storeName: `Queue Store ${seq}`, ownerName: 'O', phone: `98110${String(seq).padStart(5, '0')}`,
    shopType: 'Independent Store', status: 'Verified', hasUsedNewUserBonus: true, subscription: sub,
  });
  await Wallet.create({ ownerId: v._id, ownerType: 'Vendor', ownerZeebacId: v.zeebacId, balance });
  return v;
};

const buyWithWallet = async (vendor, tier) => {
  const r = res();
  await paySubscriptionFromWallet({ user: { id: vendor._id.toString() }, body: { planId: tier } }, r);
  return r;
};

const buyWithRazorpay = async (vendor, tier = 'INDEPENDENT', paymentId = `pay_${Math.random().toString(36).slice(2)}`) => {
  const o = res();
  await createSubscriptionRazorpayOrder({ user: { id: vendor._id.toString() }, body: { planId: tier } }, o);
  expect(o.code).toBe(200);
  return { orderId: o.body.data.orderId, paymentId };
};
const verify = async (vendor, { orderId, paymentId }) => {
  const r = res();
  await verifySubscriptionRazorpayPayment({
    user: { id: vendor._id.toString() },
    body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: 'valid_mock_signature' },
  }, r);
  return r;
};

const reload = (v) => Vendor.findById(v._id).lean();

// ─── Plan changes never touch the running plan ──────────────
describe('purchases while a plan is running are scheduled', () => {
  it.each([
    ['upgrade', 'ESTABLISHED', 'BRAND'],
    ['downgrade', 'ENTERPRISE', 'INDEPENDENT'],
    ['same-plan renewal', 'ESTABLISHED', 'ESTABLISHED'],
  ])('%s (%s → %s): current benefits and expiry unchanged, new plan starts at expiry with full 30 days', async (_l, from, to) => {
    const v = await makeVendor({ tier: from, daysLeft: 10 });
    const before = await reload(v);
    const r = await buyWithWallet(v, to);
    expect(r.code).toBe(200);
    expect(r.body.activationMode).toBe('SCHEDULED');
    expect(r.body.message).toMatch(/is scheduled/);

    const after = await reload(v);
    expect(after.subscription).toMatchObject({
      tierCode: from,
      freeOrdersPerMonth: TIER[from].free,
      extraChargePerOrder: TIER[from].extra,
      status: 'ACTIVE',
    });
    expect(after.subscription.expiresAt.getTime()).toBe(before.subscription.expiresAt.getTime());
    expect(after.subscription.cycleAnchor.getTime()).toBe(before.subscription.cycleAnchor.getTime());

    expect(after.scheduledSubscriptions).toHaveLength(1);
    const q = after.scheduledSubscriptions[0];
    expect(q).toMatchObject({ tierCode: to, freeOrdersPerMonth: TIER[to].free, extraChargePerOrder: TIER[to].extra, durationDays: 30 });
    expect(q.startsAt.getTime()).toBe(before.subscription.expiresAt.getTime());
    expect(days(q.expiresAt - q.startsAt)).toBe(30);

    const pay = await SubscriptionPayment.findOne({ vendorId: v._id, paymentMethod: 'WALLET' }).lean();
    expect(pay).toMatchObject({ paymentStatus: 'SUCCESS', activationMode: 'SCHEDULED' });
    expect(pay.planStartsAt.getTime()).toBe(q.startsAt.getTime());
  });

  it('the open billing cycle keeps the current plan’s limits after buying another plan', async () => {
    const v = await makeVendor({ tier: 'ENTERPRISE', daysLeft: 10 });
    const cycle = await getOrCreateCycle(await Vendor.findById(v._id));
    expect(cycle).toMatchObject({ freeLimit: 300, extraRate: 4 });
    await buyWithWallet(v, 'INDEPENDENT');
    const after = await SubscriptionCycle.findById(cycle._id).lean();
    expect(after).toMatchObject({ freeLimit: 300, extraRate: 4 });
  });

  it('the wallet is charged at purchase time even though the plan starts later', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10, balance: 1000 });
    await buyWithWallet(v, 'ESTABLISHED');
    const w = await Wallet.findOne({ ownerId: v._id }).lean();
    expect(w.balance).toBe(201);
  });
});

// ─── Multiple purchases queue back-to-back ──────────────────
describe('multiple queued purchases', () => {
  it('each plan starts when the previous one ends, losing no days', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10 });
    const base = (await reload(v)).subscription.expiresAt.getTime();
    await buyWithWallet(v, 'BRAND');
    await buyWithWallet(v, 'INDEPENDENT');
    await buyWithWallet(v, 'ENTERPRISE');
    const q = (await reload(v)).scheduledSubscriptions;
    expect(q.map((x) => x.tierCode)).toEqual(['BRAND', 'INDEPENDENT', 'ENTERPRISE']);
    expect(q.map((x) => days(x.startsAt.getTime() - base))).toEqual([0, 30, 60]);
    expect(q.map((x) => days(x.expiresAt.getTime() - base))).toEqual([30, 60, 90]);
  });

  it('Razorpay and wallet purchases share one queue in purchase order', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 5 });
    await buyWithWallet(v, 'BRAND');
    const r = await verify(v, await buyWithRazorpay(v, 'INDEPENDENT'));
    expect(r.body.activationMode).toBe('SCHEDULED');
    const q = (await reload(v)).scheduledSubscriptions;
    expect(q.map((x) => x.tierCode)).toEqual(['BRAND', 'INDEPENDENT']);
    expect(q[1].startsAt.getTime()).toBe(q[0].expiresAt.getTime());
  });
});

// ─── Immediate activation ───────────────────────────────────
describe('no running plan → activate immediately', () => {
  it('first-ever purchase activates now with its own billing cycle', async () => {
    const v = await makeVendor({ status: 'NONE' });
    const r = await buyWithWallet(v, 'ENTERPRISE');
    expect(r.body.activationMode).toBe('ACTIVATED');
    const s = (await reload(v)).subscription;
    expect(s).toMatchObject({ status: 'ACTIVE', tierCode: 'ENTERPRISE', freeOrdersPerMonth: 300 });
    expect(Math.abs(s.startDate.getTime() - Date.now())).toBeLessThan(60 * 1000);
    expect(s.cycleAnchor.getTime()).toBe(s.startDate.getTime());
    expect(days(s.expiresAt - s.startDate)).toBe(30);
  });

  it('a plan in its 24-hour grace period is replaced immediately (store returns at once)', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: -0.1 }); // expired ~2.4h ago
    expect(getVendorSubscriptionState(await reload(v)).inGracePeriod).toBe(true);
    const r = await buyWithWallet(v, 'BRAND');
    expect(r.body.activationMode).toBe('ACTIVATED');
    const after = await reload(v);
    expect(after.subscription.tierCode).toBe('BRAND');
    expect(after.scheduledSubscriptions).toHaveLength(0);
    expect(getVendorSubscriptionState(after).effectiveStatus).toBe('ACTIVE');
  });

  it('a long-expired plan is replaced immediately', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: -40 });
    expect((await buyWithRazorpay(v)).orderId).toBeTruthy();
    const r = await verify(v, await buyWithRazorpay(v));
    expect(r.body.activationMode).toBe('ACTIVATED');
  });
});

// ─── Automatic activation at expiry ─────────────────────────
describe('automatic activation', () => {
  it('the sweep activates the scheduled plan when the current plan ends, with its own new cycle', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10 });
    await buyWithWallet(v, 'BRAND');
    const q = (await reload(v)).scheduledSubscriptions[0];

    // Nothing happens while the current plan is running
    expect(await runSubscriptionActivationSweep()).toBe(0);
    expect((await reload(v)).subscription.tierCode).toBe('ESTABLISHED');

    // Jump to just after expiry
    const at = new Date(q.startsAt.getTime() + 60 * 1000);
    expect(await runSubscriptionActivationSweep(at)).toBe(1);
    const after = await reload(v);
    expect(after.subscription).toMatchObject({ tierCode: 'BRAND', freeOrdersPerMonth: 500, extraChargePerOrder: 4, status: 'ACTIVE' });
    expect(after.subscription.startDate.getTime()).toBe(q.startsAt.getTime()); // planned start kept
    expect(after.subscription.cycleAnchor.getTime()).toBe(q.startsAt.getTime());
    expect(after.subscription.expiresAt.getTime()).toBe(q.expiresAt.getTime());
    expect(after.scheduledSubscriptions).toHaveLength(0);
  });

  it('a late sweep still gives each queued plan its exact planned window', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 2 });
    await buyWithWallet(v, 'BRAND');
    await buyWithWallet(v, 'INDEPENDENT');
    const [q1, q2] = (await reload(v)).scheduledSubscriptions;
    // Server was down until 5 days into the second queued plan
    const at = new Date(q2.startsAt.getTime() + 5 * DAY);
    expect(await activateDueSubscriptions(v._id, at)).toBe(2);
    const s = (await reload(v)).subscription;
    expect(s.tierCode).toBe('INDEPENDENT');
    expect(s.startDate.getTime()).toBe(q1.expiresAt.getTime());
    expect(s.expiresAt.getTime()).toBe(q2.expiresAt.getTime());
  });

  it('concurrent activation checks promote a plan exactly once', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 1 });
    await buyWithWallet(v, 'BRAND');
    await buyWithWallet(v, 'ENTERPRISE');
    const q1 = (await reload(v)).scheduledSubscriptions[0];
    const at = new Date(q1.startsAt.getTime() + 1000);
    const counts = await Promise.all(Array.from({ length: 6 }, () => activateDueSubscriptions(v._id, at)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    const after = await reload(v);
    expect(after.subscription.tierCode).toBe('BRAND');
    expect(after.scheduledSubscriptions.map((x) => x.tierCode)).toEqual(['ENTERPRISE']);
  });

  it('the status endpoint activates a due plan on demand and lists scheduled plans', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10 });
    await buyWithWallet(v, 'BRAND');
    let r = res();
    await getVendorSubscriptionStatus({ user: { id: v._id.toString() } }, r);
    expect(r.body.data.planName).toBe('ESTABLISHED');
    expect(r.body.data.scheduledPlans).toHaveLength(1);
    expect(r.body.data.scheduledPlans[0]).toMatchObject({ planName: expect.any(String), durationDays: 30, freeOrdersPerMonth: 500 });

    // Make the current plan end, then ask for status: the sweep hasn't run but the endpoint promotes it
    await Vendor.updateOne({ _id: v._id }, {
      'subscription.expiresAt': new Date(Date.now() - 1000),
      'scheduledSubscriptions.0.startsAt': new Date(Date.now() - 1000),
      'scheduledSubscriptions.0.expiresAt': new Date(Date.now() + 30 * DAY),
    });
    r = res();
    await getVendorSubscriptionStatus({ user: { id: v._id.toString() } }, r);
    expect(r.body.data.tierCode).toBe('BRAND');
    expect(r.body.data.effectiveStatus).toBe('ACTIVE');
    expect(r.body.data.scheduledPlans).toHaveLength(0);
  });
});

// ─── Duplicate payment callbacks ────────────────────────────
describe('duplicate payment callbacks', () => {
  it('a repeated verify call does not queue the plan twice', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10 });
    const p = await buyWithRazorpay(v);
    expect((await verify(v, p)).body.activationMode).toBe('SCHEDULED');
    const again = await verify(v, p);
    expect(again.code).toBe(200);
    expect(again.body.message).toMatch(/already processed/);
    expect((await reload(v)).scheduledSubscriptions).toHaveLength(1);
    expect(await SubscriptionPayment.countDocuments({ vendorId: v._id, paymentStatus: 'SUCCESS' })).toBe(1);
  });

  it('simultaneous verify calls apply the payment exactly once', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10 });
    const p = await buyWithRazorpay(v);
    const results = await Promise.all(Array.from({ length: 4 }, () => verify(v, p)));
    expect(results.every((r) => r.code === 200)).toBe(true);
    expect(results.filter((r) => r.body.activationMode === 'SCHEDULED')).toHaveLength(1);
    expect((await reload(v)).scheduledSubscriptions).toHaveLength(1);
  });

  it('a repeated callback for an immediately-activated plan does not extend it', async () => {
    const v = await makeVendor({ status: 'NONE' });
    const p = await buyWithRazorpay(v);
    await verify(v, p);
    const first = (await reload(v)).subscription.expiresAt.getTime();
    await verify(v, p);
    const after = await reload(v);
    expect(after.subscription.expiresAt.getTime()).toBe(first);
    expect(after.scheduledSubscriptions).toHaveLength(0);
  });
});

// ─── Admin override ─────────────────────────────────────────
describe('admin manual activation', () => {
  it('replaces the running plan and re-dates queued plans to follow it', async () => {
    const v = await makeVendor({ tier: 'ESTABLISHED', daysLeft: 10 });
    await buyWithWallet(v, 'BRAND');
    const r = res();
    await adminActivateVendorSubscription({ params: { vendorId: v._id.toString() }, body: { planId: 'ENTERPRISE', days: 60 } }, r);
    expect(r.code).toBe(200);
    const after = await reload(v);
    expect(after.subscription.tierCode).toBe('ENTERPRISE');
    expect(after.scheduledSubscriptions).toHaveLength(1);
    expect(after.scheduledSubscriptions[0].startsAt.getTime()).toBe(after.subscription.expiresAt.getTime());
    expect(days(after.scheduledSubscriptions[0].expiresAt - after.scheduledSubscriptions[0].startsAt)).toBe(30);
  });
});
