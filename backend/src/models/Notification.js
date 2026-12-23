import mongoose from 'mongoose';

const notificationSchema = new mongoose.Schema(
  {
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    recipientType: {
      type: String,
      required: true,
      enum: ['customer', 'vendor', 'admin', 'delivery'],
    },
    type: {
      type: String,
      required: true,
      enum: ['approval', 'credit', 'cashback_credited', 'referral', 'system', 'promotion', 'VENDOR_KYC', 'RIDER_KYC', 'NEW_USER', 'FRAUD_ALERT', 'SUPPORT_TICKET', 'PAYOUT_REQUEST', 'RIDER_CASH_DEPOSIT', 'COIN_TOPUP_REQUEST', 'HIGH_VALUE_REQUEST', 'INVENTORY_EXPIRY_ALERT', 'RETURN_REQUEST', 'RETURN_PICKUP_PAID', 'RETURN_REFUND_DUE', 'PARCEL_RETURN', 'rider_order', 'rider_payout', 'rider_account', 'rider_cash', 'announcement', 'admin_message'],
    },
    title: {
      type: String,
      required: true,
    },
    message: {
      type: String,
      required: true,
    },
    icon: {
      type: String,
      default: 'notifications',
    },
    referenceId: {
      type: mongoose.Schema.Types.ObjectId,
    },
    referenceType: {
      // Deliberately not an enum. It is a free-text hint saying what
      // referenceId points at, used only for deep-linking. The old enum listed
      // 9 values while the code was already sending 'DeliveryPartner',
      // 'Cashout', 'WithdrawalRequest', 'B2BInvoice', 'Manual' and 'User' --
      // every one of those notifications failed validation and was dropped,
      // which is why new-rider alerts never reached the admins. A list that has
      // to be kept in step with every call site is a trap for a field nothing
      // validates against.
      type: String,
    },
    isRead: {
      type: Boolean,
      default: false,
    },
    readAt: {
      type: Date,
    },
    data: {
      type: mongoose.Schema.Types.Mixed,
    },
  },
  {
    timestamps: true,
  }
);

// Index for fast recipient queries
notificationSchema.index({ recipientId: 1, createdAt: -1 });
notificationSchema.index({ recipientId: 1, isRead: 1 });
// Lets an interrupted admin broadcast resume without notifying anyone twice
notificationSchema.index({ 'data.broadcastId': 1, recipientId: 1 }, { partialFilterExpression: { 'data.broadcastId': { $exists: true } } });

const Notification = mongoose.model('Notification', notificationSchema);
export default Notification;
