import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import SubscriptionPlan from '../models/SubscriptionPlan.js';
import Vendor from '../models/Vendor.js';
import RewardConfig from '../models/RewardConfig.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import {
  createAdminSubscriptionPlan,
  updateAdminSubscriptionPlan,
  deleteAdminSubscriptionPlan,
  toggleAdminSubscriptionPlan,
  updateSubscriptionSettings,
  getAdminSubscriptionPlans,
} from './admin.controller.js';
import { resolvePlanPrice, getNewVendorBonusDays } from '../utils/subscription.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn() }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const req = (extra = {}) => ({ user: { id: '64b000000000000000000001', role: 'admin' }, params: {}, body: {}, query: {}, ...extra });
const body = (res) => res.json.mock.calls[0][0];

const createPlan = async (over = {}) => {
  const res = makeRes();
  await createAdminSubscriptionPlan(
    req({ body: { name: 'Festive 45', durationDays: 45, pricing: { independentStore: 699, chainBrand: 1199 }, freeOrdersPerMonth: 250, extraChargePerOrder: 3, features: 'A\nB', ...over } }),
    res
  );
  return res;
};

describe('admin subscription plan management', () => {
  it('creates a plan with any duration and a generated tier code so order limits apply', async () => {
    const res = await createPlan();
    expect(res.status).toHaveBeenCalledWith(201);
    const plan = body(res).data;
    expect(plan.durationDays).toBe(45);
    expect(plan.planType).toBe('45 Days');
    expect(plan.tierCode).toMatch(/^FESTIVE_45_/);
    expect(plan.features).toEqual(['A', 'B']);

    const info = await resolvePlanPrice(String(plan._id), 'Independent Store');
    expect(info.durationDays).toBe(45);
    expect(info.price).toBe(699);
    expect(info.freeOrdersPerMonth).toBe(250);
    expect(await AdminAuditLog.countDocuments({ action: 'SUBSCRIPTION_PLAN_CREATED' })).toBe(1);
  });

  it('treats empty free orders as unlimited', async () => {
    const plan = body(await createPlan({ freeOrdersPerMonth: '' })).data;
    expect(plan.freeOrdersPerMonth).toBeNull();
    const info = await resolvePlanPrice(String(plan._id), 'Independent Store');
    expect(info.freeOrdersPerMonth).toBeNull();
  });

  it('rejects invalid input', async () => {
    expect((await createPlan({ durationDays: 0 })).status).toHaveBeenCalledWith(400);
    expect((await createPlan({ durationDays: 10.5 })).status).toHaveBeenCalledWith(400);
    expect((await createPlan({ name: 'x' })).status).toHaveBeenCalledWith(400);
    expect((await createPlan({ pricing: { independentStore: -1, chainBrand: 5 } })).status).toHaveBeenCalledWith(400);
  });

  it('updates duration and relabels the plan', async () => {
    const plan = body(await createPlan()).data;
    const res = makeRes();
    await updateAdminSubscriptionPlan(req({ params: { id: plan._id }, body: { durationDays: 365 } }), res);
    expect(body(res).data.durationDays).toBe(365);
    expect(body(res).data.planType).toBe('Yearly');
  });

  it('deletes an unused plan but refuses one a vendor has bought', async () => {
    const unused = body(await createPlan({ name: 'Unused plan' })).data;
    const r1 = makeRes();
    await deleteAdminSubscriptionPlan(req({ params: { id: unused._id } }), r1);
    expect(body(r1).success).toBe(true);
    expect(await SubscriptionPlan.findById(unused._id)).toBeNull();

    const used = body(await createPlan({ name: 'Used plan' })).data;
    await Vendor.create({
      zeebacId: 'ZBV-55555', ownerName: 'O', storeName: 'S', phone: '9876543210', status: 'Verified',
      subscription: { status: 'ACTIVE', planId: String(used._id), planType: used.planType, tierCode: used.tierCode },
    });
    const r2 = makeRes();
    await deleteAdminSubscriptionPlan(req({ params: { id: used._id } }), r2);
    expect(r2.status).toHaveBeenCalledWith(409);
    expect(await SubscriptionPlan.findById(used._id)).not.toBeNull();
  });

  it('toggles visibility without deleting', async () => {
    const plan = body(await createPlan()).data;
    const res = makeRes();
    await toggleAdminSubscriptionPlan(req({ params: { id: plan._id } }), res);
    expect(body(res).data.isActive).toBe(false);
    expect(await SubscriptionPlan.countDocuments()).toBe(1);
  });

  it('saves bonus days from admin settings', async () => {
    expect(await getNewVendorBonusDays()).toBe(10);
    const res = makeRes();
    await updateSubscriptionSettings(req({ body: { newVendorBonusDays: 15 } }), res);
    expect(body(res).success).toBe(true);
    expect(await getNewVendorBonusDays()).toBe(15);

    const bad = makeRes();
    await updateSubscriptionSettings(req({ body: { newVendorBonusDays: -2 } }), bad);
    expect(bad.status).toHaveBeenCalledWith(400);
  });

  it('seeds default tiers once and never re-creates a deleted one', async () => {
    await getAdminSubscriptionPlans(req(), makeRes());
    expect(await SubscriptionPlan.countDocuments({ tierCode: { $type: 'string' } })).toBe(4);
    expect((await RewardConfig.findOne().lean()).subscriptionPlansSeeded).toBe(true);

    const brand = await SubscriptionPlan.findOne({ tierCode: 'BRAND' });
    await deleteAdminSubscriptionPlan(req({ params: { id: brand._id } }), makeRes());
    await getAdminSubscriptionPlans(req(), makeRes());
    expect(await SubscriptionPlan.findOne({ tierCode: 'BRAND' })).toBeNull();
    expect(await SubscriptionPlan.countDocuments()).toBe(3);
  });

  it('counts active subscribers per plan, including old subscriptions without a planId, and skips expired ones', async () => {
    const legacyYearly = await SubscriptionPlan.create({ name: 'Yearly Plan', planType: 'Yearly', durationDays: 365, pricing: { independentStore: 4999, chainBrand: 9999 }, isActive: false, features: ['Dedicated Account Manager'] });
    const tier = body(await createPlan({ name: 'Tier X' })).data;
    const mk = (sub, i) => Vendor.create({ zeebacId: `ZBV-C${i}`, ownerName: 'O', storeName: `S${i}`, phone: `98765400${10 + i}`, status: 'Verified', subscription: sub });
    const future = new Date(Date.now() + 10 * 86400000);
    const past = new Date(Date.now() - 86400000);
    await mk({ status: 'ACTIVE', planType: 'Yearly', expiresAt: future }, 1); // old: no planId
    await mk({ status: 'ACTIVE', planType: 'Yearly', expiresAt: future }, 2);
    await mk({ status: 'ACTIVE', planType: 'Yearly', expiresAt: past }, 3); // expired but still flagged ACTIVE
    await mk({ status: 'ACTIVE', planType: tier.planType, planId: String(tier._id), tierCode: tier.tierCode, expiresAt: future }, 4);

    const res = makeRes();
    await getAdminSubscriptionPlans(req(), res);
    const { stats, featureCatalog } = body(res).data;
    expect(stats.subscribersByPlan[String(legacyYearly._id)]).toBe(2);
    expect(stats.subscribersByPlan[String(tier._id)]).toBe(1);
    expect(stats.totalSubscribers).toBe(3);
    expect(stats.expiredVendors).toBe(1);
    expect(featureCatalog.slice(0, 3)).toEqual(['Listed on Customer Map & Search', 'Offer Cashbacks to ZeeBac users', 'QR Code & In-Store Payments']);
    expect(featureCatalog).toEqual(expect.arrayContaining(['A', 'B']));
    expect(featureCatalog).not.toContain('Dedicated Account Manager'); // hidden legacy plan text

    // An old plan with vendors on it (matched by label) cannot be deleted
    const del = makeRes();
    await deleteAdminSubscriptionPlan(req({ params: { id: legacyYearly._id } }), del);
    expect(del.status).toHaveBeenCalledWith(409);
  });
});
