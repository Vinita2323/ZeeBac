import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import ProductReview from '../models/ProductReview.js';
import {
  getOrderProductReviews,
  submitProductReview,
  getProductReviews,
  getVendorProductReviews,
  replyToProductReview,
} from './productReview.controller.js';
import { deleteUser } from './admin.controller.js';

beforeAll(async () => {
  await connectTestDb();
  await ProductReview.init();
}, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const call = async (handler, req) => {
  let out;
  const res = { status: (code) => ({ json: (body) => { out = { code, ...body }; } }) };
  await handler({ params: {}, query: {}, body: {}, ...req }, res);
  return out;
};

let vendor, product, other, alice, bob, seq;

const makeOrder = (customer, orderStatus = 'DELIVERED', lines = 1) => {
  seq += 1;
  return Order.create({
    orderId: `ORD-PR-${seq}`,
    customerId: customer._id,
    customerName: customer.name,
    customerPhone: customer.phone,
    vendorId: vendor._id,
    storeName: vendor.storeName,
    items: Array.from({ length: lines }, () => ({ productId: product._id, name: product.name, price: 60, quantity: 1 })),
    itemTotal: 60,
    totalAmount: 60,
    finalPayableAmount: 60,
    vendorZeebacId: vendor.zeebacId,
    paymentMethod: 'ONLINE',
    orderStatus,
  });
};
const rate = (customer, order, body) =>
  call(submitProductReview, {
    user: { id: String(customer._id) },
    params: { orderId: order.orderId },
    body: { productId: String(product._id), rating: 5, ...body },
  });

beforeEach(async () => {
  seq = 0;
  vendor = await Vendor.create({
    storeName: 'Test Store', ownerName: 'Owner', phone: '9123456780', email: 's@test.com', password: 'password123',
    category: 'Grocery', zeebacId: 'ZBV-1001', address: 'Lucknow', status: 'Verified',
  });
  product = await Product.create({ vendorId: vendor._id, name: 'Rice', price: 60, stock: 10 });
  other = await Product.create({ vendorId: vendor._id, name: 'Dal', price: 80, stock: 10 });
  alice = await User.create({ name: 'Alice', phone: '9876543210', status: 'Active', zeebacId: 'ZBC-1' });
  bob = await User.create({ name: 'Bob', phone: '9876543211', status: 'Active', zeebacId: 'ZBC-2' });
});

describe('product reviews', () => {
  it.each(['PLACED', 'OUT_FOR_DELIVERY', 'CANCELLED', 'FAILED_DELIVERY'])('refuses a %s order', async (status) => {
    const order = await makeOrder(alice, status);
    expect((await rate(alice, order)).code).toBe(400);
    expect(await ProductReview.countDocuments()).toBe(0);
  });

  it("refuses another customer's order, a product not in the order, and a bad rating", async () => {
    const order = await makeOrder(alice);
    expect((await rate(bob, order)).code).toBe(404);
    expect((await rate(alice, order, { productId: String(other._id) })).code).toBe(400);
    for (const rating of [0, 6, 4.5, 'x', undefined]) {
      expect((await rate(alice, order, { rating })).code).toBe(400);
    }
    expect(await ProductReview.countDocuments()).toBe(0);
  });

  it('averages customers, and counts a repeat buyer once', async () => {
    await rate(alice, await makeOrder(alice), { rating: 1 });
    await rate(bob, await makeOrder(bob), { rating: 4 });
    const res = await rate(alice, await makeOrder(alice), { rating: 5, text: ' Great ' });
    expect(res).toMatchObject({ code: 200, data: { rating: 5, text: 'Great', ratingAvg: 4.5, ratingCount: 2 } });

    const saved = await Product.findById(product._id);
    expect(saved.ratingAvg).toBe(4.5);
    expect(saved.ratingCount).toBe(2);
    expect((await Product.findById(other._id)).ratingCount).toBe(0);
  });

  it('keeps one review when the button is tapped twice at once', async () => {
    const order = await makeOrder(alice);
    const results = await Promise.all([rate(alice, order), rate(alice, order)]);
    expect(results.map((r) => r.code)).toEqual([200, 200]);
    expect(await ProductReview.countDocuments()).toBe(1);
  });

  it('lists each product of the order once with the existing rating', async () => {
    const order = await makeOrder(alice, 'DELIVERED', 2);
    const load = () => call(getOrderProductReviews, { user: { id: String(alice._id) }, params: { orderId: order.orderId } });
    expect((await load()).data).toMatchObject([{ name: 'Rice', review: null }]);
    await rate(alice, order, { rating: 3 });
    expect((await load()).data).toMatchObject([{ name: 'Rice', review: { rating: 3 } }]);
  });

  it('shows reviews publicly without customer ids, and only the owning store can reply', async () => {
    await rate(alice, await makeOrder(alice), { rating: 4 });
    const review = await ProductReview.findOne();
    const reply = (id) =>
      call(replyToProductReview, { user: { id: String(id) }, params: { id: String(review._id) }, body: { text: 'Thanks' } });
    expect((await reply(new mongoose.Types.ObjectId())).code).toBe(404);
    expect((await reply(vendor._id)).code).toBe(200);

    const pub = await call(getProductReviews, { params: { productId: String(product._id) } });
    expect(pub.data).toMatchObject({ ratingAvg: 4, ratingCount: 1, hasMore: false, breakdown: { 4: 1 } });
    expect(pub.data.reviews[0]).toMatchObject({ customerName: 'Alice', reply: { text: 'Thanks' } });
    expect(pub.data.reviews[0].customerId).toBeUndefined();

    const mine = await call(getVendorProductReviews, { user: { id: String(vendor._id) } });
    expect(mine.data).toMatchObject([{ productName: 'Rice', rating: 4 }]);
  });

  it('recomputes the rating when admin deletes the customer', async () => {
    await rate(alice, await makeOrder(alice), { rating: 1 });
    await rate(bob, await makeOrder(bob), { rating: 5 });
    expect((await call(deleteUser, { params: { id: String(alice._id) } })).code).toBe(200);
    expect(await Product.findById(product._id)).toMatchObject({ ratingAvg: 5, ratingCount: 1 });
  });
});
