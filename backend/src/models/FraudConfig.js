import mongoose from 'mongoose';

// Admin-editable fraud detection thresholds (singleton document).
// Detection only FLAGS activity for admin review — nothing here suspends or bans accounts.
export const FRAUD_CONFIG_DEFAULTS = {
  enabled: true,
  lookbackHours: 24,
  scanIntervalMinutes: 5,

  // Transactions
  highValueTxnAmount: 50000,
  vendorTxnsPerHour: 10,
  customerTxnsPerHour: 8,
  samePairTxnsPerDay: 5,          // same customer ↔ same vendor
  identicalAmountTxnsPerDay: 4,   // same customer, same amount, repeated

  // Refunds
  refundsPerEntity: 3,
  refundWindowDays: 7,

  // Cashback
  maxCashbackPercent: 25,
  customerCashbackPerDay: 2000,   // ₹ of cashback earned by one customer in the lookback window
  vendorCashbackPerDay: 20000,    // ₹ of cashback issued by one vendor in the lookback window

  // Cashback requests
  cashbackRequestsPerCustomerPerDay: 5,
  cashbackRequestMaxDistanceMeters: 2000,
  cashbackRequestRejectionsPerCustomer: 3,

  // Referrals
  referralsPerReferrerPerDay: 10,

  // Cash transactions
  highValueCashAmount: 20000,
  vendorCashTxnsPerDay: 30,

  // Riders
  riderCashOverLimitPercent: 100, // flag when cash in hand >= this % of the rider's cash limit
};

const schema = new mongoose.Schema(
  Object.fromEntries(
    Object.entries(FRAUD_CONFIG_DEFAULTS).map(([k, v]) => [
      k,
      typeof v === 'boolean' ? { type: Boolean, default: v } : { type: Number, default: v, min: 0 },
    ])
  ),
  { timestamps: true }
);

schema.add({
  updatedBy: { type: mongoose.Schema.Types.ObjectId },
  lastScanAt: Date,
});

schema.statics.getConfig = async function () {
  let cfg = await this.findOne();
  if (!cfg) cfg = await this.create({});
  return cfg;
};

export default mongoose.models.FraudConfig || mongoose.model('FraudConfig', schema);
