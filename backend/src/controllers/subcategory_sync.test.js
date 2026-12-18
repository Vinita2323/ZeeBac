import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import Category from '../models/Category.js';
import { getVendorCategories } from './vendor.controller.js';
import { addSubcategory, updateSubcategory, deleteSubcategory, reorderSubcategories } from './category.controller.js';
import { getVendorCategories as getOnboardingCategories } from './signup.controller.js';
import { getCategories as getCustomerCategories } from './user.controller.js';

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
const makeVendor = async (over = {}) => {
  seq += 1;
  return Vendor.create({
    zeebacId: `ZBV-S${seq}`,
    ownerName: `Owner ${seq}`,
    storeName: `Store ${seq}`,
    phone: `91000000${String(seq).padStart(2, '0')}`,
    businessType: 'Retailer',
    shopType: 'Independent Store',
    status: 'Verified',
    applicationStatus: 'APPROVED',
    subscription: { status: 'ACTIVE', expiresAt: new Date(Date.now() + 30 * 864e5) },
    ...over,
  });
};

const electronicsWithSubs = () =>
  Category.create({
    name: 'Electronics',
    icon: 'devices',
    displayOrder: 10,
    isActive: true,
    subcategories: [
      { name: 'Mobile Accessories', slug: 'mobile-accessories', displayOrder: 10, isActive: true },
      { name: 'Audio & Headphones', slug: 'audio-and-headphones', displayOrder: 20, isActive: true },
    ],
  });

describe('A seller adding a product sees the admin\'s sub-categories', () => {
  it('serves the admin list for the seller\'s business category', async () => {
    await electronicsWithSubs();
    const vendor = await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getVendorCategories({ user: { id: vendor._id } }, res);
    const data = body(res).data;

    expect(data.adminCategories).toEqual(['Mobile Accessories', 'Audio & Headphones']);
    expect(data.categories).toEqual(['All', 'Mobile Accessories', 'Audio & Headphones', 'Others']);
  });

  it('gives two sellers in the same category the identical list', async () => {
    await electronicsWithSubs();
    const a = await makeVendor({ category: 'Electronics' });
    const b = await makeVendor({ category: 'Electronics' });

    const resA = makeRes();
    const resB = makeRes();
    await getVendorCategories({ user: { id: a._id } }, resA);
    await getVendorCategories({ user: { id: b._id } }, resB);

    expect(body(resA).data.categories).toEqual(body(resB).data.categories);
  });

  it('respects the admin order and hides sub-categories switched off', async () => {
    await Category.create({
      name: 'Electronics',
      subcategories: [
        { name: 'Zebra Last', slug: 'zebra-last', displayOrder: 99, isActive: true },
        { name: 'Alpha First', slug: 'alpha-first', displayOrder: 1, isActive: true },
        { name: 'Retired', slug: 'retired', displayOrder: 50, isActive: false },
      ],
    });
    const vendor = await makeVendor({ category: 'Electronics' });

    const res = makeRes();
    await getVendorCategories({ user: { id: vendor._id } }, res);
    expect(body(res).data.adminCategories).toEqual(['Alpha First', 'Zebra Last']);
  });

  it('keeps the seller\'s own additions but never duplicates the admin list', async () => {
    await electronicsWithSubs();
    const vendor = await makeVendor({
      category: 'Electronics',
      // "mobile accessories" is the admin's entry in a different casing; it
      // must not appear a second time.
      customCategories: ['Drone Spares', 'mobile accessories'],
    });

    const res = makeRes();
    await getVendorCategories({ user: { id: vendor._id } }, res);
    const list = body(res).data.categories;

    expect(list).toEqual(['All', 'Mobile Accessories', 'Audio & Headphones', 'Drone Spares', 'Others']);
    expect(list.filter((c) => c.toLowerCase() === 'mobile accessories')).toHaveLength(1);
  });

  it('no longer guesses from keywords: a fitness shop gets fitness, not pharmacy', async () => {
    await Category.create({
      name: 'Health & Fitness',
      subcategories: [
        { name: 'Gym Equipment', slug: 'gym-equipment', displayOrder: 10, isActive: true },
        { name: 'Sports Nutrition', slug: 'sports-nutrition', displayOrder: 20, isActive: true },
      ],
    });
    const vendor = await makeVendor({ category: 'Health & Fitness' });

    const res = makeRes();
    await getVendorCategories({ user: { id: vendor._id } }, res);
    const list = body(res).data.categories;

    expect(list).toContain('Gym Equipment');
    // The old keyword map matched 'health' and served the pharmacy list.
    expect(list).not.toContain('Medicines & First Aid');
  });
});

describe('Admin manages sub-categories from the category page', () => {
  it('adds one and refuses a duplicate in any casing', async () => {
    const cat = await electronicsWithSubs();

    const ok = makeRes();
    await addSubcategory({ params: { id: cat._id }, body: { name: 'Cables & Chargers' } }, ok);
    expect(ok.status).toHaveBeenCalledWith(201);

    const dupe = makeRes();
    await addSubcategory({ params: { id: cat._id }, body: { name: 'cables and chargers' } }, dupe);
    expect(dupe.status).toHaveBeenCalledWith(409);
    expect(body(dupe).code).toBe('SUBCATEGORY_EXISTS');

    expect((await Category.findById(cat._id)).subcategories).toHaveLength(3);
  });

  it('a rename carries the products already filed under the old name', async () => {
    const cat = await electronicsWithSubs();
    const vendor = await makeVendor({ category: 'Electronics' });
    await Product.create({ vendorId: vendor._id, name: 'USB-C Cable', category: 'Mobile Accessories', price: 199 });

    const sub = cat.subcategories[0];
    const res = makeRes();
    await updateSubcategory(
      { params: { id: cat._id, subId: sub._id }, body: { name: 'Phone Accessories' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).renamedProducts).toBe(1);
    expect((await Product.findOne({ name: 'USB-C Cable' })).category).toBe('Phone Accessories');
  });

  it('a rename does not touch a different category\'s products with the same name', async () => {
    const cat = await electronicsWithSubs();
    await Category.create({ name: 'Fashion & Apparel' });
    const electronicsVendor = await makeVendor({ category: 'Electronics' });
    const fashionVendor = await makeVendor({ category: 'Fashion & Apparel' });

    await Product.create({ vendorId: electronicsVendor._id, name: 'Cable', category: 'Mobile Accessories', price: 99 });
    await Product.create({ vendorId: fashionVendor._id, name: 'Phone Pouch', category: 'Mobile Accessories', price: 299 });

    await updateSubcategory(
      { params: { id: cat._id, subId: cat.subcategories[0]._id }, body: { name: 'Phone Accessories' } },
      makeRes()
    );

    expect((await Product.findOne({ name: 'Cable' })).category).toBe('Phone Accessories');
    expect((await Product.findOne({ name: 'Phone Pouch' })).category).toBe('Mobile Accessories');
  });

  it('warns before deleting one that products are filed under', async () => {
    const cat = await electronicsWithSubs();
    const vendor = await makeVendor({ category: 'Electronics' });
    await Product.create({ vendorId: vendor._id, name: 'Earbuds', category: 'Audio & Headphones', price: 1499 });

    const blocked = makeRes();
    await deleteSubcategory({ params: { id: cat._id, subId: cat.subcategories[1]._id }, query: {} }, blocked);
    expect(blocked.status).toHaveBeenCalledWith(409);
    expect(body(blocked).code).toBe('SUBCATEGORY_IN_USE');
    expect(body(blocked).productCount).toBe(1);
    expect((await Category.findById(cat._id)).subcategories).toHaveLength(2);

    const forced = makeRes();
    await deleteSubcategory(
      { params: { id: cat._id, subId: cat.subcategories[1]._id }, query: { force: 'true' } },
      forced
    );
    expect(forced.status).toHaveBeenCalledWith(200);
    expect((await Category.findById(cat._id)).subcategories).toHaveLength(1);
    // The product keeps its stored name rather than being silently re-filed.
    expect((await Product.findOne({ name: 'Earbuds' })).category).toBe('Audio & Headphones');
  });

  it('reorders them', async () => {
    const cat = await electronicsWithSubs();
    const reversed = [cat.subcategories[1]._id, cat.subcategories[0]._id];

    await reorderSubcategories({ params: { id: cat._id }, body: { order: reversed } }, makeRes());

    const vendor = await makeVendor({ category: 'Electronics' });
    const res = makeRes();
    await getVendorCategories({ user: { id: vendor._id } }, res);
    expect(body(res).data.adminCategories).toEqual(['Audio & Headphones', 'Mobile Accessories']);
  });
});

describe('All three category pickers agree', () => {
  it('onboarding, the customer strip and the product picker come from one place', async () => {
    await electronicsWithSubs();
    await Category.create({ name: 'Fashion & Apparel', icon: 'apparel', displayOrder: 20, isActive: true });
    await Category.create({ name: 'Hidden One', displayOrder: 30, isActive: false });
    const vendor = await makeVendor({ category: 'Electronics' });

    // 1. What a seller picks from during onboarding.
    const onboarding = makeRes();
    await getOnboardingCategories({}, onboarding);
    const onboardingNames = body(onboarding).data;

    // 2. What a customer sees on the shop page.
    const customer = makeRes();
    await getCustomerCategories({ query: {} }, customer);
    const customerNames = body(customer).data.map((c) => c.name);

    // Both are the admin's active list; the customer strip additionally drops
    // categories with no live store, so it is a subset and never a superset.
    expect(onboardingNames).toEqual(['Electronics', 'Fashion & Apparel']);
    expect(customerNames).toEqual(['Electronics']);
    expect(customerNames.every((n) => onboardingNames.includes(n))).toBe(true);
    expect(onboardingNames).not.toContain('Hidden One');

    // 3. The product picker is the sub-categories of the seller's category,
    //    which is a different level and must not repeat the category names.
    const products = makeRes();
    await getVendorCategories({ user: { id: vendor._id } }, products);
    const productNames = body(products).data.adminCategories;
    expect(productNames).toEqual(['Mobile Accessories', 'Audio & Headphones']);
    expect(productNames).not.toContain('Electronics');
    expect(productNames).not.toContain('Fashion & Apparel');
  });
});
