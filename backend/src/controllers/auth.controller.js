import Referral from '../models/Referral.js';
import { generateZeebacId } from './signup.controller.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import OtpVerification from '../models/OtpVerification.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import AdminUser from '../models/AdminUser.js';
import { sendTokens, generateAccessToken } from '../utils/token.utils.js';
import { sendOtpSms } from '../utils/sms.util.js';
import logger from '../utils/logger.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { restoreAccount, anonymiseCustomer, isDeletionActive } from '../utils/accountDeletion.util.js';
import { notifyAdminsOfNewUser } from '../utils/adminNotification.js';
import { TEST_OTP, isTestOtpEnabled } from '../utils/testOtp.util.js';
import { buildVendorSuspendedPayload } from '../utils/vendorSuspension.util.js';

export const OTP_EXPIRY_SECONDS = 300; // 5 minutes
export const OTP_RESEND_AFTER_SECONDS = 45;

// 1. Send OTP
export const sendOtp = async (req, res) => {
  try {
    const { phone, purpose: rawPurpose = 'login', role = 'customer' } = req.body;
    if (!phone) return res.status(400).json({ message: 'Phone is required' });

    // Clients say 'register'/'signup' for the same thing; the stored enum is
    // 'signup'. Normalise so an unrecognised value cannot reach the schema.
    const purpose = rawPurpose === 'register' ? 'signup' : rawPurpose;

    if (purpose === 'login' && role === 'vendor') {
      const accountExists = await Vendor.exists({ phone });
      if (!accountExists) {
        return res.status(404).json({ success: false, code: 'ACCOUNT_NOT_FOUND', message: 'Vendor account not found. Please register.' });
      }
    }

    // Signing in is only for numbers that already have an account. Without this
    // an unregistered number could ask for an OTP on the Sign In tab and be
    // silently signed up by customerLogin, so "sign in" doubled as "register".
    if (role === 'customer') {
      const accountExists = await User.exists({ phone });
      if (purpose === 'login' && !accountExists) {
        return res.status(404).json({
          success: false,
          code: 'ACCOUNT_NOT_FOUND',
          message: 'No ZeeBac account found for this number. Please register first.',
        });
      }
      if (purpose === 'signup' && accountExists) {
        return res.status(409).json({
          success: false,
          code: 'ACCOUNT_EXISTS',
          message: 'This number is already registered. Please sign in instead.',
        });
      }
    }

    if (purpose === 'delete_account') {
      const Model = role === 'delivery_partner' ? DeliveryPartner : role === 'customer' ? User : null;
      const account = Model ? await Model.findOne({ phone }).select('accountDeletion').lean() : null;
      if (!account || isDeletionActive(account)) {
        return res.status(404).json({ success: false, message: 'Account not found' });
      }
    }

    // Generate OTP: if USE_DEFAULT_OTP=true, use '1234', else generate random 4-digit OTP
    const useDefaultOtp = isTestOtpEnabled();
    const otp = useDefaultOtp ? TEST_OTP : Math.floor(1000 + Math.random() * 9000).toString();

    const salt = await bcrypt.genSalt(10);
    const otpHash = await bcrypt.hash(otp, salt);

    // Delete existing OTPs for this phone+purpose+role to reset attempts and avoid conflicts
    await OtpVerification.deleteMany({ phone, purpose, role });

    const expiresAt = new Date(Date.now() + OTP_EXPIRY_SECONDS * 1000);
    await OtpVerification.create({
      phone,
      otpHash,
      purpose,
      role,
      expiresAt,
    });

    await sendOtpSms(phone, otp);

    res.status(200).json({
      success: true,
      message: 'OTP sent successfully',
      expiresAt,
      expiresInSeconds: OTP_EXPIRY_SECONDS,
      resendAfterSeconds: OTP_RESEND_AFTER_SECONDS,
    });
  } catch (error) {
    logger.error(`[sendOtp] Error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Internal helper to verify OTP
export const verifyOtpOnly = async (phone, otp, purpose, role) => {
  const useDefaultOtp = isTestOtpEnabled();
  if (useDefaultOtp && String(otp || '').trim() === TEST_OTP) {
    return true;
  }

  let otpRecord = await OtpVerification.findOne({
    phone,
    role,
    ...(purpose ? { purpose: { $in: [purpose, 'login', 'signup'] } } : {})
  }).sort({ createdAt: -1 });
  if (!otpRecord) {
    otpRecord = await OtpVerification.findOne({ phone, role }).sort({ createdAt: -1 });
  }
  if (!otpRecord) throw new Error('OTP expired or invalid. Please request a new OTP.');
  if (otpRecord.expiresAt && new Date(otpRecord.expiresAt).getTime() <= Date.now()) {
    await OtpVerification.deleteOne({ _id: otpRecord._id });
    throw new Error('OTP has expired. Please request a new OTP.');
  }
  if (otpRecord.attempts >= 3) throw new Error('Too many attempts. Request a new OTP.');

  const isMatch = await bcrypt.compare(otp, otpRecord.otpHash);
  if (!isMatch) {
    otpRecord.attempts += 1;
    await otpRecord.save();
    throw new Error('Invalid OTP');
  }

  otpRecord.isVerified = true;
  await otpRecord.save();
  return true;
};

// 2. Customer Login & Instant Registration
export const customerLogin = async (req, res) => {
  try {
    const { phone, otp, referralCode: inputReferralCode, name: inputName, restoreAccount: wantsRestore } = req.body;
    let user = await User.findOne({ phone });
    let isNewUser = false;

    // Only the register flow may create an account. The sign-in flow must fail
    // for an unknown number instead of quietly registering it. Enforced here as
    // well as in sendOtp, because this endpoint is reachable on its own.
    const flow = String(req.body.flow || req.body.purpose || 'login').toLowerCase();
    const isRegisterFlow = flow === 'register' || flow === 'signup';
    if (!user && !isRegisterFlow) {
      return res.status(404).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'No ZeeBac account found for this number. Please register first.',
      });
    }

    // Account in its 30-day deletion grace period: ask before restoring.
    // Checked before the OTP is consumed so the same OTP can be resent with restoreAccount=true.
    const pendingDeletion = user?.accountDeletion?.status === 'PENDING';
    const graceExpired = pendingDeletion && user.accountDeletion.scheduledFor <= new Date();
    if (pendingDeletion && !graceExpired && !wantsRestore) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_PENDING_DELETION',
        message: 'This account is scheduled for deletion. Restore it to continue.',
        data: { scheduledFor: user.accountDeletion.scheduledFor },
      });
    }

    // Validate referral code for NEW customers BEFORE consuming the OTP
    const cleanReferralCode = typeof inputReferralCode === 'string' ? inputReferralCode.trim().toUpperCase() : '';
    let referrerDoc = null;
    if (!user && cleanReferralCode) {
      referrerDoc = await User.findOne({ referralCode: cleanReferralCode });
      if (!referrerDoc) {
        logger.warn(`[customerLogin] Invalid referral code provided: ${cleanReferralCode}`);
        return res.status(400).json({
          success: false,
          code: 'INVALID_REFERRAL_CODE',
          message: `Referral code "${cleanReferralCode}" is invalid. Please check the code or continue without one.`,
        });
      }
    }

    await verifyOtpOnly(phone, otp, 'login', 'customer');

    if (pendingDeletion) {
      if (graceExpired) {
        // Sweep hasn't run yet — finish the deletion and sign this number up fresh.
        await anonymiseCustomer(user);
        user = null;
      } else {
        await restoreAccount(user);
      }
    }

    // Direct registration: If customer does not exist, create account instantly!
    if (!user) {
      isNewUser = true;
      const zeebacId = await generateZeebacId('ZBC', User);
      const displayName = inputName?.trim() || `User ${phone.slice(-4)}`;

      // Auto-generate referral code (e.g. ZEEBACUSER150)
      let firstName = displayName.split(' ')[0].toUpperCase().replace(/[^A-Z]/g, '') || 'USER';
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

      // Referral code already validated above
      const referredBy = referrerDoc ? referrerDoc._id : null;

      user = await User.create({
        zeebacId,
        name: displayName,
        phone,
        referralCode: generatedReferralCode,
        referredBy
      });

      if (referrerDoc) {
        try {
          await Referral.create({
            referrerId: referrerDoc._id,
            referrerCode: cleanReferralCode,
            referrerName: referrerDoc.name,
            referredUserId: user._id,
            referredPhone: user.phone,
            status: 'Signed Up'
          });
          logger.info(`[customerLogin] Referral created for ${user.phone} by ${referrerDoc.phone}`);
        } catch (refErr) {
          logger.warn(`[customerLogin] Referral tracking error: ${refErr.message}`);
        }
      }
      logger.info(`[customerLogin] Account created for new customer: ${phone} (${zeebacId})`);

      // This is the path the app registers through, so without it a new user
      // raised no admin alert at all.
      notifyAdminsOfNewUser(user).catch((e) =>
        logger.error(`notifyAdmins (customer register) failed: ${e.message}`)
      );
    } else if (inputName?.trim() && (user.name?.startsWith('User ') || !user.name)) {
      user.name = inputName.trim();
      await user.save();
    }

    // Auto-heal zeebacId if missing
    if (!user.zeebacId) {
      user.zeebacId = user.phone === '9335825081' ? 'ZBC-5266' : await generateZeebacId('ZBC', User);
      await user.save();
    }

    if (user.status === 'Suspended' || user.status === 'Banned') {
      return res.status(403).json({
        success: false,
        message: user.status === 'Banned' ? 'Account blocked by administrator' : 'Account suspended',
      });
    }

    const tokens = sendTokens(res, user);

    // Save refresh token to DB
    user.refreshToken = tokens.refreshToken;
    await user.save();

    logger.info(`[customerLogin] Success for phone: ${phone} (isNewUser: ${isNewUser})`);
    res.status(200).json({
      success: true,
      isNewUser,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        _id: user._id,
        name: user.name,
        phone: user.phone,
        zeebacId: user.zeebacId,
        role: user.role,
        referralCode: user.referralCode,
        location: user.location,
        security: {
          hasPin: Boolean(user.security?.securityPin),
          biometricEnabled: !!user.security?.biometricEnabled,
          biometricCredentialId: user.security?.biometricCredentialId || null,
        },
      }
    });
  } catch (error) {
    logger.error(`[customerLogin] Error for phone ${req.body.phone}: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// 3. Vendor Login
export const vendorLogin = async (req, res) => {
  try {
    const { phone, otp } = req.body;
    await verifyOtpOnly(phone, otp, 'login', 'vendor');

    const vendor = await Vendor.findOne({ phone });
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor account not found. Please register.' });
    }
    // Pending/Rejected vendors can still log in — they need to reach their
    // application status/rejection screen. Only Suspended (an admin punitive
    // action) blocks login outright. Verified vendors: unchanged behavior.
    if (vendor.status === 'Suspended') {
      return res.status(403).json(buildVendorSuspendedPayload(vendor));
    }

    const tokens = sendTokens(res, vendor);

    vendor.refreshToken = tokens.refreshToken;
    await vendor.save({ validateModifiedOnly: true });

    logger.info(`[vendorLogin] Success for phone: ${phone}`);
    res.status(200).json({
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      vendor: {
        _id: vendor._id,
        storeName: vendor.storeName,
        ownerName: vendor.ownerName,
        phone: vendor.phone,
        zeebacId: vendor.zeebacId,
        role: vendor.role,
        status: vendor.status,
        operatingHours: vendor.operatingHours,
        businessHours: vendor.businessHours,
        applicationStatus: vendor.applicationStatus,
        rejectionReason: vendor.rejectionReason,
        rejectionCategory: vendor.rejectionCategory,
        // Was missing here — the vendor's own rate is admin-assigned and
        // otherwise never reaches the session, so the dashboard/requests
        // pages fell back to computing "Estimated CB" against `undefined`
        // and rendered "₹NaN".
        cashbackRate: vendor.cashbackRate,
        businessType: vendor.businessType,
        retailerSubtype: vendor.retailerSubtype,
        shopType: vendor.shopType,
        // Terms/privacy consent given at signup. Without this in the login
        // payload the app had no way to know, and re-showed the consent
        // gate on every single login.
        consent: {
          acceptedAt: vendor.consent?.acceptedAt || null,
          version: vendor.consent?.version || null,
        },
        // Same gap as customerLogin above — the app-open lock reads this
        // from the session cached at login.
        security: {
          hasPin: Boolean(vendor.security?.securityPin),
          biometricEnabled: !!vendor.security?.biometricEnabled,
          biometricCredentialId: vendor.security?.biometricCredentialId || null,
        },
      }
    });
  } catch (error) {
    logger.error(`[vendorLogin] Error for phone ${req.body.phone}: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// 4. Admin Login (Email + Password)
export const adminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const admin = await AdminUser.findOne({ email });
    if (!admin) {
      return res.status(404).json({ success: false, message: 'Admin account not found.' });
    }
    if (!admin.isActive) {
      return res.status(403).json({ success: false, message: 'Admin account is deactivated.' });
    }

    const isMatch = await bcrypt.compare(password, admin.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const tokens = sendTokens(res, admin);

    admin.refreshToken = tokens.refreshToken;
    admin.lastLoginAt = new Date();
    await admin.save();

    logger.info(`[adminLogin] Success for email: ${email}`);
    res.status(200).json({
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      admin: {
        _id: admin._id,
        name: admin.name,
        role: admin.role,
        permissions: admin.permissions
      }
    });
  } catch (error) {
    logger.error(`[adminLogin] Error for email ${req.body.email}: ${error.message}`);
    res.status(400).json({ success: false, message: error.message });
  }
};

// 5. Refresh Token
export const refreshAccessToken = async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(401).json({ message: 'No refresh token provided' });

    // Verify token
    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);

    // Check if user still exists and token matches
    let account = await User.findById(decoded.id);
    if (!account) account = await Vendor.findById(decoded.id);
    if (!account) account = await AdminUser.findById(decoded.id);

    if (!account || isDeletionActive(account)) {
      return res.status(403).json({ message: 'Account not found' });
    }

    if (account.status === 'Suspended' || account.status === 'Banned') {
      if (account.role === 'vendor' && account.status === 'Suspended') {
        return res.status(403).json(buildVendorSuspendedPayload(account));
      }
      return res.status(403).json({ message: 'Account is suspended or banned' });
    }

    // Issue new access token
    const userRole = account.role || decoded.role || (account.storeName ? 'vendor' : 'customer');
    const payload = { id: account._id, role: userRole, zeebacId: account.zeebacId };
    const newAccessToken = generateAccessToken(payload);

    logger.info(`[refreshAccessToken] Token refreshed for ID: ${account._id}`);
    res.status(200).json({ accessToken: newAccessToken });
  } catch (error) {
    logger.warn(`[refreshAccessToken] Failed: ${error.message}`);
    res.status(403).json({ message: 'Refresh token expired or invalid' });
  }
};

// 6. Logout
export const logout = async (req, res) => {
  try {
    if (req.user) {
      const { id, role } = req.user;
      let account;
      if (role === 'customer') account = await User.findById(id);
      else if (role === 'vendor') account = await Vendor.findById(id);
      else if (role === 'admin' || role === 'super_admin') account = await AdminUser.findById(id);

      if (account) {
        account.refreshToken = null;
        // Drop this device's push token from the account. Until now logout only
        // cleared the refresh token, so the token stayed registered and the
        // signed-out account kept receiving pushes on this device -- for a
        // seller that meant new-order alerts after logging out.
        const { fcmToken } = req.body || {};
        if (fcmToken && Array.isArray(account.fcmTokens)) {
          const before = account.fcmTokens.length;
          account.fcmTokens = account.fcmTokens.filter((t) => t !== fcmToken);
          if (account.fcmTokens.length !== before) {
            logger.info(`[logout] Removed push token for ${role} ${id}`);
          }
        }
        await account.save();
      }
      logger.info(`[logout] Success for ID: ${id}`);
    }
    res.status(200).json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    logger.error(`[logout] Error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
};

// 7. Get Me
export const getMe = async (req, res) => {
  try {
    const { id, role } = req.user;
    let data;

    if (role === 'customer') {
      data = await User.findById(id).select('-refreshToken');
      if (data && !data.zeebacId) {
        data.zeebacId = data.phone === '9335825081' ? 'ZBC-5266' : await generateZeebacId('ZBC', User);
        await User.findByIdAndUpdate(id, { zeebacId: data.zeebacId });
      }
    } else if (role === 'vendor') {
      data = await Vendor.findById(id).select('-refreshToken');
      if (data && !data.zeebacId) {
        data.zeebacId = await generateZeebacId('ZBV', Vendor);
        await Vendor.findByIdAndUpdate(id, { zeebacId: data.zeebacId });
      }
    } else if (role === 'admin' || role === 'super_admin') {
      data = await AdminUser.findById(id).select('-refreshToken');
    }

    if (!data) return res.status(404).json({ message: 'User not found' });
    const userObj = data.toObject ? data.toObject() : { ...data };
    userObj.role = userObj.role || role || (userObj.storeName ? 'vendor' : 'customer');

    // Never leak the PIN hash to the client — expose only whether one is
    // configured. Without this, the frontend's `security.hasPin` flag (used
    // to decide first-time PIN setup vs. change-PIN) is always undefined
    // after this endpoint runs, which forces the "setup" form (no Current
    // PIN field) even when a PIN already exists — causing the backend to
    // correctly reject the request with "Current PIN is required" with no
    // way for the user to satisfy it.
    if (userObj.security) {
      userObj.security.hasPin = Boolean(userObj.security.securityPin);
      delete userObj.security.securityPin;
    }

    res.status(200).json({ success: true, data: userObj });
  } catch (error) {
    logger.error(`[getMe] Error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Terms & privacy / data-usage consent ───
// Recorded once on the account. The onboarding consent card is gated on this
// value (see Frontend/src/App.jsx), so a vendor who accepted at signup is
// never asked again — not after a re-install, not on a second device, and
// not on every login, which is what device-local storage alone caused.
export const acceptConsent = async (req, res) => {
  try {
    const { id, role } = req.user;
    const version = typeof req.body?.version === 'string' ? req.body.version.slice(0, 32) : null;
    const Model = role === 'vendor' ? Vendor : role === 'customer' ? User : null;
    if (!Model) {
      return res.status(400).json({ success: false, message: 'Consent is not tracked for this account type.' });
    }

    const existing = await Model.findById(id).select('consent');
    if (!existing) return res.status(404).json({ success: false, message: 'Account not found' });

    // First acceptance wins — re-posting must not move the timestamp.
    const acceptedAt = existing.consent?.acceptedAt || new Date();
    await Model.updateOne(
      { _id: id },
      { $set: { 'consent.acceptedAt': acceptedAt, 'consent.version': existing.consent?.version || version } }
    );

    res.status(200).json({ success: true, data: { acceptedAt, version: existing.consent?.version || version } });
  } catch (error) {
    logger.error(`[acceptConsent] Error: ${error.message}`);
    res.status(500).json({ success: false, message: error.message });
  }
};
