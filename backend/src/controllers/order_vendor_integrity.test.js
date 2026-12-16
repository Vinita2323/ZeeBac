import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

vi.mock('../socket/socket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn().mockResolvedValue(true) }));

const Vendor = (await import('../models/Vendor.js')).default;
const User = (await import('../models/User.js')).default;
const Product = (await import('../models/Product.js')).default;
const { createOrder } = await import('./order.controller.js');

let replSet;
let sellerA;
let sellerB;
let customer;
let productOfA;

const call = async (handler, req) => {
  const out = {};
  const res = {
    status(code) { out.code = code; return this; },
    json(body) { out.body = body; if (!out.code) out.code = 200; return this; },
  };
  await handler(req, res);
  return out;
};

const checkout = (vendorZeebacId, productId) =>
  call(createOrder, {
    user: { id: String(customer._id), role: 'customer' },
    body: {
      vendorZeebacId,
      fulfillmentType: 'delivery',
      deliveryAddress: '12 Test Street, Indore - 452001',
      paymentMethod: 'CASH',
      items: [{ productId: String(productId), name: 'Test item', price: 100, quantity: 1 }],
    },
  });

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());

  sellerA = await new Vendor({
    storeName: 'Seller A', ownerName: 'A', phone: '9000000101',
    zeebacId: 'ZBV-AAA', status: 'Verified', category: 'Grocery',
  }).save({ validateBeforeSave: false });

  // The shop an order gets mis-filed against — exactly the role the hardcoded
  // 'ZBV-1001' placeholder used to play in production.
  sellerB = await new Vendor({
    storeName: 'Seller B', ownerName: 'B', phone: '9000000102',
    zeebacId: 'ZBV-BBB', status: 'Verified', category: 'Grocery',
  }).save({ validateBeforeSave: false });

  customer = await new User({
    name: 'Buyer', phone: '9000000103', zeebacId: 'ZBC-TEST', status: 'Active',
  }).save({ validateBeforeSave: false });

  productOfA = await new Product({
    name: 'Seller A biscuits', price: 100, vendorId: sellerA._id, stock: 50,
  }).save({ validateBeforeSave: false });
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

describe('An order can only be filed against the shop that sells its items', () => {
  it('accepts a basket bought from the shop that owns the product', async () => {
    const res = await checkout('ZBV-AAA', productOfA._id);
    expect(res.code).toBe(201);
    expect(res.body.success).toBe(true);
  });

  it("rejects Seller A's product being ordered against Seller B", async () => {
    const res = await checkout('ZBV-BBB', productOfA._id);
    expect(res.code).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('VENDOR_ITEM_MISMATCH');
  });

  it('no order is written when the vendor and the basket disagree', async () => {
    const Order = mongoose.model('Order');
    const before = await Order.countDocuments({ vendorId: sellerB._id });
    await checkout('ZBV-BBB', productOfA._id);
    const after = await Order.countDocuments({ vendorId: sellerB._id });
    expect(after).toBe(before);
  });

  it('Seller B is never charged for a basket that is not theirs', async () => {
    // The whole point of the guard: cashback is debited from order.vendorId on
    // delivery, so a mis-filed order would drain an uninvolved shop's wallet.
    const Wallet = mongoose.model('Wallet');
    const before = await Wallet.findOne({ ownerId: sellerB._id });
    await checkout('ZBV-BBB', productOfA._id);
    const after = await Wallet.findOne({ ownerId: sellerB._id });
    expect(after?.balance ?? 0).toBe(before?.balance ?? 0);
  });
});
