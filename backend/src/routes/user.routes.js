import express from 'express';
import { 
  getUserProfile, 
  updateUserLocation, 
  sendUserBankOtp,
  updateLinkedAccount,
  lookupVendorById, 
  searchVendors,
  getCategories,
  getVendorsByCategory,
  toggleFavoriteVendor,
  getFavoriteVendors,
  toggleFavoriteProduct,
  getFavoriteProducts,
  getMyWallet,
  getMyTransactions,
  updateUserProfile,
  uploadProfilePhoto,
  removeProfilePhoto,
  getMyCashbackRequests,
  getCashbackRequestById,
  getVendorProducts,
  getProductDetail,
  getNearbyVendors,
  getRecentVendors,
  requestWithdrawal,
  getUserWithdrawals,
  getRewardData,
  claimScratchCard,
  getMyQrToken,
  setupSecurityPin,
  toggleBiometricSecurity,
  verifySecurityPin,
  createUserWalletOrder,
  verifyUserWalletPayment,
  getWalletDynamicUpiQr,
    claimWalletUpiPayment,
  getSavedAddresses,
  addSavedAddress,
  updateSavedAddress,
  deleteSavedAddress,
  setDefaultAddress,
  getCustomerBills
} from '../controllers/user.controller.js';
import { saveUserFcmToken } from '../controllers/notification.controller.js';
import { getVendorMedia, getVendorPromotions } from '../controllers/storefront.controller.js';
import { getVendorReviews, createReview, deleteReview } from '../controllers/review.controller.js';
import { getProductReviews } from '../controllers/productReview.controller.js';
import { getMyReferrals } from '../controllers/referral.controller.js';
import { getRechargePlans, processMobileRecharge, getMyRecharges } from '../controllers/recharge.controller.js';
import { protect, requireRole } from '../middlewares/auth.middleware.js';
import { otpLimiter, pinLimiter } from '../middlewares/rateLimit.middleware.js';
import { upload } from '../middlewares/multer.middleware.js';
import { getCustomerDeletionStatus, deleteCustomerAccount } from '../controllers/accountDeletion.controller.js';
import { getMyBnplInterest, registerBnplInterest } from '../controllers/bnpl.controller.js';

const router = express.Router();

// All customer routes require login + customer role
router.use(protect);
router.use(requireRole('customer'));

// Profile & Bank Linking
router.get('/me', getUserProfile);
router.get('/me/deletion-eligibility', getCustomerDeletionStatus);
router.delete('/me', otpLimiter, deleteCustomerAccount);
router.post('/bank-account/send-otp', otpLimiter, sendUserBankOtp);
router.put('/me/linked-account', updateLinkedAccount);

// Mobile Recharge (Wallet Balance)
router.get('/recharge/plans', getRechargePlans);
router.post('/recharge/process', processMobileRecharge);
router.get('/recharge/history', getMyRecharges);

// Location
router.put('/location', updateUserLocation);

// Vendors & Discovery (Phase 4C + 4E)
router.get('/vendors/nearby', getNearbyVendors);
router.get('/recent-vendors', getRecentVendors);
router.get('/vendors/search', searchVendors);
router.get('/vendors/categories', getCategories);
router.get('/vendors/category/:name', getVendorsByCategory);
router.post('/favorites/:vendorId', toggleFavoriteVendor);
router.get('/favorites', getFavoriteVendors);
router.post('/favorite-products/:productId', toggleFavoriteProduct);
router.get('/favorite-products', getFavoriteProducts);
router.get('/vendors/:vendorId/products', getVendorProducts);
router.get('/products/:productId', getProductDetail);
router.get('/products/:productId/reviews', getProductReviews);

// Reviews (Phase 7)
router.get('/vendors/:vendorId/reviews', getVendorReviews);
router.post('/vendors/:vendorId/reviews', createReview);
router.delete('/vendors/:vendorId/reviews', deleteReview);

// Profile (Phase 4E)
router.put('/me', updateUserProfile);
router.post('/profile/photo', upload.single('profilePhoto'), uploadProfilePhoto);
router.delete('/profile/photo', removeProfilePhoto);

router.get('/vendors/:vendorId/media', getVendorMedia);
router.get('/vendors/:vendorId/promotions', getVendorPromotions);
// Vendor Lookup (for QR Scan / Manual Search)
router.get('/vendors/:query', lookupVendorById);

// Paying a store directly from the app (cash claim, Razorpay, wallet) was removed:
// cashback is earned on orders and store bills only. Older app builds still call
// these, so they get a clear answer instead of a 404.
const directPayRemoved = (req, res) =>
  res.status(410).json({
    success: false,
    code: 'DIRECT_PAY_REMOVED',
    message: 'Paying a store directly is no longer available. Please order from the store page.',
  });
router.post('/transactions', directPayRemoved);
router.post('/transactions/razorpay/order', directPayRemoved);
router.post('/transactions/razorpay/verify', directPayRemoved);
router.post('/pay-via-wallet', directPayRemoved);

// Wallet & Passbook (Phase 4D)
router.get('/wallet', getMyWallet);
router.get('/transactions', getMyTransactions);
router.get('/bills', getCustomerBills);
router.get('/pos-bills', getCustomerBills);
router.post('/wallet/withdraw', requestWithdrawal);
router.get('/wallet/withdrawals', getUserWithdrawals);
router.post('/wallet/create-order', createUserWalletOrder);
router.post('/wallet/verify-payment', verifyUserWalletPayment);
router.post('/wallet/dynamic-qr', getWalletDynamicUpiQr);
router.post('/wallet/claim-upi-utr', claimWalletUpiPayment);


// Saved Delivery Addresses (Zomato-style step-by-step address management)
router.get('/addresses', getSavedAddresses);
router.post('/addresses', addSavedAddress);
router.put('/addresses/:id', updateSavedAddress);
router.delete('/addresses/:id', deleteSavedAddress);
router.put('/addresses/:id/default', setDefaultAddress);

// Biometric & PIN Security
router.post('/security/setup-pin', pinLimiter, setupSecurityPin);
router.post('/security/toggle-biometric', toggleBiometricSecurity);
router.post('/security/verify-pin', pinLimiter, verifySecurityPin);

// Cashback comes from orders and store bills only: no UTR claims, no bill-photo requests.
const cashbackClaimsRemoved = (req, res) =>
  res.status(410).json({
    success: false,
    code: 'CASHBACK_CLAIMS_REMOVED',
    message: 'Cashback is now earned only on orders and store bills.',
  });
router.post('/transactions/claim-upi-utr', cashbackClaimsRemoved);

// Cashback Requests (Phase 4E)
router.post('/cashback-requests', cashbackClaimsRemoved);
router.get('/cashback-requests', getMyCashbackRequests);
router.get('/cashback-requests/:id', getCashbackRequestById);
router.post('/cashback-requests/:id/verify-code', cashbackClaimsRemoved);

// Referrals (Phase 8)
router.get('/referrals', getMyReferrals);

// BNPL (Shop & Pay Later) — coming soon: launch notification sign-up
router.get('/bnpl/interest', getMyBnplInterest);
router.post('/bnpl/interest', registerBnplInterest);

// Rewards & Offers
router.get('/rewards-data', getRewardData);
router.post('/rewards/scratch', claimScratchCard);

// QR Code (Phase 3 — signed, short-lived, scanned by a vendor at checkout)
router.get('/qr-token', getMyQrToken);

// FCM Token (Push Notifications)
router.post('/fcm-token', saveUserFcmToken);

export default router;
