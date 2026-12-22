import mongoose from 'mongoose';
import SellerLedger from '../models/SellerLedger.js';
import SellerPayoutRequest from '../models/SellerPayoutRequest.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import Vendor from '../models/Vendor.js';
import RewardConfig from '../models/RewardConfig.js';
import Product from '../models/Product.js';
import ReturnRequest, { TERMINAL_RETURN_STATUSES } from '../models/ReturnRequest.js';
import { computeSellerShare, r2 } from './orderPricing.util.js';
import { evaluateOrderReturnEligibility } from './returnPolicy.util.js';
import logger from './logger.js';

export class SettlementError extends Error {
  constructor(message, code = 'SETTLEMENT_ERROR', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const isDuplicateKey = (err) => err && (err.code === 11000 || /E11000/.test(err.message || ''));

// Runs fn inside a transaction; falls back to no transaction on standalone Mongo (dev).
export const runInTransaction = async (fn) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    if (err?.message && (err.message.includes('Transaction numbers are only allowed') || err.message.includes('replica set'))) {
      logger.warn(`[Settlement] Transactions unsupported, running without: ${err.message}`);
      return fn(null);
    }
    throw err;
  } finally {
    session.endSession();
  }
};

const withSession = (q, session) => (session ? q.session(session) : q);

// Serialises concurrent money movements for one seller: two transactions
// touching the same vendor doc conflict and withTransaction retries one.
const lockVendor = (vendorId, session) =>
  Vendor.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(vendorId)) }, { $inc: { settlementLockVersion: 1 } }, session ? { session } : {});

/**
 * Which orders are collected centrally by admin?
 *  - All delivery orders (online via Razorpay, COD via rider, or points)
 *  - Pickup orders paid ONLINE in the cart (Razorpay)
 * Not applicable: pickup orders paid at the store (money went straight to the seller)
 * and legacy direct-UPI-to-seller orders.
 */
export const getCollectionMode = (order) => {
  const method = order.paymentMethod;
  if (method === 'ONLINE' || method === 'RAZORPAY') return order.razorpay?.status === 'CAPTURED' ? 'ONLINE' : null;
  if (order.fulfillmentType === 'pickup') return null;
  if (method === 'CASH') return 'COD';
  if (method === 'ZEEBAC_POINTS') return 'POINTS';
  return null; // UPI_INTENT (paid directly to seller's UPI)
};

/**
 * Which part of this order can still come back, and until when.
 *
 * Only items that actually have a return window hold the seller's money; the
 * rest of the order is paid out as usual. `heldShare` is the returnable lines'
 * share of the order's item value (0–1), `holdUntil` when the last of them
 * stops being returnable. Both are empty when nothing on the order can return.
 */
export const resolveReturnHold = async (order, { rewardConfig, session = null, now = new Date() } = {}) => {
  const none = { holdUntil: null, heldShare: 0 };
  if (rewardConfig?.enableReturns === false) return none;
  const ids = (order.items || []).map((i) => i.productId).filter(Boolean);
  if (!ids.length) return none;
  const products = await withSession(Product.find({ _id: { $in: ids } }).select('returnPolicy'), session).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  // Just delivered: if nothing recorded the moment yet, it is now.
  const asDelivered = order.riderDetails?.deliveredAt || order.deliveredAt
    ? order
    : { ...(order.toObject ? order.toObject() : order), deliveredAt: now };
  const verdict = evaluateOrderReturnEligibility({ order: asDelivered, products: byId, rewardConfig, now });
  if (!verdict.eligible) return none;

  const lineValue = (item) => (Number(item?.price) || 0) * (Number(item?.quantity) || 0);
  const items = order.items || [];
  const total = items.reduce((s, it) => s + lineValue(it), 0);
  const returnable = verdict.lines.filter((l) => l.returnable).reduce((s, l) => s + lineValue(items[l.index]), 0);
  const heldShare = total > 0 ? Math.min(1, returnable / total) : 1;
  return { holdUntil: verdict.windowExpiresAt, heldShare };
};

/** When the order's returnable items stop being returnable, or null. */
export const resolveReturnHoldUntil = async (order, opts = {}) => (await resolveReturnHold(order, opts)).holdUntil;

/**
 * Credit the seller's share for a delivered order. Idempotent per order.
 * Mutates order.financials — caller must save the order (same session).
 *
 * The share is written as up to two entries:
 *   ORDER_CREDIT:<id>      — the part for items with no return window. Paid out
 *                            straight away (COD: once admin confirms the cash).
 *   ORDER_CREDIT_HELD:<id> — the part for items that can still be returned
 *                            (returnHoldPart). Held until their return window
 *                            closes and no return is open, so a refund comes out
 *                            of this and the seller is never paid for goods that
 *                            came back.
 */
export const creditSellerForDeliveredOrder = async (order, { session = null } = {}) => {
  const mode = getCollectionMode(order);
  if (!order.financials) order.financials = {};
  if (!mode) {
    order.financials.settlementStatus = 'NOT_APPLICABLE';
    return null;
  }
  if (['CREDITED', 'ON_HOLD', 'REVERSED'].includes(order.financials.settlementStatus)) return null;

  const config = await withSession(RewardConfig.findOne(), session);
  const commissionPercent = order.financials.commissionPercent ?? Number(config?.sellerCommissionPercent || 0);
  const gatewayFee = mode === 'ONLINE' ? Number(order.razorpay?.fee || 0) : 0;
  const share = computeSellerShare({ order, gatewayFee, commissionPercent });
  const { holdUntil, heldShare } = await resolveReturnHold(order, { rewardConfig: config, session });
  const codPending = mode === 'COD';
  const heldAmount = holdUntil ? r2(share.sellerPayable * heldShare) : 0;
  const freeAmount = r2(share.sellerPayable - heldAmount);

  Object.assign(order.financials, {
    grossTotal: share.grossTotal,
    customerPaid: share.customerPaid,
    sellerGross: share.sellerGross,
    pointsRedeemed: share.pointsRedeemed,
    commissionPercent: share.commissionPercent,
    commissionAmount: share.commissionAmount,
    gatewayFee: share.gatewayFee,
    sellerPayable: share.sellerPayable,
    adminShare: share.adminShare,
    // ON_HOLD on the order means "COD cash not yet confirmed" (the admin COD
    // list reads it), so a return-window hold alone still reads CREDITED here.
    settlementStatus: codPending ? 'ON_HOLD' : 'CREDITED',
    creditedAt: new Date(),
    returnHoldUntil: heldAmount > 0 ? holdUntil : undefined,
    returnHoldAmount: heldAmount,
  });

  const codNote = `COD order ${order.orderId}: on hold until admin confirms cash collection.`;
  const base = {
    vendorId: order.vendorId,
    type: 'ORDER_CREDIT',
    codPending,
    orderId: order._id,
    orderCode: order.orderId,
    paymentMode: mode,
  };
  const entries = [
    {
      ...base,
      // Always written, even at ₹0, so every credited order has its one main entry.
      amount: freeAmount,
      status: codPending ? 'ON_HOLD' : 'AVAILABLE',
      breakdown: { ...share, returnHeldAmount: heldAmount },
      note:
        (codPending ? codNote : `Order ${order.orderId} delivered.`) +
        (heldAmount > 0 ? ` ₹${heldAmount} for returnable items is held separately.` : ''),
      idempotencyKey: `ORDER_CREDIT:${order._id}`,
    },
  ];
  if (heldAmount > 0) {
    entries.push({
      ...base,
      amount: heldAmount,
      status: 'ON_HOLD',
      holdUntil,
      returnHoldPart: true,
      note:
        `Order ${order.orderId}: ₹${heldAmount} for returnable items, held until the return window closes on ` +
        `${holdUntil.toISOString().slice(0, 10)}.` + (codPending ? ' COD cash also awaiting confirmation.' : ''),
      idempotencyKey: `ORDER_CREDIT_HELD:${order._id}`,
    });
  }

  try {
    const created = await SellerLedger.create(entries, { session, ordered: true });
    return created[0];
  } catch (err) {
    if (isDuplicateKey(err)) return null; // already credited
    throw err;
  }
};

/**
 * A rider has handed cash over to Zeebac (UPI deposit approved, settled from
 * pocket earnings, or cleared by admin). Every cash order whose money is no
 * longer in the rider's hand is now with Zeebac, so the store's credit for it
 * becomes withdrawable. Deposits are not tied to orders, so the cash the rider
 * still holds is matched to their newest orders and everything older is
 * released (oldest cash is handed in first).
 */
export const releaseCodCreditsForRider = async ({ riderId, cashInHand, adminId = null }) => {
  const Order = mongoose.model('Order');
  const held = await Order.find({
    'riderDetails.riderId': riderId,
    'financials.settlementStatus': 'ON_HOLD',
  })
    .sort({ 'riderDetails.deliveredAt': -1, createdAt: -1 })
    .select('_id orderId finalPayableAmount')
    .lean();
  let stillWithRider = r2(Math.max(0, Number(cashInHand) || 0));
  const toRelease = [];
  for (const o of held) {
    if (stillWithRider > 0) {
      stillWithRider = r2(stillWithRider - Number(o.finalPayableAmount || 0));
    } else {
      toRelease.push(String(o._id));
    }
  }
  if (!toRelease.length) return { released: [], skipped: [] };
  return releaseCodCredits({ orderIds: toRelease, adminId });
};

/**
 * Is this ledger entry still waiting on COD cash? Entries written before
 * `codPending` existed carried ON_HOLD for COD alone, so a missing flag with no
 * return-window date means COD.
 */
const isCodPending = (entry) => entry.codPending === true || (entry.codPending == null && !entry.holdUntil);

/**
 * Make an order's held credit withdrawable where nothing still holds it. Each
 * held entry is judged on its own:
 *   - COD cash not yet confirmed → stays held;
 *   - no return window on it (the non-returnable part, or a reversal of it)
 *     → released;
 *   - a return-window part → released once the window has closed and no return
 *     on the order is still open.
 * Safe to call at any time; it only ever releases.
 *
 * @returns {Promise<boolean>} whether anything was released
 */
export const releaseOrderHoldIfClear = async (orderId, { now = new Date(), session = null } = {}) => {
  const held = await withSession(SellerLedger.find({ orderId, status: 'ON_HOLD', type: { $in: ['ORDER_CREDIT', 'ORDER_REVERSAL'] } }), session).lean();
  if (!held.length) return false;
  const clear = held.filter((e) => !isCodPending(e));
  const toRelease = clear.filter((e) => !e.holdUntil).map((e) => e._id);
  const windowHeld = clear.filter((e) => e.holdUntil);

  if (windowHeld.length) {
    const until = windowHeld.reduce((latest, e) => (!latest || e.holdUntil > latest ? e.holdUntil : latest), null);
    const openReturn = await withSession(ReturnRequest.exists({ orderId, status: { $nin: TERMINAL_RETURN_STATUSES } }), session);
    if (!openReturn && until <= now) {
      // Measured again rather than trusted: the window is worked out from the
      // delivery time, and a customer must never be able to return goods the
      // seller has already been paid for.
      const Order = mongoose.model('Order');
      const order = await withSession(Order.findById(orderId), session);
      const config = order ? await withSession(RewardConfig.findOne(), session) : null;
      const stillOpen = order ? await resolveReturnHoldUntil(order, { rewardConfig: config, session, now }) : null;
      if (stillOpen && stillOpen > now) {
        await SellerLedger.updateMany(
          { _id: { $in: windowHeld.map((e) => e._id) } },
          { $set: { holdUntil: stillOpen } },
          session ? { session } : {}
        );
      } else {
        toRelease.push(...windowHeld.map((e) => e._id));
      }
    }
  }

  if (!toRelease.length) return false;
  const r = await SellerLedger.updateMany(
    { _id: { $in: toRelease }, status: 'ON_HOLD' },
    { $set: { status: 'AVAILABLE', releasedAt: now } },
    session ? { session } : {}
  );
  return r.modifiedCount > 0;
};

/** Admin confirms COD cash was collected → release on-hold credits. */
export const releaseCodCredits = async ({ orderIds, adminId, session = null }) => {
  const Order = mongoose.model('Order');
  const ids = orderIds.filter((id) => mongoose.isValidObjectId(id));
  const codeIds = orderIds.filter((id) => !mongoose.isValidObjectId(id));
  const orders = await withSession(Order.find({ $or: [{ _id: { $in: ids } }, { orderId: { $in: codeIds } }] }), session);
  const released = [];
  const skipped = [];
  for (const order of orders) {
    const pending = await withSession(
      SellerLedger.find({ orderId: order._id, type: { $in: ['ORDER_CREDIT', 'ORDER_REVERSAL'] }, status: 'ON_HOLD' }),
      session
    ).lean();
    const codHeld = pending.filter(isCodPending);
    if (codHeld.length > 0) {
      await SellerLedger.updateMany(
        { _id: { $in: codHeld.map((e) => e._id) } },
        { $set: { codPending: false } },
        { session }
      );
      if (order.financials.settlementStatus === 'ON_HOLD') order.financials.settlementStatus = 'CREDITED';
      order.financials.codConfirmedAt = new Date();
      order.financials.codConfirmedBy = adminId;
      await order.save({ session });
      // The cash is in; the credit is withdrawable now unless the return
      // window (or an open return) still holds it.
      await releaseOrderHoldIfClear(order._id, { session });
      const stillHeld = await withSession(
        SellerLedger.find({ orderId: order._id, status: 'ON_HOLD', type: { $in: ['ORDER_CREDIT', 'ORDER_REVERSAL'] } }),
        session
      ).lean();
      const heldAmount = r2(stillHeld.reduce((sum, e) => sum + e.amount, 0));
      released.push({
        orderId: order.orderId,
        vendorId: order.vendorId,
        amount: order.financials.sellerPayable,
        // What became withdrawable now, and what the return window still holds.
        availableNow: r2(Number(order.financials.sellerPayable || 0) - heldAmount),
        heldAmount,
        heldUntil: heldAmount > 0 ? order.financials.returnHoldUntil || null : null,
      });
    } else {
      skipped.push({ orderId: order.orderId, reason: `settlement is ${order.financials?.settlementStatus || 'PENDING'}` });
    }
  }
  const found = new Set(orders.flatMap((o) => [String(o._id), o.orderId]));
  for (const id of orderIds) if (!found.has(String(id))) skipped.push({ orderId: id, reason: 'not found' });
  return { released, skipped };
};

/**
 * Claw back (part of) a seller's credit after a refund. Idempotent per key.
 *
 * Taken from the held return-window part first — that is what it is held for —
 * and only then from the rest. Each reversal names the credit entry it comes out
 * of and copies its hold, so it nets out of that entry and is released with it.
 */
export const reverseOrderCredit = async ({ order, amount, reason, idempotencyKey, actorId, session = null }) => {
  const credits = await withSession(SellerLedger.find({ orderId: order._id, type: 'ORDER_CREDIT' }).sort({ createdAt: 1 }), session).lean();
  if (!credits.length) return null; // nothing credited yet → nothing to reverse
  if (await withSession(SellerLedger.exists({ idempotencyKey }), session)) return null;

  const reversals = await withSession(SellerLedger.find({ orderId: order._id, type: 'ORDER_REVERSAL' }), session).lean();
  const main = credits.find((c) => !c.returnHoldPart) || credits[0];
  const remainingOf = (credit) =>
    r2(
      credit.amount +
        reversals
          // Reversals written before entries were split all belong to the one credit.
          .filter((rv) => (rv.creditEntryId ? String(rv.creditEntryId) === String(credit._id) : credit === main))
          .reduce((s, rv) => s + rv.amount, 0)
    );
  const ordered = [...credits.filter((c) => c.returnHoldPart), ...credits.filter((c) => !c.returnHoldPart)];
  const totalRemaining = r2(ordered.reduce((s, c) => s + Math.max(0, remainingOf(c)), 0));
  let left = r2(Math.min(Math.max(0, Number(amount) || 0), totalRemaining));
  if (left <= 0) return null;

  const rows = [];
  for (const credit of ordered) {
    if (left <= 0) break;
    const take = r2(Math.min(left, Math.max(0, remainingOf(credit))));
    if (take <= 0) continue;
    rows.push({
      vendorId: order.vendorId,
      type: 'ORDER_REVERSAL',
      amount: -take,
      // A reversal of a held credit stays held, for the same reasons, so it
      // nets out of the held amount and is released with it.
      status: credit.status,
      codPending: credit.codPending,
      holdUntil: credit.holdUntil,
      creditEntryId: credit._id,
      orderId: order._id,
      orderCode: order.orderId,
      paymentMode: credit.paymentMode,
      note: reason,
      idempotencyKey: rows.length === 0 ? idempotencyKey : `${idempotencyKey}:${rows.length + 1}`,
      createdBy: actorId,
    });
    left = r2(left - take);
  }
  if (!rows.length) return null;

  try {
    await lockVendor(order.vendorId, session);
    const created = await SellerLedger.create(rows, { session, ordered: true });
    const reversed = r2(rows.reduce((s, row) => s - row.amount, 0));
    if (reversed >= totalRemaining) order.financials.settlementStatus = 'REVERSED';
    return created[0];
  } catch (err) {
    if (isDuplicateKey(err)) return null;
    throw err;
  }
};

export const getSellerBalance = async (vendorId, session = null) => {
  const vid = new mongoose.Types.ObjectId(String(vendorId));
  const [agg] = await SellerLedger.aggregate([
    { $match: { vendorId: vid } },
    {
      $group: {
        _id: null,
        available: { $sum: { $cond: [{ $eq: ['$status', 'AVAILABLE'] }, '$amount', 0] } },
        onHold: { $sum: { $cond: [{ $eq: ['$status', 'ON_HOLD'] }, '$amount', 0] } },
        totalCredited: { $sum: { $cond: [{ $eq: ['$type', 'ORDER_CREDIT'] }, '$amount', 0] } },
        totalReversed: { $sum: { $cond: [{ $eq: ['$type', 'ORDER_REVERSAL'] }, '$amount', 0] } },
        totalPaidOut: { $sum: { $cond: [{ $in: ['$type', ['PAYOUT', 'PAYOUT_REVERSAL']] }, '$amount', 0] } },
        totalAdjustments: { $sum: { $cond: [{ $eq: ['$type', 'ADJUSTMENT'] }, '$amount', 0] } },
      },
    },
  ]).session(session || null);
  const openRequests = await withSession(
    SellerPayoutRequest.find({ vendorId: vid, status: { $in: ['REQUESTED', 'PARTIALLY_PAID'] } }).select('requestedAmount paidAmount'),
    session
  );
  const reserved = r2(openRequests.reduce((s, q) => s + (q.requestedAmount - q.paidAmount), 0));
  const available = r2(agg?.available || 0);
  return {
    available,
    onHold: r2(agg?.onHold || 0),
    reservedForRequests: reserved,
    withdrawable: Math.max(0, r2(available - reserved)),
    totalCredited: r2(agg?.totalCredited || 0),
    totalReversed: r2(-(agg?.totalReversed || 0)),
    totalPaidOut: r2(-(agg?.totalPaidOut || 0)),
    totalAdjustments: r2(agg?.totalAdjustments || 0),
  };
};

/**
 * Admin records a (possibly partial) payout to a seller.
 * Against a request: amount ≤ request's unpaid amount and ≤ available balance.
 * Without a request: amount ≤ withdrawable balance (so it can't eat money reserved for requests).
 */
export const recordSellerPayout = async ({ vendorId, amount, method, utr, requestId, note, adminId, adminRole, idempotencyKey }) => {
  const amt = r2(amount);
  if (!(amt > 0)) throw new SettlementError('Payout amount must be greater than 0', 'INVALID_AMOUNT');
  const cleanUtr = typeof utr === 'string' && utr.trim() ? utr.trim().slice(0, 60) : undefined;
  const key = idempotencyKey ? `PAYOUT:${idempotencyKey}` : cleanUtr ? `PAYOUT_UTR:${cleanUtr}` : null;
  if (!key) throw new SettlementError('Provide a UTR / reference number for the payout', 'REFERENCE_REQUIRED');

  const existing = await SellerLedger.findOne({ idempotencyKey: key });
  if (existing) {
    if (String(existing.vendorId) !== String(vendorId) || r2(-existing.amount) !== amt) {
      throw new SettlementError('This UTR / reference has already been used for a different payout', 'DUPLICATE_PAYOUT', 409);
    }
    return { entry: existing, duplicate: true };
  }

  return runInTransaction(async (session) => {
    await lockVendor(vendorId, session);
    const balance = await getSellerBalance(vendorId, session);
    let request = null;
    if (requestId) {
      request = await withSession(SellerPayoutRequest.findOne({ _id: requestId, vendorId }), session);
      if (!request) throw new SettlementError('Payout request not found', 'REQUEST_NOT_FOUND', 404);
      if (!['REQUESTED', 'PARTIALLY_PAID'].includes(request.status)) throw new SettlementError(`Request is already ${request.status}`, 'REQUEST_CLOSED');
      const unpaid = r2(request.requestedAmount - request.paidAmount);
      if (amt > unpaid) throw new SettlementError(`Amount exceeds the unpaid request amount (₹${unpaid})`, 'EXCEEDS_REQUEST');
      if (amt > balance.available) throw new SettlementError(`Amount exceeds seller's available balance (₹${balance.available})`, 'EXCEEDS_BALANCE');
    } else if (amt > balance.withdrawable) {
      throw new SettlementError(`Amount exceeds seller's withdrawable balance (₹${balance.withdrawable})`, 'EXCEEDS_BALANCE');
    }

    let entry;
    try {
      [entry] = await SellerLedger.create(
        [
          {
            vendorId,
            type: 'PAYOUT',
            amount: -amt,
            status: 'AVAILABLE',
            payoutRequestId: request?._id,
            payout: { method: method || 'BANK_TRANSFER', utr: cleanUtr },
            note: note || (request ? `Payout against request ${request.requestId}` : 'Direct settlement by admin'),
            idempotencyKey: key,
            createdBy: adminId,
            createdByRole: adminRole,
          },
        ],
        { session }
      );
    } catch (err) {
      if (isDuplicateKey(err)) throw new SettlementError('This UTR / reference has already been used for a payout', 'DUPLICATE_PAYOUT', 409);
      throw err;
    }

    if (request) {
      request.paidAmount = r2(request.paidAmount + amt);
      request.payments.push({ ledgerEntryId: entry._id, amount: amt, method: method || 'BANK_TRANSFER', utr: cleanUtr, paidAt: new Date(), paidBy: adminId });
      request.status = request.paidAmount >= request.requestedAmount ? 'PAID' : 'PARTIALLY_PAID';
      if (request.status === 'PAID') {
        request.resolvedAt = new Date();
        request.resolvedBy = adminId;
      }
      await request.save({ session });
    }
    return { entry, request, duplicate: false };
  });
};

/**
 * Pays one unpaid extra-order charge out of the seller's sales money (the
 * settlement balance admin owes them) instead of the wallet. Flips the charge
 * PENDING → DEDUCTED and books a matching negative ledger entry in the same
 * transaction, so it can never be taken twice. Returns false if the
 * withdrawable sales balance can't cover it.
 */
export const chargeUsageFromSales = async (usage, session) => {
  const OrderUsage = mongoose.model('OrderUsage');
  await lockVendor(usage.vendorId, session);
  const balance = await getSellerBalance(usage.vendorId, session);
  const amount = r2(usage.chargeAmount);
  if (!(amount > 0) || balance.withdrawable < amount) return false;
  const flipped = await OrderUsage.findOneAndUpdate(
    { _id: usage._id, chargeStatus: 'PENDING', status: 'COUNTED' },
    { $set: { chargeStatus: 'DEDUCTED', chargedAt: new Date() } },
    { session, new: true }
  );
  if (!flipped) return false;
  await SellerLedger.create(
    [
      {
        vendorId: usage.vendorId,
        type: 'ADJUSTMENT',
        amount: -amount,
        status: 'AVAILABLE',
        orderId: usage.orderId,
        orderCode: usage.orderCode,
        note: `Extra order charge for Order ${usage.orderCode} paid from sales balance`,
        idempotencyKey: `EXTRA_ORDER_FEE:${usage._id}`,
      },
    ],
    { session }
  );
  usage.chargeStatus = 'DEDUCTED';
  return true;
};

export const writeAudit = async (req, { action, entityType, entityId, vendorId, amount, before, after, meta }) => {
  try {
    await AdminAuditLog.create({
      adminId: mongoose.isValidObjectId(req?.user?.id) ? req.user.id : undefined,
      adminRole: req?.user?.role,
      action,
      entityType,
      entityId: entityId != null ? String(entityId) : undefined,
      vendorId,
      amount,
      before,
      after,
      meta,
      ip: req?.ip,
    });
  } catch (err) {
    logger.error(`[Audit] Failed to write audit log for ${action}: ${err.message}`);
  }
};
