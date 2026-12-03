import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Wallet from '../models/Wallet.js';
import RewardConfig from '../models/RewardConfig.js';
import { grantVendorWelcomeCoins } from './vendorWelcomeCoins.util.js';
import { debitVendorCashbackCoins, getVendorCoinSummary } from './wallet.util.js';
import { setZeroCoinGate } from './vendorCoinSync.util.js';
import { getStoreVisibilityQuery } from './subscription.util.js';
import { getVendorIssuanceCapacity } from './cashbackSettlement.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => { await clearCollections(); setZeroCoinGate(false); });

let seq = 0;
const makeVendor = async () => {
  seq += 1;
  const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const v = await Vendor.create({
    zeebacId: `ZBV-W${seq}`, ownerName: 'Owner', storeName: `Coin Store ${seq}`, phone: `93000000${seq}`,
    status: 'Verified', applicationStatus: 'APPROVED', businessType: 'Retailer',
    subscription: { status: 'ACTIVE', expiresAt: future },
  });
  await Wallet.create({ ownerId: v._id, ownerType: 'Vendor', ownerZeebacId: v.zeebacId, balance: 0, earnedCoins: 0, purchasedPoints: 0, cashEarnings: 0, bucketsVersion: 1 });
  return v;
};

describe('Vendor welcome coins & zero-coin store deactivation', () => {
  it('grants 1000 cashback-only coins exactly once, never withdrawable', async () => {
    const v = await makeVendor();
    expect(await grantVendorWelcomeCoins(v._id)).toBe(1000);
    expect(await grantVendorWelcomeCoins(v._id)).toBe(0); // second call does nothing

    const w = await Wallet.findOne({ ownerId: v._id }).lean();
    const coins = getVendorCoinSummary(w);
    expect(coins.cashbackCoinsAvailable).toBe(1000);
    expect(coins.withdrawable).toBe(0); // free coins can never become cash
    expect((await Vendor.findById(v._id).lean()).cashbackCoins).toBe(1000);
  });

  it('uses the admin-configured amount', async () => {
    await RewardConfig.create({ vendorWelcomeCoins: 500 });
    const v = await makeVendor();
    expect(await grantVendorWelcomeCoins(v._id)).toBe(500);
  });

  it('cashback limit follows the coin balance; store hides at 0 coins only when admin switch is ON', async () => {
    const v = await makeVendor();
    await grantVendorWelcomeCoins(v._id);
    expect(getVendorIssuanceCapacity(await Vendor.findById(v._id).lean()).remainingCapacity).toBe(1000);

    // Spend all 1000 coins on cashback
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await debitVendorCashbackCoins({ session, vendorId: v._id, amount: 1000, description: 'Cashback' });
    });
    await session.endSession();
    const after = await Vendor.findById(v._id).lean();
    expect(after.cashbackCoins).toBe(0);
    expect(getVendorIssuanceCapacity(after).canIssueCashback).toBe(false);

    // Switch OFF → still visible
    setZeroCoinGate(false);
    expect(await Vendor.countDocuments(getStoreVisibilityQuery({ _id: v._id }))).toBe(1);
    // Switch ON → hidden
    setZeroCoinGate(true);
    expect(await Vendor.countDocuments(getStoreVisibilityQuery({ _id: v._id }))).toBe(0);

    // A store whose balance was never synced (older data) is not hidden by mistake
    await Vendor.updateOne({ _id: v._id }, { $unset: { cashbackCoins: 1 } });
    expect(await Vendor.countDocuments(getStoreVisibilityQuery({ _id: v._id }))).toBe(1);
  });
});
