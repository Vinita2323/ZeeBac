import mongoose from 'mongoose';
import logger from './logger.js';

// ─────────────────────────────────────────────────────────────
// Keeps Vendor.cashbackCoins in sync with the vendor wallet's cashback coins
// (earned + purchased). Customer store discovery is a Vendor query, so this
// denormalised number is what lets us hide stores that ran out of coins.
// Imported by wallet.util.js — must not import wallet.util.js (circular).
// ─────────────────────────────────────────────────────────────

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const cashbackCoinsOf = (wallet) => {
  if (!wallet) return 0;
  const bucketed = Number(wallet.bucketsVersion) >= 1;
  // Every bucket that can fund customer cashback, welcome coins included.
  return bucketed
    ? r2((wallet.welcomeCoins || 0) + (wallet.earnedCoins || 0) + (wallet.purchasedPoints || 0))
    : r2(Math.max(0, wallet.balance || 0));
};

export const syncVendorCoinBalance = async ({ vendorId, wallet, session = null }) => {
  try {
    const Vendor = mongoose.models.Vendor;
    if (!Vendor || !vendorId) return;
    let w = wallet;
    if (!w) {
      const Wallet = mongoose.models.Wallet;
      w = await Wallet.findOne({ ownerId: vendorId, ownerType: { $in: ['Vendor', 'vendor', 'VENDOR'] } }).session(session || null).lean();
    }
    await Vendor.updateOne({ _id: vendorId }, { $set: { cashbackCoins: cashbackCoinsOf(w) } }, { session: session || undefined });
  } catch (err) {
    // Never break a money flow because of the visibility cache
    logger.warn(`[vendorCoinSync] could not sync vendor ${vendorId}: ${err.message}`);
  }
};

// ── Admin switch: hide stores whose cashback coins hit 0 (cached, refreshed in background) ──
let zeroCoinGate = { enabled: false, loadedAt: 0 };
const GATE_TTL_MS = 60 * 1000;

export const refreshZeroCoinGate = async () => {
  try {
    const RewardConfig = mongoose.models.RewardConfig;
    if (!RewardConfig) return zeroCoinGate.enabled;
    const cfg = await RewardConfig.findOne().select('deactivateStoreOnZeroCoins').lean();
    zeroCoinGate = { enabled: Boolean(cfg?.deactivateStoreOnZeroCoins), loadedAt: Date.now() };
  } catch (err) {
    logger.warn(`[vendorCoinSync] could not load zero-coin setting: ${err.message}`);
  }
  return zeroCoinGate.enabled;
};

/** Synchronous read for query builders; kicks off a background refresh when stale. */
export const isZeroCoinGateEnabled = () => {
  if (Date.now() - zeroCoinGate.loadedAt > GATE_TTL_MS) refreshZeroCoinGate();
  return zeroCoinGate.enabled;
};

export const setZeroCoinGate = (enabled) => {
  zeroCoinGate = { enabled: Boolean(enabled), loadedAt: Date.now() };
};
