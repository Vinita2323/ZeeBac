/**
 * Reminders for refunds the store owes in person.
 *
 * When a customer paid the store directly (its own UPI, or cash at the counter),
 * ZeeBac never held the money, so the store refunds it itself and records it
 * (recordSellerDirectRefund). Until it does, this sweep reminds the store once a
 * day, from the moment the item is back with them. From the third reminder on,
 * admins are told as well so they can chase it.
 */
import ReturnRequest from '../models/ReturnRequest.js';
import Vendor from '../models/Vendor.js';
import { sendNotification } from '../services/notification.service.js';
import { notifyAdmins } from './adminNotification.js';
import logger from './logger.js';

export const SELLER_REFUND_REMINDER_EVERY_MS = 24 * 60 * 60 * 1000;
export const ESCALATE_TO_ADMIN_AFTER = 3;

/** The item is back with the store, and the store has not refunded it yet. */
export const SELLER_REFUND_OWED_QUERY = {
  'refund.method': 'SELLER_DIRECT',
  'refund.status': 'PENDING',
  status: { $in: ['PICKED_UP', 'HANDED_TO_SELLER', 'QUALITY_CHECKED'] },
};

/** Sends every reminder that has become due. Returns how many were sent. */
export const runSellerRefundReminderSweep = async (now = new Date()) => {
  const dueBefore = new Date(now.getTime() - SELLER_REFUND_REMINDER_EVERY_MS);
  const owed = await ReturnRequest.find({
    ...SELLER_REFUND_OWED_QUERY,
    $or: [
      { 'sellerRefundReminder.lastAt': { $lte: dueBefore } },
      // Never reminded yet: the first one goes a day after the item came back.
      { 'sellerRefundReminder.lastAt': null, 'pickup.handedOverAt': { $lte: dueBefore } },
      { 'sellerRefundReminder.lastAt': null, 'pickup.handedOverAt': null, updatedAt: { $lte: dueBefore } },
    ],
  }).limit(500);

  let sent = 0;
  for (const doc of owed) {
    try {
      // Claim this reminder first, so two sweeps can never send it twice.
      const claimed = await ReturnRequest.findOneAndUpdate(
        { _id: doc._id, 'sellerRefundReminder.lastAt': doc.sellerRefundReminder?.lastAt ?? null },
        { $set: { 'sellerRefundReminder.lastAt': now }, $inc: { 'sellerRefundReminder.count': 1 } },
        { new: true }
      );
      if (!claimed) continue;
      const count = claimed.sellerRefundReminder.count;
      const amount = Math.round(Number(claimed.refund?.totalAmount || 0) * 100) / 100;
      const payTo =
        claimed.payoutDestination?.type === 'UPI'
          ? ` to UPI ${claimed.payoutDestination.upiId}`
          : claimed.payoutDestination?.type === 'BANK'
            ? ` to A/c ${claimed.payoutDestination.accountNumber} (IFSC ${claimed.payoutDestination.ifscCode})`
            : '';

      const vendor = await Vendor.findById(claimed.vendorId).select('fcmTokens').lean();
      await sendNotification({
        recipientId: claimed.vendorId,
        recipientType: 'vendor',
        fcmTokens: vendor?.fcmTokens || [],
        type: 'RETURN_REFUND_DUE',
        icon: 'currency_rupee',
        title: `⏰ Refund pending — return ${claimed.returnId}`,
        message:
          `Your customer is still waiting for ₹${amount} for return ${claimed.returnId} (order #${claimed.orderCode}).` +
          ` Refund them${payTo} and record it on your Returns page.`,
        referenceId: claimed._id,
        referenceType: 'ReturnRequest',
        url: '/vendor/returns',
        data: { returnId: String(claimed.returnId), orderId: String(claimed.orderCode), recipientType: 'vendor', reminder: String(count) },
      });

      if (count >= ESCALATE_TO_ADMIN_AFTER) {
        await notifyAdmins(
          'RETURN_REFUND_DUE',
          '⚠️ Store has not refunded a return',
          `${claimed.storeName || 'The store'} still owes ₹${amount} on return ${claimed.returnId} (order #${claimed.orderCode})` +
            ` after ${count} reminders. The customer paid the store directly, so the store must refund it.`,
          { referenceId: claimed._id, referenceType: 'ReturnRequest', url: '/admin/returns', data: { returnId: String(claimed.returnId) } }
        );
      }
      sent += 1;
    } catch (e) {
      logger.error(`[sellerRefundReminder] ${doc.returnId}: ${e.message}`);
    }
  }
  if (sent) logger.info(`[sellerRefundReminder] sent ${sent} reminder(s)`);
  return sent;
};

let sweepTimer = null;
export const startSellerRefundReminderSweep = ({ intervalMs = 60 * 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const run = () => runSellerRefundReminderSweep().catch((e) => logger.warn(`[sellerRefundReminder] ${e.message}`));
  setTimeout(run, 60 * 1000).unref?.();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
  logger.info('[sellerRefundReminder] running every hour');
};
