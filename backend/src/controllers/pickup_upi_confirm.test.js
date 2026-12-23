import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Order from '../models/Order.js';
import {
  verifyOrderUpiPayment,
  answerOrderUpiPayment,
  updateOrderStatus,
  finishOrderPacking,
  getVendorOrders,
  getOrderById,
  getMyCustomerOrders,
} from './order.controller.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn().mockResolvedValue(true) }));
const emitted = [];
vi.mock('../socket/socket.js', () => ({
  getIO: () => ({ to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) }),
}));

const STORE_PHONE = '9876511111';
const UTR = '123456789012';
let vendor;
let otherVendor;
let customer;
let seq = 0;

const call = async (handler, { user, orderId, body, params, query = {} }) => {
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(d) { out.body = d; return this; } };
  await handler({ user, params: params || { orderId }, body, query }, res);
  return out;
};
const asCustomer = () => ({ id: customer._id.toString(), role: 'customer', phone: customer.phone });
const asVendor = (v = vendor) => ({ id: v._id.toString(), role: 'vendor' });

const makeOrder = async (over = {}) => {
  seq += 1;
  const orderId = `UPI-${seq}`;
  await Order.collection.insertOne({
    orderId,
    customerId: customer._id,
    vendorId: vendor._id,
    storeName: 'Pickup Store',
    vendorZeebacId: vendor.zeebacId,
    customerName: 'Cust',
    customerPhone: customer.phone,
    items: [],
    totalAmount: 100,
    finalPayableAmount: 100,
    totalCashbackPoints: 0,
    fulfillmentType: 'pickup',
    paymentMethod: 'UPI_INTENT',
    paymentStatus: 'PENDING',
    orderStatus: 'PLACED',
    storeLocation: { fullAddress: 'Main Road', phone: STORE_PHONE },
    upiDetails: { payeeVpa: 'store@upi' },
    createdAt: new Date(),
    ...over,
  });
  return orderId;
};
const send = (orderId, utr = UTR) => call(verifyOrderUpiPayment, { user: asCustomer(), orderId, body: { utr } });
const answer = (orderId, received, v) => call(answerOrderUpiPayment, { user: asVendor(v), orderId, body: { received } });
const find = (orderId) => Order.findOne({ orderId });
const vendorList = async () => (await call(getVendorOrders, { user: asVendor() })).body.data.map((o) => o.orderId);

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
beforeEach(async () => {
  await clearCollections();
  emitted.length = 0;
  vendor = await new Vendor({ storeName: 'Pickup Store', ownerName: 'O', phone: STORE_PHONE, zeebacId: 'ZBV-1', status: 'Verified', address: { fullAddress: 'Main Road' } }).save({ validateBeforeSave: false });
  otherVendor = await new Vendor({ storeName: 'Other', ownerName: 'P', phone: '9876522222', zeebacId: 'ZBV-2', status: 'Verified' }).save({ validateBeforeSave: false });
  customer = await new User({ name: 'Cust', phone: '9876533333', zeebacId: 'ZBC-1' }).save({ validateBeforeSave: false });
});

describe('Pickup order paid by UPI to the store', () => {
  it('is paid only after the store says the money arrived', async () => {
    const id = await makeOrder();
    expect(await vendorList()).toEqual([]);

    const sent = await send(id);
    expect(sent.code).toBe(200);
    expect((await find(id)).paymentStatus).toBe('PENDING');
    expect(await vendorList()).toEqual([id]);
    expect(emitted.some((e) => e.event === 'order:new' && e.room === `vendor_${vendor._id}`)).toBe(true);
    expect(emitted.some((e) => e.event === 'order:paid')).toBe(false);

    expect((await answer(id, true)).code).toBe(200);
    const paid = await find(id);
    expect(paid).toMatchObject({ paymentStatus: 'PAID', orderStatus: 'PLACED' });
    expect(paid.upiDetails.utr).toBe(UTR);
    expect(paid.upiDetails.paidAt).toBeInstanceOf(Date);
    expect(emitted.some((e) => e.event === 'order:paid' && e.room === `user_${customer._id}`)).toBe(true);
    expect((await answer(id, true)).body.code).toBe('ALREADY_PAID');
  });

  it('"not received" hands it back to the customer, who can send a corrected UTR', async () => {
    const id = await makeOrder();
    await send(id);
    expect((await answer(id, false)).code).toBe(200);
    const back = await find(id);
    expect(back.paymentStatus).toBe('PENDING');
    expect(back.upiDetails.submittedUtr).toBeUndefined();
    expect(back.upiDetails.notReceivedAt).toBeInstanceOf(Date);
    expect(await vendorList()).toEqual([]);

    await send(id, '999988887777');
    expect((await answer(id, true)).code).toBe(200);
    expect((await find(id)).upiDetails.utr).toBe('999988887777');
  });

  it('refuses a missing, malformed or reused UTR', async () => {
    const id = await makeOrder();
    for (const bad of ['', '12345', 'abcdefghijkl', { $gt: '' }]) {
      expect((await send(id, bad)).body.code).toBe('INVALID_UTR');
    }
    const first = await makeOrder();
    await send(first);
    expect((await send(id)).code).toBe(409);
    await answer(first, true);
    expect((await send(id)).code).toBe(409);
    expect((await find(id)).paymentStatus).toBe('PENDING');
  });

  it('only the store that owns the order can answer, and only once a UTR was sent', async () => {
    const id = await makeOrder();
    expect((await answer(id, true)).body.code).toBe('NO_PAYMENT_SUBMITTED');
    await send(id);
    expect((await answer(id, true, otherVendor)).code).toBe(403);
    expect((await answer(id, 'yes')).code).toBe(400);
    expect((await find(id)).paymentStatus).toBe('PENDING');
  });

  it('cannot be accepted or packed before the money is confirmed, but can be rejected', async () => {
    const id = await makeOrder();
    await send(id);
    const accept = () => call(updateOrderStatus, { user: asVendor(), orderId: id, body: { status: 'PREPARING' } });
    expect((await accept()).body.code).toBe('UPI_PAYMENT_UNCONFIRMED');
    expect((await call(finishOrderPacking, { user: asVendor(), orderId: id, body: {} })).body.code).toBe('UPI_PAYMENT_UNCONFIRMED');
    await answer(id, true);
    expect((await accept()).code).toBe(200);

    const other = await makeOrder();
    await send(other, '555566667777');
    const reject = await call(updateOrderStatus, { user: asVendor(), orderId: other, body: { status: 'CANCELLED', cancellationReason: 'Out of stock' } });
    expect(reject.code).toBe(200);
    expect((await answer(other, true)).code).toBe(400);
    expect((await find(other)).paymentStatus).toBe('PENDING');
  });
});

describe('Store phone number', () => {
  it('is never sent to the customer with an order, but the store still gets it', async () => {
    const id = await makeOrder();
    const detail = await call(getOrderById, { user: asCustomer(), params: { id } });
    const list = await call(getMyCustomerOrders, { user: asCustomer() });
    const sent = await send(id);
    expect(detail.body.data.storeContact.name).toBe('Pickup Store');
    expect(detail.body.data.storeLocation.fullAddress).toBe('Main Road');
    expect(list.body.data).toHaveLength(1);
    for (const r of [detail, list, sent]) expect(JSON.stringify(r.body)).not.toContain(STORE_PHONE);

    const asStore = await call(getOrderById, { user: asVendor(), params: { id } });
    expect(asStore.body.data.storeContact.phone).toBe(STORE_PHONE);
  });
});
