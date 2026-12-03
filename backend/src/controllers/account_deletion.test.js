import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import Wallet from '../models/Wallet.js';
import Order from '../models/Order.js';
import RewardConfig from '../models/RewardConfig.js';
import { deleteCustomerAccount, getCustomerDeletionStatus, deleteRiderAccount } from './accountDeletion.controller.js';
import { customerLogin } from './auth.controller.js';
import { deliveryLogin } from './delivery.controller.js';
import { protect } from '../middlewares/auth.middleware.js';
import { runDeletionSweep } from '../utils/accountDeletion.util.js';
import { generateAccessToken } from '../utils/token.utils.js';

process.env.USE_DEFAULT_OTP = 'true';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const res = () => {
  const r = { statusCode: 200, body: null, cookie: () => r, clearCookie: () => r };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};
const PHONE = '9000022222';
const makeUser = () => User.create({
  zeebacId: 'ZBC-DEL1', name: 'Asha', phone: PHONE, email: 'a@test.com', role: 'customer', referralCode: 'ZEEBACASHA150',
  savedAddresses: [], fcmTokens: ['tok'],
});
const makeWallet = (user, balance) => Wallet.create({ ownerId: user._id, ownerType: 'User', ownerZeebacId: user.zeebacId, balance });
const insertOrder = (over) => Order.collection.insertOne({
  orderId: `DEL-${Math.random()}`, customerName: 'Asha', customerPhone: PHONE, items: [], itemTotal: 100, totalAmount: 100,
  finalPayableAmount: 100, fulfillmentType: 'delivery', paymentMethod: 'CASH', paymentStatus: 'PENDING', orderStatus: 'PLACED',
  createdAt: new Date(), ...over,
});
const del = async (user, body) => {
  const r = res();
  await deleteCustomerAccount({ user: { id: user._id }, body: { otp: '1234', ...body } }, r);
  return r;
};

describe('Customer account deletion', () => {
  it('is blocked while an order is in progress or the balance can be withdrawn', async () => {
    const u = await makeUser();
    await insertOrder({ customerId: u._id });
    await makeWallet(u, 500);
    const r = res();
    await getCustomerDeletionStatus({ user: { id: u._id } }, r);
    expect(r.body.data.canDelete).toBe(false);
    expect(r.body.data.blockers.map((b) => b.code)).toEqual(expect.arrayContaining(['ACTIVE_ORDERS', 'WALLET_BALANCE']));
    expect((await del(u, { mode: 'IMMEDIATE' })).statusCode).toBe(409);
    expect((await User.findById(u._id)).accountDeletion.status).toBe('NONE');
  });

  it('a balance below the minimum withdrawal must be acknowledged as forfeited', async () => {
    await RewardConfig.create({ userMinWithdrawalAmount: 250 });
    const u = await makeUser();
    await makeWallet(u, 40);
    expect((await del(u, { mode: 'IMMEDIATE' })).body.code).toBe('FORFEIT_NOT_ACKNOWLEDGED');
    expect((await del(u, { mode: 'IMMEDIATE', acknowledgeForfeit: true })).statusCode).toBe(200);
  });

  it('IMMEDIATE anonymises personal data and frees the phone number', async () => {
    const u = await makeUser();
    await insertOrder({ customerId: u._id, orderStatus: 'DELIVERED', deliveryAddress: '12 MG Road' });
    expect((await del(u, { mode: 'IMMEDIATE' })).statusCode).toBe(200);

    const after = await User.findById(u._id);
    expect(after.accountDeletion.status).toBe('DELETED');
    expect(after).toMatchObject({ name: 'Deleted User', phone: `deleted_${u._id}` });
    expect(after.email).toBeUndefined();
    expect(after.referralCode).toBeUndefined();
    expect(after.fcmTokens).toHaveLength(0);
    const order = await Order.findOne({ customerId: u._id }).lean();
    expect(order).toMatchObject({ customerName: 'Deleted User', customerPhone: 'deleted', deliveryAddress: '' });

    // Same number signs up as a brand-new account
    const r = res();
    await customerLogin({ body: { phone: PHONE, otp: '1234' } }, r);
    expect(r.body.isNewUser).toBe(true);
    expect(String(r.body.user._id)).not.toBe(String(u._id));
  });

  it('GRACE deactivates, blocks existing tokens, and OTP login restores', async () => {
    const u = await makeUser();
    const token = generateAccessToken({ id: u._id, role: 'customer' });
    expect((await del(u, { mode: 'GRACE' })).statusCode).toBe(200);

    const after = await User.findById(u._id);
    expect(after.accountDeletion.status).toBe('PENDING');
    expect(after.phone).toBe(PHONE); // personal data kept during the grace period
    expect(after.accountDeletion.scheduledFor.getTime()).toBeGreaterThan(Date.now() + 29 * 86400000);

    const pr = res();
    let nextCalled = false;
    await protect({ headers: { authorization: `Bearer ${token}` } }, pr, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(pr.body.code).toBe('ACCOUNT_DELETED');

    const ask = res();
    await customerLogin({ body: { phone: PHONE, otp: '1234' } }, ask);
    expect(ask.body.code).toBe('ACCOUNT_PENDING_DELETION');

    const ok = res();
    await customerLogin({ body: { phone: PHONE, otp: '1234', restoreAccount: true } }, ok);
    expect(ok.statusCode).toBe(200);
    expect(String(ok.body.user._id)).toBe(String(u._id));
    expect((await User.findById(u._id)).accountDeletion.status).toBe('NONE');
  });

  it('the sweep anonymises accounts whose grace period has ended', async () => {
    const u = await makeUser();
    await del(u, { mode: 'GRACE' });
    await User.updateOne({ _id: u._id }, { 'accountDeletion.scheduledFor': new Date(Date.now() - 1000) });
    expect(await runDeletionSweep()).toBe(1);
    expect((await User.findById(u._id)).accountDeletion.status).toBe('DELETED');
  });

  it('rejects a missing OTP or mode', async () => {
    const u = await makeUser();
    expect((await del(u, { mode: 'SOON' })).statusCode).toBe(400);
    expect((await del(u, { mode: 'IMMEDIATE', otp: '' })).statusCode).toBe(400);
  });
});

describe('Rider account deletion', () => {
  const RPHONE = '9988770000';
  const makeRider = (over = {}) => DeliveryPartner.create({
    riderId: 'DLV-DEL-1', name: 'Ramesh', phone: RPHONE, applicationStatus: 'APPROVED', vehicleNo: 'MH12AB1234', ...over,
  });
  const delRider = async (rider, body) => {
    const r = res();
    await deleteRiderAccount({ user: { id: rider._id }, body: { otp: '1234', ...body } }, r);
    return r;
  };

  it('is blocked by cash in hand or unwithdrawn earnings', async () => {
    const rider = await makeRider({ cashInHand: 300, totalEarnings: 800 });
    const r = await delRider(rider, { mode: 'IMMEDIATE' });
    expect(r.statusCode).toBe(409);
    expect(r.body.data.blockers.map((b) => b.code)).toEqual(expect.arrayContaining(['CASH_IN_HAND', 'WALLET_BALANCE']));
  });

  it('IMMEDIATE wipes KYC data and frees the phone', async () => {
    const rider = await makeRider();
    expect((await delRider(rider, { mode: 'IMMEDIATE' })).statusCode).toBe(200);
    const after = await DeliveryPartner.findById(rider._id);
    expect(after).toMatchObject({ name: 'Deleted Rider', phone: `deleted_${rider._id}`, isOnline: false });
    expect(after.vehicleNo).toBeUndefined();
    const r = res();
    await deliveryLogin({ body: { phone: RPHONE } }, r);
    expect(r.statusCode).toBe(404);
  });

  it('GRACE login asks to restore and restoring needs an OTP', async () => {
    const rider = await makeRider();
    await delRider(rider, { mode: 'GRACE' });

    const ask = res();
    await deliveryLogin({ body: { phone: RPHONE } }, ask);
    expect(ask.body.code).toBe('ACCOUNT_PENDING_DELETION');

    const bad = res();
    await deliveryLogin({ body: { phone: RPHONE, restoreAccount: true, otp: '0000' } }, bad);
    expect(bad.statusCode).toBe(400);

    const ok = res();
    await deliveryLogin({ body: { phone: RPHONE, restoreAccount: true, otp: '1234' } }, ok);
    expect(ok.statusCode).toBe(200);
    expect((await DeliveryPartner.findById(rider._id)).accountDeletion.status).toBe('NONE');
  });
});
