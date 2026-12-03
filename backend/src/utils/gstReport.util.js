// Server-side GST report: every figure is derived from stored records.
// Nothing here accepts totals from the client.
//
// Rate sources, in order:
//   • Per-line GST stored on an app order (item.gstPercentage / item.taxAmount),
//     written at checkout from each product's own rate. This is exact, handles a
//     cart that mixes rates, and does not change when a product's rate changes.
//   • Tax recorded on the document (Order.taxAmount / B2BInvoice.gstAmount) —
//     used only if it matches a valid rate; the item values are tax-exclusive.
//   • Otherwise each line's product GST rate (Product.gst), with the line
//     amount treated as GST-inclusive (MRP-style pricing used across ZeeBac).
// A document whose rate can't be established is listed with an issue and left
// out of the totals — never guessed.
import Product from '../models/Product.js';
import Vendor from '../models/Vendor.js';
import Order from '../models/Order.js';
import PosBill from '../models/PosBill.js';
import Transaction from '../models/Transaction.js';
import B2BInvoice from '../models/B2BInvoice.js';
import {
  r2, GST_RATES, isValidGstRate, validateGstin, resolvePartyState, STATE_CODES,
  splitInclusive, splitTaxHeads, rateFromRecordedTax,
} from './gst.util.js';

const IST_OFFSET_MS = 330 * 60 * 1000;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// Inter-state B2C invoices above this value go to GSTR-1 table B2CL (₹1 lakh from 1 Aug 2024)
const B2CL_THRESHOLD = 100000;
const SALE_TXN_TYPES = ['pos_bill', 'qr_cashback', 'receipt_claim', 'merchant_payment', 'manual'];

// Midnight IST on a calendar date, as a UTC instant
const istMidnight = (y, m, d) => new Date(Date.UTC(y, m, d) - IST_OFFSET_MS);

/**
 * Resolves the reporting period. Quarters follow the Indian financial year:
 * `year` is the FY start year, so Q4 of FY 2026-27 is Jan–Mar 2027.
 * Returns null for invalid input.
 */
export const resolveGstPeriod = ({ month, year, quarter } = {}, now = new Date()) => {
  const nowIst = new Date(now.getTime() + IST_OFFSET_MS);
  const y = year !== undefined && year !== '' ? parseInt(year, 10) : nowIst.getUTCFullYear();
  if (!Number.isInteger(y) || y < 2017 || y > 2100) return null; // GST started July 2017

  if (quarter) {
    const q = { Q1: [3, 0], Q2: [6, 0], Q3: [9, 0], Q4: [0, 1] }[String(quarter).toUpperCase()];
    if (!q) return null;
    const [startMonth, yearOffset] = q;
    const calYear = y + yearOffset;
    const key = String(quarter).toUpperCase();
    return {
      type: 'QUARTERLY',
      key: `${key}-${y}`,
      name: `${key} FY ${y}-${String(y + 1).slice(-2)} (${MONTH_NAMES[startMonth].slice(0, 3)} - ${MONTH_NAMES[startMonth + 2].slice(0, 3)} ${calYear})`,
      financialYear: `${y}-${String(y + 1).slice(-2)}`,
      start: istMidnight(calYear, startMonth, 1),
      end: istMidnight(calYear, startMonth + 3, 1), // exclusive
      // GSTR-1 "fp" for a quarterly (QRMP) return is the quarter's last month
      fp: `${String(startMonth + 3).padStart(2, '0')}${calYear}`,
      months: [0, 1, 2].map((i) => `${calYear}-${String(startMonth + 1 + i).padStart(2, '0')}`),
    };
  }

  const m = month !== undefined && month !== '' ? parseInt(month, 10) : nowIst.getUTCMonth() + 1;
  if (!Number.isInteger(m) || m < 1 || m > 12) return null;
  const fyStart = m >= 4 ? y : y - 1;
  const mm = String(m).padStart(2, '0');
  return {
    type: 'MONTHLY',
    key: `${y}-${mm}`,
    name: `${MONTH_NAMES[m - 1]} ${y}`,
    financialYear: `${fyStart}-${String(fyStart + 1).slice(-2)}`,
    start: istMidnight(y, m - 1, 1),
    end: istMidnight(y, m, 1),
    fp: `${mm}${y}`,
    months: [`${y}-${mm}`],
  };
};

/**
 * Mongo filter matching any filing record that overlaps this period — new
 * records by coveredMonths, legacy records (no coveredMonths) by period key.
 */
export const overlappingFilingFilter = (vendorId, period) => {
  const keys = new Set([period.key, ...period.months]);
  for (const mk of period.months) {
    const [y, m] = mk.split('-').map(Number);
    const fyStart = m >= 4 ? y : y - 1;
    const q = m >= 4 && m <= 6 ? 'Q1' : m >= 7 && m <= 9 ? 'Q2' : m >= 10 ? 'Q3' : 'Q4';
    keys.add(`${q}-${fyStart}`);
  }
  return { vendorId, $or: [{ period: { $in: [...keys] } }, { coveredMonths: { $in: period.months } }] };
};

/** Every month key ("YYYY-MM") a stored period key covers — used for overlap checks. */
export const monthsCoveredByPeriodKey = (key) => {
  const monthly = /^(\d{4})-(\d{2})$/.exec(key || '');
  if (monthly) return [key];
  const qm = /^(Q[1-4])-(\d{4})$/.exec(key || '');
  if (!qm) return [];
  return resolveGstPeriod({ quarter: qm[1], year: qm[2] })?.months || [];
};

// ── Line pricing ────────────────────────────────────────────

/**
 * Prices GST-inclusive lines using each product's rate.
 * Returns { ok, taxable, tax, lines, problems } — ok is false if any line's rate is unknown.
 */
const priceInclusiveLines = (items, productRates) => {
  const lines = [];
  const problems = [];
  for (const it of items || []) {
    const gross = r2(it.total ?? it.totalAmount ?? (Number(it.price ?? it.rate) || 0) * (Number(it.quantity) || 0));
    const pid = it.productId ? String(it.productId) : null;
    const rate = pid ? productRates.get(pid) : undefined;
    if (!pid) {
      problems.push(`"${it.name || 'Custom item'}" is not linked to a catalog product, so its GST rate is unknown`);
      continue;
    }
    if (rate === undefined) {
      problems.push(`Product for "${it.name || pid}" no longer exists, so its GST rate is unknown`);
      continue;
    }
    if (!isValidGstRate(rate)) {
      problems.push(`"${it.name || pid}" has GST rate ${rate}%, which is not a supported rate (${GST_RATES.join('/')}%)`);
      continue;
    }
    const { taxable, tax } = splitInclusive(gross, rate);
    lines.push({ name: it.name, quantity: it.quantity, gross, rate, taxable, tax });
  }
  return {
    ok: problems.length === 0 && lines.length > 0,
    taxable: r2(lines.reduce((s, l) => s + l.taxable, 0)),
    tax: r2(lines.reduce((s, l) => s + l.tax, 0)),
    lines,
    problems,
  };
};

// Groups priced lines by rate → [{ rate, taxable, tax }]
const byRate = (lines) => {
  const m = new Map();
  for (const l of lines) {
    const cur = m.get(l.rate) || { rate: l.rate, taxable: 0, tax: 0 };
    cur.taxable = r2(cur.taxable + l.taxable);
    cur.tax = r2(cur.tax + l.tax);
    m.set(l.rate, cur);
  }
  return [...m.values()].sort((a, b) => a.rate - b.rate);
};

/**
 * Prices an app order from the GST stored on its own lines at checkout.
 * Tax-exclusive: the line value is the taxable value and the tax sits on top.
 * Returns null when the order predates per-line GST, so the caller falls back.
 */
const pricedFromOrderLines = (order) => {
  const items = order?.items || [];
  const hasLineGst = items.some((it) => Number(it?.taxAmount) > 0 || Number(it?.gstPercentage) > 0);
  if (!hasLineGst) return null;

  const lines = [];
  const problems = [];
  for (const it of items) {
    const taxable = r2(Number(it.price || 0) * Number(it.quantity || 0));
    const rate = Number(it.gstPercentage);
    if (!isValidGstRate(rate)) {
      problems.push(`"${it.name || 'Item'}" was billed at GST ${it.gstPercentage}%, which is not a supported rate (${GST_RATES.join('/')}%)`);
      continue;
    }
    lines.push({ name: it.name, quantity: it.quantity, gross: r2(taxable + Number(it.taxAmount || 0)), rate, taxable, tax: r2(Number(it.taxAmount || 0)) });
  }
  if (problems.length) return { gross: r2(Number(order.itemTotal || 0) + Number(order.taxAmount || 0)), problem: problems[0] };

  const res = { gross: r2(lines.reduce((sum, l) => sum + l.gross, 0)), rows: byRate(lines) };
  const lineTax = r2(lines.reduce((sum, l) => sum + l.tax, 0));
  // The order's own total is the figure the customer paid; flag a drift rather
  // than silently reporting a different number to the GST portal.
  if (Math.abs(lineTax - Number(order.taxAmount || 0)) > 1) {
    res.problem = `Line GST totals ₹${lineTax} but the order recorded ₹${r2(Number(order.taxAmount || 0))}`;
    delete res.rows;
  }
  return res;
};

const loadProductRates = async (productIds) => {
  const ids = [...new Set(productIds.filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const products = await Product.find({ _id: { $in: ids } }).select('gst').lean();
  return new Map(products.map((p) => [String(p._id), typeof p.gst === 'number' ? p.gst : Number(p.gst)]));
};

// ── Report ──────────────────────────────────────────────────

/**
 * Builds the GST report for a vendor and period entirely from the database.
 * `period` comes from resolveGstPeriod.
 */
export const buildGstReport = async (vendor, period) => {
  const vendorId = vendor._id;
  const issues = [];
  const addIssue = (severity, code, message, ref = null) => issues.push({ severity, code, message, ref });

  // Supplier (this vendor) identity and state
  const ownGstin = validateGstin(vendor.gstNumber);
  const ownState = resolvePartyState(vendor);
  if (ownGstin.status === 'MISSING') {
    addIssue('error', 'VENDOR_GSTIN_MISSING', 'Your GSTIN is not set in your store profile. A GSTR-1 file cannot be prepared without it.');
  } else if (ownGstin.status === 'INVALID') {
    addIssue('error', 'VENDOR_GSTIN_INVALID', `Your GSTIN "${ownGstin.gstin}" is invalid: ${ownGstin.reason}.`);
  }
  if (!ownState) {
    addIssue('error', 'VENDOR_STATE_UNKNOWN', 'Your state is unknown (no valid GSTIN or address state), so CGST/SGST vs IGST cannot be decided.');
  }

  const dateRange = { $gte: period.start, $lt: period.end };

  // ── Load source documents ──
  const [b2bPurchases, appOrders, txns] = await Promise.all([
    B2BInvoice.find({
      buyerId: vendorId,
      createdAt: dateRange,
      status: { $ne: 'CANCELLED' },
      paymentStatus: { $nin: ['CANCELLED', 'FAILED'] },
    }).sort({ createdAt: -1 }).lean(),
    // A supply is reported once the order is delivered
    Order.find({ vendorId, createdAt: dateRange, orderStatus: 'DELIVERED' }).sort({ createdAt: -1 }).lean(),
    Transaction.find({ vendorId, createdAt: dateRange, status: 'Approved', type: { $in: SALE_TXN_TYPES } })
      .sort({ createdAt: -1 }).lean(),
  ]);
  const txnIds = txns.map((t) => t._id);
  // Claimed POS bills not already represented by an included transaction
  const posBills = await PosBill.find({
    vendor: vendorId,
    createdAt: dateRange,
    status: 'CLAIMED',
    $or: [{ transaction: null }, { transaction: { $nin: txnIds } }],
  }).sort({ createdAt: -1 }).lean();

  const productRates = await loadProductRates([
    ...b2bPurchases.flatMap((i) => (i.items || []).map((x) => x.productId)),
    ...appOrders.flatMap((o) => (o.items || []).map((x) => x.productId)),
    ...txns.flatMap((t) => (t.items || []).map((x) => x.productId)),
    ...posBills.flatMap((p) => (p.items || []).map((x) => x.productId)),
  ]);

  const partyIds = [
    ...b2bPurchases.map((i) => i.sellerId),
    ...txns.map((t) => t.payerVendorId),
  ].filter(Boolean).map(String);
  const parties = new Map(
    (await Vendor.find({ _id: { $in: [...new Set(partyIds)] } }).select('storeName gstNumber address').lean())
      .map((p) => [String(p._id), p])
  );

  const stateName = (code) => (code ? `${code}-${STATE_CODES[code] || ''}` : null);

  // ── Purchases (ITC) ──
  const purchaseInvoices = [];
  for (const inv of b2bPurchases) {
    const seller = parties.get(String(inv.sellerId)) || null;
    const sellerGstin = validateGstin(seller?.gstNumber);
    const sellerState = resolvePartyState(seller);
    const interState = Boolean(sellerState && ownState && sellerState !== ownState);
    const ref = { type: 'purchase', id: inv._id, number: inv.invoiceNumber };

    let rateRows = null;
    let taxProblem = null;
    if (Number(inv.gstAmount) > 0) {
      const rate = rateFromRecordedTax(Number(inv.subtotal), Number(inv.gstAmount));
      if (rate === null) taxProblem = `Recorded GST ₹${inv.gstAmount} on ₹${inv.subtotal} does not match any valid GST rate`;
      else rateRows = [{ rate, taxable: r2(inv.subtotal), tax: r2(inv.gstAmount) }];
    } else {
      const priced = priceInclusiveLines(inv.items, productRates);
      if (!priced.ok) taxProblem = priced.problems.join('; ') || 'Invoice has no item lines';
      else rateRows = byRate(priced.lines);
    }

    const taxable = rateRows ? r2(rateRows.reduce((s, r) => s + r.taxable, 0)) : 0;
    const tax = rateRows ? r2(rateRows.reduce((s, r) => s + r.tax, 0)) : 0;
    const heads = splitTaxHeads(tax, interState);

    let itcEligible = Boolean(rateRows);
    let itcNote = null;
    if (taxProblem) {
      addIssue('error', 'MISSING_TAX_INFO', `Purchase ${inv.invoiceNumber}: ${taxProblem}.`, ref);
    }
    if (sellerGstin.status !== 'VALID') {
      itcEligible = false;
      itcNote = sellerGstin.status === 'MISSING' ? 'Supplier GSTIN missing' : `Supplier GSTIN invalid (${sellerGstin.reason})`;
      addIssue('warning', 'SUPPLIER_GSTIN_' + sellerGstin.status, `Purchase ${inv.invoiceNumber}: ${itcNote}. Its GST is excluded from Input Tax Credit.`, ref);
    }
    if (rateRows && !sellerState) {
      addIssue('warning', 'SUPPLIER_STATE_UNKNOWN', `Purchase ${inv.invoiceNumber}: supplier state unknown; treated as intra-state.`, ref);
    }

    purchaseInvoices.push({
      id: inv._id,
      invoiceNumber: inv.invoiceNumber,
      sellerName: seller?.storeName || inv.sellerDetails?.storeName || 'Supplier',
      sellerZeebacId: inv.sellerDetails?.zeebacId || null,
      sellerGstin: sellerGstin.gstin,
      sellerGstinStatus: sellerGstin.status,
      supplierState: stateName(sellerState),
      supplyType: interState ? 'INTER' : 'INTRA',
      date: inv.createdAt,
      taxableAmount: taxable,
      gstRate: rateRows?.length === 1 ? rateRows[0].rate : null,
      rates: rateRows || [],
      ...heads,
      gstAmount: tax,
      totalAmount: r2(inv.totalAmount),
      status: inv.paymentStatus || null,
      itemCount: inv.items?.length || 0,
      taxComplete: Boolean(rateRows),
      itcEligible,
      itcNote,
    });
  }

  // ── Sales (output tax) ──
  const salesInvoices = [];
  const pushSale = ({ doc, number, source, customerName, recipient, priced, problemPrefix }) => {
    const recipientGstin = recipient ? validateGstin(recipient.gstNumber) : { status: 'MISSING', gstin: null };
    const isB2B = recipientGstin.status === 'VALID';
    // Place of supply: registered recipient's state; for walk-in / local delivery
    // sales the goods are handed over in the supplier's own state.
    const posState = isB2B ? recipientGstin.stateCode : ownState;
    const interState = Boolean(posState && ownState && posState !== ownState);
    const ref = { type: 'sale', id: doc._id, number };

    if (priced.problem) addIssue('error', 'MISSING_TAX_INFO', `${problemPrefix} ${number}: ${priced.problem}.`, ref);

    const rows = priced.rows || [];
    const taxable = r2(rows.reduce((s, r) => s + r.taxable, 0));
    const tax = r2(rows.reduce((s, r) => s + r.tax, 0));
    salesInvoices.push({
      id: doc._id,
      invoiceNumber: number,
      source,
      customerName,
      recipientGstin: recipientGstin.gstin,
      category: isB2B ? 'B2B' : 'B2C',
      placeOfSupply: stateName(posState),
      placeOfSupplyCode: posState,
      supplyType: interState ? 'INTER' : 'INTRA',
      date: doc.createdAt,
      taxableAmount: taxable,
      gstRate: rows.length === 1 ? rows[0].rate : null,
      rates: rows,
      ...splitTaxHeads(tax, interState),
      gstAmount: tax,
      totalAmount: r2(priced.gross),
      taxComplete: !priced.problem,
    });
  };

  const priceDoc = (items, gross) => {
    if (!items?.length) return { gross, problem: 'No item lines recorded, so the GST rate is unknown' };
    const p = priceInclusiveLines(items, productRates);
    if (!p.ok) return { gross, problem: p.problems.join('; ') };
    const res = { gross, rows: byRate(p.lines) };
    const linesGross = r2(p.lines.reduce((s, l) => s + l.gross, 0));
    if (Math.abs(linesGross - gross) > 1) res.mismatch = linesGross;
    return res;
  };

  for (const ord of appOrders) {
    let priced = pricedFromOrderLines(ord);
    if (priced) {
      pushSale({ doc: ord, number: ord.orderId, source: 'App Order', customerName: ord.customerName || 'Customer', recipient: null, priced, problemPrefix: 'Order' });
      continue;
    }
    if (Number(ord.taxAmount) > 0) {
      const taxable = Number(ord.itemTotal) || 0;
      const declared = Number(ord.taxPercentage);
      const rate = isValidGstRate(declared) && Math.abs((taxable * declared) / 100 - ord.taxAmount) <= 1
        ? declared
        : rateFromRecordedTax(taxable, Number(ord.taxAmount));
      priced = rate === null
        ? { gross: r2(taxable + Number(ord.taxAmount)), problem: `Recorded tax ₹${ord.taxAmount} on ₹${taxable} does not match any valid GST rate` }
        : { gross: r2(taxable + Number(ord.taxAmount)), rows: [{ rate, taxable: r2(taxable), tax: r2(ord.taxAmount) }] };
    } else {
      priced = priceDoc(ord.items, r2(ord.itemTotal || 0));
    }
    pushSale({ doc: ord, number: ord.orderId, source: 'App Order', customerName: ord.customerName || 'Customer', recipient: null, priced, problemPrefix: 'Order' });
  }

  for (const t of txns) {
    const priced = priceDoc(t.items, r2(t.amount));
    const payer = t.payerVendorId ? parties.get(String(t.payerVendorId)) : null;
    const number = t.billNumber || t.transactionId;
    if (priced.mismatch !== undefined) {
      addIssue('warning', 'AMOUNT_MISMATCH', `Bill ${number}: item lines total ₹${priced.mismatch} but the bill amount is ₹${priced.gross}. GST is calculated on the item lines.`, { type: 'sale', id: t._id, number });
    }
    pushSale({
      doc: t,
      number,
      source: t.type === 'pos_bill' ? 'POS Billing' : t.type === 'merchant_payment' ? 'Merchant Payment' : 'Counter Payment',
      customerName: payer?.storeName || t.customerName || 'Counter Customer',
      recipient: payer,
      priced,
      problemPrefix: 'Bill',
    });
  }

  for (const pos of posBills) {
    const priced = priceDoc(pos.items, r2(pos.amount));
    pushSale({
      doc: pos,
      number: pos.invoiceNumber || pos.billCode,
      source: 'POS Billing',
      customerName: pos.customerPhone ? `Counter (${pos.customerPhone})` : 'Walk-in Counter',
      recipient: null,
      priced,
      problemPrefix: 'POS bill',
    });
  }

  // ── Totals (only documents whose tax is fully established) ──
  const sum = (arr, k) => r2(arr.reduce((s, x) => s + (Number(x[k]) || 0), 0));
  const completeSales = salesInvoices.filter((s) => s.taxComplete);
  const itcPurchases = purchaseInvoices.filter((p) => p.itcEligible);

  const totalSalesTaxable = sum(completeSales, 'taxableAmount');
  const totalOutputGst = sum(completeSales, 'gstAmount');
  const totalPurchasesTaxable = sum(itcPurchases, 'taxableAmount');
  const totalInputGst = sum(itcPurchases, 'gstAmount');

  const zeroRatedSales = completeSales.filter((s) => s.rates.some((r) => r.rate === 0));
  if (zeroRatedSales.length) {
    addIssue('warning', 'ZERO_RATED_ITEMS', `${zeroRatedSales.length} sale(s) include items at 0% GST. Confirm those products are exempt or nil-rated; a product with no rate set also shows as 0%.`);
  }
  if (completeSales.length) {
    addIssue('warning', 'HSN_NOT_RECORDED', 'Products have no HSN codes, so the GSTR-1 HSN summary (Table 12) is not included. Add it on the GST portal or offline tool.');
  }

  // Slab breakdown (shape kept for existing consumers)
  const slabs = Object.fromEntries(
    GST_RATES.map((r) => [String(r), { purchaseTaxable: 0, inputGst: 0, salesTaxable: 0, outputGst: 0, netGst: 0 }])
  );
  for (const p of itcPurchases) for (const row of p.rates) {
    slabs[row.rate].purchaseTaxable = r2(slabs[row.rate].purchaseTaxable + row.taxable);
    slabs[row.rate].inputGst = r2(slabs[row.rate].inputGst + row.tax);
  }
  for (const s of completeSales) for (const row of s.rates) {
    slabs[row.rate].salesTaxable = r2(slabs[row.rate].salesTaxable + row.taxable);
    slabs[row.rate].outputGst = r2(slabs[row.rate].outputGst + row.tax);
  }
  for (const sl of Object.values(slabs)) sl.netGst = r2(sl.outputGst - sl.inputGst);

  const errors = issues.filter((i) => i.severity === 'error');
  return {
    period: period.key,
    periodType: period.type,
    periodName: period.name,
    financialYear: period.financialYear,
    vendorDetails: {
      storeName: vendor.storeName,
      zeebacId: vendor.zeebacId,
      gstin: ownGstin.gstin,
      gstinStatus: ownGstin.status,
      pan: vendor.panNumber || null,
      state: stateName(ownState),
      stateCode: ownState,
      city: vendor.address?.city || vendor.city || null,
    },
    summary: {
      totalPurchasesTaxable,
      totalInputGst,
      totalIgstInput: sum(itcPurchases, 'igst'),
      totalCgstInput: sum(itcPurchases, 'cgst'),
      totalSgstInput: sum(itcPurchases, 'sgst'),
      purchaseInvoicesCount: purchaseInvoices.length,
      itcIneligibleCount: purchaseInvoices.length - itcPurchases.length,

      totalSalesTaxable,
      totalOutputGst,
      totalIgstOutput: sum(completeSales, 'igst'),
      totalCgstOutput: sum(completeSales, 'cgst'),
      totalSgstOutput: sum(completeSales, 'sgst'),
      salesInvoicesCount: salesInvoices.length,
      salesMissingTaxCount: salesInvoices.length - completeSales.length,

      netGstPayable: Math.max(0, r2(totalOutputGst - totalInputGst)),
      itcCarryForward: Math.max(0, r2(totalInputGst - totalOutputGst)),
      isTaxPayable: totalOutputGst > totalInputGst,
    },
    slabs,
    purchaseInvoices,
    salesInvoices,
    issues,
    // GSTR-1 needs everything resolved; the CSV only needs the tax maths to be complete
    exportReady: {
      gstr1: errors.length === 0,
      csv: errors.every((e) => e.code.startsWith('VENDOR_GSTIN_')),
    },
    _period: period,
  };
};

// ── Exports ─────────────────────────────────────────────────

const fmtDate = (d) => {
  const ist = new Date(new Date(d).getTime() + IST_OFFSET_MS);
  return `${String(ist.getUTCDate()).padStart(2, '0')}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${ist.getUTCFullYear()}`;
};

const taxFields = (taxable, tax, interState) => {
  const h = splitTaxHeads(tax, interState);
  return interState
    ? { txval: r2(taxable), iamt: h.igst, csamt: 0 }
    : { txval: r2(taxable), camt: h.cgst, samt: h.sgst, csamt: 0 };
};

/**
 * GSTR-1 JSON following the GSTN offline-tool layout: b2b (registered
 * recipients, invoice-wise), b2cl (inter-state B2C invoices above ₹1 lakh,
 * invoice-wise) and b2cs (other B2C, summarised by supply type + POS + rate).
 * Only call when report.exportReady.gstr1 is true.
 */
export const buildGstr1Json = (report) => {
  const sales = report.salesInvoices.filter((s) => s.taxComplete);
  const gstr1 = { gstin: report.vendorDetails.gstin, fp: report._period.fp };

  const b2bByCtin = new Map();
  const b2cl = new Map();
  const b2cs = new Map();

  for (const s of sales) {
    const inter = s.supplyType === 'INTER';
    const itms = s.rates.map((row, i) => ({ num: i + 1, itm_det: { rt: row.rate, ...taxFields(row.taxable, row.tax, inter) } }));
    const inv = { inum: String(s.invoiceNumber).slice(0, 16), idt: fmtDate(s.date), val: r2(s.totalAmount), pos: s.placeOfSupplyCode };

    if (s.category === 'B2B') {
      const list = b2bByCtin.get(s.recipientGstin) || [];
      list.push({ ...inv, rchrg: 'N', inv_typ: 'R', itms });
      b2bByCtin.set(s.recipientGstin, list);
    } else if (inter && s.totalAmount > B2CL_THRESHOLD) {
      const list = b2cl.get(s.placeOfSupplyCode) || [];
      list.push({ inum: inv.inum, idt: inv.idt, val: inv.val, itms });
      b2cl.set(s.placeOfSupplyCode, list);
    } else {
      for (const row of s.rates) {
        const key = `${s.supplyType}|${s.placeOfSupplyCode}|${row.rate}`;
        const cur = b2cs.get(key) || { sply_ty: s.supplyType, pos: s.placeOfSupplyCode, typ: 'OE', rt: row.rate, taxable: 0, tax: 0 };
        cur.taxable = r2(cur.taxable + row.taxable);
        cur.tax = r2(cur.tax + row.tax);
        b2cs.set(key, cur);
      }
    }
  }

  if (b2bByCtin.size) gstr1.b2b = [...b2bByCtin].map(([ctin, inv]) => ({ ctin, inv }));
  if (b2cl.size) gstr1.b2cl = [...b2cl].map(([pos, inv]) => ({ pos, inv }));
  if (b2cs.size) {
    gstr1.b2cs = [...b2cs.values()].map(({ sply_ty, pos, typ, rt, taxable, tax }) => ({
      sply_ty, pos, typ, rt, ...taxFields(taxable, tax, sply_ty === 'INTER'),
    }));
  }
  return gstr1;
};

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Quote, escape quotes, and neutralise spreadsheet formula injection
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};
const csvRow = (cells) => cells.map(csvCell).join(',');

/** Invoice-level CSV: one row per invoice per GST rate. */
export const buildGstCsv = (report) => {
  const rows = [];
  const s = report.summary;
  rows.push(csvRow(['ZeeBac GST Report (calculated from ZeeBac records; not a filed return)']));
  rows.push(csvRow(['Store', report.vendorDetails.storeName]));
  rows.push(csvRow(['GSTIN', report.vendorDetails.gstin || 'Not set']));
  rows.push(csvRow(['State', report.vendorDetails.state || 'Unknown']));
  rows.push(csvRow(['Period', report.periodName, 'FY', report.financialYear]));
  rows.push('');
  rows.push(csvRow(['SUMMARY']));
  rows.push(csvRow(['Sales taxable', 'Output IGST', 'Output CGST', 'Output SGST', 'Output GST', 'ITC taxable', 'ITC IGST', 'ITC CGST', 'ITC SGST', 'ITC total', 'Net GST payable', 'ITC carry forward']));
  rows.push(csvRow([s.totalSalesTaxable, s.totalIgstOutput, s.totalCgstOutput, s.totalSgstOutput, s.totalOutputGst, s.totalPurchasesTaxable, s.totalIgstInput, s.totalCgstInput, s.totalSgstInput, s.totalInputGst, s.netGstPayable, s.itcCarryForward]));
  rows.push('');

  rows.push(csvRow(['OUTWARD SUPPLIES']));
  rows.push(csvRow(['Invoice/Bill No', 'Date', 'Source', 'Customer', 'Category', 'Recipient GSTIN', 'Place of Supply', 'Supply Type', 'GST Rate %', 'Taxable Value', 'IGST', 'CGST', 'SGST', 'Invoice Value']));
  for (const inv of report.salesInvoices.filter((x) => x.taxComplete)) {
    for (const row of inv.rates) {
      const h = splitTaxHeads(row.tax, inv.supplyType === 'INTER');
      rows.push(csvRow([inv.invoiceNumber, fmtDate(inv.date), inv.source, inv.customerName, inv.category, inv.recipientGstin || '', inv.placeOfSupply, inv.supplyType, row.rate, row.taxable, h.igst, h.cgst, h.sgst, inv.totalAmount]));
    }
  }
  rows.push('');

  rows.push(csvRow(['INWARD SUPPLIES (ITC)']));
  rows.push(csvRow(['Invoice No', 'Date', 'Supplier', 'Supplier GSTIN', 'GSTIN Status', 'Supplier State', 'Supply Type', 'GST Rate %', 'Taxable Value', 'IGST', 'CGST', 'SGST', 'Invoice Value', 'ITC Eligible', 'Note']));
  for (const inv of report.purchaseInvoices.filter((x) => x.taxComplete)) {
    for (const row of inv.rates) {
      const h = splitTaxHeads(row.tax, inv.supplyType === 'INTER');
      rows.push(csvRow([inv.invoiceNumber, fmtDate(inv.date), inv.sellerName, inv.sellerGstin || '', inv.sellerGstinStatus, inv.supplierState || '', inv.supplyType, row.rate, row.taxable, h.igst, h.cgst, h.sgst, inv.totalAmount, inv.itcEligible ? 'Yes' : 'No', inv.itcNote || '']));
    }
  }

  const warnings = report.issues.filter((i) => i.severity === 'warning');
  if (warnings.length) {
    rows.push('');
    rows.push(csvRow(['WARNINGS']));
    for (const w of warnings) rows.push(csvRow([w.code, w.message]));
  }
  return `${rows.join('\r\n')}\r\n`;
};
