import mongoose from 'mongoose';

const withdrawalRequestSchema = new mongoose.Schema({
  vendorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vendor',
    required: true,
  },
  amount: {
    type: Number,
    required: true,
  },
  withdrawalFee: {
    type: Number,
    default: 5,
  },
  platformFee: {
    type: Number,
    default: 0,
  },
  gstAmount: {
    type: Number,
    default: 0,
  },
  feeAmount: {
    type: Number,
    default: 0,
  },
  netPayout: {
    type: Number,
  },
  feePercent: {
    type: Number,
    default: 2,
  },
  gstPercent: {
    type: Number,
    default: 18,
  },
  status: {
    type: String,
    enum: ['Pending', 'Approved', 'Rejected'],
    default: 'Pending',
  },
  // Which vendor wallet buckets funded this withdrawal (restored exactly on rejection)
  bucketSplit: {
    purchasedPoints: { type: Number, default: 0 },
    cashEarnings: { type: Number, default: 0 },
  },
  bankDetailsSnapshot: {
    type: Object, // Store the bank details at the time of request just in case they change it later
    default: {},
  },
  adminRemarks: {
    type: String,
    default: '',
  },
  adminTransactionId: {
    type: String, // UTR or Bank Reference entered by admin during manual payout
  },
  // Unique + sparse: closes the narrow race where two near-simultaneous
  // identical withdrawal requests both pass the "any recent duplicate?"
  // pre-check before either has committed — the second insert hits this
  // index and fails cleanly instead of creating a second Pending request.
  idempotencyKey: {
    type: String,
    index: { unique: true, sparse: true },
  },
}, { timestamps: true });

const WithdrawalRequest = mongoose.model('WithdrawalRequest', withdrawalRequestSchema);
export default WithdrawalRequest;
