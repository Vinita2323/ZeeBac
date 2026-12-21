import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Order from '../models/Order.js';
import Wallet from '../models/Wallet.js';
import { cancelOrder } from './orderCancellation.util.js';

const razorpayRefund = vi.fn();
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));
vi.mock('./razorpay.util.js', async (orig) => ({ ...(await orig()), getRazorpayInstance: () => ({ payments: { refund: razorpayRefund } }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const oid = () => new mongoose.Types.ObjectId();

const paidOrder = async () => {
  const vendorId = oid();
  const customerId = oid();
  await mongoose.connection.collection('vendors').insertOne({ _id: vendorId, zeebacId: 'ZV-R1', phone: '7100001', storeName: 'Store', category: 'Groceries' });
  await mongoose.connection.collection('users').insertOne({ _id: customerId, zeebacId: 'ZU-R1', phone: '6100001' });
  await Wallet.create({ ownerId: customerId, ownerType: 'User', ownerZeebacId: 'ZU-R1', balance: 10 });
  const doc = {
    _id: oid(), orderId: 'ORD-R-1', customerId, customerName: 'C', customerPhone: '6100001',
    vendorId, vendorZeebacId: 'ZV-R1', storeName: 'Store',
    items: [{ name: 'Rice', price: 450, quantity: 1 }], itemTotal: 450, totalAmount: 450, finalPayableAmount: 450,
    paymentMethod: 'ONLINE', paymentStatus: 'PAID', orderStatus: 'PLACED', fulfillmentType: 'delivery',
    razorpay: { orderId: 'rzp_o1', paymentId: 'pay_1', status: 'CAPTURED', amountPaid: 450 },
  };
  await Order.collection.insertOne(doc);
  return doc;
};

describe('Cancelling a paid online order', () => {
  it('refunds the full amount to the customer wallet, not Razorpay', async () => {
    const doc = await paidOrder();
    const order = await Order.findById(doc._id);
    const result = await cancelOrder({ order, cancelledBy: 'VENDOR', reason: 'Out of stock', chargeCustomer: false });

    expect(result.walletRefunded).toBe(450);
    expect(razorpayRefund).not.toHaveBeenCalled();
    const wallet = await Wallet.findOne({ ownerId: doc.customerId });
    expect(wallet.balance).toBe(460);
    const after = await Order.findById(doc._id);
    expect(after.orderStatus).toBe('CANCELLED');
    expect(after.paymentStatus).toBe('REFUNDED');
    expect(after.refundedAmount).toBe(450);
    expect(after.refunds[0].refundId).toBe('WALLET-ORD-R-1');
  });

  it('keeps the payment when it is forfeited (customer refused at the door)', async () => {
    const doc = await paidOrder();
    const order = await Order.findById(doc._id);
    const result = await cancelOrder({ order, cancelledBy: 'CUSTOMER', reason: 'Refused', chargeCustomer: false, finalStatus: 'FAILED_DELIVERY', refundOnline: false });
    expect(result.walletRefunded).toBe(0);
    const wallet = await Wallet.findOne({ ownerId: doc.customerId });
    expect(wallet.balance).toBe(10);
  });
});
