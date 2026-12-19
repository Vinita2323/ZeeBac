import mongoose from 'mongoose';
import FraudAlert, { FRAUD_ALERT_STATUSES } from '../models/FraudAlert.js';
import FraudConfig, { FRAUD_CONFIG_DEFAULTS } from '../models/FraudConfig.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import AdminUser from '../models/AdminUser.js';
import Transaction from '../models/Transaction.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import CashbackRequest from '../models/CashbackRequest.js';
import logger from '../utils/logger.js';
import { writeAudit } from '../utils/sellerSettlement.util.js';
import { runFraudScan, runFraudScanIfStale } from '../utils/fraudDetection.util.js';
import { findTransactionByAnyId, refundTransactionCore } from './admin.controller.js';
import { notifyRider } from '../utils/riderNotify.util.js';
import { sendNotification } from '../services/notification.service.js';
import { resolveReactivatedVendorStatus } from '../utils/vendorSuspension.util.js';

const OPEN = ['Pending', 'Under Review'];
const SEVERITY_WEIGHT = { Low: 1, Medium: 2, High: 4, Critical: 8 };
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const adminName = async (req) => {
  if (req.user?.name) return req.user.name;
  if (!mongoose.isValidObjectId(req.user?.id)) return 'Admin';
  const a = await AdminUser.findById(req.user.id).select('name').lean();
  return a?.name || 'Admin';
};
const adminObjectId = (req) => (mongoose.isValidObjectId(req.user?.id) ? req.user.id : undefined);

const fail = (res, status, message) => res.status(status).json({ success: false, message });

// Risk level is based on OPEN alerts only, weighted by severity.
const computeRiskLevel = (openBySeverity) => {
  const score = Object.entries(openBySeverity).reduce((s, [sev, n]) => s + (SEVERITY_WEIGHT[sev] || 0) * n, 0);
  if (score === 0) return 'Low';
  if (openBySeverity.Critical > 0 || score >= 30) return 'Critical';
  if (score >= 12) return 'High';
  return 'Medium';
};

// GET /admin/fraud/alerts
export const listFraudAlerts = async (req, res) => {
  try {
    // Keep data fresh without hammering the DB: rescan only if the last scan is stale.
    await runFraudScanIfStale().catch((err) => logger.warn(`[fraud] scan failed: ${err.message}`));

    const { status, category, severity, search, from, to } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const filter = {};
    if (status === 'open') filter.status = { $in: OPEN };
    else if (status && FRAUD_ALERT_STATUSES.includes(status)) filter.status = status;
    if (category) filter.category = category;
    if (severity) filter.severity = severity;
    if (from || to) {
      filter.lastDetectedAt = {};
      if (from) filter.lastDetectedAt.$gte = new Date(from);
      if (to) filter.lastDetectedAt.$lte = new Date(`${to}T23:59:59.999Z`);
    }
    if (search?.trim()) {
      const re = new RegExp(escapeRegex(search.trim()), 'i');
      filter.$or = [
        { transactionId: re }, { customerName: re }, { customerPhone: re }, { vendorName: re },
        { riderName: re }, { subjectName: re }, { title: re }, { reason: re },
      ];
    }

    const [alerts, total, statusCounts, openSeverity, cfg] = await Promise.all([
      FraudAlert.find(filter)
        .select('-notes -statusHistory -actionsTaken -relatedTransactionIds')
        .sort({ status: 1, lastDetectedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      FraudAlert.countDocuments(filter),
      FraudAlert.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      FraudAlert.aggregate([{ $match: { status: { $in: OPEN } } }, { $group: { _id: '$severity', n: { $sum: 1 } } }]),
      FraudConfig.getConfig(),
    ]);

    const byStatus = Object.fromEntries(FRAUD_ALERT_STATUSES.map((s) => [s, 0]));
    statusCounts.forEach((r) => { byStatus[r._id] = r.n; });
    const openBySeverity = { Low: 0, Medium: 0, High: 0, Critical: 0 };
    openSeverity.forEach((r) => { openBySeverity[r._id] = r.n; });

    res.json({
      success: true,
      data: {
        alerts,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        summary: { byStatus, openBySeverity, openCount: byStatus.Pending + byStatus['Under Review'], riskLevel: computeRiskLevel(openBySeverity) },
        lastScanAt: cfg.lastScanAt,
      },
    });
  } catch (error) {
    logger.error(`listFraudAlerts: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// GET /admin/fraud/alerts/:id — everything an admin needs to investigate
export const getFraudAlertDetail = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, 'Invalid alert id');
    const alert = await FraudAlert.findById(req.params.id).lean();
    if (!alert) return fail(res, 404, 'Alert not found');

    const txnIds = [...(alert.relatedTransactionIds || [])];
    if (alert.transactionRef) txnIds.push(alert.transactionRef);

    const relatedSubjects = [alert.subjectId, alert.customerId, alert.vendorId, alert.riderId].filter(Boolean);

    const [transactions, customer, vendor, rider, cashbackRequest, otherAlerts, auditLogs] = await Promise.all([
      txnIds.length
        ? Transaction.find({ _id: { $in: txnIds } })
            .select('transactionId customerName customerPhone vendorName amount cashbackAmount cashbackPercent paymentMethod status type source createdAt refundReason refundedAt')
            .sort({ createdAt: -1 })
            .limit(50)
            .lean()
        : [],
      alert.customerId ? User.findById(alert.customerId).select('name phone zeebacId status statusReason statusUpdatedAt createdAt').lean() : null,
      alert.vendorId ? Vendor.findById(alert.vendorId).select('storeName ownerName phone zeebacId status createdAt').lean() : null,
      alert.riderId ? DeliveryPartner.findById(alert.riderId).select('name phone isSuspended suspensionReason applicationStatus cashInHand maxCashLimit').lean() : null,
      alert.subjectType === 'CashbackRequest' ? CashbackRequest.findById(alert.subjectId).lean() : null,
      FraudAlert.find({
        _id: { $ne: alert._id },
        $or: [{ subjectId: { $in: relatedSubjects } }, { customerId: { $in: relatedSubjects } }, { vendorId: { $in: relatedSubjects } }],
      })
        .select('title severity status lastDetectedAt rule')
        .sort({ lastDetectedAt: -1 })
        .limit(20)
        .lean(),
      AdminAuditLog.find({ 'meta.alertId': String(alert._id) }).sort({ createdAt: -1 }).limit(50).lean(),
    ]);

    res.json({
      success: true,
      data: { alert, transactions, accounts: { customer, vendor, rider }, cashbackRequest, otherAlerts, auditLogs },
    });
  } catch (error) {
    logger.error(`getFraudAlertDetail: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// PATCH /admin/fraud/alerts/:id/status  { status, note }
export const updateFraudAlertStatus = async (req, res) => {
  try {
    const { status, note = '' } = req.body || {};
    if (!FRAUD_ALERT_STATUSES.includes(status)) return fail(res, 400, `Status must be one of: ${FRAUD_ALERT_STATUSES.join(', ')}`);
    const trimmed = String(note).trim();
    if (['Resolved', 'False Positive'].includes(status) && trimmed.length < 5) {
      return fail(res, 400, 'Please add a note explaining the outcome (at least 5 characters).');
    }
    const alert = await FraudAlert.findById(req.params.id);
    if (!alert) return fail(res, 404, 'Alert not found');
    if (alert.status === status) return fail(res, 400, `Alert is already ${status}`);

    const name = await adminName(req);
    const from = alert.status;
    alert.status = status;
    alert.statusHistory.push({ from, to: status, adminId: adminObjectId(req), adminName: name, note: trimmed });
    if (status === 'Under Review' && !alert.assignedTo) {
      alert.assignedTo = adminObjectId(req);
      alert.assignedToName = name;
    }
    if (['Resolved', 'False Positive'].includes(status)) {
      alert.resolutionNote = trimmed;
      alert.resolvedAt = new Date();
    } else {
      alert.resolvedAt = undefined;
    }
    await alert.save();

    await writeAudit(req, {
      action: 'FRAUD_ALERT_STATUS_CHANGED',
      entityType: 'FraudAlert',
      entityId: alert._id,
      vendorId: alert.vendorId,
      amount: alert.amount,
      before: { status: from },
      after: { status },
      meta: { alertId: String(alert._id), note: trimmed, title: alert.title },
    });
    res.json({ success: true, message: `Alert marked as ${status}`, data: alert });
  } catch (error) {
    logger.error(`updateFraudAlertStatus: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// POST /admin/fraud/alerts/:id/notes  { text }
export const addFraudAlertNote = async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text) return fail(res, 400, 'Note cannot be empty');
    const alert = await FraudAlert.findById(req.params.id);
    if (!alert) return fail(res, 404, 'Alert not found');
    alert.notes.push({ adminId: adminObjectId(req), adminName: await adminName(req), text: text.slice(0, 2000) });
    await alert.save();
    res.json({ success: true, data: alert.notes });
  } catch (error) {
    logger.error(`addFraudAlertNote: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// ── Account actions (taken by an admin, only while an alert is Under Review) ──

const setAccountStatus = async (req, { type, id, action, reason }) => {
  const meta = { reason, ...(req.auditMeta || {}) };
  if (type === 'User') {
    const user = await User.findById(id);
    if (!user) throw Object.assign(new Error('Customer not found'), { status: 404 });
    const before = user.status;
    user.status = action === 'reactivate' ? 'Active' : action === 'ban' ? 'Banned' : 'Suspended';
    user.statusReason = action === 'reactivate' ? '' : reason;
    user.statusUpdatedAt = new Date();
    if (action !== 'reactivate') user.refreshToken = null;
    await user.save();
    await writeAudit(req, {
      action: action === 'reactivate' ? 'USER_REACTIVATED' : action === 'ban' ? 'USER_BANNED' : 'USER_SUSPENDED',
      entityType: 'User', entityId: user._id, before: { status: before }, after: { status: user.status }, meta: { ...meta, name: user.name },
    });
    return `${user.name || 'Customer'} is now ${user.status}`;
  }
  if (type === 'Vendor') {
    if (action === 'ban') throw Object.assign(new Error('Vendors can be suspended, not banned'), { status: 400 });
    const vendor = await Vendor.findById(id);
    if (!vendor) throw Object.assign(new Error('Vendor not found'), { status: 404 });
    const before = vendor.status;
    if (action === 'reactivate' && before !== 'Suspended') throw Object.assign(new Error('Vendor is not suspended'), { status: 400 });
    if (action === 'reactivate') {
      vendor.status = resolveReactivatedVendorStatus(vendor);
      vendor.suspensionReason = null;
      vendor.suspendedAt = null;
      vendor.suspendedBy = null;
      vendor.preSuspensionStatus = null;
    } else {
      vendor.preSuspensionStatus = before;
      vendor.status = 'Suspended';
      vendor.suspensionReason = reason;
      vendor.suspendedAt = new Date();
      vendor.suspendedBy = req.user.id;
      vendor.refreshToken = null;
    }
    await vendor.save();
    await writeAudit(req, {
      action: action === 'reactivate' ? 'VENDOR_REACTIVATED' : 'VENDOR_SUSPENDED',
      entityType: 'Vendor', entityId: vendor._id, vendorId: vendor._id, before: { status: before }, after: { status: vendor.status }, meta: { ...meta, name: vendor.storeName },
    });
    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: action === 'reactivate' ? 'approval' : 'system',
      title: action === 'reactivate' ? 'Store Reactivated' : 'Store Suspended',
      message: action === 'reactivate'
        ? `Your store "${vendor.storeName || vendor.ownerName}" has been reactivated. You can log in and resume operations.`
        : `Your store "${vendor.storeName || vendor.ownerName}" has been suspended. Reason: ${reason}`,
      icon: action === 'reactivate' ? 'check_circle' : 'block',
      referenceId: vendor._id,
      referenceType: 'vendor',
    });
    return `${vendor.storeName || 'Vendor'} is now ${vendor.status}`;
  }
  if (type === 'DeliveryPartner') {
    if (action === 'ban') throw Object.assign(new Error('Riders can be suspended, not banned'), { status: 400 });
    const partner = await DeliveryPartner.findById(id);
    if (!partner) throw Object.assign(new Error('Rider not found'), { status: 404 });
    const suspend = action !== 'reactivate';
    partner.applicationStatus = suspend ? 'SUSPENDED' : 'APPROVED';
    partner.isSuspended = suspend;
    partner.suspensionReason = suspend ? reason : null;
    partner.suspendedAt = suspend ? new Date() : null;
    if (suspend) { partner.isOnline = false; partner.status = 'OFFLINE'; }
    partner.adminAuditLogs?.push({
      adminId: req.user.id, adminName: await adminName(req), action: suspend ? 'SUSPEND_PARTNER' : 'REACTIVATE_PARTNER', reason, timestamp: new Date(),
    });
    await partner.save();
    notifyRider({
      riderId: partner._id, type: 'rider_account',
      title: suspend ? 'Account suspended' : 'Account reactivated',
      message: suspend ? `${reason}. Contact the rider helpline for help.` : 'You can go online and take orders again.',
    });
    await writeAudit(req, {
      action: suspend ? 'RIDER_SUSPENDED' : 'RIDER_REACTIVATED',
      entityType: 'DeliveryPartner', entityId: partner._id, meta: { ...meta, name: partner.name },
    });
    return `${partner.name || 'Rider'} is now ${suspend ? 'suspended' : 'active'}`;
  }
  throw Object.assign(new Error('Unsupported account type'), { status: 400 });
};

// POST /admin/fraud/alerts/:id/actions
// { action: 'refund_transaction' | 'suspend_account' | 'ban_account' | 'reactivate_account', transactionId?, accountType?, accountId?, reason }
export const takeFraudAlertAction = async (req, res) => {
  try {
    const { action, transactionId, accountType, accountId } = req.body || {};
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) return fail(res, 400, 'Please give a reason (at least 5 characters).');

    const alert = await FraudAlert.findById(req.params.id);
    if (!alert) return fail(res, 404, 'Alert not found');
    if (alert.status !== 'Under Review') {
      return fail(res, 400, 'Start a review (mark the alert "Under Review") before taking action on it.');
    }

    req.auditMeta = { alertId: String(alert._id), alertTitle: alert.title };
    let detail;

    if (action === 'refund_transaction') {
      const tx = await findTransactionByAnyId(transactionId || alert.transactionId || alert.transactionRef);
      if (!tx) return fail(res, 404, 'Transaction not found');
      await refundTransactionCore(req, tx, reason, req.auditMeta);
      detail = `Refunded transaction ${tx.transactionId} (₹${tx.amount})`;
    } else if (['suspend_account', 'ban_account', 'reactivate_account'].includes(action)) {
      const allowed = new Set(
        [
          alert.customerId && `User:${alert.customerId}`,
          alert.vendorId && `Vendor:${alert.vendorId}`,
          alert.riderId && `DeliveryPartner:${alert.riderId}`,
          ['User', 'Vendor', 'DeliveryPartner'].includes(alert.subjectType) && `${alert.subjectType}:${alert.subjectId}`,
        ].filter(Boolean)
      );
      if (!allowed.has(`${accountType}:${accountId}`)) return fail(res, 400, 'That account is not part of this alert.');
      detail = await setAccountStatus(req, { type: accountType, id: accountId, action: action.replace('_account', ''), reason });
    } else {
      return fail(res, 400, 'Unknown action');
    }

    alert.actionsTaken.push({ action, adminId: adminObjectId(req), adminName: await adminName(req), detail: `${detail}. Reason: ${reason}` });
    await alert.save();
    res.json({ success: true, message: detail, data: alert });
  } catch (error) {
    if (error.status) return fail(res, error.status, error.message);
    logger.error(`takeFraudAlertAction: ${error.message}`);
    fail(res, 500, error.message || 'Server Error');
  }
};

// POST /admin/fraud/scan
export const triggerFraudScan = async (req, res) => {
  try {
    const result = await runFraudScan();
    await writeAudit(req, { action: 'FRAUD_SCAN_RUN', entityType: 'FraudAlert', meta: result });
    res.json({ success: true, message: result.disabled ? 'Fraud detection is turned off in settings' : `Scan complete: ${result.created} new alert(s)`, data: result });
  } catch (error) {
    logger.error(`triggerFraudScan: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// GET /admin/fraud/config
export const getFraudConfig = async (req, res) => {
  try {
    const cfg = await FraudConfig.getConfig();
    res.json({ success: true, data: cfg, defaults: FRAUD_CONFIG_DEFAULTS });
  } catch (error) {
    logger.error(`getFraudConfig: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// PUT /admin/fraud/config
export const updateFraudConfig = async (req, res) => {
  try {
    const cfg = await FraudConfig.getConfig();
    const before = {};
    const after = {};
    for (const [key, def] of Object.entries(FRAUD_CONFIG_DEFAULTS)) {
      if (!(key in (req.body || {}))) continue;
      const raw = req.body[key];
      let val;
      if (typeof def === 'boolean') val = Boolean(raw);
      else {
        val = Number(raw);
        if (!Number.isFinite(val) || val < 0) return fail(res, 400, `${key} must be a number of 0 or more`);
        if (['lookbackHours', 'scanIntervalMinutes', 'refundWindowDays'].includes(key) && val < 1) return fail(res, 400, `${key} must be at least 1`);
      }
      if (cfg[key] !== val) {
        before[key] = cfg[key];
        after[key] = val;
        cfg[key] = val;
      }
    }
    cfg.updatedBy = adminObjectId(req);
    await cfg.save();
    if (Object.keys(after).length) {
      await writeAudit(req, { action: 'FRAUD_CONFIG_UPDATED', entityType: 'FraudConfig', entityId: cfg._id, before, after });
    }
    res.json({ success: true, message: 'Fraud settings saved', data: cfg });
  } catch (error) {
    logger.error(`updateFraudConfig: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};

// GET /admin/fraud/audit-logs — refunds, suspensions, bans, alert reviews and settings changes
export const getFraudAuditLogs = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const filter = {};
    if (req.query.action) filter.action = req.query.action;
    if (req.query.entityType) filter.entityType = req.query.entityType;
    const [logs, total] = await Promise.all([
      AdminAuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AdminAuditLog.countDocuments(filter),
    ]);
    const adminIds = [...new Set(logs.map((l) => String(l.adminId || '')).filter(Boolean))];
    const admins = await AdminUser.find({ _id: { $in: adminIds } }).select('name email').lean();
    const nameOf = Object.fromEntries(admins.map((a) => [String(a._id), a.name || a.email]));
    res.json({
      success: true,
      data: {
        logs: logs.map((l) => ({ ...l, adminName: nameOf[String(l.adminId)] || l.adminRole || 'Admin' })),
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      },
    });
  } catch (error) {
    logger.error(`getFraudAuditLogs: ${error.message}`);
    fail(res, 500, 'Server Error');
  }
};
