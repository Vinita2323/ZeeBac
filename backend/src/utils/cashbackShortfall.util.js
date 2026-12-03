import mongoose from 'mongoose';
import logger from './logger.js';
import { sendNotification } from '../services/notification.service.js';

// ─────────────────────────────────────────────────────────────
// Cashback shortfall alerts
// Fired when a bill's promised cashback could not be fully funded from the
// store's coins. Tells the vendor (top up coins) and the customer (why they
// received less) instead of silently reducing the amount.
// ─────────────────────────────────────────────────────────────

const VENDOR_ALERT_COOLDOWN_MS = 30 * 60 * 1000; // at most one "low coins" push per store every 30 min
const lastVendorAlertAt = new Map(); // vendorId -> timestamp
const firedKeys = new Set(); // dedupe across transaction retries

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Run `fn` only after the surrounding transaction commits (never for aborted attempts).
const runAfterCommit = (session, fn) => {
  const run = () => setImmediate(() => fn().catch((e) => logger.error(`[CashbackShortfall] alert failed: ${e.message}`)));
  if (!session || typeof session.inTransaction !== 'function' || !session.inTransaction()) {
    run();
    return;
  }
  session.once('ended', () => {
    const state = session.transaction?.state;
    if (state === 'TRANSACTION_COMMITTED' || state === 'TRANSACTION_COMMITTED_EMPTY') run();
  });
};

const resolveCustomerId = async (referenceId, referenceType) => {
  if (!referenceId) return null;
  const type = String(referenceType || '').toLowerCase();
  const modelName = type === 'order' ? 'Order' : type === 'transaction' ? 'Transaction' : null;
  if (!modelName || !mongoose.models[modelName]) return null;
  const doc = await mongoose.models[modelName].findById(referenceId).select('customerId').lean();
  return doc?.customerId || null;
};

/**
 * Schedule vendor + customer alerts for a cashback shortfall.
 * Safe to call inside a transaction: alerts are sent only after commit.
 */
export const scheduleCashbackShortfallAlert = ({ session, vendorId, requested, funded, referenceId, referenceType }) => {
  const promised = r2(requested);
  const given = r2(funded);
  if (!(promised > given)) return;

  const key = `${vendorId}:${referenceId || ''}:${promised}`;
  if (firedKeys.has(key)) return;

  runAfterCommit(session, async () => {
    if (firedKeys.has(key)) return;
    firedKeys.add(key);
    if (firedKeys.size > 5000) firedKeys.clear();

    const Vendor = mongoose.models.Vendor;
    const User = mongoose.models.User;
    const vendor = Vendor ? await Vendor.findById(vendorId).select('storeName fcmTokens').lean() : null;
    const storeName = vendor?.storeName || 'the store';
    const shortBy = r2(promised - given);

    // 1. Vendor: top up coins (throttled so a busy counter isn't spammed)
    const now = Date.now();
    const last = lastVendorAlertAt.get(String(vendorId)) || 0;
    if (vendor && now - last > VENDOR_ALERT_COOLDOWN_MS) {
      lastVendorAlertAt.set(String(vendorId), now);
      await sendNotification({
        recipientId: vendorId,
        recipientType: 'vendor',
        fcmTokens: vendor.fcmTokens || [],
        type: 'system',
        title: given > 0 ? '⚠️ Cashback reduced — low coin balance' : '⚠️ Cashback not given — coin balance is 0',
        message: given > 0
          ? `A customer was promised ₹${promised} cashback but only ₹${given} could be given (short by ₹${shortBy}). Buy Zeebac coins to keep giving full cashback.`
          : `A customer was promised ₹${promised} cashback but received ₹0 because your coin balance is empty. Buy Zeebac coins now to resume cashback.`,
        icon: 'account_balance_wallet',
        referenceId,
        referenceType,
        url: '/vendor/wallet',
        data: { reason: 'CASHBACK_SHORTFALL', promised, given },
      });
    }

    // 2. Customer: explain why they received less
    const customerId = await resolveCustomerId(referenceId, referenceType);
    if (customerId && User) {
      const customer = await User.findById(customerId).select('fcmTokens').lean();
      await sendNotification({
        recipientId: customerId,
        recipientType: 'customer',
        fcmTokens: customer?.fcmTokens || [],
        type: 'system',
        title: given > 0 ? 'Partial cashback credited' : 'Cashback could not be credited',
        message: given > 0
          ? `${storeName} could only fund ₹${given} of your ₹${promised} cashback right now because their cashback balance ran low.`
          : `${storeName} could not fund your ₹${promised} cashback right now because their cashback balance is empty. Please check with the store.`,
        icon: 'info',
        referenceId,
        referenceType,
        data: { reason: 'CASHBACK_SHORTFALL', promised, given },
      });
    }

    logger.warn(`[CashbackShortfall] Vendor ${vendorId}: promised ₹${promised}, funded ₹${given} (ref ${referenceType}:${referenceId})`);
  });
};
