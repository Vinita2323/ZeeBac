import mongoose from 'mongoose';
import Vendor from '../models/Vendor.js';
import OrderUsage from '../models/OrderUsage.js';
import RewardConfig from '../models/RewardConfig.js';
import logger from './logger.js';
import { runInTransaction, chargeUsageFromSales, getSellerBalance } from './sellerSettlement.util.js';
import { chargePendingUsage } from './orderUsage.util.js';
import { r2 } from './orderPricing.util.js';
import { onVendorMoneyCredited } from './wallet.util.js';
import { sendNotification } from '../services/notification.service.js';

// ─────────────────────────────────────────────────────────────
// Unpaid extra-order charges ("order dues").
//
// When a vendor's wallet can't cover an extra-order charge, the charge stays PENDING.
// This module collects those charges later and, when the unpaid total reaches the
// admin-configured limit, pauses NEW online orders for that vendor.
//
// Double-debit safety: every collection goes through chargePendingUsage(), which
// atomically flips PENDING → DEDUCTED before debiting, inside a transaction. A charge
// can therefore be debited at most once however many triggers fire at the same time.
// ─────────────────────────────────────────────────────────────

export const DEFAULT_MAX_UNPAID_DUES = 300;

export const getMaxUnpaidDues = async () => {
  const cfg = await RewardConfig.findOne().select('maxUnpaidOrderDues').lean();
  const n = Number(cfg?.maxUnpaidOrderDues);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_UNPAID_DUES;
};

/** Sum of unpaid extra-order charges for a vendor. */
export const getPendingDues = async (vendorId) => {
  const [row] = await OrderUsage.aggregate([
    { $match: { vendorId: new mongoose.Types.ObjectId(String(vendorId)), chargeStatus: 'PENDING', status: 'COUNTED' } },
    { $group: { _id: null, amount: { $sum: '$chargeAmount' }, count: { $sum: 1 }, oldest: { $min: '$completedAt' } } },
  ]);
  return { amount: r2(row?.amount || 0), count: row?.count || 0, oldestAt: row?.oldest || null };
};

const notifyVendor = (vendorId, title, message) =>
  sendNotification({
    recipientId: vendorId,
    recipientType: 'vendor',
    type: 'system',
    title,
    message,
    icon: 'account_balance_wallet',
    url: '/vendor/subscription',
  });

/**
 * Recomputes the vendor's dues snapshot (vendor.orderDues) and pauses / resumes
 * new online orders when the unpaid total crosses the admin limit (0 = never pause).
 */
export const refreshVendorDuesState = async (vendorId) => {
  const vendor = await Vendor.findById(vendorId).select('orderDues storeName');
  if (!vendor) return null;
  const [dues, limit] = await Promise.all([getPendingDues(vendorId), getMaxUnpaidDues()]);
  const wasPaused = Boolean(vendor.orderDues?.ordersPaused);
  const shouldPause = limit > 0 && dues.amount >= limit;

  vendor.orderDues = {
    pendingAmount: dues.amount,
    pendingCount: dues.count,
    oldestPendingAt: dues.oldestAt,
    limit,
    ordersPaused: shouldPause,
    pausedAt: shouldPause ? vendor.orderDues?.pausedAt || new Date() : null,
    lastCollectedAt: vendor.orderDues?.lastCollectedAt || null,
    updatedAt: new Date(),
  };
  await vendor.save();

  if (shouldPause && !wasPaused) {
    notifyVendor(
      vendor._id,
      '⏸️ New online orders paused',
      `You have ₹${dues.amount} in unpaid extra-order charges (limit ₹${limit}). Add money to your wallet to resume new online orders. Orders already placed are not affected.`
    );
    logger.info(`[orderDues] Paused new online orders for vendor ${vendor._id} (dues ₹${dues.amount} ≥ ₹${limit})`);
  } else if (!shouldPause && wasPaused) {
    notifyVendor(vendor._id, '✅ Online orders resumed', 'Your unpaid extra-order charges are cleared. Customers can place online orders again.');
    logger.info(`[orderDues] Resumed online orders for vendor ${vendor._id}`);
  }
  return vendor.orderDues;
};

const inFlight = new Map(); // vendorId → Promise (one collection per vendor at a time in this process)

/**
 * Tries to collect every unpaid extra-order charge for a vendor, oldest first.
 * Stops at the first charge the wallet can't cover. Safe to call any number of times.
 */
export const collectVendorDues = async (vendorId, { trigger = 'manual', useSalesBalance = false } = {}) => {
  const key = String(vendorId);
  if (inFlight.has(key)) return inFlight.get(key);

  const run = (async () => {
    const pending = await OrderUsage.find({ vendorId, chargeStatus: 'PENDING', status: 'COUNTED' }).sort({ completedAt: 1 });
    let charged = 0;
    let amount = 0;
    let fromSales = 0;
    for (const usage of pending) {
      let ok = false;
      try {
        ok = await runInTransaction((s) => chargePendingUsage(usage, s, { note: `collected automatically (${trigger})` }));
      } catch (err) {
        logger.error(`[orderDues] charge for ${usage.orderCode} failed: ${err.message}`);
      }
      if (!ok && useSalesBalance) {
        // Wallet is short: take it from the seller's sales money instead.
        try {
          ok = await runInTransaction((s) => chargeUsageFromSales(usage, s));
          if (ok) fromSales = r2(fromSales + usage.chargeAmount);
        } catch (err) {
          logger.error(`[orderDues] sales-balance charge for ${usage.orderCode} failed: ${err.message}`);
        }
      }
      if (!ok) break; // nothing can cover this one; later charges won't fit either
      charged += 1;
      amount = r2(amount + usage.chargeAmount);
    }
    if (charged > 0) {
      await Vendor.updateOne({ _id: vendorId }, { $set: { 'orderDues.lastCollectedAt': new Date() } });
      logger.info(`[orderDues] Collected ${charged} pending charge(s) (₹${amount}) for vendor ${vendorId} via ${trigger}`);
    }
    const state = await refreshVendorDuesState(vendorId);
    if (charged > 0 && state && state.pendingCount === 0) {
      notifyVendor(vendorId, '💳 Pending charges paid', `₹${amount} in unpaid extra-order charges was collected from your wallet.`);
    }
    return { charged, amount, fromSales, remaining: state?.pendingAmount ?? 0, ordersPaused: Boolean(state?.ordersPaused) };
  })();

  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    inFlight.delete(key);
  }
};

// ── Triggers ─────────────────────────────────────────────────

const timers = new Map();
/** Debounced collection: credits often commit a moment after creditWallet() returns. */
export const scheduleDuesCollection = (vendorId, trigger = 'wallet credit', delayMs = 3000) => {
  const key = String(vendorId);
  if (timers.has(key)) return;
  const t = setTimeout(async () => {
    timers.delete(key);
    try {
      const has = await OrderUsage.exists({ vendorId: key, chargeStatus: 'PENDING', status: 'COUNTED' });
      if (has) await collectVendorDues(key, { trigger });
    } catch (err) {
      logger.warn(`[orderDues] scheduled collection failed for ${key}: ${err.message}`);
    }
  }, delayMs);
  t.unref?.();
  timers.set(key, t);
};

// Any money credited to a vendor's eligible balance (cash earnings / purchased coins) retries dues.
onVendorMoneyCredited(({ vendorId }) => scheduleDuesCollection(vendorId, 'wallet credit'));

/** Daily sweep: every vendor with unpaid charges. Also re-checks pause state. */
export const runDuesSweep = async () => {
  const vendorIds = await OrderUsage.distinct('vendorId', { chargeStatus: 'PENDING', status: 'COUNTED' });
  // Vendors still flagged as paused but with nothing pending (e.g. charges reversed) get resumed.
  const paused = await Vendor.find({ 'orderDues.ordersPaused': true }).distinct('_id');
  const all = [...new Set([...vendorIds, ...paused].map(String))];
  let charged = 0;
  for (const id of all) {
    try {
      const r = await collectVendorDues(id, { trigger: 'daily check' });
      charged += r.charged;
    } catch (err) {
      logger.error(`[orderDues] sweep failed for vendor ${id}: ${err.message}`);
    }
  }
  logger.info(`[orderDues] Daily sweep: ${all.length} vendor(s) checked, ${charged} charge(s) collected`);
  return { vendors: all.length, charged };
};

let sweepTimer = null;
export const startDuesScheduler = ({ intervalMs = 24 * 60 * 60 * 1000, firstRunDelayMs = 2 * 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const first = setTimeout(() => runDuesSweep().catch((e) => logger.warn(`[orderDues] ${e.message}`)), firstRunDelayMs);
  first.unref?.();
  sweepTimer = setInterval(() => runDuesSweep().catch((e) => logger.warn(`[orderDues] ${e.message}`)), intervalMs);
  sweepTimer.unref?.();
  logger.info('[orderDues] daily dues check scheduled');
};

/** Used by order placement: is this vendor currently blocked from taking NEW online orders? */
/** Sales money (settlement balance) the seller could pay charges from. */
export const getSalesBalanceForDues = async (vendorId) => {
  try {
    return (await getSellerBalance(vendorId)).withdrawable;
  } catch {
    return 0;
  }
};

export const isVendorOrdersPaused = (vendor) => Boolean(vendor?.orderDues?.ordersPaused);
