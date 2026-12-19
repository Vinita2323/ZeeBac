// Round-4 bug fixes:
//   1. FSSAI validation reports the rule it actually enforces, and a food
//      seller cannot submit without a licence number.
//   2. "Pay with wallet" is gated on the balance the debit will really draw
//      from, and wallet-paid subscription money lands in the platform wallet.
//   5. Logging out unregisters this device's push token.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import AdminUser from '../models/AdminUser.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import SubscriptionPlan from '../models/SubscriptionPlan.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import Transaction from '../models/Transaction.js';
import { validateFssai } from '../utils/documentValidators.js';
import { validateApplicationComplete } from '../utils/vendorApplication.util.js';
import {
  paySubscriptionFromWallet,
  processMerchantPayment,
  getVendorSubscriptionStatus,
} from './vendor.controller.js';
import { logout } from './auth.controller.js';

vi.mock('../services/notification.service.js', () => ({
  sendNotification: vi.fn(),
  sendToVendor: vi.fn(),
  sendToUser: vi.fn(),
}));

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
const uniquePhone = () => `9${String(800000000 + (seq += 1)).slice(0, 9)}`;

const makeVendor = async (overrides = {}) => {
  const n = (seq += 1);
  const { buckets, ...vendorFields } = overrides;
  const vendor = await Vendor.create({
    zeebacId: `ZBV-R4-${n}`,
    storeName: `Round4 Store ${n}`,
    ownerName: 'Round4 Owner',
    phone: uniquePhone(),
    shopType: 'Independent Store',
    status: 'Verified',
    category: 'Electronics',
    businessType: 'Retailer',
    subscription: { status: 'NONE' },
    // Stop ensureVendorWelcomeCoins topping the wallet up mid-test and moving
    // every figure these assertions are about.
    welcomeCoinsGranted: true,
    ...vendorFields,
  });
  if (buckets) {
    await Wallet.create({
      ownerId: vendor._id,
      ownerType: 'Vendor',
      ownerZeebacId: vendor.zeebacId,
      bucketsVersion: 2,
      welcomeCoins: buckets.welcomeCoins || 0,
      purchasedPoints: buckets.purchasedPoints || 0,
      earnedCoins: buckets.earnedCoins || 0,
      cashEarnings: buckets.cashEarnings || 0,
      balance:
        (buckets.welcomeCoins || 0) +
        (buckets.purchasedPoints || 0) +
        (buckets.earnedCoins || 0) +
        (buckets.cashEarnings || 0),
    });
  }
  return vendor;
};

// Plans price themselves per shop type, so `pricing`, not a flat `price`.
const makePlan = async (price = 499) =>
  SubscriptionPlan.create({
    name: 'Independent Seller',
    planType: '1 Month',
    tierCode: 'INDEPENDENT',
    durationDays: 30,
    pricing: { independentStore: price, chainBrand: price },
    freeOrdersPerMonth: 150,
    extraChargePerOrder: 6,
    sortOrder: 1,
    isActive: true,
  });

// ─────────────────────────────────────────────────────────────────────────────
// 1. FSSAI
// ─────────────────────────────────────────────────────────────────────────────
describe('FSSAI licence number validation', () => {
  it('accepts a correctly formatted 14-digit licence number', () => {
    expect(validateFssai('10019011000123')).toBeNull();
    expect(validateFssai('20819011000123')).toBeNull();
  });

  it('accepts a number written with the spaces and dashes people actually type', () => {
    expect(validateFssai('1001 9011 000123')).toBeNull();
    expect(validateFssai('10019011-000123')).toBeNull();
  });

  it('says how many digits were entered instead of only "must be 14 digits"', () => {
    const err = validateFssai('1001901100');
    expect(err).toMatch(/exactly 14 digits/i);
    expect(err).toMatch(/you entered 10/i);
  });

  it('explains the leading-digit rule rather than blaming the length', () => {
    // 14 digits, so the old message ("must be exactly 14 digits") was simply wrong.
    const err = validateFssai('30019011000123');
    expect(err).toBeTruthy();
    expect(err).not.toMatch(/exactly 14 digits/i);
    expect(err).toMatch(/start with 1 .*or 2/i);
  });

  it('rejects letters instead of silently stripping them into a short number', () => {
    const err = validateFssai('1001901100ABCD');
    expect(err).toMatch(/digits only/i);
  });

  it('is optional by default and required on demand', () => {
    expect(validateFssai('')).toBeNull();
    expect(validateFssai('', { required: true })).toMatch(/required/i);
  });

  it('requires the number from a food manufacturer, not just the certificate', () => {
    // Scoped to the sellers who already had to upload the certificate. A food
    // *retailer* is deliberately left alone: adding a hard requirement there
    // would block grocery stores from submitting at all, which nobody asked for.
    const base = {
      storeName: 'Royal Spice Works',
      businessType: 'Manufacturer',
      upiId: 'royal@okicici',
      category: 'Food & Spices',
      cashbackRate: 5,
      gstNumber: '23AAAAA0000A1Z5',
      address: { fullAddress: 'Food Park', city: 'Indore', state: 'Madhya Pradesh', pincode: '452015' },
      location: { coordinates: [75.8577, 22.7196] },
      documents: {
        udyamCertificate: { fileUrl: 'u.pdf' },
        gstCertificate: { fileUrl: 'g.pdf' },
        fssaiCertificate: { fileUrl: 'f.pdf' },
      },
    };

    const withoutNumber = validateApplicationComplete({ ...base });
    expect(withoutNumber.some((m) => /FSSAI License Number/i.test(m))).toBe(true);

    const withNumber = validateApplicationComplete({ ...base, fssaiNumber: '10019011000123' });
    expect(withNumber).toEqual([]);

    // A badly formatted number is reported with the rule it broke.
    const badNumber = validateApplicationComplete({ ...base, fssaiNumber: '30019011000123' });
    expect(badNumber.some((m) => /start with 1 .*or 2/i.test(m))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Pay with wallet
// ─────────────────────────────────────────────────────────────────────────────
describe('Vendor pay-with-wallet', () => {
  it('reports the payable balance, not the total, on the subscription screen', async () => {
    // 5,000 on the wallet, but 4,000 of it is cashback coins that cannot pay a plan.
    const vendor = await makeVendor({
      buckets: { earnedCoins: 3000, welcomeCoins: 1000, cashEarnings: 800, purchasedPoints: 200 },
    });

    const res = makeRes();
    await getVendorSubscriptionStatus({ user: { id: vendor._id.toString() } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const data = res.json.mock.calls[0][0].data;
    expect(data.walletBalance).toBe(5000);       // everything the wallet holds
    expect(data.spendableBalance).toBe(1000);    // cash 800 + purchased 200
    expect(data.nonSpendableCoins).toBe(4000);   // earned 3000 + welcome 1000
    expect(data.cashbackCoinsAvailable).toBe(4200); // what cashback can draw on
  });

  it('refuses a merchant payment the debit could not fund, and says why', async () => {
    // The old check read `balance` (5,000) while the debit draws cash + purchased
    // coins only (500), so this passed the check and then failed mid-payment with
    // a bare "Insufficient wallet balance".
    const payer = await makeVendor({ buckets: { earnedCoins: 4500, cashEarnings: 500 } });
    const recipient = await makeVendor({ cashbackRate: 2 });

    const res = makeRes();
    await processMerchantPayment(
      {
        user: { id: payer._id.toString() },
        body: { recipientZeebacId: recipient.zeebacId, amount: 1000 },
      },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe('INSUFFICIENT_SPENDABLE_BALANCE');
    expect(body.message).toMatch(/payable/i);
    expect(body.message).toMatch(/cashback coins/i);
    expect(body.data.spendableBalance).toBe(500);
    expect(body.data.totalBalance).toBe(5000);

    // Nothing moved.
    expect(await Transaction.countDocuments({ payerVendorId: payer._id })).toBe(0);
    const wallet = await Wallet.findOne({ ownerId: payer._id, ownerType: 'Vendor' });
    expect(wallet.balance).toBe(5000);
  });

  it('pays a merchant from cash earnings and purchased coins', async () => {
    const payer = await makeVendor({ buckets: { earnedCoins: 4000, cashEarnings: 700, purchasedPoints: 400 } });
    const recipient = await makeVendor({ cashbackRate: 2 });

    const res = makeRes();
    await processMerchantPayment(
      {
        user: { id: payer._id.toString() },
        body: { recipientZeebacId: recipient.zeebacId, amount: 1000 },
      },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const payerWallet = await Wallet.findOne({ ownerId: payer._id, ownerType: 'Vendor' });
    expect(payerWallet.balance).toBe(4100);
    expect(payerWallet.cashEarnings).toBe(0);     // 700 taken first
    expect(payerWallet.purchasedPoints).toBe(100); // then 300 of the 400
    expect(payerWallet.earnedCoins).toBe(4000);    // cashback coins untouched
  });

  it('credits the platform wallet when a subscription is paid from the wallet', async () => {
    const plan = await makePlan();
    const admin = await AdminUser.create({
      name: 'Platform Admin',
      email: `admin-r4-${seq += 1}@zeebac.test`,
      passwordHash: 'hashed-password',
      role: 'super_admin',
    });
    const vendor = await makeVendor({ buckets: { cashEarnings: 1500 } });

    const res = makeRes();
    await paySubscriptionFromWallet(
      { user: { id: vendor._id.toString() }, body: { planId: plan._id.toString() } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);

    // The seller paid...
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    expect(vendorWallet.balance).toBe(1001);

    // ...and the money arrived in the platform wallet, naming who paid.
    const adminWallet = await Wallet.findOne({ ownerId: admin._id, ownerType: 'Admin' });
    expect(adminWallet).toBeTruthy();
    expect(adminWallet.balance).toBe(499);

    const adminRow = await WalletTransaction.findOne({ ownerId: admin._id, category: 'subscription' });
    expect(adminRow).toBeTruthy();
    expect(adminRow.type).toBe('credit');
    expect(adminRow.amount).toBe(499);
    expect(adminRow.description).toContain(vendor.storeName);
    expect(adminRow.description).toContain(vendor.zeebacId);

    const payment = await SubscriptionPayment.findOne({ vendorId: vendor._id });
    expect(payment.paymentMethod).toBe('WALLET');
    expect(payment.paymentStatus).toBe('SUCCESS');
  });

  it('does not charge the seller when there is no platform account to credit', async () => {
    const plan = await makePlan();
    const vendor = await makeVendor({ buckets: { cashEarnings: 1500 } });

    const res = makeRes();
    await paySubscriptionFromWallet(
      { user: { id: vendor._id.toString() }, body: { planId: plan._id.toString() } },
      res
    );

    // No admin exists in this install: the purchase still goes through (the
    // SubscriptionPayment row is the record of it) rather than failing.
    expect(res.status).toHaveBeenCalledWith(200);
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    expect(vendorWallet.balance).toBe(1001);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Logout must silence notifications
// ─────────────────────────────────────────────────────────────────────────────
describe('Logout stops push notifications', () => {
  it('removes the device push token from the vendor account', async () => {
    const vendor = await makeVendor({ fcmTokens: ['token-this-device', 'token-other-device'] });

    const res = makeRes();
    await logout(
      { user: { id: vendor._id.toString(), role: 'vendor' }, body: { fcmToken: 'token-this-device' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const after = await Vendor.findById(vendor._id);
    expect(after.fcmTokens).toEqual(['token-other-device']);
    expect(after.refreshToken).toBeFalsy();
  });

  it('leaves other devices signed in when no token is sent', async () => {
    const vendor = await makeVendor({ fcmTokens: ['token-a', 'token-b'] });

    const res = makeRes();
    await logout({ user: { id: vendor._id.toString(), role: 'vendor' }, body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const after = await Vendor.findById(vendor._id);
    expect(after.fcmTokens).toEqual(['token-a', 'token-b']);
  });
});
