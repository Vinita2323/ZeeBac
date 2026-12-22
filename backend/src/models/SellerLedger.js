import mongoose from 'mongoose';

// Append-only ledger of what admin owes each seller (centralized collection model).
// Positive amount = admin owes seller more; negative = reduces what admin owes.
// Every entry carries a unique idempotencyKey so retries / duplicate webhooks
// can never double-credit or double-pay.
const sellerLedgerSchema = new mongoose.Schema(
  {
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    type: {
      type: String,
      enum: [
        'ORDER_CREDIT', // seller share of a delivered order
        'ORDER_REVERSAL', // refund / cancellation clawback
        'PAYOUT', // admin paid the seller (debit)
        'PAYOUT_REVERSAL', // a recorded payout was voided
        'ADJUSTMENT', // manual admin adjustment (+/-)
      ],
      required: true,
      index: true,
    },
    amount: { type: Number, required: true },
    // An order credit is ON_HOLD while either reason below still applies, and
    // becomes AVAILABLE (withdrawable) only once both are clear.
    status: { type: String, enum: ['ON_HOLD', 'AVAILABLE'], default: 'AVAILABLE', index: true },
    // COD: waiting for admin to confirm the rider handed the cash in. Entries
    // written before this field existed are on hold for COD only, which is why
    // the release code treats a missing flag with no holdUntil as COD-pending.
    codPending: { type: Boolean },
    // The order's return window: the seller is not paid for goods that can
    // still come back. Released by the seller-return-hold sweep once this has
    // passed and no return on the order is still open.
    holdUntil: { type: Date, index: true },
    // The return-window part of an order's credit: the seller's share of the
    // items that can still be returned. The rest of the order is a separate,
    // un-held ORDER_CREDIT (counted as "the" credit for the order).
    returnHoldPart: { type: Boolean },
    // On an ORDER_REVERSAL: the ORDER_CREDIT entry it comes out of.
    creditEntryId: { type: mongoose.Schema.Types.ObjectId },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
    orderCode: String,
    payoutRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'SellerPayoutRequest' },
    paymentMode: { type: String, enum: ['ONLINE', 'COD', 'POINTS', 'OTHER'] },
    breakdown: { type: mongoose.Schema.Types.Mixed },
    payout: {
      method: { type: String, enum: ['BANK_TRANSFER', 'UPI', 'CASH', 'RAZORPAY_PAYOUT', 'OTHER'] },
      utr: String,
    },
    note: String,
    idempotencyKey: { type: String, required: true, unique: true },
    releasedAt: Date,
    createdBy: { type: mongoose.Schema.Types.ObjectId },
    createdByRole: String,
  },
  { timestamps: true }
);

sellerLedgerSchema.index({ vendorId: 1, createdAt: -1 });
sellerLedgerSchema.index({ 'payout.utr': 1 }, { unique: true, partialFilterExpression: { 'payout.utr': { $type: 'string' } } });

export default mongoose.models.SellerLedger || mongoose.model('SellerLedger', sellerLedgerSchema);
