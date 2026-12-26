import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import { getDashboardStats, getVendorSalesAnalytics } from './vendor.controller.js';
import {
  getDashboardStats as getAdminDashboardStats, getAdminSalesAnalytics, getRevenueAnalytics,
} from './admin.controller.js';
import '../models/WithdrawalRequest.js';
import Vendor from '../models/Vendor.js';
import Order from '../models/Order.js';
import Transaction from '../models/Transaction.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
beforeEach(clearCollections);

const call = async (fn, vendorId, query = {}) => {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await fn({ user: { id: String(vendorId), role: 'vendor' }, query }, res);
  expect(res.code).toBe(200);
  return res.body.data;
};

let n = 0;
const makeVendor = () => {
  n += 1;
  return Vendor.create({
    zeebacId: `ZBV-77${n}`, ownerName: 'Test Owner', storeName: `Store ${n}`, phone: `981122330${n}`,
    password: 'password123', category: 'Grocery', businessType: 'Retailer', cashbackRate: 5, status: 'Verified',
  });
};
const makeOrder = (vendor, over = {}) => {
  n += 1;
  const { item = {}, ...rest } = over;
  return Order.create({
    orderId: `ORD-${n}`, customerId: new mongoose.Types.ObjectId(), customerName: 'Asha', customerPhone: '9000000000',
    vendorId: vendor._id, vendorZeebacId: vendor.zeebacId, storeName: vendor.storeName,
    items: [{ name: 'Rice', price: 100, quantity: 2, cashbackPoints: 20, ...item }],
    itemTotal: 200, packagingCharge: 10, deliveryCharge: 50, tipAmount: 5, totalAmount: 260, finalPayableAmount: 265,
    totalCashbackPoints: 20, cashbackIssued: 20, cashbackSettled: true,
    paymentMethod: 'CASH', paymentStatus: 'PAID', orderStatus: 'DELIVERED', riderDetails: { deliveredAt: new Date() },
    ...rest,
  });
};

describe('vendor sales figures', () => {
  it('adds delivered online orders to counter sales, and both screens agree', async () => {
    const vendor = await makeVendor();
    const other = await makeVendor();
    await Transaction.create({
      transactionId: 'TX-1', vendorId: vendor._id, type: 'pos_bill', initiatedBy: 'vendor', amount: 400,
      cashbackPercent: 5, cashbackAmount: 13, paymentMethod: 'Cash', status: 'Approved', source: 'vendor_pos_billing',
    });
    await makeOrder(vendor); // 210 cash, 20 cashback
    await makeOrder(vendor, { paymentMethod: 'UPI_INTENT', item: { returnedQuantity: 1 } }); // 110 digital, 10 cashback
    await makeOrder(vendor, { packagingCharge: 0, item: { returnedQuantity: 2 } }); // all returned
    await makeOrder(vendor, { orderStatus: 'CANCELLED' });
    await makeOrder(vendor, { orderStatus: 'PLACED' });
    await makeOrder(other);
    // Ordered now, delivered two days ago: all-time only
    await makeOrder(vendor, { riderDetails: { deliveredAt: new Date(Date.now() - 2 * 864e5) } });

    const dash = await call(getDashboardStats, vendor._id);
    expect(dash.todaySales).toMatchObject({ total: 720, cash: 610, digital: 110, transactions: 3, cashbackGiven: 43 });
    expect(dash.totalRevenue).toBe(930);

    const today = await call(getVendorSalesAnalytics, vendor._id, { period: 'today' });
    expect(today.summary).toEqual(dash.todaySales);
    expect(today.transactions).toHaveLength(3);
    const all = await call(getVendorSalesAnalytics, vendor._id, { period: 'all' });
    expect(all.summary.total).toBe(930);
  });

  it('uses how a store pickup was actually paid for the cash / digital split', async () => {
    const vendor = await makeVendor();
    await makeOrder(vendor, { fulfillmentType: 'pickup', paymentMethod: 'UPI_INTENT', storeBill: { status: 'PAID', paidVia: 'CASH' } });
    const dash = await call(getDashboardStats, vendor._id);
    expect(dash.todaySales).toMatchObject({ cash: 210, digital: 0 });
  });
});

describe('admin sales figures', () => {
  const makeTx = (vendor, id, over = {}) => ({
    transactionId: id, vendorId: vendor._id, vendorName: vendor.storeName, type: 'pos_bill', initiatedBy: 'vendor', amount: 10,
    cashbackPercent: 5, cashbackAmount: 1, paymentMethod: 'Cash', status: 'Approved', source: 'vendor_pos_billing', ...over,
  });

  it('covers every store, and the card, popup and chart agree', async () => {
    const a = await makeVendor();
    const b = await makeVendor();
    await Transaction.create([makeTx(a, 'A-1', { amount: 400 }), makeTx(a, 'A-2', { amount: 999, status: 'Rejected' })], { ordered: true });
    await makeOrder(a);
    await makeOrder(b, { paymentMethod: 'UPI_INTENT' });
    await makeOrder(b, { orderStatus: 'CANCELLED' });

    const dash = await call(getAdminDashboardStats, a._id);
    expect(dash.todaySales).toMatchObject({ total: 820, cash: 610, digital: 210, transactions: 3 });
    expect(dash.totalRevenue).toBe(820);
    expect(dash.totalTransactions).toBe(3);

    const popup = await call(getAdminSalesAnalytics, a._id, { period: 'today' });
    expect(popup.summary).toEqual(dash.todaySales);
    expect(popup.transactions.map((t) => t.vendor)).toContain(b.storeName);

    const chart = await call(getRevenueAnalytics, a._id);
    expect(chart.amounts).toEqual([0, 0, 0, 0, 0, 0, 820]);
  });

  it('totals every sale even when the list is capped', async () => {
    const a = await makeVendor();
    await Transaction.insertMany(Array.from({ length: 160 }, (_, i) => makeTx(a, `BULK-${i}`)));
    const popup = await call(getAdminSalesAnalytics, a._id, { period: 'today' });
    expect(popup.transactions).toHaveLength(150);
    expect(popup.summary).toMatchObject({ total: 1600, transactions: 160 });
  });
});
