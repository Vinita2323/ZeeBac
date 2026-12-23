import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Order from '../models/Order.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import DeliveryPayoutConfig from '../models/DeliveryPayoutConfig.js';
import { cancelOrderByCustomer, getOrderById, getVendorOrders, updateOrderStatus } from './order.controller.js';
import {
  acceptDeliveryOrder,
  adminCancelDeliveryAssignment,
  adminMarkParcelReturned,
  getDeliveryOrders,
  returnParcelToStore,
  updateAdminDeliveryPayoutConfig,
  updateDeliveryOrderStatus,
} from './delivery.controller.js';

const { notifyMock, adminMock, emitMock } = vi.hoisted(() => ({
  notifyMock: vi.fn(async () => ({})),
  adminMock: vi.fn(async () => ({})),
  emitMock: vi.fn(),
}));
vi.mock('../services/notification.service.js', () => ({ sendNotification: notifyMock }));
vi.mock('../utils/adminNotification.js', async (orig) => ({ ...(await orig()), notifyAdmins: adminMock }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: (room) => ({ emit: (event, payload) => emitMock(room, event, payload) }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
beforeEach(() => [notifyMock, adminMock, emitMock].forEach((m) => m.mockClear()));
afterEach(clearCollections);

const oid = () => new mongoose.Types.ObjectId();
const call = async (fn, req) => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  await fn({ query: {}, params: {}, body: {}, headers: {}, ...req }, res);
  return res;
};

let seq = 0;
const setup = async ({ orderStatus = 'OUT_FOR_DELIVERY', returnCharge = 20 } = {}) => {
  const n = ++seq;
  const [customerId, vendorId, riderId, _id] = [oid(), oid(), oid(), oid()];
  const phone = `95555${String(n).padStart(5, '0')}`;
  await DeliveryPayoutConfig.create({ cancelledReturnCharge: returnCharge });
  await mongoose.connection.collection('users').insertOne({ _id: customerId, zeebacId: `ZU-${n}`, name: 'C', phone: `9000${n}` });
  await mongoose.connection.collection('vendors').insertOne({
    _id: vendorId, zeebacId: `ZV-${n}`, phone: `80000000${n}`, businessContactNumber: '8111111111', storeName: 'Fresh Mart',
    category: 'Groceries & Supermarkets', address: { fullAddress: '12 Market Road', city: 'Indore' },
  });
  await DeliveryPartner.collection.insertOne({
    _id: riderId, riderId: `RID-${n}`, phone, name: 'Ravi', isOnline: true, status: 'BUSY', activeOrderId: _id,
    applicationStatus: 'APPROVED', totalEarnings: 100, earningsLedger: [],
  });
  await Order.collection.insertOne({
    _id, orderId: `ORD-R-${n}`, customerId, vendorId, storeName: 'Fresh Mart', vendorZeebacId: `ZV-${n}`,
    customerName: 'C', customerPhone: '9000000000', items: [], fulfillmentType: 'delivery', paymentMethod: 'CASH',
    paymentStatus: 'PENDING', orderStatus, deliveryCharge: 40, totalAmount: 540, finalPayableAmount: 540,
    pointsRedeemed: 0, totalCashbackPoints: 0, refunds: [], deliveryPayout: 35, deliveryDistanceKm: 2,
    deliveryPayoutBreakdown: { baseFare: 30, perKmRate: 10 },
    riderDetails: { riderId, name: 'Ravi', phone, deliveryOtp: '4321' },
    createdAt: new Date(),
  });
  const o = { _id, orderId: `ORD-R-${n}`, customerId, vendorId, riderId };
  o.rider = { user: { id: String(riderId), role: 'delivery_partner' } };
  o.customer = { user: { id: String(customerId), role: 'user' } };
  o.vendor = { user: { id: String(vendorId), role: 'vendor' } };
  o.id = { params: { id: String(_id) } };
  return o;
};
const admin = { user: { id: String(oid()), role: 'admin' } };
const customerCancel = (o) => call(cancelOrderByCustomer, { ...o.customer, params: { orderId: o.orderId }, body: { acceptedCharge: 9999, reason: 'Changed my mind' } });
const refuse = (o) => call(updateDeliveryOrderStatus, { ...o.rider, ...o.id, body: { status: 'FAILED_DELIVERY', reasonCode: 'REFUSED' } });
const adminCancel = (o) => call(updateOrderStatus, { ...admin, params: { orderId: o.orderId }, body: { status: 'CANCELLED', reason: 'Store issue' } });
const codeOf = async (o) => (await Order.findById(o._id).select('+parcelReturn.otp')).parcelReturn.otp;
const giveBack = (o, otp) => call(returnParcelToStore, { ...o.rider, ...o.id, body: { otp } });
const riderOf = (o) => DeliveryPartner.findById(o.riderId).lean();
const wrong = (otp) => (otp === '1111' ? '2222' : '1111');

describe('parcel is with the rider when the order is cancelled', () => {
  it.each([
    ['customer cancels', customerCancel, 'CANCELLED', /customer cancelled/i],
    ['customer refuses at the door', refuse, 'FAILED_DELIVERY', /could not be delivered.*refused/i],
    ['admin cancels', adminCancel, 'CANCELLED', /cancelled by Zeebac/i],
  ])('%s: rider keeps the job, store and admin are told where the parcel is', async (_n, act, orderStatus, why) => {
    const o = await setup();
    expect((await act(o)).statusCode).toBe(200);
    expect(await riderOf(o)).toMatchObject({ status: 'BUSY', totalEarnings: 100, earningsLedger: [] });

    const screen = (await call(getDeliveryOrders, o.rider)).body.data;
    expect(screen.activeOrder).toMatchObject({ orderId: o.orderId, orderStatus, parcelReturn: { status: 'WITH_RIDER', deliveryPay: 35, returnCharge: 20, riderEarning: 55 } });
    expect(screen.activeOrder.vendor).toMatchObject({ storeName: 'Fresh Mart', businessContactNumber: '8111111111', address: { fullAddress: '12 Market Road' } });

    await vi.waitFor(() => expect(adminMock).toHaveBeenCalled());
    const [type, , message] = adminMock.mock.calls[0];
    expect(type).toBe('PARCEL_RETURN');
    expect(message).toMatch(why);
    expect(message).toMatch(/now with delivery partner Ravi/);
    await vi.waitFor(() => expect(notifyMock.mock.calls.some(([a]) => a.recipientType === 'vendor')).toBe(true));
    const toStore = notifyMock.mock.calls.filter(([a]) => a.recipientType === 'vendor');
    expect(toStore).toHaveLength(1); // one alert, not a second plain "cancelled"
    expect(toStore[0][0].message).toMatch(/now with delivery partner Ravi/);
    await vi.waitFor(() => expect(notifyMock.mock.calls.some(([a]) => /12 Market Road, Indore\. Phone 8111111111/.test(a.message))).toBe(true));
  });

  it('before the parcel is collected the rider is simply freed', async () => {
    const o = await setup({ orderStatus: 'RIDER_ASSIGNED' });
    expect((await adminCancel(o)).statusCode).toBe(200);
    expect(await riderOf(o)).toMatchObject({ activeOrderId: null, status: 'AVAILABLE' });
    expect((await Order.findById(o._id)).parcelReturn?.status).toBeUndefined();
  });
});

describe('return OTP', () => {
  it('right code: pays delivery earning + admin charge once and frees the rider', async () => {
    const o = await setup();
    await customerCancel(o);
    const otp = await codeOf(o);

    const bad = await giveBack(o, wrong(otp));
    expect(bad).toMatchObject({ statusCode: 400, body: { code: 'OTP_INVALID' } });
    expect((await riderOf(o)).totalEarnings).toBe(100);

    const ok = await giveBack(o, otp);
    expect(ok).toMatchObject({ statusCode: 200, body: { data: { earnedAmount: 55, totalEarnings: 155 } } });
    const rider = await riderOf(o);
    expect(rider).toMatchObject({ activeOrderId: null, status: 'AVAILABLE', totalEarnings: 155 });
    expect(rider.earningsLedger).toHaveLength(1);
    expect(rider.earningsLedger[0]).toMatchObject({ orderId: o.orderId, amount: 55, type: 'DELIVERY_PAYOUT', breakdown: { baseFare: 30, returnCharge: 20 } });

    expect((await giveBack(o, otp)).statusCode).toBe(409);
    expect((await riderOf(o)).totalEarnings).toBe(155);
    const screen = (await call(getDeliveryOrders, o.rider)).body.data;
    expect(screen.activeOrder).toBeNull();
    expect(screen.todayStats.earnings ?? screen.todayStats.todayEarnings).toBe(55);
  });

  it('two submits at once pay once', async () => {
    const o = await setup();
    await customerCancel(o);
    const otp = await codeOf(o);
    const codes = (await Promise.all([giveBack(o, otp), giveBack(o, otp)])).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect((await riderOf(o)).totalEarnings).toBe(155);
  });

  it('five wrong codes lock it, even for the right code', async () => {
    const o = await setup();
    await customerCancel(o);
    const otp = await codeOf(o);
    for (let i = 0; i < 5; i++) expect((await giveBack(o, wrong(otp))).statusCode).toBe(400);
    expect(await giveBack(o, otp)).toMatchObject({ statusCode: 429, body: { code: 'OTP_LOCKED' } });
    await Order.updateOne({ _id: o._id }, { $set: { 'parcelReturn.lockedUntil': new Date(Date.now() - 1000) } });
    expect((await giveBack(o, otp)).statusCode).toBe(200);
  });

  it('only the rider holding the parcel can return it', async () => {
    const o = await setup();
    await customerCancel(o);
    const res = await call(returnParcelToStore, { user: { id: String(oid()) }, ...o.id, body: { otp: await codeOf(o) } });
    expect(res.statusCode).toBe(403);
  });

  it('store sees the code; rider, customer and live events never do', async () => {
    const o = await setup();
    const refusal = await refuse(o);
    const otp = await codeOf(o);
    const has = (v) => JSON.stringify(v).includes(`"otp":"${otp}"`);

    expect(has(refusal.body)).toBe(false);
    expect(has((await call(getDeliveryOrders, o.rider)).body)).toBe(false);
    const mine = await call(getOrderById, { ...o.customer, ...o.id });
    expect(mine.statusCode).toBe(200);
    expect(JSON.stringify(mine.body)).not.toContain('parcelReturn');
    await vi.waitFor(() => expect(emitMock.mock.calls.some(([, e]) => e === 'order:returning')).toBe(true));
    expect(has(emitMock.mock.calls)).toBe(false);
    expect(JSON.stringify(notifyMock.mock.calls.map(([a]) => a.message))).not.toContain(otp);

    expect(has((await call(getOrderById, { ...o.vendor, ...o.id })).body)).toBe(true);
    const list = await call(getVendorOrders, { ...o.vendor, query: { parcelReturn: 'WITH_RIDER' } });
    expect(has(list.body)).toBe(true);
  });
});

describe('around the return', () => {
  it('rider cannot take another order while holding the parcel', async () => {
    const o = await setup();
    await customerCancel(o);
    const next = await setup({ orderStatus: 'READY_FOR_PICKUP' });
    await Order.updateOne({ _id: next._id }, { $unset: { riderDetails: 1 } });
    const res = await call(acceptDeliveryOrder, { ...o.rider, ...next.id });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(String((await riderOf(o)).activeOrderId)).toBe(String(o._id));
  });

  it('admin can close it without the code; paid once', async () => {
    const o = await setup();
    await customerCancel(o);
    expect((await call(adminMarkParcelReturned, { ...admin, ...o.id })).statusCode).toBe(200);
    expect(await riderOf(o)).toMatchObject({ activeOrderId: null, totalEarnings: 155 });
    expect((await call(adminMarkParcelReturned, { ...admin, ...o.id })).statusCode).toBe(409);
    expect((await riderOf(o)).totalEarnings).toBe(155);
  });

  it('admin unassign cannot reopen a cancelled order', async () => {
    const o = await setup();
    await customerCancel(o);
    const res = await call(adminCancelDeliveryAssignment, { ...admin, body: { orderId: String(o._id) } });
    expect(res.statusCode).toBe(400);
    expect((await Order.findById(o._id)).orderStatus).toBe('CANCELLED');
  });

  it('admin sets the return charge; it is frozen at cancellation', async () => {
    const o = await setup({ returnCharge: 0 });
    expect((await call(updateAdminDeliveryPayoutConfig, { ...admin, body: { cancelledReturnCharge: -5 } })).statusCode).toBe(400);
    expect((await call(updateAdminDeliveryPayoutConfig, { ...admin, body: { cancelledReturnCharge: 25 } })).statusCode).toBe(200);
    await customerCancel(o);
    await call(updateAdminDeliveryPayoutConfig, { ...admin, body: { cancelledReturnCharge: 99 } });
    expect((await giveBack(o, await codeOf(o))).body.data.earnedAmount).toBe(60);
  });
});
