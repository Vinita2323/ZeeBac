import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { createOrder, updateOrderStatus } from './order.controller.js';
import { createProduct, updateProduct } from './vendor.controller.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../utils/orderStatusNotify.util.js', () => ({ notifyOrderStatusChange: vi.fn() }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  return res;
};

let seq = 0;
const seed = async () => {
  seq += 1;
  const vendorId = oid();
  const customerId = oid();
  const zeebacId = `ZV-V${seq}`;
  await mongoose.connection.collection('vendors').insertOne({
    _id: vendorId, zeebacId, phone: `7100${seq}`, storeName: 'Variant Store',
    category: 'Groceries', status: 'Verified', cashbackRate: 0,
    address: { state: 'Madhya Pradesh' },
  });
  await mongoose.connection.collection('users').insertOne({
    _id: customerId, zeebacId: `ZU-V${seq}`, phone: `6100${seq}`, status: 'Active', name: 'Cust',
  });
  return { vendorId, customerId, zeebacId };
};

const addProduct = async (vendorId, body) => {
  const res = makeRes();
  await createProduct({ user: { id: String(vendorId) }, body, files: null }, res);
  return res;
};

const placeOrder = async ({ customerId, zeebacId, items }) => {
  const res = makeRes();
  await createOrder({
    user: { id: String(customerId) },
    body: {
      vendorZeebacId: zeebacId, items, fulfillmentType: 'pickup',
      paymentMethod: 'CASH', redeemPoints: 0,
    },
  }, res);
  return res;
};

describe('Seller defines variants', () => {
  it('saves variants with their own price, MRP and stock', async () => {
    const { vendorId } = await seed();
    const res = await addProduct(vendorId, {
      name: 'Atta', price: 200, mrp: 250, stock: 0, category: 'Groceries',
      variants: JSON.stringify([
        { label: '500 g', price: 120, mrp: 150, stock: 7, sku: 'A-500' },
        { label: '1 kg', price: 220, mrp: 260, stock: 4, sku: 'A-1K' },
      ]),
    });
    expect(res.statusCode).toBe(201);
    const saved = await Product.findById(res.body.data._id);
    expect(saved.variants).toHaveLength(2);
    expect(saved.variants[0].price).toBe(120);
    expect(saved.variants[0].stock).toBe(7);
    expect(saved.requiresVariant()).toBe(true);
  });

  it('rejects a variant priced above its MRP, naming the variant', async () => {
    const { vendorId } = await seed();
    const res = await addProduct(vendorId, {
      name: 'Atta', price: 200, mrp: 250,
      variants: JSON.stringify([{ label: '1 kg', price: 400, mrp: 300, stock: 1 }]),
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/Variant "1 kg".*MRP ₹300 cannot be less than the selling price ₹400/);
  });

  it('rejects a product priced above its own MRP', async () => {
    const { vendorId } = await seed();
    const res = await addProduct(vendorId, { name: 'Oil', price: 300, mrp: 250 });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/MRP ₹250 cannot be less than the selling price ₹300/);
  });

  it('rejects duplicate variant names and unnamed variants', async () => {
    const { vendorId } = await seed();
    const dup = await addProduct(vendorId, {
      name: 'Tee', price: 500,
      variants: JSON.stringify([{ label: 'M', price: 500 }, { label: 'm', price: 600 }]),
    });
    expect(dup.statusCode).toBe(400);
    expect(dup.body.message).toMatch(/two variants named "m"/i);

    const unnamed = await addProduct(vendorId, {
      name: 'Tee', price: 500, variants: JSON.stringify([{ price: 500, stock: 2 }]),
    });
    expect(unnamed.statusCode).toBe(400);
    expect(unnamed.body.message).toMatch(/needs a name/i);
  });

  it('keeps variant ids across an edit so placed orders still resolve', async () => {
    const { vendorId } = await seed();
    const created = await addProduct(vendorId, {
      name: 'Atta', price: 200,
      variants: JSON.stringify([{ label: '500 g', price: 120, mrp: 150, stock: 7 }]),
    });
    const before = await Product.findById(created.body.data._id);
    const vid = String(before.variants[0]._id);

    const res = makeRes();
    await updateProduct({
      params: { id: String(before._id) }, user: { id: String(vendorId) }, files: null,
      body: { variants: JSON.stringify([{ _id: vid, label: '500 g', price: 130, mrp: 160, stock: 9 }]) },
    }, res);
    expect(res.statusCode).toBe(200);

    const after = await Product.findById(before._id);
    expect(String(after.variants[0]._id)).toBe(vid);
    expect(after.variants[0].price).toBe(130);
    expect(after.variants[0].stock).toBe(9);
  });
});

describe('Customer ordering a variant product', () => {
  const build = async () => {
    const ctx = await seed();
    const res = await addProduct(ctx.vendorId, {
      name: 'Atta', price: 999, mrp: 999, stock: 50, category: 'Groceries', gst: 0,
      variants: JSON.stringify([
        { label: '500 g', price: 120, mrp: 150, stock: 7, sku: 'A-500' },
        { label: '1 kg', price: 220, mrp: 260, stock: 2, sku: 'A-1K' },
      ]),
    });
    const product = await Product.findById(res.body.data._id);
    return { ...ctx, product };
  };

  it('refuses the order when no variant was chosen, and lists the options', async () => {
    const { customerId, zeebacId, product } = await build();
    const res = await placeOrder({
      customerId, zeebacId,
      items: [{ productId: String(product._id), quantity: 1 }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('VARIANT_REQUIRED');
    expect(res.body.message).toMatch(/choose an option for "Atta"/);
    expect(res.body.data.options.map((o) => o.label)).toEqual(['500 g', '1 kg']);
  });

  it('charges the VARIANT price, never the parent price or a client-sent price', async () => {
    const { customerId, zeebacId, product } = await build();
    const vid = String(product.variants[1]._id); // 1 kg @ 220
    const res = await placeOrder({
      customerId, zeebacId,
      // The client claims ₹1 — the server must ignore it entirely.
      items: [{ productId: String(product._id), variantId: vid, quantity: 2, price: 1 }],
    });
    expect(res.statusCode).toBe(201);
    const order = await Order.findOne({ orderId: res.body.data.order.orderId });
    expect(order.items[0].price).toBe(220);
    expect(order.items[0].variant).toBe('1 kg');
    expect(String(order.items[0].variantId)).toBe(vid);
    expect(order.items[0].sku).toBe('A-1K');
    expect(order.itemTotal).toBe(440);
  });

  it('resolves a variant sent by label, for a basket saved before ids existed', async () => {
    const { customerId, zeebacId, product } = await build();
    const res = await placeOrder({
      customerId, zeebacId,
      items: [{ productId: String(product._id), variant: '500 g', quantity: 1 }],
    });
    expect(res.statusCode).toBe(201);
    const order = await Order.findOne({ orderId: res.body.data.order.orderId });
    expect(order.items[0].price).toBe(120);
    expect(String(order.items[0].variantId)).toBe(String(product.variants[0]._id));
  });

  it('refuses a quantity the chosen variant cannot cover', async () => {
    const { customerId, zeebacId, product } = await build();
    const res = await placeOrder({
      customerId, zeebacId,
      items: [{ productId: String(product._id), variantId: String(product.variants[1]._id), quantity: 5 }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('VARIANT_OUT_OF_STOCK');
    expect(res.body.message).toMatch(/Only 2 left of "Atta — 1 kg"/);
  });

  it('refuses a variant that was withdrawn while it sat in the basket', async () => {
    const { customerId, zeebacId, product } = await build();
    const stale = String(product.variants[0]._id);
    product.variants[0].isActive = false;
    await product.save();

    const res = await placeOrder({
      customerId, zeebacId,
      items: [{ productId: String(product._id), variantId: stale, quantity: 1 }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('VARIANT_REQUIRED');
    expect(res.body.message).toMatch(/no longer available in the option you chose/);
  });
});

describe('Variant stock moves on the right shelf', () => {
  it('accepting an order draws down only the ordered variant; cancelling puts it back', async () => {
    const ctx = await seed();
    const created = await addProduct(ctx.vendorId, {
      name: 'Atta', price: 999, mrp: 999, stock: 50, gst: 0,
      variants: JSON.stringify([
        { label: '500 g', price: 120, mrp: 150, stock: 7 },
        { label: '1 kg', price: 220, mrp: 260, stock: 4 },
      ]),
    });
    const product = await Product.findById(created.body.data._id);
    const half = String(product.variants[0]._id);

    const placed = await placeOrder({
      customerId: ctx.customerId, zeebacId: ctx.zeebacId,
      items: [{ productId: String(product._id), variantId: half, quantity: 3 }],
    });
    expect(placed.statusCode).toBe(201);
    const orderId = placed.body.data.order.orderId;

    const accept = makeRes();
    await updateOrderStatus(
      { params: { orderId }, user: { id: String(ctx.vendorId), role: 'vendor' }, body: { status: 'CONFIRMED' } },
      accept
    );
    expect(accept.statusCode).toBe(200);

    let after = await Product.findById(product._id);
    expect(after.variants[0].stock).toBe(4); // 7 − 3
    expect(after.variants[1].stock).toBe(4); // untouched
    expect(after.stock).toBe(8); // the total of the options falls with it

    // A store cannot cancel an order it has already accepted (ALREADY_ACCEPTED),
    // so the restore path is exercised through an admin cancellation.
    const cancel = makeRes();
    await updateOrderStatus(
      { params: { orderId }, user: { id: String(oid()), role: 'admin' },
        body: { status: 'CANCELLED', cancellationReason: 'test' } },
      cancel
    );
    expect(cancel.statusCode).toBe(200);

    after = await Product.findById(product._id);
    expect(after.variants[0].stock).toBe(7); // restored to the same shelf
    expect(after.variants[1].stock).toBe(4);
    expect(after.stock).toBe(11);
  });
});
