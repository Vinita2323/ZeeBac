import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';

vi.mock('../config/firebase.admin.js', () => ({ firebaseInitialized: false, default: {} }));
vi.mock('../socket/socket.js', () => ({ getIO: () => null }));

const { default: Wallet } = await import('../models/Wallet.js');
const { default: WalletTransaction } = await import('../models/WalletTransaction.js');
await import('../models/WithdrawalRequest.js'); // resolved lazily by the controller
const { getDashboardStats, getWalletStats } = await import('./admin.controller.js');

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const res = () => {
  const r = { statusCode: 200 };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};

const OWNER = '507f1f77bcf86cd799439011';
const WALLET = '507f1f77bcf86cd799439099';
const fee = (amount, category) => WalletTransaction.create({
  walletId: WALLET, balanceAfter: 0,
  ownerId: OWNER, ownerType: 'Vendor', type: category.endsWith('reversal') ? 'credit' : 'debit',
  amount, category, description: 'Extra order charge', status: 'Success',
});

describe('Extra-order fees count as platform revenue', () => {
  it('nets reversals off and splits GST the same way as other platform charges', async () => {
    await fee(100, 'extra_order_fee');
    await fee(100, 'extra_order_fee');
    await fee(100, 'extra_order_fee');
    await fee(100, 'extra_order_fee_reversal'); // one order was returned

    const r = res();
    await getDashboardStats({ query: {} }, r);
    const d = r.body.data;

    expect(d.extraOrderFeesCharged).toBe(300);
    expect(d.extraOrderFeesReversed).toBe(100);
    expect(d.totalExtraOrderFees).toBe(200);
    expect(d.totalExtraOrderFeeCount).toBe(2);

    // GST-inclusive, as withdrawal fees and subscriptions are.
    expect(d.extraOrderFeeBase).toBeCloseTo(169.49, 2);
    expect(d.extraOrderFeeGST).toBeCloseTo(30.51, 2);
  });

  it('includes them in gross income, net revenue and total GST', async () => {
    await fee(118, 'extra_order_fee');

    const r = res();
    await getDashboardStats({ query: {} }, r);
    const d = r.body.data;

    expect(d.totalGrossPlatformIncome).toBeCloseTo(118, 2);
    expect(d.totalGSTCollected).toBeCloseTo(18, 2);
    expect(d.totalNetPlatformRevenue).toBeCloseTo(100, 2);
  });

  it('reports zero, not undefined, when nothing has been charged', async () => {
    const r = res();
    await getDashboardStats({ query: {} }, r);
    expect(r.body.data.totalExtraOrderFees).toBe(0);
    expect(r.body.data.extraOrderFeeGST).toBe(0);
  });
});

describe('Admin wallet separates real money from cashback coins', () => {
  const wallet = (fields) => Wallet.create({
    ownerId: fields.ownerId, ownerType: 'Vendor', ownerZeebacId: fields.zid,
    balance: (fields.cashEarnings || 0) + (fields.purchasedPoints || 0) + (fields.earnedCoins || 0) + (fields.welcomeCoins || 0),
    cashEarnings: fields.cashEarnings || 0,
    purchasedPoints: fields.purchasedPoints || 0,
    earnedCoins: fields.earnedCoins || 0,
    welcomeCoins: fields.welcomeCoins || 0,
    bucketsVersion: fields.bucketsVersion ?? 1,
  });

  it('counts withdrawable money and non-withdrawable coins apart', async () => {
    await wallet({ ownerId: '507f1f77bcf86cd799439021', zid: 'V1', cashEarnings: 1000, purchasedPoints: 500, earnedCoins: 300, welcomeCoins: 200 });
    await wallet({ ownerId: '507f1f77bcf86cd799439022', zid: 'V2', cashEarnings: 250, earnedCoins: 100 });

    const r = res();
    await getWalletStats({}, r);
    const d = r.body.data;

    expect(d.cashEarnings).toBe(1250);
    expect(d.purchasedPoints).toBe(500);
    expect(d.totalRealMoney).toBe(1750);

    expect(d.earnedCoins).toBe(400);
    expect(d.welcomeCoins).toBe(200);
    expect(d.totalCoins).toBe(600);

    // The old single figure added the two together and labelled it rupees.
    expect(d.totalFloat).toBe(2350);
    expect(d.totalRealMoney + d.totalCoins).toBe(d.totalFloat);
  });

  it('reports legacy wallets separately instead of guessing their split', async () => {
    await wallet({ ownerId: '507f1f77bcf86cd799439023', zid: 'V3', cashEarnings: 100, bucketsVersion: 1 });
    await Wallet.create({
      ownerId: '507f1f77bcf86cd799439024', ownerType: 'Vendor', ownerZeebacId: 'V4',
      balance: 900, bucketsVersion: 0,
    });

    const r = res();
    await getWalletStats({}, r);
    const d = r.body.data;

    expect(d.unmigratedWallets).toBe(1);
    expect(d.unmigratedBalance).toBe(900);
    expect(d.totalRealMoney).toBe(100); // the legacy 900 is not silently counted as money
  });
});
