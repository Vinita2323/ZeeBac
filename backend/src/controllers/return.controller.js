/**
 * Returns: customer raises → seller/admin reviews → the item gets back to the
 * seller → seller quality-checks → refund → completed.
 *
 * How it gets back is the CUSTOMER's choice, made when they raise the return:
 *   RIDER    → "get it picked up from home". They pay admin's return pickup fee
 *              through Razorpay up front; once it is paid the seller can approve
 *              and assign a rider, who collects with OTP at both ends.
 *   IN_STORE → "return at store". Free. They carry the item to the shop and read
 *              out their return code at the counter; the seller books it in.
 * The mode and the fee are frozen onto the request when it is raised, so a later
 * change to the admin fee cannot alter a return that is already moving.
 *
 * Neither the platform fee nor a performed pickup fee is ever refunded. The
 * pickup fee IS returned when nobody ever collected the item.
 *
 * Money rule (client decision, 14 Dec 2026): whoever held the customer's money
 * refunds it. An online payment was captured by admin through Razorpay, so
 * admin refunds to source. COD cash sat in the seller's till, so the customer's
 * wallet is credited and the seller's ledger is debited by the same amount.
 */
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import ReturnRequest, { RETURN_STATUS_FLOW } from '../models/ReturnRequest.js';
import RewardConfig from '../models/RewardConfig.js';
import { r2 } from '../utils/orderPricing.util.js';
import { toPaise } from '../utils/orderPayment.util.js';
import {
  evaluateOrderReturnEligibility,
  computeRefundForItems,
  resolveRefundBearer,
  orderDeliveredAt,
  resolveReturnPickupFee,
  returnPickupOptions,
  normalizeReturnPickupMode,
  buildReturnLocation,
} from '../utils/returnPolicy.util.js';
import { creditWallet, debitWallet } from '../utils/wallet.util.js';
import { runInTransaction, reverseOrderCredit } from '../utils/sellerSettlement.util.js';
import { initiateOrderRefund, createRazorpayCheckoutOrder } from '../utils/orderPayment.util.js';
import { getRazorpayInstance, verifyRazorpaySignature } from '../utils/razorpay.util.js';
import { notifyRider } from '../utils/riderNotify.util.js';
import { sendNotification } from '../services/notification.service.js';
import logger from '../utils/logger.js';

const otp = () => String(Math.floor(1000 + Math.random() * 9000));

const fail = (res, status, message, code) =>
  res.status(status).json({ success: false, ...(code ? { code } : {}), message });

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
  const active = !['COMPLETED', 'REJECTED', 'CANCELLED'].includes(returnDoc.status);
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
 * item was never collected — rejected on review, or withdrawn — they paid for
 * nothing, so the fee goes back to their wallet.
 */
const refundPickupFeeIfNotCollected = async (doc, { by, byId } = {}) => {
  if (doc.pickupMode !== 'RIDER' || doc.pickupFee?.status !== 'PAID') return;
  const collected = (doc.timeline || []).some((t) => ['PICKED_UP', 'HANDED_TO_SELLER'].includes(t.status));
  if (collected) return;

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

    res.json({
      success: true,
      data: {
        ...result,
        pickupOptions: returnPickupOptions(rewardConfig),
        returnLocation: buildReturnLocation(order, vendor),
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
      status: { $nin: ['COMPLETED', 'REJECTED', 'CANCELLED'] },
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
        bearer: bearer.bearer,
        method: bearer.method,
        status: 'PENDING',
      },
      // Where the customer wants the money. Only used when it cannot go back
      // the way it came in.
      payoutDestination:
        payoutDestination?.type && payoutDestination.type !== 'WALLET'
          ? payoutDestination
          : { type: 'WALLET' },
      deliveredAt: orderDeliveredAt(order),
      windowExpiresAt: eligibility.windowExpiresAt,
      timeline: [{ status: 'REQUESTED', at: new Date(), by: 'CUSTOMER', byId: req.user.id, note: reasonNote }],
    });

    await syncOrderSummary(doc);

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
    doc.pickup.riderEarning = r2(rewardConfig?.riderReturnEarning ?? 30);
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

/** Everything the rider needs: what to collect, why, and both reference images. */
export const getRiderReturns = async (req, res) => {
  try {
    const rows = await ReturnRequest.find({
      'pickup.riderId': req.user.id,
      status: { $in: ['RIDER_ASSIGNED', 'PICKED_UP'] },
    })
      .populate('orderId', 'deliveryAddress')
      .sort({ createdAt: -1 });

    const data = rows.map((d) => ({
      returnId: d.returnId,
      orderCode: d.orderCode,
      status: d.status,
      storeName: d.storeName,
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
      awaitingOtpFrom: d.status === 'RIDER_ASSIGNED' ? 'CUSTOMER' : 'SELLER',
    }));
    res.json({ success: true, data });
  } catch (error) {
    logger.error(`getRiderReturns error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/** Rider collects from the customer, verifying the customer's OTP. */
export const riderPickupReturn = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, 'pickup.riderId': req.user.id });
    if (!doc) return fail(res, 404, 'Return not assigned to you');
    if (String(req.body?.otp || '').trim() !== String(doc.pickup.customerOtp)) {
      return fail(res, 400, 'Incorrect OTP. Ask the customer to read it from their return screen.', 'INVALID_OTP');
    }
    transition(doc, 'PICKED_UP', { by: 'RIDER', byId: req.user.id, note: 'Collected from customer' });
    doc.pickup.pickedUpAt = new Date();
    if (req.body?.proofImage) doc.pickup.proofImage = req.body.proofImage;
    await doc.save();
    await syncOrderSummary(doc);

    res.json({ success: true, message: 'Return collected. Hand it over at the store.', data: doc });
  } catch (error) {
    logger.error(`riderPickupReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/** Rider hands the parcel to the seller, verifying the seller's OTP. */
export const riderHandoverReturn = async (req, res) => {
  try {
    const doc = await ReturnRequest.findOne({ returnId: req.params.returnId, 'pickup.riderId': req.user.id });
    if (!doc) return fail(res, 404, 'Return not assigned to you');
    if (String(req.body?.otp || '').trim() !== String(doc.pickup.sellerOtp)) {
      return fail(res, 400, 'Incorrect OTP. Ask the store to read it from their return screen.', 'INVALID_OTP');
    }
    transition(doc, 'HANDED_TO_SELLER', { by: 'RIDER', byId: req.user.id, note: 'Handed over at store' });
    doc.pickup.handedOverAt = new Date();
    await doc.save();
    await syncOrderSummary(doc);

    res.json({
      success: true,
      message: `Handed over. ₹${doc.pickup.riderEarning} will be added to your earnings.`,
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

/** Seller inspects what came back and passes or fails it. */
export const qualityCheckReturn = async (req, res) => {
  try {
    const { result, note = '', images = [], itemResults = [] } = req.body || {};
    if (!['PASSED', 'PARTIAL', 'FAILED'].includes(result)) {
      return fail(res, 400, 'Record the condition as PASSED, PARTIAL or FAILED');
    }
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');

    transition(doc, 'QUALITY_CHECKED', { by: actorRole(req), byId: req.user.id, note: `QC ${result}` });
    doc.qualityCheck = {
      checkedAt: new Date(),
      checkedById: req.user.id,
      result,
      note: String(note).slice(0, 500),
      images: Array.isArray(images) ? images.slice(0, 5) : [],
    };

    // A failed unit is not refunded, so the refund is recomputed from what passed.
    for (const row of itemResults) {
      const item = doc.items[Number(row.index)];
      if (!item) continue;
      item.qcResult = row.qcResult === 'FAILED' ? 'FAILED' : 'PASSED';
      item.qcNote = String(row.note || '').slice(0, 300);
    }
    if (itemResults.length === 0) {
      doc.items.forEach((i) => {
        i.qcResult = result === 'FAILED' ? 'FAILED' : 'PASSED';
      });
    }

    const passed = doc.items.filter((i) => i.qcResult !== 'FAILED');
    doc.refund.itemsAmount = r2(passed.reduce((s, i) => s + i.lineRefund, 0));
    doc.refund.taxAmount = r2(passed.reduce((s, i) => s + i.taxRefund, 0));
    doc.refund.pointsReversal = r2(passed.reduce((s, i) => s + i.pointsReversal, 0));
    doc.refund.totalAmount = r2(
      Math.max(0, doc.refund.itemsAmount + doc.refund.taxAmount + doc.refund.deliveryRefund - doc.refund.pointsRefund)
    );

    if (result === 'FAILED') {
      transition(doc, 'REJECTED', { by: actorRole(req), byId: req.user.id, note: 'Failed quality check' });
      doc.review.rejectionReason = note || 'The returned item failed the quality check';
    }
    await doc.save();
    await syncOrderSummary(doc);

    res.json({ success: true, message: `Quality check recorded as ${result}`, data: doc });
  } catch (error) {
    logger.error(`qualityCheckReturn error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * Pay the customer back.
 *
 * ADMIN bearer → the money was captured online, so Razorpay refunds it to the
 * original method. SELLER bearer → COD cash the seller holds, so the customer's
 * wallet is credited and the seller's ledger is debited by the same amount.
 *
 * Points earned on the returned units are reversed. If the customer has already
 * spent them, the shortfall comes off the cash refund.
 */
export const processReturnRefund = async (req, res) => {
  try {
    const doc = await loadForReview(req);
    if (!doc) return fail(res, 404, 'Return request not found');
    if (doc.refund.status === 'COMPLETED') return fail(res, 400, 'This return has already been refunded');

    const order = await Order.findById(doc.orderId);
    if (!order) return fail(res, 404, 'Order not found');

    // A seller-borne refund is the seller's money; only admin may push an
    // admin-borne (online) refund through the payment gateway.
    if (doc.refund.bearer === 'ADMIN' && req.user.role === 'vendor') {
      return fail(
        res,
        403,
        'This order was paid online, so admin processes the refund. It is queued for them.',
        'ADMIN_BEARS_REFUND'
      );
    }

    transition(doc, 'REFUND_INITIATED', { by: actorRole(req), byId: req.user.id });
    doc.refund.status = 'PROCESSING';
    doc.refund.initiatedAt = new Date();
    // The collection happened, so the fee the customer paid for it stands. It is
    // recorded rather than deducted: it was charged separately and is not part of
    // the order money being refunded here.
    doc.refund.pickupFeeRetained = doc.pickupFee?.status === 'PAID' ? r2(doc.pickupFee.amount || 0) : 0;
    await doc.save();

    let pointsShortfall = 0;

    await runInTransaction(async (session) => {
      const customer = await User.findById(doc.customerId).select('zeebacId').session(session || null);

      // 1. Reverse the cashback points earned on the returned units.
      if (doc.refund.pointsReversal > 0) {
        try {
          await debitWallet({
            session,
            ownerId: doc.customerId,
            ownerType: 'User',
            ownerZeebacId: customer?.zeebacId,
            amount: doc.refund.pointsReversal,
            category: 'return_reversal',
            description: `Reversal of ${doc.refund.pointsReversal} points earned on returned items (${doc.returnId})`,
            referenceId: doc._id,
            referenceType: 'ReturnRequest',
          });
        } catch (err) {
          // Already spent — recover the shortfall from the cash refund instead.
          pointsShortfall = r2(doc.refund.pointsReversal);
          logger.warn(`Return ${doc.returnId}: points already spent, recovering ₹${pointsShortfall} from the refund`);
        }
      }

      // 2. Give back the points the customer had redeemed on these items.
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

      const cashRefund = r2(Math.max(0, doc.refund.totalAmount - pointsShortfall));

      // 3. The cash itself, from whoever held it.
      if (doc.refund.bearer === 'SELLER' && cashRefund > 0) {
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
        // The seller held this cash, so what admin owes them drops by the same amount.
        await reverseOrderCredit({
          order,
          amount: cashRefund,
          reason: `Return ${doc.returnId} refunded to the customer`,
          idempotencyKey: `RETURN_REVERSAL_${doc._id}`,
          actorId: req.user.id,
          session,
        });
      }

      // 4. Put the returned units back on the shelf and mark them returned.
      for (const line of doc.items) {
        if (line.qcResult === 'FAILED') continue;
        const idx = (order.items || []).findIndex((i) => String(i.productId) === String(line.productId));
        if (idx >= 0) {
          order.items[idx].returnedQuantity = (Number(order.items[idx].returnedQuantity) || 0) + line.quantity;
        }
        if (line.productId) {
          await Product.updateOne(
            { _id: line.productId },
            { $inc: { stock: line.quantity } },
            session ? { session } : {}
          );
        }
      }
      await order.save(session ? { session } : {});
    });

    const cashRefund = r2(Math.max(0, doc.refund.totalAmount - pointsShortfall));

    // 5. An online payment goes back to source, outside the transaction because
    //    it calls Razorpay.
    if (doc.refund.bearer === 'ADMIN' && cashRefund > 0) {
      try {
        const record = await initiateOrderRefund({
          order,
          amount: cashRefund,
          reason: `Return ${doc.returnId}`,
          sellerReversal: cashRefund,
          actorId: req.user.id,
        });
        doc.refund.razorpayRefundId = record.refundId;
        await order.save();
        // The seller does not keep the money for goods that came back.
        await reverseOrderCredit({
          order,
          amount: cashRefund,
          reason: `Return ${doc.returnId} refunded to the customer`,
          idempotencyKey: `RETURN_REVERSAL_${doc._id}`,
          actorId: req.user.id,
        });
      } catch (err) {
        doc.refund.status = 'FAILED';
        doc.refund.failureReason = err.message;
        await doc.save();
        return fail(res, err.status || 502, `Refund could not be sent: ${err.message}`, 'REFUND_FAILED');
      }
    }

    doc.refund.status = 'COMPLETED';
    doc.refund.completedAt = new Date();
    doc.refund.totalAmount = cashRefund;
    transition(doc, 'COMPLETED', { by: actorRole(req), byId: req.user.id, note: 'Refund completed' });
    await doc.save();
    await syncOrderSummary(doc);

    res.json({
      success: true,
      message:
        doc.refund.method === 'ORIGINAL'
          ? `₹${cashRefund} refunded to the original payment method`
          : `₹${cashRefund} credited to the customer's Zeebac wallet`,
      data: doc,
    });
  } catch (error) {
    logger.error(`processReturnRefund error: ${error.message}`);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Server Error' });
  }
};
