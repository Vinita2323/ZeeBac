/**
 * Returns: customer raises → seller/admin reviews → the item gets back to the
 * seller → refund → completed.
 *
 * How it gets back is the CUSTOMER's choice, made when they raise the return:
 *   RIDER    → "get it picked up from home". They pay admin's return pickup fee
 *              through Razorpay up front; once it is paid the seller can approve
 *              and assign a rider, who collects with OTP at both ends.
 *   IN_STORE → "return at store". Free. They carry the item to the shop and read
 *              out their return code at the counter; the seller books it in.
 * The mode and the fee are frozen onto the request when it is raised, so a later
 * change to the admin fee cannot alter a return that is already moving. Home
 * pickup is withdrawn altogether when the order was paid straight to the seller,
 * or when the refund would not exceed the pickup fee (returnPolicy.util.js).
 *
 * The rider's verdict at the customer's door is what decides a home pickup. They
 * hold the real item against the photos the customer uploaded:
 *   SAME     → verified and received. The return is accepted and the refund runs
 *              there and then. The parcel still goes to the shop, but the seller
 *              gets no say over the money afterwards — there is no post-receipt
 *              rejection anywhere in this file.
 *   NOT_SAME → nothing is collected. The customer is charged no pickup fee and
 *              gets no refund, the reason is recorded, and admin pays the rider
 *              the configured failed-pickup fee for the trip they made.
 *
 * Neither the platform fee nor a performed pickup fee is ever refunded. The
 * pickup fee IS returned when nobody ever collected the item.
 *
 * Money rule (client decision, 14 Dec 2026): whoever held the customer's money
 * refunds it. An online payment was captured by admin through Razorpay, so
 * admin refunds to source. COD cash sat in the seller's till, so the customer's
 * wallet is credited and the seller's ledger is debited by the same amount.
 * Money paid straight to the seller — their own UPI, or cash at their counter —
 * never reached ZeeBac, so they refund it in person and we record it: no wallet
 * credit, no admin-funded refund, no ledger reversal (there was no credit to
 * reverse). See recordSellerDirectRefund below.
 */
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import mongoose from 'mongoose';
import Vendor from '../models/Vendor.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import ReturnRequest, { RETURN_STATUS_FLOW, TERMINAL_RETURN_STATUSES } from '../models/ReturnRequest.js';
import RewardConfig from '../models/RewardConfig.js';
import { r2 } from '../utils/orderPricing.util.js';
import { toPaise } from '../utils/orderPayment.util.js';
import {
  evaluateOrderReturnEligibility,
  computeRefundForItems,
  resolveRefundBearer,
  orderDeliveredAt,
  resolveReturnPickupFee,
  resolveFailedReturnRiderPayment,
  resolveRiderReturnEarning,
  isSellerDirectPayment,
  returnPickupOptions,
  riderPickupBlockedReason,
  normalizeReturnPickupMode,
  buildReturnLocation,
  normalizeRefundPayoutDestination,
} from '../utils/returnPolicy.util.js';
import { creditWallet, debitWallet, debitVendorCashbackCoins } from '../utils/wallet.util.js';
import { runInTransaction, reverseOrderCredit, releaseOrderHoldIfClear } from '../utils/sellerSettlement.util.js';
import { createRazorpayCheckoutOrder } from '../utils/orderPayment.util.js';
import { getRazorpayInstance, verifyRazorpaySignature } from '../utils/razorpay.util.js';
import { notifyRider } from '../utils/riderNotify.util.js';
import { sendNotification } from '../services/notification.service.js';
import { notifyAdmins } from '../utils/adminNotification.js';
import { adjustProductStock } from '../utils/variantStock.util.js';
import logger from '../utils/logger.js';

/** Tell the store about a new return request: push + bell + live socket. */
const notifySellerOfReturn = async (doc) => {
  if (!doc?.vendorId) return;
  const vendor = await Vendor.findById(doc.vendorId).select('fcmTokens').lean();
  if (!vendor) return;
  const itemCount = (doc.items || []).reduce((n, it) => n + (Number(it.quantity) || 0), 0);
  const what = itemCount > 0 ? `${itemCount} item${itemCount === 1 ? '' : 's'}` : 'items';
  await sendNotification({
    recipientId: doc.vendorId,
    recipientType: 'vendor',
    fcmTokens: vendor.fcmTokens || [],
    type: 'RETURN_REQUEST',
    icon: 'assignment_return',
    title: '↩️ New return request',
    message:
      `${doc.customerName || 'A customer'} wants to return ${what}` +
      ` from order #${doc.orderCode} (${doc.pickupMode === 'RIDER' ? 'home pickup' : 'store drop-off'}).` +
      ' Review it on your Returns page.',
    referenceId: doc._id,
    referenceType: 'ReturnRequest',
    url: '/vendor/returns',
    data: { returnId: String(doc.returnId), orderId: String(doc.orderCode), recipientType: 'vendor' },
  });
};

const otp = () => String(Math.floor(1000 + Math.random() * 9000));

const fail = (res, status, message, code) =>
  res.status(status).json({ success: false, ...(code ? { code } : {}), message });

/**
 * The order line a returned item came from. Two options of one product are two
 * lines with the same productId, so the option has to match as well.
 */
const returnedLineIndex = (order, line) => {
  const items = order.items || [];
  const sameProduct = (i) => String(i.productId) === String(line.productId);
  const exact = items.findIndex((i) => sameProduct(i) && (i.variant || '') === (line.variant || ''));
  return exact >= 0 ? exact : items.findIndex(sameProduct);
};

/** Append a timeline entry and move the request to `status`, enforcing the flow. */
const transition = (doc, status, { by, byId, note } = {}) => {
  const allowed = RETURN_STATUS_FLOW[doc.status] || [];
  if (status !== doc.status && !allowed.includes(status)) {
    const err = new Error(`A return at ${doc.status} cannot move to ${status}`);
    err.status = 400;
    err.code = 'INVALID_RETURN_TRANSITION';
    throw err;
  }
  doc.status = status;
  doc.timeline.push({ status, at: new Date(), by, byId, note });
};

const syncOrderSummary = async (returnDoc, session = null) => {
  const active = !TERMINAL_RETURN_STATUSES.includes(returnDoc.status);
  await Order.updateOne(
    { _id: returnDoc.orderId },
    {
      $set: {
        'returnSummary.hasReturn': true,
        'returnSummary.activeReturnId': active ? returnDoc._id : null,
        'returnSummary.lastStatus': returnDoc.status,
        'returnSummary.updatedAt': new Date(),
        ...(returnDoc.status === 'COMPLETED'
          ? { 'returnSummary.returnedAmount': r2(returnDoc.refund.totalAmount) }
          : {}),
      },
    },
    session ? { session } : {}
  );
};

/**
 * Settle the home-pickup fee when a return closes without completing.
 *
 * The customer bought a collection. If a rider actually collected, the service
 * was performed and the fee stands, however the return then turned out. If the
 * item was never collected — rejected on review, withdrawn, or turned away by
 * the rider as NOT_SAME — they paid for nothing, so the fee goes back to their
 * wallet. A charge still sitting unpaid is written off rather than chased: a
 * pickup that never happened is never billed.
 */
const refundPickupFeeIfNotCollected = async (doc, { by, byId } = {}) => {
  if (doc.pickupMode !== 'RIDER') return;
  const collected = (doc.timeline || []).some((t) => ['PICKED_UP', 'HANDED_TO_SELLER'].includes(t.status));
  if (collected) return;

  // Nothing was collected, so nothing is owed. An outstanding charge is dropped.
  if (['PENDING', 'FAILED'].includes(doc.pickupFee?.status)) {
    doc.pickupFee.status = 'WAIVED';
    doc.timeline.push({
      status: doc.status,
      at: new Date(),
      by: by || 'SYSTEM',
      byId,
      note: 'Pickup charge waived — nothing was collected, so nothing is owed',
    });
    return;
  }
  if (doc.pickupFee?.status !== 'PAID') return;

  const amount = r2(doc.pickupFee.amount || 0);
  if (amount <= 0) return;

  const customer = await User.findById(doc.customerId).select('zeebacId');
  await creditWallet({
    ownerId: doc.customerId,
    ownerType: 'User',
    ownerZeebacId: customer?.zeebacId,
    amount,
    category: 'refund',
    description: `Refund of the ₹${amount} pickup charge — ${doc.returnId} was closed before collection`,
    referenceId: doc._id,
    referenceType: 'ReturnRequest',
  });

  doc.pickupFee.status = 'REFUNDED';
  doc.pickupFee.refundedAt = new Date();
  doc.pickupFee.refundedAmount = amount;
  doc.timeline.push({
    status: doc.status,
    at: new Date(),
    by: by || 'SYSTEM',
    byId,
    note: `Pickup charge of ₹${amount} refunded — nothing was collected`,
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOMER
// ─────────────────────────────────────────────────────────────────────────────

/** What, if anything, can still be returned from this order. */
export const getOrderReturnEligibility = async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId, customerId: req.user.id });
    if (!order) return fail(res, 404, 'Order not found');

    const ids = (order.items || []).map((i) => i.productId).filter(Boolean);
    const products = await Product.find({ _id: { $in: ids } }).select('returnPolicy name image');
    const map = new Map(products.map((p) => [String(p._id), p]));
    const rewardConfig = await RewardConfig.findOne();

    const result = evaluateOrderReturnEligibility({ order, products: map, rewardConfig });
    const existing = await ReturnRequest.find({ orderId: order._id })
      .select('returnId status items refund pickupMode createdAt')
      .sort({ createdAt: -1 });

    // Both ways of sending it back, with what each costs, so the pickup fee is on
    // screen before the customer commits to anything. The shop address goes with
    // it either way — they need it to judge whether a free drop-off suits them.
    const vendor = await Vendor.findById(order.vendorId).select('storeName address location phone');

    // The most the customer could get back: every returnable line, in full. If
    // even that does not beat the pickup fee, home pickup is off for this order
    // whatever they end up selecting, so the screen can say so straight away.
    const maxRefund = computeRefundForItems({
      order,
      requested: result.lines
        .filter((l) => l.returnable)
        .map((l) => ({ index: l.index, quantity: l.availableQuantity })),
      rewardConfig,
    });

    // Per-unit cash value of each line, so the screen can re-apply the
    // "refund must beat the pickup fee" rule live as items are ticked, instead
    // of offering a pickup the create endpoint would then refuse.
    const unitRefunds = {};
    for (const line of maxRefund.lines) {
      const key = String(line.productId || '');
      if (line.quantity > 0) {
        unitRefunds[key] = r2((line.lineRefund + line.taxRefund) / line.quantity);
      }
    }

    res.json({
      success: true,
      data: {
        ...result,
        lines: result.lines.map((l) => ({ ...l, unitRefund: unitRefunds[String(l.productId)] ?? 0 })),
        pickupOptions: returnPickupOptions(rewardConfig, {
          order,
          estimatedRefund: maxRefund.totalAmount,
        }),
        pickupFee: resolveReturnPickupFee(rewardConfig),
        // The customer paid the store directly, so the store refunds them there.
        sellerDirectRefund: isSellerDirectPayment(order),
        maxRefundEstimate: maxRefund.totalAmount,
        // The store's phone number is not shown to customers.
        returnLocation: { ...buildReturnLocation(order, vendor), phone: undefined },
        // Never refunded; surfaced so the UI can say so up front.
        platformFeeRetained: r2(order.platformFee || 0),
        existingReturns: existing,
      },
    });
  } catch (error) {
    logger.error(`getOrderReturnEligibility error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/** Upload 1–3 return item proof images (Cloudinary via multer middleware). */
export const uploadReturnProofImages = async (req, res) => {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return fail(res, 400, 'Please upload at least 1 proof image', 'RETURN_PROOF_REQUIRED');
    }
    if (files.length > 3) {
      return fail(res, 400, 'You can upload up to 3 proof images', 'TOO_MANY_PROOF_IMAGES');
    }
    const urls = files
      .map((f) => {
        if (f.url) return f.url;
        if (f.filename?.startsWith('http')) return f.filename;
        if (f.path) {
          const clean = String(f.path).replace(/\\/g, '/');
          return clean.startsWith('/') ? clean : `/${clean}`;
        }
        return f.filename ? `/uploads/temp/${f.filename}` : '';
      })
      .filter(Boolean);

    if (urls.length === 0) {
      return fail(res, 500, 'Failed to obtain proof image URLs');
    }
    return res.json({ success: true, data: { urls } });
  } catch (error) {
    logger.error(`uploadReturnProofImages error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to upload proof images' });
  }
};

/** Raise a return for one or more delivered lines. */
export const createReturnRequest = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { items = [], reason, reasonNote = '', images, payoutDestination, pickupMode: modeInput } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) return fail(res, 400, 'Select at least one item to return');
    if (!reason) return fail(res, 400, 'Select a reason for the return');

    const cleanImages = Array.isArray(images)
      ? images.map((u) => String(u || '').trim()).filter(Boolean)
      : [];
    if (images !== undefined && cleanImages.length === 0) {
      return fail(res, 400, 'Upload at least 1 proof image of the return item', 'RETURN_PROOF_REQUIRED');
    }
    if (cleanImages.length > 3) {
      return fail(res, 400, 'You can upload up to 3 proof images', 'TOO_MANY_PROOF_IMAGES');
    }
    // Never defaulted: a wrong guess here either charges someone a pickup fee
    // they did not ask for, or sends them to a shop when they wanted collection.
    const pickupMode = normalizeReturnPickupMode(modeInput);
    if (!pickupMode) {
      return fail(res, 400, 'Choose how to return it: home pickup or at the store', 'RETURN_PICKUP_MODE_REQUIRED');
    }

    const order = await Order.findOne({ orderId, customerId: req.user.id });
    if (!order) return fail(res, 404, 'Order not found');

    // One open return per order keeps pickup and refund accounting unambiguous.
    const open = await ReturnRequest.findOne({
      orderId: order._id,
      status: { $nin: TERMINAL_RETURN_STATUSES },
    });
    if (open) {
      return fail(res, 409, `Return ${open.returnId} is already in progress for this order`, 'RETURN_IN_PROGRESS');
    }

    const ids = (order.items || []).map((i) => i.productId).filter(Boolean);
    const products = await Product.find({ _id: { $in: ids } }).select('returnPolicy');
    const map = new Map(products.map((p) => [String(p._id), p]));
    const rewardConfig = await RewardConfig.findOne();

    const eligibility = evaluateOrderReturnEligibility({ order, products: map, rewardConfig });
    if (!eligibility.eligible) return fail(res, 400, eligibility.reason, 'RETURN_NOT_ELIGIBLE');

    // Every requested line must itself be returnable and within its own window.
    const requested = [];
    for (const row of items) {
      const index = Number(row.index);
      const line = eligibility.lines.find((l) => l.index === index);
      if (!line) return fail(res, 400, 'That item is not part of this order');
      if (!line.returnable) return fail(res, 400, `${line.name}: ${line.reason}`, 'LINE_NOT_RETURNABLE');
      const quantity = Math.min(Number(row.quantity) || 0, line.availableQuantity);
      if (quantity <= 0) return fail(res, 400, `Choose how many of ${line.name} to return`);
      requested.push({ index, quantity });
    }

    const refund = computeRefundForItems({ order, requested, rewardConfig });
    if (refund.lines.length === 0) return fail(res, 400, 'Nothing to return');
    const bearer = resolveRefundBearer(order);

    // Authoritative check on the two rules that withdraw home pickup: money that
    // went straight to the seller, and a refund the pickup fee would swallow.
    // The screen applies the same rules, but it works from an estimate — this is
    // the one that counts, measured against what they actually chose.
    if (pickupMode === 'RIDER') {
      const blocked = riderPickupBlockedReason({
        rewardConfig,
        order,
        estimatedRefund: refund.totalAmount,
      });
      if (blocked) {
        return fail(res, 400, `${blocked} Please choose a store drop-off.`, 'RIDER_PICKUP_UNAVAILABLE');
      }
    }

    // Admin pays every refund by hand, so the customer says where up front.
    const payout = normalizeRefundPayoutDestination(payoutDestination);
    if (!payout.ok) return fail(res, 400, payout.message, 'REFUND_DETAILS_REQUIRED');

    const vendor = await Vendor.findById(order.vendorId).select('storeName address location phone');
    // Frozen from the admin setting as it stands right now.
    const pickupFeeAmount = pickupMode === 'RIDER' ? resolveReturnPickupFee(rewardConfig) : 0;
    const customer = await User.findById(req.user.id).select('name phone');

    const doc = await ReturnRequest.create({
      orderId: order._id,
      orderCode: order.orderId,
      customerId: order.customerId,
      customerName: customer?.name || order.customerName,
      customerPhone: customer?.phone || order.customerPhone,
      vendorId: order.vendorId,
      storeName: vendor?.storeName || '',
      items: refund.lines,
      reason,
      reasonNote: String(reasonNote).slice(0, 500),
      images: cleanImages.slice(0, 3),
      status: 'REQUESTED',
      // Frozen now: a later change to the admin fee must not touch this one.
      pickupMode,
      pickupFee: {
        amount: pickupFeeAmount,
        // A home pickup is not actioned until the customer has paid for it.
        status: pickupFeeAmount > 0 ? 'PENDING' : 'NOT_APPLICABLE',
      },
      // Kept for both modes: an in-store customer needs the address, and a home
      // pickup can still be switched to a drop-off if they abandon the payment.
      returnLocation: buildReturnLocation(order, vendor),
      refund: {
        itemsAmount: refund.itemsAmount,
        taxAmount: refund.taxAmount,
        deliveryRefund: refund.deliveryRefund,
        platformFeeRetained: refund.platformFeeRetained,
        totalAmount: refund.totalAmount,
        pointsReversal: refund.pointsReversal,
        pointsRefund: refund.pointsRefund,
        // Admin refunds everything ZeeBac collected; only money paid straight
        // to the store is handed back by the store itself.
        bearer: bearer.method === 'SELLER_DIRECT' ? 'SELLER' : 'ADMIN',
        method: bearer.method === 'SELLER_DIRECT' ? 'SELLER_DIRECT' : payout.value.type,
        status: 'PENDING',
      },
      // Where the customer wants the money. Admin pays it there by hand (or to
      // their wallet, if admin chooses).
      payoutDestination: payout.value,
      deliveredAt: orderDeliveredAt(order),
      windowExpiresAt: eligibility.windowExpiresAt,
      timeline: [{ status: 'REQUESTED', at: new Date(), by: 'CUSTOMER', byId: req.user.id, note: reasonNote }],
    });

    await syncOrderSummary(doc);

    // Admins review returns and assign pickup riders, so they hear about every
    // new request (as a push and in the admin bell). Never blocks the request.
    notifyAdmins(
      'RETURN_REQUEST',
      '↩️ New Return Request',
      `Return ${doc.returnId} requested for order ${order.orderId || order._id}` +
        ` (${pickupMode === 'RIDER' ? 'home pickup' : 'store drop-off'}). Reason: ${reasonNote || doc.reason || 'not given'}.`,
      { referenceId: doc._id, referenceType: 'ReturnRequest', url: '/admin/returns', data: { returnId: doc.returnId } }
    ).catch((e) => logger.error(`notifyAdmins (return request) failed: ${e.message}`));

    // The seller reviews it too (approve / reject on their Returns page), so
    // they get a push and a bell entry. Never blocks the request.
    notifySellerOfReturn(doc).catch((e) => logger.error(`notify seller (return request) failed: ${e.message}`));

    // Home pickup is chargeable, so the app needs a checkout to open straight
    // away. The request sits at REQUESTED, invisible to the seller, until paid.
    let pickupFeeCheckout = null;
    if (pickupFeeAmount > 0) {
      try {
        const rzpOrder = await createRazorpayCheckoutOrder({
          orderId: doc.returnId,
          amount: pickupFeeAmount,
          vendorId: order.vendorId,
          customerId: order.customerId,
        });
        doc.pickupFee.razorpayOrderId = rzpOrder.id;
        await doc.save();
        pickupFeeCheckout = {
          razorpayOrderId: rzpOrder.id,
          amount: pickupFeeAmount,
          currency: 'INR',
          keyId: process.env.RAZORPAY_KEY_ID,
        };
      } catch (err) {
        // The return itself is valid; only the checkout failed. Let the customer
        // retry payment, or switch to a free store drop-off, rather than losing it.
        logger.error(`return pickup fee checkout failed for ${doc.returnId}: ${err.message}`);
      }
    }

    res.status(201).json({
      success: true,
      message:
        pickupFeeAmount > 0
          ? `Return request submitted. Once approved by the store or admin, pay the ₹${pickupFeeAmount} pickup charge for rider collection.`
          : 'Return request submitted. Bring the item to the store once it is approved.',
      data: doc,
      pickupFeeCheckout,
    });
  } catch (error) {
    logger.error(`createReturnRequest error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

const sanitizeReturnForCustomer = (ret) => {
  const r = ret?.toObject ? ret.toObject() : { ...ret };
  if (r.returnLocation) {
    r.returnLocation = { ...r.returnLocation };
    delete r.returnLocation.phone;
  }
  if (r.pickup) {
    r.pickup = { ...r.pickup };
    delete r.pickup.sellerOtp;
    if (r.pickupMode === 'RIDER' && r.status !== 'RIDER_ASSIGNED') {
      delete r.pickup.customerOtp;
    }
  }
  return r;
};

export const getMyReturns = async (req, res) => {
  try {
    const rows = await ReturnRequest.find({ customerId: req.user.id }).sort({ createdAt: -1 }).limit(100);
    res.json({ success: true, data: rows.map(sanitizeReturnForCustomer) });
  } catch (error) {
    logger.error(`getMyReturns error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getReturnById = async (req, res) => {
  try {
    const query = { returnId: req.params.returnId };
    const isCustomer = ['customer', 'user'].includes(req.user.role);
    if (isCustomer) query.customerId = req.user.id;
    if (req.user.role === 'vendor') query.vendorId = req.user.id;
    const doc = await ReturnRequest.findOne(query);
    if (!doc) return fail(res, 404, 'Return request not found');
    res.json({ success: true, data: isCustomer ? sanitizeReturnForCustomer(doc) : doc });
  } catch (error) {
    logger.error(`getReturnById error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getReturnPickupFeeCheckout = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, customerId: req.user.id });
    if (!doc) return fail(res, 404, 'Return request not found');
    if (doc.pickupMode !== 'RIDER' || Number(doc.pickupFee?.amount || 0) <= 0) {
      return fail(res, 400, 'This return has no home pickup fee', 'NO_PICKUP_FEE');
    }
    if (doc.pickupFee?.status === 'PAID') {
      return fail(res, 400, 'Pickup fee is already paid', 'ALREADY_PAID');
    }

    let rzpOrderId = doc.pickupFee?.razorpayOrderId;
    if (!rzpOrderId) {
      const rzpOrder = await createRazorpayCheckoutOrder({
        orderId: doc.returnId,
        amount: doc.pickupFee.amount,
        vendorId: doc.vendorId,
        customerId: doc.customerId,
      });
      rzpOrderId = rzpOrder.id;
      doc.pickupFee.razorpayOrderId = rzpOrderId;
      await doc.save();
    }

    res.json({
      success: true,
      data: {
        returnId: doc.returnId,
        razorpayOrderId: rzpOrderId,
        amount: doc.pickupFee.amount,
        currency: 'INR',
        keyId: process.env.RAZORPAY_KEY_ID,
      },
    });
  } catch (error) {
    logger.error(`getReturnPickupFeeCheckout error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/** Customer withdraws a return before the rider collects it. */
export const cancelReturnRequest = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, customerId: req.user.id });
    if (!doc) return fail(res, 404, 'Return request not found');
    if (['PICKED_UP', 'HANDED_TO_SELLER', 'QUALITY_CHECKED', 'REFUND_INITIATED', 'COMPLETED'].includes(doc.status)) {
      return fail(res, 400, 'This return has already been collected and can no longer be cancelled');
    }
    transition(doc, 'CANCELLED', { by: 'CUSTOMER', byId: req.user.id, note: req.body?.reason });
    await refundPickupFeeIfNotCollected(doc, { by: 'CUSTOMER', byId: req.user.id });
    await doc.save();
    await syncOrderSummary(doc);
    res.json({ success: true, message: 'Return request cancelled', data: doc });
  } catch (error) {
    logger.error(`cancelReturnRequest error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/** True once a home pickup has actually been paid for. */
const pickupFeeSettled = (doc) => doc.pickupMode !== 'RIDER' || doc.pickupFee?.status === 'PAID';

/**
 * Confirm the customer's payment of the home-pickup fee.
 *
 * Mirrors order payment verification: the signature is checked, then the payment
 * is re-fetched from Razorpay rather than trusting any amount the client sends,
 * and the amount must cover the fee frozen onto this request.
 */
export const verifyReturnPickupFee = async (req, res) => {
  try {
    const {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: signature,
    } = req.body || {};
    if (!rzpOrderId || !rzpPaymentId || !signature) {
      return fail(res, 400, 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required');
    }

    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, customerId: req.user.id });
    if (!doc) return fail(res, 404, 'Return request not found');
    if (doc.pickupMode !== 'RIDER') return fail(res, 400, 'This return has no pickup charge', 'NO_PICKUP_FEE');
    if (doc.pickupFee.status === 'PAID') {
      return res.json({ success: true, message: 'Pickup charge already paid', data: doc });
    }
    if (doc.pickupFee.razorpayOrderId !== rzpOrderId) {
      return fail(res, 400, 'That payment does not belong to this return', 'ORDER_MISMATCH');
    }
    if (!verifyRazorpaySignature(rzpOrderId, rzpPaymentId, signature)) {
      return fail(res, 400, 'Payment signature verification failed', 'INVALID_SIGNATURE');
    }

    const rzp = getRazorpayInstance();
    let payment = await rzp.payments.fetch(rzpPaymentId);
    if (payment.order_id !== rzpOrderId) {
      return fail(res, 400, 'That payment does not belong to this return', 'ORDER_MISMATCH');
    }
    if (payment.status === 'authorized') {
      payment = await rzp.payments.capture(rzpPaymentId, payment.amount, payment.currency || 'INR');
    }
    if (payment.status !== 'captured') {
      doc.pickupFee.status = 'FAILED';
      await doc.save();
      return fail(res, 400, 'That payment has not been captured', 'PAYMENT_NOT_APPLIED');
    }
    // Paise, from Razorpay — never the client's number.
    if (Number(payment.amount) < toPaise(doc.pickupFee.amount)) {
      return fail(res, 400, 'The payment does not cover the pickup charge', 'AMOUNT_MISMATCH');
    }

    doc.pickupFee.status = 'PAID';
    doc.pickupFee.razorpayPaymentId = rzpPaymentId;
    doc.pickupFee.paidAt = new Date();
    doc.timeline.push({
      status: doc.status,
      at: new Date(),
      by: 'CUSTOMER',
      byId: req.user.id,
      note: `Pickup charge of ₹${doc.pickupFee.amount} paid`,
    });
    await doc.save();

    // The paid pickup now needs a rider: tell the admins so they assign one.
    notifyAdmins(
      'RETURN_PICKUP_PAID',
      '🛵 Return pickup paid — assign a rider',
      `The customer paid ₹${doc.pickupFee.amount} for pickup of return ${doc.returnId}.` +
        (doc.status === 'APPROVED' ? ' Assign a rider now.' : ' Approve the return, then assign a rider.'),
      { referenceId: doc._id, referenceType: 'ReturnRequest', url: '/admin/returns', data: { returnId: doc.returnId } }
    ).catch((e) => logger.error(`notifyAdmins (return pickup paid) failed: ${e.message}`));

    res.json({
      success: true,
      message:
        doc.status === 'APPROVED'
          ? 'Pickup charge paid. A rider will be assigned shortly.'
          : 'Pickup charge paid. The store will review your return.',
      data: doc,
    });
  } catch (error) {
    logger.error(`verifyReturnPickupFee error: ${error.message}`);
    res.status(error.status || 500).json({
      success: false,
      message: 'Could not confirm the payment. If money was deducted it will be confirmed automatically.',
    });
  }
};

/**
 * Customer changes their mind about an unpaid home pickup and drops it at the
 * store instead. Only before review, and only while the fee is still unpaid —
 * once we have their money the mode is settled.
 */
export const switchReturnToStore = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, customerId: req.user.id });
    if (!doc) return fail(res, 404, 'Return request not found');
    if (doc.pickupMode === 'IN_STORE') {
      return res.json({ success: true, message: 'This is already a store return', data: doc });
    }
    if (!['REQUESTED', 'APPROVED'].includes(doc.status)) {
      return fail(res, 400, 'This return can no longer be switched to store drop-off', 'RETURN_ALREADY_IN_TRANSIT');
    }
    if (doc.pickupFee.status === 'PAID') {
      return fail(res, 400, 'The pickup charge is already paid, so a rider will collect it', 'PICKUP_FEE_PAID');
    }

    doc.pickupMode = 'IN_STORE';
    doc.pickupFee.amount = 0;
    doc.pickupFee.status = 'NOT_APPLICABLE';
    doc.pickupFee.razorpayOrderId = undefined;
    doc.timeline.push({
      status: doc.status,
      at: new Date(),
      by: 'CUSTOMER',
      byId: req.user.id,
      note: 'Switched to a free store drop-off',
    });
    await doc.save();

    res.json({ success: true, message: 'Switched to a store return. No charges apply.', data: doc });
  } catch (error) {
    logger.error(`switchReturnToStore error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// SELLER / ADMIN REVIEW
// ─────────────────────────────────────────────────────────────────────────────

const actorRole = (req) => (req.user.role === 'vendor' ? 'SELLER' : 'ADMIN');

// Returns waiting on the seller: a new request to approve or reject, or an item
// a customer has brought to the counter that still needs its quality check.
export const SELLER_ACTION_STATUSES = ['REQUESTED', 'HANDED_TO_SELLER'];

/** How many of this seller's returns need their action (for the menu badge). */
export const getSellerReturnCount = async (req, res) => {
  try {
    const counts = await ReturnRequest.aggregate([
      { $match: { vendorId: new mongoose.Types.ObjectId(String(req.user.id)), status: { $in: SELLER_ACTION_STATUSES } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]);
    const by = Object.fromEntries(counts.map((c) => [c._id, c.n]));
    const requested = by.REQUESTED || 0;
    const toQualityCheck = by.HANDED_TO_SELLER || 0;
    // Items already checked in whose refund the store still owes in person
    // (orders paid straight to the store). Not already counted above.
    const toRefund = await ReturnRequest.countDocuments({
      vendorId: new mongoose.Types.ObjectId(String(req.user.id)),
      'refund.method': 'SELLER_DIRECT',
      'refund.status': 'PENDING',
      status: { $in: ['PICKED_UP', 'QUALITY_CHECKED'] },
    });
    res.json({ success: true, data: { pending: requested + toQualityCheck + toRefund, requested, toQualityCheck, toRefund } });
  } catch (error) {
    logger.error(`getSellerReturnCount error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/** Seller's own returns, or every return for admin. */
export const listReturns = async (req, res) => {
  try {
    const query = {};
    if (req.user.role === 'vendor') query.vendorId = req.user.id;
    if (req.query.status && req.query.status !== 'All') query.status = req.query.status;
    const rows = await ReturnRequest.find(query)
      .populate('orderId', 'deliveryAddress paymentMethod')
      .sort({ createdAt: -1 })
      .limit(200);
    res.json({ success: true, data: rows });
  } catch (error) {
    logger.error(`listReturns error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/** Approved active riders available for return pickup assignment (vendor & admin). */
export const getReturnRiders = async (req, res) => {
  try {
    const riders = await DeliveryPartner.find({
      applicationStatus: 'APPROVED',
      isSuspended: { $ne: true },
    })
      .select('name fullName phone riderId vehicleType vehicleNo isOnline status')
      .sort({ isOnline: -1, name: 1 })
      .limit(100)
      .lean();
    res.json({ success: true, data: riders });
  } catch (error) {
    logger.error(`getReturnRiders error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

const loadForReview = async (req) => {
  const query = { returnId: req.params.returnId };
  if (req.user.role === 'vendor') query.vendorId = req.user.id;
  return ReturnRequest.findOne(query);
};

export const approveReturn = async (req, res) => {
  try {
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');

    transition(doc, 'APPROVED', { by: actorRole(req), byId: req.user.id, note: req.body?.note });
    doc.review = {
      decidedBy: actorRole(req),
      decidedById: req.user.id,
      decidedAt: new Date(),
      note: String(req.body?.note || '').slice(0, 500),
    };
    // For IN_STORE returns there is no rider, so mint the counter handover code now.
    // For RIDER returns, keep OTPs hidden/unminted until a rider is actually assigned.
    if (doc.pickupMode === 'IN_STORE') {
      doc.pickup.customerOtp = doc.pickup.customerOtp || otp();
    }
    await doc.save();
    await syncOrderSummary(doc);

    // Notify customer via in-app + FCM push notification (especially when delivery charge payment is due).
    try {
      const customer = await User.findById(doc.customerId).select('fcmTokens preferences').lean();
      const needsPickupFee = doc.pickupMode === 'RIDER' && !pickupFeeSettled(doc) && Number(doc.pickupFee?.amount || 0) > 0;
      const feeAmt = r2(doc.pickupFee?.amount || 0);

      sendNotification({
        recipientId: doc.customerId,
        recipientType: 'customer',
        fcmTokens: customer?.fcmTokens || [],
        recipientPreferences: customer?.preferences,
        type: 'approval',
        icon: 'assignment_return',
        title: needsPickupFee ? 'Return Approved — Pay Delivery Charge' : 'Return Request Approved!',
        message: needsPickupFee
          ? `Your return #${doc.returnId} for Order #${doc.orderCode} is approved. Please pay the ₹${feeAmt} pickup delivery charge so a rider can be assigned.`
          : doc.pickupMode === 'IN_STORE'
          ? `Your return #${doc.returnId} for Order #${doc.orderCode} is approved. Visit ${doc.storeName || 'the store'} with code ${doc.pickup.customerOtp} to return the item.`
          : `Your return #${doc.returnId} for Order #${doc.orderCode} is approved. A rider will be assigned shortly.`,
        referenceId: doc.orderId,
        referenceType: 'Order',
        url: `/orders/${doc.orderCode}`,
        data: {
          orderId: String(doc.orderCode),
          returnId: String(doc.returnId),
          role: 'customer',
        },
        bypassPreferences: needsPickupFee,
      }).catch(() => {});
    } catch (_) {}

    res.json({
      success: true,
      message:
        doc.pickupMode === 'IN_STORE'
          ? 'Return approved. The customer will bring the item to your store.'
          : !pickupFeeSettled(doc)
          ? 'Return approved. Waiting for the customer to pay the pickup charge before assigning a rider.'
          : 'Return approved. Assign a rider to collect it.',
      data: doc,
    });
  } catch (error) {
    logger.error(`approveReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

export const rejectReturn = async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return fail(res, 400, 'Give a reason for rejecting this return');
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');

    transition(doc, 'REJECTED', { by: actorRole(req), byId: req.user.id, note: reason });
    doc.review = {
      decidedBy: actorRole(req),
      decidedById: req.user.id,
      decidedAt: new Date(),
      rejectionReason: reason.slice(0, 500),
    };
    await refundPickupFeeIfNotCollected(doc, { by: actorRole(req), byId: req.user.id });
    await doc.save();
    await syncOrderSummary(doc);

    res.json({ success: true, message: 'Return rejected', data: doc });
  } catch (error) {
    logger.error(`rejectReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/** Seller or admin picks the rider who will collect the parcel. */
export const assignReturnRider = async (req, res) => {
  try {
    const { riderId } = req.body || {};
    if (!riderId) return fail(res, 400, 'Choose a rider');
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');
    // Belt and braces: a rider only ever rides for a paid-for home pickup.
    if (!pickupFeeSettled(doc)) {
      return fail(res, 400, 'The home pickup charge is unpaid, so no rider can be assigned.', 'PICKUP_FEE_UNPAID');
    }
    // In-store returns have no rider leg at all — the customer walks the item in.
    if (doc.pickupMode === 'IN_STORE') {
      return fail(
        res,
        400,
        'This is an in-store return. The customer brings the item to the store — mark it received at the counter instead.',
        'RETURN_IS_IN_STORE'
      );
    }

    const rider = await DeliveryPartner.findById(riderId).select('fullName name phone status isOnline');
    if (!rider) return fail(res, 404, 'Rider not found');

    const rewardConfig = await RewardConfig.findOne();
    transition(doc, 'RIDER_ASSIGNED', {
      by: actorRole(req),
      byId: req.user.id,
      note: `Assigned to ${rider.fullName || rider.name}`,
    });
    doc.pickup.riderId = rider._id;
    doc.pickup.riderName = rider.fullName || rider.name;
    doc.pickup.riderPhone = rider.phone;
    doc.pickup.assignedBy = actorRole(req);
    doc.pickup.assignedById = req.user.id;
    doc.pickup.assignedAt = new Date();
    doc.pickup.customerOtp = doc.pickup.customerOtp || otp();
    doc.pickup.sellerOtp = doc.pickup.sellerOtp || otp();
    // Flat return fee, set by admin and borne by admin.
    doc.pickup.riderEarning = resolveRiderReturnEarning(rewardConfig);
    await doc.save();
    await syncOrderSummary(doc);

    notifyRider({
      riderId: rider._id,
      type: 'rider_order',
      title: `Return pickup #${doc.returnId}`,
      message: `Collect ${doc.items.length} item(s) from ${doc.customerName} and return them to ${doc.storeName}.`,
      referenceId: doc._id,
      referenceType: 'ReturnRequest',
    });

    res.json({ success: true, message: `Return assigned to ${doc.pickup.riderName}`, data: doc });
  } catch (error) {
    logger.error(`assignReturnRider error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * IN_STORE handover: the customer walks the item into the shop and reads out the
 * return code from their app; the seller types it in to book the item in.
 *
 * This replaces the whole rider leg, so it jumps APPROVED → HANDED_TO_SELLER.
 * The seller still has to quality-check and refund afterwards, exactly as they
 * would have after a rider handover — one path from here on.
 */
export const receiveInStoreReturn = async (req, res) => {
  try {
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');
    if (doc.pickupMode !== 'IN_STORE') {
      return fail(res, 400, 'This return is being collected by a rider, not dropped at the store', 'RETURN_IS_RIDER');
    }
    if (doc.status !== 'APPROVED') {
      return fail(res, 400, `A return at ${doc.status} cannot be received at the counter`, 'INVALID_RETURN_TRANSITION');
    }
    // Same code the customer sees on their return screen — it proves the person
    // at the counter is the one whose return was approved.
    if (String(req.body?.otp || '').trim() !== String(doc.pickup.customerOtp || '')) {
      return fail(res, 400, 'Incorrect code. Ask the customer to read it from their return screen.', 'INVALID_OTP');
    }

    transition(doc, 'HANDED_TO_SELLER', {
      by: actorRole(req),
      byId: req.user.id,
      note: 'Received from customer at the store counter',
    });
    doc.pickup.handedOverAt = new Date();
    // No rider was involved, so no rider is owed anything for this return.
    doc.pickup.riderEarning = 0;
    if (req.body?.proofImage) doc.pickup.proofImage = req.body.proofImage;
    await doc.save();
    await syncOrderSummary(doc);

    res.json({ success: true, message: 'Item received. Run the quality check next.', data: doc });
  } catch (error) {
    logger.error(`receiveInStoreReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// RIDER
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything the rider needs: what to collect, why, and both reference images.
 *
 * A return sits in one of two stages, and they are deliberately separate jobs:
 *   COLLECT  — go to the customer, compare the item, collect or turn it away.
 *   DROP_OFF — the parcel is already in the rider's bag and has to reach the
 *              shop. This is NOT urgent and NOT exclusive: a return never sets
 *              activeOrderId or moves the rider off AVAILABLE, so they keep
 *              receiving and running normal deliveries while carrying it and
 *              drop it at the shop whenever they next pass by.
 */
export const getRiderReturns = async (req, res) => {
  try {
    // Driven by custody, not by status. The refund now completes the moment the
    // rider accepts the item, so a parcel still in their bag often belongs to a
    // return that already reads COMPLETED — filtering on status would drop the
    // drop-off job on the floor and the shop would never get its goods back.
    const rows = await ReturnRequest.find({
      'pickup.riderId': req.user.id,
      $or: [
        // Still to visit the customer.
        { status: 'RIDER_ASSIGNED' },
        // Collected and not yet handed over, whatever the refund has done since.
        { 'pickup.pickedUpAt': { $ne: null }, 'pickup.handedOverAt': null },
      ],
    })
      .populate('orderId', 'deliveryAddress')
      .sort({ createdAt: -1 });

    const rewardConfig = await RewardConfig.findOne();
    const failedPickupFee = resolveFailedReturnRiderPayment(rewardConfig);

    const data = rows.map((d) => ({
      returnId: d.returnId,
      orderCode: d.orderCode,
      status: d.status,
      storeName: d.storeName,
      // The customer's money may already be back; the parcel still is not. Keep
      // the two apart so the app never tells a rider a carried parcel is "done".
      refundSettled: ['COMPLETED', 'REFUNDED_BY_SELLER'].includes(d.refund?.status),
      customerName: d.customerName,
      customerPhone: d.customerPhone,
      pickupAddress: d.orderId?.deliveryAddress || null,
      returnLocation: d.returnLocation || null,
      reason: d.reason,
      reasonNote: d.reasonNote,
      // Cross-check: the catalogue photo vs what the customer actually sent.
      items: d.items.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        sku: i.sku,
        variant: i.variant,
        productImage: i.image,
      })),
      customerImages: d.images,
      riderEarning: d.pickup?.riderEarning || 0,
      pickedUpAt: d.pickup?.pickedUpAt,
      // The rider never sees an OTP — they ask for it and type it in.
      awaitingOtpFrom: d.pickup?.pickedUpAt ? 'SELLER' : 'CUSTOMER',
      // At the door the rider must first judge the item against customerImages
      // and say SAME or NOT_SAME. Only SAME asks for the OTP and collects.
      requiresVerification: !d.pickup?.pickedUpAt,
      verification: d.pickupVerification?.result || null,
      // Which of the two jobs this is, so the app can file it under the right
      // heading instead of making the rider infer it from a status name.
      stage: d.pickup?.pickedUpAt ? 'DROP_OFF' : 'COLLECT',
      // When they took it, so the app can show how long it has been carried.
      carryingSince: d.pickup?.pickedUpAt || null,
      // Where the parcel has to end up, named so the rider reads the shop's name
      // next to the code they have to ask that shop for.
      dropOffStoreName: d.returnLocation?.storeName || d.storeName || '',
      dropOffStorePhone: d.returnLocation?.phone || '',
      // Carrying a return holds nothing up: say so explicitly rather than
      // letting the app guess from the absence of a flag.
      blocksNewOrders: false,
      // What admin pays them if they turn the pickup away as NOT_SAME, so the
      // choice is never made in the dark about their own money.
      failedPickupPayout: failedPickupFee,
    }));
    res.json({ success: true, data });
  } catch (error) {
    logger.error(`getRiderReturns error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/**
 * Credit a rider's earnings ledger, at most once per return per kind of payment.
 *
 * Both return payouts are admin's money, so they go onto the same ledger admin
 * already settles for deliveries. The guard on the type/returnId pair is what
 * makes a double tap or a retried request harmless.
 */
const creditRiderForReturn = async ({ riderId, returnDoc, amount, type, description }) => {
  const payout = r2(amount || 0);
  if (!riderId || payout <= 0) return;
  await DeliveryPartner.updateOne(
    { _id: riderId, earningsLedger: { $not: { $elemMatch: { orderId: returnDoc.returnId, type } } } },
    {
      $push: {
        earningsLedger: {
          $each: [{ orderId: returnDoc.returnId, amount: payout, type, description, date: new Date() }],
          $position: 0,
        },
      },
      $inc: { totalEarnings: payout },
    }
  );
};

/**
 * Rider collects from the customer: the SAME verdict.
 *
 * The rider has already held the item against the photos the customer uploaded
 * and judged it the same thing. That judgement is the acceptance — it is stored
 * with its timestamp and whatever photo the rider took, the OTP proves they are
 * at the right customer, and the refund then runs immediately. The seller gets
 * no opportunity to reject it later.
 */
export const riderPickupReturn = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, 'pickup.riderId': req.user.id });
    if (!doc) return fail(res, 404, 'Return not assigned to you');
    if (String(req.body?.otp || '').trim() !== String(doc.pickup.customerOtp)) {
      return fail(res, 400, 'Incorrect OTP. Ask the customer to read it from their return screen.', 'INVALID_OTP');
    }

    const rider = await DeliveryPartner.findById(req.user.id).select('fullName name');
    const proofImages = [req.body?.proofImage, ...(Array.isArray(req.body?.images) ? req.body.images : [])]
      .map((u) => String(u || '').trim())
      .filter(Boolean)
      .slice(0, 3);

    transition(doc, 'PICKED_UP', {
      by: 'RIDER',
      byId: req.user.id,
      note: 'Verified against the customer\u2019s photos as the same item, and collected',
    });
    doc.pickup.pickedUpAt = new Date();
    if (proofImages[0]) doc.pickup.proofImage = proofImages[0];
    doc.pickupVerification = {
      result: 'SAME',
      reason: '',
      verifiedAt: new Date(),
      verifiedById: req.user.id,
      verifiedByName: rider?.fullName || rider?.name || doc.pickup.riderName,
      images: proofImages,
      failedPickupPayout: 0,
    };
    // Verified and received, so every item is accepted. Nothing downstream may
    // mark these as failed and claw the refund back.
    doc.items.forEach((i) => {
      i.qcResult = 'PASSED';
    });
    await doc.save();
    await syncOrderSummary(doc);

    // Verified and collected: the return is accepted. The refund is never paid
    // automatically — admin pays it by hand, so they are told it is due.
    notifyAdminsRefundDue(doc);

    res.json({
      success: true,
      message: 'Item verified and collected. Hand the parcel over at the store — admin will process the customer\u2019s refund.',
      data: doc,
    });
  } catch (error) {
    logger.error(`riderPickupReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * Rider turns the pickup away: the NOT_SAME verdict.
 *
 * The item in front of them is not the item the customer photographed, so they
 * must not collect it. Nothing moves and nobody is charged: the return is
 * closed, no refund is raised, and any pickup charge is returned or written off.
 * The trip was still made at admin's instruction, so admin pays the rider the
 * configured failed-pickup fee for it.
 *
 * No OTP is asked for. An OTP proves the customer handed something over, and
 * here they hand nothing over — demanding one would simply block the rider from
 * recording what they found.
 */
export const riderRejectReturnPickup = async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return fail(
        res,
        400,
        'Say what is different about the item, so the customer and the store can see why it was not collected.',
        'VERIFICATION_REASON_REQUIRED'
      );
    }

    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, 'pickup.riderId': req.user.id });
    if (!doc) return fail(res, 404, 'Return not assigned to you');
    if (doc.status !== 'RIDER_ASSIGNED') {
      return fail(
        res,
        400,
        `This return is at ${doc.status}; a mismatch can only be reported before the item is collected.`,
        'INVALID_RETURN_TRANSITION'
      );
    }

    const rewardConfig = await RewardConfig.findOne();
    const failedPayout = resolveFailedReturnRiderPayment(rewardConfig);
    const rider = await DeliveryPartner.findById(req.user.id).select('fullName name');
    const proofImages = [req.body?.proofImage, ...(Array.isArray(req.body?.images) ? req.body.images : [])]
      .map((u) => String(u || '').trim())
      .filter(Boolean)
      .slice(0, 3);

    transition(doc, 'PICKUP_FAILED', {
      by: 'RIDER',
      byId: req.user.id,
      note: `Not the same item \u2014 not collected. ${reason}`.slice(0, 500),
    });
    doc.pickupVerification = {
      result: 'NOT_SAME',
      reason: reason.slice(0, 500),
      verifiedAt: new Date(),
      verifiedById: req.user.id,
      verifiedByName: rider?.fullName || rider?.name || doc.pickup.riderName,
      images: proofImages,
      failedPickupPayout: failedPayout,
    };
    // Admin owes the rider for the trip, not the customer: this replaces the
    // collection fee they would have earned, and is nobody else's cost.
    doc.pickup.riderEarning = failedPayout;
    doc.review = {
      ...(doc.review?.toObject ? doc.review.toObject() : doc.review || {}),
      decidedBy: 'ADMIN',
      decidedAt: new Date(),
      rejectionReason: `Return pickup failed: the item did not match the photos. ${reason}`.slice(0, 500),
    };
    // No refund of any kind — the goods never came back.
    doc.refund.status = 'PENDING';
    doc.refund.totalAmount = 0;

    // Nothing was collected, so the customer pays nothing for the attempt.
    await refundPickupFeeIfNotCollected(doc, { by: 'RIDER', byId: req.user.id });
    await doc.save();
    await syncOrderSummary(doc);

    await creditRiderForReturn({
      riderId: req.user.id,
      returnDoc: doc,
      amount: failedPayout,
      type: 'RETURN_FAILED_PICKUP_PAYOUT',
      description: `Failed return pickup for ${doc.returnId} (Order #${doc.orderCode}) \u2014 item did not match`,
    });

    try {
      const customer = await User.findById(doc.customerId).select('fcmTokens preferences').lean();
      sendNotification({
        recipientId: doc.customerId,
        recipientType: 'customer',
        fcmTokens: customer?.fcmTokens || [],
        recipientPreferences: customer?.preferences,
        type: 'alert',
        icon: 'report',
        title: 'Return Pickup Could Not Be Completed',
        message: `The item shown to our rider for return #${doc.returnId} did not match the photos you uploaded, so it was not collected. You have not been charged any pickup fee. Reason: ${reason}`,
        referenceId: doc.orderId,
        referenceType: 'Order',
        url: `/orders/${doc.orderCode}`,
        data: { orderId: String(doc.orderCode), returnId: String(doc.returnId), role: 'customer' },
      }).catch(() => {});
    } catch (_) {}

    res.json({
      success: true,
      message: `Recorded as not the same item. Nothing was collected and the customer was not charged. \u20b9${failedPayout} has been added to your earnings for the trip.`,
      data: doc,
    });
  } catch (error) {
    logger.error(`riderRejectReturnPickup error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * Rider hands the parcel to the seller, verifying the seller's OTP.
 *
 * Custody only. The refund is never paid here: the return stays open until the
 * admin (or, for a seller-direct refund, the store) records the refund. A return
 * already past PICKED_UP is not moved; the handover is recorded and the rider paid.
 */
export const riderHandoverReturn = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, 'pickup.riderId': req.user.id });
    if (!doc) return fail(res, 404, 'Return not assigned to you');
    if (String(req.body?.otp || '').trim() !== String(doc.pickup.sellerOtp)) {
      return fail(res, 400, 'Incorrect OTP. Ask the store to read it from their return screen.', 'INVALID_OTP');
    }
    if (doc.pickup.handedOverAt) {
      return fail(res, 400, 'This parcel has already been handed over', 'ALREADY_HANDED_OVER');
    }

    if (doc.status === 'PICKED_UP') {
      // The refund has not gone through yet, so the status still tracks custody.
      transition(doc, 'HANDED_TO_SELLER', { by: 'RIDER', byId: req.user.id, note: 'Handed over at store' });
    } else {
      // Already refunded and closed; record the handover without moving backwards.
      doc.timeline.push({
        status: doc.status,
        at: new Date(),
        by: 'RIDER',
        byId: req.user.id,
        note: 'Parcel handed over at the store',
      });
    }
    doc.pickup.handedOverAt = new Date();
    doc.pickup.riderPaid = true;
    await doc.save();
    await syncOrderSummary(doc);

    await creditRiderForReturn({
      riderId: req.user.id,
      returnDoc: doc,
      amount: doc.pickup.riderEarning,
      type: 'RETURN_PICKUP_PAYOUT',
      description: `Return pickup for ${doc.returnId} (Order #${doc.orderCode}) delivered to ${doc.storeName}`,
    });

    res.json({
      success: true,
      message: `Handed over. \u20b9${r2(doc.pickup.riderEarning || 0)} has been added to your earnings.`,
      data: doc,
    });
  } catch (error) {
    logger.error(`riderHandoverReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// QUALITY CHECK + REFUND
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Seller records the condition of what came back.
 *
 * This is an inspection record, nothing more. It cannot reject a return and it
 * cannot take back a refund: once the rider accepted the item at the customer's
 * door, or the customer handed it across the counter, the return is received and
 * the money question is settled separately. FAILED is therefore not an outcome
 * the seller can record here any more — a genuine dispute about what came back
 * goes to admin, who can see the rider's verdict and photos on the request.
 *
 * Per-item results still change the refund on an in-store drop-off that has not
 * been paid out yet, because there the seller is the first person to see the
 * goods. They never change a refund that is already moving.
 */
export const qualityCheckReturn = async (req, res) => {
  try {
    const { result, note = '', images = [], itemResults = [] } = req.body || {};
    if (!['PASSED', 'PARTIAL'].includes(result)) {
      return fail(
        res,
        400,
        'Record the condition as PASSED or PARTIAL. A received return can no longer be rejected here — raise it with admin instead.',
        'RETURN_QC_REJECTION_REMOVED'
      );
    }
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');

    // The refund has gone, or the rider already verified and accepted every
    // item at the door — either way the seller's check cannot change it.
    const refundSettled =
      ['PROCESSING', 'COMPLETED', 'REFUNDED_BY_SELLER'].includes(doc.refund?.status) ||
      doc.pickupVerification?.result === 'SAME';

    if (TERMINAL_RETURN_STATUSES.includes(doc.status)) {
      // Finished and paid. The inspection is still worth recording — the seller
      // may want the condition on file — but the status must not move backwards.
      doc.timeline.push({
        status: doc.status,
        at: new Date(),
        by: actorRole(req),
        byId: req.user.id,
        note: `Condition recorded as ${result} after the return was closed`,
      });
    } else {
      transition(doc, 'QUALITY_CHECKED', { by: actorRole(req), byId: req.user.id, note: `QC ${result}` });
    }
    doc.qualityCheck = {
      checkedAt: new Date(),
      checkedById: req.user.id,
      result,
      note: String(note).slice(0, 500),
      images: Array.isArray(images) ? images.slice(0, 5) : [],
    };

    if (refundSettled) {
      doc.timeline.push({
        status: doc.status,
        at: new Date(),
        by: actorRole(req),
        byId: req.user.id,
        note: 'Condition recorded after the refund was already settled — the refund is unchanged',
      });
    } else {
      // A failed unit is not refunded, so the refund is recomputed from what passed.
      for (const row of itemResults) {
        const item = doc.items[Number(row.index)];
        if (!item) continue;
        item.qcResult = row.qcResult === 'FAILED' ? 'FAILED' : 'PASSED';
        item.qcNote = String(row.note || '').slice(0, 300);
      }
      if (itemResults.length === 0) {
        doc.items.forEach((i) => {
          i.qcResult = 'PASSED';
        });
      }

      const passed = doc.items.filter((i) => i.qcResult !== 'FAILED');
      doc.refund.itemsAmount = r2(passed.reduce((s, i) => s + i.lineRefund, 0));
      doc.refund.taxAmount = r2(passed.reduce((s, i) => s + i.taxRefund, 0));
      doc.refund.pointsReversal = r2(passed.reduce((s, i) => s + i.pointsReversal, 0));
      doc.refund.totalAmount = r2(
        Math.max(0, doc.refund.itemsAmount + doc.refund.taxAmount + doc.refund.deliveryRefund - doc.refund.pointsRefund)
      );
    }

    await doc.save();
    await syncOrderSummary(doc);

    // An in-store drop-off is accepted once its condition is on record, so the
    // refund is due now. (A rider pickup told admin at the door already.)
    if (doc.pickupMode === 'IN_STORE' && doc.status === 'QUALITY_CHECKED' && doc.refund?.method !== 'SELLER_DIRECT') {
      notifyAdminsRefundDue(doc);
    }

    res.json({ success: true, message: `Quality check recorded as ${result}`, data: doc });
  } catch (error) {
    logger.error(`qualityCheckReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/** Statuses at which the item is back in our hands and the refund can be paid. */
export const REFUND_READY_STATUSES = ['PICKED_UP', 'HANDED_TO_SELLER', 'QUALITY_CHECKED'];

/** How admin may pay a refund. WALLET is credited by us; UPI and BANK are paid by hand. */
export const ADMIN_REFUND_METHODS = ['WALLET', 'UPI', 'BANK'];

/**
 * Is this return ready for admin to pay? A rider pickup is accepted the moment
 * the rider verifies it at the door; an in-store drop-off once the seller has
 * recorded its quality check.
 */
export const isRefundReady = (doc) => {
  if (!doc || doc.refund?.method === 'SELLER_DIRECT') return false;
  // A refund that failed part-way is retried from where it stopped.
  if (doc.status === 'REFUND_INITIATED') return doc.refund?.status === 'FAILED';
  if (['COMPLETED', 'REFUNDED_BY_SELLER', 'PROCESSING'].includes(doc.refund?.status)) return false;
  if (doc.status === 'QUALITY_CHECKED') return true;
  return doc.pickupMode === 'RIDER' && ['PICKED_UP', 'HANDED_TO_SELLER'].includes(doc.status);
};

/** Tell every admin a return is ready for its refund. Never throws. */
const notifyAdminsRefundDue = (doc) =>
  notifyAdmins(
    'RETURN_REFUND_DUE',
    '💸 Return refund to process',
    `Return ${doc.returnId} (order #${doc.orderCode}) has been received. Refund ₹${r2(doc.refund?.totalAmount || 0)}` +
      ` to the customer by wallet, UPI or bank — they asked for ${doc.payoutDestination?.type || 'WALLET'}.`,
    { referenceId: doc._id, referenceType: 'ReturnRequest', url: '/admin/returns', data: { returnId: String(doc.returnId) } }
  ).catch((e) => logger.error(`notifyAdmins (return refund due) failed: ${e.message}`));

/**
 * The cashback actually given on the returned units. Lines carry the cashback
 * that was promised; when the store ran short of coins at delivery, only part
 * of it reached the customer, and only that part can be taken back.
 */
const cashbackGivenOnReturn = (doc, order) => {
  const promised = r2(doc.refund.pointsReversal || 0);
  if (!(promised > 0) || !order.cashbackSettled) return 0;
  const total = Number(order.totalCashbackPoints || 0);
  const issued = order.cashbackIssued == null ? total : Number(order.cashbackIssued || 0);
  if (!(total > 0)) return 0;
  return r2(Math.min(promised, (promised * issued) / total));
};

/**
 * The redeemed points on the returned units that went to the store. At
 * delivery the store is credited the coin-paid part of its own share
 * (redemptionCoinsCredited), so it gives back the same share of what the
 * customer gets back.
 */
const storeCoinsOnReturn = (doc, order) => {
  const refunded = r2(doc.refund.pointsRefund || 0);
  const redeemed = Number(order.pointsRedeemed || 0);
  const credited = Number(order.redemptionCoinsCredited || 0);
  if (!(refunded > 0) || !(redeemed > 0) || !(credited > 0)) return 0;
  return r2(Math.min(credited, (refunded * credited) / redeemed));
};

/**
 * Pay the customer back. The one place money moves on a return, and only an
 * admin starts it (client decision, Dec 2026): nothing is refunded
 * automatically, not even after a verified rider pickup.
 *
 * Admin picks how the money goes:
 *   WALLET → credited to the customer's ZeeBac wallet here and now.
 *   UPI / BANK → admin has already sent it by hand to the details the customer
 *                gave when raising the return, and records the UTR here.
 *
 * Whatever the method, for the returned units:
 *   - cashback the customer earned is taken back (it is not theirs to keep on
 *     goods they returned) and the coins go back to the store that funded them.
 *     Coins the customer already spent are recovered from the cash refund;
 *   - points the customer spent are given back to them, and taken back from
 *     the store, which was credited them at delivery;
 *   - the seller's credit for the order is reversed by the cash refunded. It
 *     is still on hold for the return window, so the seller was never paid it.
 *
 * Money paid straight to the seller never reached ZeeBac, so the store refunds
 * that one itself (recordSellerDirectRefund) and it never comes here.
 *
 * Safe to call twice: refund.status and the single REFUND_INITIATED transition
 * mean a second call can never pay the customer again.
 *
 * @returns {{ ok: boolean, code?: string, message: string, amount?: number }}
 */
const settleReturnRefund = async (doc, { by, byId, method, transactionReference = '', note = '' } = {}) => {
  // Already paid, or already in flight: never start a second payment.
  if (['COMPLETED', 'REFUNDED_BY_SELLER'].includes(doc.refund?.status)) {
    return { ok: false, code: 'ALREADY_REFUNDED', message: 'This return has already been refunded' };
  }
  if (doc.refund?.status === 'PROCESSING' && doc.status === 'REFUND_INITIATED') {
    return { ok: false, code: 'REFUND_IN_PROGRESS', message: 'This refund is already being processed' };
  }
  if (doc.status === 'PICKUP_FAILED') {
    return { ok: false, code: 'PICKUP_FAILED', message: 'The item was never collected, so there is nothing to refund' };
  }

  const order = await Order.findById(doc.orderId);
  if (!order) return { ok: false, code: 'ORDER_NOT_FOUND', message: 'Order not found' };

  if (doc.refund.method === 'SELLER_DIRECT' || isSellerDirectPayment(order)) {
    return {
      ok: false,
      code: 'SELLER_DIRECT_REFUND',
      message:
        'This order was paid directly to the store, so the store refunds the customer by UPI or cash at the counter and records it there.',
    };
  }
  if (!isRefundReady(doc)) {
    return {
      ok: false,
      code: 'RETURN_NOT_RECEIVED',
      message:
        doc.pickupMode === 'IN_STORE'
          ? 'The store has to receive the item and record its quality check before the refund is paid'
          : 'The rider has to collect and verify the item before the refund is paid',
    };
  }
  if (!ADMIN_REFUND_METHODS.includes(method)) {
    return { ok: false, code: 'REFUND_METHOD_REQUIRED', message: 'Choose how the refund is paid: WALLET, UPI or BANK' };
  }
  const reference = String(transactionReference || '').trim().slice(0, 120);
  if (method !== 'WALLET' && !reference) {
    return {
      ok: false,
      code: 'REFUND_REFERENCE_REQUIRED',
      message: `Enter the UTR / transaction reference of the ${method === 'UPI' ? 'UPI' : 'bank'} transfer you made`,
    };
  }

  transition(doc, 'REFUND_INITIATED', { by, byId, note: `Refund by ${method}` });
  doc.refund.status = 'PROCESSING';
  doc.refund.method = method;
  doc.refund.bearer = 'ADMIN';
  doc.refund.initiatedAt = new Date();
  doc.refund.failureReason = undefined;
  // The collection happened, so the fee the customer paid for it stands. It is
  // recorded rather than deducted: it was charged separately and is not part of
  // the order money being refunded here.
  doc.refund.pickupFeeRetained = doc.pickupFee?.status === 'PAID' ? r2(doc.pickupFee.amount || 0) : 0;
  await doc.save();

  const cashbackToReverse = cashbackGivenOnReturn(doc, order);
  const storeCoinsToTakeBack = storeCoinsOnReturn(doc, order);
  let pointsShortfall = 0;
  let storeCoinsTaken = 0;
  let cashRefund = 0;

  try {
    await runInTransaction(async (session) => {
      pointsShortfall = 0;
      storeCoinsTaken = 0;
      // One after the other: a transaction session cannot run two operations at once.
      const customer = await User.findById(doc.customerId).select('zeebacId').session(session || null);
      const vendor = await Vendor.findById(doc.vendorId).select('zeebacId').session(session || null);

      // 1. No cashback on goods that came back: take it off the customer and
      //    return the coins to the store that funded it.
      if (cashbackToReverse > 0) {
        try {
          await debitWallet({
            session,
            ownerId: doc.customerId,
            ownerType: 'User',
            ownerZeebacId: customer?.zeebacId,
            amount: cashbackToReverse,
            category: 'return_reversal',
            description: `Cashback of ${cashbackToReverse} points taken back on returned items (${doc.returnId})`,
            referenceId: doc._id,
            referenceType: 'ReturnRequest',
          });
        } catch (err) {
          // Already spent — recover it from the cash refund instead.
          pointsShortfall = cashbackToReverse;
          logger.warn(`Return ${doc.returnId}: cashback already spent, recovering ₹${pointsShortfall} from the refund`);
        }
        await creditWallet({
          session,
          ownerId: doc.vendorId,
          ownerType: 'Vendor',
          ownerZeebacId: vendor?.zeebacId,
          amount: cashbackToReverse,
          category: 'refund',
          description: `Cashback coins returned — items on order ${doc.orderCode} came back (${doc.returnId})`,
          referenceId: doc._id,
          referenceType: 'ReturnRequest',
        });
      }

      // 2. Points the customer spent on these items go back to them, and back
      //    out of the store, which was credited them at delivery.
      if (doc.refund.pointsRefund > 0) {
        await creditWallet({
          session,
          ownerId: doc.customerId,
          ownerType: 'User',
          ownerZeebacId: customer?.zeebacId,
          amount: doc.refund.pointsRefund,
          category: 'refund',
          description: `Refund of ${doc.refund.pointsRefund} points redeemed on returned items (${doc.returnId})`,
          referenceId: doc._id,
          referenceType: 'ReturnRequest',
        });
      }
      if (storeCoinsToTakeBack > 0) {
        const taken = await debitVendorCashbackCoins({
          session,
          vendorId: doc.vendorId,
          ownerZeebacId: vendor?.zeebacId,
          amount: storeCoinsToTakeBack,
          category: 'return_reversal',
          description: `Points redeemed on returned items taken back (${doc.returnId}, order ${doc.orderCode})`,
          referenceId: doc._id,
          referenceType: 'ReturnRequest',
          alertOnShortfall: false,
        });
        storeCoinsTaken = taken.amount;
      }

      cashRefund = r2(Math.max(0, doc.refund.totalAmount - pointsShortfall));

      // 3. The cash.
      if (method === 'WALLET' && cashRefund > 0) {
        await creditWallet({
          session,
          ownerId: doc.customerId,
          ownerType: 'User',
          ownerZeebacId: customer?.zeebacId,
          amount: cashRefund,
          category: 'refund',
          description: `Refund for returned items from ${doc.storeName} (${doc.returnId})`,
          referenceId: doc._id,
          referenceType: 'ReturnRequest',
        });
      }

      // 4. The seller is not paid for goods that came back. Their credit is
      //    still held for the return window, so this comes out of held money.
      if (doc.refund.totalAmount > 0) {
        await reverseOrderCredit({
          order,
          amount: doc.refund.totalAmount,
          reason: `Return ${doc.returnId} refunded to the customer`,
          idempotencyKey: `RETURN_REVERSAL_${doc._id}`,
          actorId: byId,
          session,
        });
      }

      // 5. Put the returned units back on the shelf and mark them returned.
      for (const line of doc.items) {
        if (line.qcResult === 'FAILED') continue;
        const idx = returnedLineIndex(order, line);
        if (idx >= 0) {
          order.items[idx].returnedQuantity = (Number(order.items[idx].returnedQuantity) || 0) + line.quantity;
        }
        if (line.productId) {
          await adjustProductStock(
            { productId: line.productId, variantId: order.items[idx]?.variantId, delta: line.quantity },
            { session }
          );
        }
      }
      if (cashRefund > 0) {
        order.refunds.push({
          refundId: method === 'WALLET' ? `WALLET-${doc.returnId}` : `${method}-${reference}`,
          amount: cashRefund,
          status: 'PROCESSED',
          reason: `Return ${doc.returnId} (${method})`,
          sellerReversal: r2(doc.refund.totalAmount),
          initiatedBy: byId,
          createdAt: new Date(),
          processedAt: new Date(),
        });
        order.refundedAmount = r2(Number(order.refundedAmount || 0) + cashRefund);
      }
      await order.save(session ? { session } : {});
    });
  } catch (err) {
    doc.refund.status = 'FAILED';
    doc.refund.failureReason = err.message;
    await doc.save();
    logger.error(`Return ${doc.returnId}: refund failed: ${err.message}`);
    return { ok: false, code: 'REFUND_FAILED', message: `Refund could not be completed: ${err.message}` };
  }

  doc.refund.status = 'COMPLETED';
  doc.refund.completedAt = new Date();
  doc.refund.totalAmount = cashRefund;
  doc.refund.cashbackReversed = cashbackToReverse;
  doc.refund.cashbackShortfallRecovered = pointsShortfall;
  doc.refund.storeCoinsReversed = storeCoinsTaken;
  doc.refund.processedById = byId;
  doc.refund.transactionReference = reference || undefined;
  doc.refund.note = String(note || '').slice(0, 500);
  const coinNote =
    storeCoinsTaken < storeCoinsToTakeBack
      ? ` Store had only ${storeCoinsTaken} of ${storeCoinsToTakeBack} redeemed coins left to take back.`
      : '';
  transition(doc, 'COMPLETED', {
    by,
    byId,
    note: `₹${cashRefund} refunded by ${method}${reference ? ` (ref ${reference})` : ''}.${coinNote}`,
  });
  await doc.save();
  await syncOrderSummary(doc);

  // The return is finished, so the order's held credit may be due now.
  releaseOrderHoldIfClear(doc.orderId).catch((e) => logger.warn(`release hold after return ${doc.returnId}: ${e.message}`));

  // Tell the customer where their money went.
  User.findById(doc.customerId)
    .select('fcmTokens preferences')
    .lean()
    .then((customer) =>
      sendNotification({
        recipientId: doc.customerId,
        recipientType: 'customer',
        fcmTokens: customer?.fcmTokens || [],
        recipientPreferences: customer?.preferences,
        type: 'credit',
        icon: 'currency_rupee',
        title: 'Return refund sent',
        message:
          method === 'WALLET'
            ? `₹${cashRefund} for return #${doc.returnId} has been credited to your ZeeBac wallet.`
            : `₹${cashRefund} for return #${doc.returnId} has been sent to your ${method === 'UPI' ? 'UPI ID' : 'bank account'} (ref ${reference}).`,
        referenceId: doc.orderId,
        referenceType: 'Order',
        url: `/orders/${doc.orderCode}`,
        data: { orderId: String(doc.orderCode), returnId: String(doc.returnId), role: 'customer' },
      })
    )
    .catch(() => {});

  return {
    ok: true,
    amount: cashRefund,
    message:
      method === 'WALLET'
        ? `₹${cashRefund} credited to the customer's ZeeBac wallet`
        : `₹${cashRefund} recorded as paid by ${method} (ref ${reference})`,
  };
};

/** Admin pays a return's refund by wallet, UPI or bank. Sellers cannot. */
export const processReturnRefund = async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return fail(res, 403, 'Refunds are processed by admin. It is queued for them.', 'ADMIN_PROCESSES_REFUNDS');
    }
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');

    const method = String(req.body?.method || '').trim().toUpperCase();
    const outcome = await settleReturnRefund(doc, {
      by: 'ADMIN',
      byId: req.user.id,
      method,
      transactionReference: req.body?.transactionReference,
      note: req.body?.note,
    });
    if (!outcome.ok) {
      const status = outcome.code === 'REFUND_FAILED' ? 502 : 400;
      return fail(res, status, outcome.message, outcome.code);
    }

    res.json({ success: true, message: outcome.message, data: doc });
  } catch (error) {
    logger.error(`processReturnRefund error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * Record a refund the seller made in person, for an order the customer paid them
 * directly — their own UPI QR, the counter UPI, or cash at a store pickup.
 *
 * ZeeBac never held this money, so there is nothing here for us to move: no
 * wallet credit, no Razorpay refund, and no ledger reversal, because a
 * seller-direct order is never credited to the seller's ZeeBac ledger in the
 * first place (getCollectionMode returns null for it). What this endpoint does
 * is make the refund auditable — amount, method, reference and who confirmed it —
 * so a dispute can be settled from the record.
 */
export const recordSellerDirectRefund = async (req, res) => {
  try {
    const method = String(req.body?.method || '').trim().toUpperCase();
    if (!['UPI', 'CASH'].includes(method)) {
      return fail(res, 400, 'Record how you refunded the customer: UPI or CASH', 'REFUND_METHOD_REQUIRED');
    }
    const reference = String(req.body?.transactionReference || '').trim();
    if (method === 'UPI' && !reference) {
      return fail(
        res,
        400,
        'Enter the UPI transaction reference (UTR) for the refund you sent',
        'REFUND_REFERENCE_REQUIRED'
      );
    }

    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');
    if (['COMPLETED', 'REFUNDED_BY_SELLER'].includes(doc.refund?.status)) {
      return fail(res, 400, 'This return has already been refunded', 'ALREADY_REFUNDED');
    }
    if (doc.status === 'PICKUP_FAILED') {
      return fail(res, 400, 'The item was never collected, so there is nothing to refund', 'PICKUP_FAILED');
    }

    const order = await Order.findById(doc.orderId);
    if (!order) return fail(res, 404, 'Order not found');
    if (!isSellerDirectPayment(order)) {
      return fail(
        res,
        400,
        'This order was collected by ZeeBac, so the refund is processed through the platform, not at your counter.',
        'NOT_SELLER_DIRECT'
      );
    }
    // The goods have to be back before the money goes out.
    if (!['HANDED_TO_SELLER', 'QUALITY_CHECKED', 'PICKED_UP'].includes(doc.status)) {
      return fail(
        res,
        400,
        `Receive the item first — this return is still at ${doc.status}.`,
        'RETURN_NOT_RECEIVED'
      );
    }

    const expected = r2(doc.refund.totalAmount || 0);
    const amount = req.body?.amount === undefined ? expected : r2(Number(req.body.amount) || 0);
    if (!(amount > 0)) return fail(res, 400, 'Enter the amount you refunded', 'REFUND_AMOUNT_REQUIRED');
    if (amount > expected) {
      return fail(
        res,
        400,
        `The eligible refund on this return is ₹${expected}. Record that amount or less.`,
        'REFUND_AMOUNT_TOO_HIGH'
      );
    }

    if (doc.status !== 'QUALITY_CHECKED') {
      transition(doc, 'QUALITY_CHECKED', {
        by: actorRole(req),
        byId: req.user.id,
        note: 'Item received and checked at the counter',
      });
    }
    transition(doc, 'REFUND_INITIATED', { by: actorRole(req), byId: req.user.id });

    doc.refund.bearer = 'SELLER';
    doc.refund.method = 'SELLER_DIRECT';
    doc.refund.totalAmount = amount;
    doc.refund.initiatedAt = new Date();
    doc.refund.completedAt = new Date();
    doc.refund.status = 'REFUNDED_BY_SELLER';
    doc.sellerRefund = {
      method,
      amount,
      transactionReference: reference.slice(0, 120),
      note: String(req.body?.note || '').slice(0, 500),
      confirmedAt: new Date(),
      confirmedBy: actorRole(req),
      confirmedById: req.user.id,
    };

    // The goods are back on the shelf and the order lines are marked returned,
    // exactly as a platform refund would do — only the money differs.
    for (const line of doc.items) {
      if (line.qcResult === 'FAILED') continue;
      const idx = returnedLineIndex(order, line);
      if (idx >= 0) {
        order.items[idx].returnedQuantity = (Number(order.items[idx].returnedQuantity) || 0) + line.quantity;
      }
      if (line.productId) {
        await adjustProductStock({
          productId: line.productId, variantId: order.items[idx]?.variantId, delta: line.quantity,
        });
      }
    }
    await order.save();

    transition(doc, 'COMPLETED', {
      by: actorRole(req),
      byId: req.user.id,
      note: `Refunded by the store directly: ₹${amount} by ${method}${reference ? ` (ref ${reference})` : ''}`,
    });
    await doc.save();
    await syncOrderSummary(doc);

    try {
      const customer = await User.findById(doc.customerId).select('fcmTokens preferences').lean();
      sendNotification({
        recipientId: doc.customerId,
        recipientType: 'customer',
        fcmTokens: customer?.fcmTokens || [],
        recipientPreferences: customer?.preferences,
        type: 'payment',
        icon: 'currency_rupee',
        title: 'Return Refunded by the Store',
        message: `${doc.storeName || 'The store'} refunded ₹${amount} by ${method} for return #${doc.returnId}. This was paid to you directly, not to your ZeeBac wallet.`,
        referenceId: doc.orderId,
        referenceType: 'Order',
        url: `/orders/${doc.orderCode}`,
        data: { orderId: String(doc.orderCode), returnId: String(doc.returnId), role: 'customer' },
      }).catch(() => {});
    } catch (_) {}

    res.json({
      success: true,
      message: `Recorded: ₹${amount} refunded to the customer by ${method}. No ZeeBac wallet credit was made.`,
      data: doc,
    });
  } catch (error) {
    logger.error(`recordSellerDirectRefund error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};
