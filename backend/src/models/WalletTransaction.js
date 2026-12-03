import mongoose from 'mongoose';

const walletTransactionSchema = new mongoose.Schema(
  {
    walletId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Wallet',
      required: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      refPath: 'ownerType',
    },
    ownerType: {
      type: String,
      required: true,
      enum: ['User', 'Vendor', 'Admin', 'user', 'vendor', 'admin', 'customer', 'Customer'],
    },
    type: {
      type: String,
      required: true,
      enum: ['credit', 'debit'],
    },
    category: {
      type: String,
      required: true,
      enum: ['cashback', 'cashout', 'refund', 'settlement', 'welcome_bonus', 'referral_bonus', 'scratch_card_reward', 'payment_received', 'withdrawal', 'cashback_payout', 'cashback_earned', 'purchase', 'subscription', 'mobile_recharge', 'platform_fee', 'recharge', 'reserve_topup', 'order_payment', 'extra_order_fee', 'extra_order_fee_reversal', 'cancellation_penalty', 'cashin', 'points_redeemed', 'migration_adjustment'],
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    balanceAfter: {
      type: Number,
      required: true,
    },
    referenceId: {
      type: mongoose.Schema.Types.ObjectId,
      refPath: 'referenceType',
    },
    referenceType: {
      type: String,
      enum: ['Transaction', 'CashbackRequest', 'Cashout', 'Referral', 'WithdrawalRequest', 'SubscriptionPayment', 'Recharge', 'Order'],
    },
    // External Gateway info (for recharges via Razorpay etc.)
    gatewayName: {
      type: String,
      enum: ['Razorpay', 'None'],
      default: 'None',
    },
    gatewayOrderId: {
      type: String,
    },
    // Unique + sparse: at most one ledger row can ever exist per Razorpay
    // payment id, so a replayed/retried verify request fails at the database
    // level even if the application-level idempotency check is bypassed.
    // Sparse because most ledger rows (cash/manual transactions) have no
    // gateway payment at all.
    gatewayPaymentId: {
      type: String,
      index: { unique: true, sparse: true },
    },
    // Unique + sparse, same pattern as gatewayPaymentId above: closes the
    // narrow race where two near-simultaneous identical withdrawal requests
    // both pass the "any recent duplicate?" pre-check before either has
    // committed — the second insert hits this index and fails cleanly
    // instead of creating a second Pending withdrawal.
    // Vendor bucket movement for this row (positive numbers; direction = type)
    bucketSplit: {
      purchasedPoints: { type: Number, default: 0 },
      earnedCoins: { type: Number, default: 0 },
      cashEarnings: { type: Number, default: 0 },
    },
    idempotencyKey: {
      type: String,
      index: { unique: true, sparse: true },
    },
    description: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ['Pending', 'Success', 'Failed', 'Refunded'],
      default: 'Success',
    },
    feeAmount: {
      type: Number,
      default: 0,
    },
    withdrawalFee: {
      type: Number,
      default: 0,
    },
    platformFee: {
      type: Number,
      default: 0,
    },
    gstAmount: {
      type: Number,
      default: 0,
    },
    feePercent: {
      type: Number,
      default: 2,
    },
    gstPercent: {
      type: Number,
      default: 18,
    },
    netPayout: {
      type: Number,
    },
    adminTransactionId: {
      type: String, // UTR or Bank Reference entered by admin during manual payout
    },
    vendorName: {
      type: String,
    },
    // 24-hour withdrawal lock timestamp (e.g. for cash-claim cashback)
    lockedUntil: {
      type: Date,
      default: null,
      index: true,
    },
    // Vendor hold mechanism
    isHeld: {
      type: Boolean,
      default: false,
      index: true,
    },
    holdReason: {
      type: String,
      trim: true,
    },
    heldAt: {
      type: Date,
    },
    heldBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

export default mongoose.model('WalletTransaction', walletTransactionSchema);
