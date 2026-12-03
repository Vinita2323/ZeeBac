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
    for (const admin of admins) {
      await sendNotification({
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
    }

    logger.info(`notifyAdmins: Successfully sent ${type} push notification to ${admins.length} admin(s).`);
    
  } catch (error) {
    logger.error(`notifyAdmins error: ${error.message}`);
  }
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
