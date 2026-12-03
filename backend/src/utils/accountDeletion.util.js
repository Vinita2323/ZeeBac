// Self-service account deletion for customers (User) and riders (DeliveryPartner).
//
// Two modes, chosen by the account holder:
//   IMMEDIATE — personal data anonymised now. No recovery.
//   GRACE     — account deactivated now (status PENDING); logging in with OTP
//               before scheduledFor restores it. The sweep anonymises it after.
//
// Records are never hard-deleted: orders, ledgers, referrals and audit rows keep
// pointing at the same _id. Only personal data is wiped. The phone is replaced
// with a placeholder so the same number can sign up again as a new account.
import User from '../models/User.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import Order from '../models/Order.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import CashbackRequest from '../models/CashbackRequest.js';
import RewardConfig from '../models/RewardConfig.js';
import Referral from '../models/Referral.js';
import BnplInterest from '../models/BnplInterest.js';
import logger from './logger.js';

export const GRACE_PERIOD_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const FINISHED_ORDER_STATUSES = ['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const isDeletionActive = (account) =>
  ['PENDING', 'DELETED'].includes(account?.accountDeletion?.status);

// ─── Eligibility ────────────────────────────────────────────

/**
 * What stops this customer from deleting right now, and what they would lose.
 * blockers: [{ code, message }] — any blocker means deletion is refused.
 * forfeit: wallet balance too small to withdraw (below the minimum withdrawal).
 */
export const getCustomerDeletionEligibility = async (userId) => {
  const blockers = [];

  const activeOrders = await Order.countDocuments({
    customerId: userId,
    orderStatus: { $nin: FINISHED_ORDER_STATUSES },
  });
  if (activeOrders > 0) {
    blockers.push({
      code: 'ACTIVE_ORDERS',
      message: `You have ${activeOrders} order${activeOrders > 1 ? 's' : ''} in progress. Wait until ${activeOrders > 1 ? 'they are' : 'it is'} delivered or cancelled.`,
    });
  }

  const pendingWithdrawals = await WalletTransaction.countDocuments({
    ownerId: userId,
    ownerType: 'User',
    category: 'cashout',
    status: 'Pending',
  });
  if (pendingWithdrawals > 0) {
    blockers.push({
      code: 'PENDING_WITHDRAWAL',
      message: 'A withdrawal request is still being processed. You can delete your account once it is paid out.',
    });
  }

  const pendingCashback = await CashbackRequest.countDocuments({
    customerId: userId,
    status: { $in: ['Pending', 'Held'] },
  });
  if (pendingCashback > 0) {
    blockers.push({
      code: 'PENDING_CASHBACK',
      message: `You have ${pendingCashback} cashback request${pendingCashback > 1 ? 's' : ''} awaiting review. Wait for ${pendingCashback > 1 ? 'them' : 'it'} to be decided.`,
    });
  }

  const config = (await RewardConfig.findOne().lean()) || {};
  const minWithdrawal = Number(config.userMinWithdrawalAmount ?? 250);
  const wallet = await Wallet.findOne({ ownerId: userId, ownerType: 'User' }).lean();
  const balance = round2(wallet?.balance);

  let forfeitAmount = 0;
  if (balance >= minWithdrawal) {
    blockers.push({
      code: 'WALLET_BALANCE',
      message: `You have ₹${balance.toFixed(2)} in your wallet. Withdraw it before deleting your account.`,
    });
  } else if (balance > 0) {
    // Below the withdrawal minimum, so it can't be paid out — it's forfeited.
    forfeitAmount = balance;
  }

  return {
    canDelete: blockers.length === 0,
    blockers,
    walletBalance: balance,
    minWithdrawal,
    forfeitAmount,
    gracePeriodDays: GRACE_PERIOD_DAYS,
  };
};

export const getRiderDeletionEligibility = async (riderId) => {
  const blockers = [];
  const rider = await DeliveryPartner.findById(riderId).lean();
  if (!rider) return { canDelete: false, blockers: [{ code: 'NOT_FOUND', message: 'Account not found' }] };

  const activeOrders = await Order.countDocuments({
    'riderDetails.riderId': riderId,
    orderStatus: { $nin: FINISHED_ORDER_STATUSES },
  });
  if (rider.activeOrderId || activeOrders > 0) {
    blockers.push({
      code: 'ACTIVE_ORDERS',
      message: 'You have a delivery in progress. Complete it before deleting your account.',
    });
  }

  const cashInHand = round2(rider.cashInHand);
  if (cashInHand > 0) {
    blockers.push({
      code: 'CASH_IN_HAND',
      message: `You are holding ₹${cashInHand.toFixed(2)} of COD cash. Deposit it with admin first.`,
    });
  }

  const earnings = round2(rider.totalEarnings);
  if (earnings >= 1) {
    blockers.push({
      code: 'WALLET_BALANCE',
      message: `You have ₹${earnings.toFixed(2)} in earnings. Withdraw it before deleting your account.`,
    });
  }

  const pendingWithdrawal = (rider.earningsLedger || []).some(
    (e) => e.type === 'WITHDRAWAL' && e.status === 'PENDING'
  );
  if (pendingWithdrawal) {
    blockers.push({
      code: 'PENDING_WITHDRAWAL',
      message: 'A withdrawal request is still being processed. You can delete your account once it is paid out.',
    });
  }

  const pendingDeposit = (rider.cashDepositHistory || []).some((d) => d.status === 'PENDING');
  if (pendingDeposit) {
    blockers.push({
      code: 'PENDING_DEPOSIT',
      message: 'A cash deposit is awaiting admin verification. Wait for it to be confirmed.',
    });
  }

  const today = new Date().toISOString().slice(0, 10);
  const upcomingGigs = (rider.bookedGigs || []).filter(
    (g) => ['BOOKED', 'CHECKED_IN'].includes(g.status) && g.date >= today
  ).length;
  if (upcomingGigs > 0) {
    blockers.push({
      code: 'BOOKED_GIGS',
      message: `You have ${upcomingGigs} upcoming gig${upcomingGigs > 1 ? 's' : ''} booked. Cancel ${upcomingGigs > 1 ? 'them' : 'it'} first.`,
    });
  }

  return {
    canDelete: blockers.length === 0,
    blockers,
    walletBalance: earnings,
    forfeitAmount: earnings > 0 && earnings < 1 ? earnings : 0,
    gracePeriodDays: GRACE_PERIOD_DAYS,
  };
};

// ─── Anonymisation ──────────────────────────────────────────

const placeholderPhone = (id) => `deleted_${id}`;

export const anonymiseCustomer = async (user) => {
  const id = user._id;
  const originalPhone = user.phone;

  user.name = 'Deleted User';
  user.phone = placeholderPhone(id);
  user.email = undefined;
  user.profileImage = '';
  user.linkedAccounts = {};
  user.bankDetails = {};
  user.favoriteVendors = [];
  user.recentVendors = [];
  user.location = undefined;
  user.savedAddresses = [];
  user.referralCode = undefined; // stops anyone signing up with this code
  user.refreshToken = null;
  user.fcmTokens = [];
  user.security = { biometricEnabled: false, securityPin: null, biometricCredentialId: null };
  user.accountDeletion.status = 'DELETED';
  user.accountDeletion.deletedAt = new Date();
  await user.save();

  await Wallet.updateOne({ ownerId: id, ownerType: 'User' }, { $set: { isActive: false } });
  // Orders stay for accounting, without the customer's contact details.
  await Order.updateMany(
    { customerId: id },
    { $set: { customerName: 'Deleted User', customerPhone: 'deleted', deliveryAddress: '' } }
  );
  if (originalPhone) {
    await Referral.updateMany({ referredUserId: id }, { $set: { referredPhone: '' } }).catch(() => {});
  }
  await BnplInterest.deleteOne({ userId: id }).catch(() => {});

  logger.info(`[accountDeletion] Customer ${user.zeebacId} (${id}) anonymised`);
};

export const anonymiseRider = async (rider) => {
  const id = rider._id;

  rider.name = 'Deleted Rider';
  rider.phone = placeholderPhone(id);
  rider.email = undefined;
  rider.profileImage = '';
  rider.dateOfBirth = undefined;
  rider.gender = undefined;
  rider.address = {};
  rider.vehicleNo = undefined;
  rider.vehicleModel = undefined;
  rider.documents = {};
  rider.documentVerification = {};
  rider.bankDetails = {};
  rider.currentLocation = undefined;
  rider.fcmTokens = [];
  rider.securityPin = undefined;
  rider.isOnline = false;
  rider.status = 'OFFLINE';
  rider.accountDeletion.status = 'DELETED';
  rider.accountDeletion.deletedAt = new Date();
  await rider.save({ validateBeforeSave: false });

  // Past orders keep the rider _id for payouts, but not their phone number.
  await Order.updateMany({ 'riderDetails.riderId': id }, { $set: { 'riderDetails.phone': '', 'riderDetails.name': 'Deleted Rider' } });

  logger.info(`[accountDeletion] Rider ${rider.riderId} (${id}) anonymised`);
};

// ─── Request / restore ──────────────────────────────────────

/**
 * Applies a deletion request to a loaded User or DeliveryPartner document.
 * The caller has already checked eligibility and verified the OTP.
 */
export const applyDeletionRequest = async (account, { kind, mode, reason }) => {
  const now = new Date();
  account.accountDeletion = {
    status: 'PENDING',
    mode,
    reason: String(reason || '').slice(0, 500),
    requestedAt: now,
    scheduledFor: mode === 'GRACE' ? new Date(now.getTime() + GRACE_PERIOD_DAYS * DAY_MS) : now,
  };

  if (mode === 'IMMEDIATE') {
    return kind === 'rider' ? anonymiseRider(account) : anonymiseCustomer(account);
  }

  // GRACE: deactivate. Tokens die (protect rejects PENDING accounts), pushes stop.
  if (kind === 'rider') {
    account.isOnline = false;
    account.status = 'OFFLINE';
    account.fcmTokens = [];
    await account.save({ validateBeforeSave: false });
  } else {
    account.refreshToken = null;
    account.fcmTokens = [];
    await account.save();
  }
  logger.info(`[accountDeletion] ${kind} ${account._id} deactivated, anonymise after ${account.accountDeletion.scheduledFor.toISOString()}`);
};

/** Reverses a GRACE deletion. Returns false if the account isn't restorable. */
export const restoreAccount = async (account) => {
  const d = account.accountDeletion;
  if (d?.status !== 'PENDING' || !d.scheduledFor || d.scheduledFor <= new Date()) return false;
  account.accountDeletion = { status: 'NONE', mode: null, reason: '', restoredAt: new Date() };
  await account.save({ validateBeforeSave: false });
  logger.info(`[accountDeletion] Account ${account._id} restored during grace period`);
  return true;
};

// ─── Sweep ──────────────────────────────────────────────────

export const runDeletionSweep = async () => {
  const due = { 'accountDeletion.status': 'PENDING', 'accountDeletion.scheduledFor': { $lte: new Date() } };
  let count = 0;
  for (const user of await User.find(due)) {
    try { await anonymiseCustomer(user); count++; } catch (e) { logger.error(`[accountDeletion] customer ${user._id}: ${e.message}`); }
  }
  for (const rider of await DeliveryPartner.find(due)) {
    try { await anonymiseRider(rider); count++; } catch (e) { logger.error(`[accountDeletion] rider ${rider._id}: ${e.message}`); }
  }
  if (count) logger.info(`[accountDeletion] sweep anonymised ${count} account(s)`);
  return count;
};

let sweepTimer = null;
export const startAccountDeletionSweep = ({ intervalMs = 60 * 60 * 1000, firstRunDelayMs = 3 * 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const run = () => runDeletionSweep().catch((e) => logger.warn(`[accountDeletion] ${e.message}`));
  setTimeout(run, firstRunDelayMs).unref?.();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
  logger.info('[accountDeletion] hourly deletion sweep scheduled');
};
