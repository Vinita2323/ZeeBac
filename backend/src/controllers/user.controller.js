import { getPricingConfig, isGstRegistered } from '../utils/orderPricing.util.js';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import Transaction from '../models/Transaction.js';
import { runInTransaction } from '../utils/sellerSettlement.util.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import CashbackRequest from '../models/CashbackRequest.js';
import Product from '../models/Product.js';
import Referral from '../models/Referral.js';
import RewardConfig from '../models/RewardConfig.js';
import PartnerOffer from '../models/PartnerOffer.js';
import AdminUser from '../models/AdminUser.js';
import OtpVerification from '../models/OtpVerification.js';
import Notification from '../models/Notification.js';
import Order from '../models/Order.js';
import PosBill from '../models/PosBill.js';
import logger from '../utils/logger.js';
import { sendOtpSms } from '../utils/sms.util.js';
import { verifyOtpOnly } from './auth.controller.js';
import { generateZeebacId } from './signup.controller.js';
import { sendNotification } from '../services/notification.service.js';
import { getIO } from '../socket/socket.js';
import { checkAndNotifyFraud, notifyAdmins } from '../utils/adminNotification.js';
import { listActiveCategories, resolveCategory } from '../utils/category.util.js';
import { toCategorySlug } from '../models/Category.js';
import { TEST_OTP, isTestOtpEnabled } from '../utils/testOtp.util.js';
import { calculateCashback } from '../utils/cashback.util.js';
import { creditStoreForRedemption } from '../utils/coinFlows.util.js';
import { submitTopupRequest, TopupError } from '../utils/pointsTopup.util.js';
import { getMinRedeemablePoints, redemptionBlockedReason } from '../utils/pointsPolicy.util.js';
import { debitWallet, creditWallet, debitVendorCashbackCoins, InsufficientBalanceError, DuplicatePaymentError, assertGatewayPaymentNotProcessed } from '../utils/wallet.util.js';
import { claimFirstPurchaseReferralBonus } from '../utils/referral.util.js';
import { getRazorpayInstance, verifyRazorpaySignature, fetchVerifiedPaymentAmount } from '../utils/razorpay.util.js';
import { haversineDistanceMeters } from '../utils/geo.util.js';
import { getStoreVisibilityQuery, getVendorSubscriptionState } from '../utils/subscription.util.js';
import { getVendorRedemptionCapacity } from '../utils/cashbackSettlement.util.js';
import { isManufacturerOrWholesaler } from '../utils/vendorApplication.util.js';
import {
  assertWithinDailyRequestLimit,
  assertNoRecentDuplicateRequest,
  assertCashRequestAllowed,
  DailyLimitExceededError,
  DuplicateRequestError,
  CashLimitExceededError,
  CashLocationRequiredError,
  CashLocationOutOfRangeError,
  HIGH_VALUE_THRESHOLD,
} from '../utils/cashbackRequestLimits.util.js';
import { signQrToken, verifyQrToken, looksLikeQrToken, CUSTOMER_QR_TTL_SECONDS } from '../utils/qr.util.js';
import { performOcrOnBill, matchBillWithSoftwarePos, executeInstantAutoCashbackApproval } from '../services/aiBillVerification.service.js';

// In-flight submission lock to prevent concurrent double/triple submits
const activeSubmissionLocks = new Set();

// ─── Get Customer Profile ───
export const getUserProfile = async (req, res) => {
  try {
    let user = await User.findById(req.user.id).select('-refreshToken -otp -otpExpiry -security.securityPin');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (!user.zeebacId) {
      const assignedId = user.phone === '9335825081' ? 'ZBC-5266' : await generateZeebacId('ZBC', User);
      user.zeebacId = assignedId;
      await User.findByIdAndUpdate(req.user.id, { zeebacId: assignedId });
    }
    const userObj = user.toObject ? user.toObject() : { ...user };
    if (userObj.security) {
      userObj.security.hasPin = !!(await User.findById(req.user.id).select('security.securityPin'))?.security?.securityPin;
    }
    res.status(200).json({ success: true, data: userObj });
  } catch (error) {
    logger.error(`getUserProfile error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Update Customer Location ───
export const updateUserLocation = async (req, res) => {
  try {
    const { latitude, longitude, address, city } = req.body;
    const user = await User.findByIdAndUpdate(
      req.user.id,
      {
        location: {
          coordinates: { latitude, longitude },
          address,
          city
        }
      },
      { returnDocument: 'after' }
    ).select('location zeebacId name');
    res.status(200).json({ success: true, data: user });
  } catch (error) {
    logger.error(`updateUserLocation error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── 1. Send OTP for Customer Bank Account Linking / Updating ───
export const sendUserBankOtp = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const phone = user.phone;
    if (!phone) {
      return res.status(400).json({
        success: false,
        message: 'No registered mobile number found on your account. Please update your profile phone number first.',
      });
    }

    const useDefaultOtp = isTestOtpEnabled();
    const otp = useDefaultOtp ? TEST_OTP : Math.floor(1000 + Math.random() * 9000).toString();

    const salt = await bcrypt.genSalt(10);
    const otpHash = await bcrypt.hash(otp, salt);

    await OtpVerification.deleteMany({ phone, purpose: 'bank_update', role: 'customer' });

    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes validity
    await OtpVerification.create({
      phone,
      otpHash,
      purpose: 'bank_update',
      role: 'customer',
      expiresAt,
    });

    await sendOtpSms(phone, otp);

    const cleanPhone = phone.replace(/\D/g, '');
    const lastDigits = cleanPhone.slice(-4) || 'XXXX';
    const firstDigits = cleanPhone.slice(0, 2) || '';
    const maskedPhone = `+91 ${firstDigits}******${lastDigits}`;

    logger.info(`[sendUserBankOtp] Bank update OTP sent to user ${user._id} (${maskedPhone})`);

    res.status(200).json({
      success: true,
      message: `OTP sent successfully to registered mobile number ${maskedPhone}`,
      maskedPhone,
      expiresAt,
      expiresInSeconds: 300,
      resendAfterSeconds: 45,
    });
  } catch (error) {
    logger.error(`Error in sendUserBankOtp: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Failed to send OTP' });
  }
};

// ─── 2. Verify OTP & Update Linked Account ───
export const updateLinkedAccount = async (req, res) => {
  try {
    const { upiId, bankName, accNo, accountHolderName, ifscCode, otp } = req.body;

    if (!bankName?.trim()) {
      return res.status(400).json({ success: false, message: 'Receiving bank name is required' });
    }
    const cleanAcc = (accNo || '').toString().trim();
    if (!cleanAcc || cleanAcc.length < 4) {
      return res.status(400).json({ success: false, message: 'Valid bank account number is required' });
    }
    if (!otp?.toString().trim()) {
      return res.status(400).json({ success: false, message: 'Verification OTP is required to link bank account' });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (!user.phone) {
      return res.status(400).json({ success: false, message: 'No registered mobile number found' });
    }

    // Verify OTP
    try {
      await verifyOtpOnly(user.phone, otp.toString().trim(), 'bank_update', 'customer');
    } catch (otpErr) {
      return res.status(400).json({ success: false, message: otpErr.message || 'Invalid or expired OTP' });
    }

    // Save Bank Details
    const now = new Date();
    user.bankDetails = {
      accountHolderName: (accountHolderName || user.name || '').trim(),
      bankName: bankName.trim(),
      accountNumber: cleanAcc,
      ifscCode: (ifscCode || '').toString().trim().toUpperCase(),
      upiId: (upiId || '').toString().trim(),
      isVerified: true,
      verifiedAt: now,
    };
    await user.save();

    logger.info(`[updateLinkedAccount] User ${user._id} successfully verified & linked bank account ending in ${cleanAcc.slice(-4)}`);

    res.status(200).json({
      success: true,
      message: 'Bank account verified and linked successfully!',
      data: user.bankDetails,
    });
  } catch (error) {
    logger.error(`updateLinkedAccount error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// ─── Phase 4B: Core Payment Engine ───

// Accepts either a manually-typed Zeebac ID/phone (unchanged behavior) OR a
// signed QR token scanned from a vendor's own QR code (see
// getVendorQrToken in vendor.controller.js). This is what makes
// ScanQRScreen.jsx's camera scan resolve to a real vendor instead of just
// telling the user to type the ID manually.
export const lookupVendorById = async (req, res) => {
  try {
    const rawParam = req.params?.query || req.params?.id || req.params?.vendorId || '';
    const raw = String(rawParam).trim();
    if (!raw) {
      return res.status(400).json({ success: false, message: 'Vendor ID or phone number is required' });
    }

    let vendorFilter;
    if (raw.toLowerCase().startsWith('upi://') || raw.includes('tr=') || raw.includes('pa=')) {
      const trMatch = raw.match(/tr=([^&]+)/i);
      const paMatch = raw.match(/pa=([^&]+)/i);
      if (trMatch) {
        vendorFilter = { status: 'Verified', zeebacId: decodeURIComponent(trMatch[1]).toUpperCase() };
      } else if (paMatch) {
        vendorFilter = { status: 'Verified', 'bankDetails.upiId': decodeURIComponent(paMatch[1]).toLowerCase() };
      } else {
        vendorFilter = { status: 'Verified', $or: [{ zeebacId: raw.toUpperCase() }, { phone: raw }] };
      }
    } else if (looksLikeQrToken(raw)) {
      let decoded;
      try {
        decoded = verifyQrToken(raw);
      } catch {
        return res.status(400).json({ success: false, message: 'This QR code has expired or is invalid. Ask the vendor to refresh it.' });
      }
      if (decoded.type !== 'vendor') {
        return res.status(400).json({ success: false, message: 'That QR code is not a vendor QR.' });
      }
      vendorFilter = { status: 'Verified', zeebacId: decoded.zeebacId };
    } else {
      const normalized = raw.toUpperCase().replace(/\s/g, '');
      const withoutHyphen = normalized.replace(/-/g, '');
      const withHyphen = withoutHyphen.replace(/^([A-Z]+)(\d+)$/, '$1-$2');
      const idVariants = Array.from(new Set([raw.toUpperCase(), normalized, withoutHyphen, withHyphen]));

      vendorFilter = {
        status: 'Verified',
        $or: [
          { zeebacId: { $in: idVariants } },
          { phone: raw }
        ]
      };
    }

    const vendor = await Vendor.findOne(vendorFilter)
      .select('zeebacId storeName businessType category subCategory customCategories cashbackRate phone address storeLogo profilePic storeCoverImage storeImages isStoreOpen description operatingHours businessHours stats socialLinks subscription shopType location deliverySettings cashbackIssued cashbackRedeemed additionalRedemptionLimit cashbackCoins initialIssuanceLimit gstNumber');

    if (!vendor) {
      return res.status(404).json({ success: false, message: 'No verified vendor found with this ID or phone.' });
    }

    if (isManufacturerOrWholesaler(vendor.businessType)) {
      return res.status(403).json({
        success: false,
        message: 'This store is a wholesale supplier accessible only to registered retail merchants.',
        isWholesaleOnly: true,
      });
    }

    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const balance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, balance);

    const vendorObj = vendor.toObject ? vendor.toObject() : vendor;
    vendorObj.isStoreInactive = !subState.isStoreVisible;
    vendorObj.isStoreVisible = subState.isStoreVisible;
    vendorObj.cashbackBlocked = subState.cashbackBlocked;
    vendorObj.cashbackBlockedReason = subState.cashbackBlockedReason;
    vendorObj.subscriptionState = subState;

    // Attach Smart Cashback Redemption Capacity & Limits
    vendorObj.redemptionCapacity = getVendorRedemptionCapacity(vendor);

    const totalReviews = vendor.stats?.totalReviews || 0;
    const avgRating = vendor.stats?.avgRating || 0;
    vendorObj.rating = totalReviews > 0 ? avgRating : (vendor.rating || 4.5);
    vendorObj.reviewCount = totalReviews;

    // Attach Admin configured Order GST Tax Percentage
    // Same pricing source the backend uses when creating the order (utils/orderPricing.util.js):
    // delivery fee / platform fee / GST are set by admin; packaging by the seller.
    const rewardConfig = await RewardConfig.findOne();
    const pricing = getPricingConfig(rewardConfig);
    // GST is charged per product (Product.gst); this admin rate is only the
    // fallback for a product that carries no rate of its own, and the flag is
    // the platform-wide on/off switch.
    vendorObj.platformTaxPercent = pricing.taxPercent;
    vendorObj.platformTaxEnabled = Boolean(rewardConfig?.enableOrderTax);
    // A seller without a valid GSTIN must not collect GST separately, so the
    // cart shows no tax line for their store at all.
    vendorObj.gstRegistered = isGstRegistered(vendor);
    // Only needed for the check above; the number itself is not sent to customers.
    delete vendorObj.gstNumber;
    vendorObj.platformFee = { fixed: pricing.platformFeeFixed, percent: pricing.platformFeePercent };
    vendorObj.deliverySettings = {
      ...(vendorObj.deliverySettings || {}),
      deliveryCharge: pricing.deliveryCharge,
      freeDeliveryAbove: pricing.freeDeliveryAbove,
    };

    res.status(200).json({ success: true, data: vendorObj });
  } catch (error) {
    logger.error(`lookupVendorById error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getMyQrToken = async (req, res) => {
  try {
    const customer = await User.findById(req.user.id).select('zeebacId');
    if (!customer) return res.status(404).json({ success: false, message: 'User not found' });

    const token = signQrToken({ type: 'customer', id: customer._id, zeebacId: customer.zeebacId }, CUSTOMER_QR_TTL_SECONDS);
    res.status(200).json({ success: true, data: { token, expiresIn: CUSTOMER_QR_TTL_SECONDS } });
  } catch (error) {
    logger.error(`getMyQrToken error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// A customer declaring "I paid cash" used to move real money instantly with
// no vendor confirmation of any kind — any logged-in customer could submit
// any verified vendor's public zeebacId and drain their wallet on demand.
// This now creates a CashbackRequest (the same model/approval pipeline
// already used for receipt claims) so a vendor has to confirm the payment
// A customer declaring "I paid cash" used to move real money instantly with
// no vendor confirmation of any kind — any logged-in customer could submit
// any verified vendor's public zeebacId and drain their wallet on demand.
// This now creates a CashbackRequest with a 3-digit verification code sent to
// the vendor so the customer can enter it for auto-approval.
export const createCustomerTransaction = async (req, res) => {
  try {
    const { vendorZeebacId, amount, paymentMethod, latitude, longitude } = req.body;

    if (!vendorZeebacId || !amount || amount < 1) {
      return res.status(400).json({ success: false, message: 'vendorZeebacId and amount (>=1) required' });
    }

    const vendor = await Vendor.findOne({ zeebacId: vendorZeebacId.toUpperCase(), status: 'Verified' });
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found or not verified' });
    }

    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, vendorBalance);

    if (!subState.isSubActive) {
      return res.status(400).json({
        success: false,
        message: 'Cashback blocked due to subscription expiry'
      });
    }

    const customer = await User.findById(req.user.id);
    if (!customer || customer.status !== 'Active') {
      return res.status(403).json({ success: false, message: 'Customer account is not active' });
    }

    await assertWithinDailyRequestLimit(customer._id, vendor);
    await assertNoRecentDuplicateRequest(customer._id, vendor._id, parseFloat(amount));

    // Zero-Fraud Cash Mode Restrictions:
    // 1. Max ₹1,000 limit
    // 2. Nearby location check (within 300m)
    let geoResult = { distanceFromVendorMeters: null };
    const isCashPayment = !paymentMethod || paymentMethod === 'Cash';
    if (isCashPayment) {
      geoResult = await assertCashRequestAllowed({
        customerId: customer._id,
        vendor,
        amount,
        latitude,
        longitude,
        haversineDistanceMeters,
      });
    }

    const cashbackAmount = calculateCashback(amount, vendor.cashbackRate);

    // Generate 4-character verification code starting with 'Z' for cash requests (e.g. Z584)
    const verificationCode = 'Z' + Math.floor(100 + Math.random() * 900);
    const verificationExpiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 mins validity

    let location = undefined;
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      location = { type: 'Point', coordinates: [lng, lat] };
    }

    // Cancel and supersede any existing unverified Pending cash claims from this customer at this vendor
    const existingPendingCash = await CashbackRequest.find({
      customerId: customer._id,
      vendorId: vendor._id,
      requestType: 'cash_claim',
      status: 'Pending',
    });

    if (existingPendingCash.length > 0) {
      const prevIds = existingPendingCash.map(r => r._id);
      await CashbackRequest.updateMany(
        { _id: { $in: prevIds } },
        { status: 'Cancelled', rejectionReason: 'Superseded by newer cash request' }
      );

      // Mark old unread notifications as read so vendor notification bell doesn't have stale OTPs
      await Notification.updateMany(
        { referenceId: { $in: prevIds }, recipientId: vendor._id },
        { isRead: true, readAt: new Date() }
      ).catch(() => {});

      // Notify vendor sockets to remove old cards immediately
      try {
        for (const oldReq of existingPendingCash) {
          getIO()?.to(`vendor_${vendor._id}`).emit('cash_request_verified', {
            requestId: oldReq._id,
            verificationCode: oldReq.verificationCode,
          });
          getIO()?.to(`user_${vendor._id}`).emit('cash_request_verified', {
            requestId: oldReq._id,
            verificationCode: oldReq.verificationCode,
          });
        }
      } catch (err) {
        logger.warn(`Failed to emit cash_request_verified for superseded requests: ${err.message}`);
      }
    }

    const request = await CashbackRequest.create({
      customerId: customer._id,
      vendorId: vendor._id,
      amount: parseFloat(amount),
      requestType: 'cash_claim',
      paymentMethod: paymentMethod || 'Cash',
      status: 'Pending',
      verificationCode,
      verificationExpiresAt,
      location,
      distanceFromVendorMeters: geoResult.distanceFromVendorMeters,
    });

    // 1. Send OTP Notification to Vendor
    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'approval',
      title: `🔑 OTP: ${verificationCode} | Amount: ₹${amount}`,
      message: `Cash OTP: ${verificationCode} • Share with ${customer.name || customer.phone} (Cashback: ₹${cashbackAmount} on ₹${amount} cash)`,
      icon: 'pin',
      referenceId: request._id,
      referenceType: 'cashback_request',
      data: {
        requestId: request._id.toString(),
        verificationCode,
        amount: String(amount),
        cashbackAmount: String(cashbackAmount),
        isCashMode: 'true',
      },
    });

    // 2. Send Status Notification to Customer (WITHOUT the secret verification code)
    sendNotification({
      recipientId: customer._id,
      recipientType: 'customer',
      fcmTokens: customer.fcmTokens || [],
      type: 'approval',
      title: `⏳ Cash Request Sent: ₹${amount}`,
      message: `Your cash claim of ₹${amount} was sent to ${vendor.storeName}. Please ask the merchant at the billing counter for the secret code to auto-approve your ₹${cashbackAmount} cashback.`,
      icon: 'pin',
      referenceId: request._id,
      referenceType: 'cashback_request',
      data: {
        requestId: request._id.toString(),
        amount: String(amount),
        cashbackAmount: String(cashbackAmount),
        isCashMode: 'true',
      },
    });

    try {
      getIO()?.to(`vendor_${vendor._id}`).emit('new_cash_request', {
        requestId: request._id,
        customerName: customer.name || customer.phone,
        amount: parseFloat(amount),
        cashbackAmount,
        verificationCode,
        paymentMethod: 'Cash',
      });
      getIO()?.to(`user_${vendor._id}`).emit('new_cash_request', {
        requestId: request._id,
        customerName: customer.name || customer.phone,
        amount: parseFloat(amount),
        cashbackAmount,
        verificationCode,
        paymentMethod: 'Cash',
      });
      getIO()?.to(`user_${customer._id}`).emit('cash_request_sent', {
        requestId: request._id,
        amount: parseFloat(amount),
        vendorName: vendor.storeName,
      });
    } catch (socketErr) {
      logger.warn(`Socket emit error for vendor ${vendor._id}: ${socketErr.message}`);
    }

    res.status(201).json({
      success: true,
      message: `Request sent to vendor! Ask the merchant at the billing counter for the OTP code to auto-approve.`,
      data: {
        requestId: request._id,
        amount: request.amount,
        estimatedCashback: cashbackAmount,
        vendorName: vendor.storeName,
        status: request.status,
      },
    });
  } catch (error) {
    if (
      error instanceof DailyLimitExceededError ||
      error instanceof DuplicateRequestError
    ) {
      return res.status(429).json({ success: false, message: error.message });
    }
    if (
      error instanceof CashLimitExceededError ||
      error instanceof CashLocationRequiredError ||
      error instanceof CashLocationOutOfRangeError
    ) {
      return res.status(400).json({ success: false, message: error.message });
    }
    logger.error(`createCustomerTransaction error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Customer enters the 3-digit verification code received from the vendor for instant auto-approval
export const verifyCashbackRequestCode = async (req, res) => {
  const { id } = req.params;
  const { code } = req.body;

  if (!code || !code.toString().trim()) {
    return res.status(400).json({ success: false, message: '3-digit verification code is required' });
  }

  const cleanCode = code.toString().trim();
  const session = await mongoose.startSession();

  try {
    const request = await CashbackRequest.findOne({
      _id: id,
      customerId: req.user.id,
      status: 'Pending',
    }).populate('vendorId').populate('customerId');

    if (!request) {
      const existing = await CashbackRequest.findOne({ _id: id, customerId: req.user.id });
      if (existing && existing.status === 'Approved') {
        return res.status(400).json({ success: false, message: 'This request has already been approved' });
      }
      return res.status(404).json({ success: false, message: 'Pending cashback request not found' });
    }

    const userCode = cleanCode.toUpperCase();
    const expectedCode = (request.verificationCode || '').toUpperCase();
    const isCodeMatch = (userCode === expectedCode) ||
                        (userCode === `Z${expectedCode}`) ||
                        (`Z${userCode}` === expectedCode) ||
                        (userCode.replace(/^Z/, '') === expectedCode.replace(/^Z/, ''));

    if (!isCodeMatch) {
      return res.status(400).json({
        success: false,
        message: 'Invalid verification code. Please ask the vendor for the code (e.g. Z584).',
      });
    }

    if (request.verificationExpiresAt && request.verificationExpiresAt < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Verification code has expired. Please submit a new request.',
      });
    }

    const vendor = request.vendorId;
    const customer = request.customerId;

    // Check vendor wallet & subscription
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, vendorBalance);

    if (!subState.isSubActive) {
      return res.status(400).json({ success: false, message: 'Cashback blocked due to vendor subscription expiry' });
    }

    const cashbackAmount = calculateCashback(request.amount, vendor.cashbackRate);

    if (vendorBalance < cashbackAmount) {
      return res.status(400).json({ success: false, message: 'Vendor wallet balance is too low for this cashback payout' });
    }

    const lockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24-hr withdrawal lock
    const transactionId = `TX-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
    let txn = null;
    let referralAward = null;
    let customerNewBalance = 0;

    await session.withTransaction(async () => {
      // 1. Mark request as Approved
      request.status = 'Approved';
      request.lockedUntil = lockedUntil;
      await request.save({ session });

      // 2. Create Transaction Ledger Entry
      const createdTx = await Transaction.create([{
        transactionId,
        customerId: customer._id,
        customerZeebacId: customer.zeebacId,
        customerPhone: customer.phone,
        customerName: customer.name,
        vendorId: vendor._id,
        vendorZeebacId: vendor.zeebacId,
        vendorName: vendor.storeName,
        vendorPhone: vendor.phone,
        vendorCategory: vendor.category,
        type: 'receipt_claim',
        initiatedBy: 'customer',
        source: 'customer_request',
        amount: parseFloat(request.amount),
        cashbackPercent: vendor.cashbackRate,
        cashbackAmount,
        paymentMethod: 'Cash',
        status: 'Approved',
        hasReceipt: false,
      }], { session });
      txn = createdTx[0];

      // 3. Debit Vendor Wallet
      await debitWallet({
        session,
        ownerId: vendor._id,
        ownerType: 'Vendor',
        amount: cashbackAmount,
        category: 'cashback',
        description: `Approved cash cashback for ${customer.name || customer.phone} (Code Verified)`,
        referenceId: txn._id,
        referenceType: 'Transaction',
      });

      // 4. Credit Customer Wallet with 24-hr lock
      const walletRes = await creditWallet({
        session,
        ownerId: customer._id,
        ownerType: 'User',
        ownerZeebacId: customer.zeebacId,
        amount: cashbackAmount,
        category: 'cashback',
        description: `Cashback approved from ${vendor.storeName} (Cash Payment)`,
        referenceId: txn._id,
        referenceType: 'Transaction',
        lockedUntil,
      });
      customerNewBalance = walletRes.balance;

      // 5. Update vendor total revenue stats
      await Vendor.findByIdAndUpdate(vendor._id, { $inc: { 'stats.totalRevenue': parseFloat(request.amount) } }, { session });

      // 6. Referral reward check
      referralAward = await claimFirstPurchaseReferralBonus({ session, customer });
    });

    // Notify Customer
    sendNotification({
      recipientId: customer._id,
      recipientType: 'customer',
      fcmTokens: customer.fcmTokens || [],
      type: 'credit',
      title: '✅ Cashback Credited: ₹' + cashbackAmount,
      message: `₹${cashbackAmount} cashback from ${vendor.storeName} credited! (Locked for 24h from bank withdrawal)`,
      icon: 'check_circle',
      referenceId: txn._id,
      referenceType: 'transaction',
      data: {
        cashbackAmount: String(cashbackAmount),
        amount: String(request.amount),
        vendorName: vendor.storeName,
      },
    });

    // Notify Vendor with type 'credit' (renders green)
    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'credit',
      title: '✅ Cashback Successful: ₹' + cashbackAmount,
      message: `${customer.name || customer.phone}'s ₹${cashbackAmount} cashback auto-approved via OTP code ${cleanCode}.`,
      icon: 'verified',
      referenceId: txn._id,
      referenceType: 'transaction',
      data: {
        requestId: request._id.toString(),
        cashbackAmount: String(cashbackAmount),
        amount: String(request.amount),
        status: 'Approved',
        verificationCode: cleanCode,
      },
    });

    try {
      getIO()?.to(`customer_${customer._id}`).emit('cashback_approved', {
        requestId: request._id,
        cashbackAmount,
        amount: request.amount,
        vendorName: vendor.storeName,
        transactionId: txn.transactionId,
      });
      getIO()?.to(`vendor_${vendor._id}`).emit('cash_request_verified', {
        requestId: request._id,
        customerName: customer.name || customer.phone,
        cashbackAmount,
        amount: request.amount,
        verificationCode: cleanCode,
      });
    } catch (socketErr) {
      logger.warn(`Socket emit error on verification: ${socketErr.message}`);
    }

    if (referralAward) {
      sendNotification({
        recipientId: referralAward.referrerId,
        recipientType: 'customer',
        fcmTokens: referralAward.referrerFcmTokens,
        type: 'referral',
        title: '🎊 Referral Bonus Credited!',
        message: `₹${referralAward.rewardAmount} added to your wallet for referring ${customer.name || customer.phone}!`,
        icon: 'group_add',
        referenceId: referralAward.referralId,
        referenceType: 'Referral',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Cashback approved successfully! Locked for 24 hours for withdrawal safety.',
      data: {
        requestId: request._id,
        cashbackAmount,
        lockedUntil,
        status: 'Approved',
        transactionId: txn.transactionId,
        newWalletBalance: customerNewBalance,
      }
    });
  } catch (error) {
    logger.error(`verifyCashbackRequestCode error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  } finally {
    session.endSession();
  }
};

// 1. Create Razorpay Order
export const createRazorpayOrder = async (req, res) => {
  try {
    const { amount, vendorZeebacId } = req.body;
    if (!amount || amount < 1) return res.status(400).json({ success: false, message: 'Invalid amount' });

    // --- Strict Vendor Subscription & Balance Check ---
    if (vendorZeebacId) {
      const vendor = await Vendor.findOne({ zeebacId: vendorZeebacId.toUpperCase(), status: 'Verified' });
      if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found or not verified' });
      
      let vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
      const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
      const subState = getVendorSubscriptionState(vendor, vendorBalance);

      if (!subState.isSubActive) {
        return res.status(400).json({
          success: false,
          message: 'Cashback blocked due to subscription expiry'
        });
      }
    }
    // -----------------------------------

    const options = {
      amount: Math.round(amount * 100), // paise
      currency: "INR",
      receipt: `rcpt_${Date.now()}` // Max length is 40 chars
    };

    const order = await getRazorpayInstance().orders.create(options);
    if (!order) return res.status(500).json({ success: false, message: 'Failed to create order' });

    res.status(200).json({
      success: true,
      data: {
        id: order.id,
        amount: order.amount,
        key: process.env.RAZORPAY_KEY_ID
      }
    });
  } catch (error) {
    const errorMsg = error.error ? error.error.description : error.message;
    logger.error(`Error in createRazorpayOrder (Customer): ${errorMsg}`);
    if (errorMsg?.toLowerCase().includes('authentication failed')) {
      return res.status(400).json({
        success: false,
        message: 'Online payment gateway is temporarily updating credentials. Please select Cash Mode or Wallet to complete payment with merchant.',
      });
    }
    res.status(500).json({ success: false, message: errorMsg || 'Server Error' });
  }
};

// 2. Verify Razorpay Payment & Process Transaction
//
// Previously trusted the client's own `amount` field for both the
// Transaction record and every wallet movement — the signature never covers
// amount at all, so a real ₹1 payment could be verified and then processed
// as if it were any amount the client claimed. Also had no protection
// against the same payment being verified (and credited) twice.
export const verifyRazorpayAndCreateTransaction = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, vendorZeebacId, paymentMethod } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !vendorZeebacId) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }

    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    // Trust Razorpay's own record of what was actually captured, not the client.
    const verifiedAmount = await fetchVerifiedPaymentAmount(razorpay_payment_id);

    const vendor = await Vendor.findOne({ zeebacId: vendorZeebacId.toUpperCase(), status: 'Verified' });
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found or not verified' });
    const customer = await User.findById(req.user.id);

    const cashbackAmount = calculateCashback(verifiedAmount, vendor.cashbackRate);
    const transactionId = `TX-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;

    let txn;
    let referralAward = null;

    await session.withTransaction(async () => {
      await assertGatewayPaymentNotProcessed(session, razorpay_payment_id);

      const created = await Transaction.create([{
        transactionId, customerId: customer._id, customerZeebacId: customer.zeebacId,
        customerPhone: customer.phone, customerName: customer.name,
        vendorId: vendor._id, vendorZeebacId: vendor.zeebacId,
        vendorName: vendor.storeName, vendorPhone: vendor.phone,
        vendorCategory: vendor.category, type: 'qr_cashback',
        initiatedBy: 'customer', source: 'customer_request',
        amount: verifiedAmount, cashbackPercent: vendor.cashbackRate,
        cashbackAmount, paymentMethod, status: 'Approved',
      }], { session });
      txn = created[0];

      // Real money received → the store's cash earnings (withdrawable). This row carries the
      // Razorpay payment id, whose unique index blocks any second credit for the same payment.
      await creditWallet({
        session, ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId,
        amount: verifiedAmount, category: 'payment_received',
        description: `Payment received from ${customer.name} (Razorpay)`,
        referenceId: txn._id, referenceType: 'Transaction',
        gateway: { gatewayName: 'Razorpay', gatewayOrderId: razorpay_order_id, gatewayPaymentId: razorpay_payment_id },
      });

      // Cashback is funded from the store's coins only (earned, then purchased) and stops at zero.
      const funded = await debitVendorCashbackCoins({
        session, vendorId: vendor._id, ownerZeebacId: vendor.zeebacId,
        amount: cashbackAmount, category: 'cashback',
        description: `Cashback given to ${customer.name}`,
        referenceId: txn._id, referenceType: 'Transaction',
      });
      if (funded.amount < cashbackAmount) {
        await Transaction.updateOne({ _id: txn._id }, { $set: { cashbackAmount: funded.amount } }, { session });
        txn.cashbackAmount = funded.amount;
      }
      if (funded.amount > 0) {
        await creditWallet({
          session, ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId,
          amount: funded.amount, category: 'cashback',
          description: `Cashback from ${vendor.storeName}`,
          referenceId: txn._id, referenceType: 'Transaction',
        });
      }

      await Vendor.findByIdAndUpdate(vendor._id, { $inc: { 'stats.totalRevenue': verifiedAmount } }, { session });

      referralAward = await claimFirstPurchaseReferralBonus({ session, customer });
    });

    // Update User's Recent Vendors (max 10) — not money-critical, fine outside the transaction.
    await User.findByIdAndUpdate(req.user.id, { $pull: { recentVendors: vendor._id } });
    await User.findByIdAndUpdate(req.user.id, {
      $push: { recentVendors: { $each: [vendor._id], $position: 0, $slice: 10 } }
    });

    if (referralAward) {
      sendNotification({
        recipientId: referralAward.referrerId,
        recipientType: 'customer',
        fcmTokens: referralAward.referrerFcmTokens,
        type: 'referral',
        title: '🎊 Referral Bonus Credited!',
        message: `₹${referralAward.rewardAmount} has been added to your wallet because ${referralAward.customerName} made their first purchase using your referral!`,
        icon: 'group_add',
        referenceId: referralAward.referralId,
        referenceType: 'Referral',
      });
    }

    checkAndNotifyFraud(txn).catch(e => logger.error('Fraud check failed', e));

    const customerWallet = await Wallet.findOne({ ownerId: customer._id, ownerType: 'User' });

    res.status(200).json({
      success: true,
      data: {
        transaction: {
          transactionId: txn.transactionId,
          amount: txn.amount,
          cashbackAmount: txn.cashbackAmount,
          cashbackPercent: txn.cashbackPercent,
          status: txn.status,
          timestamp: txn.timestamp,
        },
        cashbackEarned: txn.cashbackAmount,
        newWalletBalance: customerWallet?.balance,
        vendorName: vendor.storeName
      }
    });
  } catch (error) {
    if (error instanceof DuplicatePaymentError || error.code === 11000) {
      return res.status(409).json({ success: false, message: 'This payment has already been processed.' });
    }
    logger.error(`verifyRazorpayAndCreateTransaction error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  } finally {
    session.endSession();
  }
};

// ─── Phase 4C: Vendor Discovery ───

// 1. Search vendors by name, category, or zeebacId with relevancy ranking
export const searchVendors = async (req, res) => {
  try {
    const rawQ = req.query.q || req.query.query || '';
    const q = rawQ.trim();
    const { lat, lng } = req.query;

    let baseQuery = {};
    if (q) {
      const escapedQ = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      // Also search products to find vendors selling items matching the search
      let productVendorIds = [];
      try {
        const matchingProducts = await Product.find({
          $or: [
            { name: { $regex: escapedQ, $options: "i" } },
            { description: { $regex: escapedQ, $options: "i" } },
            { category: { $regex: escapedQ, $options: "i" } },
            { brand: { $regex: escapedQ, $options: "i" } }
          ],
          isActive: true
        }).select("vendorId").lean();

        productVendorIds = matchingProducts.map(p => p.vendorId).filter(Boolean);
      } catch (prodErr) {
        logger.warn(`Failed searching products in searchVendors: ${prodErr.message}`);
      }

      const orConditions = [
        { storeName: { $regex: escapedQ, $options: "i" } },
        { ownerName: { $regex: escapedQ, $options: "i" } },
        { zeebacId: { $regex: escapedQ, $options: "i" } },
        { category: { $regex: escapedQ, $options: "i" } },
        { subCategory: { $regex: escapedQ, $options: "i" } },
        { phone: { $regex: escapedQ, $options: "i" } },
      ];

      if (productVendorIds.length > 0) {
        orConditions.push({ _id: { $in: productVendorIds } });
      }

      baseQuery = { $or: orConditions };
    }
    const query = getStoreVisibilityQuery(baseQuery);

    if (lat && lng) {
      // Global search, but nearest first
      query.location = {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [parseFloat(lng), parseFloat(lat)]
          }
        }
      };
    }

    const vendors = await Vendor.find(query)
      .select('storeName ownerName category subCategory cashbackRate address stats storeLogo profilePic storeCoverImage storeImages zeebacId location subscription shopType phone operatingHours businessHours')
      .limit(50);

    const visibleVendors = vendors
      .filter(vendor => {
        const state = getVendorSubscriptionState(vendor);
        return state.isStoreVisible;
      })
      .map(vendor => {
        const vObj = vendor.toObject ? vendor.toObject() : { ...vendor };
        const state = getVendorSubscriptionState(vendor);
        vObj.isStoreVisible = state.isStoreVisible;
        vObj.inGracePeriod = state.inGracePeriod;
        vObj.cashbackBlocked = state.cashbackBlocked;
        vObj.subscriptionState = state;
        const totalReviews = vendor.stats?.totalReviews || 0;
        const avgRating = vendor.stats?.avgRating || 0;
        vObj.rating = totalReviews > 0 ? avgRating : (vendor.rating || 4.5);
        vObj.reviewCount = totalReviews;
        return vObj;
      });

    // Relevancy ranking: Pin exact and prefix matches on storeName to the top
    if (q) {
      const lowerQ = q.toLowerCase();
      visibleVendors.sort((a, b) => {
        const aName = (a.storeName || '').toLowerCase();
        const bName = (b.storeName || '').toLowerCase();
        const aId = (a.zeebacId || '').toLowerCase();
        const bId = (b.zeebacId || '').toLowerCase();
        const aOwner = (a.ownerName || '').toLowerCase();
        const bOwner = (b.ownerName || '').toLowerCase();

        // 1. Exact match on store name or zeebacId
        const aExact = aName === lowerQ || aId === lowerQ;
        const bExact = bName === lowerQ || bId === lowerQ;
        if (aExact && !bExact) return -1;
        if (!aExact && bExact) return 1;

        // 2. Starts with search query in store name
        const aStarts = aName.startsWith(lowerQ);
        const bStarts = bName.startsWith(lowerQ);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;

        // 3. Store name contains search query
        const aContains = aName.includes(lowerQ);
        const bContains = bName.includes(lowerQ);
        if (aContains && !bContains) return -1;
        if (!aContains && bContains) return 1;

        // 4. Starts with in owner name
        const aOwnerStarts = aOwner.startsWith(lowerQ);
        const bOwnerStarts = bOwner.startsWith(lowerQ);
        if (aOwnerStarts && !bOwnerStarts) return -1;
        if (!aOwnerStarts && bOwnerStarts) return 1;

        // 5. Contains in owner name
        const aOwnerContains = aOwner.includes(lowerQ);
        const bOwnerContains = bOwner.includes(lowerQ);
        if (aOwnerContains && !bOwnerContains) return -1;
        if (!aOwnerContains && bOwnerContains) return 1;

        return 0;
      });
    }
      
    res.status(200).json({ success: true, data: visibleVendors });
  } catch (error) {
    logger.error(`searchVendors error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 1.5 The customer-facing category strip.
//
// Admin-owned, end to end. This used to merge three unrelated sources -- a
// hardcoded list in the app, `Vendor.distinct('shopType')` and
// `Vendor.distinct('category')` -- so "Independent Store" and "Chain & Brand",
// which describe a business structure and not something anyone shops for,
// appeared to customers as categories, and no admin action could remove them.
// Now the Category collection is the only source: its order, its icons, its
// names, its active flag.
export const getCategories = async (req, res) => {
  try {
    // Visibility depends on subscription state, which is computed per vendor
    // rather than stored, so the stores have to be walked to be counted.
    const visQuery = getStoreVisibilityQuery();
    const vendors = await Vendor.find(visQuery).select('category subscription status');

    const liveCount = new Map();
    for (const vendor of vendors) {
      if (!getVendorSubscriptionState(vendor).isStoreVisible) continue;
      const slug = toCategorySlug(vendor.category);
      if (!slug) continue;
      liveCount.set(slug, (liveCount.get(slug) || 0) + 1);
    }

    // Admin order, admin icons. A category with no visible store is left out so
    // a customer never taps a chip into an empty screen.
    const categories = (await listActiveCategories())
      .map((c) => ({ ...c, storeCount: liveCount.get(c.slug) || 0 }))
      .filter((c) => c.storeCount > 0);

    res.status(200).json({ success: true, data: categories });
  } catch (error) {
    logger.error(`getCategories error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 2. Get vendors by category (or all)
export const getVendorsByCategory = async (req, res) => {
  try {
    const { name } = req.params;
    const { lat, lng, shopType } = req.query;

    let query = {};
    if (name && name !== 'All') {
      // `name` is a category slug (or, for older clients, a display name).
      // Resolving it through the Category collection means a customer who
      // taps a chip gets exactly the stores the admin put in that category,
      // and that renaming a category in the admin panel does not strand the
      // vendors already filed under it.
      const category = await resolveCategory(name);
      if (!category) {
        // Not a category the admin has: an empty list is the honest answer.
        // Previously an unknown value fell through to `query.category = name`
        // and quietly matched nothing anyway, with no way to tell the two
        // apart.
        return res.status(200).json({ success: true, data: [] });
      }
      query.category = category.name;
    }

    // Business structure is a separate axis and never a category. It used to
    // be smuggled through the same parameter, which is why "Independent Store"
    // showed up in the customer's category strip.
    if (shopType === 'Independent Store' || shopType === 'Chain & Brand') {
      query.shopType = shopType;
    }
    
    query = getStoreVisibilityQuery(query);
    
    if (lat && lng) {
      // 70km max radius for Explore (Nearby)
      query.location = {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [parseFloat(lng), parseFloat(lat)]
          },
          $maxDistance: 50000 // 50 kilometers
        }
      };
    }
    
    const vendors = await Vendor.find(query)
      .select('storeName category subCategory cashbackRate address stats storeLogo profilePic storeCoverImage storeImages zeebacId location subscription shopType operatingHours businessHours')
      .limit(50);

    const visibleVendors = vendors
      .filter(vendor => {
        const state = getVendorSubscriptionState(vendor);
        return state.isStoreVisible;
      })
      .map(vendor => {
        const vObj = vendor.toObject ? vendor.toObject() : { ...vendor };
        const state = getVendorSubscriptionState(vendor);
        vObj.isStoreVisible = state.isStoreVisible;
        vObj.inGracePeriod = state.inGracePeriod;
        vObj.cashbackBlocked = state.cashbackBlocked;
        vObj.subscriptionState = state;
        const totalReviews = vendor.stats?.totalReviews || 0;
        const avgRating = vendor.stats?.avgRating || 0;
        vObj.rating = totalReviews > 0 ? avgRating : (vendor.rating || 4.5);
        vObj.reviewCount = totalReviews;
        return vObj;
      });
      
    res.status(200).json({ success: true, data: visibleVendors });
  } catch (error) {
    logger.error(`getVendorsByCategory error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 3. Toggle favorite vendor
export const toggleFavoriteVendor = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    const { vendorId } = req.params;
    
    // Check if the vendor is already a favorite
    const isFav = user.favoriteVendors && user.favoriteVendors.some(id => id.toString() === vendorId);
    
    if (isFav) {
      // Remove from favorites
      user.favoriteVendors = user.favoriteVendors.filter(id => id.toString() !== vendorId);
    } else {
      // Add to favorites
      user.favoriteVendors = [...(user.favoriteVendors || []), vendorId];
    }
    
    await user.save();
    res.status(200).json({ success: true, isFavorite: !isFav });
  } catch (error) {
    logger.error(`toggleFavoriteVendor error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 4. Get user's favorite vendors
export const getFavoriteVendors = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).populate('favoriteVendors', 'storeName category cashbackRate address storeLogo zeebacId');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    res.status(200).json({ success: true, data: user.favoriteVendors || [] });
  } catch (error) {
    logger.error(`getFavoriteVendors error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Product wishlist (separate from saved stores) ───

const MAX_FAVORITE_PRODUCTS = 500;

// 5. Toggle a product in the customer's wishlist
export const toggleFavoriteProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product' });
    }
    const user = await User.findById(req.user.id).select('favoriteProducts').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const saved = (user.favoriteProducts || []).some((id) => String(id) === productId);
    if (saved) {
      await User.updateOne({ _id: req.user.id }, { $pull: { favoriteProducts: productId } });
      return res.status(200).json({ success: true, isFavorite: false });
    }

    // Only something the customer could actually buy can be saved.
    const exists = await Product.exists({ _id: productId, isActive: true });
    if (!exists) return res.status(404).json({ success: false, message: 'This product is no longer available.' });
    if ((user.favoriteProducts || []).length >= MAX_FAVORITE_PRODUCTS) {
      return res.status(400).json({ success: false, message: `Your wishlist is full (${MAX_FAVORITE_PRODUCTS} products). Remove some to add more.` });
    }
    await User.updateOne({ _id: req.user.id }, { $addToSet: { favoriteProducts: productId } });
    return res.status(200).json({ success: true, isFavorite: true });
  } catch (error) {
    logger.error(`toggleFavoriteProduct error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 6. The customer's wishlisted products, newest first, each with its store.
// A product that was switched off, or whose store is not live, stays in the
// list marked unavailable so the customer sees what happened to it; one that
// was deleted outright is dropped.
export const getFavoriteProducts = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('favoriteProducts').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    const ids = (user.favoriteProducts || []).map(String);
    if (!ids.length) return res.status(200).json({ success: true, data: [] });

    const products = await Product.find({ _id: { $in: ids } })
      .select('name image images price mrp discountPrice unit stock variants category vendorId isActive productId ratingAvg ratingCount')
      .lean();
    const vendors = await Vendor.find({ _id: { $in: [...new Set(products.map((p) => String(p.vendorId)))] } })
      .select('storeName zeebacId storeLogo category address city status cashbackRate')
      .lean();
    const vendorById = new Map(vendors.map((v) => [String(v._id), v]));
    const productById = new Map(products.map((p) => [String(p._id), p]));

    const data = [];
    for (const id of [...ids].reverse()) {
      const p = productById.get(id);
      if (!p) continue;
      const vendor = vendorById.get(String(p.vendorId)) || null;
      const variants = (p.variants || []).filter((v) => v && v.isActive !== false);
      const cheapest = variants.reduce((lo, v) => (lo === null || Number(v.price) < Number(lo.price) ? v : lo), null);
      const stock = variants.length ? variants.reduce((s, v) => s + (Number(v.stock) || 0), 0) : Number(p.stock) || 0;
      data.push({
        ...p,
        vendor,
        displayPrice: Number((cheapest || p).price) || 0,
        displayMrp: Number((cheapest || p).mrp) || 0,
        hasOptions: variants.length > 0,
        inStock: stock > 0,
        isAvailable: Boolean(p.isActive && vendor && vendor.status === 'Verified'),
      });
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error(`getFavoriteProducts error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Phase 4D: Wallet & Passbook ───

// 1. Get Wallet and Recent Ledger
export const getMyWallet = async (req, res) => {
  try {
    let wallet = await Wallet.findOne({ ownerId: req.user.id, ownerType: 'User' });
    if (!wallet) {
      wallet = await Wallet.create({
        ownerId: req.user.id,
        ownerType: 'User',
        ownerZeebacId: req.user.zeebacId || 'USER-INIT',
        balance: 0,
        totalEarned: 0,
        totalWithdrawn: 0,
      });
    }

    // Active locked cashback calculation (24-hour withdrawal lock or vendor hold)
    const activeLocked = await WalletTransaction.find({
      ownerId: req.user.id,
      ownerType: { $in: ['User', 'customer', 'user', 'Customer'] },
      type: 'credit',
      $or: [
        { lockedUntil: { $gt: new Date() } },
        { isHeld: true },
      ],
    });
    const lockedBalance = activeLocked.reduce((sum, tx) => sum + (tx.amount || 0), 0);
    const withdrawableBalance = Math.max(0, (wallet.balance || 0) - lockedBalance);

    const ledger = await WalletTransaction.find({ ownerId: req.user.id, ownerType: 'User' })
      .sort({ createdAt: -1 })
      .limit(50);

    const roundedBalance = Math.round((wallet.balance || 0) * 100) / 100;
    if (wallet.balance !== roundedBalance) {
      wallet.balance = roundedBalance;
      await wallet.save();
    }
    const walletData = wallet.toObject();
    walletData.balance = roundedBalance;
    walletData.lockedBalance = Math.round(lockedBalance * 100) / 100;
    walletData.withdrawableBalance = Math.round(withdrawableBalance * 100) / 100;

    res.status(200).json({ success: true, data: { wallet: walletData, ledger } });
  } catch (error) {
    logger.error(`getMyWallet error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 2. Get Transaction History
export const getMyTransactions = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    const conditions = [{ customerId: req.user.id }];
    if (user?.zeebacId) conditions.push({ customerZeebacId: user.zeebacId });
    if (user?.phone) conditions.push({ customerPhone: user.phone });

    const transactions = await Transaction.find({ $or: conditions })
      .populate('vendorId', 'storeName ownerName phone address logo storeLogo zeebacId gstNumber')
      .sort({ createdAt: -1 })
      .limit(50);
    res.status(200).json({ success: true, data: transactions });
  } catch (error) {
    logger.error(`getMyTransactions error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 2b. Get Customer Store Bills & Invoices (with items, thermal receipt data & downloads)
export const getCustomerBills = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const customerConditions = [{ customerId: user._id }];
    if (user.zeebacId) customerConditions.push({ customerZeebacId: user.zeebacId });
    if (user.phone) customerConditions.push({ customerPhone: user.phone });

    // 1. Fetch store transactions (POS bills, QR transactions, purchases)
    const transactions = await Transaction.find({ $or: customerConditions })
      .populate('vendorId', 'storeName ownerName phone address logo storeLogo zeebacId gstNumber')
      .sort({ createdAt: -1 })
      .lean();

    // 2. Fetch claimed / linked POS bills
    const posBillConditions = [{ claimedBy: user._id }];
    if (user.phone) posBillConditions.push({ customerPhone: user.phone });

    const posBills = await PosBill.find({ $or: posBillConditions })
      .populate('vendor', 'storeName ownerName phone address logo storeLogo zeebacId gstNumber')
      .sort({ createdAt: -1 })
      .lean();

    // 3. Normalize into unified bill items
    const seenBillNumbers = new Set();
    const bills = [];

    for (const tx of transactions) {
      const billNo = tx.billNumber || tx.transactionId;
      if (seenBillNumbers.has(billNo)) continue;
      seenBillNumbers.add(billNo);

      const vendor = tx.vendorId || {};
      const fullAddr = typeof vendor.address === 'object'
        ? [vendor.address?.fullAddress, vendor.address?.city, vendor.address?.state].filter(Boolean).join(', ')
        : (vendor.address || 'Verified Merchant Store');

      bills.push({
        id: tx._id,
        transactionId: tx.transactionId,
        billNumber: tx.billNumber || tx.transactionId,
        date: tx.createdAt || tx.timestamp || new Date(),
        vendorStoreName: tx.vendorName || vendor.storeName || vendor.ownerName || 'Zeebac Store',
        vendorZeebacId: tx.vendorZeebacId || vendor.zeebacId || 'ZBV-STORE',
        vendorPhone: tx.vendorPhone || vendor.phone || '',
        vendorAddress: fullAddr,
        vendorGst: vendor.gstNumber || '',
        vendorLogo: vendor.storeLogo || vendor.logo || '',
        customerName: tx.customerName || user.name || 'Valued Customer',
        customerZeebacId: tx.customerZeebacId || user.zeebacId,
        customerPhone: tx.customerPhone || user.phone,
        paymentMethod: tx.paymentMethod || 'Cash',
        items: Array.isArray(tx.items) && tx.items.length > 0 ? tx.items : [
          {
            name: `${tx.vendorCategory || 'Retail'} Store Purchase`,
            quantity: 1,
            price: tx.amount,
            total: tx.amount,
            cashbackPercentage: tx.cashbackPercent || 0,
          }
        ],
        amount: tx.amount,
        cashbackPercent: tx.cashbackPercent || 0,
        cashbackAmount: tx.cashbackAmount || 0,
        status: tx.status || 'Approved',
        source: tx.source || 'pos_billing',
        type: tx.type || 'pos_bill',
      });
    }

    for (const pb of posBills) {
      const billNo = pb.billCode || pb.invoiceNumber;
      if (seenBillNumbers.has(billNo)) continue;
      seenBillNumbers.add(billNo);

      const vendor = pb.vendor || {};
      const fullAddr = typeof vendor.address === 'object'
        ? [vendor.address?.fullAddress, vendor.address?.city, vendor.address?.state].filter(Boolean).join(', ')
        : (vendor.address || 'Verified Merchant Store');

      bills.push({
        id: pb._id,
        transactionId: pb.billCode,
        billNumber: pb.billCode || pb.invoiceNumber,
        date: pb.claimedAt || pb.createdAt || new Date(),
        vendorStoreName: vendor.storeName || vendor.ownerName || 'Zeebac Store',
        vendorZeebacId: pb.vendorZeebacId || vendor.zeebacId || 'ZBV-STORE',
        vendorPhone: vendor.phone || '',
        vendorAddress: fullAddr,
        vendorGst: vendor.gstNumber || '',
        vendorLogo: vendor.storeLogo || vendor.logo || '',
        customerName: user.name || 'Valued Customer',
        customerZeebacId: user.zeebacId,
        customerPhone: pb.customerPhone || user.phone,
        paymentMethod: pb.paymentMethod || 'Cash',
        items: [
          {
            name: 'Store Counter Shopping',
            quantity: 1,
            price: pb.amount,
            total: pb.amount,
            cashbackPercentage: pb.cashbackRate || 0,
          }
        ],
        amount: pb.amount,
        cashbackPercent: pb.cashbackRate || 0,
        cashbackAmount: pb.cashbackAmount || 0,
        status: pb.status === 'CLAIMED' ? 'Approved' : pb.status,
        source: 'pos_bill_claim',
        type: 'pos_bill',
      });
    }

    bills.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    res.status(200).json({ success: true, data: bills });
  } catch (error) {
    logger.error(`getCustomerBills error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Phase 4E: Profile, Cashback Requests & Storefront ───

const PLACEHOLDER_EMAIL = 'guest@zeebac.com';

export const updateUserProfile = async (req, res) => {
  try {
    const { name, email, phone, profileImage, preferences } = req.body; // allowing phone update might require OTP in real scenario, keeping it simple here
    // Only fields actually sent are updated (sending just one field must not blank the others).
    const update = {};
    const unset = {};
    if (name !== undefined) update.name = name;
    if (email !== undefined) {
      // Email is optional. An empty value clears it, and so does the app's old
      // "guest@zeebac.com" placeholder, which was saved as if the customer had
      // typed it.
      const clean = String(email ?? '').trim().toLowerCase();
      if (!clean || clean === PLACEHOLDER_EMAIL) unset.email = 1;
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
        return res.status(400).json({ success: false, message: 'Please enter a valid email address, or leave it empty.' });
      } else update.email = clean;
    }
    if (phone !== undefined) update.phone = phone;
    // Profile photos go through POST /user/profile/photo (validated upload → image URL).
    // Raw base64 images are no longer stored in the user record.
    if (profileImage === null || profileImage === '') update.profileImage = null;
    else if (typeof profileImage === 'string' && !profileImage.startsWith('data:')) update.profileImage = profileImage;
    if (preferences && typeof preferences === 'object') {
      for (const key of ['pushNotifications', 'smsNotifications', 'emailPromos']) {
        if (typeof preferences[key] === 'boolean') {
          update[`preferences.${key}`] = preferences[key];
        }
      }
    }
    const user = await User.findByIdAndUpdate(
      req.user.id,
      { ...(Object.keys(update).length ? { $set: update } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { returnDocument: 'after', select: '-password -refreshToken -otp -otpExpiry' }
    );
    res.status(200).json({ success: true, data: user });
  } catch (error) {
    logger.error(`updateUserProfile error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

const MAX_PROFILE_PHOTO_BYTES = 5 * 1024 * 1024;

// POST /user/profile/photo  (multipart field: profilePhoto) — JPG / PNG / WEBP, max 5 MB
export const uploadProfilePhoto = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Choose a photo to upload' });
    if (req.file.size > MAX_PROFILE_PHOTO_BYTES) {
      return res.status(400).json({ success: false, message: 'Photo is too large. Please choose an image under 5 MB.' });
    }
    const url = req.file.url || (req.file.filename?.startsWith('http') ? req.file.filename : null);
    if (!url) return res.status(500).json({ success: false, message: 'Could not store the photo. Please try again.' });
    const user = await User.findByIdAndUpdate(req.user.id, { profileImage: url }, { returnDocument: 'after', select: 'profileImage name' });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.status(200).json({ success: true, message: 'Profile photo updated', data: { profileImage: user.profileImage } });
  } catch (error) {
    logger.error(`uploadProfilePhoto error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to update profile photo' });
  }
};

// DELETE /user/profile/photo
export const removeProfilePhoto = async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { $unset: { profileImage: 1 } });
    res.status(200).json({ success: true, message: 'Profile photo removed', data: { profileImage: null } });
  } catch (error) {
    logger.error(`removeProfilePhoto error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to remove profile photo' });
  }
};

// The no-POS "I have a receipt" flow. Unlike the quick cash_claim in
// createCustomerTransaction, this one requires an actual bill photo — routed
// through the same multer pipeline used for KYC documents (see
// user.routes.js) instead of the raw base64 JSON this used to accept, which
// bypassed multer's size/type checks entirely and let a customer submit a
// request with no photo despite the frontend claiming it was mandatory.
export const createCashbackRequest = async (req, res) => {
  const { vendorId, amount, description, paymentMethod, purchaseDate, billNumber, latitude, longitude } = req.body;
  const trimmedBillNumber = billNumber ? String(billNumber).trim() : undefined;
  const lockKey = `${req.user.id}_${vendorId}_${(trimmedBillNumber || amount || '').toString().toLowerCase()}`;

  if (activeSubmissionLocks.has(lockKey)) {
    return res.status(429).json({
      success: false,
      message: 'A cashback request for this bill is currently being processed. Please wait.',
    });
  }

  activeSubmissionLocks.add(lockKey);

  try {
    if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId) || !amount || isNaN(amount) || parseFloat(amount) < 1 || parseFloat(amount) > 10000000) {
      return res.status(400).json({ success: false, message: 'Valid vendorId and amount (between ₹1 and ₹1,00,00,000) are required' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'A photo of the bill/receipt is required' });
    }

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    // Phase 6: Block cashback requests if vendor subscription is expired or wallet balance is <= 0
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, vendorBalance);

    if (!subState.isSubActive) {
      return res.status(400).json({
        success: false,
        message: 'Cashback blocked due to subscription expiry'
      });
    }

    if (vendorBalance <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Cashback blocked due to insufficient cashback wallet balance.'
      });
    }

    const customer = await User.findById(req.user.id);
    if (!customer || customer.status !== 'Active') {
      return res.status(403).json({ success: false, message: 'Customer account is not active' });
    }

    // Explicit duplicate bill number check across vendor's pending/approved requests
    if (trimmedBillNumber) {
      const existingBillReq = await CashbackRequest.findOne({
        vendorId: vendor._id,
        billNumber: { $regex: new RegExp(`^${trimmedBillNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        status: { $in: ['Pending', 'Approved', 'Held'] },
      });
      if (existingBillReq) {
        return res.status(400).json({
          success: false,
          alreadyClaimed: existingBillReq.status === 'Approved',
          message: existingBillReq.status === 'Approved'
            ? 'This bill number has already been approved and claimed.'
            : 'A cashback request with this bill number has already been submitted and is pending review.',
        });
      }
    }

    await assertWithinDailyRequestLimit(customer._id, vendor);
    await assertNoRecentDuplicateRequest(customer._id, vendor._id, parseFloat(amount));

    const billImageUrl = req.file.url || (req.file.filename?.startsWith('http') ? req.file.filename : null);
    if (!billImageUrl) {
      return res.status(400).json({ success: false, message: 'Valid bill image upload is required' });
    }

    // GPS is advisory-only per product decision: never blocks submission,
    // just recorded (with the computed distance) for admin/vendor review —
    // the browser may not grant permission, or a customer may not be
    // physically at the shop when filing an after-the-fact claim.
    let location;
    let distanceFromVendorMeters;
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      location = { type: 'Point', coordinates: [lng, lat] };
      if (vendor.location?.coordinates?.length === 2) {
        distanceFromVendorMeters = haversineDistanceMeters([lng, lat], vendor.location.coordinates);
      }
    }

    const isHighValue = parseFloat(amount) >= HIGH_VALUE_THRESHOLD;

    // Phase AI: Intelligent OCR & Software POS Bill Auto-Verification
    const imageSource = req.file.buffer || req.file.path || billImageUrl;
    const ocrResult = await performOcrOnBill(imageSource);

    const posMatch = await matchBillWithSoftwarePos({
      vendorId: vendor._id,
      billNumber: trimmedBillNumber,
      amount: parseFloat(amount),
      ocrResult,
    });

    // Fix 3: Hard-reject already claimed POS bills (NEVER allow pending/manual review)
    if (posMatch.alreadyClaimed) {
      return res.status(400).json({
        success: false,
        alreadyClaimed: true,
        message: 'This bill has already been claimed for cashback. Duplicate claims are not allowed.',
      });
    }

    // Fix 9: Reject expired bills
    if (posMatch.isExpired) {
      return res.status(400).json({
        success: false,
        isExpired: true,
        message: 'This bill has expired and is no longer eligible for cashback.',
      });
    }

    // Fix 2 & 8: Auto-approval requires full match + OCR corroboration + amount matching within tolerance
    const isAutoApproved = Boolean(
      posMatch.matched &&
      posMatch.ocrCorroborated &&
      !posMatch.amountMismatch
    );

    const request = await CashbackRequest.create({
      customerId: customer._id,
      vendorId: vendor._id,
      amount: isAutoApproved ? posMatch.posBill.amount : parseFloat(amount),
      requestType: 'receipt_claim',
      billImageUrl,
      billNumber: trimmedBillNumber || posMatch.posBill?.billCode || ocrResult.invoiceNumber,
      description,
      purchaseDate: purchaseDate ? new Date(purchaseDate) : undefined,
      location,
      distanceFromVendorMeters,
      isHighValue,
      paymentMethod: paymentMethod || 'Other',
      status: 'Pending',
      ocrExtractedText: ocrResult.rawText ? ocrResult.rawText.slice(0, 500) : null,
      ocrInvoiceNumber: ocrResult.invoiceNumber || null,
      ocrDetectedAmount: ocrResult.amount || null,
    });

    // If software bill matched and corroborated, execute instant auto-approval (No manual vendor approval required!)
    if (isAutoApproved) {
      try {
        const autoResult = await executeInstantAutoCashbackApproval({
          cashbackRequest: request,
          posBill: posMatch.posBill,
          vendor,
          customer,
        });

        return res.status(201).json({
          success: true,
          autoApproved: true,
          message: '🎉 Bill auto-verified with billing software! Cashback credited instantly without vendor approval.',
          data: autoResult.cashbackRequest,
          cashbackEarned: autoResult.cashbackEarned,
          transactionId: autoResult.transactionId,
          posBill: {
            billCode: posMatch.posBill.billCode,
            amount: posMatch.posBill.amount,
          },
          ocr: {
            detectedInvoiceNumber: ocrResult.invoiceNumber,
            detectedAmount: ocrResult.amount,
          },
        });
      } catch (autoErr) {
        logger.error(`AI auto-approval failed: ${autoErr.message}.`);
        // Fix 4: If bill was locked or claimed by a concurrent request, hard reject
        if (autoErr.message?.includes('BILL_ALREADY_CLAIMED')) {
          await CashbackRequest.findByIdAndDelete(request._id);
          return res.status(400).json({
            success: false,
            alreadyClaimed: true,
            message: 'This bill has already been claimed by another customer.',
          });
        }
        logger.info('Falling back to manual vendor review.');
      }
    }

    const billNumInfo = trimmedBillNumber ? ` (Bill No: ${trimmedBillNumber})` : '';

    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'approval',
      title: '📝 New Cashback Request!',
      message: `A customer has requested cashback for a bill of ₹${amount}${billNumInfo}. Please review it in your pending requests.`,
      icon: 'receipt',
      referenceId: request._id,
      referenceType: 'cashback_request',
    });

    // Non-blocking visibility for admins — vendor approval is unaffected.
    if (isHighValue) {
      notifyAdmins(
        'HIGH_VALUE_REQUEST',
        'High-value cashback request',
        `${customer.name || customer.phone} submitted a ₹${amount} receipt claim at ${vendor.storeName || 'a vendor'}.`
      )?.catch?.((e) => logger.error('notifyAdmins (high-value request) failed', e));
    }

    res.status(201).json({ success: true, autoApproved: false, data: request });
  } catch (error) {
    if (error instanceof DailyLimitExceededError || error instanceof DuplicateRequestError) {
      return res.status(429).json({ success: false, message: error.message });
    }
    logger.error(`createCashbackRequest error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  } finally {
    activeSubmissionLocks.delete(lockKey);
  }
};

export const getMyCashbackRequests = async (req, res) => {
  try {
    const requests = await CashbackRequest.find({ customerId: req.user.id })
      .sort({ createdAt: -1 })
      .populate('vendorId', 'storeName zeebacId');
    res.status(200).json({ success: true, data: requests });
  } catch (error) {
    logger.error(`getMyCashbackRequests error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getCashbackRequestById = async (req, res) => {
  try {
    const request = await CashbackRequest.findOne({
      _id: req.params.id, 
      customerId: req.user.id
    }).populate('vendorId', 'storeName zeebacId');
    if (!request) return res.status(404).json({ success: false, message: 'Not found' });
    res.status(200).json({ success: true, data: request });
  } catch (error) {
    logger.error(`getCashbackRequestById error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/**
 * One product, for the customer's product detail screen. Returns the store it
 * belongs to and the GST rate that will be charged on it, so the page can be
 * opened from a deep link or a refresh without the store page's data.
 */
export const getProductDetail = async (req, res) => {
  try {
    const { productId } = req.params;
    const query = mongoose.Types.ObjectId.isValid(productId)
      ? { $or: [{ _id: productId }, { productId }] }
      : { productId };

    const product = await Product.findOne({ ...query, isActive: true }).lean();
    if (!product) return res.status(404).json({ success: false, message: 'This product is no longer available.' });

    const vendor = await Vendor.findById(product.vendorId)
      .select('storeName zeebacId storeLogo category address city isStoreOpen cashbackRate status')
      .lean();
    if (!vendor || vendor.status !== 'Verified') {
      return res.status(404).json({ success: false, message: 'This product is no longer available.' });
    }

    const rewardConfig = await RewardConfig.findOne();
    const pricing = getPricingConfig(rewardConfig);
    // Same rule the cart and the order use: the product's own rate, with the
    // admin rate as the fallback, and nothing at all when tax is switched off.
    const taxEnabled = Boolean(rewardConfig?.enableOrderTax);
    const ownRate = Number(product.gst);
    const gstPercentage = !taxEnabled ? 0 : Number.isFinite(ownRate) && ownRate >= 0 ? ownRate : pricing.taxPercent;
    const price = Number(product.price) || 0;
    const gstAmount = Math.round(price * (gstPercentage / 100) * 100) / 100;

    res.status(200).json({
      success: true,
      data: {
        ...product,
        vendor: vendor || null,
        tax: {
          gstPercentage,
          gstAmountPerUnit: gstAmount,
          priceWithGst: Math.round((price + gstAmount) * 100) / 100,
          isExclusive: true,
        },
      },
    });
  } catch (error) {
    logger.error(`getProductDetail error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getVendorProducts = async (req, res) => {
  try {
    const { vendorId } = req.params;
    let targetVendorId = vendorId;

    if (!mongoose.Types.ObjectId.isValid(vendorId)) {
      const v = await Vendor.findOne({ zeebacId: vendorId, status: 'Verified' }).select('_id');
      if (!v) {
        return res.status(200).json({ success: true, data: [] });
      }
      targetVendorId = v._id;
    } else {
      const v = await Vendor.findOne({ _id: vendorId, status: 'Verified' }).select('_id');
      if (!v) {
        return res.status(200).json({ success: true, data: [] });
      }
    }

    const products = await Product.find({ vendorId: targetVendorId, isActive: true });
    res.status(200).json({ success: true, data: products });
  } catch (error) {
    logger.error(`getVendorProducts error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getNearbyVendors = async (req, res) => {
  try {
    const { lat, lng, radius = 10000 } = req.query; // Default 10km radius

    if (!lat || !lng) {
      return res.status(400).json({ success: false, message: 'Latitude and Longitude are required' });
    }

    let vendors = [];
    try {
      const query = getStoreVisibilityQuery({
        location: {
          $near: {
            $geometry: {
              type: 'Point',
              coordinates: [parseFloat(lng), parseFloat(lat)]
            },
            $maxDistance: parseInt(radius) || 50000
          }
        }
      });
      vendors = await Vendor.find(query).select('storeName zeebacId category subCategory storeLogo profilePic storeCoverImage storeImages address cashbackRate stats subscription shopType location operatingHours businessHours isStoreOpen');
    } catch (geoErr) {
      logger.warn(`getNearbyVendors geo query warning: ${geoErr.message}`);
    }

    // Fallback: If no vendors within radius, query all active visible stores
    if (!vendors || vendors.length === 0) {
      const fallbackQuery = getStoreVisibilityQuery({});
      vendors = await Vendor.find(fallbackQuery)
        .select('storeName zeebacId category subCategory storeLogo profilePic storeCoverImage storeImages address cashbackRate stats subscription shopType location operatingHours businessHours')
        .limit(20);
    }

    const visibleVendors = vendors
      .filter(vendor => {
        const state = getVendorSubscriptionState(vendor);
        return state.isStoreVisible;
      })
      .map(vendor => {
        const vObj = vendor.toObject ? vendor.toObject() : { ...vendor };
        const state = getVendorSubscriptionState(vendor);
        vObj.isStoreVisible = state.isStoreVisible;
        vObj.inGracePeriod = state.inGracePeriod;
        vObj.cashbackBlocked = state.cashbackBlocked;
        vObj.subscriptionState = state;
        const totalReviews = vendor.stats?.totalReviews || 0;
        const avgRating = vendor.stats?.avgRating || 0;
        vObj.rating = totalReviews > 0 ? avgRating : (vendor.rating || 4.5);
        vObj.reviewCount = totalReviews;
        return vObj;
      });

    res.status(200).json({ success: true, data: visibleVendors });
  } catch (error) {
    logger.error(`getNearbyVendors error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getRecentVendors = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).populate({
      path: 'recentVendors',
      select: 'storeName zeebacId category storeLogo profilePic address cashbackRate stats subscription shopType',
      match: { status: 'Verified' }
    });

    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    
    // Filter out nulls and vendors whose stores are hidden (>24h expired or NONE)
    const validVendors = (user.recentVendors || [])
      .filter(v => v != null && getVendorSubscriptionState(v).isStoreVisible)
      .map(vendor => {
        const vObj = vendor.toObject ? vendor.toObject() : { ...vendor };
        const state = getVendorSubscriptionState(vendor);
        vObj.isStoreVisible = state.isStoreVisible;
        vObj.inGracePeriod = state.inGracePeriod;
        vObj.cashbackBlocked = state.cashbackBlocked;
        vObj.subscriptionState = state;
        const totalReviews = vendor.stats?.totalReviews || 0;
        const avgRating = vendor.stats?.avgRating || 0;
        vObj.rating = totalReviews > 0 ? avgRating : (vendor.rating || 4.5);
        vObj.reviewCount = totalReviews;
        return vObj;
      });
    
    res.status(200).json({ success: true, data: validVendors });
  } catch (error) {
    logger.error(`getRecentVendors error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const requestWithdrawal = async (req, res) => {
  try {
    const { amount } = req.body;
    const reqAmount = Number(amount);

    const config = (await RewardConfig.findOne()) || {};
    const minWithdrawal = config.userMinWithdrawalAmount ?? 250;
    const maxWithdrawal = config.userMaxWithdrawalAmount ?? 10000;
    const commissionPercent = config.userWithdrawalCommissionPercent ?? 2;

    if (!reqAmount || reqAmount < minWithdrawal) {
      return res.status(400).json({ success: false, message: `Minimum withdrawal amount is ₹${minWithdrawal}` });
    }
    if (maxWithdrawal && reqAmount > maxWithdrawal) {
      return res.status(400).json({ success: false, message: `Maximum withdrawal limit per transaction is ₹${maxWithdrawal}` });
    }

    const user = await User.findById(req.user.id).select('bankDetails');
    if (!user?.bankDetails?.accountNumber || !user?.bankDetails?.ifscCode) {
      return res.status(400).json({
        success: false,
        message: 'Please link and verify your bank account before requesting a withdrawal.',
      });
    }

    let wallet = await Wallet.findOne({ ownerId: req.user.id, ownerType: 'User' });
    if (!wallet || wallet.balance < reqAmount) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance' });
    }

    // Active locked cashback check (24h lock or vendor hold)
    const activeLocked = await WalletTransaction.find({
      ownerId: req.user.id,
      ownerType: { $in: ['User', 'customer', 'user', 'Customer'] },
      type: 'credit',
      $or: [
        { lockedUntil: { $gt: new Date() } },
        { isHeld: true },
      ],
    });
    const lockedBalance = activeLocked.reduce((sum, tx) => sum + (tx.amount || 0), 0);
    const withdrawableBalance = Math.max(0, (wallet.balance || 0) - lockedBalance);

    if (reqAmount > withdrawableBalance) {
      return res.status(400).json({
        success: false,
        message: `Insufficient withdrawable balance. ₹${lockedBalance} is locked under 24-hour verification or hold. Available for withdrawal: ₹${withdrawableBalance}.`,
        data: {
          totalBalance: wallet.balance,
          lockedBalance,
          withdrawableBalance,
        },
      });
    }

    // Guard against a double-tap or naive network retry creating two
    // separate pending withdrawal requests — treat an identical request
    // (same amount, still Pending) submitted within the last 10s as a retry.
    const recentDuplicateWithdrawal = await WalletTransaction.findOne({
      ownerId: req.user.id,
      ownerType: 'User',
      category: 'cashout',
      amount: reqAmount,
      status: 'Pending',
      createdAt: { $gte: new Date(Date.now() - 10000) },
    });
    if (recentDuplicateWithdrawal) {
      return res.status(200).json({
        success: true,
        data: {
          ...recentDuplicateWithdrawal.toObject(),
          grossAmount: recentDuplicateWithdrawal.amount,
          netPayout: recentDuplicateWithdrawal.netPayout,
        },
        message: 'Withdrawal requested successfully (Pending Admin Approval)',
      });
    }

    const withdrawalFixedFee = config.withdrawalFixedFee !== undefined ? Number(config.withdrawalFixedFee) : 5;
    const platformFee = Math.round(((reqAmount * commissionPercent) / 100) * 100) / 100;
    const withdrawalFee = withdrawalFixedFee;
    const feeAmount = Math.round((withdrawalFee + platformFee) * 100) / 100;
    const gstPercent = config.withdrawalGstPercent ?? 18;
    const baseFee = Math.round((feeAmount / (1 + gstPercent / 100)) * 100) / 100;
    const gstAmount = Math.round((feeAmount - baseFee) * 100) / 100;
    const netPayout = Math.max(0, Math.round((reqAmount - feeAmount) * 100) / 100);

    // Deterministic key for this user+amount within a 10s bucket — backed by
    // a unique index, this is what actually closes the race the pre-check
    // above can't: two requests landing at the exact same instant.
    const idempotencyKey = `${req.user.id}_${reqAmount}_${Math.floor(Date.now() / 10000)}`;

    // Deduct balance atomically (single findOneAndUpdate with a balance
    // precondition, inside a transaction) so two concurrent withdrawal
    // requests can never both pass the earlier balance check and both debit.
    const session = await mongoose.startSession();
    let withdrawalTx;
    try {
      await session.withTransaction(async () => {
        const updatedWallet = await Wallet.findOneAndUpdate(
          { _id: wallet._id, balance: { $gte: reqAmount } },
          { $inc: { balance: -reqAmount } },
          { returnDocument: 'after', session, runValidators: true }
        );
        if (!updatedWallet) {
          throw new InsufficientBalanceError('Insufficient wallet balance');
        }
        wallet = updatedWallet;

        const created = await WalletTransaction.create([{
          walletId: wallet._id,
          ownerId: wallet.ownerId,
          ownerType: 'User',
          type: 'debit',
          amount: reqAmount,
          withdrawalFee,
          feeAmount,
          platformFee,
          gstAmount,
          feePercent: commissionPercent,
          gstPercent,
          netPayout,
          balanceAfter: wallet.balance,
          category: 'cashout',
          description: `Bank Withdrawal Request (Withdrawal Fee: ₹${withdrawalFee} + Platform Fee: ₹${platformFee}, Net: ₹${netPayout})`,
          status: 'Pending',
          idempotencyKey,
        }], { session });
        withdrawalTx = created[0];
      });
    } catch (txErr) {
      if (txErr instanceof InsufficientBalanceError) {
        return res.status(400).json({ success: false, message: 'Insufficient wallet balance' });
      }
      if (txErr.code === 11000 && txErr.keyPattern?.idempotencyKey) {
        // Lost the race to an identical in-flight request — the OTHER one
        // already debited the wallet, so return its result instead of
        // erroring (and definitely not debiting again).
        const existing = await WalletTransaction.findOne({ idempotencyKey });
        if (existing) {
          return res.status(200).json({
            success: true,
            data: { ...existing.toObject(), grossAmount: existing.amount },
            message: 'Withdrawal requested successfully (Pending Admin Approval)',
          });
        }
      }
      throw txErr;
    } finally {
      await session.endSession();
    }

    // 🔔 Notify user about withdrawal status
    sendNotification({
      recipientId: req.user.id,
      recipientType: 'customer',
      fcmTokens: (await User.findById(req.user.id).select('fcmTokens'))?.fcmTokens || [],
      type: 'system',
      title: '⏳ Withdrawal Request Received',
      message: `Your withdrawal request for ₹${reqAmount} (Net Payout: ₹${netPayout} after ₹${feeAmount} fee deduction: ₹${withdrawalFee} withdrawal fee + ₹${platformFee} platform fee) is pending Zeebac review.`,
      icon: 'schedule',
    });

    res.status(200).json({ 
      success: true, 
      data: {
        ...withdrawalTx.toObject(),
        grossAmount: reqAmount,
        withdrawalFee,
        platformFee,
        gstAmount,
        feeAmount,
        netPayout,
      }, 
      message: 'Withdrawal requested successfully (Pending Admin Approval)' 
    });
  } catch (error) {
    logger.error(`requestWithdrawal error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getUserWithdrawals = async (req, res) => {
  try {
    let wallet = await Wallet.findOne({ ownerId: req.user.id, ownerType: 'User' });
    if (!wallet) return res.status(200).json({ success: true, data: [] });

    const withdrawals = await WalletTransaction.find({
      walletId: wallet._id,
      category: 'cashout'
    }).sort({ createdAt: -1 });

    res.status(200).json({ success: true, data: withdrawals });
  } catch (error) {
    logger.error(`getUserWithdrawals error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Phase C: Dynamic Rewards & Offers ───
// ─── Reward Hub: scratch cards & payment streak ───
// Everything the Reward Hub shows is worked out here, from the admin's
// RewardConfig and the customer's own payments, so the screen and the claim
// endpoint can never disagree.

// Only payments that went through count. Pending, flagged, held, rejected and
// refunded bills do not unlock a card: a card is paid in real money.
const REWARD_PAYMENT_STATUSES = ['Approved'];
const REWARD_TZ = 'Asia/Kolkata';

const loadRewardConfig = async () => {
  const c = await RewardConfig.findOne().lean();
  const interval = Math.max(1, Math.floor(Number(c?.milestoneInterval) || 5));
  let min = Math.max(0, Math.floor(Number(c?.minScratchReward ?? 5)));
  let max = Math.max(0, Math.floor(Number(c?.maxScratchReward ?? 50)));
  if (max < min) [min, max] = [max, min];
  return { isActive: c?.isActive !== false, milestoneInterval: interval, minScratchReward: min, maxScratchReward: max };
};

// A delivered order is a payment too: app orders never create a Transaction,
// so without this an order-only customer was stuck at "0 payments". Only
// DELIVERED counts — a cancelled, failed or still-unpaid order is not one.
const rewardOrderMatch = (customerId) => ({ customerId: new mongoose.Types.ObjectId(String(customerId)), orderStatus: 'DELIVERED' });

const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: REWARD_TZ }).format(d); // YYYY-MM-DD

/** Consecutive days (India time) with at least one counted payment, ending today or yesterday. */
const computePaymentStreak = async (customerId, now = new Date()) => {
  const since = new Date(now.getTime() - 400 * 24 * 3600 * 1000);
  const byDay = { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: REWARD_TZ } } } };
  const [txDays, orderDays] = await Promise.all([
    Transaction.aggregate([
      { $match: { customerId: new mongoose.Types.ObjectId(String(customerId)), status: { $in: REWARD_PAYMENT_STATUSES }, createdAt: { $gte: since } } },
      byDay,
    ]),
    Order.aggregate([{ $match: { ...rewardOrderMatch(customerId), createdAt: { $gte: since } } }, byDay]),
  ]);
  const set = new Set([...txDays, ...orderDays].map((d) => d._id));
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getTime() - 24 * 3600 * 1000));
  // A streak is still alive until the end of the day after the last payment.
  let cursor = set.has(today) ? now : set.has(yesterday) ? new Date(now.getTime() - 24 * 3600 * 1000) : null;
  let streak = 0;
  while (cursor && set.has(dayKey(cursor))) {
    streak += 1;
    cursor = new Date(cursor.getTime() - 24 * 3600 * 1000);
  }
  return { days: streak, paidToday: set.has(today) };
};

export const getRewardProgress = async (userId, config) => {
  const cfg = config || (await loadRewardConfig());
  const [user, txCount, orderCount] = await Promise.all([
    User.findById(userId).select('scratchCardsClaimed').lean(),
    Transaction.countDocuments({ customerId: userId, status: { $in: REWARD_PAYMENT_STATUSES } }),
    Order.countDocuments(rewardOrderMatch(userId)),
  ]);
  const paymentsCount = txCount + orderCount;
  const claimed = Math.max(0, Number(user?.scratchCardsClaimed) || 0);
  const unlocked = Math.floor(paymentsCount / cfg.milestoneInterval);
  const inCycle = paymentsCount % cfg.milestoneInterval;
  return {
    paymentsCount,
    milestoneInterval: cfg.milestoneInterval,
    paymentsInCurrentCycle: inCycle,
    paymentsToNextCard: cfg.milestoneInterval - inCycle,
    unlockedCards: unlocked,
    claimedCards: Math.min(claimed, unlocked),
    availableCards: Math.max(0, unlocked - claimed),
  };
};

export const getRewardData = async (req, res) => {
  try {
    const config = await loadRewardConfig();
    const [offers, progress, streak, history] = await Promise.all([
      PartnerOffer.find({ isActive: true }).sort({ createdAt: -1 }),
      getRewardProgress(req.user.id, config),
      computePaymentStreak(req.user.id),
      WalletTransaction.find({ ownerId: req.user.id, category: 'scratch_card_reward' })
        .sort({ createdAt: -1 })
        .limit(20)
        .select('amount createdAt')
        .lean(),
    ]);

    res.status(200).json({
      success: true,
      data: {
        config,
        offers,
        progress,
        streak,
        scratchHistory: history.map((h) => ({ amount: h.amount, at: h.createdAt })),
        // Kept for older app builds.
        scratchCardsClaimed: progress.claimedCards,
      },
    });
  } catch (error) {
    logger.error(`getRewardData error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const claimScratchCard = async (req, res) => {
  try {
    const config = await loadRewardConfig();
    if (!config.isActive) {
      return res.status(403).json({ success: false, code: 'REWARDS_PAUSED', message: 'The rewards programme is paused right now.' });
    }

    const user = await User.findById(req.user.id).select('_id zeebacId fcmTokens').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const { unlockedCards } = await getRewardProgress(user._id, config);
    const rewardAmount = Math.floor(Math.random() * (config.maxScratchReward - config.minScratchReward + 1)) + config.minScratchReward;

    let claimedCount;
    let wallet;
    await runInTransaction(async (session) => {
      const opts = session ? { session } : {};
      // Claim one card atomically: two taps at once cannot both pass.
      const claimed = await User.findOneAndUpdate(
        { _id: user._id, $expr: { $lt: [{ $ifNull: ['$scratchCardsClaimed', 0] }, unlockedCards] } },
        { $inc: { scratchCardsClaimed: 1 } },
        { ...opts, new: true, projection: { scratchCardsClaimed: 1 } }
      );
      if (!claimed) {
        const err = new Error('No unlocked scratch cards available');
        err.status = 400;
        err.code = 'NO_CARD';
        throw err;
      }
      claimedCount = claimed.scratchCardsClaimed;
      // Atomic $inc on the wallet, keyed so this card can only ever pay once.
      wallet = await creditWallet({
        session,
        ownerId: user._id,
        ownerType: 'User',
        ownerZeebacId: user.zeebacId,
        amount: rewardAmount,
        category: 'scratch_card_reward',
        description: `Scratch Card Reward (card #${claimedCount})`,
        idempotencyKey: `SCRATCH:${user._id}:${claimedCount}`,
      });
    });

    sendNotification({
      recipientId: user._id,
      recipientType: 'customer',
      fcmTokens: user.fcmTokens || [],
      type: 'credit',
      title: '🎁 Scratch Card Reward!',
      message: `Congratulations! ₹${rewardAmount} has been added to your wallet.`,
      icon: 'stars',
    }).catch(() => {});

    const progress = await getRewardProgress(user._id, config);
    res.status(200).json({
      success: true,
      data: { rewardAmount, scratchCardsClaimed: claimedCount, newBalance: wallet?.balance, progress },
    });
  } catch (error) {
    if (error.code === 'NO_CARD') {
      return res.status(400).json({ success: false, code: 'NO_CARD', message: error.message });
    }
    logger.error(`claimScratchCard error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const processWalletPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { vendorZeebacId, amount } = req.body;

    if (!amount || amount < 1) return res.status(400).json({ success: false, message: 'Invalid amount' });

    const vendor = await Vendor.findOne({ zeebacId: vendorZeebacId.toUpperCase(), status: 'Verified' });
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found or not verified' });

    const customer = await User.findById(req.user.id);
    const cashbackAmount = calculateCashback(amount, vendor.cashbackRate);
    const transactionId = `TX-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;

    // ZeeBac platform fee on payments: 0% by default ("Isme zeebac ko koi amount nhi dena hai")
    const rewardConfig = (await RewardConfig.findOne()) || {};
    const commissionPercent = rewardConfig.vendorPaymentCommissionPercent !== undefined
      ? rewardConfig.vendorPaymentCommissionPercent
      : 0;
    // Option B: Zeebac commission only on cash. This payment is made entirely in coins → no vendor fee.
    const platformFee = 0;

    // Configurable Customer Wallet Payment Fee (0% extra charge on transfer to merchant)
    const customerFeePercent = rewardConfig.customerWalletPayCommissionPercent !== undefined ? rewardConfig.customerWalletPayCommissionPercent : 0;
    const customerFixedFee = rewardConfig.customerWalletPayFixedFee !== undefined ? rewardConfig.customerWalletPayFixedFee : 0;
    const customerFee = Math.round(((parseFloat(amount) * customerFeePercent) / 100 + customerFixedFee) * 100) / 100;
    const totalCustomerDebit = Math.round((parseFloat(amount) + customerFee) * 100) / 100;

    // Verify customer wallet has enough balance for Bill + Convenience Fee
    const customerWalletCheck = await Wallet.findOne({ ownerId: customer._id, ownerType: { $in: ['User', 'user', 'Customer', 'customer'] } });
    const minRedeemable = await getMinRedeemablePoints();
    const minBlocked = redemptionBlockedReason(customerWalletCheck?.balance || 0, minRedeemable);
    if (minBlocked) return res.status(400).json({ success: false, code: 'MIN_REDEEM_BALANCE', message: minBlocked });
    if (!customerWalletCheck || (customerWalletCheck.balance || 0) < totalCustomerDebit) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance. Bill: ₹${amount}${customerFee > 0 ? `, Convenience Fee (${customerFeePercent}%): ₹${customerFee}` : ''}. Total required: ₹${totalCustomerDebit}, Available: ₹${customerWalletCheck?.balance?.toFixed(2) || '0.00'}`,
      });
    }

    let txn;
    let isDuplicate = false;

    await session.withTransaction(async () => {
      // Guard against a double-tap or naive network retry creating a second,
      // separate payment — the atomic debit above only stops the wallet from
      // going negative, it doesn't stop two legitimate-looking payments from
      // both succeeding. Treat an identical payment to the same vendor within
      // the last 10s as a retry of the same request, not a new one.
      const recentDuplicate = await Transaction.findOne({
        customerId: customer._id,
        vendorId: vendor._id,
        amount: parseFloat(amount),
        paymentMethod: 'Wallet',
        createdAt: { $gte: new Date(Date.now() - 10000) },
      }).session(session);

      if (recentDuplicate) {
        txn = recentDuplicate;
        isDuplicate = true;
        return;
      }

      const created = await Transaction.create([{
        transactionId, customerId: customer._id, customerZeebacId: customer.zeebacId,
        customerPhone: customer.phone, customerName: customer.name,
        vendorId: vendor._id, vendorZeebacId: vendor.zeebacId,
        vendorName: vendor.storeName, vendorPhone: vendor.phone,
        vendorCategory: vendor.category, type: 'qr_cashback',
        initiatedBy: 'customer', source: 'customer_request',
        amount: parseFloat(amount), cashbackPercent: vendor.cashbackRate,
        cashbackAmount, paymentMethod: 'Wallet', status: 'Approved',
        convenienceFee: customerFee,
        totalPaid: totalCustomerDebit,
      }], { session });
      txn = created[0];

      // Customer: debit the bill amount, then debit convenience fee (if any), then credit their own cashback back.
      await debitWallet({
        session, ownerId: customer._id, ownerType: 'User',
        amount: parseFloat(amount), category: 'payment_received',
        description: `Payment to ${vendor.storeName} (Wallet)`,
        referenceId: txn._id, referenceType: 'Transaction',
      });

      if (customerFee > 0) {
        await debitWallet({
          session, ownerId: customer._id, ownerType: 'User',
          amount: customerFee, category: 'platform_fee',
          description: `Convenience fee (${customerFeePercent}%) on wallet payment to ${vendor.storeName}`,
          referenceId: txn._id, referenceType: 'Transaction',
        });
      }

      // Store: the customer paid in coins → credited to the store's earned coins (not money, not withdrawable).
      await creditStoreForRedemption({
        vendorId: vendor._id,
        coins: parseFloat(amount),
        key: `TX:${txn._id}`,
        description: `${parseFloat(amount)} coins received from ${customer.name || 'customer'} (wallet payment)`,
        referenceId: txn._id,
        referenceType: 'Transaction',
        session,
      });
      // Cashback: funded from the store's coins (earned first, then purchased); stops at zero.
      const funded = await debitVendorCashbackCoins({
        session, vendorId: vendor._id, ownerZeebacId: vendor.zeebacId,
        amount: cashbackAmount, category: 'cashback',
        description: `Cashback given to ${customer.name}`,
        referenceId: txn._id, referenceType: 'Transaction',
      });
      if (funded.amount < cashbackAmount) {
        await Transaction.updateOne({ _id: txn._id }, { $set: { cashbackAmount: funded.amount } }, { session });
        txn.cashbackAmount = funded.amount;
      }
      if (funded.amount > 0) {
        await creditWallet({
          session, ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId,
          amount: funded.amount, category: 'cashback',
          description: `Cashback from ${vendor.storeName}`,
          referenceId: txn._id, referenceType: 'Transaction',
        });
      }
      if (platformFee > 0) {
        await debitWallet({
          session, ownerId: vendor._id, ownerType: 'Vendor',
          amount: platformFee, category: 'platform_fee',
          description: `Zeebac platform fee (${commissionPercent}%) on wallet payment from ${customer.name}`,
          referenceId: txn._id, referenceType: 'Transaction',
        });
      }

      // Admin Platform Wallet: credit customer convenience fee and vendor platform fee
      const adminUser = await AdminUser.findOne({ role: { $in: ['super_admin', 'admin'] } }).session(session);
      if (adminUser) {
        const totalFeeToAdmin = Math.round((customerFee + platformFee) * 100) / 100;
        if (totalFeeToAdmin > 0) {
          await creditWallet({
            session, ownerId: adminUser._id, ownerType: 'Admin', ownerZeebacId: 'ZEEBAC-ADMIN',
            amount: totalFeeToAdmin, category: 'platform_fee',
            description: `Platform fee earned on wallet txn ${txn.transactionId} (Customer Fee: ₹${customerFee}, Vendor Fee: ₹${platformFee})`,
            referenceId: txn._id, referenceType: 'Transaction',
          });
        }
      }

      await Vendor.findByIdAndUpdate(vendor._id, { $inc: { 'stats.totalRevenue': parseFloat(amount) } }, { session });
    });

    if (!isDuplicate) {
      checkAndNotifyFraud(txn).catch(e => logger.error('Fraud check failed', e));

      await User.findByIdAndUpdate(req.user.id, { $pull: { recentVendors: vendor._id } });
      await User.findByIdAndUpdate(req.user.id, { $push: { recentVendors: { $each: [vendor._id], $position: 0, $slice: 10 } } });
    }

    const customerWallet = await Wallet.findOne({ ownerId: customer._id, ownerType: 'User' });

    res.status(200).json({
      success: true,
      data: {
        transaction: {
          transactionId: txn.transactionId,
          amount: txn.amount,
          cashbackAmount: txn.cashbackAmount,
          cashbackPercent: txn.cashbackPercent,
          status: txn.status,
          timestamp: txn.timestamp,
          convenienceFee: customerFee,
          totalPaid: totalCustomerDebit,
        },
        vendor: { name: vendor.storeName },
        billAmount: parseFloat(amount),
        convenienceFee: customerFee,
        totalPaid: totalCustomerDebit,
        cashbackEarned: txn.cashbackAmount,
        newBalance: customerWallet?.balance,
      }
    });

  } catch (error) {
    if (error instanceof InsufficientBalanceError) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance' });
    }
    logger.error(`processWalletPayment error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  } finally {
    session.endSession();
  }
};

/**
 * Claim cashback using 12-digit UPI UTR / Reference ID / Transaction ID.
 * Specifically handles the case when Google Pay or UPI apps hide customer phone number
 * during counter QR scans.
 *
 * @route POST /api/user/transactions/claim-upi-utr
 * @param {string} req.body.utr - 12-digit UPI reference ID, RRN, or gateway payment ID
 */
export const claimUpiCashbackByUtr = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const customerId = req.user.id;
    const { utr } = req.body;

    if (!utr || typeof utr !== 'string' || !utr.trim()) {
      return res.status(400).json({ success: false, message: 'UPI Reference ID / UTR is required' });
    }

    const cleanUtr = utr.trim();

    // 1. Find transaction matching utr, gatewayPaymentId, or transactionId
    const tx = await Transaction.findOne({
      $or: [
        { 'gateway.utr': cleanUtr },
        { 'gateway.gatewayPaymentId': cleanUtr },
        { transactionId: cleanUtr },
      ],
    });

    if (!tx) {
      return res.status(404).json({
        success: false,
        message: 'No payment found matching this UPI Reference ID / UTR. Please ensure your payment to the store was completed.',
      });
    }

    // 2. Duplicate claim validation
    if (tx.customerId && tx.cashbackAmount > 0) {
      if (tx.customerId.toString() === customerId.toString()) {
        return res.status(400).json({
          success: false,
          message: 'You have already claimed cashback for this payment!',
        });
      }
      return res.status(400).json({
        success: false,
        message: 'This UPI payment has already been claimed for cashback.',
      });
    }

    // 3. Find customer and vendor
    const customer = await User.findById(customerId);
    if (!customer) {
      return res.status(404).json({ success: false, message: 'Customer account not found' });
    }

    const vendor = await Vendor.findById(tx.vendorId);
    if (!vendor || vendor.status !== 'Verified') {
      return res.status(400).json({ success: false, message: 'Store is not eligible for cashback' });
    }

    // 4. Check vendor subscription
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, vendorBalance);

    const cashbackRate = vendor.cashbackRate || 0;
    const cashbackAmount = calculateCashback(tx.amount, cashbackRate);

    if (subState.cashbackBlocked || cashbackAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: subState.cashbackBlockedReason || 'Invalid cashback amount for this transaction.',
      });
    }

    let updatedTx = null;
    let newCustomerBalance = 0;

    await session.withTransaction(async () => {
      // Debit vendor wallet for cashback
      await debitWallet({
        session,
        ownerId: vendor._id,
        ownerType: 'Vendor',
        amount: cashbackAmount,
        category: 'cashback',
        description: `UPI UTR cashback paid to ${customer.name || customer.phone} (UTR: ${cleanUtr})`,
        gateway: { gatewayName: 'Razorpay', gatewayOrderId: tx.gateway?.gatewayOrderId },
      });

      // Credit customer wallet for cashback
      const creditedWallet = await creditWallet({
        session,
        ownerId: customer._id,
        ownerType: 'User',
        ownerZeebacId: customer.zeebacId,
        amount: cashbackAmount,
        category: 'cashback',
        description: `Cashback earned at ${vendor.storeName} via UPI UTR Claim`,
        gateway: { gatewayName: 'Razorpay', gatewayOrderId: tx.gateway?.gatewayOrderId, gatewayPaymentId: `${tx.gateway?.gatewayPaymentId || cleanUtr}_claim_${tx._id}` },
      });
      newCustomerBalance = creditedWallet.balance;

      // Update Transaction to link to this customer
      tx.customerId = customer._id;
      tx.customerZeebacId = customer.zeebacId;
      tx.customerPhone = customer.phone;
      tx.customerName = customer.name;
      tx.cashbackAmount = cashbackAmount;
      tx.cashbackPercent = cashbackRate;
      tx.source = 'upi_utr_claim';
      tx.status = 'Approved';
      if (!tx.gateway?.utr) {
        tx.gateway = tx.gateway || {};
        tx.gateway.utr = cleanUtr;
      }
      await tx.save({ session });
      updatedTx = tx;

      // First purchase referral bonus
      await claimFirstPurchaseReferralBonus({ session, customer });
    });

    // 5. Post-transaction notifications and socket events
    try {
      await sendNotification({
        recipientId: customer._id,
        recipientType: 'customer',
        fcmTokens: customer.fcmTokens || [],
        type: 'credit',
        title: 'Cashback Claimed! 💸',
        message: `You received ₹${cashbackAmount} cashback from ${vendor.storeName}!`,
        icon: 'account_balance_wallet',
        referenceId: updatedTx._id,
        referenceType: 'transaction',
      });

      const customerTokenSet = new Set(customer.fcmTokens || []);
      const vendorFcmTokens = (vendor.fcmTokens || []).filter((t) => !customerTokenSet.has(t));

      await sendNotification({
        recipientId: vendor._id,
        recipientType: 'vendor',
        fcmTokens: vendorFcmTokens,
        type: 'credit',
        title: 'Cashback Claimed by Customer',
        message: `Customer ${customer.name || customer.phone} claimed ₹${cashbackAmount} cashback for ₹${tx.amount} UPI payment (UTR: ${cleanUtr}).`,
        icon: 'payments',
        referenceId: updatedTx._id,
        referenceType: 'transaction',
      });
    } catch (notifErr) {
      logger.error(`[claimUpiCashbackByUtr] Notification error: ${notifErr.message}`);
    }

    try {
      const io = getIO();
      io.to(`user_${customer._id}`).emit('wallet_updated', {
        balanceCredit: cashbackAmount,
        newBalance: newCustomerBalance,
        message: `You received ₹${cashbackAmount} cashback from ${vendor.storeName}!`,
        transactionId: updatedTx.transactionId,
      });
    } catch {
      // socket might be uninitialized in test
    }

    return res.status(200).json({
      success: true,
      message: `Successfully claimed ₹${cashbackAmount} cashback from ${vendor.storeName}!`,
      data: {
        transactionId: updatedTx.transactionId,
        amount: tx.amount,
        cashbackEarned: cashbackAmount,
        vendorName: vendor.storeName,
        vendorZeebacId: vendor.zeebacId,
        newWalletBalance: newCustomerBalance,
      },
    });
  } catch (error) {
    logger.error(`[claimUpiCashbackByUtr] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server Error claiming UPI cashback', error: error.message });
  } finally {
    session.endSession();
  }
};

// ─── Security: Set or Update Security PIN ───
export const setupSecurityPin = async (req, res) => {
  try {
    const { pin, currentPin } = req.body;
    const cleanPin = String(pin || '').trim();

    if (!cleanPin || !/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ success: false, message: 'Security PIN must be exactly 4 digits' });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // If a PIN is already set, require verification of the current PIN
    if (user.security?.securityPin) {
      if (!currentPin) {
        return res.status(400).json({ success: false, message: 'Current PIN is required to set a new PIN' });
      }
      const isMatch = await bcrypt.compare(String(currentPin).trim(), user.security.securityPin);
      if (!isMatch) {
        // 400, not 401: a wrong PIN is a bad request, not an auth/token failure.
        // Reusing 401 here collided with the axios interceptor's "token expired,
        // refresh and retry" logic and with the auth middleware's own 401s,
        // which is what made a genuinely correct PIN look rejected after the
        // access token had quietly expired.
        return res.status(400).json({ success: false, message: 'Current PIN is incorrect' });
      }
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPin = await bcrypt.hash(cleanPin, salt);

    if (!user.security) {
      user.security = {};
    }
    user.security.securityPin = hashedPin;
    await user.save();

    logger.info(`[Security] User ${user._id} configured Security PIN`);
    return res.status(200).json({
      success: true,
      message: 'Security PIN set successfully',
      data: {
        hasPin: true,
        biometricEnabled: !!user.security.biometricEnabled,
      },
    });
  } catch (error) {
    logger.error(`[setupSecurityPin] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Security: Toggle Biometric Authentication ───
export const toggleBiometricSecurity = async (req, res) => {
  try {
    const { enabled, credentialId } = req.body;
    const isEnabled = Boolean(enabled);

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (!user.security) {
      user.security = {};
    }

    // Require a fallback PIN before enabling biometrics
    if (isEnabled && !user.security.securityPin) {
      return res.status(400).json({
        success: false,
        message: 'Please set up a Security PIN/Password first as a fallback before enabling biometrics.',
        code: 'PIN_REQUIRED',
      });
    }

    user.security.biometricEnabled = isEnabled;
    if (credentialId) {
      user.security.biometricCredentialId = String(credentialId);
    }
    await user.save();

    logger.info(`[Security] User ${user._id} set biometricEnabled = ${isEnabled}`);
    return res.status(200).json({
      success: true,
      message: isEnabled ? 'Biometric security enabled successfully' : 'Biometric security disabled',
      data: {
        biometricEnabled: user.security.biometricEnabled,
        hasPin: !!user.security.securityPin,
      },
    });
  } catch (error) {
    logger.error(`[toggleBiometricSecurity] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// In-memory failed attempts tracker: Map<userId, { count: number, lastAttempt: number }>
const failedUserPinAttempts = new Map();

// ─── Security: Verify Security PIN ───
export const verifySecurityPin = async (req, res) => {
  try {
    const { pin } = req.body;
    const cleanPin = String(pin || '').trim();
    if (!cleanPin || !/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ success: false, message: 'Security PIN must be exactly 4 digits' });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (!user.security?.securityPin) {
      return res.status(400).json({ success: false, message: 'No Security PIN is configured on this account' });
    }

    const isMatch = await bcrypt.compare(cleanPin, user.security.securityPin);

    // CRITICAL FIX: If PIN is correct, ALWAYS allow login/unlock and reset any failed attempts!
    if (isMatch) {
      failedUserPinAttempts.delete(String(user._id));
      return res.status(200).json({
        success: true,
        message: 'PIN verified successfully',
      });
    }

    // IF PIN IS INCORRECT: track attempts
    const userId = String(user._id);
    const now = Date.now();
    const tracker = failedUserPinAttempts.get(userId) || { count: 0, lastAttempt: now };

    // Reset tracker if last wrong attempt was more than 1 minute ago
    if (now - tracker.lastAttempt > 60 * 1000) {
      tracker.count = 0;
    }

    tracker.count += 1;
    tracker.lastAttempt = now;
    failedUserPinAttempts.set(userId, tracker);

    const remaining = Math.max(0, 5 - tracker.count);
    if (tracker.count >= 5) {
      // 429 (rate limited), not 401 — an actual auth/token failure must stay
      // the only thing that returns 401 here, or the axios refresh-and-retry
      // interceptor misreads a lockout as an expired token.
      return res.status(429).json({
        success: false,
        message: 'Too many incorrect PIN attempts. Please enter your correct PIN or wait 1 minute.',
      });
    }

    // 400, not 401: wrong PIN is a bad request, not an auth/token failure —
    // see the matching note in setupSecurityPin above for why this matters.
    return res.status(400).json({
      success: false,
      message: `Incorrect Security PIN. (${remaining} attempts remaining)`,
    });
  } catch (error) {
    logger.error(`[verifySecurityPin] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Customer Wallet Add Funds (Razorpay & Dynamic UPI QR) ───

// 1. Create Razorpay Order for Customer Wallet Top-up
export const createUserWalletOrder = async (req, res) => {
  try {
    const { amount } = req.body;
    const rechargeAmount = Number(amount);
    if (!rechargeAmount || rechargeAmount < 1) {
      return res.status(400).json({ success: false, message: 'Invalid amount. Minimum recharge is ₹1.' });
    }

    const options = {
      amount: Math.round(rechargeAmount * 100), // paise
      currency: 'INR',
      receipt: `u_rcpt_${Date.now()}`,
      notes: {
        type: 'customer_wallet_recharge',
        customerId: req.user.id,
      },
    };

    const order = await getRazorpayInstance().orders.create(options);
    if (!order) return res.status(500).json({ success: false, message: 'Failed to create Razorpay order' });

    res.status(200).json({
      success: true,
      order: {
        id: order.id,
        amount: order.amount,
        currency: order.currency,
        key: process.env.RAZORPAY_KEY_ID,
      },
    });
  } catch (error) {
    const errorMsg = error.error ? error.error.description : error.message;
    logger.error(`Error in createUserWalletOrder: ${errorMsg}`);
    res.status(500).json({ success: false, message: errorMsg || 'Server Error' });
  }
};

// 2. Verify Razorpay Payment and Credit Customer Wallet
export const verifyUserWalletPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }

    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    const verifiedAmount = await fetchVerifiedPaymentAmount(razorpay_payment_id);
    const customer = await User.findById(req.user.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer account not found' });

    let wallet;
    await session.withTransaction(async () => {
      await assertGatewayPaymentNotProcessed(session, razorpay_payment_id);

      wallet = await creditWallet({
        session,
        ownerId: customer._id,
        ownerType: 'User',
        ownerZeebacId: customer.zeebacId,
        amount: verifiedAmount,
        category: 'recharge',
        description: 'Wallet Recharge via Razorpay',
        referenceType: 'Transaction',
        gateway: {
          gatewayName: 'Razorpay',
          gatewayOrderId: razorpay_order_id,
          gatewayPaymentId: razorpay_payment_id,
        },
      });
    });

    res.status(200).json({
      success: true,
      message: `₹${verifiedAmount} added to your ZeeBac wallet successfully!`,
      data: { balance: wallet.balance },
    });
  } catch (error) {
    if (error instanceof DuplicatePaymentError) {
      return res.status(409).json({ success: false, message: 'This payment has already been credited to a wallet.' });
    }
    logger.error(`Error in verifyUserWalletPayment: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Payment verification failed' });
  } finally {
    session.endSession();
  }
};

// 3. Generate Dynamic UPI QR details for Customer Wallet Top-up
export const getWalletDynamicUpiQr = async (req, res) => {
  try {
    const { amount } = req.body;
    const rechargeAmount = Number(amount);
    if (!rechargeAmount || rechargeAmount < 1) {
      return res.status(400).json({ success: false, message: 'Invalid amount. Minimum recharge is ₹1.' });
    }

    const customer = await User.findById(req.user.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

    const refId = `ZBW${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;
    const { getAdminUpiId } = await import('../utils/adminUpi.util.js');
    const payeeVpa = await getAdminUpiId();
    if (!payeeVpa) {
      return res.status(503).json({
        success: false,
        code: 'UPI_NOT_CONFIGURED',
        message: 'Adding money over UPI is temporarily unavailable. Please contact Zeebac support.',
      });
    }
    const payeeName = 'ZeeBac Rewards';
    const note = `ZeeBac Topup ${customer.zeebacId}`;

    const upiUri = `upi://pay?pa=${encodeURIComponent(payeeVpa)}&pn=${encodeURIComponent(payeeName)}&am=${encodeURIComponent(rechargeAmount.toFixed(2))}&cu=INR&tr=${encodeURIComponent(refId)}&tn=${encodeURIComponent(note)}`;

    res.status(200).json({
      success: true,
      data: {
        upiUri,
        payeeVpa,
        payeeName,
        amount: rechargeAmount,
        refId,
        customerZeebacId: customer.zeebacId,
        extraCharge: 0,
      },
    });
  } catch (error) {
    logger.error(`Error in getWalletDynamicUpiQr: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 4. Claim Direct UPI Payment via 12-digit UTR
export const claimWalletUpiPayment = async (req, res) => {
  try {
    const customer = await User.findById(req.user.id).select('zeebacId name phone');
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
    const request = await submitTopupRequest({ ownerType: 'User', owner: customer, utr: req.body.utr, amount: req.body.amount });
    res.status(202).json({
      success: true,
      pending: true,
      message: `Payment submitted for verification. ₹${request.amount} will be added after Zeebac confirms UTR ${request.utr}.`,
      data: { request, utr: request.utr },
    });
  } catch (error) {
    if (error instanceof TopupError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    logger.error(`claimWalletUpiPayment error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to submit UPI payment' });
  }
};




// ─── Phase 4E: Saved Delivery Addresses (Zomato-style step-by-step address management) ───

export const getSavedAddresses = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('savedAddresses location name phone');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // Seed from previous order if savedAddresses is empty
    if (!user.savedAddresses || user.savedAddresses.length === 0) {
      try {
        const lastOrder = await Order.findOne({
          customerId: user._id,
          deliveryAddress: { $exists: true, $ne: null },
        })
          .sort({ createdAt: -1 })
          .lean();

        if (lastOrder && lastOrder.deliveryAddress) {
          const raw =
            typeof lastOrder.deliveryAddress === 'string'
              ? lastOrder.deliveryAddress
              : lastOrder.deliveryAddress.fullAddress || lastOrder.deliveryAddress.street || '';

          if (raw && raw.trim() && raw !== 'Customer Address') {
            let house = raw;
            let recName = user.name || 'Customer';
            let recPhone = user.phone || '';
            const recipientMatch = raw.match(/\(([^,]+),\s*(\d+)\)$/);
            if (recipientMatch) {
              recName = recipientMatch[1].trim();
              recPhone = recipientMatch[2].trim();
              house = raw.replace(/\s*\([^)]+\)$/, '').trim();
            }

            const autoAddr = {
              label: 'Home',
              houseNo: house,
              street: '',
              landmark: '',
              city: user.location?.city || 'Indore',
              state: user.location?.state || 'Madhya Pradesh',
              pincode: user.location?.pincode || '',
              receiverName: recName,
              receiverPhone: recPhone,
              isDefault: true,
              createdAt: new Date(),
            };

            user.savedAddresses = [autoAddr];
            await user.save();
          }
        }
      } catch (seedErr) {
        logger.warn(`Could not seed address from last order: ${seedErr.message}`);
      }
    }

    res.status(200).json({
      success: true,
      data: {
        addresses: user.savedAddresses || [],
        primaryLocation: user.location || null,
        userName: user.name || '',
        userPhone: user.phone || '',
      },
    });
  } catch (error) {
    logger.error(`getSavedAddresses error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to fetch saved addresses' });
  }
};

const parseValidCoordPair = (lat, lng) => {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') {
    return null;
  }
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return null;
  if (nLat === 0 && nLng === 0) return null;
  if (nLat < -90 || nLat > 90 || nLng < -180 || nLng > 180) return null;
  return { latitude: nLat, longitude: nLng };
};

export const addSavedAddress = async (req, res) => {
  try {
    const {
      label = 'Home',
      houseNo,
      street = '',
      landmark = '',
      city = '',
      state = 'Uttar Pradesh',
      pincode = '',
      receiverName = '',
      receiverPhone = '',
      latitude,
      longitude,
      isDefault = false,
    } = req.body;

    if (!houseNo || !houseNo.trim()) {
      return res.status(400).json({ success: false, message: 'House/Flat number and building/apartment are required' });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (!user.savedAddresses) user.savedAddresses = [];

    const shouldBeDefault = Boolean(isDefault) || user.savedAddresses.length === 0;
    if (shouldBeDefault) {
      user.savedAddresses.forEach((a) => { a.isDefault = false; });
    }

    const pinnedCoords = parseValidCoordPair(latitude, longitude);
    const newAddr = {
      label: (label || 'Home').trim(),
      houseNo: houseNo.trim(),
      street: (street || '').trim(),
      landmark: (landmark || '').trim(),
      city: String(city || '').trim(),
      state: (state || 'Uttar Pradesh').trim(),
      pincode: (pincode || '').trim(),
      receiverName: (receiverName || user.name || 'Customer').trim(),
      receiverPhone: (receiverPhone || user.phone || '').trim(),
      ...(pinnedCoords ? { latitude: pinnedCoords.latitude, longitude: pinnedCoords.longitude } : {}),
      isDefault: shouldBeDefault,
      createdAt: new Date(),
    };

    user.savedAddresses.push(newAddr);
    await user.save();

    const added = user.savedAddresses[user.savedAddresses.length - 1];
    res.status(201).json({
      success: true,
      message: 'Address saved successfully',
      data: added,
      addresses: user.savedAddresses,
    });
  } catch (error) {
    logger.error(`addSavedAddress error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to save address' });
  }
};

export const deleteSavedAddress = async (req, res) => {
  try {
    const { id } = req.params;
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    user.savedAddresses = (user.savedAddresses || []).filter((a) => String(a._id) !== String(id));
    if (user.savedAddresses.length > 0 && !user.savedAddresses.some((a) => a.isDefault)) {
      user.savedAddresses[0].isDefault = true;
    }
    await user.save();

    res.status(200).json({
      success: true,
      message: 'Address deleted successfully',
      addresses: user.savedAddresses,
    });
  } catch (error) {
    logger.error(`deleteSavedAddress error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to delete address' });
  }
};

export const setDefaultAddress = async (req, res) => {
  try {
    const { id } = req.params;
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    user.savedAddresses.forEach((a) => {
      a.isDefault = String(a._id) === String(id);
    });
    await user.save();

    res.status(200).json({
      success: true,
      message: 'Default address updated',
      addresses: user.savedAddresses,
    });
  } catch (error) {
    logger.error(`setDefaultAddress error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to set default address' });
  }
};

export const updateSavedAddress = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      label,
      houseNo,
      street,
      landmark,
      city,
      state,
      pincode,
      receiverName,
      receiverPhone,
      latitude,
      longitude,
      isDefault,
    } = req.body;

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (!user.savedAddresses || user.savedAddresses.length === 0) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    const addr = user.savedAddresses.id
      ? user.savedAddresses.id(id)
      : user.savedAddresses.find((a) => String(a._id) === String(id));

    if (!addr) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    if (houseNo !== undefined && houseNo.trim()) addr.houseNo = houseNo.trim();
    if (street !== undefined) addr.street = street.trim();
    if (landmark !== undefined) addr.landmark = landmark.trim();
    if (city !== undefined) addr.city = city.trim();
    if (state !== undefined) addr.state = state.trim();
    if (pincode !== undefined) addr.pincode = pincode.trim();
    if (receiverName !== undefined) addr.receiverName = receiverName.trim();
    if (receiverPhone !== undefined) addr.receiverPhone = receiverPhone.trim();
    if (label !== undefined) addr.label = label.trim();
    if (latitude !== undefined || longitude !== undefined) {
      const pinnedCoords = parseValidCoordPair(latitude, longitude);
      if (pinnedCoords) {
        addr.latitude = pinnedCoords.latitude;
        addr.longitude = pinnedCoords.longitude;
      } else if (latitude === null && longitude === null) {
        addr.latitude = undefined;
        addr.longitude = undefined;
      }
    }

    if (isDefault) {
      user.savedAddresses.forEach((a) => {
        a.isDefault = String(a._id) === String(id);
      });
    }

    await user.save();

    res.status(200).json({
      success: true,
      message: 'Address updated successfully',
      data: addr,
      addresses: user.savedAddresses,
    });
  } catch (error) {
    logger.error(`updateSavedAddress error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to update address' });
  }
};
