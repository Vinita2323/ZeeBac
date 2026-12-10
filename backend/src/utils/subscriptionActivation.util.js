import mongoose from 'mongoose';
import Vendor from '../models/Vendor.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import { resolvePlanPrice, getNewVendorBonusDays } from './subscription.util.js';
import { applyPurchasedPlan, activateDueSubscriptions } from './subscriptionQueue.util.js';
import logger from './logger.js';

/**
 * Activates a vendor's subscription from a Razorpay payment, exactly once.
 *
 * Both the in-app callback (POST /vendor/subscription/verify-payment) and the
 * Razorpay webhook land here, so a vendor who pays and then closes the app
 * before the callback fires still gets their plan — and a vendor whose
 * callback AND webhook both arrive is not charged two plans.
 *
 * Idempotency has three independent guards, because any one of them can be
 * the first to see a repeat:
 *   1. The pending SubscriptionPayment row is claimed with a conditional
 *      update (`paymentStatus: { $ne: 'SUCCESS' }`) inside the transaction —
 *      the loser of a race gets no document back.
 *   2. When no pending row exists, a SUCCESS row for the same
 *      razorpayPaymentId short-circuits.
 *   3. applyPurchasedPlan refuses a paymentId already recorded on the vendor's
 *      current or queued subscriptions, returning mode 'DUPLICATE'.
 *
 * Callers must have already verified the payment with Razorpay (signature
 * and/or a fetched captured amount). This function trusts `verifiedAmount`.
 *
 * @returns {Promise<{duplicate: boolean, applied: object|null, planInfo: object|null,
 *                    bonusDays: number, vendor: object|null, reason?: string}>}
 */
export const activateSubscriptionFromPayment = async ({
  vendorId,
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature = null,
  verifiedAmount,
  planHint = null,
  source = 'CALLBACK',
}) => {
  const payment = razorpayOrderId
    ? await SubscriptionPayment.findOne({ razorpayOrderId })
    : null;

  const resolvedVendorId = vendorId || payment?.vendorId;
  if (!resolvedVendorId) {
    return { duplicate: false, applied: null, planInfo: null, bonusDays: 0, vendor: null, reason: 'VENDOR_UNKNOWN' };
  }

  const vendor = await Vendor.findById(resolvedVendorId);
  if (!vendor) {
    return { duplicate: false, applied: null, planInfo: null, bonusDays: 0, vendor: null, reason: 'VENDOR_NOT_FOUND' };
  }

  // Already activated by whichever path got here first.
  if (payment && payment.paymentStatus === 'SUCCESS') {
    return { duplicate: true, applied: null, planInfo: null, bonusDays: 0, vendor };
  }

  // The plan recorded when the order was created wins: a client cannot swap
  // to a dearer plan between creating the order and confirming payment.
  const targetPlan = (payment?.planId && String(payment.planId)) || planHint || payment?.planType || '1 Month';
  const planInfo = await resolvePlanPrice(targetPlan, vendor.shopType);
  if (payment?.planType) planInfo.planType = payment.planType;

  if (Math.abs(Number(verifiedAmount) - planInfo.price) > 1) {
    await SubscriptionPayment.findOneAndUpdate(
      { razorpayOrderId },
      { paymentStatus: 'FAILED', errorMessage: `Amount mismatch: expected ${planInfo.price}, received ${verifiedAmount}` }
    );
    return { duplicate: false, applied: null, planInfo, bonusDays: 0, vendor, reason: 'AMOUNT_MISMATCH' };
  }

  const successfulPayments = await SubscriptionPayment.countDocuments({
    vendorId: vendor._id,
    paymentStatus: 'SUCCESS',
  });
  const isNewUserBonusEligible =
    !vendor.hasUsedNewUserBonus &&
    successfulPayments === 0 &&
    (!vendor.subscription?.startDate || vendor.subscription?.status === 'NONE');
  const bonusDays = isNewUserBonusEligible ? await getNewVendorBonusDays() : 0;

  const baseAmount = Math.round((planInfo.price / 1.18) * 100) / 100;
  const gstAmount = Math.round((planInfo.price - baseAmount) * 100) / 100;

  // Promote any plan whose turn has already come, so this purchase queues
  // after the right one.
  await activateDueSubscriptions(vendor._id);

  let applied = null;
  let duplicate = false;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      applied = null;
      duplicate = false;
      const paidAt = new Date();
      const successFields = {
        paymentStatus: 'SUCCESS',
        baseAmount,
        gstAmount,
        gstPercent: 18,
        razorpayPaymentId,
        ...(razorpaySignature ? { razorpaySignature } : {}),
        bonusDaysApplied: bonusDays,
        paidAt,
        errorMessage: null,
      };

      let paymentDoc;
      if (payment) {
        // Guard 1: conditional claim.
        paymentDoc = await SubscriptionPayment.findOneAndUpdate(
          { _id: payment._id, paymentStatus: { $ne: 'SUCCESS' } },
          { $set: successFields },
          { new: true, session }
        );
        if (!paymentDoc) { duplicate = true; return; }
      } else {
        // Guard 2: a SUCCESS row for this payment id already exists.
        const already = await SubscriptionPayment.findOne({
          razorpayPaymentId,
          paymentStatus: 'SUCCESS',
        }).session(session);
        if (already) { duplicate = true; return; }

        [paymentDoc] = await SubscriptionPayment.create([{
          vendorId: vendor._id,
          planId: planInfo.planId,
          planType: planInfo.planType,
          shopType: vendor.shopType,
          amount: planInfo.price,
          paymentMethod: 'RAZORPAY',
          razorpayOrderId,
          transactionId: `SUB-RZP-${razorpayPaymentId}`,
          ...successFields,
        }], { session });
      }

      const fresh = await Vendor.findById(vendor._id).session(session);
      // Guard 3: this payment id is already on the vendor's plan or queue.
      applied = applyPurchasedPlan(fresh, {
        planInfo,
        bonusDays,
        paymentId: razorpayPaymentId,
        paymentRecordId: paymentDoc._id,
      });
      if (applied.mode === 'DUPLICATE') { duplicate = true; return; }

      fresh.hasUsedNewUserBonus = true;
      await fresh.save({ session });
      await SubscriptionPayment.updateOne(
        { _id: paymentDoc._id },
        { $set: { activationMode: applied.mode, planStartsAt: applied.startsAt, planExpiresAt: applied.expiresAt } },
        { session }
      );
      vendor.subscription = fresh.subscription;
      vendor.scheduledSubscriptions = fresh.scheduledSubscriptions;
    });
  } finally {
    await session.endSession();
  }

  if (duplicate) {
    logger.info(`[subscription] Payment ${razorpayPaymentId} already applied for vendor ${vendor._id} (via ${source})`);
    return { duplicate: true, applied: null, planInfo, bonusDays, vendor };
  }

  logger.info(
    `[subscription] Vendor ${vendor._id} subscription ${applied.mode.toLowerCase()} via Razorpay ${source} (${planInfo.planType}) with ${bonusDays} bonus days`
  );
  return { duplicate: false, applied, planInfo, bonusDays, vendor };
};

/** True when this Razorpay order was created for a vendor subscription. */
export const isSubscriptionOrder = async (razorpayOrderId) => {
  if (!razorpayOrderId) return false;
  return Boolean(await SubscriptionPayment.exists({ razorpayOrderId }));
};
