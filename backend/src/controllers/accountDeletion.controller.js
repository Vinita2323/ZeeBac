import User from '../models/User.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { verifyOtpOnly } from './auth.controller.js';
import logger from '../utils/logger.js';
import {
  getCustomerDeletionEligibility,
  getRiderDeletionEligibility,
  applyDeletionRequest,
  GRACE_PERIOD_DAYS,
} from '../utils/accountDeletion.util.js';

const MODES = ['IMMEDIATE', 'GRACE'];

const makeHandlers = ({ kind, Model, otpRole, getEligibility }) => ({
  // GET — what blocks deletion and what would be forfeited
  eligibility: async (req, res) => {
    try {
      const data = await getEligibility(req.user.id);
      return res.json({ success: true, data });
    } catch (error) {
      logger.error(`[deletionEligibility:${kind}] ${error.message}`);
      return res.status(500).json({ success: false, message: 'Could not check account deletion status' });
    }
  },

  // DELETE — body: { mode: 'IMMEDIATE'|'GRACE', otp, reason?, acknowledgeForfeit? }
  remove: async (req, res) => {
    try {
      const { mode, otp, reason, acknowledgeForfeit } = req.body || {};
      if (!MODES.includes(mode)) {
        return res.status(400).json({ success: false, message: 'Choose how to delete your account' });
      }
      if (!otp) {
        return res.status(400).json({ success: false, message: 'OTP is required to delete your account' });
      }

      const account = await Model.findById(req.user.id);
      const deletionStatus = account?.accountDeletion?.status || 'NONE';
      if (!account || deletionStatus !== 'NONE') {
        return res.status(404).json({ success: false, message: 'Account not found' });
      }

      const eligibility = await getEligibility(account._id);
      if (!eligibility.canDelete) {
        return res.status(409).json({
          success: false,
          code: 'DELETION_BLOCKED',
          message: eligibility.blockers[0].message,
          data: eligibility,
        });
      }
      if (eligibility.forfeitAmount > 0 && !acknowledgeForfeit) {
        return res.status(400).json({
          success: false,
          code: 'FORFEIT_NOT_ACKNOWLEDGED',
          message: `Confirm that your remaining ₹${eligibility.forfeitAmount.toFixed(2)} will be forfeited`,
          data: eligibility,
        });
      }

      try {
        await verifyOtpOnly(account.phone, String(otp), 'delete_account', otpRole);
      } catch (otpErr) {
        return res.status(400).json({ success: false, message: otpErr.message });
      }

      await applyDeletionRequest(account, { kind, mode, reason });

      return res.json({
        success: true,
        message: mode === 'IMMEDIATE'
          ? 'Your account has been deleted.'
          : `Your account is deactivated and will be permanently deleted in ${GRACE_PERIOD_DAYS} days. Log in with OTP before then to restore it.`,
        data: {
          mode,
          scheduledFor: mode === 'GRACE' ? account.accountDeletion?.scheduledFor : null,
        },
      });
    } catch (error) {
      logger.error(`[deleteAccount:${kind}] ${error.message}`);
      return res.status(500).json({ success: false, message: 'Could not delete account. Please try again.' });
    }
  },
});

const customer = makeHandlers({
  kind: 'customer', Model: User, otpRole: 'customer', getEligibility: getCustomerDeletionEligibility,
});
const rider = makeHandlers({
  kind: 'rider', Model: DeliveryPartner, otpRole: 'delivery_partner', getEligibility: getRiderDeletionEligibility,
});

export const getCustomerDeletionStatus = customer.eligibility;
export const deleteCustomerAccount = customer.remove;
export const getRiderDeletionStatus = rider.eligibility;
export const deleteRiderAccount = rider.remove;
