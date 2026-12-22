import mongoose from 'mongoose';

const referralSchema = new mongoose.Schema(
  {
    referrerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    referrerCode: {
      type: String,
      required: true,
      trim: true,
    },
    referrerName: {
      type: String,
    },
    referredUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    referredPhone: {
      type: String,
      required: true,
    },
    // What the referrer was paid. Set at payout from the admin setting; never
    // defaulted, because a stored default used to override the admin's amount.
    rewardAmount: {
      type: Number,
    },
    // What the referred friend was paid at the same moment.
    refereeRewardAmount: {
      type: Number,
      default: 0,
    },
    rewardStatus: {
      type: String,
      enum: ['Pending', 'Credited', 'Rejected'],
      default: 'Pending',
    },
    rewardCreditedAt: {
      type: Date,
    },
    status: {
      type: String,
      enum: ['Invited', 'Signed Up', 'Converted', 'Expired'],
      default: 'Signed Up',
    }
  },
  { timestamps: true }
);

// Indexes for fast lookup
referralSchema.index({ referrerId: 1 });
referralSchema.index({ referrerCode: 1 });
// One referral per referred user — DB-level guard against duplicate referral records/payouts
referralSchema.index({ referredUserId: 1 }, { unique: true, sparse: true });

const Referral = mongoose.model('Referral', referralSchema);
export default Referral;
