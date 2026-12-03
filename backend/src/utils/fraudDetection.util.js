import FraudAlert from '../models/FraudAlert.js';
import FraudConfig from '../models/FraudConfig.js';
import Transaction from '../models/Transaction.js';
import CashbackRequest from '../models/CashbackRequest.js';
import Referral from '../models/Referral.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import DeliveryPayoutConfig from '../models/DeliveryPayoutConfig.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import logger from './logger.js';
import { notifyAdmins } from './adminNotification.js';

// ─────────────────────────────────────────────────────────────
// Fraud detection engine.
//
// IMPORTANT: detection only FLAGS activity. It never suspends, bans or refunds anything.
// Every action on an account is taken by an admin after reviewing the alert.
// ─────────────────────────────────────────────────────────────

const CLOSED = ['Resolved', 'False Positive'];
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
const hourKey = (d = new Date()) => d.toISOString().slice(0, 13);
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const CASH_RE = /^cash/i;

/**
 * Creates an alert, or refreshes the open alert with the same key.
 * A closed alert (Resolved / False Positive) is never reopened for the same key,
 * so an admin's decision sticks until the activity happens again in a new window.
 * Returns the alert if it was newly created, otherwise null.
 */
export const upsertAlert = async (alert) => {
  const now = new Date();
  const existing = await FraudAlert.findOne({ alertKey: alert.alertKey });
  if (existing) {
    if (CLOSED.includes(existing.status)) return null;
    existing.lastDetectedAt = now;
    existing.occurrences += 1;
    existing.reason = alert.reason;
    if (alert.amount != null) existing.amount = alert.amount;
    if (alert.metrics) existing.metrics = alert.metrics;
    if (alert.relatedTransactionIds?.length) existing.relatedTransactionIds = alert.relatedTransactionIds;
    if (alert.severity) existing.severity = alert.severity;
    await existing.save();
    return null;
  }
  try {
    return await FraudAlert.create({ ...alert, firstDetectedAt: now, lastDetectedAt: now });
  } catch (err) {
    if (err.code === 11000) return null; // created concurrently by another scan
    throw err;
  }
};

const txnSnapshot = (t) => ({
  transactionRef: t._id,
  transactionId: t.transactionId,
  customerId: t.customerId,
  customerName: t.customerName,
  customerPhone: t.customerPhone,
  vendorId: t.vendorId,
  vendorName: t.vendorName,
  amount: t.amount,
  occurredAt: t.createdAt,
});

// ── Detectors ────────────────────────────────────────────────

const detectHighValueTransactions = async (cfg, since) => {
  const txns = await Transaction.find({ createdAt: { $gte: since }, amount: { $gte: cfg.highValueTxnAmount } }).lean();
  const out = [];
  for (const t of txns) {
    out.push({
      alertKey: `high_value_txn:${t._id}`,
      rule: 'high_value_txn',
      title: 'High value transaction',
      category: 'transaction',
      severity: 'High',
      reason: `Transaction of ${inr(t.amount)} is at or above the high-value limit of ${inr(cfg.highValueTxnAmount)}.`,
      subjectType: 'Transaction',
      subjectId: t._id,
      subjectName: t.transactionId,
      relatedTransactionIds: [t._id],
      metrics: { limit: cfg.highValueTxnAmount, paymentMethod: t.paymentMethod },
      ...txnSnapshot(t),
    });
  }
  return out;
};

const detectCashTransactions = async (cfg, since) => {
  const out = [];
  const bigCash = await Transaction.find({
    createdAt: { $gte: since },
    paymentMethod: CASH_RE,
    amount: { $gte: cfg.highValueCashAmount },
  }).lean();
  for (const t of bigCash) {
    out.push({
      alertKey: `high_value_cash:${t._id}`,
      rule: 'high_value_cash',
      title: 'High value cash transaction',
      category: 'cash_transaction',
      severity: 'High',
      reason: `Cash transaction of ${inr(t.amount)} is at or above the cash limit of ${inr(cfg.highValueCashAmount)}. Cash payments cannot be verified by a gateway.`,
      subjectType: 'Transaction',
      subjectId: t._id,
      subjectName: t.transactionId,
      relatedTransactionIds: [t._id],
      metrics: { limit: cfg.highValueCashAmount, paymentMethod: t.paymentMethod },
      ...txnSnapshot(t),
    });
  }

  const perVendor = await Transaction.aggregate([
    { $match: { createdAt: { $gte: since }, paymentMethod: CASH_RE } },
    { $group: { _id: '$vendorId', vendorName: { $first: '$vendorName' }, count: { $sum: 1 }, total: { $sum: '$amount' }, ids: { $push: '$_id' } } },
    { $match: { count: { $gt: cfg.vendorCashTxnsPerDay } } },
  ]);
  for (const v of perVendor) {
    out.push({
      alertKey: `vendor_cash_volume:${v._id}:${dayKey()}`,
      rule: 'vendor_cash_volume',
      title: 'Unusual number of cash transactions',
      category: 'cash_transaction',
      severity: 'Medium',
      reason: `${v.vendorName || 'Vendor'} recorded ${v.count} cash transactions (${inr(v.total)}) in the last ${cfg.lookbackHours}h. Limit: ${cfg.vendorCashTxnsPerDay}.`,
      subjectType: 'Vendor',
      subjectId: v._id,
      subjectName: v.vendorName,
      vendorId: v._id,
      vendorName: v.vendorName,
      amount: v.total,
      occurredAt: new Date(),
      relatedTransactionIds: v.ids.slice(-50),
      metrics: { count: v.count, limit: cfg.vendorCashTxnsPerDay },
    });
  }
  return out;
};

const detectHighVolume = async (cfg) => {
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const out = [];
  const groups = [
    { field: '$vendorId', name: '$vendorName', limit: cfg.vendorTxnsPerHour, rule: 'vendor_high_volume', category: 'vendor', subjectType: 'Vendor', label: 'Vendor' },
    { field: '$customerId', name: '$customerName', limit: cfg.customerTxnsPerHour, rule: 'customer_high_volume', category: 'customer', subjectType: 'User', label: 'Customer' },
  ];
  for (const g of groups) {
    const rows = await Transaction.aggregate([
      { $match: { createdAt: { $gte: oneHourAgo } } },
      { $group: { _id: g.field, name: { $first: g.name }, count: { $sum: 1 }, total: { $sum: '$amount' }, ids: { $push: '$_id' } } },
      { $match: { _id: { $ne: null }, count: { $gt: g.limit } } },
    ]);
    for (const r of rows) {
      const isVendor = g.subjectType === 'Vendor';
      out.push({
        alertKey: `${g.rule}:${r._id}:${hourKey()}`,
        rule: g.rule,
        title: `High transaction volume (${g.label.toLowerCase()})`,
        category: g.category,
        severity: 'High',
        reason: `${r.name || g.label} had ${r.count} transactions (${inr(r.total)}) in the last hour. Limit: ${g.limit}. Review before taking any action — high volume alone is not proof of fraud.`,
        subjectType: g.subjectType,
        subjectId: r._id,
        subjectName: r.name,
        ...(isVendor ? { vendorId: r._id, vendorName: r.name } : { customerId: r._id, customerName: r.name }),
        amount: r.total,
        occurredAt: new Date(),
        relatedTransactionIds: r.ids.slice(-50),
        metrics: { count: r.count, limit: g.limit, windowMinutes: 60 },
      });
    }
  }
  return out;
};

const detectSuspiciousPatterns = async (cfg, since) => {
  const out = [];
  // Same customer repeatedly transacting at the same vendor (possible collusion / cashback farming)
  const pairs = await Transaction.aggregate([
    { $match: { createdAt: { $gte: since }, customerId: { $ne: null } } },
    {
      $group: {
        _id: { c: '$customerId', v: '$vendorId' },
        customerName: { $first: '$customerName' },
        vendorName: { $first: '$vendorName' },
        count: { $sum: 1 },
        total: { $sum: '$amount' },
        cashback: { $sum: '$cashbackAmount' },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gte: cfg.samePairTxnsPerDay } } },
  ]);
  for (const p of pairs) {
    out.push({
      alertKey: `same_pair_repeat:${p._id.c}:${p._id.v}:${dayKey()}`,
      rule: 'same_pair_repeat',
      title: 'Repeated customer–vendor transactions',
      category: 'transaction',
      severity: 'Medium',
      reason: `${p.customerName || 'Customer'} made ${p.count} transactions at ${p.vendorName || 'the same vendor'} in ${cfg.lookbackHours}h (${inr(p.total)}, ${inr(p.cashback)} cashback). Possible collusion or cashback farming.`,
      subjectType: 'User',
      subjectId: p._id.c,
      subjectName: p.customerName,
      customerId: p._id.c,
      customerName: p.customerName,
      vendorId: p._id.v,
      vendorName: p.vendorName,
      amount: p.total,
      occurredAt: new Date(),
      relatedTransactionIds: p.ids.slice(-50),
      metrics: { count: p.count, limit: cfg.samePairTxnsPerDay, cashback: p.cashback },
    });
  }

  // Same customer repeating the exact same amount (split billing / scripted claims)
  const identical = await Transaction.aggregate([
    { $match: { createdAt: { $gte: since }, customerId: { $ne: null } } },
    { $group: { _id: { c: '$customerId', a: '$amount' }, customerName: { $first: '$customerName' }, vendors: { $addToSet: '$vendorName' }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $match: { count: { $gte: cfg.identicalAmountTxnsPerDay } } },
  ]);
  for (const r of identical) {
    out.push({
      alertKey: `identical_amount:${r._id.c}:${r._id.a}:${dayKey()}`,
      rule: 'identical_amount',
      title: 'Repeated identical amounts',
      category: 'customer',
      severity: 'Medium',
      reason: `${r.customerName || 'Customer'} made ${r.count} transactions of exactly ${inr(r._id.a)} in ${cfg.lookbackHours}h at: ${r.vendors.filter(Boolean).join(', ') || 'unknown vendors'}.`,
      subjectType: 'User',
      subjectId: r._id.c,
      subjectName: r.customerName,
      customerId: r._id.c,
      customerName: r.customerName,
      amount: r._id.a * r.count,
      occurredAt: new Date(),
      relatedTransactionIds: r.ids.slice(-50),
      metrics: { count: r.count, limit: cfg.identicalAmountTxnsPerDay, unitAmount: r._id.a },
    });
  }
  return out;
};

const detectRepeatedRefunds = async (cfg) => {
  const since = new Date(Date.now() - cfg.refundWindowDays * 24 * 60 * 60 * 1000);
  const out = [];
  const groups = [
    { field: '$customerId', name: '$customerName', subjectType: 'User', category: 'customer', label: 'Customer' },
    { field: '$vendorId', name: '$vendorName', subjectType: 'Vendor', category: 'vendor', label: 'Vendor' },
  ];
  for (const g of groups) {
    const rows = await Transaction.aggregate([
      { $match: { status: 'Refunded', refundedAt: { $gte: since } } },
      { $group: { _id: g.field, name: { $first: g.name }, count: { $sum: 1 }, total: { $sum: '$amount' }, ids: { $push: '$_id' } } },
      { $match: { _id: { $ne: null }, count: { $gte: cfg.refundsPerEntity } } },
    ]);
    for (const r of rows) {
      const isVendor = g.subjectType === 'Vendor';
      out.push({
        alertKey: `repeated_refunds:${g.subjectType}:${r._id}:${dayKey()}`,
        rule: 'repeated_refunds',
        title: `Repeated refunds (${g.label.toLowerCase()})`,
        category: g.category,
        severity: r.count >= cfg.refundsPerEntity * 2 ? 'High' : 'Medium',
        reason: `${r.name || g.label} has ${r.count} refunded transactions (${inr(r.total)}) in the last ${cfg.refundWindowDays} days. Limit: ${cfg.refundsPerEntity}.`,
        subjectType: g.subjectType,
        subjectId: r._id,
        subjectName: r.name,
        ...(isVendor ? { vendorId: r._id, vendorName: r.name } : { customerId: r._id, customerName: r.name }),
        amount: r.total,
        occurredAt: new Date(),
        relatedTransactionIds: r.ids.slice(-50),
        metrics: { count: r.count, limit: cfg.refundsPerEntity, windowDays: cfg.refundWindowDays },
      });
    }
  }
  return out;
};

const detectUnusualCashback = async (cfg, since) => {
  const out = [];
  const highPct = await Transaction.find({ createdAt: { $gte: since }, cashbackPercent: { $gt: cfg.maxCashbackPercent } }).lean();
  for (const t of highPct) {
    out.push({
      alertKey: `high_cashback_percent:${t._id}`,
      rule: 'high_cashback_percent',
      title: 'Unusually high cashback percentage',
      category: 'transaction',
      severity: 'High',
      reason: `Transaction gave ${t.cashbackPercent}% cashback (${inr(t.cashbackAmount)}), above the ${cfg.maxCashbackPercent}% limit.`,
      subjectType: 'Transaction',
      subjectId: t._id,
      subjectName: t.transactionId,
      relatedTransactionIds: [t._id],
      metrics: { cashbackPercent: t.cashbackPercent, limit: cfg.maxCashbackPercent, cashbackAmount: t.cashbackAmount },
      ...txnSnapshot(t),
    });
  }

  const groups = [
    { field: '$customerId', name: '$customerName', limit: cfg.customerCashbackPerDay, subjectType: 'User', category: 'customer', label: 'Customer', verb: 'earned' },
    { field: '$vendorId', name: '$vendorName', limit: cfg.vendorCashbackPerDay, subjectType: 'Vendor', category: 'vendor', label: 'Vendor', verb: 'issued' },
  ];
  for (const g of groups) {
    const rows = await Transaction.aggregate([
      { $match: { createdAt: { $gte: since }, status: { $nin: ['Rejected', 'Refunded'] } } },
      { $group: { _id: g.field, name: { $first: g.name }, cashback: { $sum: '$cashbackAmount' }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
      { $match: { _id: { $ne: null }, cashback: { $gte: g.limit } } },
    ]);
    for (const r of rows) {
      const isVendor = g.subjectType === 'Vendor';
      out.push({
        alertKey: `unusual_cashback:${g.subjectType}:${r._id}:${dayKey()}`,
        rule: 'unusual_cashback',
        title: `Unusual cashback activity (${g.label.toLowerCase()})`,
        category: g.category,
        severity: r.cashback >= g.limit * 2 ? 'High' : 'Medium',
        reason: `${r.name || g.label} ${g.verb} ${inr(r.cashback)} cashback across ${r.count} transactions in ${cfg.lookbackHours}h. Limit: ${inr(g.limit)}.`,
        subjectType: g.subjectType,
        subjectId: r._id,
        subjectName: r.name,
        ...(isVendor ? { vendorId: r._id, vendorName: r.name } : { customerId: r._id, customerName: r.name }),
        amount: r.cashback,
        occurredAt: new Date(),
        relatedTransactionIds: r.ids.slice(-50),
        metrics: { cashback: r.cashback, limit: g.limit, count: r.count },
      });
    }
  }
  return out;
};

const detectCashbackRequests = async (cfg, since) => {
  const out = [];
  const nameMaps = async (customerIds, vendorIds) => {
    const [users, vendors] = await Promise.all([
      User.find({ _id: { $in: customerIds } }).select('name phone').lean(),
      Vendor.find({ _id: { $in: vendorIds } }).select('storeName').lean(),
    ]);
    return {
      user: Object.fromEntries(users.map((u) => [String(u._id), u])),
      vendor: Object.fromEntries(vendors.map((v) => [String(v._id), v.storeName])),
    };
  };

  const perCustomer = await CashbackRequest.aggregate([
    { $match: { createdAt: { $gte: since } } },
    {
      $group: {
        _id: '$customerId',
        count: { $sum: 1 },
        total: { $sum: '$amount' },
        rejected: { $sum: { $cond: [{ $eq: ['$status', 'Rejected'] }, 1, 0] } },
        vendors: { $addToSet: '$vendorId' },
      },
    },
    {
      $match: {
        _id: { $ne: null },
        $or: [{ count: { $gt: cfg.cashbackRequestsPerCustomerPerDay } }, { rejected: { $gte: cfg.cashbackRequestRejectionsPerCustomer } }],
      },
    },
  ]);

  const far = await CashbackRequest.find({
    createdAt: { $gte: since },
    distanceFromVendorMeters: { $gt: cfg.cashbackRequestMaxDistanceMeters },
  }).lean();

  const names = await nameMaps(
    [...perCustomer.map((r) => r._id), ...far.map((r) => r.customerId)],
    far.map((r) => r.vendorId)
  );

  for (const r of perCustomer) {
    const u = names.user[String(r._id)] || {};
    const tooMany = r.count > cfg.cashbackRequestsPerCustomerPerDay;
    out.push({
      alertKey: `cashback_request_abuse:${r._id}:${dayKey()}`,
      rule: 'cashback_request_abuse',
      title: tooMany ? 'Too many cashback requests' : 'Repeatedly rejected cashback requests',
      category: 'cashback_request',
      severity: r.rejected >= cfg.cashbackRequestRejectionsPerCustomer ? 'High' : 'Medium',
      reason: `${u.name || 'Customer'} submitted ${r.count} cashback requests (${inr(r.total)}) to ${r.vendors.length} store(s) in ${cfg.lookbackHours}h; ${r.rejected} were rejected. Limits: ${cfg.cashbackRequestsPerCustomerPerDay} requests, ${cfg.cashbackRequestRejectionsPerCustomer} rejections.`,
      subjectType: 'User',
      subjectId: r._id,
      subjectName: u.name,
      customerId: r._id,
      customerName: u.name,
      customerPhone: u.phone,
      amount: r.total,
      occurredAt: new Date(),
      metrics: { count: r.count, rejected: r.rejected, stores: r.vendors.length },
    });
  }

  for (const r of far) {
    const u = names.user[String(r.customerId)] || {};
    out.push({
      alertKey: `cashback_request_far:${r._id}`,
      rule: 'cashback_request_far',
      title: 'Cashback request far from store',
      category: 'cashback_request',
      severity: 'Medium',
      reason: `Cashback request for ${inr(r.amount)} was submitted ${Math.round(r.distanceFromVendorMeters)} m from the store (limit ${cfg.cashbackRequestMaxDistanceMeters} m).`,
      subjectType: 'CashbackRequest',
      subjectId: r._id,
      subjectName: r.billNumber || String(r._id).slice(-8),
      customerId: r.customerId,
      customerName: u.name,
      customerPhone: u.phone,
      vendorId: r.vendorId,
      vendorName: names.vendor[String(r.vendorId)],
      amount: r.amount,
      occurredAt: r.createdAt,
      transactionRef: r.transactionId,
      metrics: { distanceMeters: r.distanceFromVendorMeters, limit: cfg.cashbackRequestMaxDistanceMeters, status: r.status },
    });
  }
  return out;
};

const detectReferrals = async (cfg, since) => {
  const rows = await Referral.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: '$referrerId', name: { $first: '$referrerName' }, count: { $sum: 1 }, reward: { $sum: '$rewardAmount' }, phones: { $push: '$referredPhone' } } },
    { $match: { _id: { $ne: null }, count: { $gt: cfg.referralsPerReferrerPerDay } } },
  ]);
  return rows.map((r) => ({
    alertKey: `referral_burst:${r._id}:${dayKey()}`,
    rule: 'referral_burst',
    title: 'Unusual referral activity',
    category: 'referral',
    severity: 'Medium',
    reason: `${r.name || 'Referrer'} referred ${r.count} sign-ups in ${cfg.lookbackHours}h (rewards ${inr(r.reward)}). Limit: ${cfg.referralsPerReferrerPerDay}. Check for fake or duplicate accounts.`,
    subjectType: 'User',
    subjectId: r._id,
    subjectName: r.name,
    customerId: r._id,
    customerName: r.name,
    amount: r.reward,
    occurredAt: new Date(),
    metrics: { count: r.count, limit: cfg.referralsPerReferrerPerDay, samplePhones: r.phones.filter(Boolean).slice(0, 10) },
  }));
};

const detectRiders = async (cfg) => {
  const payout = await DeliveryPayoutConfig.getEffectiveConfig().catch(() => null);
  const globalLimit = Number(payout?.maxCashInHandLimit) || 0;
  const riders = await DeliveryPartner.find({ cashInHand: { $gt: 0 } }).select('name phone cashInHand maxCashLimit').lean();
  const out = [];
  for (const r of riders) {
    const limit = Number(r.maxCashLimit) || globalLimit;
    if (!limit) continue;
    const threshold = (limit * cfg.riderCashOverLimitPercent) / 100;
    if (r.cashInHand < threshold) continue;
    out.push({
      alertKey: `rider_cash_over_limit:${r._id}:${dayKey()}`,
      rule: 'rider_cash_over_limit',
      title: 'Rider holding too much COD cash',
      category: 'rider',
      severity: r.cashInHand >= limit * 2 ? 'High' : 'Medium',
      reason: `${r.name || 'Rider'} is holding ${inr(r.cashInHand)} in COD cash against a limit of ${inr(limit)}.`,
      subjectType: 'DeliveryPartner',
      subjectId: r._id,
      subjectName: r.name,
      riderId: r._id,
      riderName: r.name,
      amount: r.cashInHand,
      occurredAt: new Date(),
      metrics: { cashInHand: r.cashInHand, limit, phone: r.phone },
    });
  }
  return out;
};

const DETECTORS = [
  detectHighValueTransactions,
  detectCashTransactions,
  detectHighVolume,
  detectSuspiciousPatterns,
  detectRepeatedRefunds,
  detectUnusualCashback,
  detectCashbackRequests,
  detectReferrals,
  detectRiders,
];

let scanInFlight = null;

/** Runs every detector and stores/refreshes alerts. Notifies admins about new ones. */
export const runFraudScan = async ({ notify = true } = {}) => {
  if (scanInFlight) return scanInFlight;
  scanInFlight = (async () => {
    const cfg = await FraudConfig.getConfig();
    if (!cfg.enabled) return { created: 0, checked: 0, disabled: true };
    const since = new Date(Date.now() - cfg.lookbackHours * 60 * 60 * 1000);
    const created = [];
    let checked = 0;
    for (const detect of DETECTORS) {
      try {
        const found = await detect(cfg, since);
        checked += found.length;
        for (const a of found) {
          const fresh = await upsertAlert(a);
          if (fresh) created.push(fresh);
        }
      } catch (err) {
        logger.error(`[fraudScan] ${detect.name} failed: ${err.message}`);
      }
    }
    cfg.lastScanAt = new Date();
    await cfg.save();

    if (notify && created.length) {
      const top = created[0];
      notifyAdmins(
        'FRAUD_ALERT',
        created.length === 1 ? `Fraud alert: ${top.title}` : `${created.length} new fraud alerts`,
        created.length === 1 ? top.reason : `${created.map((a) => a.title).slice(0, 3).join(', ')}${created.length > 3 ? '…' : ''}. Review them in Fraud Detection.`,
        { url: '/admin/fraud', referenceType: 'FraudAlert', referenceId: top._id }
      ).catch(() => {});
    }
    return { created: created.length, checked };
  })();
  try {
    return await scanInFlight;
  } finally {
    scanInFlight = null;
  }
};

/** Runs a scan only if the last one is older than the configured interval. */
export const runFraudScanIfStale = async () => {
  const cfg = await FraudConfig.getConfig();
  const maxAgeMs = Math.max(1, cfg.scanIntervalMinutes) * 60 * 1000;
  if (cfg.lastScanAt && Date.now() - cfg.lastScanAt.getTime() < maxAgeMs) return null;
  return runFraudScan();
};

// Called after each new transaction: batches bursts into one scan a few seconds later.
let queued = null;
export const queueFraudScan = (delayMs = 10000) => {
  if (queued) return;
  queued = setTimeout(() => {
    queued = null;
    runFraudScan().catch((err) => logger.warn(`[fraudScan] ${err.message}`));
  }, delayMs);
  queued.unref?.();
};

let timer = null;
export const startFraudScanScheduler = (intervalMs = 60 * 1000) => {
  if (timer) return;
  timer = setInterval(() => {
    runFraudScanIfStale().catch((err) => logger.warn(`[fraudScan] ${err.message}`));
  }, intervalMs);
  timer.unref?.();
  logger.info('[fraudScan] scheduler started');
};
