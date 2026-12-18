import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import B2BInvoice from '../models/B2BInvoice.js';
import { createPurchaseOrder, verifyAndTransferB2BStock, createB2BInvoice, searchB2BSuppliers } from './b2b.controller.js';

vi.mock('../socket/index.js', () => ({ getIO: () => null }));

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
    zeebacId: `ZBV-P${seq}`,
    ownerName: `Owner ${seq}`,
    storeName: `Store ${seq}`,
    phone: `92000000${String(seq).padStart(2, '0')}`,
    status: 'Verified',
    ...over,
  });
};

const supplier = (over = {}) =>
  makeVendor({
    storeName: 'Alwayss Ice Creams',
    businessType: 'Manufacturer',
    bankDetails: { upiId: 'sahu@ybl', upiVerifiedValue: 'sahu@ybl' },
    ...over,
  });

const retailer = (over = {}) =>
  makeVendor({ storeName: 'Corner Kirana', businessType: 'Retailer', ...over });

const stockItem = (vendor, over = {}) =>
  Product.create({
    vendorId: vendor._id,
    name: 'Ice creame',
    category: 'Frozen',
    price: 180,
    wholesalePrice: 150,
    stock: 20,
    isActive: true,
    ...over,
  });

describe('A retailer can order stock from a supplier they found', () => {
  it('creates the order priced at the supplier\'s wholesale rate', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller);

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 4 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(201);
    const { invoice, upiIntentUri } = body(res).data;

    expect(invoice.initiatedBy).toBe('BUYER');
    expect(String(invoice.sellerId)).toBe(String(seller._id));
    expect(String(invoice.buyerId)).toBe(String(buyer._id));
    expect(invoice.totalAmount).toBe(600); // 4 x 150 wholesale, not the 180 retail price
    expect(invoice.paymentStatus).toBe('PENDING');
    expect(invoice.isTransferred).toBe(false);
    // Money goes straight to the supplier, with no platform leg.
    expect(upiIntentUri).toContain('pa=sahu@ybl');
    expect(upiIntentUri).toContain('am=600.00');
  });

  it('ignores a rate the buyer tries to set for themselves', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller);

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 2, rate: 1 }] } },
      res
    );

    expect(body(res).data.invoice.totalAmount).toBe(300);
  });

  it('refuses to create one when the supplier has no UPI ID', async () => {
    // Otherwise the intent silently falls back to the platform's own UPI and
    // the buyer's money has no route to the supplier.
    const seller = await supplier({ bankDetails: {} });
    const buyer = await retailer();
    const product = await stockItem(seller);

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 1 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).code).toBe('SUPPLIER_NO_UPI');
    expect(await B2BInvoice.countDocuments()).toBe(0);
  });

  it('flags a UPI ID the supplier never confirmed by OTP', async () => {
    const seller = await supplier({ bankDetails: { upiId: 'sahu@ybl', upiVerifiedValue: null } });
    const buyer = await retailer();
    const product = await stockItem(seller);

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 1 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(body(res).data.payee.isVerified).toBe(false);
    expect(body(res).data.invoice.payeeSnapshot.upiId).toBe('sahu@ybl');
  });

  it('will not order more than the supplier has', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller, { stock: 3 });

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 5 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('INSUFFICIENT_STOCK');
  });

  it('will not let a buyer bill another supplier\'s product to this one', async () => {
    const seller = await supplier();
    const otherSupplier = await supplier();
    const buyer = await retailer();
    const foreignProduct = await stockItem(otherSupplier);

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: foreignProduct._id, quantity: 1 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(await B2BInvoice.countDocuments()).toBe(0);
  });

  it('refuses to order from a retail store', async () => {
    const notASupplier = await retailer();
    const buyer = await retailer();
    const product = await stockItem(notASupplier);

    const res = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: notASupplier._id, items: [{ productId: product._id, quantity: 1 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body(res).code).toBe('NOT_A_SUPPLIER');
  });

  it('refuses an unverified buyer, and self-ordering', async () => {
    const seller = await supplier();
    const product = await stockItem(seller);

    const unverified = await retailer({ status: 'Pending' });
    const resA = makeRes();
    await createPurchaseOrder(
      { user: { id: unverified._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 1 }] } },
      resA
    );
    expect(resA.status).toHaveBeenCalledWith(403);

    const resB = makeRes();
    await createPurchaseOrder(
      { user: { id: seller._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 1 }] } },
      resB
    );
    expect(resB.status).toHaveBeenCalledWith(400);
  });

  it('rejects a zero, negative or fractional quantity', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller);

    for (const quantity of [0, -3, 1.5]) {
      const res = makeRes();
      await createPurchaseOrder(
        { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity }] } },
        res
      );
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(await B2BInvoice.countDocuments()).toBe(0);
  });
});

describe('Paying the order moves the stock', () => {
  it('transfers from supplier to retailer once the UTR is submitted', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller, { stock: 20 });

    const created = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 5 }] } },
      created
    );
    const invoiceId = body(created).data.invoice._id;

    const paid = makeRes();
    await verifyAndTransferB2BStock(
      { params: { id: invoiceId }, user: { id: String(buyer._id), role: 'vendor' }, body: { paymentMethod: 'UPI_INTENT', utr: '123456789012' } },
      paid
    );
    expect(paid.status).toHaveBeenCalledWith(200);

    expect((await Product.findById(product._id)).stock).toBe(15);
    const received = await Product.findOne({ vendorId: buyer._id, name: 'Ice creame' });
    expect(received).toBeTruthy();
    expect(received.stock).toBe(5);

    const settled = await B2BInvoice.findById(invoiceId);
    expect(settled.isTransferred).toBe(true);
    expect(settled.paymentStatus).toBe('PAID');
  });

  it('does not transfer twice if the UTR is submitted again', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller, { stock: 20 });

    const created = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 5 }] } },
      created
    );
    const invoiceId = body(created).data.invoice._id;
    const call = () => verifyAndTransferB2BStock(
      { params: { id: invoiceId }, user: { id: String(buyer._id), role: 'vendor' }, body: { paymentMethod: 'UPI_INTENT', utr: '123456789012' } },
      makeRes()
    );

    await call();
    await call();

    expect((await Product.findById(product._id)).stock).toBe(15);
    expect((await Product.findOne({ vendorId: buyer._id, name: 'Ice creame' })).stock).toBe(5);
  });

  it('blocks a merchant who is not a party to the invoice', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const outsider = await retailer();
    const product = await stockItem(seller, { stock: 20 });

    const created = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 5 }] } },
      created
    );
    const invoiceId = body(created).data.invoice._id;

    const res = makeRes();
    await verifyAndTransferB2BStock(
      { params: { id: invoiceId }, user: { id: String(outsider._id), role: 'vendor' }, body: { paymentMethod: 'UPI_INTENT', utr: '123456789012' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(body(res).code).toBe('NOT_INVOICE_PARTY');
    // Nothing moved.
    expect((await Product.findById(product._id)).stock).toBe(20);
    expect((await B2BInvoice.findById(invoiceId)).isTransferred).toBe(false);
  });

  it('lets the supplier settle it too', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller, { stock: 20 });

    const created = makeRes();
    await createPurchaseOrder(
      { user: { id: buyer._id }, body: { sellerId: seller._id, items: [{ productId: product._id, quantity: 2 }] } },
      created
    );

    const res = makeRes();
    await verifyAndTransferB2BStock(
      {
        params: { id: body(created).data.invoice._id },
        user: { id: String(seller._id), role: 'vendor' },
        body: { paymentMethod: 'UPI_INTENT', utr: '999988887777' },
      },
      res
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect((await Product.findById(product._id)).stock).toBe(18);
  });
});

describe('A UPI ID is mandatory to trade, and what is missing is visible', () => {
  it('blocks a supplier from raising their own invoice without one', async () => {
    // The seller-initiated path used to fall back to the platform UPI, which
    // took the buyer's money with no route onward to the seller.
    const seller = await supplier({ bankDetails: {} });
    const buyer = await retailer();
    const product = await stockItem(seller);

    const res = makeRes();
    await createB2BInvoice(
      { user: { id: seller._id }, body: { buyerId: buyer._id, items: [{ productId: product._id, quantity: 2 }] } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body(res).code).toBe('SELLER_NO_UPI');
    expect(body(res).missingForTrade).toEqual(['UPI ID']);
    expect(await B2BInvoice.countDocuments()).toBe(0);
  });

  it('never routes a payment to the platform', async () => {
    const seller = await supplier();
    const buyer = await retailer();
    const product = await stockItem(seller);

    const res = makeRes();
    await createB2BInvoice(
      { user: { id: seller._id }, body: { buyerId: buyer._id, items: [{ productId: product._id, quantity: 1 }] } },
      res
    );

    const uri = body(res).data.upiIntentUri;
    expect(uri).toContain('pa=sahu@ybl');
    expect(uri).not.toContain('zeebac@icici');
    expect(body(res).data.invoice.payeeSnapshot.upiId).toBe('sahu@ybl');
  });

  it('lists suppliers who cannot be paid, flagged rather than hidden', async () => {
    const ready = await supplier({ storeName: 'Ready Foods' });
    const notReady = await supplier({ storeName: 'No UPI Foods', bankDetails: {} });
    const buyer = await retailer();

    const res = makeRes();
    await searchB2BSuppliers({ user: { id: buyer._id }, query: {} }, res);
    const out = body(res);

    expect(out.count).toBe(2);
    expect(out.readyCount).toBe(1);

    const byName = Object.fromEntries(out.data.map((v) => [v.storeName, v]));
    expect(byName['Ready Foods'].canReceivePayment).toBe(true);
    expect(byName['Ready Foods'].missingForTrade).toEqual([]);
    expect(byName['No UPI Foods'].canReceivePayment).toBe(false);
    expect(byName['No UPI Foods'].missingForTrade).toEqual(['UPI ID']);

    void ready; void notReady;
  });

  it('does not leak a supplier\'s UPI ID into the browse list', async () => {
    await supplier({ storeName: 'Ready Foods' });
    const buyer = await retailer();

    const res = makeRes();
    await searchB2BSuppliers({ user: { id: buyer._id }, query: {} }, res);
    const row = body(res).data[0];

    // The buyer gets it on the invoice, when there is something to pay.
    expect(row.bankDetails).toBeUndefined();
    expect(row.upiId).toBeUndefined();
    expect(row.upiVerified).toBe(true);
  });

  it('reports an unconfirmed UPI ID as payable but unverified', async () => {
    await supplier({ storeName: 'Alwayss', bankDetails: { upiId: 'sahu@ybl', upiVerifiedValue: null } });
    const buyer = await retailer();

    const res = makeRes();
    await searchB2BSuppliers({ user: { id: buyer._id }, query: {} }, res);
    const row = body(res).data[0];

    expect(row.canReceivePayment).toBe(true);
    expect(row.upiVerified).toBe(false);
  });
});
