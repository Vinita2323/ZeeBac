import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import { toggleFavoriteProduct, getFavoriteProducts, toggleFavoriteVendor, getFavoriteVendors } from './user.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const body = (res) => res.json.mock.calls[0][0];

let seq = 0;
const makeUser = async () => {
  const _id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id, phone: `95${String(Date.now()).slice(-8)}${seq++}`, zeebacId: String(_id) });
  return _id;
};
const makeVendor = async (status = 'Verified') => {
  seq += 1;
  return Vendor.create({
    zeebacId: `ZBV-W${seq}`, ownerName: 'Owner', storeName: `Wish Store ${seq}`,
    phone: `93${Math.floor(10000000 + Math.random() * 89999999)}`, status, address: { city: 'Indore' },
  });
};
const makeProduct = async (vendor, extra = {}) => {
  seq += 1;
  return Product.create({ vendorId: vendor._id, productId: `ZBP-${200000 + seq}`, name: `Item ${seq}`, price: 100, mrp: 120, unit: 'Pc', stock: 3, isActive: true, ...extra });
};
const toggle = async (userId, productId) => {
  const res = makeRes();
  await toggleFavoriteProduct({ user: { id: String(userId) }, params: { productId: String(productId) } }, res);
  return res;
};
const list = async (userId) => {
  const res = makeRes();
  await getFavoriteProducts({ user: { id: String(userId) } }, res);
  return body(res).data;
};

describe('Product wishlist', () => {
  it('adds and removes a product, newest first, with its store', async () => {
    const user = await makeUser();
    const vendor = await makeVendor();
    const a = await makeProduct(vendor);
    const b = await makeProduct(vendor);

    expect(body(await toggle(user, a._id)).isFavorite).toBe(true);
    expect(body(await toggle(user, b._id)).isFavorite).toBe(true);
    let items = await list(user);
    expect(items.map((p) => String(p._id))).toEqual([String(b._id), String(a._id)]);
    expect(items[0]).toMatchObject({ isAvailable: true, inStock: true, displayPrice: 100, displayMrp: 120 });
    expect(items[0].vendor.storeName).toBe(vendor.storeName);

    expect(body(await toggle(user, a._id)).isFavorite).toBe(false);
    items = await list(user);
    expect(items.map((p) => String(p._id))).toEqual([String(b._id)]);
  });

  it('is separate from the saved-stores list', async () => {
    const user = await makeUser();
    const vendor = await makeVendor();
    const p = await makeProduct(vendor);
    await toggle(user, p._id);

    const storesRes = makeRes();
    await getFavoriteVendors({ user: { id: String(user) } }, storesRes);
    expect(body(storesRes).data).toEqual([]);

    await toggleFavoriteVendor({ user: { id: String(user) }, params: { vendorId: String(vendor._id) } }, makeRes());
    expect((await list(user)).map((x) => String(x._id))).toEqual([String(p._id)]);
  });

  it('refuses a product that is switched off or does not exist', async () => {
    const user = await makeUser();
    const vendor = await makeVendor();
    const off = await makeProduct(vendor, { isActive: false });
    expect((await toggle(user, off._id)).status).toHaveBeenCalledWith(404);
    expect((await toggle(user, new mongoose.Types.ObjectId())).status).toHaveBeenCalledWith(404);
    expect((await toggle(user, 'not-an-id')).status).toHaveBeenCalledWith(400);
    expect(await list(user)).toEqual([]);
  });

  it('keeps a product that later went unavailable, marked as such; drops a deleted one', async () => {
    const user = await makeUser();
    const vendor = await makeVendor();
    const p = await makeProduct(vendor);
    const gone = await makeProduct(vendor);
    await toggle(user, p._id);
    await toggle(user, gone._id);
    await Product.updateOne({ _id: p._id }, { isActive: false });
    await Product.deleteOne({ _id: gone._id });

    const items = await list(user);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ isAvailable: false });
    // An unavailable product can still be removed.
    expect(body(await toggle(user, p._id)).isFavorite).toBe(false);
  });

  it('shows the cheapest option price for a product sold in options', async () => {
    const user = await makeUser();
    const vendor = await makeVendor();
    const p = await makeProduct(vendor, {
      stock: 0,
      variants: [
        { label: '1 kg', price: 90, mrp: 100, stock: 0 },
        { label: '500 g', price: 50, mrp: 55, stock: 4 },
      ],
    });
    await toggle(user, p._id);
    const [item] = await list(user);
    expect(item).toMatchObject({ hasOptions: true, displayPrice: 50, displayMrp: 55, inStock: true });
  });
});
