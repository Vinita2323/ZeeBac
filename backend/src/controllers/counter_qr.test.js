import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import Transaction from '../models/Transaction.js';
import UnassignedPayment from '../models/UnassignedPayment.js';
import {
  getVendorQrToken, verifyVendorUpiId, verifyAndSaveVendorBankAccount, updateVendorUpiId, getVendorBankAccount,
} from './vendor.controller.js';
import { handleRazorpayWebhook } from './webhook.controller.js';
import { getVendorPayoutUpi, buildCounterQrUri } from '../utils/vendorUpi.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn().mockResolvedValue({}) }));
vi.mock('../utils/sms.util.js', () => ({ sendOtpSms: vi.fn().mockResolvedValue(true) }));

process.env.USE_DEFAULT_OTP = 'true'; // OTP "1234" is accepted
process.env.MERCHANT_UPI_ID = 'zeebac-platform@icici';
const WEBHOOK_SECRET = 'counter_qr_webhook_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access';

beforeAll(async () => {
  await connectTestDb();
  await Promise.all([WalletTransaction.init(), UnassignedPayment.init()]);
}, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

let seq = 0;
const makeVendor = async (bankDetails = {}, extra = {}) => {
  seq += 1;
  const v = await Vendor.create({
    zeebacId: `ZBV${3000 + seq}`, storeName: `Counter Store ${seq}`, ownerName: 'O',
    phone: `98120${String(seq).padStart(5, '0')}`, status: 'Verified', cashbackRate: 10,
    bankDetails, ...extra,
  });
  await Wallet.create({ ownerId: v._id, ownerType: 'Vendor', ownerZeebacId: v.zeebacId, balance: 1000 });
  return v;
};
const verified = (upi) => ({ upiId: upi, upiVerifiedValue: upi, upiVerifiedAt: new Date() });
const qr = async (v) => {
  const r = res();
  await getVendorQrToken({ user: { id: v._id.toString() } }, r);
  return r;
};

// ─── Counter QR generation ──────────────────────────────────
describe('Counter QR requires a verified UPI ID', () => {
  it('missing UPI ID → refused with the Bank Details message; no platform or phone UPI used', async () => {
    const v = await makeVendor({});
    const r = await qr(v);
    expect(r.code).toBe(409);
    expect(r.body.code).toBe('UPI_MISSING');
    expect(r.body.message).toBe('Add and verify your UPI ID in Bank Details to generate your Counter QR.');
    const text = JSON.stringify(r.body);
    expect(text).not.toContain('upi://');
    expect(text).not.toContain('zeebac-platform@icici');
    expect(text).not.toContain(`${v.phone}@upi`);
  });

  it('unverified UPI ID (never confirmed) → refused', async () => {
    const v = await makeVendor({ upiId: 'shop@okaxis', isVerified: true, verifiedAt: new Date() });
    const r = await qr(v);
    expect(r.code).toBe(409);
    expect(r.body.code).toBe('UPI_UNVERIFIED');
    expect(r.body.data.zeebacId).toBe(v.zeebacId); // store ID still shown
  });

  it('UPI ID changed after verification → refused until re-verified', async () => {
    const v = await makeVendor({ ...verified('old@okaxis'), upiId: 'new@okaxis' });
    expect((await qr(v)).body.code).toBe('UPI_UNVERIFIED');
  });

  it('invalid UPI ID → refused', async () => {
    const v = await makeVendor({ upiId: 'not a upi', upiVerifiedValue: 'not a upi' });
    const r = await qr(v);
    expect(r.code).toBe(409);
    expect(r.body.code).toBe('UPI_INVALID');
  });

  it('a "verified" flag from the client is ignored', async () => {
    const v = await makeVendor({ upiId: 'shop@okaxis' });
    const r = res();
    await getVendorQrToken({ user: { id: v._id.toString() }, body: { upiVerified: true }, query: { verified: 'true' } }, r);
    expect(r.code).toBe(409);
  });

  it('verified UPI ID → QR pays exactly that UPI ID with the store ID as reference', async () => {
    const v = await makeVendor(verified('Shop.Owner@OKAXIS'));
    const r = await qr(v);
    expect(r.code).toBe(200);
    expect(r.body.data.payeeVpa).toBe('shop.owner@okaxis');
    expect(r.body.data.upiUri).toBe(
      `upi://pay?pa=shop.owner%40okaxis&pn=${encodeURIComponent(v.storeName)}&tr=${v.zeebacId}&tn=Zeebac%20Cashback&cu=INR`
    );
    expect(r.body.data.upiUri).not.toContain('zeebac-platform');
    expect(r.body.data.zeebacId).toBe(v.zeebacId);
  });

  it('records the issued UPI ID and asks for a reprint after the UPI ID changes', async () => {
    const v = await makeVendor(verified('first@okaxis'));
    expect((await qr(v)).body.data.reprintRecommended).toBe(false);
    expect((await Vendor.findById(v._id)).counterQr.vpa).toBe('first@okaxis');

    await Vendor.updateOne({ _id: v._id }, { $set: { bankDetails: verified('second@okaxis') } });
    const r = await qr(v);
    expect(r.body.data).toMatchObject({ payeeVpa: 'second@okaxis', reprintRecommended: true, previousVpa: 'first@okaxis' });
  });

  it('server error → 500 with an error message and no QR payload', async () => {
    const v = await makeVendor(verified('shop@okaxis'));
    const spy = vi.spyOn(Vendor, 'findById').mockImplementationOnce(() => { throw new Error('db down'); });
    const r = await qr(v);
    spy.mockRestore();
    expect(r.code).toBe(500);
    expect(r.body.success).toBe(false);
    expect(r.body.data).toBeUndefined();
  });
});

// ─── Verification flows ─────────────────────────────────────
describe('UPI verification', () => {
  it('verify-upi with OTP verifies the UPI ID and unlocks the QR', async () => {
    const v = await makeVendor({ upiId: 'shop@okaxis' });
    const r = res();
    await verifyVendorUpiId({ user: { id: v._id.toString() }, body: { otp: '1234' } }, r);
    expect(r.code).toBe(200);
    expect((await qr(v)).code).toBe(200);
  });

  it('verify-upi rejects a wrong OTP, a missing UPI ID and an invalid UPI ID', async () => {
    const v = await makeVendor({});
    let r = res();
    await verifyVendorUpiId({ user: { id: v._id.toString() }, body: { otp: '1234' } }, r);
    expect(r.body.code).toBe('UPI_MISSING');
    r = res();
    await verifyVendorUpiId({ user: { id: v._id.toString() }, body: { otp: '1234', upiId: 'bad upi' } }, r);
    expect(r.body.code).toBe('UPI_INVALID');
    r = res();
    await verifyVendorUpiId({ user: { id: v._id.toString() }, body: { otp: '9999', upiId: 'shop@okaxis' } }, r);
    expect(r.code).toBe(400);
    expect(getVendorPayoutUpi(await Vendor.findById(v._id)).status).not.toBe('VERIFIED');
  });

  it('saving the full bank account with OTP also verifies its UPI ID', async () => {
    const v = await makeVendor({});
    const r = res();
    await verifyAndSaveVendorBankAccount({
      user: { id: v._id.toString() },
      body: { accountHolderName: 'Asha', bankName: 'HDFC', accountNumber: '123456789012', ifscCode: 'HDFC0000123', upiId: 'asha@okhdfcbank', otp: '1234' },
    }, r);
    expect(r.code).toBe(200);
    expect((await qr(v)).body.data.payeeVpa).toBe('asha@okhdfcbank');
  });

  it('changing the UPI ID without OTP makes it unverified again', async () => {
    const v = await makeVendor(verified('shop@okaxis'));
    const r = res();
    await updateVendorUpiId({ user: { id: v._id.toString() }, body: { upiId: 'other@okaxis' } }, r);
    expect(r.body.data.upiStatus).toBe('UNVERIFIED');
    expect((await qr(v)).body.code).toBe('UPI_UNVERIFIED');
  });

  it('bank account endpoint reports the server-decided UPI status', async () => {
    const v = await makeVendor(verified('shop@okaxis'));
    const r = res();
    await getVendorBankAccount({ user: { id: v._id.toString() } }, r);
    expect(r.body.data.upiStatus).toBe('VERIFIED');
  });

  it('buildCounterQrUri never includes an amount (one standee works for every sale)', () => {
    expect(buildCounterQrUri({ upiId: 'a@b', storeName: 'S', zeebacId: 'ZBV1' })).not.toMatch(/[?&]am=/);
  });
});

// ─── Payment notifications (qr_cashback) ────────────────────
const sign = (obj) => {
  const body = JSON.stringify(obj);
  return { body, signature: crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex') };
};
const webhook = async (entity) => {
  const payloadObj = { event: 'payment.captured', payload: { payment: { entity } } };
  const { body, signature } = sign(payloadObj);
  const r = res();
  await handleRazorpayWebhook({ headers: { 'x-razorpay-signature': signature }, body: payloadObj, rawBody: body }, r);
  return r;
};

describe('counter payment notifications credit the right store', () => {
  it('a payment tagged with the store ID credits that store the full amount once', async () => {
    const v = await makeVendor(verified('shop@okaxis'));
    const entity = { id: 'pay_cq_1', order_id: 'order_cq_1', amount: 50000, notes: { tr: v.zeebacId } };
    const r = await webhook(entity);
    expect(r.code).toBe(200);
    expect(r.body.data.type).toBe('customer_purchase');
    expect((await Wallet.findOne({ ownerId: v._id })).balance).toBe(1500);
    const credit = await WalletTransaction.findOne({ gatewayPaymentId: 'pay_cq_1' }).lean();
    expect(String(credit.ownerId)).toBe(String(v._id));
    expect(await Transaction.countDocuments({ vendorId: v._id, type: 'qr_cashback' })).toBe(1);

    // Razorpay retries the same event: nothing is credited twice
    const again = await webhook(entity);
    expect(again.body.status).toBe('already_processed');
    expect((await Wallet.findOne({ ownerId: v._id })).balance).toBe(1500);
  });

  it('store IDs without a dash (e.g. ZBV3429) are recognised in the description', async () => {
    const v = await makeVendor(verified('shop@okaxis'));
    const r = await webhook({ id: 'pay_cq_2', amount: 10000, description: `Zeebac Cashback ${v.zeebacId}`, notes: {} });
    expect(r.body.data.type).toBe('customer_purchase');
    expect((await Wallet.findOne({ ownerId: v._id })).balance).toBe(1100);
  });

  it('the payer’s UPI ID is never used to choose the receiving store', async () => {
    // This vendor's UPI ID equals the payer's VPA: they paid ZeeBac, not their own store
    const v = await makeVendor(verified('payer@okaxis'));
    const r = await webhook({ id: 'pay_cq_3', amount: 20000, vpa: 'payer@okaxis', notes: {} });
    expect(r.body.data.type).toBe('unassigned_payment');
    expect((await Wallet.findOne({ ownerId: v._id })).balance).toBe(1000);
  });

  it('an unmatched payment is recorded for admin settlement, never silently kept', async () => {
    const r = await webhook({ id: 'pay_cq_4', order_id: 'order_cq_4', amount: 7500, vpa: 'someone@ybl', contact: '+919999900000', description: 'old standee', notes: {} });
    expect(r.body.data.type).toBe('unassigned_payment');
    const u = await UnassignedPayment.findOne({ gatewayPaymentId: 'pay_cq_4' }).lean();
    expect(u).toMatchObject({ amount: 75, payerVpa: 'someone@ybl', status: 'OPEN', description: 'old standee' });
  });
});
