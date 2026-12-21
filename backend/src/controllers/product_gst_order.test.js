import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Product from '../models/Product.js';
import Wallet from '../models/Wallet.js';
import Order from '../models/Order.js';
import RewardConfig from '../models/RewardConfig.js';
import { createOrder } from './order.controller.js';

vi.mock('../utils/razorpay.util.js', () => ({
  getRazorpayInstance: () => ({
    orders: { create: vi.fn(async ({ amount, receipt }) => ({ id: `order_${receipt}`, amount, currency: 'INR' })) },
    payments: { fetch: vi.fn(), capture: vi.fn(), refund: vi.fn() },
  }),
  verifyRazorpaySignature: () => false,
}));
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn().mockResolvedValue(true) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

let seq = 0;
const setup = async ({ adminRate = 5, taxEnabled = true } = {}) => {
  seq += 1;
  await RewardConfig.create({ orderGstTaxPercent: adminRate, enableOrderTax: taxEnabled, sellerCommissionPercent: 0 });

  const vendor = await Vendor.create({
    zeebacId: `ZBV-G${seq}`,
    ownerName: 'Merchant',
    storeName: 'GST Test Store',
    phone: `96${Math.floor(10000000 + Math.random() * 89999999)}`,
    status: 'Verified',
    cashbackRate: 0,
    upiId: 'gststore@okaxis',
    // A GST-registered seller — only a registered seller may collect GST.
    gstNumber: '09AAACH7409R1ZZ',
    address: { state: 'Uttar Pradesh', city: 'Lucknow', pincode: '226021' },
  });
  const customer = await User.create({
    zeebacId: `ZBC-G${seq}`,
    name: 'Rahul',
    phone: `86${Math.floor(10000000 + Math.random() * 89999999)}`,
    status: 'Active',
  });
  await Wallet.create({ ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId, balance: 0 });

  // 5% staple, 18% packaged item, 0% exempt item
  const staple = await Product.create({ stock: 100, vendorId: vendor._id, name: 'Rice 1kg', price: 100, gst: 5, cashbackPercentage: 0 });
  const packaged = await Product.create({ stock: 100, vendorId: vendor._id, name: 'Shampoo', price: 200, gst: 18, cashbackPercentage: 0 });
  const exempt = await Product.create({ stock: 100, vendorId: vendor._id, name: 'Fresh Milk', price: 50, gst: 0, cashbackPercentage: 0 });

  return { vendor, customer, staple, packaged, exempt };
};

const place = async (customer, vendor, items) => {
  const res = makeRes();
  await createOrder(
    {
      user: { id: customer._id.toString(), role: 'customer' },
      body: {
        vendorZeebacId: vendor.zeebacId,
        fulfillmentType: 'pickup',
        paymentMethod: 'CASH',
        items,
      },
    },
    res
  );
  return res;
};

describe('Checkout charges GST at each product rate', () => {
  it('taxes a mixed cart line by line and records the rate on each line', async () => {
    const { vendor, customer, staple, packaged, exempt } = await setup();

    const res = await place(customer, vendor, [
      { productId: staple._id.toString(), quantity: 2 },   // 200 @ 5%  = 10
      { productId: packaged._id.toString(), quantity: 1 }, // 200 @ 18% = 36
      { productId: exempt._id.toString(), quantity: 3 },   // 150 @ 0%  = 0
    ]);
    expect(res.status).toHaveBeenCalledWith(201);

    const order = res.json.mock.calls[0][0].data.order;
    expect(order.itemTotal).toBe(550);
    expect(order.taxAmount).toBe(46);
    // Headline rate is the blend; each line keeps its own rate.
    expect(order.taxPercentage).toBe(8.36);
    expect(order.items.map((i) => i.gstPercentage)).toEqual([5, 18, 0]);
    expect(order.items.map((i) => i.taxAmount)).toEqual([10, 36, 0]);
    expect(order.finalPayableAmount).toBe(596);

    const saved = await Order.findById(order._id);
    expect(saved.items[1].gstPercentage).toBe(18);
    expect(saved.items[1].taxAmount).toBe(36);
  });

  it('charges a 0% product nothing, even when the admin fallback is 5%', async () => {
    const { vendor, customer, exempt } = await setup({ adminRate: 5 });
    const res = await place(customer, vendor, [{ productId: exempt._id.toString(), quantity: 2 }]);

    const order = res.json.mock.calls[0][0].data.order;
    expect(order.taxAmount).toBe(0);
    expect(order.finalPayableAmount).toBe(100);
  });

  it('uses the admin rate for an item that is not a catalogue product', async () => {
    const { vendor, customer } = await setup({ adminRate: 5 });
    const res = await place(customer, vendor, [{ name: 'Counter item', price: 100, quantity: 1 }]);

    const order = res.json.mock.calls[0][0].data.order;
    expect(order.items[0].gstPercentage).toBe(5);
    expect(order.taxAmount).toBe(5);
  });

  it('charges no GST at all when admin turns order tax off', async () => {
    const { vendor, customer, packaged } = await setup({ taxEnabled: false });
    const res = await place(customer, vendor, [{ productId: packaged._id.toString(), quantity: 1 }]);

    const order = res.json.mock.calls[0][0].data.order;
    expect(order.taxAmount).toBe(0);
    expect(order.items[0].gstPercentage).toBe(0);
    expect(order.finalPayableAmount).toBe(200);
  });

  it('keeps the rate charged even after the seller later changes the product rate', async () => {
    const { vendor, customer, staple } = await setup();
    const res = await place(customer, vendor, [{ productId: staple._id.toString(), quantity: 1 }]);
    const orderId = res.json.mock.calls[0][0].data.order._id;

    await Product.updateOne({ _id: staple._id }, { $set: { gst: 28 } });

    const saved = await Order.findById(orderId);
    expect(saved.items[0].gstPercentage).toBe(5);
    expect(saved.taxAmount).toBe(5);
  });
});
