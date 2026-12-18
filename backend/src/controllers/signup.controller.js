import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import Referral from '../models/Referral.js';
import CashbackRule from '../models/CashbackRule.js';
import { SHOP_TYPE_MIN_RATES } from '../utils/cashback.util.js';
import { verifyOtpOnly } from './auth.controller.js';
import { notifyAdmins, notifyAdminsOfNewUser } from '../utils/adminNotification.js';
import { listActiveCategoryNames } from '../utils/category.util.js';
import { sendTokens } from '../utils/token.utils.js';
import logger from '../utils/logger.js';
import { validatePersonName, validateIndianMobile, validateEmailAddress } from '../utils/documentValidators.js';

// Helper to generate unique Zeebac ID
export const generateZeebacId = async (prefix, Model) => {
  let isUnique = false;
  let newId;
  while (!isUnique) {
    const randomDigits = Math.floor(1000 + Math.random() * 9000);
    newId = `${prefix}${randomDigits}`;
    const exists = await Model.findOne({ zeebacId: newId });
    if (!exists) isUnique = true;
  }
  return newId;
};

// 1. Customer Signup
export const customerSignup = async (req, res) => {
  try {
    const { phone, otp, name, email, referralCode: inputReferralCode } = req.body;

    // 0. Validate referral code BEFORE consuming the OTP, so the user can fix a typo
    const cleanReferralCode = typeof inputReferralCode === 'string' ? inputReferralCode.trim().toUpperCase() : '';
    let referrerDoc = null;
    if (cleanReferralCode) {
      referrerDoc = await User.findOne({ referralCode: cleanReferralCode });
      if (!referrerDoc) {
        logger.warn(`[customerSignup] Invalid referral code provided: ${cleanReferralCode}`);
        return res.status(400).json({
          success: false,
          code: 'INVALID_REFERRAL_CODE',
          message: `Referral code "${cleanReferralCode}" is invalid. Please check the code or continue without one.`,
        });
      }
      if (referrerDoc.phone === phone) {
        return res.status(400).json({ success: false, code: 'INVALID_REFERRAL_CODE', message: 'You cannot use your own referral code.' });
      }
    }

    // 1. Verify OTP
    await verifyOtpOnly(phone, otp, 'signup', 'customer');

    // 2. Check if user already exists
    const existingUser = await User.findOne({ phone });
    if (existingUser) {
      logger.warn(`[customerSignup] Failed: Account already exists for phone ${phone}`);
      return res.status(400).json({ success: false, message: 'Account already exists. Please login.' });
    }

    // 3. Generate IDs
    const zeebacId = await generateZeebacId('ZBC', User);
    
    // Auto-generate referral code (e.g., ZEEBACRAHUL150)
    let firstName = name.split(' ')[0].toUpperCase().replace(/[^A-Z]/g, '');
    if (!firstName) firstName = 'USER';
    
    // Ensure uniqueness of auto-generated referral code
    let generatedReferralCode = `ZEEBAC${firstName}150`;
    let codeIsUnique = false;
    let attempt = 0;
    while (!codeIsUnique) {
      const exists = await User.findOne({ referralCode: generatedReferralCode });
      if (!exists) {
        codeIsUnique = true;
      } else {
        attempt++;
        generatedReferralCode = `ZEEBAC${firstName}${attempt}150`;
      }
    }

    // 3.5 Referrer already validated above
    const referredBy = referrerDoc ? referrerDoc._id : null;

    // 4. Create User
    const profileImage = req.file?.url || (req.file?.filename?.startsWith('http') ? req.file.filename : undefined);

    const user = await User.create({
      zeebacId,
      name,
      phone,
      email,
      profileImage,
      referralCode: generatedReferralCode,
      referredBy
    });

    // 4.5 Create Referral Document if referred
    if (referrerDoc) {
      await Referral.create({
        referrerId: referrerDoc._id,
        referrerCode: cleanReferralCode,
        referrerName: referrerDoc.name,
        referredUserId: user._id,
        referredPhone: user.phone,
        status: 'Signed Up'
      });
      logger.info(`[customerSignup] Referral created for ${user.phone} by ${referrerDoc.phone}`);
    }

    // 5. Generate tokens
    const tokens = sendTokens(res, user);
    user.refreshToken = tokens.refreshToken;
    await user.save();

    logger.info(`[customerSignup] Success: User created with ID ${user._id}`);

    notifyAdminsOfNewUser(user).catch((e) =>
      logger.error(`notifyAdmins (customer signup) failed: ${e.message}`)
    );
    res.status(201).json({
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        _id: user._id,
        name: user.name,
        phone: user.phone,
        zeebacId: user.zeebacId,
        role: user.role,
        referralCode: user.referralCode
      }
    });

  } catch (error) {
    logger.error(`[customerSignup] Error: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// 2. Vendor Registration — Step 1 of the onboarding wizard.
// Creates a minimal DRAFT Vendor doc (name/phone/email only) and issues tokens
// immediately so Steps 2-4 can be saved incrementally via authenticated
// /api/vendor/application/* endpoints. Replaces the old one-shot vendorSignup.
// The applicationStatus enum carries both casings ('DRAFT' and 'Draft') for
// historical reasons, so never compare against one spelling by hand.
const isDraftApplication = (status) => String(status || '').trim().toUpperCase() === 'DRAFT';

// One shape for the vendor object returned by both the create and the resume
// branch, so the app cannot tell them apart by what is missing.
const vendorAuthPayload = (vendor) => ({
  _id: vendor._id,
  ownerName: vendor.ownerName,
  phone: vendor.phone,
  email: vendor.email,
  zeebacId: vendor.zeebacId,
  role: vendor.role,
  status: vendor.status,
  applicationStatus: vendor.applicationStatus,
  businessType: vendor.businessType,
  retailerSubtype: vendor.retailerSubtype,
  shopType: vendor.shopType,
  consent: {
    acceptedAt: vendor.consent?.acceptedAt || null,
    version: vendor.consent?.version || null,
  },
});

export const vendorRegister = async (req, res) => {
  try {
    const { phone, otp, name, email, businessType, retailerSubtype, shopType } = req.body;

    // Owner name must read like a name: no digits, no symbols. Mirrors the
    // wizard's own checks so a direct API call can't bypass them.
    const nameErr = validatePersonName(name, { required: true, label: 'Full name' });
    if (nameErr) {
      return res.status(400).json({ success: false, code: 'INVALID_FIELD', field: 'name', message: nameErr });
    }
    const phoneErr = validateIndianMobile(phone, { required: true });
    if (phoneErr) {
      return res.status(400).json({ success: false, code: 'INVALID_FIELD', field: 'phone', message: phoneErr });
    }
    const emailErr = validateEmailAddress(email, { label: 'Email address' });
    if (emailErr) {
      return res.status(400).json({ success: false, code: 'INVALID_FIELD', field: 'email', message: emailErr });
    }

    const ALLOWED_BUSINESS_TYPES = ['Manufacturer', 'Wholesaler', 'Retailer'];
    const ALLOWED_RETAILER_SUBTYPES = ['independent_store', 'chain_brand'];

    let normalizedBusinessType = null;
    if (businessType) {
      const match = ALLOWED_BUSINESS_TYPES.find(t => t.toLowerCase() === String(businessType).trim().toLowerCase());
      if (!match) {
        return res.status(400).json({
          success: false,
          message: `Invalid business type: ${businessType}. Must be one of: ${ALLOWED_BUSINESS_TYPES.join(', ')}`,
        });
      }
      normalizedBusinessType = match;
    }

    let normalizedRetailerSubtype = null;
    let normalizedShopType = shopType || null;

    if (normalizedBusinessType === 'Retailer') {
      const candidate = retailerSubtype || (shopType === 'Chain & Brand' ? 'chain_brand' : 'independent_store');
      const normCandidate = candidate ? String(candidate).trim().toLowerCase().replace(/[\s&]+/g, '_') : 'independent_store';
      if (!ALLOWED_RETAILER_SUBTYPES.includes(normCandidate)) {
        return res.status(400).json({
          success: false,
          message: `Invalid retailer subtype: ${retailerSubtype}. Must be one of: independent_store, chain_brand`,
        });
      }
      normalizedRetailerSubtype = normCandidate;
      normalizedShopType = normCandidate === 'chain_brand' ? 'Chain & Brand' : 'Independent Store';
    } else if (normalizedBusinessType) {
      normalizedRetailerSubtype = null;
      if (!normalizedShopType) normalizedShopType = 'Independent Store';
    }

    // 1. Verify OTP
    await verifyOtpOnly(phone, otp, 'signup', 'vendor');

    // 2. One mobile number = one account -- but an abandoned signup must not
    // lock the merchant out of their own number. A DRAFT is an account that
    // exists only because the wizard was never finished: there is nothing to
    // protect and nothing to duplicate, so the right answer is to hand it
    // back, not to refuse. The OTP above already proved they own the number,
    // which is the same proof vendorLogin asks for, so resuming here is no
    // weaker than logging in.
    const existingVendor = await Vendor.findOne({ phone });
    if (existingVendor) {
      if (existingVendor.status === 'Suspended') {
        logger.warn(`[vendorRegister] Blocked: suspended vendor ${existingVendor.zeebacId} re-registering`);
        return res.status(403).json({
          success: false,
          code: 'VENDOR_SUSPENDED',
          message: 'This mobile number belongs to a suspended merchant account. Please contact support.',
        });
      }

      if (isDraftApplication(existingVendor.applicationStatus)) {
        // Re-apply whatever they just typed on the signup screen. Only fields
        // actually supplied are written, so a resume can never blank out
        // details a half-finished draft already holds.
        existingVendor.ownerName = name.trim();
        if (email) existingVendor.email = email;
        if (normalizedBusinessType) existingVendor.businessType = normalizedBusinessType;
        if (normalizedRetailerSubtype !== null) existingVendor.retailerSubtype = normalizedRetailerSubtype;
        if (normalizedShopType) existingVendor.shopType = normalizedShopType;
        if (!existingVendor.consent?.acceptedAt) {
          existingVendor.consent = { acceptedAt: new Date(), version: req.body?.consentVersion || null };
        }

        const resumeTokens = sendTokens(res, existingVendor);
        existingVendor.refreshToken = resumeTokens.refreshToken;
        await existingVendor.save({ validateModifiedOnly: true });

        logger.info(`[vendorRegister] Resumed DRAFT application ${existingVendor.zeebacId} for phone ${phone}`);

        // Deliberately no notifyAdmins here: the admins were already told when
        // this draft was first created. Pinging them again on every resume
        // would bury the applications that actually need a decision.
        return res.status(200).json({
          success: true,
          resumed: true,
          accessToken: resumeTokens.accessToken,
          refreshToken: resumeTokens.refreshToken,
          vendor: vendorAuthPayload(existingVendor),
        });
      }

      // Past DRAFT the account is real and must not be overwritten. Say which
      // stage it is at and let the app route them, instead of the old dead-end
      // 400 that told them to log in without offering any way to do so.
      logger.warn(`[vendorRegister] Rejected: vendor ${existingVendor.zeebacId} already at ${existingVendor.applicationStatus}`);
      return res.status(409).json({
        success: false,
        code: 'VENDOR_EXISTS',
        applicationStatus: existingVendor.applicationStatus,
        message: 'A merchant account already exists for this mobile number. Please log in to continue.',
      });
    }

    // 3. Generate Zeebac ID
    const zeebacId = await generateZeebacId('ZBV', Vendor);

    // 4. Create the DRAFT application
    const vendor = await Vendor.create({
      zeebacId,
      ownerName: name.trim(),
      phone,
      email,
      businessType: normalizedBusinessType,
      retailerSubtype: normalizedRetailerSubtype,
      shopType: normalizedShopType,
      applicationStatus: 'DRAFT',
      // Terms & privacy are accepted on this signup screen. Recording it here
      // is what stops the consent gate reappearing at every later login.
      consent: { acceptedAt: new Date(), version: req.body?.consentVersion || null },
    });

    // 5. Issue tokens so the wizard can continue as an authenticated vendor
    const tokens = sendTokens(res, vendor);
    vendor.refreshToken = tokens.refreshToken;
    await vendor.save();

    logger.info(`[vendorRegister] Success: Vendor account created with ID ${vendor._id}`);

    // Tell the admins a new merchant signed up. notifyAdmins was imported here
    // but never called, so a brand-new vendor account raised nothing at all --
    // admins only heard about it later, if and when the onboarding wizard was
    // finished and submitApplication fired. Not awaited: a notification problem
    // must never fail the registration that has already been written.
    notifyAdmins(
      'VENDOR_KYC',
      'Merchant Signup Started',
      `${vendor.ownerName} (${vendor.phone}) created a merchant account${vendor.businessType ? ` as a ${vendor.businessType}` : ''}. Onboarding is not finished yet, so store details and documents are still blank -- no action needed until they submit.`,
      { referenceId: vendor._id, referenceType: 'vendor', url: `/admin/vendors/${vendor._id}` }
    ).catch((e) => logger.error(`notifyAdmins (vendor register) failed: ${e.message}`));

    res.status(201).json({
      success: true,
      resumed: false,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      vendor: vendorAuthPayload(vendor),
    });
  } catch (error) {
    logger.error(`[vendorRegister] Error: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// 3. Business categories for the vendor onboarding dropdown.
//
// Read straight from the admin-managed Category collection. This used to merge
// a hardcoded SEED_CATEGORIES array with Vendor.distinct('category'), which
// meant no one could add or retire a category without a deploy, and every
// casing or spacing variant a vendor saved became a new permanent entry.
export const getVendorCategories = async (req, res) => {
  try {
    const names = await listActiveCategoryNames();
    res.status(200).json({ success: true, data: names });
  } catch (error) {
    logger.error(`[getVendorCategories] Error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// 4. Public cashback rules for vendor onboarding — returns active rules & min rates
export const getPublicCashbackRules = async (req, res) => {
  try {
    const rules = await CashbackRule.find({ isActive: true }).sort({ priority: -1, createdAt: -1 });
    const independentRule = rules.find(r => r.shopType === 'Independent Store');
    const chainRule = rules.find(r => r.shopType === 'Chain & Brand');

    const minRates = {
      'Independent Store': independentRule ? independentRule.minCashback : (SHOP_TYPE_MIN_RATES['Independent Store'] ?? 2),
      'Chain & Brand': chainRule ? chainRule.minCashback : (SHOP_TYPE_MIN_RATES['Chain & Brand'] ?? 5),
    };

    res.status(200).json({
      success: true,
      data: {
        rules,
        minRates,
      },
    });
  } catch (error) {
    logger.error(`[getPublicCashbackRules] Error: ${error.message}`);
    res.status(200).json({
      success: true,
      data: {
        rules: [],
        minRates: SHOP_TYPE_MIN_RATES,
      },
    });
  }
};
