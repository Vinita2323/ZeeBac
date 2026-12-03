import mongoose from 'mongoose';

const subscriptionPaymentSchema = new mongoose.Schema(
  {
    vendorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
      required: true,
      index: true,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SubscriptionPlan',
    },
    planType: {
      type: String,
      required: true,
    },
    bonusDaysApplied: {
      type: Number,
      default: 0,
    },
    shopType: {
      type: String,
      enum: ['Independent Store', 'Chain & Brand'],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    baseAmount: {
      type: Number,
      default: 0,
    },
    gstAmount: {
      type: Number,
      default: 0,
    },
    gstPercent: {
      type: Number,
      default: 18,
    },
    paymentMethod: {
      type: String,
      enum: ['RAZORPAY', 'WALLET', 'ADMIN_MANUAL'],
      required: true,
    },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'SUCCESS', 'FAILED'],
      default: 'PENDING',
      index: true,
    },
    razorpayOrderId: {
      type: String,
      index: true,
    },
    razorpayPaymentId: {
      type: String,
      index: true,
    },
    razorpaySignature: {
      type: String,
    },
    walletTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WalletTransaction',
    },
    transactionId: {
      type: String,
      unique: true,
      required: true,
      index: true,
    },
    paidAt: {
      type: Date,
    },
    // How the purchase was applied: ACTIVATED now, or SCHEDULED after the running plan
    activationMode: {
      type: String,
      enum: ['ACTIVATED', 'SCHEDULED'],
    },
    planStartsAt: Date,
    planExpiresAt: Date,
    errorMessage: {
      type: String,
    },
  },
  {
    timestamps: true,
  }
);

const SubscriptionPayment = mongoose.model('SubscriptionPayment', subscriptionPaymentSchema);
export default SubscriptionPayment;
