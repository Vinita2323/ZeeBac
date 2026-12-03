import mongoose from 'mongoose';

export const FRAUD_ALERT_STATUSES = ['Pending', 'Under Review', 'Resolved', 'False Positive'];
export const FRAUD_ALERT_CATEGORIES = ['customer', 'vendor', 'rider', 'cashback_request', 'referral', 'cash_transaction', 'transaction'];
export const FRAUD_SEVERITIES = ['Low', 'Medium', 'High', 'Critical'];

// Permanent fraud alert history. Alerts are never deleted, and they keep a snapshot of
// the people involved, so they stay readable even after an account is suspended or banned.
const fraudAlertSchema = new mongoose.Schema(
  {
    // Deduplication key: the same rule firing for the same subject/window updates one alert.
    alertKey: { type: String, required: true, unique: true },
    rule: { type: String, required: true, index: true },
    title: { type: String, required: true },
    category: { type: String, enum: FRAUD_ALERT_CATEGORIES, required: true, index: true },
    severity: { type: String, enum: FRAUD_SEVERITIES, default: 'Medium', index: true },
    status: { type: String, enum: FRAUD_ALERT_STATUSES, default: 'Pending', index: true },
    reason: { type: String, required: true },

    // Who the alert is about
    subjectType: { type: String, enum: ['User', 'Vendor', 'DeliveryPartner', 'Transaction', 'CashbackRequest', 'Referral'] },
    subjectId: { type: mongoose.Schema.Types.ObjectId, index: true },
    subjectName: String,

    // Investigation snapshot
    transactionRef: { type: mongoose.Schema.Types.ObjectId },
    transactionId: String,
    customerId: { type: mongoose.Schema.Types.ObjectId, index: true },
    customerName: String,
    customerPhone: String,
    vendorId: { type: mongoose.Schema.Types.ObjectId, index: true },
    vendorName: String,
    riderId: { type: mongoose.Schema.Types.ObjectId, index: true },
    riderName: String,
    amount: Number,
    occurredAt: Date,
    metrics: mongoose.Schema.Types.Mixed,
    relatedTransactionIds: [{ type: mongoose.Schema.Types.ObjectId }],

    firstDetectedAt: { type: Date, default: Date.now },
    lastDetectedAt: { type: Date, default: Date.now },
    occurrences: { type: Number, default: 1 },

    assignedTo: { type: mongoose.Schema.Types.ObjectId },
    assignedToName: String,
    resolutionNote: String,
    resolvedAt: Date,

    notes: [
      {
        adminId: mongoose.Schema.Types.ObjectId,
        adminName: String,
        text: String,
        at: { type: Date, default: Date.now },
      },
    ],
    statusHistory: [
      {
        from: String,
        to: String,
        adminId: mongoose.Schema.Types.ObjectId,
        adminName: String,
        note: String,
        at: { type: Date, default: Date.now },
      },
    ],
    actionsTaken: [
      {
        action: String,
        adminId: mongoose.Schema.Types.ObjectId,
        adminName: String,
        detail: String,
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

fraudAlertSchema.index({ status: 1, lastDetectedAt: -1 });

export default mongoose.models.FraudAlert || mongoose.model('FraudAlert', fraudAlertSchema);
