/**
 * Admin-configurable extra-order charge: flat rupees or a percentage of the order value.
 *
 * The amount itself (extraChargePerOrder) already existed; this covers the new
 * extraChargeType option and, just as importantly, pins down that FLAT plans bill
 * exactly as they did before the option was added.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Wallet from '../models/Wallet.js';
import Order from '../models/Order.js';
import SubscriptionCycle from '../models/SubscriptionCycle.js';
import SubscriptionPlan, {
  normalizeExtraChargeType,
  resolveExtraCharge,
  extraChargeLabel,
  buildPlanBenefits,
  toPlanView,
  EXTRA_CHARGE_TYPES,
} from '../models/SubscriptionPlan.js';
import { recordCompletedOrderUsage, getVendorUsageSummary, buildPlanSnapshot } from '../utils/orderUsage.util.js';
import { resolvePlanPrice } from '../utils/subscription.util.js';
import { createAdminSubscriptionPlan, updateAdminSubscriptionPlan } from './admin.controller.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const DAY = 86400000;

const makeVendor = async ({ freeOrders = 1, rate = 6, chargeType = 'FLAT', balance = 10000 } = {}) => {
  const anchor = new Date(Date.now() - 2 * DAY);
  const vendor = await Vendor.create({
    storeName: 'Charge Mode Store',
    ownerName: 'Owner',
    zeebacId: `ZV-${Math.random().toString(36).slice(2, 10)}`,
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    status: 'Verified',
    subscription: {
      planType: '1 Month',
      status: 'ACTIVE',
      startDate: anchor,
      cycleAnchor: anchor,
      expiresAt: new Date(Date.now() + 30 * DAY),
      tierCode: 'INDEPENDENT',
      planName: 'Test tier',
      freeOrdersPerMonth: freeOrders,
      extraChargePerOrder: rate,
      extraChargeType: chargeType,
    },
  });
  await Wallet.create({ ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: 'VEND-T', balance });
  return vendor;
};

let seq = 0;
/** A delivered order. itemTotal is the subtotal a percentage charge is taken from. */
const deliver = async (vendor, { itemTotal = 1000 } = {}) => {
  const order = {
    _id: new mongoose.Types.ObjectId(),
    vendorId: vendor._id,
    orderId: `ORD-CM-${++seq}`,
    orderStatus: 'DELIVERED',
    itemTotal,
    riderDetails: { deliveredAt: new Date() },
  };
  return recordCompletedOrderUsage(order);
};

const walletBalance = async (vendorId) => (await Wallet.findOne({ ownerId: vendorId })).balance;
const cycleOf = async (vendorId) => SubscriptionCycle.findOne({ vendorId }).sort({ cycleStart: -1 });

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const req = (extra = {}) => ({ user: { id: '64b000000000000000000001', role: 'admin' }, params: {}, body: {}, query: {}, ...extra });
const body = (res) => res.json.mock.calls[0][0];

// ─── Pure helpers ────────────────────────────────────────────────────────────

describe('normalizeExtraChargeType', () => {
  it('treats anything that is not an explicit PERCENT as FLAT, so legacy plans keep working', () => {
    for (const v of [undefined, null, '', 'FLAT', 'flat', 'nonsense', 0, 'PERCENTAGE ']) {
      expect(normalizeExtraChargeType(v)).toBe('FLAT');
    }
  });

  it('accepts PERCENT in any casing or padding', () => {
    for (const v of ['PERCENT', 'percent', ' Percent ', 'pErCeNt']) {
      expect(normalizeExtraChargeType(v)).toBe('PERCENT');
    }
  });

  it('exposes exactly the two supported modes', () => {
    expect(EXTRA_CHARGE_TYPES).toEqual(['FLAT', 'PERCENT']);
  });
});

describe('resolveExtraCharge', () => {
  it('FLAT returns the rupee amount and ignores the order value entirely', () => {
    expect(resolveExtraCharge(6, 'FLAT', 1000)).toBe(6);
    expect(resolveExtraCharge(6, 'FLAT', 25)).toBe(6);
    expect(resolveExtraCharge(6, 'FLAT', undefined)).toBe(6);
  });

  it('PERCENT takes that share of the order subtotal', () => {
    expect(resolveExtraCharge(2, 'PERCENT', 1000)).toBe(20);
    expect(resolveExtraCharge(10, 'PERCENT', 250)).toBe(25);
    expect(resolveExtraCharge(100, 'PERCENT', 480)).toBe(480);
  });

  it('rounds a percentage to paise', () => {
    expect(resolveExtraCharge(2.5, 'PERCENT', 400)).toBe(10);
    expect(resolveExtraCharge(3, 'PERCENT', 99.99)).toBe(3);
    expect(resolveExtraCharge(1, 'PERCENT', 1234.56)).toBe(12.35);
    // Exact half-paise lands wherever the shared r2() helper puts it (2.5% of 333
    // is 8.325, and 8.325 * 100 is 832.4999... in binary floating point). Asserted
    // so a future change to r2() is a deliberate, visible decision rather than a
    // silent shift in what merchants are billed.
    expect(resolveExtraCharge(2.5, 'PERCENT', 333)).toBe(8.32);
  });

  it('charges nothing when the rate is zero or the order has no value', () => {
    expect(resolveExtraCharge(0, 'PERCENT', 1000)).toBe(0);
    expect(resolveExtraCharge(0, 'FLAT', 1000)).toBe(0);
    expect(resolveExtraCharge(2, 'PERCENT', 0)).toBe(0);
    expect(resolveExtraCharge(2, 'PERCENT', undefined)).toBe(0);
  });
});

describe('extraChargeLabel', () => {
  it('reads as rupees for flat and as a share for percent', () => {
    expect(extraChargeLabel(6, 'FLAT')).toBe('₹6');
    expect(extraChargeLabel(2, 'PERCENT')).toBe('2% of order value');
    expect(extraChargeLabel(6, undefined)).toBe('₹6');
  });
});

describe('plan benefit lines', () => {
  it('states the percentage instead of a rupee figure when the plan is percent-based', () => {
    const lines = buildPlanBenefits({ tierCode: 'X', freeOrdersPerMonth: 150, extraChargePerOrder: 2, extraChargeType: 'PERCENT' });
    expect(lines[1]).toContain('2% of order value');
    expect(lines[1]).not.toContain('₹2');
  });

  it('is unchanged for a flat plan', () => {
    const lines = buildPlanBenefits({ tierCode: 'X', freeOrdersPerMonth: 150, extraChargePerOrder: 6, extraChargeType: 'FLAT' });
    expect(lines[1]).toContain('₹6 per completed order after the free limit');
  });

  it('toPlanView always reports a mode, so a legacy plan row reads as FLAT', async () => {
    const plan = await SubscriptionPlan.create({
      name: 'Legacy', planType: '1 Month', tierCode: 'LEGACYTIER', durationDays: 30,
      pricing: { independentStore: 499, chainBrand: 499 }, freeOrdersPerMonth: 10, extraChargePerOrder: 4,
    });
    await SubscriptionPlan.updateOne({ _id: plan._id }, { $unset: { extraChargeType: '' } });
    const raw = await SubscriptionPlan.findById(plan._id).lean();
    expect(raw.extraChargeType).toBeUndefined();
    expect(toPlanView(raw).extraChargeType).toBe('FLAT');
  });
});

// ─── Billing ─────────────────────────────────────────────────────────────────

describe('charging an extra order', () => {
  it('a percent plan debits that share of the order subtotal', async () => {
    const vendor = await makeVendor({ freeOrders: 1, rate: 2, chargeType: 'PERCENT' });
    await deliver(vendor, { itemTotal: 1000 }); // free slot
    const { usage } = await deliver(vendor, { itemTotal: 1000 }); // extra → 2% of 1000

    expect(usage.classification).toBe('EXTRA');
    expect(usage.chargeAmount).toBe(20);
    expect(await walletBalance(vendor._id)).toBe(10000 - 20);
    expect((await cycleOf(vendor._id)).extraChargeTotal).toBe(20);
  });

  it('a percent plan scales with each order, so a cheap order costs less', async () => {
    const vendor = await makeVendor({ freeOrders: 0, rate: 10, chargeType: 'PERCENT' });
    const a = await deliver(vendor, { itemTotal: 1000 });
    const b = await deliver(vendor, { itemTotal: 50 });

    expect(a.usage.chargeAmount).toBe(100);
    expect(b.usage.chargeAmount).toBe(5);
    expect(await walletBalance(vendor._id)).toBe(10000 - 105);
  });

  it('REGRESSION: a flat plan bills the same rupees no matter the order value', async () => {
    const vendor = await makeVendor({ freeOrders: 0, rate: 6, chargeType: 'FLAT' });
    const a = await deliver(vendor, { itemTotal: 1000 });
    const b = await deliver(vendor, { itemTotal: 50 });

    expect(a.usage.chargeAmount).toBe(6);
    expect(b.usage.chargeAmount).toBe(6);
    expect(await walletBalance(vendor._id)).toBe(10000 - 12);
  });

  it('REGRESSION: a plan with no mode stored at all still bills flat', async () => {
    const vendor = await makeVendor({ freeOrders: 0, rate: 6 });
    await Vendor.updateOne({ _id: vendor._id }, { $unset: { 'subscription.extraChargeType': '' } });
    // Confirm the stored document really has no mode (Mongoose would otherwise
    // hide this by applying the schema default on hydration).
    const raw = await Vendor.collection.findOne({ _id: vendor._id });
    expect(raw.subscription.extraChargeType).toBeUndefined();

    const fresh = await Vendor.findById(vendor._id);
    const { usage } = await deliver(fresh, { itemTotal: 1000 });
    expect(usage.chargeAmount).toBe(6);
  });

  it('a 0% rate charges nothing and leaves the order free of debit', async () => {
    const vendor = await makeVendor({ freeOrders: 0, rate: 0, chargeType: 'PERCENT' });
    const { usage } = await deliver(vendor, { itemTotal: 1000 });
    expect(usage.chargeAmount).toBe(0);
    expect(usage.chargeStatus).toBe('NONE');
    expect(await walletBalance(vendor._id)).toBe(10000);
  });
});

describe('the mode travels with the plan snapshot', () => {
  it('is written onto the billing cycle when it is opened', async () => {
    const vendor = await makeVendor({ freeOrders: 0, rate: 2, chargeType: 'PERCENT' });
    await deliver(vendor, { itemTotal: 500 });
    const cycle = await cycleOf(vendor._id);
    expect(cycle.extraChargeType).toBe('PERCENT');
    expect(cycle.extraRate).toBe(2);
  });

  it('buildPlanSnapshot carries it from the plan onto the vendor', () => {
    const snap = buildPlanSnapshot({ tierCode: 'T', freeOrdersPerMonth: 10, extraChargePerOrder: 2, extraChargeType: 'PERCENT' }, null, new Date());
    expect(snap.extraChargeType).toBe('PERCENT');
    expect(buildPlanSnapshot({ tierCode: 'T', extraChargePerOrder: 6 }, null, new Date()).extraChargeType).toBe('FLAT');
  });

  it('resolvePlanPrice reads it off the plan the merchant is buying', async () => {
    await SubscriptionPlan.create({
      name: 'Percent Tier', planType: '1 Month', tierCode: 'PCTTIER', durationDays: 30,
      pricing: { independentStore: 499, chainBrand: 499 },
      freeOrdersPerMonth: 100, extraChargePerOrder: 3, extraChargeType: 'PERCENT',
    });
    const info = await resolvePlanPrice('1 Month', 'Independent Store', { tierCode: 'PCTTIER' });
    expect(info.extraChargeType).toBe('PERCENT');
    expect(info.extraChargePerOrder).toBe(3);
  });

  it('the vendor usage summary reports the mode so the app can label it', async () => {
    const vendor = await makeVendor({ freeOrders: 2, rate: 2, chargeType: 'PERCENT' });
    const summary = await getVendorUsageSummary(vendor._id);
    expect(summary.plan.extraChargeType).toBe('PERCENT');
  });
});

// ─── Admin side: the option itself ───────────────────────────────────────────

describe('admin sets the mode', () => {
  const create = async (over = {}) => {
    const res = makeRes();
    await createAdminSubscriptionPlan(
      req({ body: { name: `Plan ${Math.random().toString(36).slice(2, 7)}`, durationDays: 30, pricing: { independentStore: 699, chainBrand: 1199 }, freeOrdersPerMonth: 250, extraChargePerOrder: 3, ...over } }),
      res
    );
    return res;
  };

  it('stores PERCENT when the admin picks it', async () => {
    const res = await create({ extraChargeType: 'PERCENT', extraChargePerOrder: 2.5 });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(body(res).data.extraChargeType).toBe('PERCENT');
    expect(body(res).data.extraChargePerOrder).toBe(2.5);
  });

  it('defaults to FLAT when the admin sends no mode, so nothing changes for existing flows', async () => {
    const res = await create();
    expect(body(res).data.extraChargeType).toBe('FLAT');
  });

  it('rejects a percentage above 100, which would bill more than the order is worth', async () => {
    const res = await create({ extraChargeType: 'PERCENT', extraChargePerOrder: 150 });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).message).toMatch(/cannot be more than 100%/i);
    expect(await SubscriptionPlan.countDocuments()).toBe(0);
  });

  it('allows a flat amount above 100, which is a legitimate per-order fee', async () => {
    const res = await create({ extraChargeType: 'FLAT', extraChargePerOrder: 150 });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(body(res).data.extraChargePerOrder).toBe(150);
  });

  it('rejects a mode it does not recognise', async () => {
    const res = await create({ extraChargeType: 'SLIDING' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).message).toMatch(/FLAT or PERCENT/i);
  });

  it('rejects an over-100 amount on a plan that is already PERCENT, even when the mode is not resent', async () => {
    const created = await create({ extraChargeType: 'PERCENT', extraChargePerOrder: 2 });
    const plan = body(created).data;

    const res = makeRes();
    await updateAdminSubscriptionPlan(req({ params: { id: String(plan._id) }, body: { extraChargePerOrder: 150 } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).message).toMatch(/cannot be more than 100%/i);

    // Nothing was persisted.
    const after = await SubscriptionPlan.findById(plan._id);
    expect(after.extraChargePerOrder).toBe(2);
    expect(after.extraChargeType).toBe('PERCENT');
  });

  it('allows an over-100 amount once the plan is switched back to FLAT in the same request', async () => {
    const created = await create({ extraChargeType: 'PERCENT', extraChargePerOrder: 2 });
    const plan = body(created).data;

    const res = makeRes();
    await updateAdminSubscriptionPlan(req({ params: { id: String(plan._id) }, body: { extraChargeType: 'FLAT', extraChargePerOrder: 150 } }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    const after = await SubscriptionPlan.findById(plan._id);
    expect(after.extraChargeType).toBe('FLAT');
    expect(after.extraChargePerOrder).toBe(150);
  });

  it('switching an existing plan to PERCENT pushes the mode to its active subscribers', async () => {
    const created = await create({ extraChargeType: 'FLAT', extraChargePerOrder: 6, freeOrdersPerMonth: 5 });
    const plan = body(created).data;

    const vendor = await makeVendor({ freeOrders: 5, rate: 6, chargeType: 'FLAT' });
    await Vendor.updateOne({ _id: vendor._id }, { $set: { 'subscription.planId': String(plan._id), 'subscription.tierCode': plan.tierCode } });

    const res = makeRes();
    await updateAdminSubscriptionPlan(req({ params: { id: String(plan._id) }, body: { extraChargeType: 'PERCENT', extraChargePerOrder: 2 } }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).subscribersUpdated).toBe(1);

    const after = await Vendor.findById(vendor._id);
    expect(after.subscription.extraChargeType).toBe('PERCENT');
    expect(after.subscription.extraChargePerOrder).toBe(2);
  });
});
