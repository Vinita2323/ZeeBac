import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Wallet from '../models/Wallet.js';
import SubscriptionPlan from '../models/SubscriptionPlan.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent.js';
import { handleRazorpayWebhook } from './webhook.controller.js';
import { verifySubscriptionRazorpayPayment } from './vendor.controller.js';

vi.mock('../utils/razorpay.util.js', () => ({
  getRazorpayInstance: vi.fn(() => ({ orders: { create: vi.fn() } })),
  verifyRazorpaySignature: vi.fn((_o, _p, sig) => sig === 'valid_mock_signature'),
  fetchVerifiedPaymentAmount: vi.fn(async () => 499), // INDEPENDENT tier price
  validateUpiWithPsp: vi.fn(async () => ({ available: false, reason: 'UPI_LOOKUP_NOT_CONFIGURED' })),
}));
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => {}) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);
beforeEach(() => SubscriptionPlan.seedDefaultsIfEmpty());

const WEBHOOK_SECRET = 'test_webhook_secret_12345';
process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

const makeVendor = async () => {
  const vendor = await Vendor.create({
    zeebacId: `ZBV-${Math.floor(10000 + Math.random() * 90000)}`,
    ownerName: 'Sub Vendor',
    storeName: 'Sub Store',
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    status: 'Verified',
    shopType: 'Independent Store',
    subscription: { status: 'NONE' },
  });
  await Wallet.create({ ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId, balance: 0 });
  return vendor;
};

/** The PENDING row the checkout creates before the vendor pays. */
const makePendingPayment = async (vendor, orderId) => {
  const plan = await SubscriptionPlan.findOne({ tierCode: 'INDEPENDENT' });
  return SubscriptionPayment.create({
    vendorId: vendor._id,
    planId: plan._id,
    planType: plan.planType || plan.name,
    shopType: vendor.shopType,
    amount: 499,
    paymentMethod: 'RAZORPAY',
    paymentStatus: 'PENDING',
    razorpayOrderId: orderId,
    transactionId: `SUB-RZP-${orderId}`,
  });
};

const webhookReq = (paymentId, orderId, { event = 'payment.captured', eventId } = {}) => {
  const payloadObj = {
    event,
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount: 49900, status: 'captured' } } },
  };
  const body = JSON.stringify(payloadObj);
  const signature = crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
  return {
    headers: {
      'x-razorpay-signature': signature,
      ...(eventId ? { 'x-razorpay-event-id': eventId } : {}),
    },
    body: payloadObj,
    rawBody: body,
  };
};

const planState = async (vendorId) => {
  const v = await Vendor.findById(vendorId).lean();
  return {
    status: v.subscription?.status,
    paymentId: v.subscription?.paymentId,
    queued: (v.scheduledSubscriptions || []).length,
  };
};

describe('The Razorpay webhook activates a paid subscription', () => {
  it('activates the plan when the in-app callback never ran', async () => {
    // The vendor paid and closed the app before the callback fired. Before
    // this branch existed the money was taken and the store stayed inactive.
    const vendor = await makeVendor();
    const orderId = `order_sub_${Date.now()}`;
    const paymentId = `pay_sub_${Date.now()}`;
    await makePendingPayment(vendor, orderId);

    const res = makeRes();
    await handleRazorpayWebhook(webhookReq(paymentId, orderId), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const state = await planState(vendor._id);
    expect(state.status).toBe('ACTIVE');
    expect(state.paymentId).toBe(paymentId);

    const payment = await SubscriptionPayment.findOne({ razorpayOrderId: orderId });
    expect(payment.paymentStatus).toBe('SUCCESS');
    expect(payment.razorpayPaymentId).toBe(paymentId);
  });

  it('ignores events for Razorpay orders that are not subscriptions', async () => {
    const res = makeRes();
    await handleRazorpayWebhook(webhookReq('pay_other_1', 'order_not_a_subscription'), res);

    // Falls through to the existing wallet/QR handling rather than being
    // claimed by the subscription branch.
    expect(await SubscriptionPayment.countDocuments()).toBe(0);
  });
});

describe('Subscription activation is idempotent', () => {
  it('grants only one plan when the same webhook event is delivered twice', async () => {
    const vendor = await makeVendor();
    const orderId = `order_dup_${Date.now()}`;
    const paymentId = `pay_dup_${Date.now()}`;
    await makePendingPayment(vendor, orderId);

    const eventId = `evt_${Date.now()}`;
    const first = makeRes();
    await handleRazorpayWebhook(webhookReq(paymentId, orderId, { eventId }), first);
    const afterFirst = await planState(vendor._id);

    const second = makeRes();
    await handleRazorpayWebhook(webhookReq(paymentId, orderId, { eventId }), second);

    expect(second.status).toHaveBeenCalledWith(200);
    expect(second.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'already_processed' })
    );

    const afterSecond = await planState(vendor._id);
    expect(afterSecond).toEqual(afterFirst);
    expect(afterSecond.queued).toBe(0); // no second plan stacked behind the first
    expect(await SubscriptionPayment.countDocuments({ paymentStatus: 'SUCCESS' })).toBe(1);
  });

  it('grants only one plan when a retry arrives under a different event id', async () => {
    // Razorpay can re-deliver with a fresh event id; the event table cannot
    // catch that, so the activation itself must refuse the repeat.
    const vendor = await makeVendor();
    const orderId = `order_retry_${Date.now()}`;
    const paymentId = `pay_retry_${Date.now()}`;
    await makePendingPayment(vendor, orderId);

    await handleRazorpayWebhook(webhookReq(paymentId, orderId, { eventId: 'evt_a' }), makeRes());
    const afterFirst = await planState(vendor._id);

    const second = makeRes();
    await handleRazorpayWebhook(webhookReq(paymentId, orderId, { eventId: 'evt_b' }), second);

    expect(second.status).toHaveBeenCalledWith(200);
    const afterSecond = await planState(vendor._id);
    expect(afterSecond).toEqual(afterFirst);
    expect(afterSecond.queued).toBe(0);
    expect(await SubscriptionPayment.countDocuments({ paymentStatus: 'SUCCESS' })).toBe(1);
  });

  it('does not double-grant when the webhook lands after the in-app callback', async () => {
    const vendor = await makeVendor();
    const orderId = `order_both_${Date.now()}`;
    const paymentId = `pay_both_${Date.now()}`;
    await makePendingPayment(vendor, orderId);

    // 1. In-app callback activates the plan.
    const callbackRes = makeRes();
    await verifySubscriptionRazorpayPayment(
      {
        user: { id: vendor._id.toString() },
        body: {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: 'valid_mock_signature',
        },
      },
      callbackRes
    );
    expect(callbackRes.status).toHaveBeenCalledWith(200);
    const afterCallback = await planState(vendor._id);
    expect(afterCallback.status).toBe('ACTIVE');

    // 2. The webhook for the same payment arrives afterwards.
    const hookRes = makeRes();
    await handleRazorpayWebhook(webhookReq(paymentId, orderId), hookRes);

    expect(hookRes.status).toHaveBeenCalledWith(200);
    const afterWebhook = await planState(vendor._id);
    expect(afterWebhook).toEqual(afterCallback);
    expect(afterWebhook.queued).toBe(0);
    expect(await SubscriptionPayment.countDocuments({ paymentStatus: 'SUCCESS' })).toBe(1);
  });

  it('does not double-grant when the callback lands after the webhook', async () => {
    const vendor = await makeVendor();
    const orderId = `order_rev_${Date.now()}`;
    const paymentId = `pay_rev_${Date.now()}`;
    await makePendingPayment(vendor, orderId);

    await handleRazorpayWebhook(webhookReq(paymentId, orderId), makeRes());
    const afterWebhook = await planState(vendor._id);
    expect(afterWebhook.status).toBe('ACTIVE');

    const callbackRes = makeRes();
    await verifySubscriptionRazorpayPayment(
      {
        user: { id: vendor._id.toString() },
        body: {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: 'valid_mock_signature',
        },
      },
      callbackRes
    );

    expect(callbackRes.status).toHaveBeenCalledWith(200);
    expect(callbackRes.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Subscription payment already processed' })
    );
    expect(await planState(vendor._id)).toEqual(afterWebhook);
    expect(await SubscriptionPayment.countDocuments({ paymentStatus: 'SUCCESS' })).toBe(1);
  });

  it('still activates a payment the vendor abandoned in the checkout modal', async () => {
    // "Dismissed" marks the pending row FAILED, but the money may still have
    // been captured — the webhook must be able to recover it.
    const vendor = await makeVendor();
    const orderId = `order_abandoned_${Date.now()}`;
    const paymentId = `pay_abandoned_${Date.now()}`;
    const payment = await makePendingPayment(vendor, orderId);
    await SubscriptionPayment.updateOne(
      { _id: payment._id },
      { $set: { paymentStatus: 'FAILED', errorMessage: 'Checkout modal dismissed by user' } }
    );

    await handleRazorpayWebhook(webhookReq(paymentId, orderId), makeRes());

    const state = await planState(vendor._id);
    expect(state.status).toBe('ACTIVE');
    expect((await SubscriptionPayment.findById(payment._id)).paymentStatus).toBe('SUCCESS');
  });

  it('records the event so a later replay is recognised', async () => {
    const vendor = await makeVendor();
    const orderId = `order_evt_${Date.now()}`;
    const paymentId = `pay_evt_${Date.now()}`;
    await makePendingPayment(vendor, orderId);

    await handleRazorpayWebhook(webhookReq(paymentId, orderId, { eventId: 'evt_recorded' }), makeRes());

    const stored = await PaymentWebhookEvent.findOne({ eventId: 'evt_recorded' });
    expect(stored).toBeTruthy();
    expect(stored.status).toBe('PROCESSED');
  });
});
