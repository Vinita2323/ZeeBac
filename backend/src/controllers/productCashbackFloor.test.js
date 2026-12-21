import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import { createProduct, updateProduct } from './vendor.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; if (!res.code) res.code = 200; return res; };
  return res;
};

const makeVendor = () =>
  new Vendor({ storeName: 'Floor Store', phone: '9000000101', zeebacId: 'ZBV-FLR', shopType: 'Independent Store', cashbackRate: 10, status: 'Verified' }).save({ validateBeforeSave: false });

describe('Product cashback % floor', () => {
  it('refuses a product rate below the store rate', async () => {
    const vendor = await makeVendor();
    const res = makeRes();
    await createProduct({ user: { id: String(vendor._id), role: 'vendor' }, body: { name: 'Rice', price: 100, category: 'Grocery', stock: 5, cashbackPercentage: 3 }, files: [] }, res);
    expect(res.code).toBe(400);
    expect(res.body.code).toBe('CASHBACK_BELOW_STORE_RATE');
    expect(res.body.message).toContain('10%');
  });

  it('accepts empty (store rate) and a higher rate', async () => {
    const vendor = await makeVendor();
    const res = makeRes();
    await createProduct({ user: { id: String(vendor._id), role: 'vendor' }, body: { name: 'Rice', price: 100, category: 'Grocery', stock: 5, cashbackPercentage: '' }, files: [] }, res);
    expect(res.code).toBeLessThan(300);
    const p = await Product.findOne({ vendorId: vendor._id });
    expect(p.cashbackPercentage).toBe(0);

    const up = makeRes();
    await updateProduct({ user: { id: String(vendor._id), role: 'vendor' }, params: { id: String(p._id) }, body: { cashbackPercentage: 15 }, files: [] }, up);
    expect(up.code).toBeLessThan(300);
    expect((await Product.findById(p._id)).cashbackPercentage).toBe(15);
  });
});
