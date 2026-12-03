import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Order from '../models/Order.js';
import { getOrderById, getMyCustomerOrders, isHandoverCodeVisibleToCustomer } from './order.controller.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

let seq = 0;
const makeOrder = async ({ orderStatus = 'PLACED', fulfillmentType = 'delivery', rider = null, paymentStatus = 'PAID', paymentMethod = 'CASH' }) => {
  seq += 1;
  const customerId = oid();
  const vendorId = oid();
  await Order.collection.insertOne({
    _id: oid(),
    orderId: `ORD-H-${seq}`,
    customerId,
    customerName: 'Rahul',
    customerPhone: `70000000${seq}`,
    vendorId,
    vendorZeebacId: `ZBV-H${seq}`,
    storeName: 'Store',
    items: [{ name: 'Rice', price: 100, quantity: 1 }],
    itemTotal: 100,
    totalAmount: 100,
    finalPayableAmount: 100,
    fulfillmentType,
    orderStatus,
    paymentStatus,
    paymentMethod,
    pickupOtp: '4321',
    riderDetails: { deliveryOtp: '1234', pickupOtp: '4321', ...(rider || {}) },
    createdAt: new Date(),
  });
  return { customerId };
};

const asCustomer = async (customerId, orderId) => {
  const res = makeRes();
  await getOrderById({ params: { id: orderId }, user: { id: customerId.toString(), role: 'customer' } }, res);
  return res.json.mock.calls[0][0].data;
};

describe('The handover code is given out only when it is due', () => {
  it('is withheld on a delivery order that no rider is carrying yet', async () => {
    const { customerId } = await makeOrder({ orderStatus: 'PREPARING' });
    const order = await asCustomer(customerId, `ORD-H-${seq}`);
    expect(order.riderDetails.deliveryOtp).toBeUndefined();
    expect(order.pickupOtp).toBeUndefined();
  });

  it('is given once a rider is assigned, alongside the rider to give it to', async () => {
    const { customerId } = await makeOrder({
      orderStatus: 'RIDER_ASSIGNED',
      rider: { riderId: oid(), name: 'Imran', phone: '9876500000' },
    });
    const order = await asCustomer(customerId, `ORD-H-${seq}`);
    expect(order.riderDetails.deliveryOtp).toBe('1234');
    expect(order.riderDetails.name).toBe('Imran');
    expect(order.riderDetails.phone).toBe('9876500000');
  });

  it('is withheld while a status says rider but no rider is actually attached', async () => {
    const { customerId } = await makeOrder({ orderStatus: 'RIDER_ASSIGNED' });
    const order = await asCustomer(customerId, `ORD-H-${seq}`);
    expect(order.riderDetails.deliveryOtp).toBeUndefined();
  });

  it('is withheld on a pickup order until the store has it packed at the counter', async () => {
    const { customerId } = await makeOrder({ fulfillmentType: 'pickup', orderStatus: 'PREPARING' });
    expect((await asCustomer(customerId, `ORD-H-${seq}`)).riderDetails.deliveryOtp).toBeUndefined();

    const ready = await makeOrder({ fulfillmentType: 'pickup', orderStatus: 'READY_FOR_PICKUP' });
    expect((await asCustomer(ready.customerId, `ORD-H-${seq}`)).riderDetails.deliveryOtp).toBe('1234');
  });

  it('is withheld while the order is not paid for', async () => {
    const { customerId } = await makeOrder({
      fulfillmentType: 'pickup',
      orderStatus: 'READY_FOR_PICKUP',
      paymentStatus: 'PENDING',
      paymentMethod: 'UPI_INTENT',
    });
    expect((await asCustomer(customerId, `ORD-H-${seq}`)).riderDetails.deliveryOtp).toBeUndefined();
  });

  it('never invents a code in the customer order list', async () => {
    const { customerId } = await makeOrder({ orderStatus: 'PLACED' });
    const res = makeRes();
    await getMyCustomerOrders({ query: {}, user: { id: customerId.toString(), role: 'customer' } }, res);

    const [listed] = res.json.mock.calls[0][0].data;
    expect(listed.riderDetails.deliveryOtp).toBeUndefined();
  });

  it('still gives the code to the store and to admin', async () => {
    seq += 1;
    const customerId = oid();
    const vendorId = oid();
    const orderId = `ORD-H-${seq}`;
    await Order.collection.insertOne({
      _id: oid(), orderId, customerId, customerName: 'R', customerPhone: '7000000000', vendorId,
      vendorZeebacId: 'ZBV-X', storeName: 'S', items: [], itemTotal: 0, totalAmount: 0, finalPayableAmount: 0,
      fulfillmentType: 'delivery', orderStatus: 'PREPARING', paymentStatus: 'PAID', paymentMethod: 'CASH',
      riderDetails: { deliveryOtp: '1234' }, createdAt: new Date(),
    });

    const vendorRes = makeRes();
    await getOrderById({ params: { id: orderId }, user: { id: vendorId.toString(), role: 'vendor' } }, vendorRes);
    expect(vendorRes.json.mock.calls[0][0].data.riderDetails.deliveryOtp).toBe('1234');

    const adminRes = makeRes();
    await getOrderById({ params: { id: orderId }, user: { id: oid().toString(), role: 'admin' } }, adminRes);
    expect(adminRes.json.mock.calls[0][0].data.riderDetails.deliveryOtp).toBe('1234');
  });

  it('the rule itself reads plainly', () => {
    expect(isHandoverCodeVisibleToCustomer({ fulfillmentType: 'delivery', orderStatus: 'OUT_FOR_DELIVERY', riderDetails: { name: 'A' }, paymentMethod: 'CASH' })).toBe(true);
    expect(isHandoverCodeVisibleToCustomer({ fulfillmentType: 'delivery', orderStatus: 'PLACED', riderDetails: { name: 'A' }, paymentMethod: 'CASH' })).toBe(false);
    expect(isHandoverCodeVisibleToCustomer({ fulfillmentType: 'pickup', orderStatus: 'READY_FOR_PICKUP', paymentMethod: 'CASH' })).toBe(true);
    expect(isHandoverCodeVisibleToCustomer(null)).toBe(false);
  });
});
