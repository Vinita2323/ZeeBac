import AdminUser from '../models/AdminUser.js';
import Notification from '../models/Notification.js';
import logger from './logger.js';
import { sendNotification } from '../services/notification.service.js';

/**
 * Triggers a notification to all active admins.
 * 
 * @param {string} type - Notification type (e.g., 'VENDOR_KYC', 'FRAUD_ALERT', 'SUPPORT_TICKET', 'PAYOUT_REQUEST')
 * @param {string} title - Short title for the notification
 * @param {string} message - Descriptive message
 * @param {object} [extra] - Optional { referenceId, referenceType, url, data } for deep-linking
 */
export const notifyAdmins = async (type, title, message, extra = {}) => {
  try {
    // 1. Get all active admins
    const admins = await AdminUser.find({ isActive: true });
    
    if (!admins || admins.length === 0) {
      logger.warn('notifyAdmins: No active admins found in the system.');
      return;
    }

    // 2. Use sendNotification to handle both DB save and FCM push for all admins
    let delivered = 0;
    for (const admin of admins) {
      const saved = await sendNotification({
        recipientId: admin._id,
        recipientType: 'admin',
        fcmTokens: admin.fcmTokens || [],
        type,
        title,
        message,
        icon: 'admin_panel_settings',
        referenceId: extra.referenceId,
        referenceType: extra.referenceType,
        url: extra.url,
        data: extra.data || {},
      });
      if (saved) delivered += 1;
    }

    // sendNotification catches its own errors and returns nothing on failure,
    // so counting what came back is the only way to tell. Reporting
    // admins.length regardless used to log a confident success for
    // notifications that were never stored.
    if (delivered === admins.length) {
      logger.info(`notifyAdmins: sent ${type} to ${delivered} admin(s).`);
    } else {
      logger.error(
        `notifyAdmins: ${type} reached only ${delivered} of ${admins.length} admin(s) — see the sendNotification error above.`
      );
    }
    
  } catch (error) {
    logger.error(`notifyAdmins error: ${error.message}`);
  }
};

/**
 * Tells the admins a new customer signed up. Shared by both paths that can
 * create a customer -- /auth/customer/signup and the register flow of
 * /auth/customer/login -- so the alert reads the same whichever one is used.
 *
 * Never awaited by its callers and never throws: the account is already saved
 * by the time this runs, and a notification problem must not fail a signup.
 *
 * @param {Object} user - The freshly created User document
 */
export const notifyAdminsOfNewUser = async (user) => {
  if (!user) return;
  const via = user.referredBy ? ' via a referral' : '';
  await notifyAdmins(
    'NEW_USER',
    'New User Registered',
    `${user.name || 'A new customer'} (${user.phone}) joined ZeeBac${via}.`,
    { referenceId: user._id, referenceType: 'User', url: '/admin/users' }
  );
};

/**
 * Checks a transaction against fraud rules and notifies admins if flagged.
 * @param {Object} txn - The Transaction document
 */
export const checkAndNotifyFraud = async (txn) => {
  try {
    // Runs the configurable fraud rules (thresholds live in Admin → Fraud Detection → Settings).
    // This only creates alerts for admin review; it never suspends or bans anyone.
    // Imported lazily to avoid a circular import (the detector notifies admins via this file).
    if (!txn) return;
    const { queueFraudScan } = await import('./fraudDetection.util.js');
    queueFraudScan();
  } catch (error) {
    logger.error(`checkAndNotifyFraud error: ${error.message}`);
  }
};
