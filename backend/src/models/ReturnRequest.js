import mongoose from 'mongoose';
import { sanitizeMediaUrl } from '../utils/urlSanitizer.util.js';

/**
 * A customer's request to return part or all of a delivered order.
 *
 * Lifecycle (see RETURN_STATUS_FLOW below), in two shapes:
 *
 *   RIDER — "get it picked up from home", chosen by the customer, who pays the
 *   admin-set pickup fee up front through Razorpay:
 *     REQUESTED → APPROVED → RIDER_ASSIGNED → PICKED_UP
 *               → REFUND_INITIATED → COMPLETED
 *     At the customer's door the rider compares the real item against the photos
 *     the customer uploaded and records a verdict (see pickupVerification):
 *       SAME     → the item is verified and received, the return is accepted,
 *                  and the refund runs immediately. The rider still carries the
 *                  parcel to the shop, but that handover no longer gates the
 *                  money — the seller cannot reject the return afterwards.
 *       NOT_SAME → PICKUP_FAILED. Nothing is collected, the customer is charged
 *                  no pickup fee (any fee already paid is returned) and gets no
 *                  refund, and admin pays the rider the configured failed-pickup
 *                  fee for the wasted trip.
 *
 *   IN_STORE — "return at store", chosen by the customer, free:
 *     REQUESTED → APPROVED → HANDED_TO_SELLER
 *               → QUALITY_CHECKED → REFUND_INITIATED → COMPLETED
 *     The customer carries the item to the shop and reads out pickup.customerOtp
 *     at the counter; the seller verifies it and books it in. No rider exists, so
 *     RIDER_ASSIGNED and PICKED_UP are skipped entirely.
 *
 * The customer picks the mode when raising the return. Both the mode and the fee
 * are frozen onto the request at that moment and never change afterwards. Two
 * rules can take RIDER off the table before they choose at all:
 *   - the order was paid straight to the seller (direct UPI, counter UPI, cash
 *     at a store pickup), so only a store drop-off makes sense; and
 *   - the eligible refund would not exceed the pickup fee, so collecting it
 *     would cost the customer more than the refund is worth.
 *
 *   REQUESTED → REJECTED        (seller/admin declines, before anything moves)
 *   any stage → CANCELLED       (customer withdraws before handover)
 *   RIDER_ASSIGNED → PICKUP_FAILED  (rider's NOT_SAME verdict at the door)
 *
 * There is no post-receipt rejection. Once the item is in, the only question
 * left is how the money goes back.
 *
 * Money rule: whoever held the customer's money refunds it. An online order was
 * captured by admin through Razorpay, so admin refunds to source; a COD order's
 * cash sat with the seller, so the customer's wallet is credited and the
 * seller's ledger is debited by the same amount. Money that never reached
 * ZeeBac at all — paid directly to the seller's own UPI or into their till — is
 * refunded by the seller in person, recorded here as REFUNDED_BY_SELLER; no
 * wallet is credited and no admin-funded refund is raised.
 */

const returnItemSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    name: { type: String, required: true },
    image: { type: String, get: sanitizeMediaUrl },
    sku: { type: String, default: '' },
    variant: { type: String, default: '' },
    // Unit price actually charged on the order line.
    price: { type: Number, required: true, min: 0 },
    // How many units of that line are coming back (≤ the delivered quantity).
    quantity: { type: Number, required: true, min: 1 },
    // Money for these units: line value + the GST that was charged on them.
    lineRefund: { type: Number, default: 0, min: 0 },
    taxRefund: { type: Number, default: 0, min: 0 },
    // Cashback points credited for these units, reversed on completion.
    pointsReversal: { type: Number, default: 0, min: 0 },
    // Condition recorded by the seller at quality check. A quality check is an
    // inspection record only — it can never reject a return that has already
    // been received, so FAILED here never withdraws an accepted refund.
    qcResult: {
      type: String,
      enum: ['PENDING', 'PASSED', 'FAILED'],
      default: 'PENDING',
    },
    qcNote: { type: String, default: '', maxlength: 300 },
  },
  { _id: false, toJSON: { getters: true }, toObject: { getters: true } }
);

export const RETURN_STATUS_FLOW = {
  REQUESTED: ['APPROVED', 'REJECTED', 'CANCELLED'],
  // HANDED_TO_SELLER is the IN_STORE shortcut: no rider, the customer walks it in.
  APPROVED: ['RIDER_ASSIGNED', 'HANDED_TO_SELLER', 'CANCELLED'],
  // PICKUP_FAILED is the rider's NOT_SAME verdict at the customer's door.
  RIDER_ASSIGNED: ['PICKED_UP', 'PICKUP_FAILED', 'APPROVED', 'CANCELLED'], // back to APPROVED if the rider drops it
  // The rider's SAME verdict IS the acceptance, so the refund runs straight from
  // here. The parcel still travels to the shop afterwards, but that handover is
  // recorded on pickup.handedOverAt rather than holding the money up.
  PICKED_UP: ['REFUND_INITIATED', 'HANDED_TO_SELLER'],
  HANDED_TO_SELLER: ['QUALITY_CHECKED', 'REFUND_INITIATED'],
  // A quality check records condition; it can no longer reject the return.
  QUALITY_CHECKED: ['REFUND_INITIATED'],
  REFUND_INITIATED: ['COMPLETED'],
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
  PICKUP_FAILED: [],
};

/** Statuses at which a return is finished, however it ended. */
export const TERMINAL_RETURN_STATUSES = ['COMPLETED', 'REJECTED', 'CANCELLED', 'PICKUP_FAILED'];

/**
 * Returns waiting on an admin, for the badge on the admin "Returns & Refunds"
 * menu item:
 *   - a new request to approve or reject;
 *   - a paid home pickup that still has no rider;
 *   - a received return whose refund admin has to pay (a verified rider
 *     pickup, or an in-store drop-off after its quality check);
 *   - a refund that failed and needs another try.
 */
export const ADMIN_ACTION_RETURN_QUERY = {
  $or: [
    { status: 'REQUESTED' },
    { status: 'APPROVED', pickupMode: 'RIDER', 'pickupFee.status': 'PAID' },
    // Received and waiting for admin to pay the refund (wallet / UPI / bank).
    { status: 'QUALITY_CHECKED', 'refund.method': { $ne: 'SELLER_DIRECT' }, 'refund.status': 'PENDING' },
    { status: { $in: ['PICKED_UP', 'HANDED_TO_SELLER'] }, pickupMode: 'RIDER', 'refund.method': { $ne: 'SELLER_DIRECT' }, 'refund.status': 'PENDING' },
    { status: { $nin: TERMINAL_RETURN_STATUSES }, 'refund.status': 'FAILED' },
  ],
};

const returnRequestSchema = new mongoose.Schema(
  {
    returnId: { type: String, unique: true, index: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    orderCode: { type: String, index: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    customerName: String,
    customerPhone: String,
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    storeName: String,

    items: {
      type: [returnItemSchema],
      validate: {
        validator: (v) => Array.isArray(v) && v.length > 0,
        message: 'A return must name at least one item',
      },
    },

    // ── Why it is coming back ──
    reason: {
      type: String,
      required: true,
      enum: [
        'DAMAGED',
        'WRONG_ITEM',
        'MISSING_ITEM',
        'QUALITY_ISSUE',
        'EXPIRED',
        'SIZE_FIT_ISSUE',
        'NOT_AS_DESCRIBED',
        'OTHER',
      ],
    },
    reasonNote: { type: String, default: '', maxlength: 500 },
    // Proof uploaded by the customer. The rider is shown these next to the real
    // product image so they can cross-check what they are collecting.
    images: [{ type: String, get: sanitizeMediaUrl }],

    status: {
      type: String,
      enum: Object.keys(RETURN_STATUS_FLOW),
      default: 'REQUESTED',
      index: true,
    },

    // ── Money ──
    refund: {
      // itemsAmount + taxAmount (+ deliveryCharge when admin refunds it)
      itemsAmount: { type: Number, default: 0, min: 0 },
      taxAmount: { type: Number, default: 0, min: 0 },
      deliveryRefund: { type: Number, default: 0, min: 0 },
      // Platform fee charged on the original order. Never refunded — the
      // platform already rendered its service — but recorded so the customer is
      // shown plainly why the refund is less than what they paid.
      platformFeeRetained: { type: Number, default: 0, min: 0 },
      // Home-pickup fee kept because the pickup was actually performed. It is
      // refunded instead (see pickupFee.status) when nobody ever collected.
      pickupFeeRetained: { type: Number, default: 0, min: 0 },
      totalAmount: { type: Number, default: 0, min: 0 },
      // Points credited on these items that get reversed when the return completes.
      pointsReversal: { type: Number, default: 0, min: 0 },
      // Points the customer had redeemed on these items, returned to them.
      pointsRefund: { type: Number, default: 0, min: 0 },
      // Who actually pays: admin captured online money, the seller held COD cash.
      bearer: { type: String, enum: ['ADMIN', 'SELLER'], default: 'ADMIN' },
      // How the money goes back. Admin chooses at refund time: WALLET = ZeeBac
      // wallet credit; UPI / BANK = admin transfers it by hand to the customer's
      // payoutDestination and records the UTR. Until then it holds what the
      // customer asked for. SELLER_DIRECT = the seller hands it back in person,
      // because the customer paid them directly and ZeeBac never held it.
      // ORIGINAL (Razorpay to source) is kept only for returns refunded before
      // admin took refunds over.
      method: { type: String, enum: ['ORIGINAL', 'WALLET', 'UPI', 'BANK', 'SELLER_DIRECT'], default: 'ORIGINAL' },
      // UTR / reference of a UPI or bank refund admin made by hand.
      transactionReference: { type: String, trim: true, maxlength: 120 },
      note: { type: String, default: '', maxlength: 500 },
      processedById: mongoose.Schema.Types.ObjectId,
      // Cashback taken back from the customer on the returned units (and given
      // back to the store), and the part of it recovered from the cash refund
      // because the customer had already spent it.
      cashbackReversed: { type: Number, default: 0, min: 0 },
      cashbackShortfallRecovered: { type: Number, default: 0, min: 0 },
      // Redeemed points taken back from the store, which was credited them at delivery.
      storeCoinsReversed: { type: Number, default: 0, min: 0 },
      status: {
        type: String,
        // REFUNDED_BY_SELLER is settled money, not pending: the seller paid the
        // customer at the counter and recorded it here. It is kept distinct from
        // COMPLETED so an audit can tell ZeeBac-funded refunds from in-person ones.
        enum: ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'REFUNDED_BY_SELLER'],
        default: 'PENDING',
      },
      razorpayRefundId: String,
      failureReason: String,
      initiatedAt: Date,
      completedAt: Date,
    },

    // Proof of a refund the seller made in person, for an order whose money went
    // straight to them (direct UPI, counter UPI, or cash at a store pickup).
    // No wallet is credited and no admin refund is raised for these, so this
    // record is the whole audit trail.
    sellerRefund: {
      // How the seller actually handed the money back.
      method: { type: String, enum: ['UPI', 'CASH'] },
      amount: { type: Number, min: 0 },
      // UTR / UPI reference for a UPI refund; a receipt or bill number for cash.
      transactionReference: { type: String, trim: true, maxlength: 120 },
      note: { type: String, default: '', maxlength: 500 },
      confirmedAt: Date,
      confirmedBy: { type: String, enum: ['SELLER', 'ADMIN'] },
      confirmedById: mongoose.Schema.Types.ObjectId,
    },

    // Where the customer wants the money, collected (and required) at request
    // time: a UPI ID or a bank account. Admin pays the refund there by hand.
    payoutDestination: {
      type: { type: String, enum: ['WALLET', 'UPI', 'BANK'], default: 'WALLET' },
      upiId: { type: String, trim: true },
      accountHolderName: { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      ifscCode: { type: String, trim: true, uppercase: true },
      bankName: { type: String, trim: true },
    },

    // Daily reminders to the store while it owes a SELLER_DIRECT refund
    // (sellerRefundReminder.util.js). Stops once the refund is recorded.
    sellerRefundReminder: {
      count: { type: Number, default: 0 },
      lastAt: { type: Date, default: null },
    },

    // ── Review ──
    review: {
      decidedBy: { type: String, enum: ['SELLER', 'ADMIN'] },
      decidedById: mongoose.Schema.Types.ObjectId,
      decidedAt: Date,
      note: { type: String, maxlength: 500 },
      rejectionReason: { type: String, maxlength: 500 },
    },

    // ── How the item gets back to the seller ──
    // The customer's own choice, frozen when the request is raised: RIDER = we
    // collect it from their home for a fee, IN_STORE = they bring it in, free.
    // Never recomputed, so a later change to the admin fee cannot alter a return
    // that is already moving.
    pickupMode: { type: String, enum: ['RIDER', 'IN_STORE'], required: true, index: true },

    // What the customer pays us to collect a RIDER return from their home.
    // Separate from the original order's delivery charge in every respect: it is
    // charged now, to admin's Razorpay, and settled against this request alone.
    pickupFee: {
      amount: { type: Number, default: 0, min: 0 },
      status: {
        type: String,
        // NOT_APPLICABLE on an in-store return; REFUNDED when we never collected.
        // WAIVED when a charge was still outstanding and has been written off —
        // a NOT_SAME pickup never charges the customer anything.
        enum: ['NOT_APPLICABLE', 'PENDING', 'PAID', 'FAILED', 'REFUNDED', 'WAIVED'],
        default: 'NOT_APPLICABLE',
      },
      razorpayOrderId: String,
      razorpayPaymentId: String,
      paidAt: Date,
      // Credited back when the return is closed before anyone collected it.
      refundedAt: Date,
      refundedAmount: { type: Number, default: 0, min: 0 },
    },

    // Where the customer must take the item, snapshotted for IN_STORE returns so
    // the address shown to them cannot drift if the seller edits their profile.
    returnLocation: {
      storeName: String,
      fullAddress: String,
      landmark: String,
      city: String,
      state: String,
      pincode: String,
      phone: String,
      // [longitude, latitude] — drives the Get Directions link.
      coordinates: { type: [Number], default: undefined },
      hours: String,
    },

    // ── Pickup ──
    pickup: {
      riderId: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner' },
      riderName: String,
      riderPhone: String,
      assignedBy: { type: String, enum: ['SELLER', 'ADMIN'] },
      assignedById: mongoose.Schema.Types.ObjectId,
      assignedAt: Date,
      // OTP the CUSTOMER reads out when handing the parcel over: to the rider on
      // a RIDER return, or to the seller at the counter on an IN_STORE return.
      customerOtp: String,
      pickedUpAt: Date,
      // OTP the SELLER reads out when the rider hands the parcel over.
      sellerOtp: String,
      handedOverAt: Date,
      // Photo the rider takes at collection.
      proofImage: { type: String, get: sanitizeMediaUrl },
      // Flat fee paid to the rider for this return, borne by admin. On a
      // NOT_SAME verdict this holds the failed-pickup fee instead, since the
      // trip was still made.
      riderEarning: { type: Number, default: 0, min: 0 },
      riderPaid: { type: Boolean, default: false },
    },

    // ── The rider's check at the customer's door ──
    // The customer photographed the item when raising the return; the rider holds
    // the real thing next to those photos and says whether it is the same item.
    // This verdict decides everything that follows, so it is recorded with its
    // own evidence and timestamp rather than inferred from the status.
    pickupVerification: {
      result: { type: String, enum: ['SAME', 'NOT_SAME'] },
      // Required on NOT_SAME: why the rider judged it a different item.
      reason: { type: String, default: '', maxlength: 500 },
      verifiedAt: Date,
      verifiedById: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner' },
      verifiedByName: String,
      // Photos the rider took at the door, alongside the customer's own.
      images: [{ type: String, get: sanitizeMediaUrl }],
      // What admin owes the rider for a wasted NOT_SAME trip, frozen from the
      // admin setting at the moment the verdict was recorded.
      failedPickupPayout: { type: Number, default: 0, min: 0 },
    },

    // ── Quality check by the seller ──
    qualityCheck: {
      checkedAt: Date,
      checkedById: mongoose.Schema.Types.ObjectId,
      result: { type: String, enum: ['PASSED', 'PARTIAL', 'FAILED'] },
      note: { type: String, maxlength: 500 },
      images: [{ type: String, get: sanitizeMediaUrl }],
    },

    // Append-only audit trail shown to customer, seller, rider and admin.
    timeline: [
      {
        status: String,
        at: { type: Date, default: Date.now },
        by: { type: String, enum: ['CUSTOMER', 'SELLER', 'ADMIN', 'RIDER', 'SYSTEM'] },
        byId: mongoose.Schema.Types.ObjectId,
        note: String,
        _id: false,
      },
    ],

    // Window the request was raised against, kept for disputes.
    deliveredAt: Date,
    windowExpiresAt: Date,
  },
  { timestamps: true, toJSON: { getters: true }, toObject: { getters: true } }
);

returnRequestSchema.index({ vendorId: 1, status: 1, createdAt: -1 });
returnRequestSchema.index({ customerId: 1, createdAt: -1 });
returnRequestSchema.index({ 'pickup.riderId': 1, status: 1 });
returnRequestSchema.index({ vendorId: 1, pickupMode: 1, status: 1 });

// RET-xxxxxxxxx, mirroring the ZBC- order ids.
returnRequestSchema.pre('validate', function assignReturnId() {
  if (!this.returnId) {
    this.returnId = `RET-${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;
  }
});

const ReturnRequest = mongoose.model('ReturnRequest', returnRequestSchema);
export default ReturnRequest;
