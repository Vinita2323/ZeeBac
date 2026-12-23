import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Order from '../models/Order.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import RewardConfig from '../models/RewardConfig.js';
import { cancelOrderByCustomer, getCustomerCancelPreview, updateOrderStatus } from './order.controller.js';
import { updateDeliveryOrderStatus } from './delivery.controller.js';
import {
  computeLateCancellationPenalty,
  redemptionBlockedReason,
  getMinRedeemablePoints,
} from '../utils/pointsPolicy.util.js';

const notifyMock = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../services/notification.service.js', () => ({ sendNotification: notifyMock }));
vi.mock('../utils/orderPayment.util.js', async (orig) => ({ ...(await orig()), initiateOrderRefund: vi.fn(async () => { throw new Error('refund must not be called'); }) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
};

let seq = 0;
const setup = async ({ category = 'Groceries & Supermarkets', status = 'OUT_FOR_DELIVERY', paymentMethod = 'CASH', deliveryCharge = 40, totalAmount = 540, itemTotal, pointsRedeemed = 0, paidOnline = false, balance = 0, riderPhone } = {}) => {
  const customerId = oid();
  const vendorId = oid();
  await mongoose.connection.collection('users').insertOne({ _id: customerId, zeebacId: `ZU-${++seq}`, name: 'C', phone: `90000${seq}` });
  await mongoose.connection.collection('vendors').insertOne({ _id: vendorId, zeebacId: `ZV-${seq}`, phone: `80000${seq}`, storeName: 'S', category });
  if (balance !== null) await Wallet.create({ ownerId: customerId, ownerType: 'User', ownerZeebacId: `ZU-${seq}`, balance });
  const _id = oid();
  await Order.collection.insertOne({
    _id,
    orderId: `ORD-P-${seq}`,
    customerId,
    vendorId,
    storeName: 'S',
    vendorZeebacId: 'ZV-1',
    customerName: 'C',
    customerPhone: '9000000000',
    items: [],
    fulfillmentType: 'delivery',
    paymentMethod: paidOnline ? 'ONLINE' : paymentMethod,
    paymentStatus: paidOnline ? 'PAID' : 'PENDING',
    orderStatus: status,
    deliveryCharge,
    // Orders placed from the cart store only the item total in totalAmount.
    totalAmount: itemTotal ?? totalAmount,
    ...(paidOnline ? { razorpay: { status: 'CAPTURED', paymentId: 'pay_x', amountPaid: totalAmount - pointsRedeemed } } : {}),
    finalPayableAmount: totalAmount - pointsRedeemed,
    pointsRedeemed,
    totalCashbackPoints: 0,
    refunds: [],
    riderDetails: riderPhone ? { phone: riderPhone } : {},
  });
  return { _id, orderId: `ORD-P-${seq}`, customerId, vendorId };
};

const balanceOf = async (customerId) => (await Wallet.findOne({ ownerId: customerId }))?.balance;

describe('Penalty calculation rules', () => {
  const order = (o) => ({ fulfillmentType: 'delivery', paymentMethod: 'CASH', orderStatus: 'OUT_FOR_DELIVERY', deliveryCharge: 40, totalAmount: 540, ...o });

  const food = { category: 'Restaurants & Cafes' };
  const grocery = { category: 'Groceries & Supermarkets' };

  it('restaurants: the full order amount; other stores: the delivery charge only', () => {
    expect(computeLateCancellationPenalty(order(), food)).toMatchObject({ applies: true, amount: 540, fromPoints: 540, fromPayment: 0, basis: 'ENTIRE_ORDER' });
    expect(computeLateCancellationPenalty(order(), grocery)).toMatchObject({ applies: true, amount: 40, fromPoints: 40, basis: 'DELIVERY_CHARGE' });
    expect(computeLateCancellationPenalty(order({ orderStatus: 'ARRIVED_AT_CUSTOMER' }), food).amount).toBe(540);
  });

  it('the full order amount is the whole bill, not just the items', () => {
    expect(computeLateCancellationPenalty(order({ totalAmount: 450, finalPayableAmount: 440, pointsRedeemed: 100 }), food).amount).toBe(540);
  });

  it('free delivery: nothing is charged', () => {
    expect(computeLateCancellationPenalty(order({ deliveryCharge: 0 }), grocery)).toMatchObject({ applies: false, amount: 0 });
  });

  it('an online payment covers the charge first, points only the rest', () => {
    const paid = { paymentMethod: 'ONLINE', paymentStatus: 'PAID', finalPayableAmount: 440, pointsRedeemed: 100, razorpay: { status: 'CAPTURED', amountPaid: 440 } };
    expect(computeLateCancellationPenalty(order(paid), food)).toMatchObject({ amount: 540, fromPayment: 440, fromPoints: 100 });
    expect(computeLateCancellationPenalty(order(paid), grocery)).toMatchObject({ amount: 40, fromPayment: 40, fromPoints: 0 });
  });

  it('nothing before Out for Delivery, for unpaid online orders, or for pickup orders', () => {
    for (const st of ['PLACED', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'RIDER_ASSIGNED', 'ARRIVED_AT_PICKUP', 'PICKED_UP']) {
      expect(computeLateCancellationPenalty(order({ orderStatus: st }), food).applies).toBe(false);
    }
    expect(computeLateCancellationPenalty(order({ paymentMethod: 'ONLINE' }), food).applies).toBe(false);
    expect(computeLateCancellationPenalty(order({ fulfillmentType: 'pickup' }), food).applies).toBe(false);
  });
});

const makeRider = async (phone, activeOrderId) => {
  const _id = oid();
  await DeliveryPartner.collection.insertOne({ _id, riderId: `RID-${phone}`, phone, name: 'R', isOnline: true, status: 'BUSY', activeOrderId, totalEarnings: 100, earningsLedger: [] });
  return _id;
};

describe('Customer cancel', () => {
  it('PLACED order: cancelled, no points deducted, redeemed points returned', async () => {
    const o = await setup({ status: 'PLACED', balance: 0, pointsRedeemed: 30 });
    const res = makeRes();
    await cancelOrderByCustomer({ params: { orderId: o.orderId }, user: { id: String(o.customerId) }, body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.pointsDeducted).toBe(0);
    expect(await balanceOf(o.customerId)).toBe(30);
    expect((await Order.findById(o._id)).orderStatus).toBe('CANCELLED');
  });

  const FOOD = 'Restaurants & Cafes';
  const preview = async (o) => {
    const res = makeRes();
    await getCustomerCancelPreview({ params: { orderId: o.orderId }, user: { id: String(o.customerId) } }, res);
    return res.body.data;
  };
  const cancel = async (o, body = {}) => {
    const res = makeRes();
    await cancelOrderByCustomer({ params: { orderId: o.orderId }, user: { id: String(o.customerId) }, body }, res);
    return res;
  };
  // Cancels the way the app does, and checks the preview told the truth.
  const previewAndCancel = async (o) => {
    const shown = await preview(o);
    const res = await cancel(o, { acceptedCharge: shown.charge });
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ charge: shown.charge, pointsDeducted: shown.pointsDeduction, walletRefunded: shown.walletRefund, balanceAfter: shown.balanceAfter });
    expect(await balanceOf(o.customerId)).toBe(shown.balanceAfter);
    expect((await Order.findById(o._id)).orderStatus).toBe('CANCELLED');
    return shown;
  };

  it.each([FOOD, 'Groceries & Supermarkets'])('%s: free at every stage before Out for Delivery', async (category) => {
    for (const status of ['PLACED', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'RIDER_ASSIGNED', 'ARRIVED_AT_PICKUP']) {
      const o = await setup({ status, category, balance: 5 });
      expect(await previewAndCancel(o)).toMatchObject({ canCancel: true, charge: 0, balanceAfter: 5 });
    }
  });

  it('restaurant COD: 500 order with 200 points leaves -300', async () => {
    const o = await setup({ category: FOOD, totalAmount: 500, itemTotal: 430, balance: 200 });
    expect(await previewAndCancel(o)).toMatchObject({ charge: 500, pointsDeduction: 500, balanceAfter: -300 });
    expect((await Order.findById(o._id)).lateCancellationPenalty).toMatchObject({ applied: true, amount: 500, fromPoints: 500, basis: 'ENTIRE_ORDER', stage: 'OUT_FOR_DELIVERY' });
  });

  it('restaurant paid online: the payment is kept, points are not charged on top', async () => {
    const o = await setup({ category: FOOD, totalAmount: 500, paidOnline: true, balance: 200 });
    expect(await previewAndCancel(o)).toMatchObject({ charge: 500, chargeFromPayment: 500, pointsDeduction: 0, walletRefund: 0, balanceAfter: 200 });
    expect((await Order.findById(o._id)).paymentForfeited).toMatchObject({ forfeited: true, amount: 500 });
  });

  it('restaurant part-paid with points: costs the full bill exactly once', async () => {
    const o = await setup({ category: FOOD, totalAmount: 500, pointsRedeemed: 100, paidOnline: true, balance: 200 });
    // 100 points come back and 100 are deducted; the 400 paid online is kept.
    expect(await previewAndCancel(o)).toMatchObject({ charge: 500, chargeFromPayment: 400, pointsDeduction: 100, pointsRefund: 100, balanceAfter: 200 });
  });

  it('packaged COD: only the delivery charge, from points', async () => {
    const o = await setup({ balance: 10 });
    expect(await previewAndCancel(o)).toMatchObject({ charge: 40, pointsDeduction: 40, balanceAfter: -30 });
  });

  it('packaged paid online: refunded less the delivery charge', async () => {
    const o = await setup({ paidOnline: true, balance: 10 });
    expect(await previewAndCancel(o)).toMatchObject({ charge: 40, chargeFromPayment: 40, pointsDeduction: 0, walletRefund: 500, balanceAfter: 510 });
    const saved = await Order.findById(o._id);
    expect(saved).toMatchObject({ paymentStatus: 'REFUNDED', refundedAmount: 500 });
  });

  it('packaged with free delivery: nothing is charged', async () => {
    const o = await setup({ deliveryCharge: 0, balance: 10 });
    expect(await previewAndCancel(o)).toMatchObject({ charge: 0, balanceAfter: 10 });
  });

  it('never charges more than the customer was shown', async () => {
    const o = await setup({ status: 'READY_FOR_PICKUP', category: FOOD, balance: 200 });
    const shown = await preview(o);
    await Order.updateOne({ _id: o._id }, { $set: { orderStatus: 'OUT_FOR_DELIVERY' } });
    for (const body of [{ acceptedCharge: shown.charge }, {}]) {
      const res = await cancel(o, body);
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('CHARGE_CHANGED');
    }
    expect((await Order.findById(o._id)).orderStatus).toBe('OUT_FOR_DELIVERY');
    expect(await balanceOf(o.customerId)).toBe(200);
  });

  it('two taps charge once', async () => {
    const o = await setup({ category: FOOD, totalAmount: 500, balance: 200 });
    const codes = (await Promise.all([cancel(o, { acceptedCharge: 500 }), cancel(o, { acceptedCharge: 500 })])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 400]);
    expect(await balanceOf(o.customerId)).toBe(-300);
  });

  it.each(['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'])('a %s order cannot be cancelled', async (status) => {
    const o = await setup({ status });
    expect((await preview(o)).canCancel).toBe(false);
    expect((await cancel(o, { acceptedCharge: 9999 })).statusCode).toBe(400);
    expect(await balanceOf(o.customerId)).toBe(0);
  });

  it('after Out for Delivery the rider keeps the job until the parcel is returned, and cannot reopen the order', async () => {
    const o = await setup({ balance: 0, riderPhone: '9555555555' });
    const riderId = await makeRider('9555555555', o._id);
    await Order.updateOne({ _id: o._id }, { $set: { deliveryPayout: 35, 'riderDetails.riderId': riderId, 'riderDetails.deliveryOtp': '4321' } });
    expect((await cancel(o, { acceptedCharge: 40 })).statusCode).toBe(200);

    const rider = await DeliveryPartner.findById(riderId);
    expect(rider).toMatchObject({ totalEarnings: 100, status: 'BUSY' });
    expect(String(rider.activeOrderId)).toBe(String(o._id));

    for (const status of ['ARRIVED_AT_PICKUP', 'OUT_FOR_DELIVERY', 'ARRIVED_AT_CUSTOMER', 'DELIVERED']) {
      const res = makeRes();
      await updateDeliveryOrderStatus({ params: { id: String(o._id) }, user: { id: String(riderId) }, body: { status, deliveryOtp: '4321' } }, res);
      expect(res.statusCode).toBe(409);
    }
    expect((await Order.findById(o._id)).orderStatus).toBe('CANCELLED');
    expect((await DeliveryPartner.findById(riderId)).totalEarnings).toBe(100);
  });

  it("another customer cannot cancel someone else's order", async () => {
    const o = await setup({ status: 'PLACED', balance: 0 });
    const res = makeRes();
    await cancelOrderByCustomer({ params: { orderId: o.orderId }, user: { id: String(oid()) }, body: {} }, res);
    expect(res.statusCode).toBe(403);
  });
});

describe('Rider: customer not reachable / not found / not available / refused', () => {
  const markReturn = async (o, riderId, body) => {
    const res = makeRes();
    await updateDeliveryOrderStatus({ params: { id: String(o._id) }, user: { id: String(riderId) }, body: { status: 'FAILED_DELIVERY', ...body } }, res);
    return res;
  };

  it('restaurant: deducts the full order amount (balance goes negative), rider is paid only after the return', async () => {
    const o = await setup({ category: 'Restaurants & Cafes', balance: 10, totalAmount: 540, riderPhone: '9111111111' });
    await Order.updateOne({ _id: o._id }, { $set: { deliveryPayout: 35 } });
    const riderId = await makeRider('9111111111', o._id);

    const res = await markReturn(o, riderId, { reasonCode: 'NOT_ANSWERING' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.pointsDeducted).toBe(540);
    expect(await balanceOf(o.customerId)).toBe(-530);

    const saved = await Order.findById(o._id);
    expect(saved.orderStatus).toBe('FAILED_DELIVERY');
    expect(saved.cancellationReason).toMatch(/not answering calls/);

    const rider = await DeliveryPartner.findById(riderId);
    expect(rider.totalEarnings).toBe(100);
    expect(rider.earningsLedger).toHaveLength(0);
    expect(String(rider.activeOrderId)).toBe(String(o._id));
    expect(saved.parcelReturn).toMatchObject({ status: 'WITH_RIDER', riderEarning: 35 });

    // repeat call: no second deduction, no second payout
    const again = await markReturn(o, riderId, { reasonCode: 'NOT_ANSWERING' });
    expect(again.statusCode).toBe(400);
    expect(await balanceOf(o.customerId)).toBe(-530);
    expect((await DeliveryPartner.findById(riderId)).totalEarnings).toBe(100);
    expect(await WalletTransaction.countDocuments({ category: 'cancellation_penalty' })).toBe(1);
  });

  it('restaurant order paid online and returned: no refund (payment forfeited), no extra points, store notified', async () => {
    const o = await setup({ category: 'Restaurants & Cafes', paymentMethod: 'ONLINE', balance: 20, totalAmount: 540, riderPhone: '9444444444' });
    await Order.updateOne({ _id: o._id }, { $set: { paymentStatus: 'PAID', razorpay: { status: 'CAPTURED', paymentId: 'pay_x', amountPaid: 540 }, items: [{ name: 'Rice', quantity: 2, price: 100, total: 200 }] } });
    const riderId = await makeRider('9444444444', o._id);
    notifyMock.mockClear();

    const res = await markReturn(o, riderId, { reasonCode: 'NOT_AVAILABLE' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.pointsDeducted).toBe(0);
    expect(await balanceOf(o.customerId)).toBe(20);

    const saved = await Order.findById(o._id);
    expect(saved.paymentForfeited).toMatchObject({ forfeited: true, amount: 540 });
    expect(saved.refunds).toHaveLength(0);
    expect(saved.paymentStatus).toBe('PAID');

    // Sent just after the response, once the store's details are loaded.
    const toStore = await vi.waitFor(() => {
      const call = notifyMock.mock.calls.find(([a]) => a.recipientType === 'vendor');
      expect(call).toBeTruthy();
      return call;
    });
    expect(toStore[0].title).toMatch(/being returned/);
    const toCustomer = notifyMock.mock.calls.find(([a]) => a.recipientType === 'customer');
    expect(toCustomer[0].message).toMatch(/not refundable/);
  });

  it('packaged order returned: only the delivery charge, rest of the online payment refunded', async () => {
    const cod = await setup({ balance: 10, riderPhone: '9666666666' });
    const r1 = await markReturn(cod, await makeRider('9666666666', cod._id), { reasonCode: 'REFUSED' });
    expect(r1.body.data.pointsDeducted).toBe(40);
    expect(await balanceOf(cod.customerId)).toBe(-30);

    notifyMock.mockClear();
    const online = await setup({ paidOnline: true, balance: 10, riderPhone: '9777777777' });
    const r2 = await markReturn(online, await makeRider('9777777777', online._id), { reasonCode: 'REFUSED' });
    expect(r2.body.data.pointsDeducted).toBe(0);
    expect(await balanceOf(online.customerId)).toBe(510);
    const toCustomer = notifyMock.mock.calls.find(([a]) => a.recipientType === 'customer');
    expect(toCustomer[0].message).toMatch(/₹40 of your payment is not refundable\. ₹500 was refunded/);
  });

  it('needs a reason and cannot be used before Out for Delivery', async () => {
    const o1 = await setup({ riderPhone: '9222222222' });
    const r1 = await makeRider('9222222222', o1._id);
    expect((await markReturn(o1, r1, {})).statusCode).toBe(400);

    const o2 = await setup({ status: 'ARRIVED_AT_PICKUP', riderPhone: '9333333333' });
    const r2 = await makeRider('9333333333', o2._id);
    expect((await markReturn(o2, r2, { reasonCode: 'REFUSED' })).statusCode).toBe(400);
  });
});

describe('Admin cancel', () => {
  it('no penalty unless admin says the customer asked (chargeCustomer)', async () => {
    const a = await setup({ balance: 0 });
    const r1 = makeRes();
    await updateOrderStatus({ params: { orderId: a.orderId }, user: { id: String(oid()), role: 'admin' }, body: { status: 'CANCELLED', reason: 'store issue' } }, r1);
    expect(r1.statusCode).toBe(200);
    expect(await balanceOf(a.customerId)).toBe(0);

    const b = await setup({ balance: 0 });
    await updateOrderStatus({ params: { orderId: b.orderId }, user: { id: String(oid()), role: 'admin' }, body: { status: 'CANCELLED', reason: 'customer asked', chargeCustomer: true } }, makeRes());
    expect(await balanceOf(b.customerId)).toBe(-40);
  });
});

describe('Minimum redemption balance', () => {
  it('needs at least 100 points (configurable)', async () => {
    expect(await getMinRedeemablePoints()).toBe(100);
    expect(redemptionBlockedReason(99.99, 100)).toMatch(/at least 100/);
    expect(redemptionBlockedReason(-40, 100)).toMatch(/at least 100/);
    expect(redemptionBlockedReason(100, 100)).toBeNull();
    await RewardConfig.create({ minRedeemablePoints: 250 });
    expect(await getMinRedeemablePoints()).toBe(250);
  });
});
