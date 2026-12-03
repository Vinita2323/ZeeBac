import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import Transaction from '../models/Transaction.js';
import CashbackRequest from '../models/CashbackRequest.js';
import OtpVerification from '../models/OtpVerification.js';
import WalletTransaction from '../models/WalletTransaction.js';
import {
  logPurchase,
  respondToCashbackRequest,
  updateProfile,
  getVendorBankAccount,
  sendVendorBankOtp,
  verifyAndSaveVendorBankAccount,
  requestWithdrawal,
  getVendorWallet,
} from './vendor.controller.js';
import { lookupVendorById } from './user.controller.js';

// The controllers call sendNotification (Firebase) as a side effect — mock it
// out so tests don't depend on Firebase being configured.
vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn() }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

const makeVendor = async (overrides = {}) => {
  const vendor = await Vendor.create({
    zeebacId: `ZBV-${Math.floor(Math.random() * 100000)}`,
    ownerName: 'Test Vendor Owner',
    storeName: 'Test Store',
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    status: 'Verified',
    cashbackRate: 5,
    subscription: {
      status: 'ACTIVE',
      planType: 'Monthly',
      price: 499,
      startDate: new Date(),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
    ...overrides,
  });
  await Wallet.create({ ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId, balance: 1000 });
  return vendor;
};

const makeCustomer = async (overrides = {}) => {
  return User.create({
    zeebacId: `ZBC-${Math.floor(Math.random() * 100000)}`,
    name: 'Test Customer',
    phone: `8${Math.floor(100000000 + Math.random() * 899999999)}`,
    ...overrides,
  });
};

describe('logPurchase', () => {
  it('moves cashback from vendor to customer and writes one Transaction', async () => {
    const vendor = await makeVendor();
    const customer = await makeCustomer();

    const req = { user: { id: vendor._id.toString() }, body: { customerPhone: customer.phone, amount: 1000 } };
    const res = makeRes();

    await logPurchase(req, res);

    expect(res.status).toHaveBeenCalledWith(201);

    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const customerWallet = await Wallet.findOne({ ownerId: customer._id, ownerType: 'User' });
    // 5% of 1000 = 50
    expect(vendorWallet.balance).toBe(950);
    expect(customerWallet.balance).toBe(50);

    const txns = await Transaction.find({ vendorId: vendor._id });
    expect(txns).toHaveLength(1);
    expect(txns[0].status).toBe('Approved');
    expect(txns[0].cashbackAmount).toBe(50);
  });

  it('does not block customer cashback when vendor wallet has low balance, and debits vendor wallet', async () => {
    const vendor = await makeVendor();
    await Wallet.findOneAndUpdate({ ownerId: vendor._id, ownerType: 'Vendor' }, { balance: 1 });
    const customer = await makeCustomer();

    const req = { user: { id: vendor._id.toString() }, body: { customerPhone: customer.phone, amount: 1000 } };
    const res = makeRes();

    await logPurchase(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const txns = await Transaction.find({ vendorId: vendor._id });
    expect(txns).toHaveLength(1);
    expect(txns[0].cashbackAmount).toBe(50);
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    expect(vendorWallet.balance).toBe(-49); // debited 50 from 1 without blocking
    const customerWallet = await Wallet.findOne({ ownerId: customer._id, ownerType: 'User' });
    expect(customerWallet.balance).toBe(50);
  });
});

describe('respondToCashbackRequest', () => {
  it('pays out exactly once when the same request is approved twice concurrently', async () => {
    const vendor = await makeVendor();
    const customer = await makeCustomer();
    const request = await CashbackRequest.create({
      customerId: customer._id, vendorId: vendor._id, amount: 1000, requestType: 'cash_claim', status: 'Pending',
    });

    const makeReq = () => ({
      params: { id: request._id.toString() },
      body: { action: 'Approve' },
      user: { id: vendor._id.toString() },
    });

    const [res1, res2] = [makeRes(), makeRes()];

    // Fire both concurrently, exactly like a double-tap or a retried request.
    await Promise.all([
      respondToCashbackRequest(makeReq(), res1),
      respondToCashbackRequest(makeReq(), res2),
    ]);

    const statuses = [res1.status.mock.calls[0][0], res2.status.mock.calls[0][0]];
    expect(statuses).toContain(200);
    expect(statuses.filter((s) => s !== 200)).toHaveLength(1); // the loser gets a non-200 ("already processed")

    const txns = await Transaction.find({ vendorId: vendor._id });
    expect(txns).toHaveLength(1); // paid out exactly once, not twice

    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const customerWallet = await Wallet.findOne({ ownerId: customer._id, ownerType: 'User' });
    expect(vendorWallet.balance).toBe(950); // debited once (5% of 1000), not twice
    expect(customerWallet.balance).toBe(50); // credited once, not twice

    const finalRequest = await CashbackRequest.findById(request._id);
    expect(finalRequest.status).toBe('Approved');
  });

  it('rejects a request without moving any money', async () => {
    const vendor = await makeVendor();
    const customer = await makeCustomer();
    const request = await CashbackRequest.create({
      customerId: customer._id, vendorId: vendor._id, amount: 500, requestType: 'cash_claim', status: 'Pending',
    });

    const req = { params: { id: request._id.toString() }, body: { action: 'Reject' }, user: { id: vendor._id.toString() } };
    const res = makeRes();

    await respondToCashbackRequest(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const finalRequest = await CashbackRequest.findById(request._id);
    expect(finalRequest.status).toBe('Rejected');
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    expect(vendorWallet.balance).toBe(1000); // untouched
  });
});

describe('updateProfile (Phase 5 Rate Bounds)', () => {
  it('rejects cashback rate updates below shop-type minimums with 400', async () => {
    const brandVendor = await makeVendor({ shopType: 'Chain & Brand', cashbackRate: 5 });
    const req = { user: { id: brandVendor._id.toString() }, body: { cashbackRate: 3 } };
    const res = makeRes();

    await updateProfile(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toContain('minimum required rate of 5%');
  });

  it('accepts valid cashback rate updates at or above shop-type minimums', async () => {
    const indVendor = await makeVendor({ shopType: 'Independent Store', cashbackRate: 5 });
    const req = { user: { id: indVendor._id.toString() }, body: { cashbackRate: 3 } };
    const res = makeRes();

    await updateProfile(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const updated = await Vendor.findById(indVendor._id);
    expect(updated.cashbackRate).toBe(3);
  });
});

describe('Vendor Bank Account Management with OTP Verification', () => {
  it('sends OTP to vendor registered mobile number', async () => {
    const vendor = await makeVendor({ phone: '9876543210' });
    const req = { user: { id: vendor._id.toString() } };
    const res = makeRes();

    await sendVendorBankOtp(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.maskedPhone).toContain('98******10');

    // Check OTP record in DB
    const otpRec = await OtpVerification.findOne({ phone: '9876543210', purpose: 'bank_update', role: 'vendor' });
    expect(otpRec).toBeTruthy();
    expect(otpRec.purpose).toBe('bank_update');
  });

  it('rejects bank verification with invalid OTP', async () => {
    const vendor = await makeVendor({ phone: '9876543210' });

    // Send OTP first
    await sendVendorBankOtp({ user: { id: vendor._id.toString() } }, makeRes());

    const req = {
      user: { id: vendor._id.toString() },
      body: {
        accountHolderName: 'Ramesh Sharma',
        bankName: 'HDFC Bank',
        accountNumber: '50100234567890',
        ifscCode: 'HDFC0001234',
        upiId: 'ramesh@upi',
        otp: '9999', // wrong OTP
      },
    };
    const res = makeRes();

    await verifyAndSaveVendorBankAccount(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].success).toBe(false);

    // Ensure bank details NOT saved
    const updated = await Vendor.findById(vendor._id);
    expect(updated.bankDetails?.accountNumber).toBeFalsy();
  });

  it('rejects bank verification with invalid IFSC code', async () => {
    const vendor = await makeVendor({ phone: '9876543210' });

    const req = {
      user: { id: vendor._id.toString() },
      body: {
        accountHolderName: 'Ramesh Sharma',
        bankName: 'HDFC Bank',
        accountNumber: '50100234567890',
        ifscCode: 'INVALID_IFSC',
        otp: '1234',
      },
    };
    const res = makeRes();

    await verifyAndSaveVendorBankAccount(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toContain('valid 11-character IFSC code');
  });

  it('successfully verifies OTP, saves bank details, and marks bank account as verified', async () => {
    process.env.USE_DEFAULT_OTP = 'true';
    const vendor = await makeVendor({ phone: '9876543210' });

    // Send OTP
    await sendVendorBankOtp({ user: { id: vendor._id.toString() } }, makeRes());

    const req = {
      user: { id: vendor._id.toString() },
      body: {
        accountHolderName: 'Ramesh Sharma',
        bankName: 'HDFC Bank',
        accountNumber: '50100234567890',
        ifscCode: 'HDFC0001234',
        upiId: 'ramesh@okhdfcbank',
        otp: '1234', // default dev OTP
      },
    };
    const res = makeRes();

    await verifyAndSaveVendorBankAccount(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.bankDetails.bankName).toBe('HDFC Bank');
    expect(body.data.bankDetails.accountNumber).toBe('50100234567890');
    expect(body.data.bankDetails.ifscCode).toBe('HDFC0001234');
    expect(body.data.bankDetails.isVerified).toBe(true);

    // Verify DB
    const updated = await Vendor.findById(vendor._id);
    expect(updated.bankDetails.accountNumber).toBe('50100234567890');
    expect(updated.bankDetails.isVerified).toBe(true);
  });

  it('returns linked bank account in getVendorBankAccount and getVendorWallet', async () => {
    const vendor = await makeVendor({
      phone: '9876543210',
      bankDetails: {
        accountHolderName: 'Test Vendor',
        bankName: 'State Bank of India',
        accountNumber: '123456789012',
        ifscCode: 'SBIN0001234',
        isVerified: true,
      },
    });

    const req = { user: { id: vendor._id.toString() } };
    const res1 = makeRes();
    await getVendorBankAccount(req, res1);

    expect(res1.status).toHaveBeenCalledWith(200);
    expect(res1.json.mock.calls[0][0].data.bankDetails.bankName).toBe('State Bank of India');

    const res2 = makeRes();
    await getVendorWallet(req, res2);

    expect(res2.status).toHaveBeenCalledWith(200);
    expect(res2.json.mock.calls[0][0].data.bankDetails.accountNumber).toBe('123456789012');
  });

  it('rejects withdrawal if vendor has not linked a bank account', async () => {
    const vendor = await makeVendor({ phone: '9876543210', bankDetails: {} });
    const req = { user: { id: vendor._id.toString() }, body: { amount: 200 } };
    const res = makeRes();

    await requestWithdrawal(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    // Since 5883dae vendors without a bank account withdraw to UPI, so a UPI ID is required.
    expect(res.json.mock.calls[0][0].message).toContain('valid UPI ID');
  });

  it('snapshots verified bank details upon withdrawal and logs destination in ledger', async () => {
    const vendor = await makeVendor({
      phone: '9876543210',
      bankDetails: {
        accountHolderName: 'Pooja Sharma',
        bankName: 'Axis Bank',
        accountNumber: '912345678901',
        ifscCode: 'UTIB0001234',
        upiId: 'pooja@axisbank',
        isVerified: true,
      },
    });

    // Vendor bought 1,000 coins (only purchased coins are withdrawable, since 5883dae)
    await Wallet.findOneAndUpdate(
      { ownerId: vendor._id },
      { $inc: { balance: 1000, purchasedPoints: 1000 } },
      { upsert: true }
    );

    const req = { user: { id: vendor._id.toString() }, body: { amount: 400 } };
    const res = makeRes();

    await requestWithdrawal(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const createdReq = res.json.mock.calls[0][0].data;
    expect(createdReq.amount).toBe(400);
    // Vendor has a UPI ID → paid out to UPI; bank details are still snapshotted for the record
    expect(createdReq.bankDetailsSnapshot.payoutMethod).toBe('UPI');
    expect(createdReq.bankDetailsSnapshot.upiId).toBe('pooja@axisbank');
    expect(createdReq.bankDetailsSnapshot.accountNumber).toBe('912345678901');
    expect(createdReq.bankDetailsSnapshot.accountHolderName).toBe('Pooja Sharma');

    const tx = await WalletTransaction.findOne({ referenceId: createdReq._id });
    expect(tx).not.toBeNull();
    expect(tx.description).toContain('pooja@axisbank');
  });

  describe('updateProfile - Shop Opening Hours & Timing Synchronization', () => {
    it('updates operatingHours and businessHours, and exposes them to User lookup', async () => {
      const vendor = await Vendor.create({
        zeebacId: 'ZBV-TIME1',
        storeName: 'Timing Test Store',
        ownerName: 'Timing Owner',
        phone: '9876543299',
        category: 'Electronics',
        shopType: 'Independent Store',
        cashbackRate: 5,
        status: 'Verified',
        operatingHours: 'Open Daily: 09:00 AM - 10:00 PM',
        businessHours: {
          openingTime: '09:00',
          closingTime: '22:00',
          workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        },
      });

      const updateReq = {
        user: { id: vendor._id.toString() },
        body: {
          operatingHours: '10:00 AM - 08:00 PM (Mon, Tue, Wed, Thu, Fri, Sat)',
          businessHours: {
            openingTime: '10:00',
            closingTime: '20:00',
            workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
          },
        },
      };
      const updateRes = makeRes();

      await updateProfile(updateReq, updateRes);

      expect(updateRes.status).toHaveBeenCalledWith(200);
      const updated = updateRes.json.mock.calls[0][0].data;
      expect(updated.operatingHours).toBe('10:00 AM - 08:00 PM (Mon, Tue, Wed, Thu, Fri, Sat)');
      expect(updated.businessHours.openingTime).toBe('10:00');
      expect(updated.businessHours.closingTime).toBe('20:00');
      expect(updated.businessHours.workingDays).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

      // Now verify User lookup returns both businessHours and operatingHours
      const userReq = {
        params: { query: vendor.zeebacId },
      };
      const userRes = makeRes();
      await lookupVendorById(userReq, userRes);

      expect(userRes.status).toHaveBeenCalledWith(200);
      const lookedUp = userRes.json.mock.calls[0][0].data;
      expect(lookedUp.operatingHours).toBe('10:00 AM - 08:00 PM (Mon, Tue, Wed, Thu, Fri, Sat)');
      expect(lookedUp.businessHours.openingTime).toBe('10:00');
      expect(lookedUp.businessHours.closingTime).toBe('20:00');
      expect(lookedUp.businessHours.workingDays).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
    });
  });
});

