import mongoose from 'mongoose';
import Vendor from '../models/Vendor.js';
import RewardConfig from '../models/RewardConfig.js';
import { creditWallet } from './wallet.util.js';
import { syncVendorCoinBalance } from './vendorCoinSync.util.js';
import logger from './logger.js';

// ─────────────────────────────────────────────────────────────
// Free onboarding coins for approved vendors.
// Credited to the wallet's `earnedCoins` bucket, which:
//   • is spent FIRST for customer cashback, and
//   • is NEVER withdrawable / convertible to cash.
// Granted exactly once per vendor (wallet idempotency key + Vendor flag).
// ─────────────────────────────────────────────────────────────

export const DEFAULT_WELCOME_COINS = 1000;

export const grantVendorWelcomeCoins = async (vendorOrId) => {
  const vendorId = vendorOrId?._id || vendorOrId;
  const vendor = await Vendor.findById(vendorId).select('zeebacId storeName welcomeCoinsGranted status').lean();
  if (!vendor || vendor.welcomeCoinsGranted) return 0;

  const config = await RewardConfig.findOne().select('vendorWelcomeCoins').lean();
  const amount = Number(config?.vendorWelcomeCoins ?? DEFAULT_WELCOME_COINS);

  const session = await mongoose.startSession();
  let granted = 0;
  try {
    await session.withTransaction(async () => {
      // Claim the flag first so concurrent calls cannot both grant
      const claim = await Vendor.updateOne(
        { _id: vendorId, welcomeCoinsGranted: { $ne: true } },
        { $set: { welcomeCoinsGranted: true, welcomeCoinsAmount: amount > 0 ? amount : 0, welcomeCoinsGrantedAt: new Date() } },
        { session }
      );
      if (!claim.modifiedCount || !(amount > 0)) return;
      await creditWallet({
        session,
        ownerId: vendorId,
        ownerType: 'Vendor',
        ownerZeebacId: vendor.zeebacId,
        amount,
        category: 'welcome_bonus',
        bucket: 'earnedCoins', // cashback-only coins — never withdrawable
        description: `Welcome bonus: ${amount} free Zeebac coins to give customer cashback (not convertible to cash)`,
        idempotencyKey: `VENDOR_WELCOME_COINS:${vendorId}`,
      });
      granted = amount;
    });
  } catch (err) {
    if (err?.code === 11000) return 0; // already granted (idempotency key)
    throw err;
  } finally {
    await session.endSession();
  }

  if (granted > 0) logger.info(`[WelcomeCoins] Granted ${granted} coins to vendor ${vendorId} (${vendor.storeName})`);
  return granted;
};

/** Approved vendors that never got the welcome coins (e.g. approved before this feature) get them now. */
export const ensureVendorWelcomeCoins = async (vendor) => {
  if (!vendor || vendor.welcomeCoinsGranted) return 0;
  if (vendor.status !== 'Verified' && vendor.applicationStatus !== 'APPROVED') return 0;
  try {
    return await grantVendorWelcomeCoins(vendor._id);
  } catch (err) {
    logger.error(`[WelcomeCoins] grant failed for vendor ${vendor._id}: ${err.message}`);
    return 0;
  } finally {
    await syncVendorCoinBalance({ vendorId: vendor._id });
  }
};
