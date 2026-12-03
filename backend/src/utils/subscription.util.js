import { isZeroCoinGateEnabled } from './vendorCoinSync.util.js';
/**
 * Subscription utility module enforcing business rules:
 * - ACTIVE: Visible on user map/search + Cashback allowed (if wallet balance > 0)
 * - EXPIRED (<= 24 hours ago): Visible in search/map listings (grace period) + Cashback blocked
 * - EXPIRED (> 24 hours ago): Hidden from search/map listings + Cashback blocked
 * - NONE: Hidden from search/map listings + Cashback blocked
 */

export const GRACE_PERIOD_HOURS = 24;
export const GRACE_PERIOD_MS = GRACE_PERIOD_HOURS * 60 * 60 * 1000;

/**
 * Evaluates the live subscription and cashback state for a vendor.
 * Automatically accounts for whether expiresAt has elapsed even if the database
 * status field hasn't been updated by a background cron yet.
 *
 * @param {object} vendor - Mongoose document or plain object
 * @param {number|null} [walletBalance=null] - Optional vendor wallet balance
 * @returns {object} Detailed state
 */
export const getVendorSubscriptionState = (vendor, walletBalance = null) => {
  const sub = vendor?.subscription || {};
  const rawStatus = (sub.status || 'NONE').toUpperCase();
  const now = new Date();

  const expiresAt = sub.expiresAt ? new Date(sub.expiresAt) : null;
  // If expiredAt is not explicitly set, fallback to expiresAt if in the past
  const expiredAt = sub.expiredAt ? new Date(sub.expiredAt) : (expiresAt || null);

  let effectiveStatus = rawStatus;
  if (rawStatus === 'ACTIVE' && expiresAt && expiresAt < now) {
    effectiveStatus = 'EXPIRED';
  } else if (rawStatus !== 'ACTIVE' && rawStatus !== 'EXPIRED') {
    effectiveStatus = 'NONE';
  }

  let isStoreVisible = false;
  let inGracePeriod = false;
  let graceExpiresAt = null;
  let hoursRemainingInGrace = 0;

  // 1. ACTIVE → visible + cashback allowed if wallet > 0
  if (effectiveStatus === 'ACTIVE') {
    isStoreVisible = true;
    inGracePeriod = false;
  }
  // 2. EXPIRED
  else if (effectiveStatus === 'EXPIRED') {
    if (expiredAt) {
      const msSinceExpired = now.getTime() - expiredAt.getTime();
      graceExpiresAt = new Date(expiredAt.getTime() + GRACE_PERIOD_MS);

      // EXPIRED + expiredAt <= 24h ago → visible/grace + cashback blocked
      if (msSinceExpired >= 0 && msSinceExpired <= GRACE_PERIOD_MS) {
        isStoreVisible = true;
        inGracePeriod = true;
        hoursRemainingInGrace = Math.max(0, Math.ceil((graceExpiresAt.getTime() - now.getTime()) / (60 * 60 * 1000)));
      } else {
        // EXPIRED + expiredAt > 24h ago → hidden + cashback blocked
        isStoreVisible = false;
        inGracePeriod = false;
        hoursRemainingInGrace = 0;
      }
    } else {
      // EXPIRED without timestamp → hidden + cashback blocked
      isStoreVisible = false;
      inGracePeriod = false;
      hoursRemainingInGrace = 0;
    }
  }
  // 3. NONE → hidden + cashback blocked
  else {
    effectiveStatus = 'NONE';
    isStoreVisible = false;
    inGracePeriod = false;
    hoursRemainingInGrace = 0;
  }

  // Cashback permission logic:
  // Cashback is ONLY allowed if subscription is currently ACTIVE
  const isSubscriptionActive = effectiveStatus === 'ACTIVE';

  let cashbackBlocked = false;
  let cashbackBlockedReason = null;

  if (!isSubscriptionActive) {
    cashbackBlocked = true;
    cashbackBlockedReason = 'Cashback blocked due to subscription expiry';
  }

  return {
    effectiveStatus, // 'ACTIVE' | 'EXPIRED' | 'NONE'
    isSubActive: isSubscriptionActive,
    isStoreVisible,
    inGracePeriod,
    graceExpiresAt,
    hoursRemainingInGrace,
    expiresAt,
    expiredAt,
    planType: effectiveStatus === 'NONE' ? 'None' : (sub.planType || 'None'),
    price: sub.price || 0,
    cashbackBlocked,
    cashbackBlockedReason,
  };
};

/**
 * Generates a MongoDB query object to filter candidate vendors:
 * 1. Verified vendor
 * 2. Active subscription
 *    OR Expired within 24h grace period
 */
export const getStoreVisibilityQuery = (additionalQuery = {}) => {
  const now = new Date();
  const graceCutoff = new Date(now.getTime() - GRACE_PERIOD_MS);

  const subConditions = [
    // Active plan
    {
      'subscription.status': 'ACTIVE',
      $or: [
        { 'subscription.expiresAt': { $gte: now } },
        { 'subscription.expiresAt': null },
        { 'subscription.expiresAt': { $exists: false } },
      ],
    },
    // Expired within 24h grace period
    {
      'subscription.status': { $in: ['ACTIVE', 'EXPIRED'] },
      'subscription.expiresAt': { $gte: graceCutoff },
    },
    {
      'subscription.status': 'EXPIRED',
      'subscription.expiredAt': { $gte: graceCutoff },
    },
  ];

  const { $or: additionalOr, ...restQuery } = additionalQuery;

  // Customers only see retailers (Manufacturer, Wholesaler & Distributor are excluded from customer-facing store discovery)
  const isExplicitBusinessType = additionalQuery.businessType !== undefined;
  const retailerOnlyFilter = isExplicitBusinessType
    ? {}
    : {
        businessType: {
          $nin: ['Manufacturer', 'Wholesaler', 'Distributor', 'manufacturer', 'wholesaler', 'distributor'],
        },
      };

  // Admin switch: hide stores whose cashback coins are exhausted (missing value = not yet synced → visible)
  const coinGateFilter = isZeroCoinGateEnabled() ? { cashbackCoins: { $not: { $lte: 0 } } } : {};

  if (additionalOr && Array.isArray(additionalOr) && additionalOr.length > 0) {
    return {
      ...restQuery,
      ...retailerOnlyFilter,
      ...coinGateFilter,
      status: 'Verified',
      $and: [
        { $or: additionalOr },
        { $or: subConditions },
      ],
    };
  }

  return {
    ...additionalQuery,
    ...retailerOnlyFilter,
    ...coinGateFilter,
    status: 'Verified',
    $or: subConditions,
  };
};

/**
 * @deprecated Purchases no longer extend the running plan — they are queued by
 * applyPurchasedPlan() in subscriptionQueue.util.js. Kept for any external callers.
 *
 * Calculates new subscription dates for fresh activation or renewal.
 * If vendor already has an ACTIVE subscription extending into the future,
 * the new duration is appended to current expiresAt (prevents losing paid days).
 * If expired (in grace or beyond) or NONE, starts from now.
 */
export const calculateNewSubscriptionDates = (currentSubscription, durationDays) => {
  const now = new Date();
  const currentExpiresAt = currentSubscription?.expiresAt ? new Date(currentSubscription.expiresAt) : null;
  const currentStatus = currentSubscription?.status;

  let startDate = now;
  let expiresAt;

  if (currentStatus === 'ACTIVE' && currentExpiresAt && currentExpiresAt > now) {
    startDate = currentSubscription.startDate ? new Date(currentSubscription.startDate) : now;
    expiresAt = new Date(currentExpiresAt.getTime() + durationDays * 24 * 60 * 60 * 1000);
  } else {
    startDate = now;
    expiresAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
  }

  return {
    startDate,
    expiresAt,
    lastRenewedAt: now,
    expiredAt: null,
    status: 'ACTIVE',
  };
};

/**
 * Resolves plan and authoritative pricing based on vendor's shopType.
 * Frontend price is NEVER trusted.
 */
export const resolvePlanPrice = async (planTypeOrId, shopType) => {
  const SubscriptionPlan = (await import('../models/SubscriptionPlan.js')).default;
  const RewardConfig = (await import('../models/RewardConfig.js')).default;
  const mongoose = (await import('mongoose')).default;

  await SubscriptionPlan.seedDefaultsIfEmpty();

  let plan = null;
  if (planTypeOrId && mongoose.Types.ObjectId.isValid(planTypeOrId)) {
    plan = await SubscriptionPlan.findById(planTypeOrId);
  }

  // Order-based tier by code (INDEPENDENT / ESTABLISHED / ENTERPRISE / BRAND)
  if (!plan && typeof planTypeOrId === 'string' && /^[A-Za-z0-9_]+$/.test(planTypeOrId.trim())) {
    plan = await SubscriptionPlan.findOne({ tierCode: planTypeOrId.trim().toUpperCase() });
  }

  if (!plan && typeof planTypeOrId === 'string') {
    const raw = planTypeOrId.trim();
    let searchTypes = [raw];

    if (/^(1\s*month|monthly)$/i.test(raw)) {
      searchTypes = ['1 Month', 'Monthly'];
    } else if (/^(3\s*months?|quarterly)$/i.test(raw)) {
      searchTypes = ['3 Months', '3 Month'];
    } else if (/^(yearly|annual|12\s*months?)$/i.test(raw)) {
      searchTypes = ['Yearly'];
    }

    // Prefer legacy duration plans for duration strings; tiers are picked by id or tierCode.
    plan = await SubscriptionPlan.findOne({ planType: { $in: searchTypes }, isActive: true, tierCode: null });
    if (!plan) {
      plan = await SubscriptionPlan.findOne({ planType: { $in: searchTypes }, tierCode: null });
    }
    if (!plan) {
      plan = await SubscriptionPlan.findOne({ planType: { $in: searchTypes } }).sort({ sortOrder: 1 });
    }
    if (!plan) {
      plan = await SubscriptionPlan.findOne({ planType: raw });
    }
  }

  const isBrand = shopType === 'Chain & Brand';
  let price = 0;
  let durationDays = 30;
  let planType = '1 Month';

  if (plan) {
    price = isBrand ? plan.pricing.chainBrand : plan.pricing.independentStore;
    durationDays = plan.durationDays || (plan.planType === 'Yearly' ? 365 : (plan.planType.includes('3') ? 90 : 30));
    const callerRaw = typeof planTypeOrId === 'string' ? planTypeOrId.trim() : '';
    if (/^monthly$/i.test(callerRaw)) {
      planType = 'Monthly';
    } else if (/^1\s*month$/i.test(callerRaw)) {
      planType = '1 Month';
    } else if (/^3\s*months?$/i.test(callerRaw)) {
      planType = '3 Months';
    } else {
      planType = plan.planType;
    }
  } else {
    // Fallback to RewardConfig
    const config = (await RewardConfig.findOne()) || {};
    const raw = typeof planTypeOrId === 'string' ? planTypeOrId.trim() : '';

    if (/^(yearly|annual|12\s*months?)$/i.test(raw)) {
      planType = 'Yearly';
      durationDays = 365;
      price = isBrand ? (config.brandYearlyPrice ?? 9999) : (config.independentStoreYearlyPrice ?? 4999);
    } else if (/^(3\s*months?|quarterly)$/i.test(raw)) {
      planType = '3 Months';
      durationDays = 90;
      price = isBrand ? (config.brandThreeMonthPrice ?? 2699) : (config.independentStoreThreeMonthPrice ?? 1299);
    } else {
      planType = '1 Month';
      durationDays = 30;
      price = isBrand ? (config.brandMonthlyPrice ?? 999) : (config.independentStoreMonthlyPrice ?? 499);
    }
  }

  return {
    plan,
    planId: plan?._id || null,
    planType,
    shopType: isBrand ? 'Chain & Brand' : 'Independent Store',
    price,
    durationDays,
    planName: plan?.name || planType,
    tierCode: plan?.tierCode || null,
    // null = unlimited orders
    freeOrdersPerMonth: plan?.tierCode && plan.freeOrdersPerMonth != null ? Number(plan.freeOrdersPerMonth) : null,
    extraChargePerOrder: plan?.tierCode ? Number(plan.extraChargePerOrder || 0) : 0,
  };
};

/** Admin-configured bonus days for a vendor's first subscription (Admin → Subscription Plans). */
export const getNewVendorBonusDays = async () => {
  const RewardConfig = (await import('../models/RewardConfig.js')).default;
  const cfg = await RewardConfig.findOne().select('newVendorBonusDays').lean();
  const n = Number(cfg?.newVendorBonusDays);
  return Number.isFinite(n) && n >= 0 ? n : 10;
};
