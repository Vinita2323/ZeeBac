import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Product from '../models/Product.js';
import Wallet from '../models/Wallet.js';
import Order from '../models/Order.js';
import RewardConfig from '../models/RewardConfig.js';
import { createOrder, quoteOrder } from './order.controller.js';
import { lookupVendorById } from './user.controller.js';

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

const setup = async ({ points = 0, vendorCoins = 1000 } = {}) => {
  await RewardConfig.create({ orderGstTaxPercent: 5, enableOrderTax: true, orderDeliveryCharge: 0, sellerCommissionPercent: 0 });
  const vendor = await Vendor.create({
    zeebacId: 'ZBV-9001',
    ownerName: 'Merchant',
    storeName: 'Quote Store',
    phone: '9612345678',
    status: 'Verified',
    cashbackRate: 0,
    cashbackCoins: vendorCoins,
    gstNumber: '09AAACH7409R1ZZ',
    address: { state: 'Uttar Pradesh', city: 'Lucknow', pincode: '226021' },
  });
  const customer = await User.create({ zeebacId: 'ZBC-9001', name: 'Asha', phone: '8612345678', status: 'Active' });
  await Wallet.create({ ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId, balance: points });
  const a = await Product.create({ stock: 100, vendorId: vendor._id, name: 'Rice', price: 300, gst: 5, cashbackPercentage: 10 });
  const b = await Product.create({ stock: 100, vendorId: vendor._id, name: 'Soap', price: 100, gst: 5, cashbackPercentage: 10 });
  return { vendor, customer, a, b };
};

const request = ({ vendor, customer, a, b }, redeemPoints = 0) => ({
  user: { id: customer._id.toString(), role: 'customer' },
  body: {
    vendorZeebacId: vendor.zeebacId,
    fulfillmentType: 'pickup',
    paymentMethod: 'CASH',
    redeemPoints,
    items: [
      // A stale cart price and cashback rate must not reach the bill.
      { productId: a._id.toString(), quantity: 1, price: 250, cashbackPercentage: 50 },
      { productId: b._id.toString(), quantity: 1 },
    ],
  },
});

const quoteThenPlace = async (ctx, redeemPoints) => {
  const q = makeRes();
  await quoteOrder(request(ctx, redeemPoints), q);
  expect(q.status).toHaveBeenCalledWith(200);
  expect(await Order.countDocuments()).toBe(0);
  const o = makeRes();
  await createOrder(request(ctx, redeemPoints), o);
  expect(o.status).toHaveBeenCalledWith(201);
  const quote = q.json.mock.calls[0][0].data;
  const { order } = o.json.mock.calls[0][0].data;
  for (const field of ['itemTotal', 'taxAmount', 'pointsRedeemed', 'finalPayableAmount', 'totalCashbackPoints']) {
    expect(quote[field], field).toBe(order[field]);
  }
  expect(quote.items.map((i) => i.cashbackPoints)).toEqual(order.items.map((i) => i.cashbackPoints));
  return quote;
};

describe('Cart quote matches the placed order', () => {
  it('adds GST and gives cashback on the product subtotal, not on GST', async () => {
    const quote = await quoteThenPlace(await setup());
    expect(quote.itemTotal).toBe(400);
    expect(quote.taxAmount).toBe(20);
    expect(quote.finalPayableAmount).toBe(420);
    expect(quote.totalCashbackPoints).toBe(40);
  });

  it('matches when points pay part of the bill, without spending them on the quote', async () => {
    const quote = await quoteThenPlace(await setup({ points: 210 }), 210);
    expect(quote.finalPayableAmount).toBe(210);
    expect(quote.totalCashbackPoints).toBe(20);
  });

  it('matches when the store has few coins left, and the lines add up to the total', async () => {
    const quote = await quoteThenPlace(await setup({ vendorCoins: 20 }));
    expect(quote.totalCashbackPoints).toBe(20);
    expect(quote.cashbackLimitedByStore).toBe(true);
    expect(quote.items.map((i) => i.cashbackPoints)).toEqual([15, 5]);
  });

  it('tells the cart a GST-registered store is registered, without exposing its GSTIN', async () => {
    const { vendor } = await setup();
    const res = makeRes();
    await lookupVendorById({ params: { query: vendor.zeebacId, id: vendor.zeebacId, zeebacId: vendor.zeebacId }, query: {}, user: {} }, res);
    const { data } = res.json.mock.calls[0][0];
    expect(data.gstRegistered).toBe(true);
    expect(data.gstNumber).toBeUndefined();
  });
});
