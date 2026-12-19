import mongoose from 'mongoose';

const posBillSchema = new mongoose.Schema(
  {
    billCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    vendorZeebacId: {
      type: String,
      required: true,
      trim: true,
    },
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    cashbackRate: {
      type: Number,
      required: true,
      default: 10,
    },
    status: {
      type: String,
      enum: ['UNCLAIMED', 'CLAIMED', 'EXPIRED'],
      default: 'UNCLAIMED',
    },
    claimedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    claimedAt: {
      type: Date,
      default: null,
    },
    cashbackAmount: {
      type: Number,
      default: 0,
    },
    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Transaction',
      default: null,
    },
    customerPhone: {
      type: String,
      trim: true,
      default: null,
    },
    customerZeebacId: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    customerName: {
      type: String,
      trim: true,
      default: null,
    },
    items: [
      {
        productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
        variantId: { type: mongoose.Schema.Types.ObjectId, default: null },
        name: String,
        price: Number,
        quantity: Number,
        total: Number,
        cashbackPercentage: Number,
      },
    ],
    invoiceNumber: {
      type: String,
      uppercase: true,
      trim: true,
      default: null,
    },
    paymentMethod: {
      type: String,
      default: 'Cash',
    },
    claimMode: {
      type: String,
      enum: ['SCAN', 'AUTO_PHONE', 'AI_BILL_MATCH', null],
      default: null,
    },
    // A checkout bill waiting for money. It earns cashback only by being paid,
    // so it can never be claimed like a printed receipt.
    requiresPayment: {
      type: Boolean,
      default: false,
    },
    // UPI reference a customer says they paid with. It proves nothing until the
    // store confirms that the money arrived.
    submittedUtr: {
      type: String,
      default: null,
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
    },
  },
  { timestamps: true }
);

// Index for fast lookup by billCode and invoiceNumber
posBillSchema.index({ billCode: 1, status: 1 });
posBillSchema.index({ invoiceNumber: 1, status: 1 });
posBillSchema.index({ vendor: 1, status: 1 });
posBillSchema.index({ vendor: 1, invoiceNumber: 1 });
posBillSchema.index({ vendor: 1, billCode: 1 });

const PosBill = mongoose.model('PosBill', posBillSchema);
export default PosBill;
