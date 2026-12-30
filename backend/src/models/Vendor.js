import mongoose from 'mongoose';
import { sanitizeMediaUrl } from '../utils/urlSanitizer.util.js';

const changedFieldSchema = new mongoose.Schema(
  {
    field: String,
    oldValue: mongoose.Schema.Types.Mixed,
    newValue: mongoose.Schema.Types.Mixed,
  },
  { _id: false }
);

const applicationHistorySchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    action: {
      type: String,
      enum: ['SUBMITTED', 'APPROVED', 'REJECTED', 'RESUBMITTED'],
      required: true,
    },
    actionAt: { type: Date, default: Date.now },
    actionByRole: { type: String, enum: ['vendor', 'admin'], required: true },
    actionByAdmin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
    },
    rejectionCategory: String,
    rejectionComment: String,
    changedFields: [changedFieldSchema],
    snapshot: mongoose.Schema.Types.Mixed,
  },
  { _id: true }
);

const documentFieldSchema = {
  fileName: String,
  fileUrl: { type: String, get: sanitizeMediaUrl },
  fileType: String,
  uploadedAt: Date,
  status: {
    type: String,
    enum: ['Pending', 'Verified', 'Rejected', 'Under Review'],
    default: 'Pending',
  },
  rejectionReason: String,
  verifiedAt: Date,
};

const vendorSchema = new mongoose.Schema(
  {
    zeebacId: {
      type: String,
      required: true,
      unique: true,
    },
    storeName: {
      type: String,
      trim: true,
    },
    ownerName: {
      type: String,
      required: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      unique: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
    },
    shopType: {
      type: String,
      set: function(val) {
        if (val && !['Independent Store', 'Chain & Brand'].includes(val)) {
          if (!this.category) this.category = val;
          return 'Independent Store';
        }
        return val;
      },
      enum: ['Independent Store', 'Chain & Brand', null],
    },
    businessType: {
      type: String,
      set: function(val) {
        if (!val) return null;
        const map = {
          manufacturer: 'Manufacturer',
          wholesaler: 'Wholesaler',
          distributor: 'Distributor',
          retailer: 'Retailer',
          Manufacturer: 'Manufacturer',
          Wholesaler: 'Wholesaler',
          Distributor: 'Distributor',
          Retailer: 'Retailer',
        };
        return map[val] || val;
      },
      enum: [
        'Manufacturer', 'Wholesaler', 'Distributor', 'Retailer',
        'manufacturer', 'wholesaler', 'distributor', 'retailer',
        null
      ],
      default: null,
      trim: true,
    },
    retailerSubtype: {
      type: String,
      set: function(val) {
        if (!val) return null;
        const map = {
          independent_store: 'independent_store',
          chain_brand: 'chain_brand',
          'Independent Store': 'independent_store',
          'Chain & Brand': 'chain_brand',
          'Chain Brand': 'chain_brand',
        };
        return map[val] || val;
      },
      enum: ['independent_store', 'chain_brand', 'Independent Store', 'Chain & Brand', 'Chain Brand', null],
      default: null,
      trim: true,
    },
    category: {
      type: String,
    },
    subCategory: {
      type: String,
      trim: true,
    },
    customCategories: [{
      type: String,
      trim: true,
    }],
    description: String,
    businessContactNumber: {
      type: String,
      trim: true,
    },
    businessEmail: {
      type: String,
      trim: true,
      lowercase: true,
    },
    gstNumber: {
      type: String,
    },
    registrationNumber: String,
    udyamNumber: { type: String, trim: true }, // MSME, e.g. UDYAM-UP-00-1234567
    // Owner KYC numbers entered at onboarding (shown to admin next to the uploaded documents)
    aadhaarNumber: { type: String, trim: true },
    panNumber: { type: String, trim: true, uppercase: true },
    fssaiNumber: {
      type: String,
      trim: true,
    },
    fssaiExpiry: { type: String, trim: true }, // YYYY-MM-DD, as printed on the licence
    address: {
      fullAddress: { type: String },
      landmark: String,
      city: { type: String },
      state: { type: String },
      pincode: { type: String },
    },
    location: {
      type: {
        type: String,
        enum: ['Point']
      },
      coordinates: {
        type: [Number], // [longitude, latitude]
      }
    },
    bankDetails: {
      accountHolderName: { type: String },
      bankName: { type: String },
      accountNumber: { type: String },
      ifscCode: { type: String },
      upiId: String,
      isVerified: { type: Boolean, default: false },
      verifiedAt: Date,
      // The exact UPI ID the vendor confirmed with OTP. The UPI ID counts as
      // verified only while bankDetails.upiId still equals this value, so any
      // later change (profile edit, payout form) makes it unverified again.
      upiVerifiedValue: { type: String, default: null },
      upiVerifiedAt: Date,
    },
    upiId: {
      type: String,
      trim: true,
    },
    // Terms & privacy / data-usage consent, accepted once at signup. Stored on
    // the account rather than in device localStorage, so re-installing the app,
    // clearing site data or signing in on another device does NOT re-prompt.
    consent: {
      acceptedAt: Date,
      version: { type: String, default: null },
    },
    // UPI ID the latest Counter QR standee was generated for — lets us warn the
    // vendor to reprint if their UPI ID changes after printing.
    counterQr: {
      vpa: String,
      issuedAt: Date,
    },
    documents: {
      aadhaarPan: documentFieldSchema,
      gstCertificate: documentFieldSchema,
      shopLicense: documentFieldSchema,
      cancelledCheque: documentFieldSchema,
      panCard: documentFieldSchema,
      additionalDoc: documentFieldSchema,
      udyamCertificate: documentFieldSchema,
      trademarkCertificate: documentFieldSchema,
      fssaiCertificate: documentFieldSchema,
    },
    socialLinks: {
      website: String,
      instagram: String,
      facebook: String,
      whatsapp: String,
    },
    // Bounded 0-100 — previously unbounded, so a bad request or bug could set
    // a negative or >100% rate with nothing stopping it from being applied
    // to real transactions.
    cashbackRate: { type: Number, min: 0, max: 100 },

    // ── Smart Cashback & Settlement Ledger Fields ──
    cashbackIssued: {
      type: Number,
      default: 0,
      min: 0,
    },
    cashbackRedeemed: {
      type: Number,
      default: 0,
      min: 0,
    },
    additionalRedemptionLimit: {
      type: Number,
      default: 1000,
      min: 0,
    },
    initialIssuanceLimit: {
      type: Number,
      default: 1000,
      min: 0,
    },
    // Cashback coins (earned + purchased) mirrored from the wallet — drives "inactive at 0 coins"
    cashbackCoins: { type: Number },
    // Free onboarding coins (cashback-only, never withdrawable)
    welcomeCoinsGranted: { type: Boolean, default: false },
    welcomeCoinsAmount: { type: Number, default: 0 },
    welcomeCoinsGrantedAt: { type: Date },
    deliverySettings: {
      deliveryCharge: { type: Number, default: 30, min: 0 },
      freeDeliveryAbove: { type: Number, default: 499, min: 0 },
      packagingCharge: { type: Number, default: 10, min: 0 },
      minOrderAmount: { type: Number, default: 0, min: 0 },
      isDeliveryAvailable: { type: Boolean, default: true },
    },
    // Per-vendor override for how many cashback requests one customer may
    // file at this shop per day — null/unset means "use the platform
    // default" (RewardConfig.dailyCashbackRequestsPerShop). Lets admin raise
    // or lower the limit for a specific high-traffic or high-risk store
    // without changing it for everyone else.
    dailyRequestLimitOverride: { type: Number, min: 1, max: 100, default: null },
    // Unpaid extra-order charges snapshot (maintained by utils/orderDues.util.js).
    // ordersPaused blocks NEW customer online orders only; existing orders are never affected.
    orderDues: {
      pendingAmount: { type: Number, default: 0 },
      pendingCount: { type: Number, default: 0 },
      oldestPendingAt: Date,
      limit: Number,
      ordersPaused: { type: Boolean, default: false, index: true },
      pausedAt: Date,
      lastCollectedAt: Date,
      updatedAt: Date,
    },
    subscription: {
      planType: {
        type: String,
        default: 'None', // label of the purchased plan (admin-defined durations allowed)
      },
      price: { type: Number, default: 0 },
      status: {
        type: String,
        enum: ['ACTIVE', 'EXPIRED', 'NONE'],
        default: 'NONE',
      },
      startDate: Date,
      expiresAt: Date,
      lastRenewedAt: Date,
      expiredAt: Date,
      bonusDaysApplied: { type: Number, default: 0 },
      // Order-quota snapshot taken at purchase time (admin edits to a plan never
      // change what an already-subscribed merchant agreed to).
      planId: String, // SubscriptionPlan id (string: tolerant of legacy values)
      planName: String,
      tierCode: { type: String, default: null },
      freeOrdersPerMonth: { type: Number, default: null }, // null = unlimited (legacy plan)
      extraChargePerOrder: { type: Number, default: 0 },
      // FLAT = rupees, PERCENT = share of each order's item subtotal. Snapshot like the rest.
      extraChargeType: { type: String, default: 'FLAT' },
      // Billing cycles run monthly from this date (IST), e.g. 15 Nov → 14 Dec.
      cycleAnchor: Date,
      // Payment that bought this plan (Razorpay payment id / wallet transaction id)
      paymentId: String,
    },
    // Plans bought while another plan was still running. Each one starts when the
    // plan before it ends (first item = next up). Promoted into `subscription` by
    // activateDueSubscriptions() — a background sweep, plus on-demand checks.
    scheduledSubscriptions: [
      {
        planType: String,
        price: { type: Number, default: 0 },
        planId: String,
        planName: String,
        tierCode: { type: String, default: null },
        freeOrdersPerMonth: { type: Number, default: null },
        extraChargePerOrder: { type: Number, default: 0 },
        extraChargeType: { type: String, default: 'FLAT' },
        durationDays: { type: Number, required: true }, // includes bonusDaysApplied
        bonusDaysApplied: { type: Number, default: 0 },
        paymentId: String,
        paymentRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPayment' },
        purchasedAt: { type: Date, default: Date.now },
        startsAt: { type: Date, required: true }, // planned activation (end of the plan before it)
        expiresAt: { type: Date, required: true },
      },
    ],
    hasUsedNewUserBonus: {
      type: Boolean,
      default: false,
    },
    aadhaar: String,
    pan: String,
    profilePic: {
      type: String,
      get: sanitizeMediaUrl,
    },
    storeCoverImage: {
      type: String,
      get: sanitizeMediaUrl,
    },
    storeImages: [{
      type: String,
      get: sanitizeMediaUrl,
    }],
    operatingHours: {
      type: String,
      default: "Open Daily: 09:00 AM - 10:00 PM",
    },
    isStoreOpen: {
      type: Boolean,
      default: true,
    },
    businessHours: {
      openingTime: String,
      closingTime: String,
      workingDays: [{ type: String, enum: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] }],
    },
    storeLogo: {
      type: String,
      get: sanitizeMediaUrl,
    },
    status: {
      type: String,
      enum: ['Pending', 'Verified', 'Rejected', 'Suspended'],
      default: 'Pending',
    },
    // Fine-grained onboarding workflow state, kept in sync with `status` by the
    // approve/reject/submit controllers. `status` still gates trading/login access;
    // this drives the vendor-facing wizard/status screens and admin filters.
    applicationStatus: {
      type: String,
      enum: ['DRAFT', 'Draft', 'PENDING_REVIEW', 'Pending Review', 'APPROVED', 'Approved', 'REJECTED', 'Rejected', 'RESUBMITTED', 'Resubmitted'],
      default: 'DRAFT',
      set: (val) => (val ? val.toUpperCase().replace(/\s+/g, '_') : val),
    },
    resubmissionCount: { type: Number, default: 0 },
    submittedAt: Date,
    lastSubmittedAt: Date,
    verifiedAt: Date,
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
    },
    rejectedAt: Date,
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
    },
    rejectionReason: String,
    rejectionCategory: {
      type: String,
      enum: ['Incomplete information', 'Invalid document', 'Document unclear', 'Business details mismatch', 'Location issue', 'Verification failed', 'Other'],
    },
    suspensionReason: {
      type: String,
      default: null,
      trim: true,
    },
    suspendedAt: Date,
    suspendedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
    },
    preSuspensionStatus: {
      type: String,
      enum: ['Pending', 'Verified', 'Rejected', null],
      default: null,
    },
    applicationHistory: [applicationHistorySchema],
    stats: {
      totalCustomers: { type: Number, default: 0 },
      totalRevenue: { type: Number, default: 0 },
      avgRating: { type: Number, default: 0 },
      totalReviews: { type: Number, default: 0 },
    },
    rating: { type: Number, default: 0 },
    reviewCount: { type: Number, default: 0 },
    qrCodeUrl: String,
    role: {
      type: String,
      default: 'vendor',
      enum: ['vendor'],
    },
    refreshToken: {
      type: String,
    },
    fcmTokens: [{ type: String }],  // FCM push notification tokens (multiple devices)
    security: {
      biometricEnabled: { type: Boolean, default: false },
      securityPin: { type: String, default: null },
      biometricCredentialId: { type: String, default: null },
    },
  },
  {
    timestamps: true,
    toJSON: { getters: true },
    toObject: { getters: true },
  }
);

vendorSchema.index({ location: "2dsphere" });

const Vendor = mongoose.model('Vendor', vendorSchema);
export default Vendor;
