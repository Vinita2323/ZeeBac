/**
 * Subscription purchase queue.
 *
 * Business rule: a newly purchased plan never changes the running plan. If a
 * plan is active, the purchase is SCHEDULED to start the moment the last
 * already-queued plan (or the running plan) ends, with its full duration from
 * that point. With no active plan — never subscribed, expired, or in the 24-hour
 * grace period — it is ACTIVATED immediately.
 *
 * `vendor.subscription` always holds the plan in force, so every existing reader
 * (store visibility, cashback checks, order-quota billing, admin stats) keeps
 * working unchanged. `vendor.scheduledSubscriptions` holds what comes next.
 */
import Vendor from '../models/Vendor.js';
import { syncOpenCycleWithPlan } from './orderUsage.util.js';
import logger from './logger.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const isRunning = (sub, now) =>
  String(sub?.status || '').toUpperCase() === 'ACTIVE' && sub?.expiresAt && new Date(sub.expiresAt) > now;

const planFields = (src) => ({
  planType: src.planType,
  price: src.price || 0,
  planId: src.planId ? String(src.planId) : null,
  planName: src.planName || src.planType || null,
  tierCode: src.tierCode || null,
  freeOrdersPerMonth: src.tierCode ? src.freeOrdersPerMonth ?? null : null,
  extraChargePerOrder: src.tierCode ? Math.round((src.extraChargePerOrder || 0) * 100) / 100 : 0,
});

/** Builds a `vendor.subscription` value for a plan that starts at `startDate`. */
const buildActiveSubscription = (plan, startDate, expiresAt, { bonusDaysApplied = 0, paymentId = null, renewedAt = new Date() } = {}) => ({
  ...planFields(plan),
  status: 'ACTIVE',
  startDate,
  expiresAt,
  lastRenewedAt: renewedAt,
  expiredAt: null,
  bonusDaysApplied,
  paymentId,
  // A plan's billing cycles always start on its own activation date
  cycleAnchor: startDate,
});

/** True if this payment has already been applied (running or queued). */
export const isPaymentAlreadyApplied = (vendor, paymentId) =>
  Boolean(paymentId) && (
    vendor.subscription?.paymentId === paymentId
    || (vendor.scheduledSubscriptions || []).some((q) => q.paymentId === paymentId)
  );

/**
 * Applies a paid plan to a loaded vendor document (caller saves, so it can sit
 * inside the payment transaction). `planInfo` comes from resolvePlanPrice().
 * Returns { mode: 'ACTIVATED'|'SCHEDULED'|'DUPLICATE', startsAt, expiresAt }.
 */
export const applyPurchasedPlan = (vendor, { planInfo, bonusDays = 0, paymentId, paymentRecordId = null }, now = new Date()) => {
  if (isPaymentAlreadyApplied(vendor, paymentId)) {
    const hit = vendor.subscription?.paymentId === paymentId
      ? vendor.subscription
      : vendor.scheduledSubscriptions.find((q) => q.paymentId === paymentId);
    return { mode: 'DUPLICATE', startsAt: hit.startsAt || hit.startDate, expiresAt: hit.expiresAt };
  }

  const durationDays = Number(planInfo.durationDays || 0) + Number(bonusDays || 0);
  const plan = {
    planType: planInfo.planType,
    price: planInfo.price,
    planId: planInfo.planId,
    planName: planInfo.planName,
    tierCode: planInfo.tierCode,
    freeOrdersPerMonth: planInfo.freeOrdersPerMonth,
    extraChargePerOrder: planInfo.extraChargePerOrder,
  };
  vendor.scheduledSubscriptions = vendor.scheduledSubscriptions || [];
  const queue = vendor.scheduledSubscriptions;

  if (!isRunning(vendor.subscription, now) && queue.length === 0) {
    const expiresAt = new Date(now.getTime() + durationDays * DAY_MS);
    vendor.subscription = buildActiveSubscription(plan, now, expiresAt, { bonusDaysApplied: bonusDays, paymentId, renewedAt: now });
    return { mode: 'ACTIVATED', startsAt: now, expiresAt };
  }

  // Queue after whatever ends last: the newest scheduled plan, else the running one
  const last = queue[queue.length - 1];
  const chainEnd = last ? new Date(last.expiresAt) : new Date(vendor.subscription.expiresAt);
  const startsAt = chainEnd > now ? chainEnd : now;
  const expiresAt = new Date(startsAt.getTime() + durationDays * DAY_MS);
  queue.push({
    ...planFields(plan),
    durationDays,
    bonusDaysApplied: bonusDays,
    paymentId,
    paymentRecordId,
    purchasedAt: now,
    startsAt,
    expiresAt,
  });
  return { mode: 'SCHEDULED', startsAt, expiresAt };
};

/**
 * Recomputes queued plans' dates so they follow the running plan back-to-back.
 * Used after an admin changes the running plan directly.
 */
export const rechainScheduledSubscriptions = (vendor, now = new Date()) => {
  let cursor = isRunning(vendor.subscription, now) ? new Date(vendor.subscription.expiresAt) : now;
  for (const q of vendor.scheduledSubscriptions || []) {
    q.startsAt = cursor;
    q.expiresAt = new Date(cursor.getTime() + q.durationDays * DAY_MS);
    cursor = q.expiresAt;
  }
};

/**
 * Promotes every queued plan whose turn has come. Safe to call any time and
 * concurrently: each promotion is a single conditional update keyed on the
 * queue head's _id, so a plan can never be activated twice.
 * Returns the number of plans activated.
 */
export const activateDueSubscriptions = async (vendorId, now = new Date()) => {
  let activated = 0;
  for (let guard = 0; guard < 50; guard++) {
    const v = await Vendor.findById(vendorId).select('subscription scheduledSubscriptions').lean();
    const next = v?.scheduledSubscriptions?.[0];
    if (!next || isRunning(v.subscription, now)) break;

    // Keep the planned start when it has passed (no time lost if the sweep runs
    // late); if an admin change left a gap, start now instead.
    const plannedStart = new Date(next.startsAt);
    const startDate = plannedStart <= now ? plannedStart : now;
    const expiresAt = new Date(startDate.getTime() + next.durationDays * DAY_MS);
    const newSub = buildActiveSubscription(next, startDate, expiresAt, {
      bonusDaysApplied: next.bonusDaysApplied || 0,
      paymentId: next.paymentId || null,
      renewedAt: next.purchasedAt || now,
    });

    const updated = await Vendor.findOneAndUpdate(
      { _id: vendorId, 'scheduledSubscriptions.0._id': next._id },
      { $set: { subscription: newSub }, $pop: { scheduledSubscriptions: -1 } },
      { new: true }
    );
    if (!updated) continue; // another worker promoted it first — re-read and continue
    activated += 1;
    logger.info(`[subscriptionQueue] Vendor ${vendorId}: activated scheduled plan ${next.planName || next.planType} (${startDate.toISOString()} → ${expiresAt.toISOString()})`);
    await syncOpenCycleWithPlan(updated).catch((e) => logger.warn(`[subscriptionQueue] cycle sync failed: ${e.message}`));
    notifyActivated(updated, next, expiresAt);
  }
  return activated;
};

const notifyActivated = (vendor, plan, expiresAt) => {
  import('../services/notification.service.js')
    .then(({ sendNotification }) => sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'system',
      title: 'Your new plan is now active',
      message: `${plan.planName || plan.planType} is active until ${expiresAt.toLocaleDateString('en-IN')}.`,
      icon: 'card_membership',
    }))
    .catch(() => {});
};

/** Promotes due plans for every vendor whose running plan has ended. */
export const runSubscriptionActivationSweep = async (now = new Date()) => {
  const due = await Vendor.find({
    'scheduledSubscriptions.0': { $exists: true },
    $or: [
      { 'subscription.status': { $ne: 'ACTIVE' } },
      { 'subscription.expiresAt': { $lte: now } },
      { 'subscription.expiresAt': null },
    ],
  }).select('_id').lean();
  let total = 0;
  for (const { _id } of due) {
    try { total += await activateDueSubscriptions(_id, now); } catch (e) { logger.error(`[subscriptionQueue] ${_id}: ${e.message}`); }
  }
  return total;
};

let sweepTimer = null;
export const startSubscriptionActivationSweep = ({ intervalMs = 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const run = () => runSubscriptionActivationSweep().catch((e) => logger.warn(`[subscriptionQueue] sweep: ${e.message}`));
  setTimeout(run, 15 * 1000).unref?.();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
  logger.info('[subscriptionQueue] scheduled-plan activation sweep running every minute');
};
