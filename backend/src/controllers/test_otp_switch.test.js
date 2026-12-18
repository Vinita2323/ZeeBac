import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';

vi.mock('../config/firebase.admin.js', () => ({ firebaseInitialized: false, default: {} }));
vi.mock('../socket/socket.js', () => ({ getIO: () => null }));

const { default: User } = await import('../models/User.js');
const { default: OtpVerification } = await import('../models/OtpVerification.js');
const { verifyOtpOnly, customerLogin, sendOtp } = await import('./auth.controller.js');
const { isTestOtpEnabled, isTestOtp, TEST_OTP } = await import('../utils/testOtp.util.js');

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const res = () => {
  const r = { statusCode: 200 };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};

const ORIGINAL_ENV = { ...process.env };
beforeEach(() => {
  process.env.USE_DEFAULT_OTP = ORIGINAL_ENV.USE_DEFAULT_OTP;
  process.env.NODE_ENV = ORIGINAL_ENV.NODE_ENV;
});
afterEach(() => {
  process.env.USE_DEFAULT_OTP = ORIGINAL_ENV.USE_DEFAULT_OTP;
  process.env.NODE_ENV = ORIGINAL_ENV.NODE_ENV;
});

describe('Mock OTP 1234 works in every panel', () => {
  it('is honoured in production too — the flag alone decides', async () => {
    process.env.USE_DEFAULT_OTP = 'true';
    process.env.NODE_ENV = 'production';

    // Previously this combination silently ignored the flag, so 1234 came back
    // as "Invalid OTP" and three tries produced "Too many attempts".
    expect(isTestOtpEnabled()).toBe(true);
    expect(isTestOtp('1234')).toBe(true);
    await expect(verifyOtpOnly('9876500011', TEST_OTP, 'login', 'delivery_partner')).resolves.toBe(true);
  });

  it('accepts the test code for every role without an OTP ever being sent', async () => {
    process.env.USE_DEFAULT_OTP = 'true';
    for (const role of ['customer', 'vendor', 'delivery_partner', 'admin']) {
      await expect(verifyOtpOnly('9876500011', TEST_OTP, 'login', role)).resolves.toBe(true);
    }
  });

  it('never trips "too many attempts" while the test code is on', async () => {
    process.env.USE_DEFAULT_OTP = 'true';
    await OtpVerification.create({
      phone: '9876500011', otpHash: 'x', purpose: 'login', role: 'delivery_partner', attempts: 99,
    });
    await expect(verifyOtpOnly('9876500011', TEST_OTP, 'login', 'delivery_partner')).resolves.toBe(true);
  });

  it('tolerates whitespace around the typed code', async () => {
    process.env.USE_DEFAULT_OTP = 'true';
    await expect(verifyOtpOnly('9876500011', ' 1234 ', 'login', 'customer')).resolves.toBe(true);
  });

  it('signs a customer in end to end with 1234', async () => {
    process.env.USE_DEFAULT_OTP = 'true';
    await User.create({ zeebacId: 'ZBC-OTP1', name: 'Asha', phone: '9876500022', referralCode: 'ZEEBACOTP150' });

    const r = res();
    await customerLogin({ body: { phone: '9876500022', otp: '1234', flow: 'login' } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.accessToken).toBeDefined();
  });

  it('falls back to a real random OTP when the flag is off', async () => {
    process.env.USE_DEFAULT_OTP = 'false';
    expect(isTestOtpEnabled()).toBe(false);
    expect(isTestOtp('1234')).toBe(false);

    await User.create({ zeebacId: 'ZBC-OTP2', name: 'Real', phone: '9876500033', referralCode: 'ZEEBACREAL150' });
    const sent = res();
    await sendOtp({ body: { phone: '9876500033', purpose: 'login', role: 'customer' } }, sent);
    expect(sent.statusCode).toBe(200);

    // A stored hash exists and 1234 is not it.
    const record = await OtpVerification.findOne({ phone: '9876500033' });
    expect(record).toBeTruthy();
    await expect(verifyOtpOnly('9876500033', '1234', 'login', 'customer')).rejects.toThrow(/Invalid OTP/);
  });
});
