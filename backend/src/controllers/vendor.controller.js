import mongoose from 'mongoose';
import { getActiveRuleFor, getMinRateFor, productCashbackFloor } from '../utils/cashbackRules.util.js';

// A product cashback % is optional: 0 / empty = use the store rate. When set,
// it may only raise cashback, never go below the store rate (and so never below
// the admin minimum). Returns an error message, or null when the rate is fine.
const checkProductCashbackRate = async (vendorId, rate) => {
  if (!(rate > 0)) return null;
  const vendor = await Vendor.findById(vendorId).select('shopType cashbackRate').lean();
  const floor = await productCashbackFloor(vendor);
  if (rate < floor) {
    return `Product cashback can't be lower than your store rate of ${floor}%. Leave it empty to use ${floor}%, or set a higher % for this product.`;
  }
  return null;
};
import Vendor from '../models/Vendor.js';
import OrderUsage from '../models/OrderUsage.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import Transaction from '../models/Transaction.js';
import WithdrawalRequest from '../models/WithdrawalRequest.js';
import CashbackRequest from '../models/CashbackRequest.js';
import PosBill from '../models/PosBill.js';
import CashbackRule from '../models/CashbackRule.js';
import RewardConfig from '../models/RewardConfig.js';
import Referral from '../models/Referral.js';
import SubscriptionPlan, { toPlanView, buildPlanBenefits, normalizeExtraChargeType } from '../models/SubscriptionPlan.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import OtpVerification from '../models/OtpVerification.js';
import AdminUser from '../models/AdminUser.js';
import B2BInvoice from '../models/B2BInvoice.js';
import Order from '../models/Order.js';
import Review from '../models/Review.js';
import Notification from '../models/Notification.js';
import GstFiling from '../models/GstFiling.js';
import { listSubcategoriesFor, listAllCategoriesWithSubcategories } from '../utils/category.util.js';
import { parseVariantsInput, assertProductMrp, VariantError, deriveFromVariants, syncProductFromVariants } from '../utils/productVariant.util.js';
import { adjustProductStock } from '../utils/variantStock.util.js';
import { toCategorySlug } from '../models/Category.js';
import bcrypt from 'bcryptjs';
import {
  validateGst, validateFssai, validatePan, validateAadhaar, normalizeAadhaar, normalizePan, validateAccountNumber, validateIfsc, validateUpi,
  collectDocumentErrors, normalizeGst, normalizeFssai, normalizeAccountNumber, normalizeIfsc, normalizeUpi,
  validateBusinessName, validateCategoryName, validateCity, validateState, validatePincode,
  validateLandmark, validateAddressLine, validateBankName, validateAccountHolderName,
  validateIndianMobile, validateEmailAddress, validatePersonName,
} from '../utils/documentValidators.js';
import { ensureVendorWelcomeCoins } from '../utils/vendorWelcomeCoins.util.js';
import { isZeroCoinGateEnabled, syncVendorCoinBalance } from '../utils/vendorCoinSync.util.js';
import { getSellerBalance } from '../utils/sellerSettlement.util.js';
import logger from '../utils/logger.js';
import { sendOtpSms } from '../utils/sms.util.js';
import { verifyOtpOnly } from './auth.controller.js';
import { getVendorSubscriptionState, resolvePlanPrice, getNewVendorBonusDays } from '../utils/subscription.util.js';
import { getMinRedeemablePoints, redemptionBlockedReason } from '../utils/pointsPolicy.util.js';
import { refreshVendorDuesState, collectVendorDues } from '../utils/orderDues.util.js';
import { buildPlanSnapshot, syncOpenCycleWithPlan, getVendorUsageSummary, getVendorCycleHistory, getCycleOrders } from '../utils/orderUsage.util.js';
import { applyPurchasedPlan, activateDueSubscriptions } from '../utils/subscriptionQueue.util.js';
import { activateSubscriptionFromPayment } from '../utils/subscriptionActivation.util.js';
import { getVendorPayoutUpi, buildCounterQrUri, canonicalUpi } from '../utils/vendorUpi.util.js';
import { sendNotification } from '../services/notification.service.js';
import { notifyAdmins } from '../utils/adminNotification.js';
import { TEST_OTP, isTestOtpEnabled } from '../utils/testOtp.util.js';
import { buildSnapshot, diffSnapshots, validateApplicationComplete, isManufacturerOrWholesaler } from '../utils/vendorApplication.util.js';
import { calculateCashback, validateVendorCashbackRate } from '../utils/cashback.util.js';
import { debitWallet, creditWallet, debitVendorCashbackCoins, getVendorCoinSummary, debitVendorWithdrawableBuckets, isBucketedWallet, InsufficientBalanceError, DuplicatePaymentError, assertGatewayPaymentNotProcessed } from '../utils/wallet.util.js';
import { creditStoreForRedemption } from '../utils/coinFlows.util.js';
import PointsTopupRequest from '../models/PointsTopupRequest.js';
import { claimFirstPurchaseReferralBonus } from '../utils/referral.util.js';
import { getRazorpayInstance, verifyRazorpaySignature, fetchVerifiedPaymentAmount, validateUpiWithPsp } from '../utils/razorpay.util.js';
import { signQrToken, verifyQrToken, looksLikeQrToken, VENDOR_QR_TTL_SECONDS } from '../utils/qr.util.js';
import CashbackSettlement from '../models/CashbackSettlement.js';
import {
  getVendorRedemptionCapacity,
  getVendorIssuanceCapacity,
  getVendorSettlementSummary,
  recordCashbackIssuance,
  recordCashbackRedemption,
} from '../utils/cashbackSettlement.util.js';
import { getIO } from '../socket/socket.js';

const safeSocketEmit = (room, event, data) => {
  try {
    const io = getIO();
    if (io) {
      if (data !== undefined) {
        io.to(room).emit(event, data);
      } else {
        io.emit(room, event);
      }
    }
  } catch (err) {
    logger.warn(`[Socket] Failed to emit ${event} to ${room}: ${err.message}`);
  }
};

// ── Vendor document-number validation (shared rules with the frontend) ──
// Format checks only; "is GST required for this business type" stays in validateApplicationComplete.
export const getVendorDocNumberErrors = (body = {}) => {
  let bank = body.bankDetails;
  if (typeof bank === 'string') { try { bank = JSON.parse(bank); } catch { bank = null; } }
  bank = bank && typeof bank === 'object' ? bank : {};
  const acc = bank.accountNumber;

  let addr = body.address;
  if (typeof addr === 'string') { try { addr = JSON.parse(addr); } catch { addr = null; } }
  addr = addr && typeof addr === 'object' ? addr : {};

  // Only fields actually present in the request are checked, so a partial
  // draft save isn't rejected for fields the vendor hasn't reached yet.
  const ifPresent = (value) => (value === undefined || value === null || String(value).trim() === '');

  const checks = [
    ['gstNumber', validateGst, body.gstNumber, {}],
    ['fssaiNumber', validateFssai, body.fssaiNumber, {}],
    ['aadhaarNumber', validateAadhaar, body.aadhaarNumber, {}],
    ['panNumber', validatePan, body.panNumber, {}],
    ['accountNumber', validateAccountNumber, acc, {}],
    ['ifscCode', validateIfsc, bank.ifscCode, { required: Boolean(normalizeAccountNumber(acc)) && bank.ifscCode !== undefined }],
    // A UPI ID may arrive as bankDetails.upiId (profile / payout form) or as a
    // top-level upiId (onboarding) — check whichever one was sent.
    ['upiId', validateUpi, bank.upiId !== undefined ? bank.upiId : body.upiId, {}],

    // ── Text fields: names must not carry digits, places must not carry
    // digits or symbols, pincode must be a real Indian PIN. Mirrors
    // Frontend/src/utils/documentValidators.js so a client that skips its
    // own checks (or a direct API call) still cannot store junk.
    ['storeName', validateBusinessName, body.storeName, { label: 'Business name' }],
    ['subCategory', validateCategoryName, body.subCategory, { label: 'Sub-category' }],
    ['ownerName', validatePersonName, body.ownerName, { label: 'Owner name' }],
    ['businessContactNumber', validateIndianMobile, body.businessContactNumber, { label: 'Business contact number' }],
    ['businessEmail', validateEmailAddress, body.businessEmail, { label: 'Business email' }],
    ['address.fullAddress', validateAddressLine, addr.fullAddress, { label: 'Business address' }],
    ['address.landmark', validateLandmark, addr.landmark, {}],
    ['address.city', validateCity, addr.city, {}],
    ['address.state', validateState, addr.state, {}],
    ['address.pincode', validatePincode, addr.pincode, {}],
    ['bankDetails.accountHolderName', validateAccountHolderName, bank.accountHolderName, {}],
    ['bankDetails.bankName', validateBankName, bank.bankName, {}],
  ].filter(([, , value, opts]) => opts?.required || !ifPresent(value));

  return collectDocumentErrors(checks);
};

const sendVendorDocErrors = (res, errors) => res.status(400).json({
  success: false,
  code: 'INVALID_DOCUMENT_NUMBER',
  message: Object.values(errors)[0],
  errors,
});

const DOCUMENT_FIELDS = ['aadhaarPan', 'gstCertificate', 'shopLicense', 'cancelledCheque', 'panCard', 'additionalDoc', 'udyamCertificate', 'trademarkCertificate', 'fssaiCertificate'];

// Applies whatever Step 2/3 fields & files are present in the request onto the
// vendor doc (in-memory only — caller must .save()). Shared by draft/submit/resubmit
// so all three accept the same payload shape.
/** Retailer with no cashback rate yet → the admin's current minimum for its store type. */
const fillDefaultCashbackRate = async (vendor) => {
  if (isManufacturerOrWholesaler(vendor.businessType)) return;
  if (vendor.cashbackRate === undefined || vendor.cashbackRate === null) {
    vendor.cashbackRate = await getMinRateFor(vendor.shopType);
  }
};

export const applyApplicationFields = (vendor, body = {}, files = {}) => {
  const {
    storeName, shopType, businessType, retailerSubtype, category, subCategory, description,
    businessContactNumber, businessEmail, gstNumber, registrationNumber, fssaiNumber,
    aadhaarNumber, panNumber,
    address, lat, lng, businessHours,
  } = body;

  const ALLOWED_BUSINESS_TYPES = ['Manufacturer', 'Wholesaler', 'Retailer'];
  const ALLOWED_RETAILER_SUBTYPES = ['independent_store', 'chain_brand'];

  if (storeName !== undefined) vendor.storeName = storeName;

  if (businessType !== undefined) {
    if (businessType) {
      const match = ALLOWED_BUSINESS_TYPES.find(t => t.toLowerCase() === String(businessType).trim().toLowerCase());
      if (!match) {
        throw new Error(`Invalid business type: ${businessType}. Must be one of: ${ALLOWED_BUSINESS_TYPES.join(', ')}`);
      }
      vendor.businessType = match;
    } else {
      vendor.businessType = null;
    }
  }

  if (retailerSubtype !== undefined) {
    if (retailerSubtype) {
      const candidate = String(retailerSubtype).trim().toLowerCase().replace(/[\s&]+/g, '_');
      if (!ALLOWED_RETAILER_SUBTYPES.includes(candidate)) {
        throw new Error(`Invalid retailer subtype: ${retailerSubtype}. Must be one of: ${ALLOWED_RETAILER_SUBTYPES.join(', ')}`);
      }
      vendor.retailerSubtype = candidate;
      vendor.shopType = candidate === 'chain_brand' ? 'Chain & Brand' : 'Independent Store';
    } else {
      vendor.retailerSubtype = null;
    }
  }

  if (shopType !== undefined) {
    vendor.shopType = shopType;
    if (vendor.businessType === 'Retailer' && retailerSubtype === undefined) {
      vendor.retailerSubtype = shopType === 'Chain & Brand' ? 'chain_brand' : 'independent_store';
    }
  }
  if (category !== undefined) vendor.category = category;
  if (subCategory !== undefined) vendor.subCategory = subCategory;
  if (body.isStoreOpen !== undefined) vendor.isStoreOpen = Boolean(body.isStoreOpen);
    if (description !== undefined) vendor.description = description;
  if (businessContactNumber !== undefined) vendor.businessContactNumber = businessContactNumber;
  if (businessEmail !== undefined) vendor.businessEmail = businessEmail;
  if (gstNumber !== undefined) vendor.gstNumber = normalizeGst(gstNumber);
  if (registrationNumber !== undefined) vendor.registrationNumber = registrationNumber;
  if (fssaiNumber !== undefined) vendor.fssaiNumber = normalizeFssai(fssaiNumber);
  if (aadhaarNumber !== undefined) vendor.aadhaarNumber = normalizeAadhaar(aadhaarNumber);
  if (panNumber !== undefined) vendor.panNumber = normalizePan(panNumber);
  if (body.cashbackRate !== undefined && body.cashbackRate !== null && body.cashbackRate !== '') {
    vendor.cashbackRate = Number(body.cashbackRate);
  } else if (isManufacturerOrWholesaler(vendor.businessType)) {
    if (vendor.cashbackRate === undefined || vendor.cashbackRate === null) {
      vendor.cashbackRate = 0;
    }
  }
  // A retailer with no rate yet gets the admin's minimum for its store type,
  // filled in by the caller (fillDefaultCashbackRate) — it needs a DB read.

  if (address !== undefined) {
    let addressObj = address;
    if (typeof address === 'string') {
      try {
        addressObj = JSON.parse(address);
      } catch {
        addressObj = { fullAddress: address };
      }
    }
    if (typeof addressObj === 'object' && addressObj !== null) {
      vendor.address = { ...(vendor.address?.toObject ? vendor.address.toObject() : vendor.address), ...addressObj };
    }
  }

  if (lat && lng) {
    vendor.location = { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] };
  }

  if (businessHours !== undefined) {
    let hoursObj = businessHours;
    if (typeof businessHours === 'string') {
      try {
        hoursObj = JSON.parse(businessHours);
      } catch {
        hoursObj = {};
      }
    }
    if (typeof hoursObj === 'object' && hoursObj !== null) {
      vendor.businessHours = { ...(vendor.businessHours?.toObject ? vendor.businessHours.toObject() : vendor.businessHours), ...hoursObj };
    }
  }

  // How the store gets paid. A UPI ID lets the customer app show a pay-to-store
  // QR / UPI intent at pickup; bank details are used for payouts. At least one of
  // the two is required before the application can be submitted.
  if (body.upiId !== undefined) vendor.upiId = normalizeUpi(body.upiId);

  if (body.bankDetails !== undefined) {
    let bank = body.bankDetails;
    if (typeof bank === 'string') {
      try {
        bank = JSON.parse(bank);
      } catch {
        bank = null;
      }
    }
    if (bank && typeof bank === 'object') {
      if (!vendor.bankDetails) vendor.bankDetails = {};
      if (bank.upiId !== undefined) vendor.bankDetails.upiId = normalizeUpi(bank.upiId);
      if (bank.accountHolderName !== undefined) vendor.bankDetails.accountHolderName = String(bank.accountHolderName).trim();
      if (bank.bankName !== undefined) vendor.bankDetails.bankName = String(bank.bankName).trim();
      if (bank.accountNumber !== undefined) vendor.bankDetails.accountNumber = normalizeAccountNumber(bank.accountNumber);
      if (bank.ifscCode !== undefined) vendor.bankDetails.ifscCode = normalizeIfsc(bank.ifscCode);
    }
  }

  // A UPI ID given on either field is kept in both, so the pickup QR and the
  // payout screens always read the same value.
  if (body.upiId !== undefined || body.bankDetails !== undefined) {
    const vpa = normalizeUpi(vendor.upiId) || normalizeUpi(vendor.bankDetails?.upiId);
    if (vpa) {
      if (!vendor.bankDetails) vendor.bankDetails = {};
      vendor.upiId = vpa;
      vendor.bankDetails.upiId = vpa;
    }
  }

  if (files) {
    const getUrl = (f) => (f ? (f.url || (f.filename?.startsWith('http') ? f.filename : null)) : null);

    if (files.storeLogo) vendor.storeLogo = vendor.profilePic = getUrl(files.storeLogo[0]);
    if (files.storeCoverImage) vendor.storeCoverImage = getUrl(files.storeCoverImage[0]);
    if (files.storeImages) vendor.storeImages = files.storeImages.map(f => getUrl(f)).filter(Boolean);

    for (const field of DOCUMENT_FIELDS) {
      if (files[field] && files[field][0]) {
        if (!vendor.documents) vendor.documents = {};
        vendor.documents[field] = {
          fileName: files[field][0].originalname,
          fileUrl: getUrl(files[field][0]),
          fileType: files[field][0].mimetype,
          uploadedAt: new Date(),
        };
      }
    }
  }
};

export const UPLOAD_FIELDS = [
  { name: 'storeLogo', maxCount: 1 },
  { name: 'storeCoverImage', maxCount: 1 },
  { name: 'storeImages', maxCount: 6 },
  { name: 'aadhaarPan', maxCount: 1 },
  { name: 'gstCertificate', maxCount: 1 },
  { name: 'shopLicense', maxCount: 1 },
  { name: 'panCard', maxCount: 1 },
  { name: 'cancelledCheque', maxCount: 1 },
  { name: 'additionalDoc', maxCount: 1 },
  { name: 'udyamCertificate', maxCount: 1 },
  { name: 'trademarkCertificate', maxCount: 1 },
  { name: 'fssaiCertificate', maxCount: 1 },
];

// ─── Vendor Onboarding: Save Draft (Steps 2-3) ───
export const saveApplicationDraft = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    if (vendor.applicationStatus !== 'DRAFT') {
      return res.status(409).json({ success: false, message: 'Application has already been submitted and can no longer be saved as a draft.' });
    }

    const docNumErrors = getVendorDocNumberErrors(req.body);
    if (Object.keys(docNumErrors).length) return sendVendorDocErrors(res, docNumErrors);
    applyApplicationFields(vendor, req.body, req.files);
    await fillDefaultCashbackRate(vendor);
    await vendor.save();

    res.status(200).json({ success: true, message: 'Draft saved', data: vendor });
  } catch (error) {
    logger.error(`[saveApplicationDraft] Error: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// ─── Vendor Onboarding: Submit Application (Step 4) ───
export const submitApplication = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    if (vendor.applicationStatus !== 'DRAFT') {
      return res.status(409).json({ success: false, message: 'Application has already been submitted.' });
    }

    const docNumErrors = getVendorDocNumberErrors(req.body);
    if (Object.keys(docNumErrors).length) return sendVendorDocErrors(res, docNumErrors);
    applyApplicationFields(vendor, req.body, req.files);
    await fillDefaultCashbackRate(vendor);

    const missing = validateApplicationComplete(vendor);
    if (missing.length > 0) {
      return res.status(400).json({ success: false, message: 'Application is incomplete.', missingFields: missing });
    }

    const isB2B = isManufacturerOrWholesaler(vendor.businessType);
    if (!isB2B) {
      const activeRule = await getActiveRuleFor(vendor.shopType);
      const minRequired = await getMinRateFor(vendor.shopType);
      if (vendor.cashbackRate === undefined || vendor.cashbackRate === null || Number(vendor.cashbackRate) < minRequired) {
        vendor.cashbackRate = minRequired;
      }
      const validation = validateVendorCashbackRate(vendor.cashbackRate, vendor.shopType, activeRule?.minCashback);
      if (!validation.valid) {
        vendor.cashbackRate = validation.minRate;
      }
    }

    const snapshot = buildSnapshot(vendor);
    const now = new Date();
    vendor.applicationStatus = 'PENDING_REVIEW';
    vendor.submittedAt = now;
    vendor.lastSubmittedAt = now;
    vendor.applicationHistory.push({
      version: 1,
      action: 'SUBMITTED',
      actionAt: now,
      actionByRole: 'vendor',
      changedFields: diffSnapshots(null, snapshot),
      snapshot,
    });

    await vendor.save();

    notifyAdmins('VENDOR_KYC', 'New Vendor Application', `The store "${vendor.storeName}" has submitted an application for approval.`, {
      referenceId: vendor._id, referenceType: 'Vendor', url: `/admin/vendors/${vendor._id}`,
    }).catch(e => logger.error('notifyAdmins failed', e));

    logger.info(`[submitApplication] Vendor ${vendor._id} submitted application`);
    res.status(200).json({ success: true, message: 'Application submitted successfully.', data: vendor });
  } catch (error) {
    logger.error(`[submitApplication] Error: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// ─── Vendor Onboarding: Resubmit After Rejection ───
export const resubmitApplication = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    if (vendor.applicationStatus !== 'REJECTED') {
      return res.status(409).json({ success: false, message: 'Only a rejected application can be resubmitted.' });
    }

    // Snapshot the application as it stood before this resubmission's edits —
    // the most recent history entry that carries a snapshot (SUBMITTED or RESUBMITTED).
    const previousEntry = [...vendor.applicationHistory].reverse().find(h => h.snapshot);
    const previousSnapshot = previousEntry ? previousEntry.snapshot : null;

    const docNumErrors = getVendorDocNumberErrors(req.body);
    if (Object.keys(docNumErrors).length) return sendVendorDocErrors(res, docNumErrors);
    applyApplicationFields(vendor, req.body, req.files);
    await fillDefaultCashbackRate(vendor);

    const missing = validateApplicationComplete(vendor);
    if (missing.length > 0) {
      return res.status(400).json({ success: false, message: 'Application is incomplete.', missingFields: missing });
    }

    const isB2B = isManufacturerOrWholesaler(vendor.businessType);
    if (!isB2B) {
      const activeRule = await getActiveRuleFor(vendor.shopType);
      const minRequired = await getMinRateFor(vendor.shopType);
      if (vendor.cashbackRate === undefined || vendor.cashbackRate === null || Number(vendor.cashbackRate) < minRequired) {
        vendor.cashbackRate = minRequired;
      }
      const validation = validateVendorCashbackRate(vendor.cashbackRate, vendor.shopType, activeRule?.minCashback);
      if (!validation.valid) {
        vendor.cashbackRate = validation.minRate;
      }
    }

    const newSnapshot = buildSnapshot(vendor);
    const changedFields = diffSnapshots(previousSnapshot, newSnapshot);
    const now = new Date();

    vendor.applicationStatus = 'RESUBMITTED';
    vendor.resubmissionCount = (vendor.resubmissionCount || 0) + 1;
    vendor.lastSubmittedAt = now;
    vendor.applicationHistory.push({
      version: vendor.resubmissionCount + 1,
      action: 'RESUBMITTED',
      actionAt: now,
      actionByRole: 'vendor',
      changedFields,
      snapshot: newSnapshot,
    });

    await vendor.save();

    notifyAdmins('VENDOR_KYC', 'Vendor Resubmitted Application', `The store "${vendor.storeName}" has resubmitted their application after rejection.`, {
      referenceId: vendor._id, referenceType: 'Vendor', url: `/admin/vendors/${vendor._id}`,
    }).catch(e => logger.error('notifyAdmins failed', e));

    logger.info(`[resubmitApplication] Vendor ${vendor._id} resubmitted application (count: ${vendor.resubmissionCount})`);
    res.status(200).json({ success: true, message: 'Application resubmitted successfully.', data: vendor, changedFields });
  } catch (error) {
    logger.error(`[resubmitApplication] Error: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// Helper to get or create wallet
const getOrCreateWallet = async (ownerId, ownerType, zeebacId) => {
  let wallet = await Wallet.findOne({ ownerId, ownerType });
  if (!wallet) {
    // New vendor wallets start empty with coin buckets enforced.
    wallet = await Wallet.create({ ownerId, ownerType, ownerZeebacId: zeebacId, ...(ownerType === 'Vendor' ? { bucketsVersion: 2, welcomeCoins: 0, purchasedPoints: 0, earnedCoins: 0, cashEarnings: 0 } : {}) });
  }
  return wallet;
};

// ─── Get Vendor Profile ───
export const getProfile = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('-refreshToken');
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const wallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const balance = wallet ? (wallet.balance || 0) : 0;
    const subscriptionState = getVendorSubscriptionState(vendor, balance);

    const vendorObj = vendor.toObject ? vendor.toObject() : vendor;
    vendorObj.walletBalance = balance;
    vendorObj.subscriptionState = subscriptionState;

    if (vendorObj.security) {
      vendorObj.security.hasPin = Boolean(vendorObj.security.securityPin);
      delete vendorObj.security.securityPin;
    } else {
      vendorObj.security = { biometricEnabled: false, hasPin: false, biometricCredentialId: null };
    }

    res.status(200).json({ success: true, data: vendorObj });
  } catch (error) {
    logger.error(`Error in vendor getProfile: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Update Vendor Profile ───
export const updateProfile = async (req, res) => {
  try {
    const { 
      storeName,
      gstNumber,
      fssaiNumber,
      description, 
      socialLinks, 
      bankDetails,
      address,
      email,
      operatingHours,
      businessHours,
      profilePic,
      cashbackRate,
      businessType,
      retailerSubtype,
      shopType,
    } = req.body;

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const ALLOWED_BUSINESS_TYPES = ['Manufacturer', 'Wholesaler', 'Retailer'];
    const ALLOWED_RETAILER_SUBTYPES = ['independent_store', 'chain_brand'];

    if (businessType !== undefined) {
      if (businessType) {
        const match = ALLOWED_BUSINESS_TYPES.find(t => t.toLowerCase() === String(businessType).trim().toLowerCase());
        if (!match) {
          return res.status(400).json({
            success: false,
            message: `Invalid business type: ${businessType}. Must be one of: ${ALLOWED_BUSINESS_TYPES.join(', ')}`,
          });
        }
        vendor.businessType = match;
      } else {
        vendor.businessType = null;
      }
    }

    if (retailerSubtype !== undefined) {
      if (retailerSubtype) {
        const candidate = String(retailerSubtype).trim().toLowerCase().replace(/[\s&]+/g, '_');
        if (!ALLOWED_RETAILER_SUBTYPES.includes(candidate)) {
          return res.status(400).json({
            success: false,
            message: `Invalid retailer subtype: ${retailerSubtype}. Must be one of: ${ALLOWED_RETAILER_SUBTYPES.join(', ')}`,
          });
        }
        vendor.retailerSubtype = candidate;
        vendor.shopType = candidate === 'chain_brand' ? 'Chain & Brand' : 'Independent Store';
      } else {
        vendor.retailerSubtype = null;
      }
    }

    if (shopType !== undefined) {
      vendor.shopType = shopType;
      if (vendor.businessType === 'Retailer' && retailerSubtype === undefined) {
        vendor.retailerSubtype = shopType === 'Chain & Brand' ? 'chain_brand' : 'independent_store';
      }
    }

    if (cashbackRate !== undefined && cashbackRate !== null) {
      const isB2B = isManufacturerOrWholesaler(vendor.businessType);
      if (!isB2B) {
        const activeRule = await getActiveRuleFor(vendor.shopType);
        const validation = validateVendorCashbackRate(cashbackRate, vendor.shopType, activeRule?.minCashback);
        if (!validation.valid) {
          return res.status(400).json({
            success: false,
            message: `Cashback rate cannot be lower than the minimum required rate of ${validation.minRate}% for ${vendor.shopType || 'your store category'}.`,
          });
        }
      }
      vendor.cashbackRate = Number(cashbackRate);
    }

    if (description !== undefined) vendor.description = description;
    if (email !== undefined) vendor.email = email;
    if (storeName !== undefined && typeof storeName === 'string' && storeName.trim()) vendor.storeName = storeName.trim();
    {
      const docNumErrors = getVendorDocNumberErrors({
        gstNumber: req.body.gstNumber,
        fssaiNumber: req.body.fssaiNumber,
        bankDetails,
        // Profile edits can change these too, so they get the same text rules
        // as the onboarding wizard instead of going in unchecked.
        storeName: req.body.storeName,
        subCategory: req.body.subCategory,
        ownerName: req.body.ownerName,
        businessContactNumber: req.body.businessContactNumber,
        businessEmail: req.body.businessEmail,
        address: req.body.address,
      });
      if (Object.keys(docNumErrors).length) return sendVendorDocErrors(res, docNumErrors);
    }
    if (req.body.gstNumber !== undefined) vendor.gstNumber = normalizeGst(req.body.gstNumber);
    if (req.body.fssaiNumber !== undefined) vendor.fssaiNumber = normalizeFssai(req.body.fssaiNumber);

    if (businessHours !== undefined) {
      let hoursObj = businessHours;
      if (typeof businessHours === 'string') {
        try {
          hoursObj = JSON.parse(businessHours);
        } catch {
          hoursObj = {};
        }
      }
      if (typeof hoursObj === 'object' && hoursObj !== null) {
        vendor.businessHours = {
          openingTime: hoursObj.openingTime || vendor.businessHours?.openingTime || '09:00',
          closingTime: hoursObj.closingTime || vendor.businessHours?.closingTime || '22:00',
          workingDays: Array.isArray(hoursObj.workingDays) && hoursObj.workingDays.length > 0
            ? hoursObj.workingDays
            : (vendor.businessHours?.workingDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']),
        };
        vendor.markModified('businessHours');
      }
    }

    if (operatingHours !== undefined) {
      vendor.operatingHours = operatingHours;
      vendor.markModified('operatingHours');
    } else if (businessHours !== undefined && vendor.businessHours?.openingTime && vendor.businessHours?.closingTime) {
      const daysText = vendor.businessHours.workingDays?.length === 7 ? 'All Days' : (vendor.businessHours.workingDays?.join(', ') || 'All Days');
      vendor.operatingHours = `${vendor.businessHours.openingTime} - ${vendor.businessHours.closingTime} (${daysText})`;
      vendor.markModified('operatingHours');
    }

    if (profilePic !== undefined) vendor.profilePic = profilePic;
    if (req.files) {
      const getUrl = (f) => (f ? (f.url || (f.filename?.startsWith('http') ? f.filename : null)) : null);
      if (req.files.storeLogo) vendor.storeLogo = vendor.profilePic = getUrl(req.files.storeLogo[0]);
      if (req.files.profilePic) vendor.profilePic = getUrl(req.files.profilePic[0]);
      if (req.files.storeCoverImage) vendor.storeCoverImage = getUrl(req.files.storeCoverImage[0]);
      for (const field of DOCUMENT_FIELDS) {
        if (req.files[field] && req.files[field][0]) {
          if (!vendor.documents) vendor.documents = {};
          vendor.documents[field] = {
            fileName: req.files[field][0].originalname,
            fileUrl: getUrl(req.files[field][0]),
            fileType: req.files[field][0].mimetype,
            uploadedAt: new Date(),
            status: vendor.status === 'Verified' ? 'Verified' : 'Under Review',
          };
          vendor.markModified('documents');
        }
      }
    }
    
    if (socialLinks) {
      vendor.socialLinks = { ...vendor.socialLinks, ...socialLinks };
    }
    
    if (bankDetails) {
      if (!vendor.bankDetails) vendor.bankDetails = {};
      if (bankDetails.upiId !== undefined) vendor.bankDetails.upiId = bankDetails.upiId;
      if (bankDetails.accountHolderName !== undefined) vendor.bankDetails.accountHolderName = bankDetails.accountHolderName;
      if (bankDetails.bankName !== undefined) vendor.bankDetails.bankName = bankDetails.bankName;
      if (bankDetails.accountNumber !== undefined) vendor.bankDetails.accountNumber = normalizeAccountNumber(bankDetails.accountNumber);
      if (bankDetails.ifscCode !== undefined) vendor.bankDetails.ifscCode = normalizeIfsc(bankDetails.ifscCode);
    }

    if (address && typeof address === 'object') {
      if (!vendor.address) vendor.address = {};
      for (const key in address) {
        vendor.address[key] = address[key];
      }
    }

    if (req.body.customCategories !== undefined) {
      let cats = req.body.customCategories;
      if (typeof cats === 'string') {
        try {
          cats = JSON.parse(cats);
        } catch (_) {
          cats = cats.split(',').map(c => c.trim()).filter(Boolean);
        }
      }
      if (Array.isArray(cats)) {
        vendor.customCategories = Array.from(new Set(cats.map(c => String(c).trim()).filter(Boolean)));
      }
    }

    // Fix GeoJSON 2dsphere index error for existing bad data
    if (vendor.location && (!vendor.location.coordinates || vendor.location.coordinates.length === 0)) {
      vendor.location = undefined;
    }

    await vendor.save();
    
    logger.info(`[vendor.controller] Profile updated successfully for vendor ID: ${vendor._id}`);

    res.status(200).json({ success: true, message: 'Profile updated successfully', data: vendor });
  } catch (error) {
    logger.error(`Error in vendor updateProfile: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Get Dashboard Stats (Phase 3D Real Data + Sales Breakdown) ───
export const getDashboardStats = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const vendor = await Vendor.findById(vendorId);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);

    // Start of Today in IST converted back to UTC
    const startOfTodayUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - istOffset);

    // Start of Week (last 7 days)
    const startOfWeekUtc = new Date(startOfTodayUtc.getTime() - 6 * 24 * 60 * 60 * 1000);

    // Start of Current Month in IST converted back to UTC
    const startOfMonthUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), 1) - istOffset);

    // Start of Current Year in IST converted back to UTC
    const startOfYearUtc = new Date(Date.UTC(istNow.getUTCFullYear(), 0, 1) - istOffset);

    // Multi-period aggregation with Cash vs Digital breakdown
    const salesStats = await Transaction.aggregate([
      { $match: { vendorId: vendor._id, status: 'Approved' } },
      {
        $project: {
          amount: 1,
          cashbackAmount: 1,
          customerId: 1,
          txDate: { $ifNull: ["$timestamp", "$createdAt"] },
          isCash: {
            $regexMatch: {
              input: { $ifNull: ["$paymentMethod", "Cash"] },
              regex: "cash",
              options: "i"
            }
          }
        }
      },
      {
        $facet: {
          allTime: [
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                uniqueCustomers: { $addToSet: "$customerId" },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          today: [
            { $match: { txDate: { $gte: startOfTodayUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          weekly: [
            { $match: { txDate: { $gte: startOfWeekUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          monthly: [
            { $match: { txDate: { $gte: startOfMonthUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          yearly: [
            { $match: { txDate: { $gte: startOfYearUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ]
        }
      }
    ]);

    const extractPeriod = (facetArr) => {
      const row = facetArr?.[0] || {};
      const total = row.totalRevenue || 0;
      const cash = row.cashRevenue || 0;
      const digital = row.digitalRevenue || 0;
      const transactions = row.totalTransactions || 0;
      const cashbackGiven = row.totalCashbackGiven || 0;
      const cashPercentage = total > 0 ? Math.round((cash / total) * 100) : 0;
      const digitalPercentage = total > 0 ? 100 - cashPercentage : 0;
      return {
        total,
        cash,
        digital,
        transactions,
        cashbackGiven,
        cashPercentage,
        digitalPercentage
      };
    };

    const facetRes = salesStats[0] || {};
    const allTime = facetRes.allTime?.[0] || {};
    const todaySales = extractPeriod(facetRes.today);
    const weeklySales = extractPeriod(facetRes.weekly);
    const monthlySales = extractPeriod(facetRes.monthly);
    const yearlySales = extractPeriod(facetRes.yearly);
    const totalCustomersCount = (allTime.uniqueCustomers || []).filter(Boolean).length;

    res.status(200).json({
      success: true,
      data: {
        totalRevenue: allTime.totalRevenue || 0,
        businessType: vendor.businessType || 'Retailer',
        storeName: vendor.storeName || '',
        // What still stands between this merchant and trading on B2B. A UPI ID
        // is required: B2B payment is merchant-to-merchant, so without one
        // there is literally nowhere for a buyer's money to go, and both
        // invoice paths refuse to create anything.
        tradeReadiness: (() => {
          const upiId = String(vendor.bankDetails?.upiId || vendor.upiId || '').trim();
          const missing = [];
          if (!upiId) missing.push('UPI ID');
          return {
            canReceivePayment: Boolean(upiId),
            upiVerified: Boolean(
              vendor.bankDetails?.upiVerifiedValue &&
              vendor.bankDetails.upiVerifiedValue === vendor.bankDetails.upiId
            ),
            missingForTrade: missing,
          };
        })(),
        totalCustomers: totalCustomersCount,
        totalTransactions: allTime.totalTransactions || 0,
        avgRating: vendor.stats?.avgRating || 0,
        totalCashbackGiven: allTime.totalCashbackGiven || 0,
        cashbackRate: vendor.cashbackRate || 5,
        todaySales,
        salesBreakdown: {
          today: todaySales,
          weekly: weeklySales,
          monthly: monthlySales,
          yearly: yearlySales
        }
      }
    });
  } catch (error) {
    logger.error(`Error in vendor getDashboardStats: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Get Vendor Sales Analytics (Today / Weekly / Monthly / Yearly with transactions) ───
export const getVendorSalesAnalytics = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const vendor = await Vendor.findById(vendorId);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const { period = 'today', startDate, endDate } = req.query; // 'today' | 'weekly' | 'monthly' | 'yearly' | 'custom'

    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);

    const startOfTodayUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - istOffset);
    let startDateUtc;
    let endDateUtc = null;

    if (period === 'custom' && startDate) {
      const [sYear, sMonth, sDay] = startDate.split('-').map(Number);
      startDateUtc = new Date(Date.UTC(sYear, sMonth - 1, sDay) - istOffset);

      if (endDate) {
        const [eYear, eMonth, eDay] = endDate.split('-').map(Number);
        endDateUtc = new Date(Date.UTC(eYear, eMonth - 1, eDay, 23, 59, 59, 999) - istOffset);
      } else {
        endDateUtc = new Date(Date.UTC(sYear, sMonth - 1, sDay, 23, 59, 59, 999) - istOffset);
      }
    } else if (period === 'all' || period === 'alltime') {
      startDateUtc = new Date(0);
    } else if (period === 'weekly') {
      startDateUtc = new Date(startOfTodayUtc.getTime() - 6 * 24 * 60 * 60 * 1000);
    } else if (period === 'monthly') {
      startDateUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), 1) - istOffset);
    } else if (period === 'yearly') {
      startDateUtc = new Date(Date.UTC(istNow.getUTCFullYear(), 0, 1) - istOffset);
    } else {
      // today
      startDateUtc = startOfTodayUtc;
    }

    const dateFilter = { $gte: startDateUtc };
    if (endDateUtc) {
      dateFilter.$lte = endDateUtc;
    }

    const transactions = await Transaction.find({
      vendorId: vendor._id,
      status: 'Approved',
      $or: [
        { timestamp: dateFilter },
        { createdAt: dateFilter }
      ]
    }).sort({ timestamp: -1, createdAt: -1 });

    let totalAmount = 0;
    let cashAmount = 0;
    let digitalAmount = 0;
    let totalCashback = 0;

    const formattedList = transactions.map(t => {
      const isCash = /cash/i.test(t.paymentMethod || 'Cash');
      const amt = Number(t.amount) || 0;
      const cb = Number(t.cashbackAmount) || 0;

      totalAmount += amt;
      totalCashback += cb;
      if (isCash) {
        cashAmount += amt;
      } else {
        digitalAmount += amt;
      }

      return {
        id: t.transactionId,
        _id: t._id,
        customer: t.customerName || t.customerPhone || 'Customer',
        phone: t.customerPhone,
        amount: amt,
        cashbackAmount: cb,
        paymentMethod: t.paymentMethod || (isCash ? 'Cash' : 'Digital'),
        isCash,
        time: t.timestamp || t.createdAt,
        status: t.status
      };
    });

    const totalTxns = formattedList.length;
    const cashPercentage = totalAmount > 0 ? Math.round((cashAmount / totalAmount) * 100) : 0;
    const digitalPercentage = totalAmount > 0 ? 100 - cashPercentage : 0;

    res.status(200).json({
      success: true,
      data: {
        period,
        startDate: startDateUtc,
        summary: {
          total: totalAmount,
          cash: cashAmount,
          digital: digitalAmount,
          transactions: totalTxns,
          cashbackGiven: totalCashback,
          cashPercentage,
          digitalPercentage
        },
        transactions: formattedList
      }
    });
  } catch (error) {
    logger.error(`Error in getVendorSalesAnalytics: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Get Vendor Customers List (Phase 3D) ───
export const getVendorCustomers = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const mongoose = (await import('mongoose')).default;
    const vendorObjectId = new mongoose.Types.ObjectId(vendorId);
    
    // Find all customers who have transacted with this vendor
    const customersAggr = await Transaction.aggregate([
      { $match: { vendorId: vendorObjectId } },
      {
        $group: {
          _id: "$customerId",
          totalSpent: { $sum: "$amount" },
          totalTransactions: { $sum: 1 },
          lastTransactionDate: { $max: "$createdAt" },
          customerName: { $first: "$customerName" },
          customerPhone: { $first: "$customerPhone" },
          customerZeebacId: { $first: "$customerZeebacId" }
        }
      },
      {
        $lookup: {
          from: 'reviews',
          let: { custId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$vendorId", vendorObjectId] },
                    { $eq: ["$customerId", "$$custId"] },
                    { $eq: ["$isVisible", true] }
                  ]
                }
              }
            },
            { $project: { rating: 1 } },
            { $limit: 1 }
          ],
          as: 'customerReview'
        }
      },
      {
        $addFields: {
          reviewRating: {
            $ifNull: [{ $arrayElemAt: ["$customerReview.rating", 0] }, 0]
          }
        }
      },
      { $project: { customerReview: 0 } },
      { $sort: { lastTransactionDate: -1 } }
    ]);

    // Online orders are stored as Orders (not Transactions) — include their customers too
    const ordersAggr = await Order.aggregate([
      {
        $match: {
          vendorId: { $in: [vendorObjectId, String(vendorId)] },
          orderStatus: { $nin: ['CANCELLED', 'FAILED_DELIVERY'] },
          customerId: { $ne: null },
        },
      },
      {
        $group: {
          _id: '$customerId',
          totalSpent: { $sum: { $ifNull: ['$finalPayableAmount', '$totalAmount'] } },
          totalTransactions: { $sum: 1 },
          lastTransactionDate: { $max: '$createdAt' },
          customerName: { $first: { $ifNull: ['$customerName', '$customerDetails.name'] } },
          customerPhone: { $first: { $ifNull: ['$customerPhone', '$customerDetails.phone'] } },
        },
      },
    ]);

    const byCustomer = new Map();
    for (const c of customersAggr) byCustomer.set(String(c._id), { ...c, onlineOrders: 0 });
    for (const o of ordersAggr) {
      const key = String(o._id);
      const existing = byCustomer.get(key);
      if (existing) {
        existing.totalSpent = Math.round(((existing.totalSpent || 0) + (o.totalSpent || 0)) * 100) / 100;
        existing.totalTransactions = (existing.totalTransactions || 0) + o.totalTransactions;
        existing.onlineOrders = o.totalTransactions;
        if (new Date(o.lastTransactionDate) > new Date(existing.lastTransactionDate)) existing.lastTransactionDate = o.lastTransactionDate;
        existing.customerName = existing.customerName || o.customerName;
        existing.customerPhone = existing.customerPhone || o.customerPhone;
      } else {
        byCustomer.set(key, { ...o, onlineOrders: o.totalTransactions, reviewRating: 0 });
      }
    }

    // Fill missing names / Zeebac IDs / ratings from the user & review records
    const merged = [...byCustomer.values()];
    const missingIds = merged.filter((c) => !c.customerZeebacId || !c.customerName).map((c) => c._id).filter(Boolean);
    if (missingIds.length) {
      const users = await User.find({ _id: { $in: missingIds } }).select('name phone zeebacId').lean();
      const uMap = new Map(users.map((u) => [String(u._id), u]));
      for (const c of merged) {
        const u = uMap.get(String(c._id));
        if (!u) continue;
        c.customerName = c.customerName || u.name;
        c.customerPhone = c.customerPhone || u.phone;
        c.customerZeebacId = c.customerZeebacId || u.zeebacId;
      }
    }
    const orderOnly = merged.filter((c) => c.onlineOrders && !c.reviewRating).map((c) => c._id);
    if (orderOnly.length) {
      const reviews = await Review.find({ vendorId: vendorObjectId, customerId: { $in: orderOnly }, isVisible: true }).select('customerId rating').lean().catch(() => []);
      const rMap = new Map(reviews.map((r) => [String(r.customerId), r.rating]));
      for (const c of merged) if (rMap.has(String(c._id))) c.reviewRating = rMap.get(String(c._id));
    }
    merged.sort((a, b) => new Date(b.lastTransactionDate) - new Date(a.lastTransactionDate));

    res.status(200).json({
      success: true,
      data: merged
    });
  } catch (error) {
    logger.error(`Error in getVendorCustomers: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Request Withdrawal (Phase 3D) ───
export const requestWithdrawal = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const { amount } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid withdrawal amount' });
    }

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    let wallet = await getOrCreateWallet(vendor._id, 'Vendor', vendor.zeebacId);

    // Support direct UPI claim without bank account
    const { upiId } = req.body;
    const targetUpiId = (upiId || vendor.bankDetails?.upiId || vendor.upiId || '').trim();
    const isUpiClaim = Boolean(targetUpiId || !vendor.bankDetails?.accountNumber);

    if (targetUpiId) {
      const upiErr = validateUpi(targetUpiId, { required: true });
      if (upiErr) return res.status(400).json({ success: false, code: 'INVALID_DOCUMENT_NUMBER', message: upiErr });
    }
    if (isUpiClaim && !targetUpiId) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid UPI ID (e.g. yourname@upi) to claim points.',
      });
    }

    if (!isUpiClaim && (!vendor.bankDetails?.accountNumber || !vendor.bankDetails?.ifscCode)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid UPI ID to claim points directly to your UPI account.',
      });
    }

    // Save newly provided UPI ID to vendor profile
    if (targetUpiId && (!vendor.bankDetails?.upiId || vendor.bankDetails.upiId !== targetUpiId)) {
      if (!vendor.bankDetails) vendor.bankDetails = {};
      vendor.bankDetails.upiId = targetUpiId;
      vendor.upiId = targetUpiId;
      await vendor.save();
    }

    // Withdrawable = purchased coins + real cash earnings. Earned coins (redeemed by customers at
    // this store) and coins already given out as cashback can never be withdrawn.
    const bucketed = isBucketedWallet(wallet);
    if (bucketed) {
      const coin = getVendorCoinSummary(wallet);
      if (amount > coin.withdrawable) {
        return res.status(400).json({
          success: false,
          code: 'EXCEEDS_WITHDRAWABLE',
          message: `You can withdraw up to ₹${coin.withdrawable} (purchased coins ₹${coin.purchasedCoins} + cash earnings ₹${coin.cashEarnings}). Coins earned from customer redemptions (${coin.earnedCoins}) can only be used for cashback.`,
          data: coin,
        });
      }
    }
    // Legacy (not yet migrated) wallets keep the previous rule.
    let effectivePurchasedPoints = bucketed ? Infinity : wallet.purchasedPoints;
    if (effectivePurchasedPoints === undefined || effectivePurchasedPoints === null) {
      effectivePurchasedPoints = Math.max(0, (wallet.balance || 0) - (wallet.redeemedPoints || 0));
    }

    if (amount > effectivePurchasedPoints) {
      return res.status(400).json({
        success: false,
        message: `Aap sirf purchased points claim kar sakte hain. Aapke claimable purchased points: ${effectivePurchasedPoints} Points hain. Customer redeemed points (${wallet.redeemedPoints || 0} Points) claim nahi ho sakte.`,
      });
    }

    if (wallet.balance < amount) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance for withdrawal' });
    }

    // Guard against a double-tap or naive network retry creating two
    // separate pending withdrawal requests — treat an identical request
    // (same amount, still Pending) submitted within the last 10s as a retry.
    const recentDuplicateWithdrawal = await WithdrawalRequest.findOne({
      vendorId: vendor._id,
      amount,
      status: 'Pending',
      createdAt: { $gte: new Date(Date.now() - 10000) },
    });
    if (recentDuplicateWithdrawal) {
      return res.status(201).json({
        success: true,
        message: 'Withdrawal request submitted successfully',
        data: {
          ...recentDuplicateWithdrawal.toObject(),
          grossAmount: recentDuplicateWithdrawal.amount,
        },
      });
    }

    const config = (await RewardConfig.findOne()) || {};
    const withdrawalFixedFee = isUpiClaim ? 0 : (config.withdrawalFixedFee !== undefined ? Number(config.withdrawalFixedFee) : 5);
    const commissionPercent = isUpiClaim ? 0 : (config.vendorWithdrawalCommissionPercent ?? 2);
    const gstPercent = isUpiClaim ? 0 : (config.withdrawalGstPercent ?? 18);

    const platformFee = Math.round(((amount * commissionPercent) / 100) * 100) / 100;
    const withdrawalFee = withdrawalFixedFee;
    const feeAmount = Math.round((withdrawalFee + platformFee) * 100) / 100;
    const baseFee = Math.round((feeAmount / (1 + gstPercent / 100)) * 100) / 100;
    const gstAmount = Math.round((feeAmount - baseFee) * 100) / 100;
    const netPayout = Math.max(0, Math.round((amount - feeAmount) * 100) / 100);

    // Snapshot the verified bank/UPI details at the time of withdrawal
    const bankSnapshot = {
      accountHolderName: vendor.bankDetails?.accountHolderName || vendor.ownerName || vendor.storeName || '',
      bankName: isUpiClaim ? 'UPI Instant Transfer' : (vendor.bankDetails?.bankName || ''),
      accountNumber: vendor.bankDetails?.accountNumber || '',
      ifscCode: vendor.bankDetails?.ifscCode || '',
      upiId: targetUpiId,
      payoutMethod: isUpiClaim ? 'UPI' : 'BANK_TRANSFER',
      isVerified: Boolean(vendor.bankDetails?.isVerified || targetUpiId),
      verifiedAt: vendor.bankDetails?.verifiedAt || new Date(),
    };

    const maskedAcc = bankSnapshot.accountNumber ? `•••• ${bankSnapshot.accountNumber.slice(-4)}` : '';
    const destDesc = isUpiClaim
      ? `Claimed ${amount} Zeebac Points to UPI (${targetUpiId})`
      : bankSnapshot.bankName
      ? `Withdrawal to ${bankSnapshot.bankName} (${maskedAcc})`
      : 'Withdrawal request initiated';

    // Deterministic key for this vendor+amount within a 10s bucket — backed
    // by a unique index, this is what actually closes the race the
    // pre-check above can't: two requests landing at the exact same instant.
    const idempotencyKey = `${vendor._id}_${amount}_${Math.floor(Date.now() / 10000)}`;

    // Deduct balance atomically (single findOneAndUpdate with a balance
    // precondition, inside a transaction) so two concurrent withdrawal
    // requests can never both pass the earlier balance check and both debit.
    const session = await mongoose.startSession();
    let withdrawalReq;
    try {
      await session.withTransaction(async () => {
        let bucketSplit;
        if (bucketed) {
          const res = await debitVendorWithdrawableBuckets({ walletId: wallet._id, amount, session });
          if (!res) throw new InsufficientBalanceError('Insufficient withdrawable balance');
          bucketSplit = { purchasedPoints: res.split.purchasedPoints || 0, cashEarnings: res.split.cashEarnings || 0 };
          wallet = Wallet.hydrate(res.wallet);
        } else {
          const updatedWallet = await Wallet.findOneAndUpdate(
            { _id: wallet._id, balance: { $gte: amount } },
            {
              $inc: {
                balance: -amount,
                purchasedPoints: -amount,
              },
            },
            { returnDocument: 'after', session, runValidators: true }
          );
          if (!updatedWallet) {
            throw new InsufficientBalanceError('Insufficient wallet balance for withdrawal');
          }
          wallet = updatedWallet;
        }

        const createdReq = await WithdrawalRequest.create([{
          vendorId: vendor._id,
          amount,
          withdrawalFee,
          platformFee,
          gstAmount,
          feeAmount,
          feePercent: commissionPercent,
          gstPercent,
          netPayout,
          status: 'Pending',
          bankDetailsSnapshot: bankSnapshot,
          idempotencyKey,
          ...(bucketSplit ? { bucketSplit } : {}),
        }], { session });
        withdrawalReq = createdReq[0];

        await WalletTransaction.create([{
          walletId: wallet._id,
          ownerId: vendor._id,
          ownerType: 'Vendor',
          type: 'debit',
          category: 'withdrawal',
          ...(bucketSplit ? { bucketSplit } : {}),
          amount: amount,
          withdrawalFee,
          platformFee,
          gstAmount,
          feeAmount,
          feePercent: commissionPercent,
          gstPercent,
          netPayout,
          balanceAfter: wallet.balance,
          referenceId: withdrawalReq._id,
          referenceType: 'WithdrawalRequest',
          description: destDesc,
          vendorName: vendor.storeName,
        }], { session });
      });
    } catch (txErr) {
      if (txErr instanceof InsufficientBalanceError) {
        return res.status(400).json({ success: false, message: 'Insufficient wallet balance for withdrawal' });
      }
      if (txErr.code === 11000 && txErr.keyPattern?.idempotencyKey) {
        // Lost the race to an identical in-flight request — the OTHER one
        // already debited the wallet, so return its result instead of
        // erroring (and definitely not debiting again).
        const existing = await WithdrawalRequest.findOne({ idempotencyKey });
        if (existing) {
          return res.status(201).json({
            success: true,
            message: 'Withdrawal request submitted successfully',
            data: { ...existing.toObject(), grossAmount: existing.amount },
          });
        }
      }
      throw txErr;
    } finally {
      await session.endSession();
    }

    await notifyAdmins(
      'PAYOUT_REQUEST',
      'New Payout Request',
      `Vendor "${vendor.storeName}" requested a withdrawal of ₹${amount} (Net: ₹${netPayout}, Fee: ₹${feeAmount} incl. ₹${withdrawalFee} withdrawal fee & ₹${platformFee} platform fee) to ${bankSnapshot.bankName} (${maskedAcc}).`
    );

    res.status(201).json({ 
      success: true, 
      message: 'Withdrawal request submitted successfully', 
      data: {
        ...withdrawalReq.toObject(),
        grossAmount: amount,
        withdrawalFee,
        platformFee,
        gstAmount,
        feeAmount,
        netPayout,
      } 
    });
  } catch (error) {
    logger.error(`Error in requestWithdrawal: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Products (Phase 3B) & Category Management ───

// Product categories a seller may file a product under: the admin's
// sub-categories for their business category, plus anything they already use.
export const getVendorCategories = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('category subCategory customCategories');
    const productCategories = await Product.find({ vendorId: req.user.id }).distinct('category');

    // The admin's sub-categories for this seller's business category. This
    // replaces getDefaultCategoriesForVendor(), which matched the store's
    // category string against nine hardcoded keyword groups -- so renaming
    // "Fashion & Apparel" to anything without "fash" in it silently replaced
    // the seller's entire product list with a generic fallback, and no admin
    // could edit any of it. Two shops in one category now see one list.
    // The seller's OWN business category first — that is what they file under
    // most of the time and it should be at the top of the picker.
    const { subcategories: ownSubs } = await listSubcategoriesFor(vendor?.category);
    const ownCats = ownSubs.map((s) => s.name);

    // ...then the whole catalogue. Product filing is deliberately NOT limited
    // to the category the seller registered under: a manufacturer may produce
    // across several categories and a general store stocks from most of them,
    // and restricting the list left them with nowhere correct to file a
    // product. Everything active is offered; the seller picks what fits.
    const catalogue = await listAllCategoriesWithSubcategories();

    const covered = new Set();
    const push = (name, into) => {
      const slug = toCategorySlug(name);
      if (!slug || covered.has(slug)) return;
      covered.add(slug);
      into.push(name);
    };

    // `adminCategories` and the flat `categories` list stay what they have always
    // been: the sub-categories of the seller's own business category, at one
    // level, never repeating the parent category names. The whole catalogue is
    // offered through `categoryGroups` instead, where each parent is a heading
    // rather than another selectable row -- so a manufacturer can still file
    // under any category without the picker turning into a flat list in which
    // "Electronics" and "Mobile Accessories" sit side by side as equals.
    const adminCats = [];
    ownCats.forEach((c) => push(c, adminCats));

    // Grouped form, so the picker can show headings instead of one flat list
    // of several hundred entries. Tracked separately from `covered` so a name
    // that is already in the seller's own list still appears under its heading.
    const groups = [];
    const allCats = [...adminCats];
    const seenEverywhere = new Set(adminCats.map((c) => toCategorySlug(c)));
    for (const cat of catalogue) {
      const names = [];
      const addToGroup = (name) => {
        const slug = toCategorySlug(name);
        if (!slug || names.some((n) => toCategorySlug(n) === slug)) return;
        names.push(name);
        if (!seenEverywhere.has(slug)) {
          seenEverywhere.add(slug);
          allCats.push(name);
        }
      };
      cat.subcategories.forEach((sub) => addToGroup(sub.name));
      // A category with no sub-categories would otherwise be unreachable, so it
      // files under its own name.
      if (!names.length) addToGroup(cat.name);
      if (names.length) {
        groups.push({ category: cat.name, slug: cat.slug, icon: cat.icon, items: names });
      }
    }

    // A seller's own additions and anything already on their products still
    // show, so nothing they have filed disappears -- but only where the list
    // above does not already cover it, which is what stopped the same thing
    // appearing three times under slightly different spellings.
    const extras = [];
    for (const name of [...(vendor?.customCategories || []), ...productCategories.filter(Boolean)]) {
      push(name, extras);
    }

    res.status(200).json({
      success: true,
      data: {
        vendorCategory: vendor?.category || 'Retail',
        customCategories: vendor?.customCategories || [],
        // The seller's own category's sub-list, for a "suggested" section.
        ownCategories: ownCats,
        // Every active category, grouped by parent, in the order the admin
        // arranged them. This is what the product form's picker renders, so a
        // seller of any business type can file a product anywhere.
        categoryGroups: groups,
        // The same catalogue flattened, for callers that want one list.
        allCategories: allCats,
        // The seller's own category's sub-list. Unchanged contract.
        adminCategories: adminCats,
        categories: ['All', ...adminCats, ...extras, 'Others'],
      },
    });
  } catch (error) {
    logger.error(`Error in vendor getVendorCategories: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Add a custom category for vendor
export const addVendorCategory = async (req, res) => {
  try {
    const { category } = req.body;
    const trimmed = String(category || '').trim();
    if (!trimmed) {
      return res.status(400).json({ success: false, message: 'Category name is required' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    if (!vendor.customCategories) vendor.customCategories = [];
    if (!vendor.customCategories.some(c => c.toLowerCase() === trimmed.toLowerCase())) {
      vendor.customCategories.push(trimmed);
      await vendor.save();
    }

    res.status(200).json({
      success: true,
      message: 'Category added successfully',
      data: vendor.customCategories,
    });
  } catch (error) {
    logger.error(`Error in vendor addVendorCategory: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Delete a custom category for vendor
export const deleteVendorCategory = async (req, res) => {
  try {
    const catToDelete = decodeURIComponent(req.params.category || '').trim();
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    vendor.customCategories = (vendor.customCategories || []).filter(
      c => c.toLowerCase() !== catToDelete.toLowerCase()
    );
    await vendor.save();

    res.status(200).json({
      success: true,
      message: 'Category deleted successfully',
      data: vendor.customCategories,
    });
  } catch (error) {
    logger.error(`Error in vendor deleteVendorCategory: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Scan vendor products for expiring/expired stock and create alerts if needed
export const checkVendorProductExpiry = async (vendorId, productsList = null) => {
  try {
    const products = productsList || (await Product.find({ vendorId, isActive: true, stock: { $gt: 0 } }));
    const now = new Date();
    now.setHours(0, 0, 0, 0);

    const expired = [];
    const nearExpiry = [];

    for (const p of products) {
      if (!p.expiryDate) continue;
      const expDate = new Date(p.expiryDate);
      if (isNaN(expDate.getTime())) continue;
      expDate.setHours(0, 0, 0, 0);

      const diffDays = Math.ceil((expDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
      if (diffDays < 0) {
        expired.push({ product: p, diffDays, expDate });
      } else if (diffDays <= 30) {
        nearExpiry.push({ product: p, diffDays, expDate });
      }
    }

    if (expired.length === 0 && nearExpiry.length === 0) {
      return { expiredCount: 0, nearExpiryCount: 0 };
    }

    // Check if an alert was already triggered within the last 20 hours to prevent duplicate spam
    const oneDayAgo = new Date(Date.now() - 20 * 60 * 60 * 1000);
    const existingNotif = await Notification.findOne({
      recipientId: vendorId,
      recipientType: 'vendor',
      type: 'INVENTORY_EXPIRY_ALERT',
      createdAt: { $gte: oneDayAgo },
    });

    if (!existingNotif) {
      const title =
        expired.length > 0
          ? `⛔ Inventory Alert: ${expired.length} Product(s) Expired!`
          : `⚠️ Expiry Warning: ${nearExpiry.length} Product(s) Expiring Soon!`;

      const sampleNames = [...expired, ...nearExpiry]
        .slice(0, 2)
        .map((x) => x.product.name)
        .join(', ');

      const message =
        expired.length > 0
          ? `You have ${expired.length} expired product(s) (including ${sampleNames}) and ${nearExpiry.length} near expiry. Remove expired items or apply clearance sale discounts.`
          : `You have ${nearExpiry.length} product(s) expiring within 30 days (including ${sampleNames}). Review inventory to apply promotional discounts before expiry.`;

      await sendNotification({
        recipientId: vendorId,
        recipientType: 'vendor',
        type: 'INVENTORY_EXPIRY_ALERT',
        title,
        message,
        icon: 'event_busy',
        referenceType: 'product',
        data: {
          expiredCount: expired.length,
          nearExpiryCount: nearExpiry.length,
          atRiskItems: [...expired, ...nearExpiry].slice(0, 5).map((x) => ({
            id: x.product._id,
            name: x.product.name,
            batchNumber: x.product.batchNumber,
            expiryDate: x.product.expiryDate,
            diffDays: x.diffDays,
            stock: x.product.stock,
          })),
        },
      });

      logger.info(`[Vendor Inventory] Created INVENTORY_EXPIRY_ALERT for vendor ${vendorId}: ${expired.length} expired, ${nearExpiry.length} near expiry`);
    }

    return { expiredCount: expired.length, nearExpiryCount: nearExpiry.length, expired, nearExpiry };
  } catch (err) {
    logger.warn(`[Vendor Inventory] checkVendorProductExpiry error: ${err.message}`);
    return { expiredCount: 0, nearExpiryCount: 0 };
  }
};

// Get all products for the vendor
export const getProducts = async (req, res) => {
  try {
    const products = await Product.find({ vendorId: req.user.id }).sort({ createdAt: -1 });
    // Asynchronously scan and dispatch expiry alert notifications if needed without blocking HTTP response
    checkVendorProductExpiry(req.user.id, products).catch((err) =>
      logger.warn(`Async checkVendorProductExpiry error: ${err.message}`)
    );
    res.status(200).json({ success: true, data: products });
  } catch (error) {
    logger.error(`Error in vendor getProducts: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Check and trigger expiry alert notifications on demand
export const checkVendorExpiryAlertsEndpoint = async (req, res) => {
  try {
    const result = await checkVendorProductExpiry(req.user.id);
    return res.status(200).json({
      success: true,
      message: 'Expiry alert scan completed.',
      data: result,
    });
  } catch (error) {
    logger.error(`checkVendorExpiryAlertsEndpoint error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error checking expiry alerts' });
  }
};

// Discard / write-off expired stock
export const discardExpiredProductStock = async (req, res) => {
  try {
    const { id } = req.params;
    const vendorId = req.user.id;
    const product = await Product.findOne({ _id: id, vendorId });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const previousStock = deriveFromVariants(product.variants)?.stock ?? (product.stock || 0);
    // The expiry date belongs to the whole product, so every option goes too.
    (product.variants || []).forEach((v) => { v.stock = 0; });
    product.stock = 0;
    await product.save();

    logger.info(`[Vendor Inventory] Vendor ${vendorId} discarded expired stock for "${product.name}" (${previousStock} units written off).`);

    return res.status(200).json({
      success: true,
      message: `Successfully written off ${previousStock} expired units of "${product.name}".`,
      data: { product, discardedUnits: previousStock },
    });
  } catch (error) {
    logger.error(`discardExpiredProductStock error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error discarding stock' });
  }
};

// Apply clearance discount for near-expiry products
export const applyProductClearanceDiscount = async (req, res) => {
  try {
    const { id } = req.params;
    const { discountPrice, clearanceDiscountPercent } = req.body;
    const vendorId = req.user.id;

    const product = await Product.findOne({ _id: id, vendorId });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const regularPrice = Number(product.price) || 0;
    let newDiscountPrice = Number(discountPrice);

    if (clearanceDiscountPercent && regularPrice > 0) {
      const pct = Math.max(1, Math.min(99, Number(clearanceDiscountPercent)));
      newDiscountPrice = Math.round(regularPrice * (1 - pct / 100));
    }

    if (isNaN(newDiscountPrice) || newDiscountPrice <= 0 || newDiscountPrice >= regularPrice) {
      return res.status(400).json({
        success: false,
        message: `Clearance discount price must be less than regular price (₹${regularPrice})`,
      });
    }

    product.discountPrice = newDiscountPrice;
    await product.save();

    logger.info(`[Vendor Inventory] Applied clearance price ₹${newDiscountPrice} to product "${product.name}"`);

    return res.status(200).json({
      success: true,
      message: `Clearance price ₹${newDiscountPrice} applied to "${product.name}"!`,
      data: { product },
    });
  } catch (error) {
    logger.error(`applyProductClearanceDiscount error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error applying discount' });
  }
};

/**
 * Normalize the return-policy fields coming off the product form. A product is
 * returnable only when the seller says so; the window falls back to the admin
 * default when the seller names none.
 */
const parseReturnPolicyInput = (body = {}, existing = {}) => {
  const isReturnable =
    body.isReturnable === undefined
      ? existing.isReturnable === true
      : body.isReturnable === 'true' || body.isReturnable === true || body.isReturnable === '1';

  const rawWindow = body.returnWindowDays ?? existing.returnWindowDays;
  const days = Number(rawWindow);
  return {
    isReturnable,
    returnWindowDays: isReturnable && Number.isFinite(days) && days >= 0 ? Math.min(90, days) : null,
    policyNote: String(body.returnPolicyNote ?? existing.policyNote ?? '').trim().slice(0, 300),
  };
};

/**
 * Normalize the taxation fields coming off the product form (multipart, so
 * every value arrives as a string). Returns the Product.taxation subdoc plus
 * the canonical top-level `gst` rate the rest of the system already reads.
 */
const parseTaxationInput = (body = {}, existing = {}) => {
  const bool = (v, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    return v === 'true' || v === true || v === '1' || v === 1;
  };
  const num = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const gstApplicable = bool(body.gstApplicable, existing.gstApplicable !== false);
  const gstMode = (body.gstMode ?? existing.gstMode) === 'FLAT' ? 'FLAT' : 'PERCENTAGE';
  const taxType = (body.taxType ?? existing.taxType) === 'IGST' ? 'IGST' : 'CGST_SGST';

  const taxation = {
    gstApplicable,
    hsnCode: String(body.hsnCode ?? existing.hsnCode ?? '').trim().toUpperCase(),
    gstMode,
    flatTaxAmount: gstMode === 'FLAT' ? num(body.flatTaxAmount, num(existing.flatTaxAmount)) : 0,
    priceIncludesGst: bool(body.priceIncludesGst, Boolean(existing.priceIncludesGst)),
    taxType,
    cessPercentage: num(body.cessPercentage, num(existing.cessPercentage)),
  };

  // A product with GST switched off carries a 0% rate, so every consumer that
  // only reads product.gst stays correct without knowing about taxation.*.
  const rate = body.gst !== undefined ? num(body.gst) : num(existing.gst);
  const gst = !gstApplicable || gstMode === 'FLAT' ? 0 : rate;

  return { taxation, gst };
};

// Create a new product
const isPastExpiryDate = (raw) => {
  if (!raw) return false;
  const str = String(raw).trim();
  if (!str) return false;
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const parsed = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(str);
  if (Number.isNaN(parsed.getTime())) return false;
  parsed.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return parsed < today;
};

export const createProduct = async (req, res) => {
  try {
    const { 
      name, price, discountPrice, category, sku, description, isHighlight, stock, isActive,
      productId,
      barcode, mrp, wholesalePrice, unit, gst, expiryDate, batchNumber, brand,
      isBranded, brandName, brandCompany, brandWebsite, brandDescription, 
      brandEmail, brandContact, cashbackPercentage 
    } = req.body;

    if (isPastExpiryDate(expiryDate)) {
      return res.status(400).json({
        success: false,
        message: 'Expiry date cannot be in the past.',
      });
    }

    const vendorId = req.user.id;
    
    // File URLs from multer
    let imageUrl = null;
    let brandLogoUrl = null;
    let imagesList = [];

    // Parse existing or provided images in body
    if (req.body.existingImages) {
      try {
        const parsed = typeof req.body.existingImages === 'string' ? JSON.parse(req.body.existingImages) : req.body.existingImages;
        if (Array.isArray(parsed)) imagesList.push(...parsed.filter(Boolean));
      } catch (_) {}
    }
    if (req.body.images) {
      if (Array.isArray(req.body.images)) {
        imagesList.push(...req.body.images.filter(Boolean));
      } else if (typeof req.body.images === 'string') {
        try {
          const parsed = JSON.parse(req.body.images);
          if (Array.isArray(parsed)) imagesList.push(...parsed.filter(Boolean));
          else imagesList.push(req.body.images);
        } catch (_) {
          imagesList.push(req.body.images);
        }
      }
    }

    if (req.body.image && typeof req.body.image === 'string' && req.body.image.trim()) {
      const img = req.body.image.trim();
      if (!imageUrl) imageUrl = img;
      if (!imagesList.includes(img)) imagesList.unshift(img);
    }

    if (req.files) {
      if (req.files['images'] && Array.isArray(req.files['images'])) {
        for (const f of req.files['images']) {
          const u = f.url || (f.filename?.startsWith('http') ? f.filename : null);
          if (u) imagesList.push(u);
        }
      }
      if (req.files['image'] && req.files['image'][0]) {
        const f = req.files['image'][0];
        imageUrl = f.url || (f.filename?.startsWith('http') ? f.filename : null);
        if (imageUrl && !imagesList.includes(imageUrl)) {
          imagesList.unshift(imageUrl);
        }
      }
      if (req.files['brandLogo'] && req.files['brandLogo'][0]) {
        const f = req.files['brandLogo'][0];
        brandLogoUrl = f.url || (f.filename?.startsWith('http') ? f.filename : null);
      }
    }

    if (!imageUrl && imagesList.length > 0) {
      imageUrl = imagesList[0];
    }

    const parsedCashbackRate = cashbackPercentage !== undefined && cashbackPercentage !== null && cashbackPercentage !== ''
      ? Math.max(0, Math.min(100, Number(cashbackPercentage)))
      : 0;
    const cashbackError = await checkProductCashbackRate(req.user.id, parsedCashbackRate);
    if (cashbackError) return res.status(400).json({ success: false, code: 'CASHBACK_BELOW_STORE_RATE', message: cashbackError });

    const branding = {
      isBranded: isBranded === 'true' || isBranded === true,
      brandName: brandName || brand,
      brandCompany,
      brandWebsite,
      brandDescription,
      brandEmail,
      brandContact,
      brandLogo: brandLogoUrl,
      cashbackPercentage: parsedCashbackRate
    };

    const finalProductId = (productId && String(productId).trim())
      ? String(productId).trim().toUpperCase()
      : ('ZBP-' + Math.floor(100000 + Math.random() * 900000));

    // Selling above the printed MRP is not allowed. Checked here so the seller
    // gets a sentence they can act on; the model enforces it regardless.
    // Size / weight / colour variants, each with its own price, MRP and stock.
    // When there are any, they decide the product's price, MRP and stock.
    const variants = parseVariantsInput(req.body.variants) || [];
    const fromVariants = deriveFromVariants(variants);
    const resolvedPrice = fromVariants ? fromVariants.price : Number(price);
    const resolvedMrp = fromVariants
      ? fromVariants.mrp
      : (mrp ? Number(mrp) : (discountPrice ? Number(discountPrice) : Number(price)));
    assertProductMrp(resolvedPrice, resolvedMrp);

    const newProduct = new Product({
      vendorId,
      productId: finalProductId,
      name,
      price: resolvedPrice,
      discountPrice: discountPrice ? Number(discountPrice) : undefined,
      category: category || 'Bestsellers',
      sku,
      barcode: barcode ? String(barcode).trim() : undefined,
      mrp: resolvedMrp,
      variants,
      wholesalePrice: wholesalePrice ? Number(wholesalePrice) : resolvedPrice,
      unit: unit || 'Pcs',
      ...(() => {
        const parsed = parseTaxationInput({ ...req.body, gst });
        return { gst: parsed.gst, taxation: parsed.taxation };
      })(),
      returnPolicy: parseReturnPolicyInput(req.body),
      expiryDate,
      batchNumber: batchNumber ? String(batchNumber).trim() : undefined,
      brand: brand || brandName,
      description,
      image: imageUrl,
      images: imagesList.length > 0 ? imagesList : (imageUrl ? [imageUrl] : []),
      isHighlight: isHighlight === 'true' || isHighlight === true,
      isActive: isActive !== 'false', // Default true unless explicitly false
      stock: fromVariants ? fromVariants.stock : (stock ? Number(stock) : 0),
      cashbackPercentage: parsedCashbackRate,
      branding
    });

    await newProduct.save();

    if (category && String(category).trim() && !['All', 'Bestsellers', 'Others'].includes(String(category).trim())) {
      const catTrim = String(category).trim();
      try {
        const v = await Vendor.findById(vendorId);
        if (v) {
          if (!v.customCategories) v.customCategories = [];
          if (!v.customCategories.some(c => c.toLowerCase() === catTrim.toLowerCase())) {
            v.customCategories.push(catTrim);
            await v.save();
          }
        }
      } catch (catErr) {
        logger.warn(`Failed to update vendor customCategories: ${catErr.message}`);
      }
    }
    
    logger.info(`[vendor.controller] Product created: ${newProduct._id} by Vendor: ${vendorId}`);
    res.status(201).json({ success: true, message: 'Product created successfully', data: newProduct });
  } catch (error) {
    // A pricing or variant mistake is the seller's to fix, not a server fault:
    // answer with the sentence that says what is wrong.
    if (error instanceof VariantError) {
      return res.status(400).json({ success: false, message: error.message });
    }
    if (error?.name === 'ValidationError') {
      const first = Object.values(error.errors || {})[0];
      return res.status(400).json({ success: false, message: first?.message || error.message });
    }
    logger.error(`Error in vendor createProduct: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Update a product
export const updateProduct = async (req, res) => {
  try {
    const productId = req.params.id;
    const vendorId = req.user.id;
    
    const product = await Product.findOne({ _id: productId, vendorId });
    
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    // Usually we do a partial update. Just copying the body fields.
    const updates = req.body;
    
    // Handle specific boolean fields from form data if necessary
    if (updates.isHighlight !== undefined) product.isHighlight = updates.isHighlight === 'true' || updates.isHighlight === true;
    if (updates.isActive !== undefined) product.isActive = updates.isActive === 'true' || updates.isActive === true;
    // Variants: absent means "leave them alone", [] means "remove them all".
    // Existing rows are passed through so an edit keeps each variant's _id and
    // orders already placed against it still resolve.
    const parsedVariants = parseVariantsInput(updates.variants, {
      existing: product.variants?.toObject?.() || product.variants || [],
    });
    if (parsedVariants !== null) product.variants = parsedVariants;
    // A product sold in options takes its price, MRP and stock from them.
    const soldInOptions = product.variants?.length > 0;
    // Only a real change is refused: a form that re-sends what is already saved
    // is not trying to change it.
    if (soldInOptions && parsedVariants === null
      && ['price', 'mrp', 'stock'].some((k) =>
        updates[k] !== undefined && Number(updates[k]) !== (Number(product[k]) || 0))) {
      throw new VariantError(
        `"${product.name}" is sold in options. Change the price or stock on the option itself.`
      );
    }
    if (soldInOptions && parsedVariants !== null) syncProductFromVariants(product);
    if (updates.price !== undefined && !soldInOptions) product.price = Number(updates.price);
    if (updates.discountPrice !== undefined) product.discountPrice = Number(updates.discountPrice);
    if (updates.mrp !== undefined && !soldInOptions) product.mrp = Number(updates.mrp);
    // Re-check against whichever of the two actually changed: raising the price
    // above an unchanged MRP is just as wrong as lowering the MRP below it.
    if (updates.price !== undefined || updates.mrp !== undefined) {
      assertProductMrp(product.price, product.mrp);
    }
    if (updates.wholesalePrice !== undefined) product.wholesalePrice = Number(updates.wholesalePrice);
    // Return policy: returnable yes/no, window in days, customer-facing note
    if (
      updates.isReturnable !== undefined ||
      updates.returnWindowDays !== undefined ||
      updates.returnPolicyNote !== undefined
    ) {
      const existingPolicy = product.returnPolicy?.toObject?.() || product.returnPolicy || {};
      product.returnPolicy = parseReturnPolicyInput(updates, existingPolicy);
    }

    // GST / taxation: rate, HSN, flat-vs-percentage, inclusive pricing and cess
    if (
      updates.gst !== undefined || updates.gstApplicable !== undefined ||
      updates.hsnCode !== undefined || updates.gstMode !== undefined ||
      updates.flatTaxAmount !== undefined || updates.priceIncludesGst !== undefined ||
      updates.taxType !== undefined || updates.cessPercentage !== undefined
    ) {
      const existing = { ...(product.taxation?.toObject?.() || product.taxation || {}), gst: product.gst };
      const parsed = parseTaxationInput(updates, existing);
      product.gst = parsed.gst;
      product.taxation = parsed.taxation;
    }
    if (updates.stock !== undefined && !soldInOptions) product.stock = Number(updates.stock);
    if (updates.barcode !== undefined) product.barcode = String(updates.barcode).trim();
    if (updates.unit !== undefined) product.unit = String(updates.unit).trim();
    if (updates.expiryDate !== undefined) {
      const nextExp = String(updates.expiryDate || '').trim();
      const prevExp = String(product.expiryDate || '').trim().split('T')[0];
      if (nextExp && nextExp.split('T')[0] !== prevExp && isPastExpiryDate(nextExp)) {
        return res.status(400).json({
          success: false,
          message: 'Expiry date cannot be in the past.',
        });
      }
      product.expiryDate = updates.expiryDate;
    }
    if (updates.batchNumber !== undefined) product.batchNumber = String(updates.batchNumber).trim();
    if (updates.brand !== undefined) product.brand = updates.brand;
    if (updates.cashbackPercentage !== undefined) {
      if (product.sourceProductId) {
        // Downstream merchant cannot modify upstream manufacturer's cashback percentage
        logger.warn(`[vendor.controller] Prevented downstream modification of cashback percentage on transferred product ${product._id}`);
      } else {
        const parsedRate = Math.max(0, Math.min(100, Number(updates.cashbackPercentage) || 0));
        const cashbackError = await checkProductCashbackRate(product.vendorId, parsedRate);
        if (cashbackError) return res.status(400).json({ success: false, code: 'CASHBACK_BELOW_STORE_RATE', message: cashbackError });
        product.cashbackPercentage = parsedRate;
        if (!product.branding) product.branding = {};
        product.branding.cashbackPercentage = parsedRate;
      }
    }
    if (updates.productId !== undefined && !product.sourceProductId) {
      product.productId = String(updates.productId).trim().toUpperCase();
    }
    
    // Generic strings
    ['name', 'category', 'sku', 'description'].forEach(key => {
      if (updates[key] !== undefined) product[key] = updates[key];
    });

    // Handle uploaded product files and multi-images
    let updatedImages = product.images && Array.isArray(product.images) && product.images.length > 0
      ? [...product.images]
      : (product.image ? [product.image] : []);

    if (updates.existingImages !== undefined) {
      try {
        const parsed = typeof updates.existingImages === 'string' ? JSON.parse(updates.existingImages) : updates.existingImages;
        if (Array.isArray(parsed)) updatedImages = parsed.filter(Boolean);
      } catch (_) {}
    } else if (updates.images !== undefined) {
      if (Array.isArray(updates.images)) {
        updatedImages = updates.images.filter(Boolean);
      } else if (typeof updates.images === 'string') {
        try {
          const parsed = JSON.parse(updates.images);
          if (Array.isArray(parsed)) updatedImages = parsed.filter(Boolean);
          else updatedImages = [updates.images];
        } catch (_) {
          updatedImages = [updates.images];
        }
      }
    }

    if (updates.image && typeof updates.image === 'string' && updates.image.trim()) {
      const img = updates.image.trim();
      product.image = img;
      if (!updatedImages.includes(img)) updatedImages.unshift(img);
    }

    if (req.files) {
      if (req.files['images'] && Array.isArray(req.files['images'])) {
        for (const f of req.files['images']) {
          const u = f.url || (f.filename?.startsWith('http') ? f.filename : null);
          if (u) updatedImages.push(u);
        }
      }
      if (req.files['image'] && req.files['image'][0]) {
        const f = req.files['image'][0];
        const newImageUrl = f.url || (f.filename?.startsWith('http') ? f.filename : null);
        if (newImageUrl) {
          product.image = newImageUrl;
          if (!updatedImages.includes(newImageUrl)) {
            updatedImages.unshift(newImageUrl);
          }
        }
      }
      if (req.files['brandLogo'] && req.files['brandLogo'][0]) {
        const f = req.files['brandLogo'][0];
        const newLogoUrl = f.url || (f.filename?.startsWith('http') ? f.filename : null);
        if (newLogoUrl) {
          if (!product.branding) product.branding = {};
          product.branding.brandLogo = newLogoUrl;
        }
      }
    }

    if (updatedImages.length > 0) {
      product.images = updatedImages;
      if (!product.image || !updatedImages.includes(product.image)) {
        product.image = updatedImages[0];
      }
    }

    await product.save();

    if (updates.category && String(updates.category).trim() && !['All', 'Bestsellers', 'Others'].includes(String(updates.category).trim())) {
      const catTrim = String(updates.category).trim();
      try {
        const v = await Vendor.findById(vendorId);
        if (v) {
          if (!v.customCategories) v.customCategories = [];
          if (!v.customCategories.some(c => c.toLowerCase() === catTrim.toLowerCase())) {
            v.customCategories.push(catTrim);
            await v.save();
          }
        }
      } catch (catErr) {
        logger.warn(`Failed to update vendor customCategories on updateProduct: ${catErr.message}`);
      }
    }
    
    logger.info(`[vendor.controller] Product updated: ${product._id} by Vendor: ${vendorId}`);
    res.status(200).json({ success: true, message: 'Product updated successfully', data: product });
  } catch (error) {
    if (error instanceof VariantError) {
      return res.status(400).json({ success: false, message: error.message });
    }
    if (error?.name === 'ValidationError') {
      const first = Object.values(error.errors || {})[0];
      return res.status(400).json({ success: false, message: first?.message || error.message });
    }
    logger.error(`Error in vendor updateProduct: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// Delete a product
export const deleteProduct = async (req, res) => {
  try {
    const productId = req.params.id;
    const vendorId = req.user.id;
    
    const product = await Product.findOneAndDelete({ _id: productId, vendorId });
    
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    
    logger.info(`[vendor.controller] Product deleted: ${productId} by Vendor: ${vendorId}`);
    res.status(200).json({ success: true, message: 'Product deleted successfully' });
  } catch (error) {
    logger.error(`Error in vendor deleteProduct: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Phase 3C: Transaction Engine ───

// 1. Lookup Customer by Phone or ZeeBac ID
// Accepts either a manually-typed phone/Zeebac-ID (unchanged behavior) OR a
// signed QR token scanned from the customer's own QR code (see
// getMyQrToken in user.controller.js for how it's issued). This is what
// makes VendorScanCustomerScreen.jsx's camera scan resolve to a real
// customer instead of the old hardcoded test-phone simulation.
export const lookupCustomerByPhone = async (req, res) => {
  try {
    const { phone } = req.params;
    const raw = phone ? String(phone).trim() : '';

    let userFilter;
    if (looksLikeQrToken(raw)) {
      let decoded;
      try {
        decoded = verifyQrToken(raw);
      } catch {
        return res.status(400).json({ success: false, message: 'This QR code has expired or is invalid. Ask the customer to refresh it.' });
      }
      if (decoded.type !== 'customer') {
        return res.status(400).json({ success: false, message: 'That QR code is not a customer QR.' });
      }
      userFilter = { zeebacId: decoded.zeebacId };
    } else {
      userFilter = { $or: [{ phone: raw }, { zeebacId: raw.toUpperCase() }] };
    }

    const user = await User.findOne(userFilter).select('name zeebacId phone role status');
    if (!user) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    const customerWallet = await Wallet.findOne({ ownerId: user._id, ownerType: { $in: ['User', 'user', 'Customer', 'customer'] } });
    const vendor = await Vendor.findById(req.user?.id);
    const vendorCapacity = getVendorSettlementSummary(vendor);
    const minRedeemable = await getMinRedeemablePoints();

    res.status(200).json({
      success: true,
      data: {
        _id: user._id,
        name: user.name,
        zeebacId: user.zeebacId,
        phone: user.phone,
        role: user.role,
        status: user.status,
        walletPoints: customerWallet ? Math.max(0, customerWallet.balance || 0) : 0,
        walletBalance: customerWallet ? Math.round((customerWallet.balance || 0) * 100) / 100 : 0,
        minRedeemablePoints: minRedeemable,
        meetsMinRedeemBalance: (customerWallet?.balance || 0) >= minRedeemable,
        canRedeemPoints: vendorCapacity.canRedeemPoints,
        merchantRemainingCapacity: vendorCapacity.remainingCapacity,
        merchantTotalCapacity: vendorCapacity.totalCapacity,
        canIssueCashback: vendorCapacity.canIssueCashback,
        merchantRemainingIssuanceCapacity: vendorCapacity.remainingIssuanceCapacity,
        merchantTotalIssuanceCapacity: vendorCapacity.totalIssuanceCapacity,
      },
    });
  } catch (error) {
    logger.error(`Error in lookupCustomerByPhone: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// A signed, short-lived replacement for the old plaintext, non-expiring
// `zeebac://vendor/{zeebacId}` QR payload — the frontend fetches this and
// renders it locally (never sends it to a third-party QR-image service,
// since it's now a live, usable credential, not just a public ID).
export const getVendorQrToken = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('zeebacId storeName bankDetails counterQr');
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    // Customer money is only ever routed to the vendor's own OTP-verified UPI ID.
    // No platform-account fallback and no guessed (phone-number) UPI IDs.
    const upi = getVendorPayoutUpi(vendor);
    if (upi.status !== 'VERIFIED') {
      return res.status(409).json({
        success: false,
        code: upi.code,
        upiStatus: upi.status,
        message: upi.message,
        data: { zeebacId: vendor.zeebacId, storeName: vendor.storeName },
      });
    }

    const token = signQrToken({ type: 'vendor', id: vendor._id, zeebacId: vendor.zeebacId }, VENDOR_QR_TTL_SECONDS);
    const upiUri = buildCounterQrUri({ upiId: upi.upiId, storeName: vendor.storeName, zeebacId: vendor.zeebacId });

    // Remember which UPI ID the standee was issued for, so a later UPI change can prompt a reprint
    const previousVpa = canonicalUpi(vendor.counterQr?.vpa);
    if (previousVpa !== upi.upiId) {
      await Vendor.updateOne({ _id: vendor._id }, { $set: { counterQr: { vpa: upi.upiId, issuedAt: new Date() } } });
    }

    res.status(200).json({
      success: true,
      data: {
        token,
        upiUri,
        expiresIn: VENDOR_QR_TTL_SECONDS,
        zeebacId: vendor.zeebacId,
        storeName: vendor.storeName,
        payeeVpa: upi.upiId,
        upiStatus: 'VERIFIED',
        // A standee printed for a different UPI ID would pay that old account
        reprintRecommended: Boolean(previousVpa && previousVpa !== upi.upiId),
        previousVpa: previousVpa && previousVpa !== upi.upiId ? previousVpa : null,
      },
    });
  } catch (error) {
    logger.error(`getVendorQrToken error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Could not generate your Counter QR. Please try again.' });
  }
};

// 2. Log Purchase (QR/Manual) — vendor-initiated, so no separate approval
// step is needed (the vendor themself is confirming the sale).
export const logPurchase = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const vendorId = req.user.id;
    const { 
      customerPhone, 
      customerZeebacId, 
      amount, 
      items = [], 
      paymentMethod = 'Cash', 
      billNumber,
      cashbackPercent: customCashbackPercent,
      redeemPoints = 0,
    } = req.body;

    const parsedAmount = Number(amount);
    if (!parsedAmount || parsedAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid bill amount' });
    }

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, vendorBalance);

    if (!subState.isSubActive) {
      return res.status(400).json({ success: false, message: 'Cashback blocked due to subscription expiry' });
    }

    // Lookup customer by Zeebac ID or Phone
    let customerFilter;
    if (customerZeebacId && String(customerZeebacId).trim()) {
      customerFilter = { zeebacId: String(customerZeebacId).trim().toUpperCase() };
    } else if (customerPhone && String(customerPhone).trim()) {
      const cleanPhone = String(customerPhone).trim();
      customerFilter = { $or: [{ phone: cleanPhone }, { zeebacId: cleanPhone.toUpperCase() }] };
    } else {
      return res.status(400).json({ success: false, message: 'Customer Zeebac ID or phone number is required' });
    }

    const customer = await User.findOne(customerFilter);
    if (!customer) {
      return res.status(404).json({ 
        success: false, 
        message: 'Customer not found. Please verify the Customer Zeebac ID (e.g. ZBC-XXXXX) or registered mobile number.' 
      });
    }

    // ── Smart Cashback Redemption Capacity Check ──
    const vendorCapacity = getVendorRedemptionCapacity(vendor);
    const customerWallet = await Wallet.findOne({ ownerId: customer._id, ownerType: { $in: ['User', 'user', 'Customer', 'customer'] } });
    const availableCustomerPoints = customerWallet ? Math.max(0, customerWallet.balance || 0) : 0;

    let pointsToRedeem = Math.max(0, Number(redeemPoints) || 0);

    // Minimum balance before any redemption (default 100 points)
    if (pointsToRedeem > 0) {
      const minRedeemable = await getMinRedeemablePoints();
      const blocked = redemptionBlockedReason(customerWallet?.balance || 0, minRedeemable);
      if (blocked) {
        return res.status(400).json({ success: false, code: 'MIN_REDEEM_BALANCE', message: blocked, minRedeemablePoints: minRedeemable });
      }
    }

    if (pointsToRedeem > 0 && vendorCapacity.remainingCapacity <= 0) {
      return res.status(400).json({
        success: false,
        message: "Customer can't redeem points / Reason: Redemption limit reached for this store",
        reason: 'Redemption limit reached',
        remainingCapacity: 0,
        totalCapacity: vendorCapacity.totalCapacity,
      });
    }

    if (pointsToRedeem > vendorCapacity.remainingCapacity) {
      pointsToRedeem = vendorCapacity.remainingCapacity;
    }
    if (pointsToRedeem > availableCustomerPoints) {
      pointsToRedeem = availableCustomerPoints;
    }
    if (pointsToRedeem > parsedAmount) {
      pointsToRedeem = parsedAmount;
    }
    pointsToRedeem = Math.round(pointsToRedeem * 100) / 100;

    const actualPaidAmount = Math.max(0, Math.round((parsedAmount - pointsToRedeem) * 100) / 100);

    // ── Calculate Cashback Strictly on Actual Eligible Paid Amount (NEVER on redeemed points!) ──
    const effectiveCashbackPercent = Number(customCashbackPercent) > 0 ? Number(customCashbackPercent) : (vendor.cashbackRate || 5);
    const paidRatio = parsedAmount > 0 ? (actualPaidAmount / parsedAmount) : 0;

    const sanitizedItems = (Array.isArray(items) ? items : []).map((i) => ({
      productId: (i.productId && mongoose.Types.ObjectId.isValid(i.productId)) ? i.productId : null,
      variantId: (i.variantId && mongoose.Types.ObjectId.isValid(i.variantId)) ? i.variantId : null,
      name: String(i.name || 'Store Item').trim(),
      price: Math.max(0, Number(i.price || i.rate || 0)),
      quantity: Math.max(1, Number(i.quantity || 1)),
      total: Math.max(0, Number(i.total || (Number(i.price || i.rate || 0) * Math.max(1, Number(i.quantity || 1))))),
      cashbackPercentage: Number(i.cashbackPercentage || effectiveCashbackPercent || 0),
    }));

    let computedCashback = 0;
    let hasItemSpecificCashback = false;
    for (const it of sanitizedItems) {
      if (it.cashbackPercentage && it.cashbackPercentage > 0) {
        const itemPaid = it.total * paidRatio;
        computedCashback += Math.round((itemPaid * (it.cashbackPercentage / 100)) * 100) / 100;
        hasItemSpecificCashback = true;
      }
    }

    // promisedCashback = what the bill earns; cashbackAmount = what the store's coins could fund
    let cashbackAmount = actualPaidAmount <= 0
      ? 0
      : (hasItemSpecificCashback && computedCashback > 0
          ? Math.round(computedCashback * 100) / 100
          : calculateCashback(actualPaidAmount, effectiveCashbackPercent));

    // ── Smart Cashback Issuance Limit Check ──
    // Any points redeemed by customer on this bill immediately increase the merchant's reimbursable capacity
    const effectiveIssuanceCapacity = Math.round(((vendorCapacity.remainingIssuanceCapacity || 0) + pointsToRedeem) * 100) / 100;

    if (cashbackAmount > 0 && effectiveIssuanceCapacity <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Cashback issuance limit reached for this store (0 Pts remaining). Please settle net dues or purchase Zeebac points to continue issuing cashback.',
        reason: 'Issuance limit reached',
        remainingIssuanceCapacity: 0,
        totalIssuanceCapacity: vendorCapacity.totalIssuanceCapacity || 1000,
      });
    }

    if (cashbackAmount > 0 && cashbackAmount > effectiveIssuanceCapacity) {
      return res.status(400).json({
        success: false,
        message: `Cashback issuance limit exceeded (Remaining limit: ₹${effectiveIssuanceCapacity}, required: ₹${cashbackAmount}). Please settle net dues or purchase Zeebac points.`,
        reason: 'Issuance limit exceeded',
        remainingIssuanceCapacity: effectiveIssuanceCapacity,
        totalIssuanceCapacity: vendorCapacity.totalIssuanceCapacity || 1000,
      });
    }

    const transactionId = `TX-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
    const generatedBillNo = billNumber || `BILL-${Date.now().toString().slice(-6)}`;

    let tx;
    let referralAward = null;

    const promisedCashback = cashbackAmount;
    const executePurchase = async (activeSession) => {
      cashbackAmount = promisedCashback; // reset on transaction retry / standalone fallback
      // 1. Deduct stock for inventory products in items
      for (const it of sanitizedItems) {
        if (it.productId && it.quantity > 0) {
          try {
            await adjustProductStock(
              {
                productId: it.productId, vendorId: vendor._id, variantId: it.variantId,
                delta: -it.quantity, requireAvailable: true,
              },
              { session: activeSession }
            );
          } catch (stockErr) {
            logger.warn(`[logPurchase] Stock deduction warning for product ${it.productId}: ${stockErr.message}`);
          }
        }
      }

      // 2. Create Transaction
      const createOptions = activeSession ? { session: activeSession } : {};
      const created = await Transaction.create([{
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
        vendorAddress: vendor.address?.fullAddress
          ? [vendor.address.fullAddress, vendor.address.landmark, vendor.address.city, vendor.address.state, vendor.address.pincode].filter(Boolean).join(', ')
          : (typeof vendor.address === 'string' ? vendor.address : (vendor.address?.city ? `${vendor.address.city}, ${vendor.address.state || ''}` : '')),
        type: 'pos_bill',
        initiatedBy: 'vendor',
        amount: parsedAmount,
        totalPaid: actualPaidAmount,
        pointsRedeemed: pointsToRedeem,
        cashbackPercent: effectiveCashbackPercent,
        cashbackAmount,
        paymentMethod: paymentMethod || 'Cash',
        status: 'Approved',
        source: 'vendor_pos_billing',
        billNumber: generatedBillNo,
        items: sanitizedItems,
      }], createOptions);
      tx = created[0];

      // 3. If Customer redeemed Zeebac Points, debit customer & record in Merchant Ledger
      if (pointsToRedeem > 0) {
        await debitWallet({
          session: activeSession,
          ownerId: customer._id,
          ownerType: 'User',
          amount: pointsToRedeem,
          category: 'purchase',
          description: `Used ${pointsToRedeem} points for Bill #${generatedBillNo}`,
          referenceId: tx._id,
          referenceType: 'Transaction',
        });

        await recordCashbackRedemption({
          vendorId: vendor._id,
          amount: pointsToRedeem,
          customer,
          billNumber: generatedBillNo,
          paymentMethod: 'Points',
          referenceId: tx._id,
          referenceType: 'Transaction',
          notes: `Customer redeemed ${pointsToRedeem} points on POS Bill #${generatedBillNo}`,
          session: activeSession,
        });

        // The coins the customer spent here are credited to this store's earned coins.
        await creditStoreForRedemption({
          vendorId: vendor._id,
          coins: pointsToRedeem,
          key: `TX:${tx._id}`,
          description: `${pointsToRedeem} coins redeemed by ${customer.name || 'customer'} on Bill #${generatedBillNo}`,
          referenceId: tx._id,
          referenceType: 'Transaction',
          session: activeSession,
        });
      }

      // 4. Cashback: funded from the store's coins (earned first, then purchased); stops when coins run out
      if (cashbackAmount > 0) {
        const funded = await debitVendorCashbackCoins({
          session: activeSession,
          vendorId: vendor._id,
          ownerZeebacId: vendor.zeebacId,
          amount: cashbackAmount,
          category: 'cashback',
          description: `Cashback given to ${customer.name} (Bill #${generatedBillNo})`,
          referenceId: tx._id,
          referenceType: 'Transaction',
          allowNegativeBalance: true, // legacy (unmigrated) wallets only
        });
        if (funded.amount < cashbackAmount) {
          cashbackAmount = funded.amount;
          await Transaction.updateOne({ _id: tx._id }, { $set: { cashbackAmount } }, activeSession ? { session: activeSession } : {});
          tx.cashbackAmount = cashbackAmount;
        }
      }
      if (cashbackAmount > 0) {
        await creditWallet({
          session: activeSession,
          ownerId: customer._id,
          ownerType: 'User',
          ownerZeebacId: customer.zeebacId,
          amount: cashbackAmount,
          category: 'cashback',
          description: `Cashback from ${vendor.storeName} (Bill #${generatedBillNo})`,
          referenceId: tx._id,
          referenceType: 'Transaction',
        });

        await recordCashbackIssuance({
          vendorId: vendor._id,
          amount: cashbackAmount,
          customer,
          billNumber: generatedBillNo,
          paymentMethod,
          eligiblePaidAmount: actualPaidAmount,
          cashbackPercentage: effectiveCashbackPercent,
          referenceId: tx._id,
          referenceType: 'Transaction',
          session: activeSession,
        });
      }

      // 5. Claim first purchase referral bonus safely
      try {
        referralAward = await claimFirstPurchaseReferralBonus({ session: activeSession, customer });
      } catch (refErr) {
        logger.warn(`[logPurchase] Referral bonus check warning: ${refErr.message}`);
      }
    };

    // Execute with transaction; fall back gracefully if host is standalone Mongo
    try {
      await session.withTransaction(async () => {
        await executePurchase(session);
      });
    } catch (txErr) {
      if (txErr instanceof InsufficientBalanceError) {
        throw txErr;
      }
      if (
        txErr.message &&
        (txErr.message.includes('Transaction numbers are only allowed') ||
          txErr.message.includes('replica set') ||
          txErr.message.includes('standalone'))
      ) {
        logger.warn(`[logPurchase] MongoDB host does not support replica set transactions, running non-transactional fallback: ${txErr.message}`);
        await executePurchase(null);
      } else {
        throw txErr;
      }
    }

    // Real-time socket alerts to customer
    safeSocketEmit(`user:${customer._id}`, 'wallet:updated', {
      transactionId: tx.transactionId,
      amount: parsedAmount,
      cashbackAmount,
      storeName: vendor.storeName,
    });
    safeSocketEmit(`user:${customer._id}`, 'cashback:credited', {
      transactionId: tx.transactionId,
      amount: cashbackAmount,
      storeName: vendor.storeName,
      billNumber: generatedBillNo,
    });

    // In-app & Push notification to customer
    try {
      sendNotification({
        recipientId: customer._id,
        recipientType: 'customer',
        fcmTokens: customer.fcmTokens,
        type: 'cashback_credited',
        title: `🛍️ Shopping Bill #${generatedBillNo} Completed!`,
        message: `You earned ₹${cashbackAmount} cashback points on your purchase of ₹${parsedAmount} at ${vendor.storeName}! Tap to view your bill receipt.`,
        icon: 'receipt_long',
        referenceId: tx._id,
        referenceType: 'Transaction',
      });
    } catch (notifErr) {
      logger.warn(`[logPurchase] Customer notification error: ${notifErr.message}`);
    }

    if (referralAward) {
      try {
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
      } catch (refNotifErr) {
        logger.warn(`[logPurchase] Referrer notification error: ${refNotifErr.message}`);
      }
    }

    logger.info(`[POS Billing] Bill logged: ${tx.transactionId} (${generatedBillNo}) by ${vendor.storeName} for customer ${customer.name} (${customer.zeebacId})`);
    return res.status(201).json({ 
      success: true, 
      message: `Bill generated! ₹${cashbackAmount} cashback points credited to ${customer.name}'s wallet.`, 
      data: tx 
    });

  } catch (error) {
    if (error instanceof InsufficientBalanceError) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance for cashback. Please recharge your wallet.' });
    }
    logger.error(`Error in logPurchase: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error', error: error.message });
  } finally {
    try {
      session.endSession();
    } catch (_) {}
  }
};

export const getVendorTransactions = async (req, res) => {
  try {
    const transactions = await Transaction.find({
      $or: [
        { vendorId: req.user.id },
        { payerVendorId: req.user.id },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(50);
    res.status(200).json({ success: true, data: transactions });
  } catch (error) {
    logger.error(`Error in getVendorTransactions: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// 4. Get Vendor Wallet
export const getVendorWallet = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
    // Approved before the welcome-coins feature? Grant the free coins once (no-op if already given).
    await ensureVendorWelcomeCoins(vendor);
    const wallet = await getOrCreateWallet(vendor._id, 'Vendor', vendor.zeebacId);
    
    // Get recent ledger
    const ledger = await WalletTransaction.find({ walletId: wallet._id })
      .sort({ createdAt: -1 })
      .limit(30);

    const phone = vendor.businessContactNumber || vendor.phone || '';
    const maskedPhone = phone ? `${phone.slice(0, 2)}******${phone.slice(-2)}` : '';

    // Smart Settlement metrics
    const smartSettlementCapacity = getVendorRedemptionCapacity(vendor);
    const recentSettlements = await CashbackSettlement.find({ vendorId: vendor._id })
      .sort({ createdAt: -1 })
      .limit(20);

    // Calculate total customer cashback distributed by this store
    const totalCashbackGiven = smartSettlementCapacity.cashbackIssued;

    // Coin breakdown. Migrated wallets: purchased / earned / cash are tracked separately.
    // Legacy wallets: purchasedPoints is derived for display only — never written back on a read.
    const coins = getVendorCoinSummary(wallet);
    let purchasedPoints = coins.bucketed ? coins.purchasedCoins : wallet.purchasedPoints;
    const redeemedPoints = coins.bucketed ? coins.earnedCoins : wallet.redeemedPoints || 0;
    if (purchasedPoints === undefined || purchasedPoints === null) {
      purchasedPoints = Math.max(0, (wallet.balance || 0) - redeemedPoints);
    }
    const topupRequests = await PointsTopupRequest.find({ ownerType: 'Vendor', ownerId: vendor._id }).sort({ createdAt: -1 }).limit(10).lean();

    // Real money owed by admin for platform orders. Separate from the wallet's
    // own cashEarnings, which is money the seller already holds from direct
    // QR / B2B payments — the two are different pots and must not be summed
    // into one "earnings" figure.
    let sellerLedger = { available: 0, onHold: 0, reservedForRequests: 0, withdrawable: 0 };
    try {
      sellerLedger = await getSellerBalance(vendor._id);
    } catch (balErr) {
      logger.warn(`[wallet] seller balance unavailable for ${vendor._id}: ${balErr.message}`);
    }

    // One clearly-labelled block per category, so nothing has to be inferred by
    // the client. Every figure here is already rounded to paise.
    const walletSummary = {
      totalBalance: coins.balance,
      bucketed: coins.bucketed,
      // Flags a wallet whose balance disagrees with its buckets: unmigrated or
      // corrupted. The UI must warn rather than show a confidently wrong split.
      needsMigration: coins.bucketed && !coins.invariantOk,
      coins: {
        welcome: {
          amount: coins.welcomeCoins ?? 0,
          grantedTotal: vendor.welcomeCoinsGranted ? Number(vendor.welcomeCoinsAmount || 0) : 0,
          usableForCashback: true,
          withdrawable: false,
          note: 'One-time promotional coins from Zeebac. Spent first, never withdrawable.',
        },
        purchased: {
          amount: coins.purchasedCoins ?? 0,
          usableForCashback: true,
          withdrawable: true,
          note: 'Coins you bought. Usable for cashback, and withdrawable to your bank.',
        },
        earned: {
          amount: coins.earnedCoins ?? 0,
          usableForCashback: true,
          withdrawable: false,
          note: 'Coins customers spent at your store. Usable for cashback, never withdrawable.',
        },
      },
      // The single number that decides whether cashback can be issued.
      cashbackFund: {
        amount: coins.cashbackFund,
        nonWithdrawable: coins.nonWithdrawableCoins,
        note: 'Welcome + earned + purchased coins. This funds customer cashback.',
      },
      cashEarnings: {
        // Money already in the seller's hands.
        received: {
          amount: coins.cashEarnings ?? 0,
          withdrawable: true,
          note: 'Money received directly from customers (QR) and other merchants.',
        },
        // Money admin owes for platform orders.
        owedByZeebac: {
          available: sellerLedger.available,
          onHold: sellerLedger.onHold,
          reservedForRequests: sellerLedger.reservedForRequests,
          withdrawable: sellerLedger.withdrawable,
          note: 'COD earnings stay on hold until admin confirms the cash was collected.',
        },
        // What the seller could actually take out today, across both pots.
        totalWithdrawable: Math.round(((coins.cashEarnings || 0) + (sellerLedger.withdrawable || 0)) * 100) / 100,
        totalNonWithdrawable: Math.round(((coins.nonWithdrawableCoins || 0) + (sellerLedger.onHold || 0)) * 100) / 100,
      },
    };

    const upiId = vendor.bankDetails?.upiId || vendor.upiId || '';

    res.status(200).json({
      success: true,
      data: {
        wallet: {
          ...wallet.toObject(),
          purchasedPoints,
          redeemedPoints,
        },
        purchasedPoints,
        redeemedPoints,
        coins,
        // Five clearly-separated categories for the redesigned wallet screen.
        walletSummary,
        sellerLedger,
        topupRequests,
        upiId,
        ledger,
        bankDetails: vendor.bankDetails || {},
        phone: maskedPhone,
        totalCashbackGiven,
        smartSettlement: {
          ...smartSettlementCapacity,
          settlementSummary: smartSettlementCapacity.netSettlementBalance > 0
            ? `Merchant owes ₹${smartSettlementCapacity.netSettlementBalance} to Zeebac`
            : smartSettlementCapacity.netSettlementBalance < 0
            ? `Zeebac owes ₹${Math.abs(smartSettlementCapacity.netSettlementBalance)} to Merchant`
            : `All settlements cleared. Zero balance due.`,
          recentSettlements,
        },
      },
    });
  } catch (error) {
    logger.error(`Error in getVendorWallet: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// 4b. Get Standalone Smart Cashback Settlement Ledger
export const getSmartCashbackSettlement = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const capacity = getVendorRedemptionCapacity(vendor);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const skip = (page - 1) * limit;

    const { startDate, endDate, type, search } = req.query;
    const query = { vendorId: vendor._id };

    if (type && type !== 'ALL') {
      query.type = type;
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        const start = new Date(startDate);
        if (!isNaN(start.getTime())) {
          if (!String(startDate).includes('T')) {
            start.setHours(0, 0, 0, 0);
          }
          query.createdAt.$gte = start;
        }
      }
      if (endDate) {
        const end = new Date(endDate);
        if (!isNaN(end.getTime())) {
          if (!String(endDate).includes('T')) {
            end.setHours(23, 59, 59, 999);
          }
          query.createdAt.$lte = end;
        }
      }
    }

    if (search && search.trim()) {
      const s = search.trim();
      query.$or = [
        { customerName: { $regex: s, $options: 'i' } },
        { customerZeebacId: { $regex: s, $options: 'i' } },
        { orderId: { $regex: s, $options: 'i' } },
        { billNumber: { $regex: s, $options: 'i' } },
      ];
    }

    const [settlements, totalCount, rangeTotals] = await Promise.all([
      CashbackSettlement.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      CashbackSettlement.countDocuments(query),
      CashbackSettlement.aggregate([
        { $match: query },
        {
          $group: {
            _id: '$type',
            totalAmount: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    let rangeIssued = 0;
    let rangeRedeemed = 0;
    for (const item of rangeTotals) {
      if (item._id === 'ISSUED') rangeIssued = item.totalAmount;
      if (item._id === 'REDEEMED') rangeRedeemed = item.totalAmount;
    }
    const rangeNet = rangeIssued - rangeRedeemed;

    res.status(200).json({
      success: true,
      data: {
        ...capacity,
        settlementSummary: capacity.netSettlementBalance > 0
          ? `Merchant owes ₹${capacity.netSettlementBalance} to Zeebac`
          : capacity.netSettlementBalance < 0
          ? `Zeebac owes ₹${Math.abs(capacity.netSettlementBalance)} to Merchant`
          : `All settlements cleared. Zero balance due.`,
        settlements,
        rangeStats: {
          rangeIssued,
          rangeRedeemed,
          rangeNet,
          totalCount,
        },
        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
        },
      },
    });
  } catch (error) {
    logger.error(`Error in getSmartCashbackSettlement: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// 5. Create Razorpay Order for Wallet Recharge
export const createRazorpayOrder = async (req, res) => {
  try {
    const { amount } = req.body;
    const rechargeAmount = Number(amount);

    if (!rechargeAmount || rechargeAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid amount' });
    }

    const options = {
      amount: Math.round(rechargeAmount * 100), // Razorpay amount is in paise
      currency: "INR",
      receipt: `receipt_${Date.now()}`
    };

    const order = await getRazorpayInstance().orders.create(options);

    res.status(200).json({ success: true, order });
  } catch (error) {
    logger.error(`Error in createRazorpayOrder: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to create order', error: error.message });
  }
};

// 6. Verify Razorpay Payment and Add Funds
//
// Two things this used to get wrong, both critical: the credited amount came
// straight from the client's own request body (never checked against what
// Razorpay actually captured — a valid signature for a real ₹1 payment could
// be submitted alongside a forged `amount: 100000` and be credited in full),
// and nothing stopped the same valid (order_id, payment_id, signature)
// triple from being replayed to credit the wallet again.
export const verifyRazorpayPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }

    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    // Trust Razorpay's own record of what was actually captured, not the client.
    const verifiedAmount = await fetchVerifiedPaymentAmount(razorpay_payment_id);

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    let wallet;
    await session.withTransaction(async () => {
      await assertGatewayPaymentNotProcessed(session, razorpay_payment_id);

      wallet = await creditWallet({
        session,
        ownerId: vendor._id,
        ownerType: 'Vendor',
        ownerZeebacId: vendor.zeebacId,
        amount: verifiedAmount,
        category: 'settlement',
        description: 'Wallet Recharge via Razorpay',
        referenceType: 'Transaction',
        gateway: {
          gatewayName: 'Razorpay',
          gatewayOrderId: razorpay_order_id,
          gatewayPaymentId: razorpay_payment_id,
          vendorName: vendor.storeName,
        },
      });
      // Legacy (unmigrated) wallets: count Razorpay top-ups as purchased coins too.
      if (!isBucketedWallet(wallet)) {
        await Wallet.updateOne({ _id: wallet._id }, { $inc: { purchasedPoints: verifiedAmount } }, { session });
      }
    });

    res.status(200).json({ success: true, message: 'Payment successful, wallet recharged!', data: { balance: wallet.balance } });

  } catch (error) {
    if (error instanceof DuplicatePaymentError || error.code === 11000) {
      return res.status(409).json({ success: false, message: 'This payment has already been processed.' });
    }
    logger.error(`Error in verifyRazorpayPayment: ${error.message}`);
    res.status(500).json({ success: false, message: 'Verification Failed', error: error.message });
  } finally {
    session.endSession();
  }
};

// ─── Phase 4E: Cashback Requests Approvals ───

export const getPendingRequests = async (req, res) => {
  try {
    // 1. Auto-expire any cash claims whose verificationExpiresAt has passed
    const now = new Date();
    await CashbackRequest.updateMany(
      {
        vendorId: req.user.id,
        requestType: 'cash_claim',
        status: 'Pending',
        verificationExpiresAt: { $lt: now }
      },
      {
        status: 'Expired',
        rejectionReason: 'Cash verification OTP expired'
      }
    ).catch(err => logger.warn(`Failed to auto-expire cash requests: ${err.message}`));

    const rawRequests = await CashbackRequest.find({
      vendorId: req.user.id,
      status: { $in: ['Pending', 'Held'] }
    }).populate('customerId', 'name phone').sort({ createdAt: -1 });

    const seenCashCustomers = new Set();
    const seenBillNumbers = new Set();
    const duplicateIdsToReject = [];
    const uniqueRequests = [];

    for (const reqItem of rawRequests) {
      if (reqItem.requestType === 'cash_claim' || reqItem.paymentMethod === 'Cash') {
        const custId = reqItem.customerId?._id?.toString() || reqItem.customerId?.toString();
        if (custId) {
          if (seenCashCustomers.has(custId)) {
            // Older pending cash request from same customer — reject/supersede
            duplicateIdsToReject.push(reqItem._id);
            continue;
          }
          seenCashCustomers.add(custId);
        }
        uniqueRequests.push(reqItem);
        continue;
      }

      // Receipt claims with billNumber
      const bNum = reqItem.billNumber ? String(reqItem.billNumber).trim().toUpperCase() : null;
      if (bNum) {
        if (seenBillNumbers.has(bNum)) {
          duplicateIdsToReject.push(reqItem._id);
          continue;
        }
        seenBillNumbers.add(bNum);
      }
      uniqueRequests.push(reqItem);
    }

    // Auto-clean redundant duplicate/superseded pending requests in the background
    if (duplicateIdsToReject.length > 0) {
      CashbackRequest.updateMany(
        { _id: { $in: duplicateIdsToReject } },
        { status: 'Cancelled', rejectionReason: 'Superseded by newer cash request' }
      ).catch(err => logger.warn(`Failed to auto-clean duplicate pending requests: ${err.message}`));
    }

    res.status(200).json({ success: true, data: uniqueRequests });
  } catch (error) {
    logger.error(`getPendingRequests error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const respondToCashbackRequest = async (req, res) => {
  const { id } = req.params;
  const { action } = req.body; // 'Approve' or 'Reject'

  if (action !== 'Approve' && action !== 'Reject') {
    return res.status(400).json({ success: false, message: 'Invalid action' });
  }

  const session = await mongoose.startSession();
  try {
    // Atomically claim the request first — the old code checked
    // `status !== 'Pending'` and only wrote the final status AFTER moving
    // money, so two concurrent approve-clicks on the same request could both
    // pass the check and both pay out. This findOneAndUpdate only succeeds
    // for exactly one caller; a second concurrent call gets `claimed === null`
    // and a clean "already processed" response instead of a second payout.
    const claimed = await CashbackRequest.findOneAndUpdate(
      { _id: id, vendorId: req.user.id, status: { $in: ['Pending', 'Held'] } },
      { status: action === 'Approve' ? 'Approved' : 'Rejected' },
      { returnDocument: 'before' }
    ).populate('customerId');

    if (!claimed) {
      const exists = await CashbackRequest.exists({ _id: id, vendorId: req.user.id });
      return res.status(exists ? 400 : 404).json({
        success: false,
        message: exists ? 'Already processed' : 'Request not found',
      });
    }

    if (action === 'Reject') {
      if (claimed.requestType === 'cash_claim' || claimed.paymentMethod === 'Cash') {
        const custId = claimed.customerId?._id || claimed.customerId;
        if (custId) {
          CashbackRequest.updateMany(
            {
              _id: { $ne: claimed._id },
              vendorId: req.user.id,
              customerId: custId,
              requestType: 'cash_claim',
              status: { $in: ['Pending', 'Held'] },
            },
            { status: 'Cancelled', rejectionReason: 'Superseded by rejected request' }
          ).catch(err => logger.warn(`Failed to auto-clean customer pending cash requests: ${err.message}`));
        }
      }
      return res.status(200).json({ success: true, message: 'Request rejected' });
    }

    // action === 'Approve'
    const vendor = await Vendor.findById(req.user.id);
    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, vendorBalance);

    if (!subState.isSubActive) {
      return res.status(400).json({ success: false, message: 'Cashback blocked due to subscription expiry' });
    }

    // Fix 3: Reject manual vendor approval if this bill number corresponds to an already claimed POS bill
    // or if another CashbackRequest was already approved for the same bill number
    if (claimed.billNumber) {
      const cleanBill = String(claimed.billNumber).trim().toUpperCase();
      const alreadyClaimedPos = await PosBill.findOne({
        vendor: vendor._id,
        status: 'CLAIMED',
        $or: [
          { billCode: cleanBill },
          { invoiceNumber: cleanBill },
        ],
      });
      if (alreadyClaimedPos) {
        await CashbackRequest.updateOne({ _id: id }, { status: 'Rejected', rejectionReason: 'POS bill already claimed' });
        return res.status(400).json({
          success: false,
          alreadyClaimed: true,
          message: 'Cannot approve: this POS bill has already been claimed.',
        });
      }

      const alreadyApprovedReq = await CashbackRequest.findOne({
        _id: { $ne: claimed._id },
        vendorId: vendor._id,
        billNumber: { $regex: new RegExp(`^${cleanBill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        status: 'Approved',
      });
      if (alreadyApprovedReq) {
        await CashbackRequest.updateOne({ _id: id }, { status: 'Rejected', rejectionReason: 'Bill already approved in another request' });
        return res.status(400).json({
          success: false,
          alreadyClaimed: true,
          message: 'Cannot approve: this bill has already been approved and cashback was disbursed.',
        });
      }
    }

    const customer = claimed.customerId;
    const amount = claimed.amount;
    const cashbackAmount = calculateCashback(amount, vendor.cashbackRate);
    const transactionId = `TX-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;

    let txn;
    let referralAward = null;
    const lockedUntil = claimed.paymentMethod === 'Cash' ? new Date(Date.now() + 24 * 60 * 60 * 1000) : null;

    try {
      await session.withTransaction(async () => {
        if (lockedUntil) {
          await CashbackRequest.updateOne({ _id: id }, { lockedUntil }, { session });
        }

        const created = await Transaction.create([{
          transactionId, customerId: customer._id, customerZeebacId: customer.zeebacId,
          customerPhone: customer.phone, customerName: customer.name,
          vendorId: vendor._id, vendorZeebacId: vendor.zeebacId,
          vendorName: vendor.storeName, vendorPhone: vendor.phone,
          vendorCategory: vendor.category,
          vendorAddress: vendor.address?.fullAddress
            ? [vendor.address.fullAddress, vendor.address.landmark, vendor.address.city, vendor.address.state, vendor.address.pincode].filter(Boolean).join(', ')
            : (typeof vendor.address === 'string' ? vendor.address : (vendor.address?.city ? `${vendor.address.city}, ${vendor.address.state || ''}` : '')),
          type: 'receipt_claim',
          initiatedBy: 'customer', source: 'customer_request',
          amount: parseFloat(amount), cashbackPercent: vendor.cashbackRate,
          cashbackAmount, paymentMethod: claimed.paymentMethod || 'Other', status: 'Approved',
          hasReceipt: !!claimed.billImageUrl, receiptUrl: claimed.billImageUrl,
        }], { session });
        txn = created[0];

        // If an unclaimed POS bill existed for this invoice/code, atomically claim it now
        if (claimed.billNumber) {
          const cleanBill = String(claimed.billNumber).trim().toUpperCase();
          await PosBill.updateOne(
            {
              vendor: vendor._id,
              status: 'UNCLAIMED',
              $or: [
                { billCode: cleanBill },
                { invoiceNumber: cleanBill },
              ],
            },
            {
              $set: {
                status: 'CLAIMED',
                claimedBy: customer._id,
                claimedAt: new Date(),
                claimMode: 'AI_BILL_MATCH',
                cashbackAmount,
                transaction: txn._id,
              },
            },
            { session }
          );
        }

        await debitWallet({
          session, ownerId: vendor._id, ownerType: 'Vendor',
          amount: cashbackAmount, category: 'cashback',
          description: `Approved cashback for ${customer.name}`,
          referenceId: txn._id, referenceType: 'Transaction',
        });

        await creditWallet({
          session, ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId,
          amount: cashbackAmount, category: 'cashback',
          description: `Cashback approved from ${vendor.storeName}`,
          referenceId: txn._id, referenceType: 'Transaction',
          lockedUntil,
        });

        await Vendor.findByIdAndUpdate(vendor._id, { $inc: { 'stats.totalRevenue': parseFloat(amount) } }, { session });

        referralAward = await claimFirstPurchaseReferralBonus({ session, customer });
      });
    } catch (moneyError) {
      // Money didn't move — undo the claim so the request goes back to
      // Pending instead of being stuck "Approved" with no transaction behind it.
      await CashbackRequest.updateOne({ _id: id }, { status: 'Pending' });
      throw moneyError;
    }

    sendNotification({
      recipientId: customer._id,
      recipientType: 'customer',
      fcmTokens: customer.fcmTokens || [],
      type: 'credit',
      title: '✅ Cashback Request Approved!',
      message: `₹${cashbackAmount} cashback from ${vendor.storeName} has been approved.${lockedUntil ? ' (Locked for 24h from bank withdrawal)' : ''}`,
      icon: 'check_circle',
      referenceId: txn._id,
      referenceType: 'Transaction',
      data: {
        cashbackAmount: String(cashbackAmount),
        amount: String(amount),
        vendorName: vendor.storeName,
      },
    });

    try {
      getIO()?.to(`customer_${customer._id}`).emit('cashback_approved', {
        requestId: id,
        cashbackAmount,
        amount: parseFloat(amount),
        vendorName: vendor.storeName,
        transactionId: txn.transactionId,
      });
    } catch (socketErr) {
      logger.warn(`Socket emit error on manual approval: ${socketErr.message}`);
    }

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

    // Auto-reject any other remaining duplicate pending requests for this billNumber
    if (claimed.billNumber) {
      const cleanBill = String(claimed.billNumber).trim();
      CashbackRequest.updateMany(
        {
          _id: { $ne: claimed._id },
          vendorId: vendor._id,
          billNumber: { $regex: new RegExp(`^${cleanBill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
          status: { $in: ['Pending', 'Held'] },
        },
        { status: 'Rejected', rejectionReason: 'Duplicate of approved bill request' }
      ).catch(err => logger.warn(`Failed to auto-reject duplicate bill requests: ${err.message}`));
    }

    // Auto-cancel any remaining pending cash requests for this customer at this shop
    if (claimed.requestType === 'cash_claim' || claimed.paymentMethod === 'Cash') {
      CashbackRequest.updateMany(
        {
          _id: { $ne: claimed._id },
          vendorId: vendor._id,
          customerId: customer._id,
          requestType: 'cash_claim',
          status: { $in: ['Pending', 'Held'] },
        },
        { status: 'Cancelled', rejectionReason: 'Resolved by approved cash request' }
      ).catch(err => logger.warn(`Failed to auto-clean customer pending cash requests: ${err.message}`));
    }

    return res.status(200).json({ success: true, message: 'Request approved successfully' });
  } catch (error) {
    if (error instanceof InsufficientBalanceError) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance for cashback' });
    }
    logger.error(`respondToCashbackRequest error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  } finally {
    session.endSession();
  }
};

// Vendor puts a cash transaction / cashback request on hold (blocks customer from withdrawing)
export const holdCashbackTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const request = await CashbackRequest.findOne({ _id: id, vendorId: req.user.id });
    if (!request) {
      return res.status(404).json({ success: false, message: 'Cashback request not found' });
    }

    const holdReason = reason ? reason.trim() : 'Vendor flagged transaction for verification';
    const now = new Date();

    request.isHeld = true;
    request.holdReason = holdReason;
    request.heldAt = now;
    request.status = 'Held';
    await request.save();

    // Freeze associated wallet credit transaction
    await WalletTransaction.updateMany(
      {
        $or: [
          { referenceId: request._id },
          { ownerId: request.customerId, description: { $regex: new RegExp(req.user.storeName || 'Cashback', 'i') } }
        ],
        type: 'credit',
      },
      {
        $set: {
          isHeld: true,
          holdReason,
          heldAt: now,
          heldBy: req.user.id,
        }
      }
    );

    // Update Transaction if already created
    await Transaction.updateMany(
      {
        $or: [
          { customerId: request.customerId, vendorId: req.user.id, amount: request.amount }
        ]
      },
      {
        $set: {
          isHeld: true,
          holdReason,
          heldAt: now,
          status: 'Held',
        }
      }
    );

    sendNotification({
      recipientId: request.customerId,
      recipientType: 'customer',
      type: 'system',
      title: '⚠️ Cashback Put On Hold',
      message: `Cashback from ${req.user.storeName || 'the vendor'} has been placed on hold: "${holdReason}". Bank withdrawal is frozen until reviewed.`,
      icon: 'pause_circle',
      referenceId: request._id,
      referenceType: 'cashback_request',
    });

    res.status(200).json({
      success: true,
      message: 'Transaction successfully put on hold. Withdrawal is blocked for the customer.',
      data: request,
    });
  } catch (error) {
    logger.error(`holdCashbackTransaction error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// Vendor releases hold on a cash transaction
export const unholdCashbackTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const request = await CashbackRequest.findOne({ _id: id, vendorId: req.user.id });
    if (!request) {
      return res.status(404).json({ success: false, message: 'Cashback request not found' });
    }

    request.isHeld = false;
    request.status = 'Approved';
    await request.save();

    await WalletTransaction.updateMany(
      {
        $or: [
          { referenceId: request._id },
          { ownerId: request.customerId, isHeld: true, heldBy: req.user.id }
        ],
      },
      {
        $set: { isHeld: false }
      }
    );

    await Transaction.updateMany(
      {
        customerId: request.customerId,
        vendorId: req.user.id,
        isHeld: true,
      },
      {
        $set: { isHeld: false, status: 'Approved' }
      }
    );

    sendNotification({
      recipientId: request.customerId,
      recipientType: 'customer',
      type: 'credit',
      title: '✅ Hold Released on Cashback',
      message: `The hold on your cashback from ${req.user.storeName || 'the vendor'} has been released.`,
      icon: 'check_circle',
      referenceId: request._id,
      referenceType: 'cashback_request',
    });

    res.status(200).json({
      success: true,
      message: 'Hold has been released successfully.',
      data: request,
    });
  } catch (error) {
    logger.error(`unholdCashbackTransaction error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// ─── Phase 6: Vendor Subscription (Plans, Status & Purchase) ───
export const getVendorSubscriptionPlans = async (req, res) => {
  try {
    await SubscriptionPlan.seedDefaultsIfEmpty();
    const vendor = await Vendor.findById(req.user.id);
    const plans = await SubscriptionPlan.find({ isActive: true }).sort({ sortOrder: 1, durationDays: 1 });

    const isBrand = vendor?.shopType === 'Chain & Brand';
    const plansWithEffectivePrice = plans.map(p => ({
      ...toPlanView(p),
      price: isBrand ? p.pricing.chainBrand : p.pricing.independentStore,
      shopType: vendor?.shopType || 'Independent Store',
    }));

    res.status(200).json({
      success: true,
      data: plansWithEffectivePrice,
      newVendorBonusDays: await getNewVendorBonusDays(),
    });
  } catch (error) {
    logger.error(`Error in getVendorSubscriptionPlans: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getVendorSubscriptionStatus = async (req, res) => {
  try {
    await activateDueSubscriptions(req.user.id).catch((e) => logger.warn(`[subscription] activation check failed: ${e.message}`));
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    // Approved before the welcome-coins feature? Grant the free coins once now.
    const justGranted = await ensureVendorWelcomeCoins(vendor);
    if (justGranted > 0) {
      vendor.welcomeCoinsGranted = true;
      vendor.welcomeCoinsAmount = justGranted;
    }

    const wallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const balance = wallet ? (wallet.balance || 0) : 0;
    const subState = getVendorSubscriptionState(vendor, balance);

    const successfulPayments = await SubscriptionPayment.countDocuments({
      vendorId: vendor._id,
      paymentStatus: 'SUCCESS',
    });
    // ── Coin runway: how many days of typical cashback the store's coins still cover ──
    const coinSummary = getVendorCoinSummary(wallet);
    const cashbackCoinsAvailable = coinSummary.cashbackCoinsAvailable || 0;
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [cbAgg] = wallet ? await WalletTransaction.aggregate([
      { $match: { walletId: wallet._id, type: 'debit', category: { $in: ['cashback', 'cashback_payout'] }, createdAt: { $gte: since } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]) : [];
    const avgDailyCashback = Math.round(((cbAgg?.total || 0) / 7) * 100) / 100;
    const coinDaysLeft = avgDailyCashback > 0 ? Math.floor(cashbackCoinsAvailable / avgDailyCashback) : null;
    const LOW_COIN_FLOOR = 200; // ₹ — warn even with no recent history
    const LOW_COIN_DAYS = 3;
    if (vendor.cashbackCoins !== cashbackCoinsAvailable) {
      await syncVendorCoinBalance({ vendorId: vendor._id, wallet });
    }
    const zeroCoinDeactivation = isZeroCoinGateEnabled();
    const hiddenForNoCoins = zeroCoinDeactivation && cashbackCoinsAvailable <= 0;
    const coinsLow = cashbackCoinsAvailable <= 0
      || (coinDaysLeft !== null ? coinDaysLeft < LOW_COIN_DAYS : cashbackCoinsAvailable < LOW_COIN_FLOOR);

    const isNewUserBonusEligible = !vendor.hasUsedNewUserBonus &&
      successfulPayments === 0 &&
      (!vendor.subscription?.startDate || vendor.subscription?.status === 'NONE');

    res.status(200).json({
      success: true,
      data: {
        ...subState,
        walletBalance: balance,
        // The seller's total balance is NOT what a subscription can be paid
        // from: subscriptions draw money (cash earnings + purchased coins),
        // never earned/welcome coins. Reporting only the total made the app
        // enable "Pay from Wallet" on a balance the debit would then refuse,
        // so a seller holding, say, 5,000 in earned coins was told
        // "insufficient wallet balance" on a 5,000 plan.
        spendableBalance: coinSummary.withdrawable || 0,
        nonSpendableCoins: coinSummary.nonWithdrawableCoins || 0,
        cashbackCoinsAvailable,
        avgDailyCashback,
        coinDaysLeft,
        coinsLow,
        zeroCoinDeactivation,
        hiddenForNoCoins,
        welcomeCoinsGranted: Boolean(vendor.welcomeCoinsGranted),
        welcomeCoinsAmount: vendor.welcomeCoinsAmount || 0,
        storeName: vendor.storeName,
        shopType: vendor.shopType,
        isNewUserBonusEligible,
        newUserBonusDays: await getNewVendorBonusDays(),
        planName: vendor.subscription?.planName || null,
        tierCode: vendor.subscription?.tierCode || null,
        freeOrdersPerMonth: vendor.subscription?.tierCode ? vendor.subscription.freeOrdersPerMonth : null,
        extraChargePerOrder: vendor.subscription?.tierCode ? vendor.subscription.extraChargePerOrder : 0,
        extraChargeType: normalizeExtraChargeType(vendor.subscription?.extraChargeType),
        // Live benefit lines for the vendor's current plan (follow admin edits)
        benefits: buildPlanBenefits(vendor.subscription || {}),
        startDate: vendor.subscription?.startDate || null,
        // Plans bought while the current one runs, in activation order
        scheduledPlans: (vendor.scheduledSubscriptions || []).map((q) => ({
          id: q._id,
          planName: q.planName || q.planType,
          planType: q.planType,
          price: q.price,
          durationDays: q.durationDays,
          bonusDaysApplied: q.bonusDaysApplied || 0,
          freeOrdersPerMonth: q.tierCode ? q.freeOrdersPerMonth : null,
          extraChargePerOrder: q.tierCode ? q.extraChargePerOrder : 0,
          extraChargeType: normalizeExtraChargeType(q.extraChargeType),
          startsAt: q.startsAt,
          expiresAt: q.expiresAt,
          purchasedAt: q.purchasedAt,
        })),
        orderDues: vendor.orderDues || null,
      },
    });
  } catch (error) {
    logger.error(`Error in getVendorSubscriptionStatus: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// GET /vendor/subscription/usage — current billing cycle quota & extra charges
export const getVendorOrderUsage = async (req, res) => {
  try {
    const data = await getVendorUsageSummary(req.user.id);
    res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error(`Error in getVendorOrderUsage: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// GET /vendor/subscription/usage/history — past billing cycles
export const getVendorOrderUsageHistory = async (req, res) => {
  try {
    const data = await getVendorCycleHistory(req.user.id, { limit: req.query.limit });
    res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error(`Error in getVendorOrderUsageHistory: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// GET /vendor/subscription/usage/cycles/:cycleId — every counted order in a cycle
export const getVendorCycleOrders = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.cycleId)) return res.status(400).json({ success: false, message: 'Invalid cycle id' });
    const data = await getCycleOrders(req.user.id, req.params.cycleId);
    if (!data) return res.status(404).json({ success: false, message: 'Cycle not found' });
    res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error(`Error in getVendorCycleOrders: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// Disable direct subscription shortcut
export const subscribePlan = async (req, res) => {
  return res.status(400).json({
    success: false,
    message: 'Direct subscription is not permitted. Please use /subscription/create-order for Razorpay or /subscription/pay-from-wallet for Wallet payment.',
  });
};

const fmtDateIN = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

/** Response text for a plan purchase: activated now vs scheduled after the running plan. */
const purchaseMessage = (planInfo, applied, bonusDays) => {
  const bonus = bonusDays > 0 ? ` (includes +${bonusDays} bonus days)` : '';
  return applied.mode === 'SCHEDULED'
    ? `${planInfo.planName || planInfo.planType} is scheduled. It starts on ${fmtDateIN(applied.startsAt)}, when your current plan ends, and runs until ${fmtDateIN(applied.expiresAt)}${bonus}.`
    : `${planInfo.planName || planInfo.planType} is active until ${fmtDateIN(applied.expiresAt)}${bonus}.`;
};

const notifyPlanPurchase = (vendor, planInfo, applied, bonusDays) => {
  const scheduled = applied.mode === 'SCHEDULED';
  sendNotification({
    recipientId: vendor._id,
    recipientType: 'vendor',
    fcmTokens: vendor.fcmTokens || [],
    type: 'system',
    title: scheduled ? 'Plan scheduled' : '🎉 Subscription Active!',
    message: scheduled
      ? `${planInfo.planName || planInfo.planType} starts on ${fmtDateIN(applied.startsAt)} when your current plan ends.`
      : `Your store is active and visible on ZeeBac until ${fmtDateIN(applied.expiresAt)}.${bonusDays > 0 ? ` (Includes +${bonusDays} days new user bonus!)` : ''}`,
    icon: 'card_membership',
  });
};

/**
 * 1. Create Razorpay Order for Subscription Purchase / Renewal
 * Validates vendor, plan, and calculates authoritative price from backend (shopType).
 * Frontend price is NEVER trusted.
 */
export const createSubscriptionRazorpayOrder = async (req, res) => {
  try {
    const { planType, planId } = req.body;
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    // Always resolve by the exact plan id the vendor picked. planType is only a display
    // label ("1 Month") that several plans can share, so it is a last-resort fallback.
    const targetPlan = planId || planType || '1 Month';
    const planInfo = await resolvePlanPrice(targetPlan, vendor.shopType);
    if (planId && !planInfo.plan) {
      return res.status(404).json({ success: false, message: 'This plan no longer exists. Please refresh and pick another plan.' });
    }
    if (planInfo.plan && planInfo.plan.isActive === false) {
      return res.status(400).json({ success: false, message: 'This plan is no longer available. Please refresh and pick another plan.' });
    }

    const successfulPayments = await SubscriptionPayment.countDocuments({
      vendorId: vendor._id,
      paymentStatus: 'SUCCESS',
    });
    const isNewUserBonusEligible = !vendor.hasUsedNewUserBonus &&
      successfulPayments === 0 &&
      (!vendor.subscription?.startDate || vendor.subscription?.status === 'NONE');
    const bonusDays = isNewUserBonusEligible ? await getNewVendorBonusDays() : 0;

    const transactionId = `SUB-RZP-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;

    const rzpOptions = {
      amount: Math.round(planInfo.price * 100), // paise
      currency: 'INR',
      receipt: transactionId.slice(0, 40),
    };

    const order = await getRazorpayInstance().orders.create(rzpOptions);
    if (!order) {
      return res.status(500).json({ success: false, message: 'Failed to create Razorpay order' });
    }

    const baseAmount = Math.round((planInfo.price / 1.18) * 100) / 100;
    const gstAmount = Math.round((planInfo.price - baseAmount) * 100) / 100;

    // Create pending payment record
    await SubscriptionPayment.create({
      vendorId: vendor._id,
      planId: planInfo.planId,
      planType: planInfo.planType,
      shopType: planInfo.shopType,
      amount: planInfo.price,
      baseAmount,
      gstAmount,
      gstPercent: 18,
      paymentMethod: 'RAZORPAY',
      paymentStatus: 'PENDING',
      razorpayOrderId: order.id,
      transactionId,
      bonusDaysApplied: bonusDays,
    });

    res.status(200).json({
      success: true,
      data: {
        orderId: order.id,
        amount: planInfo.price,
        key: process.env.RAZORPAY_KEY_ID,
        planType: planInfo.planType,
        shopType: planInfo.shopType,
        transactionId,
        bonusDays,
        totalDurationDays: planInfo.durationDays + bonusDays,
        isNewUserBonusEligible,
      },
    });
  } catch (error) {
    logger.error(`Error in createSubscriptionRazorpayOrder: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

/**
 * 2. Verify Razorpay Payment for Subscription
 * Verifies signature and server-side captured payment status before activating subscription.
 */
export const verifySubscriptionRazorpayPayment = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, planType, planId } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }

    // Verify signature
    const isValidSignature = verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!isValidSignature) {
      await SubscriptionPayment.findOneAndUpdate(
        { razorpayOrderId: razorpay_order_id },
        { paymentStatus: 'FAILED', errorMessage: 'Invalid payment signature' }
      );
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    // Verify status & captured amount with Razorpay
    const verifiedAmount = await fetchVerifiedPaymentAmount(razorpay_payment_id);

    // Shared with the Razorpay webhook, so whichever arrives first activates
    // the plan and the other is recognised as a repeat.
    const outcome = await activateSubscriptionFromPayment({
      vendorId: req.user.id,
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      verifiedAmount,
      planHint: planId || planType,
      source: 'CALLBACK',
    });

    if (outcome.reason === 'VENDOR_NOT_FOUND' || outcome.reason === 'VENDOR_UNKNOWN') {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }
    if (outcome.reason === 'AMOUNT_MISMATCH') {
      return res.status(400).json({ success: false, message: 'Payment amount mismatch' });
    }

    if (outcome.duplicate) {
      const current = await Vendor.findById(req.user.id).lean();
      return res.status(200).json({
        success: true,
        message: 'Subscription payment already processed',
        data: current?.subscription,
        scheduledSubscriptions: current?.scheduledSubscriptions || [],
      });
    }

    const { applied, planInfo, bonusDays, vendor } = outcome;
    if (applied.mode === 'ACTIVATED') {
      await syncOpenCycleWithPlan(vendor).catch((e) => logger.warn(`[subscription] cycle sync failed: ${e.message}`));
    }
    notifyPlanPurchase(vendor, planInfo, applied, bonusDays);

    res.status(200).json({
      success: true,
      message: purchaseMessage(planInfo, applied, bonusDays),
      data: vendor.subscription,
      activationMode: applied.mode,
      planStartsAt: applied.startsAt,
      planExpiresAt: applied.expiresAt,
      scheduledSubscriptions: vendor.scheduledSubscriptions || [],
      bonusDaysApplied: bonusDays,
    });
  } catch (error) {
    logger.error(`Error in verifySubscriptionRazorpayPayment: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * 3. Cancel / Fail Razorpay Order
 */
export const cancelSubscriptionRazorpayOrder = async (req, res) => {
  try {
    const { razorpay_order_id, reason } = req.body;
    if (razorpay_order_id) {
      await SubscriptionPayment.findOneAndUpdate(
        { razorpayOrderId: razorpay_order_id, paymentStatus: 'PENDING' },
        { paymentStatus: 'FAILED', errorMessage: reason || 'Payment cancelled by user' }
      );
    }
    res.status(200).json({ success: true, message: 'Order marked as cancelled' });
  } catch (error) {
    logger.error(`Error in cancelSubscriptionRazorpayOrder: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/**
 * 4. Pay Subscription From Vendor Wallet
 * Atomically validates balance, debits wallet, creates transaction, and activates subscription.
 * Does NOT trust frontend amount.
 */
export const paySubscriptionFromWallet = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { planType, planId } = req.body;
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    // Always resolve by the exact plan id the vendor picked. planType is only a display
    // label ("1 Month") that several plans can share, so it is a last-resort fallback.
    const targetPlan = planId || planType || '1 Month';
    const planInfo = await resolvePlanPrice(targetPlan, vendor.shopType);
    if (planId && !planInfo.plan) {
      return res.status(404).json({ success: false, message: 'This plan no longer exists. Please refresh and pick another plan.' });
    }
    if (planInfo.plan && planInfo.plan.isActive === false) {
      return res.status(400).json({ success: false, message: 'This plan is no longer available. Please refresh and pick another plan.' });
    }

    // Check wallet balance
    const wallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: { $in: ['vendor', 'Vendor'] } });
    // Subscriptions are paid with money: cash earnings + purchased coins (never earned coins).
    const currentBalance = wallet ? getVendorCoinSummary(wallet).withdrawable : 0;

    if (currentBalance < planInfo.price) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient wallet balance. Please recharge your wallet or pay using Razorpay.',
        walletBalance: currentBalance,
        requiredAmount: planInfo.price,
      });
    }

    const successfulPayments = await SubscriptionPayment.countDocuments({
      vendorId: vendor._id,
      paymentStatus: 'SUCCESS',
    });
    const isNewUserBonusEligible = !vendor.hasUsedNewUserBonus &&
      successfulPayments === 0 &&
      (!vendor.subscription?.startDate || vendor.subscription?.status === 'NONE');
    const bonusDays = isNewUserBonusEligible ? await getNewVendorBonusDays() : 0;
    const totalDurationDays = planInfo.durationDays + bonusDays;

    const transactionId = `SUB-WLT-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
    let applied = null;

    // Promote any plan whose turn has already come, so the new purchase queues after the right plan
    await activateDueSubscriptions(vendor._id);

    const baseAmount = Math.round((planInfo.price / 1.18) * 100) / 100;
    const gstAmount = Math.round((planInfo.price - baseAmount) * 100) / 100;

    await session.withTransaction(async () => {
      // 1. Create subscription payment transaction record
      const [createdSubPayment] = await SubscriptionPayment.create(
        [
          {
            vendorId: vendor._id,
            planId: planInfo.planId,
            planType: planInfo.planType,
            shopType: vendor.shopType,
            amount: planInfo.price,
            baseAmount,
            gstAmount,
            gstPercent: 18,
            paymentMethod: 'WALLET',
            paymentStatus: 'SUCCESS',
            transactionId,
            bonusDaysApplied: bonusDays,
            paidAt: new Date(),
          },
        ],
        { session }
      );

      // 2. Atomically debit wallet
      await debitWallet({
        session,
        ownerId: vendor._id,
        ownerType: 'Vendor',
        amount: planInfo.price,
        category: 'subscription',
        description: `Subscription payment for ${planInfo.planType} Plan`,
        referenceId: createdSubPayment._id,
        referenceType: 'SubscriptionPayment',
      });

      // 2b. The money has to land somewhere. Until now it was only debited from
      // the seller, so subscription revenue paid from a wallet never appeared in
      // the platform wallet or its ledger -- admin could see the
      // SubscriptionPayment row but not the money. Credit it to the platform
      // wallet, naming the seller who paid, so the ledger reconciles and admin
      // can see who paid for what.
      const adminUser = await AdminUser.findOne({ role: { $in: ['super_admin', 'admin'] } }).session(session);
      if (adminUser) {
        await creditWallet({
          session,
          ownerId: adminUser._id,
          ownerType: 'Admin',
          ownerZeebacId: 'ZEEBAC-ADMIN',
          amount: planInfo.price,
          category: 'subscription',
          description: `Subscription (${planInfo.planType}) paid from wallet by ${vendor.storeName || 'vendor'}`
            + ` [${vendor.zeebacId || vendor._id}] — txn ${transactionId}`
            + ` (base ₹${baseAmount}, GST ₹${gstAmount})`,
          referenceId: createdSubPayment._id,
          referenceType: 'SubscriptionPayment',
        });
      } else {
        logger.warn(`[subscription] No admin account found — platform wallet not credited for ${transactionId}`);
      }

      // 3. Activate now, or schedule after the running plan
      const fresh = await Vendor.findById(vendor._id).session(session);
      applied = applyPurchasedPlan(fresh, {
        planInfo,
        bonusDays,
        paymentId: transactionId,
        paymentRecordId: createdSubPayment._id,
      });
      fresh.hasUsedNewUserBonus = true;
      await fresh.save({ session });
      await SubscriptionPayment.updateOne(
        { _id: createdSubPayment._id },
        { $set: { activationMode: applied.mode, planStartsAt: applied.startsAt, planExpiresAt: applied.expiresAt } },
        { session }
      );
      vendor.subscription = fresh.subscription;
      vendor.scheduledSubscriptions = fresh.scheduledSubscriptions;
    });
    if (applied.mode === 'ACTIVATED') {
      await syncOpenCycleWithPlan(vendor).catch((e) => logger.warn(`[subscription] cycle sync failed: ${e.message}`));
    }

    logger.info(`[vendor.controller] Vendor ${vendor._id} subscription ${applied.mode.toLowerCase()} via Wallet (${planInfo.planType}) with ${bonusDays} bonus days`);
    notifyPlanPurchase(vendor, planInfo, applied, bonusDays);

    const updatedWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: { $in: ['vendor', 'Vendor'] } });

    res.status(200).json({
      success: true,
      message: purchaseMessage(planInfo, applied, bonusDays),
      bonusDaysApplied: bonusDays,
      activationMode: applied.mode,
      planStartsAt: applied.startsAt,
      planExpiresAt: applied.expiresAt,
      data: {
        subscription: vendor.subscription,
        scheduledSubscriptions: vendor.scheduledSubscriptions || [],
        walletBalance: updatedWallet?.balance ?? 0,
        transactionId,
        bonusDaysApplied: bonusDays,
      },
    });
  } catch (error) {
    if (error instanceof InsufficientBalanceError) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient wallet balance. Please recharge your wallet or pay using Razorpay.',
      });
    }
    logger.error(`Error in paySubscriptionFromWallet: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  } finally {
    session.endSession();
  }
};

/**
 * ─── Bank Account Management with OTP Verification ───
 */

// 1. Get Vendor Linked Bank Account
export const getVendorBankAccount = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const phone = vendor.businessContactNumber || vendor.phone || '';
    const maskedPhone = phone ? `${phone.slice(0, 2)}******${phone.slice(-2)}` : '';

    res.status(200).json({
      success: true,
      data: {
        bankDetails: vendor.bankDetails || {},
        // Decided on the server: VERIFIED | MISSING | INVALID | UNVERIFIED
        upiStatus: getVendorPayoutUpi(vendor).status,
        phone: maskedPhone,
      },
    });
  } catch (error) {
    logger.error(`Error in getVendorBankAccount: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 2. Send OTP for Bank Account Linking / Updating
export const sendVendorBankOtp = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const phone = vendor.businessContactNumber || vendor.phone;
    if (!phone) {
      return res.status(400).json({
        success: false,
        message: 'No registered mobile number found on your vendor account. Please update your profile phone number first.',
      });
    }

    const useDefaultOtp = isTestOtpEnabled();
    const otp = useDefaultOtp ? TEST_OTP : Math.floor(1000 + Math.random() * 9000).toString();

    const salt = await bcrypt.genSalt(10);
    const otpHash = await bcrypt.hash(otp, salt);

    await OtpVerification.deleteMany({ phone, purpose: 'bank_update', role: 'vendor' });

    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes validity
    await OtpVerification.create({
      phone,
      otpHash,
      purpose: 'bank_update',
      role: 'vendor',
      expiresAt,
    });

    await sendOtpSms(phone, otp);

    const maskedPhone = `${phone.slice(0, 2)}******${phone.slice(-2)}`;
    logger.info(`[sendVendorBankOtp] Bank update OTP sent to vendor ${vendor._id} (${maskedPhone})`);

    res.status(200).json({
      success: true,
      message: `OTP sent successfully to registered mobile number ${maskedPhone}`,
      maskedPhone,
      expiresAt,
      expiresInSeconds: 300,
      resendAfterSeconds: 45,
    });
  } catch (error) {
    logger.error(`Error in sendVendorBankOtp: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Failed to send OTP' });
  }
};

// 3a. Save & verify UPI ID (no OTP required — validates format and unlocks Counter QR).
// Body: { upiId? } — upiId defaults to the UPI ID already on file.
export const verifyVendorUpiId = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const cleanUpi = canonicalUpi(req.body?.upiId || vendor.bankDetails?.upiId);
    const upiErr = validateUpi(cleanUpi, { required: true });
    if (upiErr) return res.status(400).json({ success: false, code: cleanUpi ? 'UPI_INVALID' : 'UPI_MISSING', message: upiErr });

    const now = new Date();
    if (!vendor.bankDetails) vendor.bankDetails = {};
    vendor.bankDetails.upiId = cleanUpi;
    vendor.bankDetails.upiVerifiedValue = cleanUpi;
    vendor.bankDetails.upiVerifiedAt = now;
    vendor.upiId = cleanUpi;
    await vendor.save();

    logger.info(`[verifyVendorUpiId] Vendor ${vendor._id} saved payout UPI ID (no OTP)`);
    return res.status(200).json({
      success: true,
      message: 'UPI ID saved. Your Counter QR is ready.',
      data: { upiId: cleanUpi, upiVerifiedAt: now },
    });
  } catch (error) {
    logger.error(`Error in verifyVendorUpiId: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to save UPI ID' });
  }
};

// 3. Verify OTP & Save Bank Account
export const verifyAndSaveVendorBankAccount = async (req, res) => {
  try {
    const { accountHolderName, bankName, accountNumber, ifscCode, upiId, otp } = req.body;

    if (!accountHolderName?.trim()) {
      return res.status(400).json({ success: false, message: 'Account holder name is required' });
    }
    if (!bankName?.trim()) {
      return res.status(400).json({ success: false, message: 'Bank name is required' });
    }
    const cleanAcc = (accountNumber || '').toString().trim();
    if (!cleanAcc || cleanAcc.length < 9 || cleanAcc.length > 18 || !/^\d+$/.test(cleanAcc)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid bank account number (9 to 18 digits)',
      });
    }
    const cleanIfsc = (ifscCode || '').toString().trim().toUpperCase();
    const ifscRegex = /^[A-Z]{4}0[A-Z0-9]{6}$/;
    if (!cleanIfsc || !ifscRegex.test(cleanIfsc)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid 11-character IFSC code (e.g. SBIN0001234, HDFC0000123)',
      });
    }
    if (upiId && validateUpi(upiId)) {
      return res.status(400).json({ success: false, code: 'INVALID_DOCUMENT_NUMBER', message: validateUpi(upiId) });
    }
    if (!otp?.toString().trim()) {
      return res.status(400).json({ success: false, message: 'Verification OTP is required' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const phone = vendor.businessContactNumber || vendor.phone;
    if (!phone) {
      return res.status(400).json({ success: false, message: 'No registered mobile number found' });
    }

    // Verify OTP
    try {
      await verifyOtpOnly(phone, otp.toString().trim(), 'bank_update', 'vendor');
    } catch (otpErr) {
      return res.status(400).json({ success: false, message: otpErr.message || 'Invalid or expired OTP' });
    }

    // Save Bank Details
    const now = new Date();
    const cleanUpi = canonicalUpi(upiId);
    vendor.bankDetails = {
      accountHolderName: accountHolderName.trim(),
      bankName: bankName.trim(),
      accountNumber: cleanAcc,
      ifscCode: cleanIfsc,
      upiId: cleanUpi,
      isVerified: true,
      verifiedAt: now,
      // The UPI ID saved in this OTP-confirmed step is the verified payout UPI ID
      upiVerifiedValue: cleanUpi || null,
      upiVerifiedAt: cleanUpi ? now : undefined,
    };
    await vendor.save();

    logger.info(`[verifyAndSaveVendorBankAccount] Vendor ${vendor._id} successfully verified & saved bank account ending in ${cleanAcc.slice(-4)}`);

    res.status(200).json({
      success: true,
      message: 'Bank account verified and linked successfully!',
      data: {
        bankDetails: vendor.bankDetails,
      },
    });
  } catch (error) {
    logger.error(`Error in verifyAndSaveVendorBankAccount: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// ─── Vendor Security: Set or Update Security PIN ───
export const setupSecurityPin = async (req, res) => {
  try {
    const { pin, currentPin } = req.body;
    const cleanPin = String(pin || '').trim();

    if (!cleanPin || !/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ success: false, message: 'Security PIN must be exactly 4 digits' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    // If a PIN is already set, require verification of current PIN
    if (vendor.security?.securityPin) {
      if (!currentPin) {
        return res.status(400).json({ success: false, message: 'Current PIN is required to set a new PIN' });
      }
      const isMatch = await bcrypt.compare(String(currentPin).trim(), vendor.security.securityPin);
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

    if (!vendor.security) {
      vendor.security = {};
    }
    vendor.security.securityPin = hashedPin;
    await vendor.save();

    logger.info(`[Vendor Security] Vendor ${vendor._id} configured Security PIN`);
    return res.status(200).json({
      success: true,
      message: 'Security PIN set successfully',
      data: {
        hasPin: true,
        biometricEnabled: !!vendor.security.biometricEnabled,
      },
    });
  } catch (error) {
    logger.error(`[Vendor setupSecurityPin] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Vendor Security: Toggle Biometric Authentication ───
export const toggleBiometricSecurity = async (req, res) => {
  try {
    const { enabled, credentialId } = req.body;
    const isEnabled = Boolean(enabled);

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    if (!vendor.security) {
      vendor.security = {};
    }

    // Require fallback PIN before enabling biometrics
    if (isEnabled && !vendor.security.securityPin) {
      return res.status(400).json({
        success: false,
        message: 'Please set up a Security PIN first as a fallback before enabling biometrics.',
        code: 'PIN_REQUIRED',
      });
    }

    vendor.security.biometricEnabled = isEnabled;
    if (credentialId) {
      vendor.security.biometricCredentialId = String(credentialId);
    }
    await vendor.save();

    logger.info(`[Vendor Security] Vendor ${vendor._id} set biometricEnabled = ${isEnabled}`);
    return res.status(200).json({
      success: true,
      message: isEnabled ? 'Biometric security enabled successfully' : 'Biometric security disabled',
      data: {
        biometricEnabled: vendor.security.biometricEnabled,
        hasPin: !!vendor.security.securityPin,
      },
    });
  } catch (error) {
    logger.error(`[Vendor toggleBiometricSecurity] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// In-memory failed attempts tracker for vendors
const failedVendorPinAttempts = new Map();

// ─── Vendor Security: Verify Security PIN ───
export const verifySecurityPin = async (req, res) => {
  try {
    const { pin } = req.body;
    const cleanPin = String(pin || '').trim();
    if (!cleanPin || !/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ success: false, message: 'Security PIN must be exactly 4 digits' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    if (!vendor.security?.securityPin) {
      return res.status(400).json({ success: false, message: 'No Security PIN is configured on this account' });
    }

    const isMatch = await bcrypt.compare(cleanPin, vendor.security.securityPin);

    // CRITICAL FIX: If PIN is correct, ALWAYS allow login/unlock and reset any failed attempts!
    if (isMatch) {
      failedVendorPinAttempts.delete(String(vendor._id));
      return res.status(200).json({
        success: true,
        message: 'PIN verified successfully',
      });
    }

    // IF PIN IS INCORRECT: track attempts
    const vendorId = String(vendor._id);
    const now = Date.now();
    const tracker = failedVendorPinAttempts.get(vendorId) || { count: 0, lastAttempt: now };

    if (now - tracker.lastAttempt > 60 * 1000) {
      tracker.count = 0;
    }

    tracker.count += 1;
    tracker.lastAttempt = now;
    failedVendorPinAttempts.set(vendorId, tracker);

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
    logger.error(`[Vendor verifySecurityPin] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Merchant-to-Merchant (B2B) Payments & Cashback ───

/**
 * Search registered and verified merchants eligible to receive merchant payments.
 * Supports searching by:
 * 1. 10-digit mobile number
 * 2. ZeeBac Merchant ID (case-insensitive)
 * Excludes the calling merchant (no self-search).
 * Returns only non-sensitive recipient details.
 */
export const searchMerchantForPayment = async (req, res) => {
  try {
    const { query } = req.query;
    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ success: false, message: 'Search query is required' });
    }

    const trimmed = query.trim();
    const callerVendor = await Vendor.findById(req.user.id);
    if (!callerVendor) {
      return res.status(404).json({ success: false, message: 'Merchant account not found' });
    }

    // Check if searching for self
    const cleanDigits = trimmed.replace(/\D/g, '');
    const isSelfPhone = cleanDigits.length === 10 && callerVendor.phone === cleanDigits;
    const isSelfId = callerVendor.zeebacId?.toUpperCase() === trimmed.toUpperCase();

    if (isSelfPhone || isSelfId) {
      return res.status(400).json({
        success: false,
        message: 'You cannot make a merchant payment to your own store.',
      });
    }

    // Build search query for verified merchants only
    const searchFilter = {
      _id: { $ne: callerVendor._id },
      status: 'Verified',
      $or: [
        { zeebacId: { $regex: `^${trimmed}$`, $options: 'i' } },
        ...(cleanDigits.length === 10 ? [{ phone: cleanDigits }] : []),
        { storeName: { $regex: trimmed, $options: 'i' } },
      ],
    };

    const recipient = await Vendor.findOne(searchFilter)
      .select('zeebacId storeName ownerName businessType category phone address cashbackRate storeLogo status')
      .lean();

    if (!recipient) {
      return res.status(404).json({
        success: false,
        message: `No verified merchant found matching '${trimmed}'. Please check the ZeeBac ID or phone number.`,
      });
    }

    // Mask phone for recipient privacy
    const rawPhone = recipient.phone || '';
    const maskedPhone = rawPhone.length === 10
      ? `${rawPhone.slice(0, 2)}******${rawPhone.slice(-2)}`
      : rawPhone;

    return res.status(200).json({
      success: true,
      data: {
        _id: recipient._id,
        zeebacId: recipient.zeebacId,
        storeName: recipient.storeName,
        ownerName: recipient.ownerName,
        businessType: recipient.businessType || 'Retailer',
        category: recipient.category,
        maskedPhone,
        address: {
          city: recipient.address?.city || '',
          state: recipient.address?.state || '',
          fullAddress: recipient.address?.fullAddress || '',
        },
        cashbackRate: recipient.cashbackRate ?? 2,
        storeLogo: recipient.storeLogo || null,
        status: recipient.status,
      },
    });
  } catch (error) {
    logger.error(`[searchMerchantForPayment] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server Error' });
  }
};

/**
 * Process atomic Merchant-to-Merchant wallet payment with cashback.
 * Debits bill amount from payer merchant's wallet.
 * Credits bill amount to recipient merchant's wallet.
 * Calculates cashback according to recipient's cashbackRate.
 * Debits cashback from recipient merchant, credits cashback to payer merchant.
 */
export const processMerchantPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { recipientZeebacId, amount, notes } = req.body;
    const securityPin = req.body.securityPin || req.body.pin;

    const parsedAmount = parseFloat(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 1) {
      return res.status(400).json({ success: false, message: 'Invalid payment amount. Minimum payment is ₹1.' });
    }

    if (!recipientZeebacId || typeof recipientZeebacId !== 'string') {
      return res.status(400).json({ success: false, message: 'Recipient ZeeBac ID is required.' });
    }

    const payer = await Vendor.findById(req.user.id);
    if (!payer) {
      return res.status(404).json({ success: false, message: 'Payer merchant not found.' });
    }

    if (payer.status !== 'Verified') {
      return res.status(403).json({ success: false, message: 'Your merchant account must be verified to make merchant payments.' });
    }

    // Verify Security PIN if payer has configured one
    if (payer.security?.securityPin) {
      if (!securityPin) {
        return res.status(400).json({ success: false, message: 'Security PIN is required to authorize payment.', code: 'PIN_REQUIRED' });
      }
      const isMatch = await bcrypt.compare(String(securityPin).trim(), payer.security.securityPin);
      if (!isMatch) {
        return res.status(400).json({ success: false, message: 'Invalid Security PIN.', code: 'INVALID_PIN' });
      }
    }

    const recipient = await Vendor.findOne({
      zeebacId: recipientZeebacId.trim().toUpperCase(),
      status: 'Verified',
    });

    if (!recipient) {
      return res.status(404).json({ success: false, message: 'Recipient merchant not found or not eligible for payments.' });
    }

    if (recipient._id.equals(payer._id)) {
      return res.status(400).json({ success: false, message: 'You cannot make a merchant payment to yourself.' });
    }

    // Cashback & fee calculations
    const cashbackRate = recipient.cashbackRate !== undefined && recipient.cashbackRate !== null
      ? recipient.cashbackRate
      : 2;
    const cashbackAmount = calculateCashback(parsedAmount, cashbackRate);

    // Platform fee from RewardConfig (0% default)
    const rewardConfig = (await RewardConfig.findOne()) || {};
    const commissionPercent = rewardConfig.vendorPaymentCommissionPercent !== undefined
      ? rewardConfig.vendorPaymentCommissionPercent
      : 0;
    const platformFee = Math.round(((parsedAmount * commissionPercent) / 100) * 100) / 100;

    // Verify payer wallet balance.
    // A merchant payment is money leaving this wallet and arriving in the
    // recipient's cash earnings, so it can only be funded from money:
    // cash earnings + purchased coins. Earned and welcome coins are cashback
    // fuel and are never converted. This check used to read the *total*
    // balance, which the debit below does not -- so a seller whose balance was
    // mostly earned coins passed the check and then hit a bare
    // "Insufficient wallet balance" from the debit, with no explanation.
    const payerWalletCheck = await Wallet.findOne({ ownerId: payer._id, ownerType: 'Vendor' });
    const payerCoins = getVendorCoinSummary(payerWalletCheck);
    const payerSpendable = payerCoins.withdrawable || 0;
    if (payerSpendable < parsedAmount) {
      const lockedUp = payerCoins.nonWithdrawableCoins || 0;
      return res.status(400).json({
        success: false,
        code: 'INSUFFICIENT_SPENDABLE_BALANCE',
        message: `Insufficient payable balance. Amount: ₹${parsedAmount.toFixed(2)}, payable: ₹${payerSpendable.toFixed(2)}.`
          + (lockedUp > 0
            ? ` ₹${lockedUp.toFixed(2)} of your balance is cashback coins, which can only fund customer cashback — not merchant payments.`
            : ''),
        data: {
          amount: parsedAmount,
          spendableBalance: payerSpendable,
          totalBalance: payerCoins.balance || 0,
          nonSpendableCoins: lockedUp,
        },
      });
    }

    const transactionId = `TX-M2M-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
    let txn;
    let isDuplicate = false;

    await session.withTransaction(async () => {
      // Idempotency: duplicate tap protection within 10s
      const recentDuplicate = await Transaction.findOne({
        payerVendorId: payer._id,
        vendorId: recipient._id,
        amount: parsedAmount,
        paymentMethod: 'Wallet',
        createdAt: { $gte: new Date(Date.now() - 10000) },
      }).session(session);

      if (recentDuplicate) {
        txn = recentDuplicate;
        isDuplicate = true;
        return;
      }

      const created = await Transaction.create([{
        transactionId,
        type: 'merchant_payment',
        initiatedBy: 'vendor',
        source: 'merchant_payment',
        vendorId: recipient._id,
        vendorZeebacId: recipient.zeebacId,
        vendorName: recipient.storeName,
        vendorPhone: recipient.phone,
        vendorCategory: recipient.category,
        payerVendorId: payer._id,
        payerZeebacId: payer.zeebacId,
        payerStoreName: payer.storeName,
        payerPhone: payer.phone,
        payerBusinessType: payer.businessType || 'Retailer',
        amount: parsedAmount,
        cashbackPercent: cashbackRate,
        cashbackAmount,
        convenienceFee: 0,
        totalPaid: parsedAmount,
        paymentMethod: 'Wallet',
        status: 'Approved',
        flagReason: notes ? `Notes: ${String(notes).slice(0, 100)}` : undefined,
      }], { session });

      txn = created[0];

      // 1. Payer: Debit purchase amount from wallet
      await debitWallet({
        session,
        ownerId: payer._id,
        ownerType: 'Vendor',
        amount: parsedAmount,
        category: 'purchase',
        description: `Merchant payment to ${recipient.storeName} (${recipient.businessType || 'Merchant'})`,
        referenceId: txn._id,
        referenceType: 'Transaction',
      });

      // 2. Recipient: Credit bill payment received (wallet value paid by the payer → cash earnings)
      await creditWallet({
        session,
        ownerId: recipient._id,
        ownerType: 'Vendor',
        ownerZeebacId: recipient.zeebacId,
        amount: parsedAmount,
        category: 'payment_received',
        description: `Merchant payment received from ${payer.storeName} (${payer.businessType || 'Merchant'})`,
        referenceId: txn._id,
        referenceType: 'Transaction',
      });

      // 3. Recipient funds cashback from its coins (earned, then purchased) — stops at zero coins.
      let fundedCashback = 0;
      if (cashbackAmount > 0) {
        const funded = await debitVendorCashbackCoins({
          session,
          vendorId: recipient._id,
          ownerZeebacId: recipient.zeebacId,
          amount: cashbackAmount,
          category: 'cashback',
          description: `B2B Cashback given to ${payer.storeName}`,
          referenceId: txn._id,
          referenceType: 'Transaction',
          allowNegativeBalance: true, // legacy (unmigrated) wallets only
        });
        fundedCashback = funded.amount;
        if (fundedCashback < cashbackAmount) {
          await Transaction.updateOne({ _id: txn._id }, { $set: { cashbackAmount: fundedCashback } }, { session });
          txn.cashbackAmount = fundedCashback;
        }
      }

      // 4. Payer: the funded cashback lands in its earned coins
      if (fundedCashback > 0) {
        await creditWallet({
          session,
          ownerId: payer._id,
          ownerType: 'Vendor',
          ownerZeebacId: payer.zeebacId,
          amount: fundedCashback,
          category: 'cashback',
          description: `B2B Cashback earned from ${recipient.storeName}`,
          referenceId: txn._id,
          referenceType: 'Transaction',
        });
      }

      // 5. Admin fee if any
      if (platformFee > 0) {
        await debitWallet({
          session,
          ownerId: recipient._id,
          ownerType: 'Vendor',
          amount: platformFee,
          category: 'platform_fee',
          description: `Zeebac platform fee on M2M payment from ${payer.storeName}`,
          referenceId: txn._id,
          referenceType: 'Transaction',
        });

        const adminUser = await AdminUser.findOne({ role: { $in: ['super_admin', 'admin'] } }).session(session);
        if (adminUser) {
          await creditWallet({
            session,
            ownerId: adminUser._id,
            ownerType: 'Admin',
            ownerZeebacId: 'ZEEBAC-ADMIN',
            amount: platformFee,
            category: 'platform_fee',
            description: `Platform fee on M2M txn ${txn.transactionId}`,
            referenceId: txn._id,
            referenceType: 'Transaction',
          });
        }
      }

      await Vendor.findByIdAndUpdate(recipient._id, { $inc: { 'stats.totalRevenue': parsedAmount } }, { session });
    });

    if (isDuplicate) {
      return res.status(429).json({
        success: false,
        message: 'Duplicate payment detected within 10 seconds. Please wait before retrying.',
        data: {
          transactionId: txn.transactionId,
          amount: txn.amount,
          status: txn.status,
        },
      });
    }

    // Post-commit push notifications
    sendNotification({
      recipientId: recipient._id,
      recipientType: 'vendor',
      fcmTokens: recipient.fcmTokens || [],
      type: 'payment',
      title: '💰 B2B Payment Received!',
      message: `₹${parsedAmount} received from merchant ${payer.storeName} (${payer.businessType || 'Merchant'}).`,
      icon: 'payments',
      referenceId: txn._id,
      referenceType: 'transaction',
    });

    sendNotification({
      recipientId: payer._id,
      recipientType: 'vendor',
      fcmTokens: payer.fcmTokens || [],
      type: 'cashback',
      title: '✅ B2B Payment Successful!',
      message: `₹${parsedAmount} paid to ${recipient.storeName}. ₹${txn.cashbackAmount} cashback credited to your wallet!`,
      icon: 'verified',
      referenceId: txn._id,
      referenceType: 'transaction',
    });

    const updatedPayerWallet = await Wallet.findOne({ ownerId: payer._id, ownerType: 'Vendor' });

    return res.status(200).json({
      success: true,
      message: 'Merchant payment completed successfully!',
      data: {
        transaction: {
          transactionId: txn.transactionId,
          amount: txn.amount,
          cashbackAmount: txn.cashbackAmount,
          cashbackPercent: txn.cashbackPercent,
          status: txn.status,
          paymentMethod: txn.paymentMethod,
          timestamp: txn.timestamp || txn.createdAt,
        },
        recipient: {
          zeebacId: recipient.zeebacId,
          storeName: recipient.storeName,
          businessType: recipient.businessType || 'Retailer',
        },
        payer: {
          zeebacId: payer.zeebacId,
          storeName: payer.storeName,
          businessType: payer.businessType || 'Retailer',
        },
        orderId: txn.transactionId,
        transactionId: txn.transactionId,
        amountPaid: parsedAmount,
        billAmount: parsedAmount,
        cashbackEarned: txn.cashbackAmount,
        newBalance: updatedPayerWallet?.balance,
        newPayerBalance: updatedPayerWallet?.balance,
      },
    });
  } catch (error) {
    if (error instanceof InsufficientBalanceError) {
      return res.status(400).json({ success: false, message: 'Insufficient wallet balance.' });
    }
    logger.error(`[processMerchantPayment] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message || 'Server Error' });
  } finally {
    session.endSession();
  }
};

/**
 * Create Razorpay Order for Merchant-to-Merchant Payment
 */
export const createMerchantPaymentOrder = async (req, res) => {
  try {
    const { recipientZeebacId, amount } = req.body;
    const parsedAmount = parseFloat(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 1) {
      return res.status(400).json({ success: false, message: 'Invalid amount. Minimum is ₹1.' });
    }

    const recipient = await Vendor.findOne({ zeebacId: recipientZeebacId?.toUpperCase(), status: 'Verified' });
    if (!recipient) {
      return res.status(404).json({ success: false, message: 'Recipient merchant not found or not verified' });
    }

    if (recipient._id.equals(req.user.id)) {
      return res.status(400).json({ success: false, message: 'Cannot make payment to yourself' });
    }

    const options = {
      amount: Math.round(parsedAmount * 100),
      currency: 'INR',
      receipt: `m2m_rcpt_${Date.now()}`,
      notes: {
        type: 'merchant_to_merchant_payment',
        payerVendorId: req.user.id,
        recipientZeebacId: recipient.zeebacId,
      },
    };

    const order = await getRazorpayInstance().orders.create(options);
    return res.status(200).json({
      success: true,
      order: {
        id: order.id,
        amount: order.amount,
        currency: order.currency,
        key: process.env.RAZORPAY_KEY_ID,
      },
      recipient: {
        storeName: recipient.storeName,
        zeebacId: recipient.zeebacId,
        businessType: recipient.businessType,
      },
    });
  } catch (error) {
    logger.error(`[createMerchantPaymentOrder] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

/**
 * Verify Razorpay Payment for Merchant-to-Merchant Payment
 */
export const verifyMerchantPayment = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, recipientZeebacId } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !recipientZeebacId) {
      return res.status(400).json({ success: false, message: 'Missing payment verification fields' });
    }

    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    const verifiedAmount = await fetchVerifiedPaymentAmount(razorpay_payment_id);
    const payer = await Vendor.findById(req.user.id);
    const recipient = await Vendor.findOne({ zeebacId: recipientZeebacId.toUpperCase(), status: 'Verified' });

    if (!recipient) return res.status(404).json({ success: false, message: 'Recipient merchant not found' });
    if (recipient._id.equals(payer._id)) return res.status(400).json({ success: false, message: 'Self payment not permitted' });

    const cashbackRate = recipient.cashbackRate || 2;
    const cashbackAmount = calculateCashback(verifiedAmount, cashbackRate);
    const transactionId = `TX-M2M-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;

    let txn;
    await session.withTransaction(async () => {
      await assertGatewayPaymentNotProcessed(session, razorpay_payment_id);

      const created = await Transaction.create([{
        transactionId,
        type: 'merchant_payment',
        initiatedBy: 'vendor',
        source: 'merchant_payment',
        vendorId: recipient._id,
        vendorZeebacId: recipient.zeebacId,
        vendorName: recipient.storeName,
        vendorPhone: recipient.phone,
        vendorCategory: recipient.category,
        payerVendorId: payer._id,
        payerZeebacId: payer.zeebacId,
        payerStoreName: payer.storeName,
        payerPhone: payer.phone,
        payerBusinessType: payer.businessType || 'Retailer',
        amount: verifiedAmount,
        cashbackPercent: cashbackRate,
        cashbackAmount,
        convenienceFee: 0,
        totalPaid: verifiedAmount,
        paymentMethod: 'UPI',
        status: 'Approved',
        gateway: {
          gatewayName: 'Razorpay',
          gatewayOrderId: razorpay_order_id,
          gatewayPaymentId: razorpay_payment_id,
        },
      }], { session });

      txn = created[0];

      // 1. Recipient receives sales payment
      await creditWallet({
        session,
        ownerId: recipient._id,
        ownerType: 'Vendor',
        ownerZeebacId: recipient.zeebacId,
        amount: verifiedAmount,
        category: 'payment_received',
        description: `B2B Payment received from ${payer.storeName} (Razorpay)`,
        referenceId: txn._id,
        referenceType: 'Transaction',
        gateway: { gatewayName: 'Razorpay', gatewayOrderId: razorpay_order_id, gatewayPaymentId: razorpay_payment_id },
      });

      // 2. Recipient funds cashback from its coins (earned, then purchased) — stops at zero coins.
      const funded = await debitVendorCashbackCoins({
        session,
        vendorId: recipient._id,
        ownerZeebacId: recipient.zeebacId,
        amount: cashbackAmount,
        category: 'cashback',
        description: `B2B Cashback given to ${payer.storeName}`,
        referenceId: txn._id,
        referenceType: 'Transaction',
        allowNegativeBalance: true, // legacy (unmigrated) wallets only
      });
      if (funded.amount < cashbackAmount) {
        await Transaction.updateOne({ _id: txn._id }, { $set: { cashbackAmount: funded.amount } }, { session });
        txn.cashbackAmount = funded.amount;
      }

      // 3. Payer credited with the funded cashback (lands in its earned coins)
      if (funded.amount > 0) {
        await creditWallet({
          session,
          ownerId: payer._id,
          ownerType: 'Vendor',
          ownerZeebacId: payer.zeebacId,
          amount: funded.amount,
          category: 'cashback',
          description: `B2B Cashback earned from ${recipient.storeName}`,
          referenceId: txn._id,
          referenceType: 'Transaction',
        });
      }

      await Vendor.findByIdAndUpdate(recipient._id, { $inc: { 'stats.totalRevenue': verifiedAmount } }, { session });
    });

    const payerWallet = await Wallet.findOne({ ownerId: payer._id, ownerType: 'Vendor' });

    return res.status(200).json({
      success: true,
      message: 'B2B payment verified and cashback credited!',
      data: {
        transaction: txn,
        billAmount: verifiedAmount,
        cashbackEarned: txn.cashbackAmount,
        newBalance: payerWallet?.balance,
      },
    });
  } catch (error) {
    if (error instanceof DuplicatePaymentError) {
      return res.status(409).json({ success: false, message: 'Payment already processed.' });
    }
    logger.error(`[verifyMerchantPayment] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};




// GST report, export, "Mark as Filed" and history live in gst.controller.js;
// re-exported here so existing route imports keep working.
export { getVendorGSTReport, exportVendorGST, fileVendorGST, getVendorGSTFilingHistory } from './gst.controller.js';


// ── Toggle Store Online / Offline Status ──
export const toggleStoreStatus = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const nextStatus = req.body.isStoreOpen !== undefined 
      ? Boolean(req.body.isStoreOpen) 
      : !vendor.isStoreOpen;

    vendor.isStoreOpen = nextStatus;
    await vendor.save();

    try {
      getIO().emit('store:status_change', {
        vendorId: vendor._id,
        isStoreOpen: vendor.isStoreOpen,
        storeName: vendor.storeName,
      });
    } catch (_) {}

    logger.info(`[StoreStatus] Vendor ${vendor.storeName || vendor._id} is now ${vendor.isStoreOpen ? 'ONLINE' : 'OFFLINE'}`);

    return res.status(200).json({
      success: true,
      message: `Store is now ${vendor.isStoreOpen ? 'Online & Open' : 'Offline & Closed'}`,
      data: { isStoreOpen: vendor.isStoreOpen },
    });
  } catch (error) {
    logger.error(`Error in toggleStoreStatus: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error updating store status' });
  }
};

// ─── Update Vendor Payout UPI ID (Points Claim) ───
export const updateVendorUpiId = async (req, res) => {
  try {
    const { upiId } = req.body;
    const cleanUpi = (upiId || '').trim();
    const upiErr = validateUpi(cleanUpi, { required: true });
    if (upiErr) {
      return res.status(400).json({ success: false, code: 'INVALID_DOCUMENT_NUMBER', message: upiErr });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    if (!vendor.bankDetails) vendor.bankDetails = {};
    vendor.bankDetails.upiId = cleanUpi;
    vendor.upiId = cleanUpi;
    await vendor.save();

    const upiState = getVendorPayoutUpi(vendor);
    return res.status(200).json({
      success: true,
      message: upiState.status === 'VERIFIED'
        ? `UPI ID updated to ${cleanUpi}`
        : `UPI ID updated to ${cleanUpi}. Verify it in Bank Details to use it on your Counter QR.`,
      data: { upiId: cleanUpi, upiStatus: upiState.status },
    });
  } catch (error) {
    logger.error(`updateVendorUpiId error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error updating UPI ID' });
  }
};

// ─── Unpaid extra-order charges (dues) ───────────────────────────────────────

// GET /vendor/subscription/dues — unpaid charges, pause state and payment history
export const getVendorOrderDues = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const state = await refreshVendorDuesState(vendorId);
    if (!state) return res.status(404).json({ success: false, message: 'Vendor not found' });
    const [pending, history, wallet] = await Promise.all([
      OrderUsage.find({ vendorId, chargeStatus: 'PENDING', status: 'COUNTED' })
        .sort({ completedAt: 1 })
        .select('orderId orderCode completedAt chargeAmount')
        .lean(),
      WalletTransaction.find({ ownerId: vendorId, category: { $in: ['extra_order_fee', 'extra_order_fee_reversal'] } })
        .sort({ createdAt: -1 })
        .limit(30)
        .select('type category amount description createdAt referenceId')
        .lean(),
      Wallet.findOne({ ownerId: vendorId, ownerType: { $in: ['vendor', 'Vendor'] } }),
    ]);
    const walletBalance = wallet ? getVendorCoinSummary(wallet).withdrawable : 0;
    const { getSalesBalanceForDues } = await import('../utils/orderDues.util.js');
    const salesBalance = await getSalesBalanceForDues(vendorId);
    const payableBalance = Math.round((walletBalance + salesBalance) * 100) / 100;
    res.json({
      success: true,
      data: {
        ...state,
        walletBalance,
        salesBalance,
        payableBalance,
        shortfall: Math.max(0, Math.round((state.pendingAmount - payableBalance) * 100) / 100),
        pending,
        history,
      },
    });
  } catch (error) {
    logger.error(`getVendorOrderDues: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// POST /vendor/subscription/dues/pay — collect unpaid charges from the wallet now
export const payVendorOrderDues = async (req, res) => {
  try {
    // The vendor pressed Pay: wallet first, then their sales money.
    const result = await collectVendorDues(req.user.id, { trigger: 'paid by vendor', useSalesBalance: true });
    const salesNote = result.fromSales > 0 ? ` (₹${result.fromSales} taken from your sales balance)` : '';
    const message =
      result.charged === 0 && result.remaining > 0
        ? `Not enough balance to pay ₹${result.remaining}. Tap "Add money" to pay it by UPI.`
        : result.remaining > 0
        ? `Paid ₹${result.amount}${salesNote}. ₹${result.remaining} is still unpaid — tap "Add money" to pay the rest by UPI.`
        : result.charged > 0
        ? `Paid ₹${result.amount}${salesNote}. All pending charges are cleared.`
        : 'You have no pending charges.';
    res.json({ success: true, message, data: result });
  } catch (error) {
    logger.error(`payVendorOrderDues: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Check a UPI ID against the UPI network ───
// POST /api/vendor/bank-account/lookup-upi   Body: { upiId }
//
// Available to any logged-in vendor (onboarding included, so the ID can be
// checked before the application is approved). Read-only: it never stores the
// result and never marks the UPI ID verified — confirming ownership still
// needs the OTP step (POST /bank-account/verify-upi).
export const lookupVendorUpi = async (req, res) => {
  try {
    const raw = req.body?.upiId;
    const cleanUpi = canonicalUpi(raw);

    const formatErr = validateUpi(cleanUpi, { required: true });
    if (formatErr) {
      return res.status(400).json({ success: false, code: 'UPI_INVALID', message: formatErr });
    }

    const result = await validateUpiWithPsp(cleanUpi);

    if (!result.available) {
      logger.warn(`[lookupVendorUpi] Lookup unavailable for vendor ${req.user.id}: ${result.reason}`);
      // 200, not an error: the UPI ID itself is fine, we just cannot confirm
      // the name right now. The client says exactly that instead of implying
      // the ID is bad or pretending a name came back.
      return res.status(200).json({
        success: true,
        data: {
          upiId: cleanUpi,
          status: 'UNAVAILABLE',
          customerName: null,
          message: 'UPI ID format is valid, but the bank name check is unavailable right now. You can still save it and verify with OTP.',
        },
      });
    }

    if (!result.valid) {
      return res.status(200).json({
        success: true,
        data: {
          upiId: cleanUpi,
          status: 'NOT_FOUND',
          customerName: null,
          message: 'No UPI account is registered against this ID. Please check it and try again.',
        },
      });
    }

    logger.info(`[lookupVendorUpi] Vendor ${req.user.id} resolved UPI ${cleanUpi}`);
    return res.status(200).json({
      success: true,
      data: {
        upiId: cleanUpi,
        status: 'FOUND',
        customerName: result.customerName,
        message: result.customerName
          ? `This UPI ID belongs to ${result.customerName}.`
          : 'This UPI ID is active. The bank did not return a name for it.',
      },
    });
  } catch (error) {
    logger.error(`[lookupVendorUpi] Error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Could not check this UPI ID right now.' });
  }
};
