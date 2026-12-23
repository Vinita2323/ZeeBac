import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Order from '../models/Order.js';
import Wallet from '../models/Wallet.js';
import { expireUnpaidOrders } from './unpaidOrderExpiry.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const oid = () => new mongoose.Types.ObjectId();
const MIN = 60 * 1000;

let seq = 0;
const makeOrder = async ({ ageMinutes, paymentMethod = 'ONLINE', paymentStatus = 'PENDING', orderStatus = 'PLACED', pointsRedeemed = 0, razorpayStatus }) => {
  seq += 1;
  const vendorId = oid();
  const customerId = oid();
  await mongoose.connection.collection('vendors').insertOne({ _id: vendorId, zeebacId: `ZV-E${seq}`, phone: `71000${seq}`, storeName: 'Store', category: 'Groceries' });
  await mongoose.connection.collection('users').insertOne({ _id: customerId, zeebacId: `ZU-E${seq}`, phone: `61000${seq}` });
  await Wallet.create({ ownerId: customerId, ownerType: 'User', ownerZeebacId: `ZU-E${seq}`, balance: 0 });
  const createdAt = new Date(Date.now() - ageMinutes * MIN);
  const doc = {
    _id: oid(),
    orderId: `ORD-E-${seq}`,
    customerId,
    customerName: 'Himanshu',
    customerPhone: `61000${seq}`,
    vendorId,
    vendorZeebacId: `ZV-E${seq}`,
    storeName: 'Store',
    items: [{ name: 'Rice', price: 100, quantity: 1 }],
    itemTotal: 100,
    totalAmount: 100,
    finalPayableAmount: 100,
    pointsRedeemed,
    paymentMethod,
    paymentStatus,
    orderStatus,
    fulfillmentType: 'delivery',
    createdAt,
    updatedAt: createdAt,
    ...(razorpayStatus ? { razorpay: { orderId: `rzp_${seq}`, status: razorpayStatus } } : {}),
  };
  await Order.collection.insertOne(doc);
  return doc;
};

describe('Abandoned checkout cleanup', () => {
  it('cancels an online order the customer never paid for', async () => {
    const stale = await makeOrder({ ageMinutes: 45, razorpayStatus: 'CREATED' });

    const result = await expireUnpaidOrders();
    expect(result.cancelled).toBe(1);

    const after = await Order.findById(stale._id);
    expect(after.orderStatus).toBe('CANCELLED');
    expect(after.cancelledBy).toBe('SYSTEM');
    expect(after.paymentStatus).toBe('PENDING');
  });

  it('cancels an unpaid store-pickup UPI intent the same way', async () => {
    const stale = await makeOrder({ ageMinutes: 45, paymentMethod: 'UPI_INTENT' });
    await expireUnpaidOrders();
    expect((await Order.findById(stale._id)).orderStatus).toBe('CANCELLED');
  });

  it('keeps a pickup order whose UTR is waiting for the store, and gives a fresh window after "not received"', async () => {
    const set = (id, upiDetails) => Order.collection.updateOne({ _id: id }, { $set: { upiDetails } });
    const waiting = await makeOrder({ ageMinutes: 90, paymentMethod: 'UPI_INTENT' });
    const justRefused = await makeOrder({ ageMinutes: 90, paymentMethod: 'UPI_INTENT' });
    const longRefused = await makeOrder({ ageMinutes: 90, paymentMethod: 'UPI_INTENT' });
    await set(waiting._id, { submittedUtr: '123456789012' });
    await set(justRefused._id, { notReceivedAt: new Date(Date.now() - 5 * 60000) });
    await set(longRefused._id, { notReceivedAt: new Date(Date.now() - 45 * 60000) });

    await expireUnpaidOrders();
    expect((await Order.findById(waiting._id)).orderStatus).toBe('PLACED');
    expect((await Order.findById(justRefused._id)).orderStatus).toBe('PLACED');
    expect((await Order.findById(longRefused._id)).orderStatus).toBe('CANCELLED');
  });

  it('refunds points that were redeemed at checkout', async () => {
    const stale = await makeOrder({ ageMinutes: 45, pointsRedeemed: 40 });
    await expireUnpaidOrders();

    const wallet = await Wallet.findOne({ ownerId: stale.customerId });
    expect(wallet.balance).toBe(40);
  });

  it('leaves a fresh unpaid order alone so the customer can still pay', async () => {
    const fresh = await makeOrder({ ageMinutes: 5 });
    const result = await expireUnpaidOrders();
    expect(result.cancelled).toBe(0);
    expect((await Order.findById(fresh._id)).orderStatus).toBe('PLACED');
  });

  it('never touches paid, COD or already-accepted orders', async () => {
    const paid = await makeOrder({ ageMinutes: 120, paymentStatus: 'PAID', razorpayStatus: 'CAPTURED' });
    const cod = await makeOrder({ ageMinutes: 120, paymentMethod: 'CASH' });
    const accepted = await makeOrder({ ageMinutes: 120, orderStatus: 'PREPARING' });

    const result = await expireUnpaidOrders();
    expect(result.cancelled).toBe(0);
    expect((await Order.findById(paid._id)).orderStatus).toBe('PLACED');
    expect((await Order.findById(cod._id)).orderStatus).toBe('PLACED');
    expect((await Order.findById(accepted._id)).orderStatus).toBe('PREPARING');
  });
});
