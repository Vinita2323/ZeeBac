import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Category from '../models/Category.js';
import { getCategories, getVendorsByCategory } from './user.controller.js';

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
// A store a customer can actually see: verified, retailer, live subscription.
const makeVendor = async (over = {}) => {
  seq += 1;
  return Vendor.create({
    zeebacId: `ZBV-T${seq}`,
    ownerName: `Owner ${seq}`,
    storeName: `Store ${seq}`,
    phone: `90000000${String(seq).padStart(2, '0')}`,
    businessType: 'Retailer',
    shopType: 'Independent Store',
    status: 'Verified',
    applicationStatus: 'APPROVED',
    subscription: { status: 'ACTIVE', expiresAt: new Date(Date.now() + 30 * 864e5) },
    ...over,
  });
};

const makeCategory = (name, over = {}) =>
  Category.create({ name, icon: 'storefront', displayOrder: 0, isActive: true, ...over });

const body = (res) => res.json.mock.calls[0][0];

describe('The customer category strip is whatever the admin says it is', () => {
  it('returns the admin order, names and icons -- not vendor data', async () => {
    await makeCategory('Electronics', { icon: 'devices', displayOrder: 30 });
    await makeCategory('Groceries & Supermarkets', { icon: 'local_grocery_store', displayOrder: 10 });
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Groceries & Supermarkets' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    const data = body(res).data;

    // Admin's displayOrder wins, not insertion order or alphabetical.
    expect(data.map((c) => c.name)).toEqual(['Groceries & Supermarkets', 'Electronics']);
    expect(data.map((c) => c.icon)).toEqual(['local_grocery_store', 'devices']);
    expect(data.map((c) => c.slug)).toEqual(['groceries-and-supermarkets', 'electronics']);
  });

  it('never leaks shopType into the strip', async () => {
    await makeCategory('Fashion & Apparel');
    await makeVendor({ category: 'Fashion & Apparel', shopType: 'Chain & Brand' });
    await makeVendor({ category: 'Fashion & Apparel', shopType: 'Independent Store' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    const names = body(res).data.map((c) => c.name);

    expect(names).toEqual(['Fashion & Apparel']);
    expect(names).not.toContain('Independent Store');
    expect(names).not.toContain('Chain & Brand');
  });

  it('hides a category the admin switched off, even with live stores', async () => {
    await makeCategory('Electronics');
    await makeCategory('Retired Thing', { isActive: false });
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Retired Thing' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    expect(body(res).data.map((c) => c.name)).toEqual(['Electronics']);
  });

  it('hides a category with no visible store, so no chip opens an empty list', async () => {
    await makeCategory('Electronics', { displayOrder: 10 });
    await makeCategory('Home & Furniture', { displayOrder: 20 }); // nobody in it
    await makeCategory('Jewellery', { displayOrder: 30 });
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Jewellery', status: 'Pending' }); // not visible

    const res = makeRes();
    await getCategories({ query: {} }, res);
    expect(body(res).data.map((c) => c.name)).toEqual(['Electronics']);
  });

  it('counts only the stores a customer can see', async () => {
    await makeCategory('Electronics');
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Electronics', status: 'Suspended' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    expect(body(res).data[0].storeCount).toBe(2);
  });

  it('follows an admin rename without a deploy', async () => {
    const cat = await makeCategory('Electronics', { icon: 'devices' });
    await makeVendor({ category: 'Electronics' });

    // What the admin rename endpoint does: rename the row, move the vendors.
    cat.name = 'Electronics & Gadgets';
    await cat.save();
    await Vendor.updateMany({ category: 'Electronics' }, { $set: { category: 'Electronics & Gadgets' } });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    expect(body(res).data[0]).toMatchObject({
      name: 'Electronics & Gadgets',
      slug: 'electronics-and-gadgets',
      storeCount: 1,
    });
  });
});

describe('Tapping a category returns that category\'s stores', () => {
  it('resolves the slug the app sends', async () => {
    await makeCategory('Groceries & Supermarkets');
    await makeCategory('Electronics');
    const grocer = await makeVendor({ category: 'Groceries & Supermarkets' });
    await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getVendorsByCategory({ params: { name: 'groceries-and-supermarkets' }, query: {} }, res);
    const data = body(res).data;
    expect(data).toHaveLength(1);
    expect(data[0].zeebacId).toBe(grocer.zeebacId);
  });

  it('still accepts a display name, for clients holding an older link', async () => {
    await makeCategory('Electronics');
    await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getVendorsByCategory({ params: { name: 'Electronics' }, query: {} }, res);
    expect(body(res).data).toHaveLength(1);
  });

  it('returns everything for All', async () => {
    await makeCategory('Electronics');
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getVendorsByCategory({ params: { name: 'All' }, query: {} }, res);
    expect(body(res).data).toHaveLength(2);
  });

  it('no longer treats a shopType as a category', async () => {
    await makeCategory('Electronics');
    await makeVendor({ category: 'Electronics', shopType: 'Independent Store' });

    const res = makeRes();
    await getVendorsByCategory({ params: { name: 'Independent Store' }, query: {} }, res);
    // Not a category, so not a category filter. It used to silently return
    // every independent store as though that were something to shop for.
    expect(body(res).data).toEqual([]);
  });

  it('filters by business structure only through its own parameter', async () => {
    await makeCategory('Electronics');
    const chain = await makeVendor({ category: 'Electronics', shopType: 'Chain & Brand' });
    await makeVendor({ category: 'Electronics', shopType: 'Independent Store' });

    const res = makeRes();
    await getVendorsByCategory({ params: { name: 'electronics' }, query: { shopType: 'Chain & Brand' } }, res);
    const data = body(res).data;
    expect(data).toHaveLength(1);
    expect(data[0].zeebacId).toBe(chain.zeebacId);
  });

  it('returns an empty list for a category the admin never created', async () => {
    await makeCategory('Electronics');
    await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getVendorsByCategory({ params: { name: 'fmcg' }, query: {} }, res);
    expect(body(res).data).toEqual([]);
  });
});

describe('Top strip versus All Categories', () => {
  it('reports placement so the app can split the strip from the sheet', async () => {
    await makeCategory('Groceries & Supermarkets', { displayOrder: 10 });
    await makeCategory('Electronics', { displayOrder: 20 });
    await makeCategory('Jewellery & Watches', { displayOrder: 30, showInStrip: false });
    await makeVendor({ category: 'Groceries & Supermarkets' });
    await makeVendor({ category: 'Electronics' });
    await makeVendor({ category: 'Jewellery & Watches' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    const data = body(res).data;

    // Every category still comes back -- the sheet needs all of them.
    expect(data.map((c) => c.name)).toEqual([
      'Groceries & Supermarkets', 'Electronics', 'Jewellery & Watches',
    ]);
    expect(data.map((c) => c.showInStrip)).toEqual([true, true, false]);
  });

  it('treats being off the strip as placement, not hiding', async () => {
    await makeCategory('Jewellery & Watches', { showInStrip: false });
    const v = await makeVendor({ category: 'Jewellery & Watches' });

    // Still returned, and still filterable: the customer reaches it through
    // "All Categories" rather than the strip.
    const list = makeRes();
    await getCategories({ query: {} }, list);
    expect(body(list).data).toHaveLength(1);

    const filtered = makeRes();
    await getVendorsByCategory({ params: { name: 'jewellery-and-watches' }, query: {} }, filtered);
    expect(body(filtered).data[0].zeebacId).toBe(v.zeebacId);
  });

  it('defaults a new category onto the strip', async () => {
    await makeCategory('Electronics');
    await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    expect(body(res).data[0].showInStrip).toBe(true);
  });

  it('an inactive category stays out of both, strip flag regardless', async () => {
    await makeCategory('Retired', { isActive: false, showInStrip: true });
    await makeVendor({ category: 'Retired' });

    const res = makeRes();
    await getCategories({ query: {} }, res);
    expect(body(res).data).toEqual([]);
  });
});
