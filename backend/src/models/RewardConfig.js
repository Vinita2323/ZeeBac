import mongoose from 'mongoose';

const rewardConfigSchema = new mongoose.Schema({
  milestoneInterval: {
    type: Number,
    default: 5,
  },
  minScratchReward: {
    type: Number,
    default: 5,
  },
  maxScratchReward: {
    type: Number,
    default: 50,
  },
  // Extra validity days given on a vendor's first-ever subscription (0 = no bonus)
  newVendorBonusDays: { type: Number, default: 10, min: 0, max: 365 },
  // Unpaid extra-order charges (₹) at which NEW online orders are paused for a vendor (0 = never pause)
  maxUnpaidOrderDues: { type: Number, default: 300, min: 0 },
  // Set once the default subscription tiers have been created; admins own the list after that
  subscriptionPlansSeeded: { type: Boolean, default: false },
  // ── Refer & earn (admin Referrals page) ──
  // Switch the whole programme on or off. Off: no new referral is recorded and
  // no bonus is paid.
  referralEnabled: { type: Boolean, default: true },
  // Paid to the person who shared their code (the referrer).
  referralReward: {
    type: Number,
    default: 150,
    min: 0,
  },
  // Paid to the friend who signed up with the code (the referee), at the same moment.
  refereeReward: { type: Number, default: 0, min: 0 },
  // The friend's qualifying order / bill must be at least this much (0 = any amount).
  referralMinOrderAmount: { type: Number, default: 0, min: 0 },
  // Most friends one person can earn a bonus for (0 = no limit).
  referralMaxPerReferrer: { type: Number, default: 0, min: 0 },
  userMinWithdrawalAmount: {
    type: Number,
    default: 250,
  },
  userMaxWithdrawalAmount: {
    type: Number,
    default: 10000,
  },
  userWithdrawalCommissionPercent: {
    type: Number,
    default: 2,
  },
  vendorWithdrawalCommissionPercent: {
    type: Number,
    default: 2,
  },
  withdrawalFixedFee: {
    type: Number,
    default: 5,
  },
  withdrawalGstPercent: {
    type: Number,
    default: 18,
  },
  enableWithdrawalGst: {
    type: Boolean,
    default: false,
  },
  orderGstTaxPercent: {
    type: Number,
    default: 5,
    min: 0,
    max: 28,
  },
  enableOrderTax: {
    type: Boolean,
    default: true,
  },
  // ── Centralized order pricing (admin-controlled; these amounts go to admin) ──
  orderDeliveryCharge: { type: Number, default: 40, min: 0 },
  orderFreeDeliveryAbove: { type: Number, default: 0, min: 0 }, // 0 = never free
  orderPlatformFeeFixed: { type: Number, default: 0, min: 0 },
  orderPlatformFeePercent: { type: Number, default: 0, min: 0, max: 50 },
  // Commission admin keeps from the seller's share (item total + packaging)
  sellerCommissionPercent: { type: Number, default: 0, min: 0, max: 50 },

  // ── Returns (admin-controlled) ──
  // Master switch for the whole return flow.
  enableReturns: { type: Boolean, default: true },
  // Fallback window used when a product is returnable but names no window.
  defaultReturnWindowDays: { type: Number, default: 7, min: 0, max: 90 },
  // What the customer pays to have a return collected from home. Charged to the
  // customer through admin's Razorpay at the moment they raise the return, and
  // kept entirely separate from the original order's delivery charge. Returning
  // to the store instead is always free.
  returnPickupFee: { type: Number, default: 49, min: 0 },
  // Flat fee paid to the rider for a completed return pickup. Borne by admin.
  riderReturnEarning: { type: Number, default: 30, min: 0 },
  // Flat fee admin pays a rider who travelled to the customer, compared the item
  // against the customer's uploaded photos and found they did NOT match. The
  // rider collects nothing and the customer is charged nothing, but the trip was
  // made, so admin still owes the rider for it. Configurable here, never
  // hardcoded.
  failedReturnRiderPayment: { type: Number, default: 30, min: 0 },
  // Whether the delivery charge is refunded along with the items. Normally not,
  // since the delivery was actually performed.
  refundDeliveryChargeOnReturn: { type: Boolean, default: false },
  sellerMinPayoutRequest: { type: Number, default: 100, min: 1 },
  // Zeebac's own UPI ID: receives seller coin purchases and customer wallet
  // top-ups. Set by admin in Seller Settlements → Settings.
  adminUpiId: { type: String, trim: true, default: '' },
  // Customer must hold at least this many Zeebac Points before any redemption is allowed
  minRedeemablePoints: { type: Number, default: 100, min: 0 },
  // Free Zeebac coins credited to a vendor when admin approves them (cashback-only, never withdrawable)
  vendorWelcomeCoins: { type: Number, default: 1000, min: 0 },
  // When ON, stores with 0 cashback coins are hidden from customers until they buy more coins
  deactivateStoreOnZeroCoins: { type: Boolean, default: false },
  customerWalletPayCommissionPercent: {
    type: Number,
    default: 0, // 0% convenience fee - zero extra charges when paying merchant from wallet
  },
  customerWalletPayFixedFee: {
    type: Number,
    default: 0,
  },
  vendorPaymentCommissionPercent: {
    type: Number,
    default: 0, // ZeeBac takes 0% fee on customer payments to merchant
  },
  independentStoreMonthlyPrice: {
    type: Number,
    default: 499,
  },
  independentStoreThreeMonthPrice: {
    type: Number,
    default: 1299,
  },
  independentStoreYearlyPrice: {
    type: Number,
    default: 4999,
  },
  brandMonthlyPrice: {
    type: Number,
    default: 999,
  },
  brandThreeMonthPrice: {
    type: Number,
    default: 2699,
  },
  brandYearlyPrice: {
    type: Number,
    default: 9999,
  },
  newUserBonusDays: {
    type: Number,
    default: 10,
  },
  // How many cashback requests (cash_claim + receipt_claim combined) one
  // customer may file at the SAME shop per rolling 24 hours. Scoped per
  // vendor, not a platform-wide total — a customer visiting 3 different
  // shops gets this limit at each one independently. A specific vendor can
  // be given a different limit via Vendor.dailyRequestLimitOverride.
  dailyCashbackRequestsPerShop: {
    type: Number,
    default: null,
  },
  isActive: {
    type: Boolean,
    default: true,
  }
}, { timestamps: true });

const RewardConfig = mongoose.model('RewardConfig', rewardConfigSchema);
export default RewardConfig;
