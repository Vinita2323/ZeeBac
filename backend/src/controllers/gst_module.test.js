import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import Transaction from '../models/Transaction.js';
import PosBill from '../models/PosBill.js';
import B2BInvoice from '../models/B2BInvoice.js';
import GstFiling from '../models/GstFiling.js';
import { getVendorGSTReport, exportVendorGST, fileVendorGST, getVendorGSTFilingHistory } from './vendor.controller.js';
import {
  validateGstin, completeGstin, validateArn, splitInclusive, splitTaxHeads, stateCodeFromName,
} from '../utils/gst.util.js';
import { resolveGstPeriod } from '../utils/gstReport.util.js';

beforeAll(async () => {
  await connectTestDb();
  await GstFiling.init();
}, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const call = async (h, req) => {
  const o = {};
  const res = { status(c) { o.code = c; return this; }, json(d) { o.body = d; return this; } };
  await h(req, res);
  return o;
};

// Valid, checksum-correct GSTINs
const UP_GSTIN = completeGstin('09AAACR5055K1Z'); // Uttar Pradesh (own store)
const UP_SUPPLIER = completeGstin('09AABCS1429B1Z');
const MH_GSTIN = completeGstin('27AAACR5055K1Z'); // Maharashtra
const NOV = new Date('2026-11-10T06:30:00Z');
const NOV_Q = { year: '2026', month: '11' };

let seq = 0;
const makeVendor = (over = {}) => {
  seq += 1;
  return new Vendor({
    storeName: `Store ${seq}`, ownerName: 'O', phone: `98765${String(seq).padStart(5, '0')}`, zeebacId: `ZBV-G${seq}`,
    status: 'Verified', gstNumber: UP_GSTIN, address: { state: 'Uttar Pradesh', city: 'Lucknow' }, ...over,
  }).save({ validateBeforeSave: false });
};
const makeProduct = (vendor, gst, name = `P${++seq}`) => Product.create({ vendorId: vendor._id, name, price: 100, stock: 10, gst });

const sale = (vendor, items, over = {}) => Transaction.collection.insertOne({
  transactionId: `TX-${++seq}`, vendorId: vendor._id, type: 'pos_bill', initiatedBy: 'vendor', status: 'Approved',
  source: 'vendor_pos_billing', billNumber: `BILL-${seq}`, amount: items.reduce((s, i) => s + i.total, 0),
  cashbackPercent: 0, cashbackAmount: 0, items, createdAt: NOV, ...over,
});
const line = (product, total, name = 'Item') => ({ productId: product?._id || null, name, price: total, quantity: 1, total });

const purchase = (buyer, seller, items, over = {}) => B2BInvoice.collection.insertOne({
  invoiceNumber: `B2B-${++seq}`, sellerId: seller._id, buyerId: buyer._id, sellerDetails: { storeName: seller.storeName },
  items, subtotal: items.reduce((s, i) => s + i.totalAmount, 0), gstAmount: 0,
  totalAmount: items.reduce((s, i) => s + i.totalAmount, 0), totalQuantity: 1, paymentStatus: 'PAID', status: 'COMPLETED',
  createdAt: NOV, ...over,
});
const pline = (product, totalAmount) => ({ productId: product._id, name: product.name, quantity: 1, rate: totalAmount, totalAmount });

const report = async (vendor, query = NOV_Q) => {
  const r = await call(getVendorGSTReport, { user: { id: vendor._id.toString() }, query });
  expect(r.code).toBe(200);
  return r.body.data;
};
const exportAs = (vendor, format, query = NOV_Q) =>
  call(exportVendorGST, { user: { id: vendor._id.toString() }, query: { ...query, format } });
const markFiled = (vendor, body) => call(fileVendorGST, { user: { id: vendor._id.toString() }, body });

// ─── Unit: GSTIN, ARN, arithmetic ───────────────────────────
describe('GSTIN and ARN validation', () => {
  it('accepts a real GSTIN and rejects a one-character typo via the checksum', () => {
    expect(validateGstin('27AAACR5055K1Z7')).toMatchObject({ status: 'VALID', stateCode: '27' });
    expect(validateGstin('27AAACR5055K1Z8').status).toBe('INVALID');
  });

  it('rejects the placeholder GSTINs the old code used', () => {
    expect(validateGstin('27AABCU9603R1ZM').status).toBe('INVALID');
    expect(validateGstin('23AAAAA0000A1Z5').status).toBe('INVALID');
  });

  it('flags missing, malformed and unknown-state GSTINs', () => {
    expect(validateGstin('').status).toBe('MISSING');
    expect(validateGstin(null).status).toBe('MISSING');
    expect(validateGstin('NOTAGSTIN').status).toBe('INVALID');
    expect(validateGstin(completeGstin('99AAACR5055K1Z')).status).toBe('INVALID'); // no state 99
  });

  it('validates ARN format and state code', () => {
    expect(validateArn('AA091126ABC1234', '09').ok).toBe(true);
    expect(validateArn('AA271126ABC1234', '09').ok).toBe(false); // wrong state
    expect(validateArn('AA091326ABC1234').ok).toBe(false); // month 13
    expect(validateArn('ARN123').ok).toBe(false);
    expect(validateArn('').ok).toBe(false);
  });

  it('maps state names to codes', () => {
    expect(stateCodeFromName('Uttar Pradesh')).toBe('09');
    expect(stateCodeFromName('maharashtra')).toBe('27');
    expect(stateCodeFromName('Atlantis')).toBeNull();
  });

  it('splits inclusive amounts and tax heads exactly', () => {
    expect(splitInclusive(118, 18)).toEqual({ taxable: 100, tax: 18 });
    expect(splitInclusive(100, 0)).toEqual({ taxable: 100, tax: 0 });
    expect(splitTaxHeads(18, true)).toEqual({ igst: 18, cgst: 0, sgst: 0 });
    const odd = splitTaxHeads(0.05, false); // halves always add back to the total
    expect(odd.cgst + odd.sgst).toBeCloseTo(0.05, 10);
  });
});

// ─── Rates ──────────────────────────────────────────────────
describe('GST rates', () => {
  it.each([
    [0, 100, 100, 0],
    [5, 105, 100, 5],
    [12, 112, 100, 12],
    [18, 118, 100, 18],
    [28, 128, 100, 28],
    [40, 140, 100, 40],
  ])('%i%% product: ₹%i inclusive → taxable %i, tax %i', async (rate, gross, taxable, tax) => {
    const v = await makeVendor();
    const p = await makeProduct(v, rate);
    await sale(v, [line(p, gross)]);
    const d = await report(v);
    expect(d.summary).toMatchObject({ totalSalesTaxable: taxable, totalOutputGst: tax, salesMissingTaxCount: 0 });
    expect(d.slabs[String(rate)]).toMatchObject({ salesTaxable: taxable, outputGst: tax });
    expect(d.salesInvoices[0]).toMatchObject({ gstRate: rate, cgst: tax / 2, sgst: tax / 2, igst: 0, supplyType: 'INTRA' });
  });

  it('a bill with several rates is split per rate', async () => {
    const v = await makeVendor();
    const p5 = await makeProduct(v, 5);
    const p18 = await makeProduct(v, 18);
    await sale(v, [line(p5, 210), line(p18, 236)]);
    const d = await report(v);
    expect(d.salesInvoices[0].rates).toEqual([
      { rate: 5, taxable: 200, tax: 10 },
      { rate: 18, taxable: 200, tax: 36 },
    ]);
    expect(d.summary).toMatchObject({ totalSalesTaxable: 400, totalOutputGst: 46 });
  });

  it('no hardcoded 5%: a sale with no item lines is flagged, not guessed', async () => {
    const v = await makeVendor();
    await sale(v, [], { amount: 1050, type: 'qr_cashback', source: 'upi_qr_scan' });
    const d = await report(v);
    expect(d.summary.totalOutputGst).toBe(0);
    expect(d.summary.salesMissingTaxCount).toBe(1);
    expect(d.issues.find((i) => i.code === 'MISSING_TAX_INFO')).toBeTruthy();
    expect(d.exportReady).toEqual({ gstr1: false, csv: false });
  });

  it('custom items (no product) and deleted products are flagged', async () => {
    const v = await makeVendor();
    const gone = await makeProduct(v, 18);
    await Product.deleteOne({ _id: gone._id });
    await sale(v, [line(null, 100, 'Loose sugar')]);
    await sale(v, [line(gone, 118, 'Old item')]);
    const d = await report(v);
    const msgs = d.issues.filter((i) => i.code === 'MISSING_TAX_INFO').map((i) => i.message).join(' | ');
    expect(msgs).toMatch(/Loose sugar.*not linked/);
    expect(msgs).toMatch(/no longer exists/);
    expect(d.summary.totalOutputGst).toBe(0);
  });

  it('an unsupported rate (3%) is flagged rather than snapped to a slab', async () => {
    const v = await makeVendor();
    const p = await makeProduct(v, 3);
    await sale(v, [line(p, 103)]);
    const d = await report(v);
    expect(d.issues.some((i) => i.code === 'MISSING_TAX_INFO' && /3%/.test(i.message))).toBe(true);
    expect(d.summary.totalOutputGst).toBe(0);
  });

  it('app orders use the tax recorded on the order (tax-exclusive)', async () => {
    const v = await makeVendor();
    await Order.collection.insertOne({ vendorId: v._id, orderId: 'O-18', itemTotal: 500, taxAmount: 90, taxPercentage: 18, orderStatus: 'DELIVERED', createdAt: NOV });
    const d = await report(v);
    expect(d.salesInvoices[0]).toMatchObject({ gstRate: 18, taxableAmount: 500, gstAmount: 90, totalAmount: 590 });
  });

  it('an app order that mixes GST rates is reported slab by slab', async () => {
    const v = await makeVendor();
    await Order.collection.insertOne({
      vendorId: v._id,
      orderId: 'O-MIX',
      itemTotal: 550,
      taxAmount: 46,
      taxPercentage: 8.36, // blended headline; the lines carry the real rates
      orderStatus: 'DELIVERED',
      createdAt: NOV,
      items: [
        { name: 'Rice 1kg', price: 100, quantity: 2, gstPercentage: 5, taxAmount: 10 },
        { name: 'Shampoo', price: 200, quantity: 1, gstPercentage: 18, taxAmount: 36 },
        { name: 'Fresh Milk', price: 50, quantity: 3, gstPercentage: 0, taxAmount: 0 },
      ],
    });

    const d = await report(v);
    const row = d.salesInvoices.find((r) => r.invoiceNumber === 'O-MIX');
    // One invoice, several slabs: no single headline rate, each slab listed.
    expect(row.gstRate).toBeNull();
    // Nil-rated supplies are reported too — they belong in the return, at ₹0 tax.
    expect(row.rates.map((r) => r.rate)).toEqual([0, 5, 18]);
    expect(row.rates.find((r) => r.rate === 0)).toMatchObject({ taxable: 150, tax: 0 });
    expect(row.rates.find((r) => r.rate === 5)).toMatchObject({ taxable: 200, tax: 10 });
    expect(row.rates.find((r) => r.rate === 18)).toMatchObject({ taxable: 200, tax: 36 });
    expect(row.gstAmount).toBe(46);
    expect(row.taxComplete).toBe(true);
    expect(d.summary.totalOutputGst).toBe(46);
    expect(d.issues.some((i) => /O-MIX/.test(i.message))).toBe(false);
  });

  it('an order whose line GST disagrees with its recorded total is flagged, not guessed', async () => {
    const v = await makeVendor();
    await Order.collection.insertOne({
      vendorId: v._id,
      orderId: 'O-DRIFT',
      itemTotal: 200,
      taxAmount: 50, // the order says 50, the lines say 10
      orderStatus: 'DELIVERED',
      createdAt: NOV,
      items: [{ name: 'Rice', price: 200, quantity: 1, gstPercentage: 5, taxAmount: 10 }],
    });

    const d = await report(v);
    expect(d.issues.some((i) => /O-DRIFT/.test(i.message))).toBe(true);
  });

  it('an order whose recorded tax matches no valid rate is flagged', async () => {
    const v = await makeVendor();
    await Order.collection.insertOne({ vendorId: v._id, orderId: 'O-BAD', itemTotal: 500, taxAmount: 37, orderStatus: 'DELIVERED', createdAt: NOV });
    const d = await report(v);
    expect(d.issues.some((i) => i.code === 'MISSING_TAX_INFO' && /O-BAD/.test(i.message))).toBe(true);
  });

  it('undelivered and cancelled orders are not reported', async () => {
    const v = await makeVendor();
    await Order.collection.insertMany([
      { vendorId: v._id, orderId: 'O-P', itemTotal: 100, taxAmount: 5, orderStatus: 'PLACED', createdAt: NOV },
      { vendorId: v._id, orderId: 'O-C', itemTotal: 100, taxAmount: 5, orderStatus: 'CANCELLED', createdAt: NOV },
    ]);
    expect((await report(v)).salesInvoices).toHaveLength(0);
  });
});

// ─── ITC, IGST, CGST/SGST ───────────────────────────────────
describe('Input Tax Credit and place of supply', () => {
  it('intra-state purchase gives CGST + SGST credit', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: UP_SUPPLIER });
    const sp = await makeProduct(seller, 12);
    await purchase(v, seller, [pline(sp, 1120)]);
    const d = await report(v);
    expect(d.purchaseInvoices[0]).toMatchObject({ supplyType: 'INTRA', taxableAmount: 1000, gstAmount: 120, cgst: 60, sgst: 60, igst: 0, itcEligible: true });
    expect(d.summary).toMatchObject({ totalInputGst: 120, totalCgstInput: 60, totalSgstInput: 60, totalIgstInput: 0 });
  });

  it('inter-state purchase gives IGST credit', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: MH_GSTIN, address: { state: 'Maharashtra' } });
    const sp = await makeProduct(seller, 18);
    await purchase(v, seller, [pline(sp, 1180)]);
    const d = await report(v);
    expect(d.purchaseInvoices[0]).toMatchObject({ supplyType: 'INTER', igst: 180, cgst: 0, sgst: 0, supplierState: '27-Maharashtra' });
    expect(d.summary).toMatchObject({ totalIgstInput: 180, totalInputGst: 180 });
  });

  it('net payable = output GST − ITC, and surplus ITC carries forward', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: UP_SUPPLIER });
    const own = await makeProduct(v, 18);
    const sp = await makeProduct(seller, 18);
    await sale(v, [line(own, 1180)]); // output 180
    await purchase(v, seller, [pline(sp, 590)]); // ITC 90
    let d = await report(v);
    expect(d.summary).toMatchObject({ totalOutputGst: 180, totalInputGst: 90, netGstPayable: 90, itcCarryForward: 0, isTaxPayable: true });

    await purchase(v, seller, [pline(sp, 1180)]); // ITC +180 → 270
    d = await report(v);
    expect(d.summary).toMatchObject({ netGstPayable: 0, itcCarryForward: 90, isTaxPayable: false });
  });

  it('supplier with no GSTIN: invoice listed, ITC excluded, no placeholder GSTIN', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: undefined });
    const sp = await makeProduct(seller, 18);
    await purchase(v, seller, [pline(sp, 1180)]);
    const d = await report(v);
    expect(d.purchaseInvoices[0]).toMatchObject({ sellerGstin: null, sellerGstinStatus: 'MISSING', itcEligible: false });
    expect(d.summary.totalInputGst).toBe(0);
    expect(d.issues.some((i) => i.code === 'SUPPLIER_GSTIN_MISSING')).toBe(true);
    expect(JSON.stringify(d)).not.toContain('27AABCU9603R1ZM');
  });

  it('supplier with an invalid GSTIN: ITC excluded and flagged', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: '09AAACR5055K1ZX' });
    const sp = await makeProduct(seller, 5);
    await purchase(v, seller, [pline(sp, 105)]);
    const d = await report(v);
    expect(d.purchaseInvoices[0].itcEligible).toBe(false);
    expect(d.issues.some((i) => i.code === 'SUPPLIER_GSTIN_INVALID')).toBe(true);
  });

  it('cancelled purchase invoices give no ITC', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: UP_SUPPLIER });
    const sp = await makeProduct(seller, 18);
    await purchase(v, seller, [pline(sp, 1180)], { status: 'CANCELLED' });
    expect((await report(v)).purchaseInvoices).toHaveLength(0);
  });

  it('B2B sale to a registered buyer in another state is IGST with that state as place of supply', async () => {
    const v = await makeVendor();
    const buyer = await makeVendor({ gstNumber: MH_GSTIN });
    const p = await makeProduct(v, 18);
    await sale(v, [line(p, 1180)], { type: 'merchant_payment', source: 'merchant_payment', payerVendorId: buyer._id });
    const d = await report(v);
    expect(d.salesInvoices[0]).toMatchObject({ category: 'B2B', recipientGstin: MH_GSTIN, placeOfSupplyCode: '27', supplyType: 'INTER', igst: 180, cgst: 0 });
    expect(d.summary.totalIgstOutput).toBe(180);
  });

  it('walk-in sales are intra-state in the store’s own state', async () => {
    const v = await makeVendor();
    const p = await makeProduct(v, 5);
    await sale(v, [line(p, 105)]);
    expect((await report(v)).salesInvoices[0]).toMatchObject({ category: 'B2C', placeOfSupplyCode: '09', supplyType: 'INTRA' });
  });

  it('store with no GSTIN and no state: errors raised, GSTR-1 blocked', async () => {
    const v = await makeVendor({ gstNumber: undefined, address: {} });
    const d = await report(v);
    expect(d.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['VENDOR_GSTIN_MISSING', 'VENDOR_STATE_UNKNOWN']));
    expect(d.vendorDetails.gstin).toBeNull();
    expect((await exportAs(v, 'gstr1')).code).toBe(422);
  });
});

// ─── Dedupe and periods ─────────────────────────────────────
describe('periods and de-duplication', () => {
  it('a POS bill linked to an included transaction is counted once', async () => {
    const v = await makeVendor();
    const p = await makeProduct(v, 18);
    const tx = await sale(v, [line(p, 118)]);
    await PosBill.collection.insertOne({ billCode: 'PB1', vendorZeebacId: v.zeebacId, vendor: v._id, amount: 118, cashbackRate: 5, status: 'CLAIMED', transaction: tx.insertedId, items: [line(p, 118)], createdAt: NOV });
    const d = await report(v);
    expect(d.salesInvoices).toHaveLength(1);
    expect(d.summary.totalOutputGst).toBe(18);
  });

  it('uses IST month boundaries', async () => {
    const v = await makeVendor();
    const p = await makeProduct(v, 18);
    // 31 Oct 19:00 UTC = 1 Nov 00:30 IST → November
    await sale(v, [line(p, 118)], { createdAt: new Date('2026-10-31T19:00:00Z') });
    expect((await report(v)).salesInvoices).toHaveLength(1);
    expect((await report(v, { year: '2026', month: '10' })).salesInvoices).toHaveLength(0);
  });

  it('quarters follow the financial year (Q4 FY 2026-27 = Jan–Mar 2027)', () => {
    const q4 = resolveGstPeriod({ quarter: 'Q4', year: '2026' });
    expect(q4.months).toEqual(['2027-01', '2027-02', '2027-03']);
    expect(q4.financialYear).toBe('2026-27');
    expect(q4.fp).toBe('032027');
    expect(resolveGstPeriod({ month: '2', year: '2027' }).financialYear).toBe('2026-27');
    expect(resolveGstPeriod({ month: '13', year: '2026' })).toBeNull();
    expect(resolveGstPeriod({ quarter: 'Q9', year: '2026' })).toBeNull();
  });
});

// ─── Mark as Filed ──────────────────────────────────────────
describe('Mark as Filed', () => {
  const good = { year: '2026', month: '11', arn: 'AA091126ABC1234', filedOn: '2026-11-25' };

  it('ignores totals sent by the frontend and stores server-calculated values', async () => {
    const v = await makeVendor();
    const p = await makeProduct(v, 18);
    await sale(v, [line(p, 1180)]);
    const r = await markFiled(v, { ...good, totalOutputGst: 1, totalSalesTaxable: 5, netGstPayable: 0, totalInputGst: 99999 });
    expect(r.code).toBe(201);
    const f = await GstFiling.findOne({ vendorId: v._id }).lean();
    expect(f).toMatchObject({ totalOutputGst: 180, totalSalesTaxable: 1000, totalInputGst: 0, netGstPayable: 180 });
    expect(f.calculatedSnapshot.totalOutputGst).toBe(180);
  });

  it('never generates an ARN or acknowledgement number', async () => {
    const v = await makeVendor();
    expect((await markFiled(v, { year: '2026', month: '11', filedOn: '2026-11-25' })).body.code).toBe('INVALID_ARN');
    await markFiled(v, good);
    const f = await GstFiling.findOne({ vendorId: v._id }).lean();
    expect(f.arn).toBe('AA091126ABC1234');
    expect(f.acknowledgementNumber).toBeUndefined();
    expect(f.filingMode).toBe('DIRECT_PORTAL');
  });

  it('the response says nothing was submitted to the government', async () => {
    const v = await makeVendor();
    const r = await markFiled(v, good);
    expect(r.body.message).toMatch(/has not submitted anything to the government/);
  });

  it.each([
    ['badly formatted ARN', { arn: 'ARN-12345' }, 'INVALID_ARN'],
    ['ARN from another state', { arn: 'AA271126ABC1234' }, 'INVALID_ARN'],
    ['missing filing date', { filedOn: undefined }, 'INVALID_FILED_DATE'],
    ['impossible date', { filedOn: '2026-02-30' }, 'INVALID_FILED_DATE'],
    ['future filing date', { filedOn: '2099-01-01' }, 'INVALID_FILED_DATE'],
    ['filed before the period began', { filedOn: '2026-10-15' }, 'INVALID_FILED_DATE'],
  ])('rejects %s', async (_label, patch, code) => {
    const v = await makeVendor();
    const r = await markFiled(v, { ...good, ...patch });
    expect(r.code).toBe(400);
    expect(r.body.code).toBe(code);
    expect(await GstFiling.countDocuments()).toBe(0);
  });

  it('requires a valid GSTIN on the store', async () => {
    const v = await makeVendor({ gstNumber: 'BAD' });
    const r = await markFiled(v, good);
    expect(r.body.code).toBe('VENDOR_GSTIN_INVALID');
  });

  it('prevents a duplicate record for the same period and never overwrites it', async () => {
    const v = await makeVendor();
    expect((await markFiled(v, good)).code).toBe(201);
    const again = await markFiled(v, { ...good, arn: 'AA091126ZZZ9999' });
    expect(again.code).toBe(409);
    expect(again.body.code).toBe('DUPLICATE_FILING');
    const all = await GstFiling.find({ vendorId: v._id }).lean();
    expect(all).toHaveLength(1);
    expect(all[0].arn).toBe('AA091126ABC1234');
  });

  it('a quarterly record cannot overlap an existing monthly one (and vice versa)', async () => {
    const v = await makeVendor();
    await markFiled(v, good); // November 2026
    expect((await markFiled(v, { quarter: 'Q3', year: '2026', arn: 'AA091226ABC1234', filedOn: '2026-11-30' })).code).toBe(409);

    const w = await makeVendor();
    expect((await markFiled(w, { quarter: 'Q3', year: '2026', arn: 'AA091226ABC1234', filedOn: '2026-11-30' })).code).toBe(201);
    expect((await markFiled(w, { ...good })).code).toBe(409);
  });

  it('a legacy auto-generated record is preserved, flagged, and blocks duplicates', async () => {
    const v = await makeVendor();
    await GstFiling.collection.insertOne({ vendorId: v._id, vendorZeebacId: v.zeebacId, gstin: UP_GSTIN, period: '2026-11', status: 'FILED', arn: 'AA0912345678', filingMode: 'ZEEBAC_AUTO', acknowledgementNumber: 'ACK-1', createdAt: new Date() });
    expect((await markFiled(v, good)).code).toBe(409);
    const h = await call(getVendorGSTFilingHistory, { user: { id: v._id.toString() } });
    expect(h.body.data[0]).toMatchObject({ arn: 'AA0912345678', isLegacyAutoRecord: true });
    const d = await report(v);
    expect(d.filingStatus).toMatchObject({ status: 'FILED', isLegacyAutoRecord: true });
  });
});

// ─── Exports ────────────────────────────────────────────────
describe('exports', () => {
  it('GSTR-1 JSON: own GSTIN, fp, B2CS summarised by rate, B2B invoice-wise; purchases never included', async () => {
    const v = await makeVendor();
    const seller = await makeVendor({ gstNumber: UP_SUPPLIER });
    const buyer = await makeVendor({ gstNumber: MH_GSTIN });
    const p5 = await makeProduct(v, 5);
    const p18 = await makeProduct(v, 18);
    const sp = await makeProduct(seller, 18);
    await sale(v, [line(p5, 105)]);
    await sale(v, [line(p5, 210), line(p18, 118)]);
    await sale(v, [line(p18, 1180)], { type: 'merchant_payment', source: 'merchant_payment', payerVendorId: buyer._id, billNumber: 'INV-B2B-1' });
    await purchase(v, seller, [pline(sp, 1180)]);

    const r = await exportAs(v, 'gstr1');
    expect(r.code).toBe(200);
    const g = r.body.data.gstr1;
    expect(g).toMatchObject({ gstin: UP_GSTIN, fp: '112026' });
    expect(g.b2cs).toEqual(expect.arrayContaining([
      { sply_ty: 'INTRA', pos: '09', typ: 'OE', rt: 5, txval: 300, camt: 7.5, samt: 7.5, csamt: 0 },
      { sply_ty: 'INTRA', pos: '09', typ: 'OE', rt: 18, txval: 100, camt: 9, samt: 9, csamt: 0 },
    ]));
    expect(g.b2b).toEqual([{
      ctin: MH_GSTIN,
      inv: [{ inum: 'INV-B2B-1', idt: '10-11-2026', val: 1180, pos: '27', rchrg: 'N', inv_typ: 'R', itms: [{ num: 1, itm_det: { rt: 18, txval: 1000, iamt: 180, csamt: 0 } }] }],
    }]);
    expect(JSON.stringify(g)).not.toContain(UP_SUPPLIER); // the purchase is not an outward supply
    expect(g.hash).toBeUndefined();
  });

  it('exports are refused while tax information is missing', async () => {
    const v = await makeVendor();
    await sale(v, [], { amount: 500, type: 'qr_cashback', source: 'upi_qr_scan' });
    for (const f of ['gstr1', 'csv']) {
      const r = await exportAs(v, f);
      expect(r.code).toBe(422);
      expect(r.body.code).toBe('EXPORT_BLOCKED');
    }
  });

  it('CSV is allowed without a store GSTIN, GSTR-1 is not', async () => {
    const v = await makeVendor({ gstNumber: undefined });
    const p = await makeProduct(v, 5);
    await sale(v, [line(p, 105)]);
    expect((await exportAs(v, 'csv')).code).toBe(200);
    expect((await exportAs(v, 'gstr1')).code).toBe(422);
  });

  it('CSV has one row per invoice per rate with IGST/CGST/SGST columns', async () => {
    const v = await makeVendor();
    const buyer = await makeVendor({ gstNumber: MH_GSTIN });
    const p5 = await makeProduct(v, 5);
    const p18 = await makeProduct(v, 18);
    await sale(v, [line(p5, 105), line(p18, 118)], { billNumber: 'MIX-1' });
    await sale(v, [line(p18, 118)], { type: 'merchant_payment', source: 'merchant_payment', payerVendorId: buyer._id, billNumber: 'IG-1' });
    const csv = (await exportAs(v, 'csv')).body.data.csv;
    const rows = csv.split('\r\n');
    expect(rows.filter((x) => x.startsWith('"MIX-1"'))).toHaveLength(2);
    const ig = rows.find((x) => x.startsWith('"IG-1"'));
    expect(ig).toContain('"INTER","18","100","18","0","0"');
    expect(csv).toContain('"IGST","CGST","SGST"');
  });

  it('CSV neutralises spreadsheet formulas in text fields', async () => {
    const v = await makeVendor();
    const p = await makeProduct(v, 5);
    await sale(v, [line(p, 105)], { billNumber: '=HYPERLINK("http://evil")', customerName: '+cmd' });
    const csv = (await exportAs(v, 'csv')).body.data.csv;
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).not.toMatch(/(^|,)"=/m);
  });

  it('rejects unknown formats and bad periods', async () => {
    const v = await makeVendor();
    expect((await exportAs(v, 'xml')).code).toBe(400);
    expect((await exportAs(v, 'csv', { year: '2026', month: '14' })).code).toBe(400);
  });
});
