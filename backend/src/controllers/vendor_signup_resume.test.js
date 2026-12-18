import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import OtpVerification from '../models/OtpVerification.js';
import bcrypt from 'bcryptjs';
import { vendorRegister } from './signup.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  await clearCollections();
  vi.restoreAllMocks();
});

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  res.cookie = vi.fn().mockReturnValue(res);
  return res;
};

// The real OTP row, so vendorRegister's verifyOtpOnly succeeds the same way it
// does in production rather than being stubbed past.
const seedOtp = async (phone, otp = '1234') => {
  // Only ever one live code per number, as sending a fresh OTP does.
  await OtpVerification.deleteMany({ phone });
  await OtpVerification.create({
    phone,
    otpHash: await bcrypt.hash(otp, 10),
    purpose: 'signup',
    role: 'vendor',
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
};

const body = (phone, over = {}) => ({
  phone,
  otp: '1234',
  name: 'Seller Shyam',
  email: 'shyam@example.com',
  businessType: 'Retailer',
  retailerSubtype: 'independent_store',
  ...over,
});

const PHONE = '9109599487';

describe('A merchant who abandoned onboarding can finish it', () => {
  it('hands back the existing DRAFT instead of refusing the number', async () => {
    const res1 = makeRes();
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, res1);
    expect(res1.status).toHaveBeenCalledWith(201);
    const created = res1.json.mock.calls[0][0];
    expect(created.resumed).toBe(false);

    // He drops out here. Later he comes back through signup again.
    const res2 = makeRes();
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, res2);

    expect(res2.status).toHaveBeenCalledWith(200);
    const resumed = res2.json.mock.calls[0][0];
    expect(resumed.success).toBe(true);
    expect(resumed.resumed).toBe(true);
    expect(resumed.accessToken).toBeTruthy();
    // Same account, not a second one.
    expect(resumed.vendor.zeebacId).toBe(created.vendor.zeebacId);
    expect(await Vendor.countDocuments({ phone: PHONE })).toBe(1);
  });

  it('does not blank out details the draft already holds', async () => {
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, makeRes());

    // He had got as far as the business step before dropping out.
    await Vendor.updateOne(
      { phone: PHONE },
      { $set: { storeName: 'Shyam Kirana', category: 'Electronics', 'address.city': 'Lucknow' } }
    );

    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE, { email: '' }) }, makeRes());

    const v = await Vendor.findOne({ phone: PHONE });
    expect(v.storeName).toBe('Shyam Kirana');
    expect(v.category).toBe('Electronics');
    expect(v.address.city).toBe('Lucknow');
    // An empty email on the retry must not wipe the one already stored.
    expect(v.email).toBe('shyam@example.com');
  });

  it('still refuses to overwrite an account that is past DRAFT', async () => {
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, makeRes());
    await Vendor.updateOne({ phone: PHONE }, { $set: { applicationStatus: 'PENDING_REVIEW', storeName: 'Real Store' } });

    const res = makeRes();
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE, { name: 'Someone Else' }) }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    const out = res.json.mock.calls[0][0];
    expect(out.code).toBe('VENDOR_EXISTS');
    expect(out.applicationStatus).toBe('PENDING_REVIEW');

    const v = await Vendor.findOne({ phone: PHONE });
    expect(v.ownerName).toBe('Seller Shyam');
    expect(v.storeName).toBe('Real Store');
  });

  it('blocks a suspended merchant rather than resuming them', async () => {
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, makeRes());
    await Vendor.updateOne({ phone: PHONE }, { $set: { status: 'Suspended' } });

    const res = makeRes();
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('VENDOR_SUSPENDED');
  });

  it('requires a valid OTP before resuming, so the draft is not a back door', async () => {
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, makeRes());

    // With the platform-wide mock OTP on, 1234 is accepted everywhere by
    // design. Turn it off so this asserts the real verification path.
    const previous = process.env.USE_DEFAULT_OTP;
    process.env.USE_DEFAULT_OTP = 'false';

    const res = makeRes();
    await seedOtp(PHONE, '9999');
    await vendorRegister({ body: body(PHONE, { otp: '1234' }) }, res);

    process.env.USE_DEFAULT_OTP = previous;

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].success).toBe(false);
  });

  it('matches the lowercase "Draft" spelling the enum also allows', async () => {
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, makeRes());
    await Vendor.updateOne({ phone: PHONE }, { $set: { applicationStatus: 'Draft' } });

    const res = makeRes();
    await seedOtp(PHONE);
    await vendorRegister({ body: body(PHONE) }, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].resumed).toBe(true);
  });
});
