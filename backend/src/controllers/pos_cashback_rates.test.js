import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import { computePosCashback } from '../utils/posCashback.util.js';
import { getVendorRedemptionCapacity, describeSettlement } from '../utils/cashbackSettlement.util.js';
import { createPosBillIntent } from './pos.controller.js';
import * as vendorUpi from '../utils/vendorUpi.util.js';
import Product from '../models/Product.js';
import Vendor from '../models/Vendor.js';
import PosBill from '../models/PosBill.js';

vi.mock('../utils/vendorUpi.util.js', async (orig) => ({
  ...(await orig()),
  getVendorPayoutUpi: vi.fn(() => ({ status: 'VERIFIED', upiId: 'store@upi' })),
}));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
beforeEach(clearCollections);

const vendor = { _id: new mongoose.Types.ObjectId(), cashbackRate: 5, shopType: 'Independent Store' };
const seed = async (vendorId) => {
  const rows = [
    { name: 'Oil', price: 250, cashbackPercentage: 3 },
    { name: 'Shampoo', price: 20, cashbackPercentage: 6 },
    { name: 'Biscuit', price: 20, cashbackPercentage: 5 },
    { name: 'Soap', price: 110, cashbackPercentage: 3 },
  ].map((p) => ({ _id: new mongoose.Types.ObjectId(), vendorId, ...p }));
  await Product.collection.insertMany(rows);
  return rows.map((p) => ({ productId: String(p._id), name: p.name, price: p.price, quantity: 1, total: p.price, cashbackPercentage: 90 }));
};

describe('counter bill cashback', () => {
  it('pays at least the store rate and ignores rates sent by the screen', async () => {
    const items = await seed(vendor._id);
    const res = await computePosCashback({ vendor, items, grossAmount: 400, paidAmount: 400 });
    expect(res.lines.map((l) => l.cashbackPercentage)).toEqual([5, 6, 5, 5]);
    expect(res.cashback).toBe(20.2);
    // Half paid with points: half the cashback
    expect((await computePosCashback({ vendor, items, grossAmount: 400, paidAmount: 200 })).cashback).toBe(10.1);
    expect((await computePosCashback({ vendor, items, grossAmount: 400, paidAmount: 0 })).cashback).toBe(0);
  });

  it('uses a brand-level rate, and never another store\'s product', async () => {
    const mine = new mongoose.Types.ObjectId();
    const theirs = new mongoose.Types.ObjectId();
    await Product.collection.insertMany([
      { _id: mine, vendorId: vendor._id, name: 'HRX', branding: { cashbackPercentage: 10 } },
      { _id: theirs, vendorId: new mongoose.Types.ObjectId(), name: 'Other', cashbackPercentage: 50 },
    ]);
    const { lines } = await computePosCashback({
      vendor, grossAmount: 200, paidAmount: 200,
      items: [mine, theirs].map((id) => ({ productId: String(id), price: 100, quantity: 1 })),
    });
    expect(lines.map((l) => l.cashbackPercentage)).toEqual([10, 5]);
  });

  it('custom items and bills without items can raise the store rate, not lower it', async () => {
    const custom = (pct) => computePosCashback({ vendor, items: [{ name: 'X', price: 100, quantity: 1, cashbackPercentage: pct }], grossAmount: 100, paidAmount: 100 });
    expect((await custom(1)).cashback).toBe(5);
    expect((await custom(8)).cashback).toBe(8);
    expect((await computePosCashback({ vendor, grossAmount: 100, paidAmount: 100, billRate: 1 })).cashback).toBe(5);
  });

  it('a UPI counter bill promises the same cashback as the same bill in cash', async () => {
    const v = await Vendor.create({ zeebacId: 'ZBV-9', ownerName: 'O', storeName: 'S', phone: '9811223344', status: 'Verified', cashbackRate: 5 });
    const items = await seed(v._id);
    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await createPosBillIntent({ user: { id: String(v._id) }, body: { amount: 400, items, billNumber: 'BILL-1' } }, res);
    expect(res.code).toBe(200);
    expect(res.body.data).toMatchObject({ cashbackAmount: 20.2, cashbackRate: 5.05 });
    expect((await PosBill.findOne({ billCode: 'BILL-1' })).cashbackAmount).toBe(20.2);
    expect(vendorUpi.getVendorPayoutUpi).toHaveBeenCalled();
  });
});

describe('settlement label', () => {
  it('a store that pays cashback from its coins owes nothing', () => {
    const coins = getVendorRedemptionCapacity({ cashbackIssued: 144.5, cashbackRedeemed: 0, cashbackCoins: 855.5 });
    expect(coins.settlementStatus).toBe('SETTLED');
    expect(describeSettlement(coins)).toMatch(/cleared/);
    const credit = getVendorRedemptionCapacity({ cashbackIssued: 500, cashbackRedeemed: 0 });
    expect(describeSettlement(credit)).toBe('Merchant owes ₹500 to Zeebac');
  });
});
