import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Product from '../models/Product.js';
import Wallet from '../models/Wallet.js';
import Order from '../models/Order.js';
import ReturnRequest, { ADMIN_ACTION_RETURN_QUERY } from '../models/ReturnRequest.js';
import AdminUser from '../models/AdminUser.js';
import {
  creditSellerForDeliveredOrder,
  releaseCodCredits,
  getSellerBalance,
  reverseOrderCredit,
} from '../utils/sellerSettlement.util.js';
import { runSellerReturnHoldSweep } from '../utils/sellerReturnHold.util.js';
import { runSellerRefundReminderSweep } from '../utils/sellerRefundReminder.util.js';
import RewardConfig from '../models/RewardConfig.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import SellerLedger from '../models/SellerLedger.js';
import {
  getOrderReturnEligibility,
  createReturnRequest,
  approveReturn,
  rejectReturn,
  listReturns,
  assignReturnRider,
  receiveInStoreReturn,
  verifyReturnPickupFee,
  switchReturnToStore,
  riderPickupReturn,
  riderHandoverReturn,
  qualityCheckReturn,
  processReturnRefund,
  riderRejectReturnPickup,
  recordSellerDirectRefund,
  getRiderReturns,
  getSellerReturnCount,
} from './return.controller.js';
import { cancelOrderByCustomer } from './order.controller.js';
import { acceptDeliveryOrder } from './delivery.controller.js';
import { sendNotification } from '../services/notification.service.js';

// Mutable so individual tests can drive signature checks and payment state.
const rzpState = { signatureValid: true, paymentStatus: 'captured', paymentAmount: 4900 };
vi.mock('../utils/razorpay.util.js', () => ({
  getRazorpayInstance: () => ({
    orders: { create: vi.fn(async () => ({ id: 'order_ret_fee_1', status: 'created' })) },
    payments: {
      fetch: vi.fn(async (id) => ({
        id,
        order_id: 'order_ret_fee_1',
        status: rzpState.paymentStatus,
        amount: rzpState.paymentAmount,
        currency: 'INR',
      })),
      capture: vi.fn(async (id) => ({ id, order_id: 'order_ret_fee_1', status: 'captured', amount: rzpState.paymentAmount })),
      refund: vi.fn(async () => ({ id: 'rfnd_test_1', status: 'processed' })),
    },
  }),
  verifyRazorpaySignature: () => rzpState.signatureValid,
}));
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn().mockResolvedValue(true) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));
vi.mock('../utils/riderNotify.util.js', () => ({ notifyRider: vi.fn().mockResolvedValue(true) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const body = (res) => res.json.mock.calls.at(-1)[0];

let seq = 0;

/**
 * A delivered 2-line order: a returnable item (7-day window) and one the seller
 * marked non-returnable.
 */
const setup = async ({
  paymentMethod = 'CASH',
  paidOnline = false,
  deliveredDaysAgo = 1,
  storeCategory = 'Groceries & Supermarkets',
  returnPickupFee = 49,
  failedReturnRiderPayment = 30,
  fulfillmentType = 'delivery',
} = {}) => {
  seq += 1;
  await RewardConfig.create({
    enableReturns: true,
    defaultReturnWindowDays: 7,
    riderReturnEarning: 30,
    failedReturnRiderPayment,
    enableOrderTax: true,
    orderGstTaxPercent: 5,
    returnPickupFee,
  });

  const vendor = await Vendor.create({
    zeebacId: `ZBV-R${seq}`,
    ownerName: 'Merchant',
    storeName: 'Return Test Store',
    phone: `95${Math.floor(10000000 + Math.random() * 89999999)}`,
    status: 'Verified',
    category: storeCategory,
    upiId: 'returnstore@okaxis',
    address: { fullAddress: '12 Nehru Road', landmark: 'Opp. post office', city: 'Kanpur', state: 'Uttar Pradesh', pincode: '208001' },
  });
  const customer = await User.create({
    zeebacId: `ZBC-R${seq}`,
    name: 'Asha',
    phone: `87${Math.floor(10000000 + Math.random() * 89999999)}`,
    status: 'Active',
  });
  await Wallet.create({ ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId, balance: 500 });

  const returnable = await Product.create({
    vendorId: vendor._id,
    name: 'Steel Bottle',
    price: 200,
    stock: 10,
    gst: 18,
    returnPolicy: { isReturnable: true, returnWindowDays: 7 },
  });
  const nonReturnable = await Product.create({
    vendorId: vendor._id,
    name: 'Fresh Milk',
    price: 50,
    stock: 10,
    gst: 0,
    returnPolicy: { isReturnable: false },
  });

  const deliveredAt = new Date(Date.now() - deliveredDaysAgo * 24 * 60 * 60 * 1000);
  const order = await Order.create({
    orderId: `ZBC-${900000 + seq}`,
    customerId: customer._id,
    customerName: customer.name,
    customerPhone: customer.phone,
    vendorId: vendor._id,
    vendorZeebacId: vendor.zeebacId,
    storeName: vendor.storeName,
    items: [
      { productId: returnable._id, name: 'Steel Bottle', price: 200, quantity: 2, taxAmount: 72, gstPercentage: 18, cashbackPoints: 20 },
      { productId: nonReturnable._id, name: 'Fresh Milk', price: 50, quantity: 1, taxAmount: 0, cashbackPoints: 0 },
    ],
    itemTotal: 450,
    deliveryCharge: 40,
    platformFee: 20,
    taxAmount: 72,
    totalAmount: 562,
    finalPayableAmount: 562,
    orderStatus: 'DELIVERED',
    riderDetails: { name: 'Rider', phone: '7000000000', deliveredAt },
    paymentMethod,
    paymentStatus: paidOnline ? 'PAID' : 'PENDING',
    ...(paidOnline
      ? { razorpay: { status: 'CAPTURED', paymentId: 'pay_test_1', orderId: 'order_test_1', amountPaid: 562 } }
      : {}),
    fulfillmentType,
  });

  return { vendor, customer, order, returnable, nonReturnable };
};

// Where the refund goes, which the return form now requires. Raising a return
// (a body with items) gets a UPI ID unless the test says otherwise.
const REFUND_UPI = { type: 'UPI', upiId: 'asha@okaxis' };
const asCustomer = (customer, params = {}, bodyData = {}) => ({
  user: { id: customer._id, role: 'user' },
  params,
  body: bodyData.items && !('payoutDestination' in bodyData) ? { ...bodyData, payoutDestination: REFUND_UPI } : bodyData,
});
const asVendor = (vendor, params = {}, bodyData = {}, query = {}) => ({
  user: { id: vendor._id, role: 'vendor' },
  params,
  body: bodyData,
  query,
});

const asAdmin = (admin, params = {}, bodyData = {}) => ({
  user: { id: admin._id, role: 'admin' },
  params,
  body: bodyData,
  query: {},
});

/** Customer pays the home-pickup charge, exactly as the app does after checkout. */
const payPickupFee = async (customer, returnId) => {
  const res = makeRes();
  await verifyReturnPickupFee(
    asCustomer(customer, { returnId }, {
      razorpay_order_id: 'order_ret_fee_1',
      razorpay_payment_id: 'pay_ret_fee_1',
      razorpay_signature: 'sig',
    }),
    res
  );
  return body(res);
};

describe('Return eligibility follows the seller\'s per-product policy', () => {
  it('offers only the returnable line, and says why the other is blocked', async () => {
    const { customer, order } = await setup();
    const res = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), res);

    const data = body(res).data;
    expect(data.eligible).toBe(true);
    expect(data.lines[0]).toMatchObject({ name: 'Steel Bottle', returnable: true, windowDays: 7 });
    expect(data.lines[1]).toMatchObject({ name: 'Fresh Milk', returnable: false, reason: 'This product is not returnable' });
  });

  it('closes the window once the return period has passed', async () => {
    const { customer, order } = await setup({ deliveredDaysAgo: 9 });
    const res = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), res);
    expect(body(res).data.eligible).toBe(false);
    expect(body(res).data.lines[0].reason).toMatch(/window of 7 days has closed/);
  });

  it('refuses a return on a product the seller did not mark returnable', async () => {
    const { customer, order } = await setup();
    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 1, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      res
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('LINE_NOT_RETURNABLE');
  });
});

describe('Return refund is computed per item', () => {
  it('refunds one unit plus its share of the GST, not the whole line', async () => {
    const { customer, order } = await setup();
    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      res
    );
    const doc = body(res).data;
    // 1 of 2 units: ₹200 of goods + half of the ₹72 GST charged on that line.
    expect(doc.refund.itemsAmount).toBe(200);
    expect(doc.refund.taxAmount).toBe(36);
    expect(doc.refund.totalAmount).toBe(236);
    // Half the line's cashback points come back off the customer.
    expect(doc.refund.pointsReversal).toBe(10);
    // Delivery was performed, so its charge is kept.
    expect(doc.refund.deliveryRefund).toBe(0);
  });

  it('blocks a second return once every unit is already coming back', async () => {
    const { customer, order } = await setup();
    const first = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 2 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      first
    );
    expect(body(first).success).toBe(true);

    const second = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      second
    );
    expect(second.status).toHaveBeenCalledWith(409);
    expect(body(second).code).toBe('RETURN_IN_PROGRESS');
  });
});

describe('Admin pays every refund by hand', () => {
  /** A RIDER return walked up to the rider collecting it. */
  const collected = async (opts = {}) => {
    const ctx = await setup(opts);
    const { vendor, customer, order } = ctx;
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'RIDER', reason: 'DAMAGED' }),
      created
    );
    const returnId = body(created).data.returnId;
    await payPickupFee(customer, returnId);
    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const rider = await DeliveryPartner.create({
      riderId: `ZBR-${Math.floor(100000 + Math.random() * 899999)}`,
      name: 'Rider Raju',
      fullName: 'Rider Raju',
      phone: `76${Math.floor(10000000 + Math.random() * 89999999)}`,
      status: 'AVAILABLE',
    });
    await assignReturnRider(asVendor(vendor, { returnId }, { riderId: rider._id }), makeRes());
    const assigned = await ReturnRequest.findOne({ returnId });
    const pickupRes = makeRes();
    await riderPickupReturn(
      { user: { id: rider._id, role: 'delivery_partner' }, params: { returnId }, body: { otp: assigned.pickup.customerOtp } },
      pickupRes
    );
    return { ...ctx, returnId, rider, assigned, created: body(created), pickup: body(pickupRes) };
  };

  it('requires a UPI ID or bank account to raise a return', async () => {
    const { customer, order } = await setup();
    const raise = async (payoutDestination) => {
      const res = makeRes();
      await createReturnRequest(
        asCustomer(customer, { orderId: order.orderId }, {
          items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED', payoutDestination,
        }),
        res
      );
      return body(res);
    };
    expect((await raise(undefined)).code).toBe('REFUND_DETAILS_REQUIRED');
    expect((await raise({ type: 'WALLET' })).code).toBe('REFUND_DETAILS_REQUIRED');
    expect((await raise({ type: 'UPI', upiId: 'not-a-upi' })).code).toBe('REFUND_DETAILS_REQUIRED');
    expect((await raise({ type: 'BANK', accountHolderName: 'Asha', accountNumber: '123', ifscCode: 'SBIN0001234' })).code)
      .toBe('REFUND_DETAILS_REQUIRED');

    const ok = await raise({ type: 'BANK', accountHolderName: 'Asha Verma', accountNumber: '1234 5678 9012', ifscCode: 'sbin0001234' });
    expect(ok.success).toBe(true);
    expect(ok.data.payoutDestination).toMatchObject({
      type: 'BANK', accountHolderName: 'Asha Verma', accountNumber: '123456789012', ifscCode: 'SBIN0001234',
    });
    expect(ok.data.refund).toMatchObject({ bearer: 'ADMIN', method: 'BANK', status: 'PENDING' });
  });

  it('never refunds at pickup: admin is told, and only admin can pay it', async () => {
    sendNotification.mockClear();
    const admin = await AdminUser.create({ name: 'Admin', email: 'refunds@zeebac.com', passwordHash: 'x', isActive: true });
    const { vendor, customer, order, returnId } = await collected();

    const waiting = await ReturnRequest.findOne({ returnId });
    expect(waiting.status).toBe('PICKED_UP');
    expect(waiting.refund.status).toBe('PENDING');

    // Admin hears that the refund is due.
    const dueAlerts = () => sendNotification.mock.calls.map(([n]) => n).filter((n) => n.type === 'RETURN_REFUND_DUE');
    await vi.waitFor(() => expect(dueAlerts()).toHaveLength(1));
    const due = dueAlerts();
    expect(due[0]).toMatchObject({ recipientId: admin._id, recipientType: 'admin', url: '/admin/returns' });

    // The seller cannot push it.
    const blocked = makeRes();
    await processReturnRefund(asVendor(vendor, { returnId }, { method: 'WALLET' }), blocked);
    expect(blocked.status).toHaveBeenCalledWith(403);
    expect(body(blocked).code).toBe('ADMIN_PROCESSES_REFUNDS');

    // It is counted on the admin's Returns badge until it is paid.
    expect(await ReturnRequest.countDocuments({ _id: waiting._id, ...ADMIN_ACTION_RETURN_QUERY })).toBe(1);

    const noMethod = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }), noMethod);
    expect(body(noMethod).code).toBe('REFUND_METHOD_REQUIRED');

    await SellerLedger.create({
      vendorId: vendor._id, type: 'ORDER_CREDIT', amount: 450, status: 'ON_HOLD', holdUntil: new Date(Date.now() + 86400000),
      orderId: order._id, orderCode: order.orderId, paymentMode: 'COD', idempotencyKey: `ORDER_CREDIT_${order._id}`,
    });
    const walletBefore = await Wallet.findOne({ ownerId: customer._id });
    const paid = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'WALLET' }), paid);
    expect(body(paid).success).toBe(true);

    const done = await ReturnRequest.findOne({ returnId });
    expect(done.status).toBe('COMPLETED');
    expect(done.refund).toMatchObject({ status: 'COMPLETED', method: 'WALLET', bearer: 'ADMIN' });
    const walletAfter = await Wallet.findOne({ ownerId: customer._id });
    expect(walletAfter.balance).toBe(walletBefore.balance + 236);
    // The seller's held credit carries the matching reversal, also held.
    const reversal = await SellerLedger.findOne({ orderId: order._id, type: 'ORDER_REVERSAL' });
    expect(reversal).toMatchObject({ amount: -236, status: 'ON_HOLD' });
    // Stock went back on the shelf and the order line records the return.
    const reloaded = await Order.findById(order._id);
    expect(reloaded.items[0].returnedQuantity).toBe(1);
    expect(reloaded.refundedAmount).toBe(236);
    expect(await ReturnRequest.countDocuments({ _id: done._id, ...ADMIN_ACTION_RETURN_QUERY })).toBe(0);

    // A second press can never pay twice.
    const again = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'WALLET' }), again);
    expect(body(again).code).toBe('ALREADY_REFUNDED');
    expect((await Wallet.findOne({ ownerId: customer._id })).balance).toBe(walletAfter.balance);
  });

  it('records a UPI or bank refund admin sent by hand, with its UTR, without touching the wallet', async () => {
    const admin = await AdminUser.create({ name: 'Admin', email: 'upi@zeebac.com', passwordHash: 'x', isActive: true });
    const { customer, returnId, order } = await collected({ paymentMethod: 'ONLINE', paidOnline: true });
    const walletBefore = await Wallet.findOne({ ownerId: customer._id });

    const noRef = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'UPI' }), noRef);
    expect(body(noRef).code).toBe('REFUND_REFERENCE_REQUIRED');

    const paid = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'UPI', transactionReference: 'UTR998877' }), paid);
    expect(body(paid).success).toBe(true);
    const done = await ReturnRequest.findOne({ returnId });
    expect(done.refund).toMatchObject({ status: 'COMPLETED', method: 'UPI', transactionReference: 'UTR998877' });
    expect((await Wallet.findOne({ ownerId: customer._id })).balance).toBe(walletBefore.balance);
    const reloaded = await Order.findById(order._id);
    expect(reloaded.refunds.at(-1)).toMatchObject({ refundId: 'UPI-UTR998877', amount: 236, status: 'PROCESSED' });

    // The customer is told where it went.
    const told = sendNotification.mock.calls.map(([n]) => n).filter((n) => n.recipientType === 'customer' && n.title === 'Return refund sent');
    expect(told.at(-1).message).toContain('UTR998877');
  });

  it('waits until the item is actually back before it can be refunded', async () => {
    const admin = await AdminUser.create({ name: 'Admin', email: 'early@zeebac.com', passwordHash: 'x', isActive: true });
    const { vendor, customer, order } = await setup();
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      created
    );
    const returnId = body(created).data.returnId;
    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const early = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'WALLET' }), early);
    expect(body(early).code).toBe('RETURN_NOT_RECEIVED');
  });

  it('takes back the cashback on returned items and returns redeemed points from the store', async () => {
    sendNotification.mockClear();
    const admin = await AdminUser.create({ name: 'Admin', email: 'coins@zeebac.com', passwordHash: 'x', isActive: true });
    const ctx = await setup();
    // Delivered with 20 cashback points given and 50 points redeemed (credited to the store).
    await Order.updateOne(
      { _id: ctx.order._id },
      { $set: { totalCashbackPoints: 20, cashbackIssued: 20, cashbackSettled: true, pointsRedeemed: 50, redemptionCoinsCredited: 50, finalPayableAmount: 512 } }
    );
    await Wallet.create({ ownerId: ctx.vendor._id, ownerType: 'Vendor', ownerZeebacId: ctx.vendor.zeebacId, balance: 100 });

    const created = makeRes();
    await createReturnRequest(
      asCustomer(ctx.customer, { orderId: ctx.order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      created
    );
    const returnId = body(created).data.returnId;
    // 1 of 2 bottles: half its 20 cashback points; 200/450 of the 50 redeemed points.
    expect(body(created).data.refund).toMatchObject({ pointsReversal: 10, pointsRefund: 22.22, totalAmount: 213.78 });

    await approveReturn(asVendor(ctx.vendor, { returnId }), makeRes());
    const approved = await ReturnRequest.findOne({ returnId });
    await receiveInStoreReturn(asVendor(ctx.vendor, { returnId }, { otp: approved.pickup.customerOtp }), makeRes());
    await qualityCheckReturn(asVendor(ctx.vendor, { returnId }, { result: 'PASSED' }), makeRes());
    // The in-store refund is due once the seller has checked the item.
    await vi.waitFor(() => expect(sendNotification.mock.calls.some(([n]) => n.type === 'RETURN_REFUND_DUE')).toBe(true));

    const paid = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'WALLET' }), paid);
    expect(body(paid).success).toBe(true);

    const done = await ReturnRequest.findOne({ returnId });
    expect(done.refund).toMatchObject({ cashbackReversed: 10, storeCoinsReversed: 22.22, totalAmount: 213.78 });
    // Customer: -10 cashback, +22.22 points back, +213.78 cash.
    expect((await Wallet.findOne({ ownerId: ctx.customer._id })).balance).toBe(726);
    // Store: +10 cashback coins back, -22.22 redeemed coins.
    expect((await Wallet.findOne({ ownerId: ctx.vendor._id, ownerType: 'Vendor' })).balance).toBe(87.78);
  });
});

describe('Only the returnable items hold the seller\'s money', () => {
  // setup(): a returnable Steel Bottle (2 × ₹200) and a non-returnable Fresh Milk
  // (₹50). Seller share ₹450, no commission: ₹400 is held, ₹50 is paid out.
  const heldPart = (order) => SellerLedger.findOne({ orderId: order._id, type: 'ORDER_CREDIT', returnHoldPart: true });
  const freePart = (order) => SellerLedger.findOne({ orderId: order._id, type: 'ORDER_CREDIT', returnHoldPart: { $ne: true } });

  it('holds just the returnable share for the window, keeps it while a return is open, then releases it', async () => {
    const { vendor, customer, order } = await setup({ paymentMethod: 'ONLINE', paidOnline: true, deliveredDaysAgo: 0 });
    const fresh = await Order.findById(order._id);
    await creditSellerForDeliveredOrder(fresh);
    await fresh.save();

    expect(await freePart(order)).toMatchObject({ amount: 50, status: 'AVAILABLE' });
    const held = await heldPart(order);
    expect(held).toMatchObject({ amount: 400, status: 'ON_HOLD', codPending: false });
    expect(held.holdUntil.getTime()).toBeGreaterThan(Date.now() + 6 * 86400000);
    expect((await getSellerBalance(vendor._id)).withdrawable).toBe(50);
    expect((await Order.findById(order._id)).financials.returnHoldAmount).toBe(400);

    // Still inside the window: nothing more is released.
    expect(await runSellerReturnHoldSweep(new Date())).toBe(0);

    // A return opened in the window keeps it held past the window's end.
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      created
    );
    const later = new Date(Date.now() + 8 * 86400000);
    expect(await runSellerReturnHoldSweep(later)).toBe(0);

    // Once that return is finished and the window is gone, the rest is the seller's.
    await rejectReturn(asVendor(vendor, { returnId: body(created).data.returnId }, { reason: 'Item used' }), makeRes());
    expect(await runSellerReturnHoldSweep(later)).toBe(1);
    expect((await heldPart(order)).status).toBe('AVAILABLE');
    expect((await getSellerBalance(vendor._id)).withdrawable).toBe(450);
  });

  it('takes a refund out of the held share first, then the rest', async () => {
    const { order } = await setup({ paymentMethod: 'ONLINE', paidOnline: true, deliveredDaysAgo: 0 });
    const fresh = await Order.findById(order._id);
    await creditSellerForDeliveredOrder(fresh);
    await fresh.save();
    const held = await heldPart(order);
    const free = await freePart(order);

    await reverseOrderCredit({ order: fresh, amount: 236, reason: 'Return 1', idempotencyKey: 'R1' });
    const first = await SellerLedger.find({ orderId: order._id, type: 'ORDER_REVERSAL' });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ amount: -236, status: 'ON_HOLD' });
    expect(String(first[0].creditEntryId)).toBe(String(held._id));

    // The same key never reverses twice.
    expect(await reverseOrderCredit({ order: fresh, amount: 236, reason: 'Return 1', idempotencyKey: 'R1' })).toBeNull();

    // More than is held left: ₹164 from the held share, ₹36 from the paid-out part.
    await reverseOrderCredit({ order: fresh, amount: 200, reason: 'Return 2', idempotencyKey: 'R2' });
    const second = await SellerLedger.find({ orderId: order._id, type: 'ORDER_REVERSAL', note: 'Return 2' }).sort({ amount: 1 });
    expect(second.map((r) => [r.amount, String(r.creditEntryId)])).toEqual([
      [-164, String(held._id)],
      [-36, String(free._id)],
    ]);
  });

  it('confirming COD cash pays out the non-returnable share but keeps the returnable share held', async () => {
    const { vendor, order } = await setup({ paymentMethod: 'CASH', deliveredDaysAgo: 0 });
    const fresh = await Order.findById(order._id);
    await creditSellerForDeliveredOrder(fresh);
    await fresh.save();
    expect((await freePart(order)).status).toBe('ON_HOLD');

    const result = await releaseCodCredits({ orderIds: [String(order._id)], adminId: vendor._id });
    expect(result.released[0]).toMatchObject({ availableNow: 50, heldAmount: 400 });
    expect(await freePart(order)).toMatchObject({ status: 'AVAILABLE', codPending: false });
    expect(await heldPart(order)).toMatchObject({ status: 'ON_HOLD', codPending: false });

    expect(await runSellerReturnHoldSweep(new Date(Date.now() + 8 * 86400000))).toBe(1);
    expect((await heldPart(order)).status).toBe('AVAILABLE');
  });

  it('holds nothing when nothing on the order can be returned', async () => {
    const { order, nonReturnable } = await setup({ paymentMethod: 'ONLINE', paidOnline: true, deliveredDaysAgo: 0 });
    const fresh = await Order.findById(order._id);
    fresh.items = [{ productId: nonReturnable._id, name: 'Fresh Milk', price: 50, quantity: 1, taxAmount: 0, cashbackPoints: 0 }];
    await creditSellerForDeliveredOrder(fresh);
    const credits = await SellerLedger.find({ orderId: order._id, type: 'ORDER_CREDIT' });
    expect(credits).toHaveLength(1);
    expect(credits[0].status).toBe('AVAILABLE');
    expect(credits[0].holdUntil).toBeFalsy();
  });
});

describe('A store that owes a direct refund is reminded until it pays', () => {
  it('reminds the store daily once the item is back, escalates to admin, and stops when recorded', async () => {
    await AdminUser.create({ name: 'Admin', email: 'remind@zeebac.com', passwordHash: 'x', isActive: true });
    const { vendor, customer, order } = await setup({ paymentMethod: 'UPI_INTENT' });
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      created
    );
    const returnId = body(created).data.returnId;
    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const approved = await ReturnRequest.findOne({ returnId });
    await receiveInStoreReturn(asVendor(vendor, { returnId }, { otp: approved.pickup.customerOtp }), makeRes());

    // The store's Returns badge counts it while the refund is owed.
    const count = makeRes();
    await getSellerReturnCount(asVendor(vendor), count);
    expect(body(count).data.pending).toBe(1);

    sendNotification.mockClear();
    const hours = (h) => new Date(Date.now() + h * 3600000);
    const reminders = () => sendNotification.mock.calls.map(([n]) => n).filter((n) => n.type === 'RETURN_REFUND_DUE');

    expect(await runSellerRefundReminderSweep(hours(1))).toBe(0); // just received: not yet
    expect(await runSellerRefundReminderSweep(hours(25))).toBe(1);
    expect(reminders()[0]).toMatchObject({ recipientId: vendor._id, recipientType: 'vendor', url: '/vendor/returns' });
    expect(reminders()[0].message).toContain('asha@okaxis');
    expect(await runSellerRefundReminderSweep(hours(26))).toBe(0); // once a day only
    expect(await runSellerRefundReminderSweep(hours(50))).toBe(1);
    expect(reminders().some((n) => n.recipientType === 'admin')).toBe(false);
    expect(await runSellerRefundReminderSweep(hours(75))).toBe(1);
    // Third reminder: admin is told too.
    expect(reminders().filter((n) => n.recipientType === 'admin')).toHaveLength(1);

    await recordSellerDirectRefund(
      asVendor(vendor, { returnId }, { method: 'UPI', transactionReference: 'UTR4455' }),
      makeRes()
    );
    expect(await runSellerRefundReminderSweep(hours(200))).toBe(0);
  });
});

describe('The rider verifies the item against the customer\'s photos', () => {
  /** Walk a RIDER return up to the point where the rider is at the door. */
  const upToDoorstep = async ({ paymentMethod = 'CASH', paidOnline = false, failedReturnRiderPayment = 30 } = {}) => {
    const ctx = await setup({ paymentMethod, paidOnline, failedReturnRiderPayment });
    const { vendor, customer, order } = ctx;
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'RIDER', reason: 'DAMAGED' }),
      created
    );
    const returnId = body(created).data.returnId;
    await payPickupFee(customer, returnId);
    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const rider = await DeliveryPartner.create({
      riderId: `ZBR-${Math.floor(100000 + Math.random() * 899999)}`,
      name: 'Rider Veri',
      fullName: 'Rider Veri',
      phone: `73${Math.floor(10000000 + Math.random() * 89999999)}`,
      status: 'AVAILABLE',
    });
    await assignReturnRider(asVendor(vendor, { returnId }, { riderId: rider._id }), makeRes());
    const assigned = await ReturnRequest.findOne({ returnId });
    return { ...ctx, returnId, rider, assigned };
  };

  const asRider = (rider, returnId, bodyData = {}) => ({
    user: { id: rider._id, role: 'delivery_partner' },
    params: { returnId },
    body: bodyData,
  });

  it('SAME records the verdict and accepts the return, leaving the refund for admin', async () => {
    const { rider, returnId, assigned, customer } = await upToDoorstep();
    const walletBefore = await Wallet.findOne({ ownerId: customer._id });

    const res = makeRes();
    await riderPickupReturn(asRider(rider, returnId, { otp: assigned.pickup.customerOtp, proofImage: 'https://cdn.zeebac.test/door.jpg' }), res);
    expect(body(res).success).toBe(true);

    const doc = await ReturnRequest.findOne({ returnId });
    expect(doc.pickupVerification).toMatchObject({ result: 'SAME', verifiedByName: 'Rider Veri' });
    expect(doc.pickupVerification.verifiedAt).toBeTruthy();
    expect(doc.pickup.proofImage).toBe('https://cdn.zeebac.test/door.jpg');
    // Accepted, with no seller quality check — but nothing is paid until admin
    // processes the refund by hand.
    expect(doc.status).toBe('PICKED_UP');
    expect(doc.refund.status).toBe('PENDING');
    expect(doc.qualityCheck?.result).toBeUndefined();
    const walletAfter = await Wallet.findOne({ ownerId: customer._id });
    expect(walletAfter.balance).toBe(walletBefore.balance);
    // The performed collection was paid for, so that fee is kept, not refunded.
    expect(doc.pickupFee.status).toBe('PAID');
  });

  it('NOT_SAME collects nothing, charges nothing, refunds nothing and pays the rider', async () => {
    const { rider, returnId, customer, returnable } = await upToDoorstep({ failedReturnRiderPayment: 45 });
    const walletBefore = await Wallet.findOne({ ownerId: customer._id });

    const missing = makeRes();
    await riderRejectReturnPickup(asRider(rider, returnId, {}), missing);
    expect(body(missing).code).toBe('VERIFICATION_REASON_REQUIRED');

    const res = makeRes();
    await riderRejectReturnPickup(
      asRider(rider, returnId, { reason: 'Customer showed a different bottle', proofImage: '/uploads/mismatch.jpg' }),
      res
    );
    expect(body(res).success).toBe(true);

    const doc = await ReturnRequest.findOne({ returnId });
    expect(doc.status).toBe('PICKUP_FAILED');
    expect(doc.pickupVerification).toMatchObject({
      result: 'NOT_SAME',
      reason: 'Customer showed a different bottle',
      failedPickupPayout: 45,
    });
    // Nothing was collected: no refund, and the pickup charge comes back.
    expect(doc.refund.status).toBe('PENDING');
    expect(doc.refund.totalAmount).toBe(0);
    expect(doc.pickupFee.status).toBe('REFUNDED');
    expect(doc.pickupFee.refundedAmount).toBe(49);
    // The wallet only moved by that returned pickup charge, not by any refund.
    const walletAfter = await Wallet.findOne({ ownerId: customer._id });
    expect(walletAfter.balance).toBe(walletBefore.balance + 49);
    // Stock stays where it was — the goods never came back.
    expect((await Product.findById(returnable._id)).stock).toBe(10);

    // Admin pays the rider the configured amount for the wasted trip.
    const paidRider = await DeliveryPartner.findById(rider._id);
    expect(paidRider.totalEarnings).toBe(45);
    expect(paidRider.earningsLedger[0]).toMatchObject({ type: 'RETURN_FAILED_PICKUP_PAYOUT', amount: 45, orderId: doc.returnId });
  });

  it('lets the customer raise a fresh return after a failed pickup', async () => {
    const { customer, order, rider, returnId } = await upToDoorstep();
    await riderRejectReturnPickup(asRider(rider, returnId, { reason: 'Different item' }), makeRes());

    // A closed failed pickup must not block the order forever.
    const again = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      again
    );
    expect(body(again).success).toBe(true);
    expect(body(again).data.returnId).not.toBe(returnId);
  });

  it('leaves the rider free to take new deliveries while carrying the parcel', async () => {
    const { rider, returnId, assigned, vendor, customer } = await upToDoorstep();
    await riderPickupReturn(asRider(rider, returnId, { otp: assigned.pickup.customerOtp }), makeRes());

    // Collected: the parcel is in the rider's bag.
    const carrying = await ReturnRequest.findOne({ returnId });
    expect(carrying.status).toBe('PICKED_UP');
    expect(carrying.pickup.pickedUpAt).toBeTruthy();
    expect(carrying.pickup.handedOverAt).toBeFalsy();

    // Carrying a return must not look like an active delivery, because that is
    // exactly what the accept-order gate reads.
    const holder = await DeliveryPartner.findById(rider._id);
    expect(holder.activeOrderId).toBeFalsy();
    expect(holder.status).not.toBe('BUSY');

    // And prove it for real: a fresh delivery is still acceptable.
    await DeliveryPartner.updateOne(
      { _id: rider._id },
      { $set: { isOnline: true, applicationStatus: 'APPROVED', status: 'AVAILABLE', cashInHand: 0 } }
    );
    const freshOrder = await Order.create({
      orderId: `ZBC-CARRY${seq}`,
      customerId: customer._id,
      customerName: customer.name,
      customerPhone: customer.phone,
      vendorId: vendor._id,
      vendorZeebacId: vendor.zeebacId,
      storeName: vendor.storeName,
      items: [{ name: 'Soap', price: 40, quantity: 1 }],
      itemTotal: 40,
      totalAmount: 40,
      finalPayableAmount: 40,
      orderStatus: 'CONFIRMED',
      fulfillmentType: 'delivery',
      paymentMethod: 'CASH',
    });

    const accepted = makeRes();
    await acceptDeliveryOrder(
      { user: { id: rider._id, role: 'delivery_partner' }, params: { id: String(freshOrder._id) }, body: {} },
      accepted
    );
    expect(body(accepted).success).toBe(true);

    // The pending drop-off is still listed, as its own job.
    const listed = makeRes();
    await getRiderReturns({ user: { id: rider._id, role: 'delivery_partner' }, query: {} }, listed);
    const row = body(listed).data.find((r) => r.returnId === returnId);
    expect(row).toMatchObject({
      stage: 'DROP_OFF',
      blocksNewOrders: false,
      awaitingOtpFrom: 'SELLER',
      requiresVerification: false,
      // Admin has not paid the refund yet; custody and money are tracked apart.
      refundSettled: false,
    });
    expect(row.dropOffStoreName).toBe('Return Test Store');
    expect(row.carryingSince).toBeTruthy();
  });

  it('refuses a mismatch report once the item has already been collected', async () => {
    const { rider, returnId, assigned } = await upToDoorstep();
    await riderPickupReturn(asRider(rider, returnId, { otp: assigned.pickup.customerOtp }), makeRes());

    const res = makeRes();
    await riderRejectReturnPickup(asRider(rider, returnId, { reason: 'Changed my mind' }), res);
    expect(body(res).code).toBe('INVALID_RETURN_TRANSITION');
  });

  it('pays the rider the collection fee once, however often handover is retried', async () => {
    const { rider, returnId, assigned } = await upToDoorstep();
    await riderPickupReturn(asRider(rider, returnId, { otp: assigned.pickup.customerOtp }), makeRes());

    const first = makeRes();
    await riderHandoverReturn(asRider(rider, returnId, { otp: assigned.pickup.sellerOtp }), first);
    expect(body(first).success).toBe(true);
    const again = makeRes();
    await riderHandoverReturn(asRider(rider, returnId, { otp: assigned.pickup.sellerOtp }), again);
    expect(body(again).code).toBe('ALREADY_HANDED_OVER');

    const paidRider = await DeliveryPartner.findById(rider._id);
    expect(paidRider.totalEarnings).toBe(30);
    expect(paidRider.earningsLedger.filter((e) => e.type === 'RETURN_PICKUP_PAYOUT')).toHaveLength(1);
    const doc = await ReturnRequest.findOne({ returnId });
    expect(doc.status).toBe('HANDED_TO_SELLER');
    expect(doc.pickup.handedOverAt).toBeTruthy();
  });
});

describe('A received return can no longer be rejected by the seller', () => {
  it('refuses a FAILED quality check outright', async () => {
    const { vendor, customer, order } = await setup();
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'RIDER', reason: 'QUALITY_ISSUE' }),
      created
    );
    const returnId = body(created).data.returnId;
    await payPickupFee(customer, returnId);
    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const rider = await DeliveryPartner.create({
      riderId: `ZBR-${Math.floor(100000 + Math.random() * 899999)}`,
      name: 'Rider Mo',
      fullName: 'Rider Mo',
      phone: `74${Math.floor(10000000 + Math.random() * 89999999)}`,
      status: 'AVAILABLE',
    });
    await assignReturnRider(asVendor(vendor, { returnId }, { riderId: rider._id }), makeRes());
    const assigned = await ReturnRequest.findOne({ returnId });
    await riderPickupReturn(
      { user: { id: rider._id, role: 'delivery_partner' }, params: { returnId }, body: { otp: assigned.pickup.customerOtp } },
      makeRes()
    );
    await riderHandoverReturn(
      { user: { id: rider._id, role: 'delivery_partner' }, params: { returnId }, body: { otp: assigned.pickup.sellerOtp } },
      makeRes()
    );

    const res = makeRes();
    await qualityCheckReturn(
      asVendor(vendor, { returnId }, { result: 'FAILED', note: 'Item was used' }),
      res
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('RETURN_QC_REJECTION_REMOVED');

    // The rider accepted it at the door, so it stays accepted, full refund due.
    const doc = await ReturnRequest.findOne({ returnId });
    expect(doc.status).toBe('HANDED_TO_SELLER');
    expect(doc.refund.status).toBe('PENDING');
    expect(doc.refund.totalAmount).toBe(236);
  });

  it('records a later quality check without shrinking a rider-verified refund', async () => {
    const { vendor, customer, order } = await setup();
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'RIDER', reason: 'QUALITY_ISSUE' }),
      created
    );
    const returnId = body(created).data.returnId;
    await payPickupFee(customer, returnId);
    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const rider = await DeliveryPartner.create({
      riderId: `ZBR-${Math.floor(100000 + Math.random() * 899999)}`,
      name: 'Rider Qc',
      fullName: 'Rider Qc',
      phone: `72${Math.floor(10000000 + Math.random() * 89999999)}`,
      status: 'AVAILABLE',
    });
    await assignReturnRider(asVendor(vendor, { returnId }, { riderId: rider._id }), makeRes());
    const assigned = await ReturnRequest.findOne({ returnId });
    await riderPickupReturn(
      { user: { id: rider._id, role: 'delivery_partner' }, params: { returnId }, body: { otp: assigned.pickup.customerOtp } },
      makeRes()
    );
    await riderHandoverReturn(
      { user: { id: rider._id, role: 'delivery_partner' }, params: { returnId }, body: { otp: assigned.pickup.sellerOtp } },
      makeRes()
    );

    // PARTIAL is still accepted as a record, but it may not shrink the refund.
    const res = makeRes();
    await qualityCheckReturn(
      asVendor(vendor, { returnId }, { result: 'PARTIAL', note: 'Minor scuff', itemResults: [{ index: 0, qcResult: 'FAILED' }] }),
      res
    );
    expect(body(res).success).toBe(true);
    const doc = await ReturnRequest.findOne({ returnId });
    expect(doc.qualityCheck.result).toBe('PARTIAL');
    expect(doc.refund.totalAmount).toBe(236);
    expect(doc.items[0].qcResult).toBe('PASSED');
  });
});

describe('Orders paid straight to the seller are refunded by the seller', () => {
  it('offers only a store drop-off and refuses a home pickup', async () => {
    const { customer, order } = await setup({ paymentMethod: 'UPI_INTENT' });

    const elig = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), elig);
    const options = body(elig).data.pickupOptions;
    expect(body(elig).data.sellerDirectRefund).toBe(true);
    expect(options.find((o) => o.mode === 'RIDER')).toMatchObject({ available: false });
    expect(options.find((o) => o.mode === 'RIDER').unavailableReason).toMatch(/directly to the store/i);
    expect(options.find((o) => o.mode === 'IN_STORE')).toMatchObject({ available: true, fee: 0 });

    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'RIDER', reason: 'DAMAGED' }),
      res
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('RIDER_PICKUP_UNAVAILABLE');
  });

  it('treats cash at a store pickup as money the seller already holds', async () => {
    const { customer, order } = await setup({ paymentMethod: 'CASH', fulfillmentType: 'pickup' });
    const elig = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), elig);
    expect(body(elig).data.sellerDirectRefund).toBe(true);
    expect(body(elig).data.pickupOptions.find((o) => o.mode === 'RIDER').available).toBe(false);
  });

  it('records the seller\'s own UPI refund without crediting the wallet', async () => {
    const { vendor, customer, order, returnable } = await setup({ paymentMethod: 'UPI_INTENT' });
    const created = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      created
    );
    const returnId = body(created).data.returnId;
    expect(body(created).data.refund).toMatchObject({ bearer: 'SELLER', method: 'SELLER_DIRECT' });

    await approveReturn(asVendor(vendor, { returnId }), makeRes());
    const approved = await ReturnRequest.findOne({ returnId });
    await receiveInStoreReturn(asVendor(vendor, { returnId }, { otp: approved.pickup.customerOtp }), makeRes());

    // The platform refund path is closed for this money — ZeeBac never held it.
    const admin = await AdminUser.create({ name: 'Admin', email: 'direct@zeebac.com', passwordHash: 'x', isActive: true });
    const viaPlatform = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId }, { method: 'WALLET' }), viaPlatform);
    expect(body(viaPlatform).code).toBe('SELLER_DIRECT_REFUND');

    // A UPI refund has to carry its reference, or it is not auditable.
    const noRef = makeRes();
    await recordSellerDirectRefund(asVendor(vendor, { returnId }, { method: 'UPI' }), noRef);
    expect(body(noRef).code).toBe('REFUND_REFERENCE_REQUIRED');

    const tooMuch = makeRes();
    await recordSellerDirectRefund(
      asVendor(vendor, { returnId }, { method: 'CASH', amount: 5000 }),
      tooMuch
    );
    expect(body(tooMuch).code).toBe('REFUND_AMOUNT_TOO_HIGH');

    const walletBefore = await Wallet.findOne({ ownerId: customer._id });
    const res = makeRes();
    await recordSellerDirectRefund(
      asVendor(vendor, { returnId }, { method: 'UPI', transactionReference: 'UTR998877', note: 'Paid at counter' }),
      res
    );
    expect(body(res).success).toBe(true);

    const doc = await ReturnRequest.findOne({ returnId });
    expect(doc.status).toBe('COMPLETED');
    expect(doc.refund.status).toBe('REFUNDED_BY_SELLER');
    expect(doc.sellerRefund).toMatchObject({
      method: 'UPI',
      amount: 236,
      transactionReference: 'UTR998877',
      confirmedBy: 'SELLER',
    });
    // No ZeeBac wallet credit, and no seller ledger reversal: the seller was
    // never credited for this order, so there is nothing to reverse.
    const walletAfter = await Wallet.findOne({ ownerId: customer._id });
    expect(walletAfter.balance).toBe(walletBefore.balance);
    expect(await SellerLedger.findOne({ orderId: order._id, type: 'ORDER_REVERSAL' })).toBeNull();
    // The goods are still restocked and the order line marked returned.
    expect((await Product.findById(returnable._id)).stock).toBe(11);
    expect((await Order.findById(order._id)).items[0].returnedQuantity).toBe(1);

    // And it cannot be refunded twice.
    const twice = makeRes();
    await recordSellerDirectRefund(
      asVendor(vendor, { returnId }, { method: 'CASH', amount: 100 }),
      twice
    );
    expect(body(twice).code).toBe('ALREADY_REFUNDED');
  });
});

describe('Home pickup is withdrawn when the fee would swallow the refund', () => {
  it('offers only the free store drop-off, and refuses a rider pickup', async () => {
    // The whole returnable line is worth ₹472, so a ₹500 pickup charge can never
    // be worth paying, however many units the customer ends up choosing.
    const { customer, order } = await setup({ returnPickupFee: 500 });

    const elig = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), elig);
    const rider = body(elig).data.pickupOptions.find((o) => o.mode === 'RIDER');
    expect(rider).toMatchObject({ available: false, fee: 500 });
    expect(rider.unavailableReason).toMatch(/not worth it/i);
    expect(body(elig).data.pickupOptions.find((o) => o.mode === 'IN_STORE')).toMatchObject({ available: true, fee: 0 });

    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'RIDER', reason: 'DAMAGED' }),
      res
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('RIDER_PICKUP_UNAVAILABLE');

    // The free drop-off is still open.
    const store = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      store
    );
    expect(body(store).success).toBe(true);
  });

  it('still allows a rider pickup when the refund comfortably beats the fee', async () => {
    const { customer, order } = await setup({ returnPickupFee: 49 });
    const elig = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), elig);
    expect(body(elig).data.pickupOptions.find((o) => o.mode === 'RIDER')).toMatchObject({ available: true, fee: 49 });
  });
});

describe('Cancellation window depends on the merchant type', () => {
  it('lets a grocery customer cancel after the store accepted', async () => {
    const { customer, order } = await setup({ storeCategory: 'Groceries & Supermarkets' });
    order.orderStatus = 'PREPARING';
    await order.save();

    const res = makeRes();
    await cancelOrderByCustomer(asCustomer(customer, { orderId: order.orderId }, { reason: 'Changed my mind' }), res);
    expect(body(res).success).toBe(true);
    const cancelled = await Order.findById(order._id);
    expect(cancelled.orderStatus).toBe('CANCELLED');
  });

  it('stops a restaurant customer once the kitchen has the order', async () => {
    const { customer, order } = await setup({ storeCategory: 'Restaurants & Cafes' });
    order.orderStatus = 'PREPARING';
    await order.save();

    const res = makeRes();
    await cancelOrderByCustomer(asCustomer(customer, { orderId: order.orderId }, { reason: 'Changed my mind' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('STORE_ALREADY_ACCEPTED');
  });

  it('stops any customer once a rider already has the parcel', async () => {
    const { customer, order } = await setup({ storeCategory: 'Groceries & Supermarkets' });
    order.orderStatus = 'OUT_FOR_DELIVERY';
    await order.save();

    const res = makeRes();
    await cancelOrderByCustomer(asCustomer(customer, { orderId: order.orderId }, { reason: 'Changed my mind' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('The customer chooses how to send it back', () => {
  const raise = async (customer, order, pickupMode = 'IN_STORE') => {
    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode, reason: 'DAMAGED' }),
      res
    );
    return body(res).data;
  };

  it('offers both methods with the admin fee, and the shop address for either', async () => {
    const { customer, order } = await setup({ returnPickupFee: 59 });
    const res = makeRes();
    await getOrderReturnEligibility(asCustomer(customer, { orderId: order.orderId }), res);

    const data = body(res).data;
    // The pickup charge must be on screen before they commit to anything.
    expect(data.pickupOptions).toEqual([
      expect.objectContaining({ mode: 'RIDER', fee: 59 }),
      expect.objectContaining({ mode: 'IN_STORE', fee: 0 }),
    ]);
    // Needed either way: to judge whether a free drop-off is worth the trip.
    expect(data.returnLocation).toMatchObject({
      storeName: 'Return Test Store',
      fullAddress: '12 Nehru Road',
      city: 'Kanpur',
      pincode: '208001',
    });
  });

  it('refuses to guess the method when the customer did not pick one', async () => {
    const { customer, order } = await setup();
    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], reason: 'DAMAGED' }),
      res
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('RETURN_PICKUP_MODE_REQUIRED');
  });

  it('charges the admin fee for home pickup and nothing for a store drop-off', async () => {
    const { customer, order } = await setup({ returnPickupFee: 59 });

    const home = await raise(customer, order, 'RIDER');
    expect(home.pickupMode).toBe('RIDER');
    expect(home.pickupFee).toMatchObject({ amount: 59, status: 'PENDING', razorpayOrderId: 'order_ret_fee_1' });

    await ReturnRequest.deleteMany({});
    const store = await raise(customer, order, 'IN_STORE');
    expect(store.pickupMode).toBe('IN_STORE');
    expect(store.pickupFee).toMatchObject({ amount: 0, status: 'NOT_APPLICABLE' });
  });

  it('surfaces unpaid home pickup to vendor, allows approval first, and blocks rider assignment until customer pays pickup fee', async () => {
    const { vendor, customer, order } = await setup();
    const doc = await raise(customer, order, 'RIDER');
    const rider = await DeliveryPartner.create({
      name: 'Post Approval Rider',
      riderId: `ZBR-PA${Date.now().toString().slice(-6)}`,
      phone: `91${Math.floor(10000000 + Math.random() * 89999999)}`,
    });

    // Vendor sees the return request immediately alongside admin.
    let res = makeRes();
    await listReturns(asVendor(vendor), res);
    expect(body(res).data).toHaveLength(1);

    // Vendor (or admin) can approve before the pickup fee is paid.
    sendNotification.mockClear();
    res = makeRes();
    await approveReturn(asVendor(vendor, { returnId: doc.returnId }), res);
    expect(body(res).data.status).toBe('APPROVED');
    // For RIDER mode, OTP is not revealed until a rider is actually assigned.
    expect(body(res).data.pickup?.customerOtp).toBeFalsy();
    // Customer receives a push notification to pay the pickup delivery charge.
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: customer._id,
        recipientType: 'customer',
        type: 'approval',
        message: expect.stringMatching(/pickup delivery charge/i),
      })
    );

    // Assigning a rider stays blocked until the customer pays the pickup fee.
    res = makeRes();
    await assignReturnRider(asVendor(vendor, { returnId: doc.returnId }, { riderId: rider._id }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('PICKUP_FEE_UNPAID');

    // Once the customer pays after approval, rider assignment succeeds and mints OTP.
    await payPickupFee(customer, doc.returnId);
    res = makeRes();
    await assignReturnRider(asVendor(vendor, { returnId: doc.returnId }, { riderId: rider._id }), res);
    expect(body(res).data.status).toBe('RIDER_ASSIGNED');
    expect(body(res).data.pickup?.customerOtp).toMatch(/^\d{4}$/);
  });

  it('will not take a pickup payment that is short of the fee', async () => {
    const { customer, order } = await setup({ returnPickupFee: 59 });
    const doc = await raise(customer, order, 'RIDER');
    rzpState.paymentAmount = 4900; // ₹49 against a ₹59 charge
    const out = await payPickupFee(customer, doc.returnId);
    rzpState.paymentAmount = 5900;
    expect(out.code).toBe('AMOUNT_MISMATCH');

    const fresh = await ReturnRequest.findOne({ returnId: doc.returnId });
    expect(fresh.pickupFee.status).toBe('PENDING');
  });

  it('refunds the pickup charge when the return is rejected before collection', async () => {
    const { vendor, customer, order } = await setup();
    const doc = await raise(customer, order, 'RIDER');
    await payPickupFee(customer, doc.returnId);

    const res = makeRes();
    await rejectReturn(asVendor(vendor, { returnId: doc.returnId }, { reason: 'Item shows no defect' }), res);
    expect(body(res).data.status).toBe('REJECTED');

    // They paid for a collection that never happened, so the ₹49 goes back.
    const fresh = await ReturnRequest.findOne({ returnId: doc.returnId });
    expect(fresh.pickupFee.status).toBe('REFUNDED');
    expect(fresh.pickupFee.refundedAmount).toBe(49);
    const wallet = await Wallet.findOne({ ownerId: customer._id });
    expect(wallet.balance).toBe(500 + 49);
  });

  it('lets a customer abandon an unpaid pickup and drop it at the store instead', async () => {
    const { customer, order } = await setup();
    const doc = await raise(customer, order, 'RIDER');

    const res = makeRes();
    await switchReturnToStore(asCustomer(customer, { returnId: doc.returnId }), res);
    expect(body(res).data).toMatchObject({ pickupMode: 'IN_STORE' });
    expect(body(res).data.pickupFee).toMatchObject({ amount: 0, status: 'NOT_APPLICABLE' });
  });

  it('will not let a paid pickup be switched to a store drop-off', async () => {
    const { customer, order } = await setup();
    const doc = await raise(customer, order, 'RIDER');
    await payPickupFee(customer, doc.returnId);

    const res = makeRes();
    await switchReturnToStore(asCustomer(customer, { returnId: doc.returnId }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('PICKUP_FEE_PAID');
  });

  it('freezes the mode, the fee and the address onto the request when it is raised', async () => {
    const { customer, order } = await setup({ returnPickupFee: 49 });
    const doc = await raise(customer, order, 'RIDER');
    expect(doc.pickupMode).toBe('RIDER');
    expect(doc.pickupFee.amount).toBe(49);
    expect(doc.returnLocation.fullAddress).toBe('12 Nehru Road');

    // Admin repricing pickups afterwards must not reprice a return already raised.
    await RewardConfig.updateOne({}, { $set: { returnPickupFee: 99 } });
    const fresh = await ReturnRequest.findOne({ returnId: doc.returnId });
    expect(fresh.pickupFee.amount).toBe(49);
    expect(fresh.pickupMode).toBe('RIDER');
  });

  it('refuses to assign a rider to an in-store return', async () => {
    const { vendor, customer, order } = await setup();
    const doc = await raise(customer, order);
    const rider = await DeliveryPartner.create({
      name: 'Return Rider',
      riderId: `ZBR-IS${Date.now().toString().slice(-6)}`,
      phone: `93${Math.floor(10000000 + Math.random() * 89999999)}`,
    });

    let res = makeRes();
    await approveReturn(asVendor(vendor, { returnId: doc.returnId }), res);
    expect(body(res).data.status).toBe('APPROVED');

    res = makeRes();
    await assignReturnRider(asVendor(vendor, { returnId: doc.returnId }, { riderId: rider._id }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('RETURN_IS_IN_STORE');
  });

  it('runs the whole counter journey: approve → verify code → QC → refund', async () => {
    const { vendor, customer, order, returnable } = await setup();
    const doc = await raise(customer, order);

    let res = makeRes();
    await approveReturn(asVendor(vendor, { returnId: doc.returnId }), res);
    const approved = body(res).data;
    // The customer gets a code to read out at the counter; there is no rider leg,
    // so no seller-side OTP is minted.
    expect(approved.pickup.customerOtp).toMatch(/^\d{4}$/);
    expect(approved.pickup.sellerOtp).toBeFalsy();

    // A wrong code must not book the item in.
    res = makeRes();
    await receiveInStoreReturn(asVendor(vendor, { returnId: doc.returnId }, { otp: '0000' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('INVALID_OTP');

    res = makeRes();
    await receiveInStoreReturn(
      asVendor(vendor, { returnId: doc.returnId }, { otp: approved.pickup.customerOtp }),
      res
    );
    const received = body(res).data;
    expect(received.status).toBe('HANDED_TO_SELLER');
    expect(received.pickup.handedOverAt).toBeTruthy();
    // Nobody rode anywhere, so no rider fee is owed on this return.
    expect(received.pickup.riderEarning).toBe(0);
    expect(received.pickup.riderId).toBeFalsy();

    res = makeRes();
    await qualityCheckReturn(asVendor(vendor, { returnId: doc.returnId }, { result: 'PASSED' }), res);
    expect(body(res).data.status).toBe('QUALITY_CHECKED');

    // The seller cannot pay it; admin does, here to the wallet.
    res = makeRes();
    await processReturnRefund(asVendor(vendor, { returnId: doc.returnId }, { method: 'WALLET' }), res);
    expect(body(res).code).toBe('ADMIN_PROCESSES_REFUNDS');
    const admin = await AdminUser.create({ name: 'Admin', email: 'counter@zeebac.com', passwordHash: 'x', isActive: true });
    res = makeRes();
    await processReturnRefund(asAdmin(admin, { returnId: doc.returnId }, { method: 'WALLET' }), res);
    const done = body(res).data;
    expect(done.status).toBe('COMPLETED');
    expect(done.refund.status).toBe('COMPLETED');

    // ₹236 refunded (₹200 + ₹36 GST). No cashback was ever given on this order,
    // so there is none to take back.
    const wallet = await Wallet.findOne({ ownerId: customer._id });
    expect(wallet.balance).toBe(500 + 236);
    const product = await Product.findById(returnable._id);
    expect(product.stock).toBe(11);
    const refreshed = await Order.findById(order._id);
    expect(refreshed.returnSummary.lastStatus).toBe('COMPLETED');
  });

  it('refuses a counter handover on a rider return', async () => {
    const { vendor, customer, order } = await setup();
    const doc = await raise(customer, order, 'RIDER');
    await payPickupFee(customer, doc.returnId);
    let res = makeRes();
    await approveReturn(asVendor(vendor, { returnId: doc.returnId }), res);
    const otp = body(res).data.pickup.customerOtp;

    res = makeRes();
    await receiveInStoreReturn(asVendor(vendor, { returnId: doc.returnId }, { otp }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('RETURN_IS_RIDER');
  });
});

describe('The platform fee is never refunded', () => {
  it('leaves the fee out of the refund total and records it as retained', async () => {
    const { customer, order } = await setup();
    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 2 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      res
    );
    const refund = body(res).data.refund;

    // Both units: 2 × ₹200 + ₹72 GST. The ₹20 platform fee and the ₹40 delivery
    // charge stay with the platform and the rider respectively.
    expect(refund.itemsAmount).toBe(400);
    expect(refund.taxAmount).toBe(72);
    expect(refund.deliveryRefund).toBe(0);
    expect(refund.platformFeeRetained).toBe(20);
    expect(refund.totalAmount).toBe(472);
  });
});

describe('Return proof images (min 1, max 3)', () => {
  it('rejects empty proof images array or more than 3 proof images, and shows 1-3 images to vendor/admin', async () => {
    const { vendor, customer, order } = await setup();

    const emptyRes = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, {
        items: [{ index: 0, quantity: 1 }],
        pickupMode: 'IN_STORE',
        reason: 'DAMAGED',
        images: [],
      }),
      emptyRes
    );
    expect(emptyRes.status).toHaveBeenCalledWith(400);
    expect(body(emptyRes).code).toBe('RETURN_PROOF_REQUIRED');

    const tooManyRes = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, {
        items: [{ index: 0, quantity: 1 }],
        pickupMode: 'IN_STORE',
        reason: 'DAMAGED',
        images: ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg', 'https://cdn.example.com/3.jpg', 'https://cdn.example.com/4.jpg'],
      }),
      tooManyRes
    );
    expect(tooManyRes.status).toHaveBeenCalledWith(400);
    expect(body(tooManyRes).code).toBe('TOO_MANY_PROOF_IMAGES');

    const okRes = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, {
        items: [{ index: 0, quantity: 1 }],
        pickupMode: 'IN_STORE',
        reason: 'DAMAGED',
        images: ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg'],
      }),
      okRes
    );
    expect(okRes.status).toHaveBeenCalledWith(201);
    expect(body(okRes).data.images).toEqual([
      'https://cdn.example.com/1.jpg',
      'https://cdn.example.com/2.jpg',
    ]);

    const vendorListRes = makeRes();
    await listReturns(asVendor(vendor), vendorListRes);
    expect(body(vendorListRes).data[0].images).toEqual([
      'https://cdn.example.com/1.jpg',
      'https://cdn.example.com/2.jpg',
    ]);
  });
});

describe('The seller hears about a new return and sees a count', () => {
  const raise = async (customer, order) => {
    const res = makeRes();
    await createReturnRequest(
      asCustomer(customer, { orderId: order.orderId }, { items: [{ index: 0, quantity: 1 }], pickupMode: 'IN_STORE', reason: 'DAMAGED' }),
      res
    );
    return body(res).data;
  };
  const countFor = async (vendor) => {
    const res = makeRes();
    await getSellerReturnCount(asVendor(vendor), res);
    return body(res).data;
  };
  const sellerCalls = (vendor) =>
    sendNotification.mock.calls.map((c) => c[0]).filter((n) => n.recipientType === 'vendor' && String(n.recipientId) === String(vendor._id));

  it('pushes a return-request alert to the store that opens its Returns page', async () => {
    const { vendor, customer, order } = await setup();
    sendNotification.mockClear();
    const doc = await raise(customer, order);
    await new Promise((r) => setTimeout(r, 50));

    const calls = sellerCalls(vendor);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      type: 'RETURN_REQUEST',
      url: '/vendor/returns',
      data: expect.objectContaining({ returnId: String(doc.returnId), recipientType: 'vendor' }),
    });
    expect(calls[0].message).toContain(`#${order.orderId}`);
  });

  it('counts returns waiting on the seller, and the count drops once they act', async () => {
    const { vendor, customer, order } = await setup();
    expect(await countFor(vendor)).toEqual({ pending: 0, requested: 0, toQualityCheck: 0, toRefund: 0 });

    const doc = await raise(customer, order);
    expect(await countFor(vendor)).toMatchObject({ pending: 1, requested: 1 });

    await approveReturn(asVendor(vendor, { returnId: doc.returnId }), makeRes());
    expect(await countFor(vendor)).toMatchObject({ pending: 0, requested: 0 });

    // Another store never sees this store's returns in its count.
    const other = await Vendor.create({ zeebacId: `ZBV-OTHER-${Date.now()}`, ownerName: 'O', storeName: 'Other', phone: `97${Date.now().toString().slice(-8)}`, status: 'Verified' });
    await ReturnRequest.updateOne({ returnId: doc.returnId }, { status: 'REQUESTED' });
    expect((await countFor(other)).pending).toBe(0);
    expect((await countFor(vendor)).pending).toBe(1);
  });
});
