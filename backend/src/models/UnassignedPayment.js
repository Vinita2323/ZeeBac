import mongoose from 'mongoose';

/**
 * A captured payment that reached ZeeBac's Razorpay account but could not be
 * matched to a store (e.g. scanned from an old Counter QR standee that pointed
 * at the platform account). Kept so an admin can identify the store and settle
 * the money to it — it must never be silently kept by the platform.
 */
const unassignedPaymentSchema = new mongoose.Schema(
  {
    gatewayPaymentId: { type: String, required: true, unique: true },
    gatewayOrderId: String,
    amount: { type: Number, required: true },
    payerVpa: String,
    payerContact: String,
    description: String,
    notes: mongoose.Schema.Types.Mixed,
    utr: String,
    status: { type: String, enum: ['OPEN', 'SETTLED', 'REFUNDED'], default: 'OPEN', index: true },
    resolvedVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
    resolvedAt: Date,
    resolutionNote: String,
  },
  { timestamps: true }
);

export default mongoose.model('UnassignedPayment', unassignedPaymentSchema);
