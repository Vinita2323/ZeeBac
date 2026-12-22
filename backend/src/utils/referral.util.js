import Referral from '../models/Referral.js';
import User from '../models/User.js';
import AdminUser from '../models/AdminUser.js';
import RewardConfig from '../models/RewardConfig.js';
import Transaction from '../models/Transaction.js';
import { creditWallet, debitWallet } from './wallet.util.js';
import logger from './logger.js';

// Store bills and counter payments: awards the bonus on the customer's first
// transaction. Must be called inside the same session as the transaction that just
// made the count go to 1, so the count read sees that transaction consistently.
// Cart orders are paid by referralOrderSweep.util.js once they can no longer be returned.
export const claimFirstPurchaseReferralBonus = async ({ session, customer }) => {
  if (!customer?.referredBy) return null;

  // The first transaction that meets the admin's minimum amount earns it. With
  // no minimum, that is simply the first transaction.
  const config = await RewardConfig.findOne().session(session || null);
  const min = Number(config?.referralMinOrderAmount || 0);
  const filter = { customerId: customer._id, ...(min > 0 ? { amount: { $gte: min } } : {}) };
  const qualifying = await Transaction.countDocuments(filter).session(session || null);
  if (qualifying !== 1) return null;
  if (min > 0) {
    // ...and it must be the one just recorded, not an older one.
    const latest = await Transaction.findOne({ customerId: customer._id }).sort({ createdAt: -1 }).select('amount').session(session || null);
    if (!(Number(latest?.amount) >= min)) return null;
  }

  return payReferralBonus({ session, customer });
};

/**
 * Record that `user` signed up with `referrerDoc`'s code, if the programme is
 * on and the referrer still has room under the admin's per-person limit.
 * Never throws: a referral problem must not fail a signup.
 */
export const recordReferralSignup = async ({ referrerDoc, referralCode, user }) => {
  if (!referrerDoc || !user) return null;
  try {
    const config = await RewardConfig.findOne();
    if (config?.referralEnabled === false) return null;
    const max = Number(config?.referralMaxPerReferrer || 0);
    if (max > 0) {
      const used = await Referral.countDocuments({ referrerId: referrerDoc._id, status: { $in: ['Signed Up', 'Converted'] } });
      if (used >= max) {
        logger.info(`[referral] ${referrerDoc._id} reached the limit of ${max} referrals; ${user.phone} not counted`);
        return null;
      }
    }
    return await Referral.create({
      referrerId: referrerDoc._id,
      referrerCode: referralCode,
      referrerName: referrerDoc.name,
      referredUserId: user._id,
      referredPhone: user.phone,
      status: 'Signed Up',
    });
  } catch (err) {
    logger.warn(`[referral] tracking error for ${user.phone}: ${err.message}`);
    return null;
  }
};

// Pays the bonus for inviting `customer`, at most once however many callers try.
// The caller decides that the customer has earned it.
//
// The referral amount is strictly debited from the Admin Platform Wallet
// and credited to the Referrer User Wallet, maintaining a balanced double-entry ledger.
export const payReferralBonus = async ({ session, customer }) => {
  // ── Pre-checks BEFORE touching any state ──
  // If anything required for a balanced payout is missing, skip the payout entirely
  // (referral stays 'Signed Up'), so we never credit a user without debiting the admin wallet.
  const pending = await Referral.findOne({ referredUserId: customer._id, status: 'Signed Up' }).session(session || null);
  if (!pending) return null;

  const referrer = await User.findById(pending.referrerId).select('zeebacId fcmTokens name').session(session || null);
  if (!referrer) {
    logger.error(`[Referral Payout] Referrer ${pending.referrerId} not found for referral ${pending._id}; payout skipped`);
    return null;
  }

  const adminUser = await AdminUser.findOne({ role: { $in: ['super_admin', 'admin'] } })
    .sort({ createdAt: 1 })
    .session(session || null);
  if (!adminUser) {
    logger.error(`[Referral Payout] No admin wallet owner found; payout for referral ${pending._id} skipped to keep ledger balanced`);
    return null;
  }

  const config = await RewardConfig.findOne().session(session || null);
  // The programme can be switched off by admin; nothing is paid while it is.
  if (config?.referralEnabled === false) return null;
  // Amounts come from the admin's current settings at the moment it is earned.
  const rewardAmount = Math.max(0, Number(config?.referralReward ?? 150));
  const refereeReward = Math.max(0, Number(config?.refereeReward || 0));

  // ── Atomic status claim: only ONE caller can move 'Signed Up' -> 'Converted' ──
  const referral = await Referral.findOneAndUpdate(
    { _id: pending._id, status: 'Signed Up', rewardStatus: { $ne: 'Credited' } },
    { $set: { status: 'Converted', rewardStatus: 'Credited', rewardCreditedAt: new Date(), rewardAmount, refereeRewardAmount: refereeReward } },
    { session: session || undefined, new: true }
  );
  if (!referral) return null; // another request already claimed it

  try {
    if (rewardAmount > 0) {
    // 1. Debit Admin Platform Wallet (errors propagate so the session aborts — no one-sided entries)
    await debitWallet({
      session,
      ownerId: adminUser._id,
      ownerType: 'Admin',
      amount: rewardAmount,
      category: 'referral_bonus',
      description: `Referral bonus payout to ${referrer.name || 'User'} for inviting ${customer.name || 'Customer'}`,
      referenceId: referral._id,
      referenceType: 'Referral',
      allowNegativeBalance: true,
    });

    // 2. Credit Referrer User Wallet (idempotency key = DB-level duplicate guard)
    await creditWallet({
      session,
      ownerId: referrer._id,
      ownerType: 'User',
      ownerZeebacId: referrer.zeebacId,
      amount: rewardAmount,
      category: 'referral_bonus',
      description: `Referral bonus for inviting ${customer.name || 'Customer'}`,
      referenceId: referral._id,
      referenceType: 'Referral',
      idempotencyKey: `referral_bonus_${referral._id}`,
    });
    }

    // 3. The referred friend's own bonus, also funded by the admin wallet.
    if (refereeReward > 0) {
      await debitWallet({
        session,
        ownerId: adminUser._id,
        ownerType: 'Admin',
        amount: refereeReward,
        category: 'referral_bonus',
        description: `Referral welcome bonus to ${customer.name || 'Customer'} (joined with ${referrer.name || 'a friend'}'s code)`,
        referenceId: referral._id,
        referenceType: 'Referral',
        allowNegativeBalance: true,
      });
      await creditWallet({
        session,
        ownerId: customer._id,
        ownerType: 'User',
        ownerZeebacId: customer.zeebacId,
        amount: refereeReward,
        category: 'referral_bonus',
        description: `Welcome bonus for joining with ${referrer.name || 'a friend'}'s referral code`,
        referenceId: referral._id,
        referenceType: 'Referral',
        idempotencyKey: `referee_bonus_${referral._id}`,
      });
    }
  } catch (err) {
    logger.error(`[Referral Payout] Payout failed for referral ${referral._id}: ${err.message}`);
    if (!session) {
      // No transaction to roll back (standalone Mongo fallback) — release the claim so it isn't marked paid.
      await Referral.updateOne(
        { _id: referral._id },
        { $set: { status: 'Signed Up', rewardStatus: 'Pending' }, $unset: { rewardCreditedAt: 1 } }
      ).catch(() => {});
    }
    throw err;
  }

  logger.info(`[Referral Payout] ₹${rewardAmount}: Admin ${adminUser._id} -> Referrer ${referrer._id} (referral ${referral._id})`);

  return {
    referralId: referral._id,
    referrerId: referrer._id,
    referrerFcmTokens: referrer.fcmTokens || [],
    rewardAmount,
    refereeReward,
    refereeId: customer._id,
    customerName: customer.name,
  };
};
