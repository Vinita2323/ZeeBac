import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';

vi.mock('../config/firebase.admin.js', () => ({ firebaseInitialized: false, default: {} }));
vi.mock('../socket/socket.js', () => ({ getIO: () => null }));

const { default: Category } = await import('../models/Category.js');
const { default: Vendor } = await import('../models/Vendor.js');
const { seedCategories, listActiveCategoryNames } = await import('../utils/category.util.js');
const {
  getAdminCategories, createCategory, updateCategory, deleteCategory, reorderCategories,
} = await import('./category.controller.js');
const { getVendorCategories } = await import('./signup.controller.js');

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const res = () => {
  const r = { statusCode: 200 };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};

const ADMIN = { id: '507f1f77bcf86cd799439011' };
const makeVendor = (category, n) => Vendor.create({
  zeebacId: `ZBV-${n}`, ownerName: 'Owner', storeName: `Store ${n}`, phone: `900000000${n}`, category,
});

describe('Admin-managed categories', () => {
  it('seeds a fresh database and is a no-op on a second run', async () => {
    const first = await seedCategories();
    expect(first.created).toBeGreaterThan(0);
    expect(await Category.countDocuments()).toBe(first.created);

    const second = await seedCategories();
    expect(second.created).toBe(0);
    expect(await Category.countDocuments()).toBe(first.created);
  });

  it('picks up categories existing vendors already use, folding casing/spacing variants into one', async () => {
    await makeVendor('Pet Supplies', 1);
    await makeVendor('pet supplies ', 2);   // same category, typed differently
    await makeVendor('  PET  SUPPLIES', 3);
    await makeVendor('Electronics', 4);     // already in the bootstrap list

    await seedCategories();

    const pet = await Category.find({ slug: 'pet-supplies' });
    expect(pet).toHaveLength(1);
    expect(await Category.countDocuments({ slug: 'electronics' })).toBe(1);
  });

  it('refuses a duplicate that differs only in casing or spacing', async () => {
    await createCategory({ body: { name: 'Pet Supplies' }, user: ADMIN }, res());

    const r = res();
    await createCategory({ body: { name: '  pet   supplies ' }, user: ADMIN }, r);

    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('CATEGORY_EXISTS');
    expect(await Category.countDocuments()).toBe(1);
  });

  it('rejects a name with no letters or digits', async () => {
    const r = res();
    await createCategory({ body: { name: '   ---  ' }, user: ADMIN }, r);
    expect(r.statusCode).toBe(400);
  });

  it('renaming a category moves every vendor listed under the old name', async () => {
    const created = res();
    await createCategory({ body: { name: 'Pet Supplies' }, user: ADMIN }, created);
    const id = created.body.data._id;
    await makeVendor('Pet Supplies', 1);
    await makeVendor('Pet Supplies', 2);
    await makeVendor('Electronics', 3);

    const r = res();
    await updateCategory({ params: { id }, body: { name: 'Pets & Aquarium' }, user: ADMIN }, r);

    expect(r.statusCode).toBe(200);
    expect(r.body.renamedVendors).toBe(2);
    expect(await Vendor.countDocuments({ category: 'Pets & Aquarium' })).toBe(2);
    expect(await Vendor.countDocuments({ category: 'Pet Supplies' })).toBe(0);
    expect(await Vendor.countDocuments({ category: 'Electronics' })).toBe(1);
  });

  it('refuses to delete a category that still has vendors, and says how many', async () => {
    const created = res();
    await createCategory({ body: { name: 'Pet Supplies' }, user: ADMIN }, created);
    const id = created.body.data._id;
    await makeVendor('Pet Supplies', 1);

    const r = res();
    await deleteCategory({ params: { id }, query: {}, body: {}, user: ADMIN }, r);

    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('CATEGORY_IN_USE');
    expect(r.body.vendorCount).toBe(1);
    expect(await Category.countDocuments()).toBe(1);
  });

  it('deletes and moves its vendors when a destination is given', async () => {
    const a = res(); await createCategory({ body: { name: 'Pet Supplies' }, user: ADMIN }, a);
    const b = res(); await createCategory({ body: { name: 'Other' }, user: ADMIN }, b);
    await makeVendor('Pet Supplies', 1);

    const r = res();
    await deleteCategory(
      { params: { id: a.body.data._id }, query: { reassignTo: b.body.data._id }, body: {}, user: ADMIN },
      r
    );

    expect(r.statusCode).toBe(200);
    expect(r.body.movedVendors).toBe(1);
    expect(await Vendor.countDocuments({ category: 'Other' })).toBe(1);
    expect(await Category.countDocuments()).toBe(1);
  });

  it('hides a deactivated category from the vendor dropdown without touching its vendors', async () => {
    const created = res();
    await createCategory({ body: { name: 'Pet Supplies' }, user: ADMIN }, created);
    await makeVendor('Pet Supplies', 1);

    await updateCategory({ params: { id: created.body.data._id }, body: { isActive: false }, user: ADMIN }, res());

    expect(await listActiveCategoryNames()).not.toContain('Pet Supplies');
    expect(await Vendor.countDocuments({ category: 'Pet Supplies' })).toBe(1);
  });

  it('serves the vendor dropdown in the admin order, with no hardcoded list behind it', async () => {
    const mk = async (name) => {
      const r = res();
      await createCategory({ body: { name }, user: ADMIN }, r);
      return r.body.data._id;
    };
    const electronics = await mk('Electronics');
    const grocery = await mk('Groceries');
    const pets = await mk('Pets');

    await reorderCategories({ body: { ids: [pets, electronics, grocery] }, user: ADMIN }, res());

    const r = res();
    await getVendorCategories({}, r);
    expect(r.body.data).toEqual(['Pets', 'Electronics', 'Groceries']);
  });

  it('reports how many vendors sit in each category', async () => {
    await createCategory({ body: { name: 'Pet Supplies' }, user: ADMIN }, res());
    await makeVendor('Pet Supplies', 1);
    await makeVendor('Pet Supplies', 2);

    const r = res();
    await getAdminCategories({ user: ADMIN }, r);
    expect(r.body.data.find((c) => c.name === 'Pet Supplies').vendorCount).toBe(2);
  });
});
