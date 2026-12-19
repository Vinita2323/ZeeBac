import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Product from '../models/Product.js';
import { createProduct, updateProduct, discardExpiredProductStock } from './vendor.controller.js';
import { recordStockAudit } from './b2b.controller.js';
import { deductOrderStock, restoreOrderStock } from '../utils/orderStock.util.js';
import { adjustProductStock } from '../utils/variantStock.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const call = async (fn, req) => {
  const res = { statusCode: 200 };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  await fn({ files: null, ...req }, res);
  return res;
};

const vendorId = new mongoose.Types.ObjectId();
const user = { id: String(vendorId) };
const OPTIONS = [
  { label: '1 kg', price: 200, mrp: 300, stock: 4 },
  { label: '500 g', price: 120, mrp: 150, stock: 7 },
];
const create = async (body) => {
  const res = await call(createProduct, { user, body: { name: 'Atta', category: 'Others', ...body } });
  expect(res.statusCode).toBe(201);
  return Product.findById(res.body.data._id);
};
const figures = async (id) => {
  const p = await Product.findById(id);
  return { price: p.price, mrp: p.mrp, stock: p.stock, options: p.variants.map((v) => v.stock) };
};
const update = (id, body) => call(updateProduct, { user, params: { id: String(id) }, body });

describe('A product sold in options takes its figures from them', () => {
  it('on create, ignoring (or not needing) product-level values', async () => {
    const typed = await create({ price: 999, mrp: 999, stock: 50, variants: OPTIONS });
    expect(await figures(typed._id)).toEqual({ price: 120, mrp: 150, stock: 11, options: [4, 7] });
    const blank = await create({ price: '', mrp: '', stock: '', variants: OPTIONS });
    expect(await figures(blank._id)).toMatchObject({ price: 120, mrp: 150, stock: 11 });
    expect(blank.wholesalePrice).toBe(120);
  });

  it('on edit, leaving hidden options out, and with none on sale stock is 0', async () => {
    const p = await create({ variants: OPTIONS });
    const rows = p.variants.map((v) => v.toObject());
    await update(p._id, { price: 5, stock: 5, variants: [rows[0], { ...rows[1], isActive: false }] });
    expect(await figures(p._id)).toMatchObject({ price: 200, mrp: 300, stock: 4 });
    await update(p._id, { variants: rows.map((r) => ({ ...r, isActive: false })) });
    expect((await figures(p._id)).stock).toBe(0);
  });

  it('refuses a product-level change but accepts the same values re-sent', async () => {
    const p = await create({ variants: OPTIONS });
    expect((await update(p._id, { stock: 50 })).statusCode).toBe(400);
    expect((await update(p._id, { price: 90 })).statusCode).toBe(400);
    expect((await update(p._id, { price: 120, mrp: 150, stock: 11, name: 'New' })).statusCode).toBe(200);
    const audit = await call(recordStockAudit, { user, body: { productId: String(p._id), countedStock: 3 } });
    expect(audit.statusCode).toBe(400);
    expect((await figures(p._id)).stock).toBe(11);
  });

  it('uses the product-level values again once every option is removed', async () => {
    const p = await create({ variants: OPTIONS });
    await update(p._id, { price: 80, mrp: 90, stock: 3, variants: [] });
    expect(await figures(p._id)).toEqual({ price: 80, mrp: 90, stock: 3, options: [] });
  });

  it('writes off every option when expired stock is discarded', async () => {
    const p = await create({ variants: OPTIONS });
    const res = await call(discardExpiredProductStock, { user, params: { id: String(p._id) } });
    expect(res.body.data.discardedUnits).toBe(11);
    expect(await figures(p._id)).toMatchObject({ stock: 0, options: [0, 0] });
  });
});

describe('Stock movements keep the option and the total together', () => {
  it('order accepted then cancelled, including a short option', async () => {
    const p = await create({ variants: OPTIONS });
    const Order = mongoose.model('Order');
    const _id = new mongoose.Types.ObjectId();
    const items = [{ productId: p._id, variantId: p.variants[0]._id, variant: '1 kg', name: 'Atta', quantity: 6, price: 200 }];
    await Order.collection.insertOne({ _id, orderId: 'O-1', vendorId, items });
    const order = { _id, orderId: 'O-1', vendorId, items };
    await deductOrderStock(order);
    expect(await figures(p._id)).toMatchObject({ stock: 7, options: [0, 7] });
    await restoreOrderStock(order);
    expect(await figures(p._id)).toMatchObject({ stock: 11, options: [4, 7] });
  });

  it('counter sale takes only the chosen option, and nothing when it is short', async () => {
    const p = await create({ variants: OPTIONS });
    const sale = (delta) => adjustProductStock({
      productId: p._id, vendorId, variantId: p.variants[0]._id, delta, requireAvailable: true,
    });
    expect(await sale(-3)).toBe(true);
    expect(await sale(-3)).toBe(false);
    expect(await figures(p._id)).toMatchObject({ stock: 8, options: [1, 7] });
  });

  it('still works for a product without options', async () => {
    const p = await create({ price: 20, stock: 5 });
    await adjustProductStock({ productId: p._id, vendorId, delta: -2, requireAvailable: true });
    expect((await figures(p._id)).stock).toBe(3);
  });
});
