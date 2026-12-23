import express from 'express';
import { vendorPushTest } from '../controllers/pushTest.controller.js';
import {
  getProfile,
  updateProfile,
  getDashboardStats,
  getVendorSalesAnalytics,
  getProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  getVendorCategories,
  addVendorCategory,
  deleteVendorCategory,
  lookupCustomerByPhone,
  getVendorQrToken,
  logPurchase,
  getVendorTransactions,
  getVendorWallet,
  getSmartCashbackSettlement,
  createRazorpayOrder,
  verifyRazorpayPayment,
  getVendorCustomers,
  requestWithdrawal,
  getPendingRequests,
  respondToCashbackRequest,
  holdCashbackTransaction,
  unholdCashbackTransaction,
  saveApplicationDraft,
  submitApplication,
  resubmitApplication,
  subscribePlan,
  getVendorSubscriptionPlans,
  getVendorSubscriptionStatus,
  getVendorOrderUsage,
  getVendorOrderDues,
  payVendorOrderDues,
  getVendorOrderUsageHistory,
  getVendorCycleOrders,
  createSubscriptionRazorpayOrder,
  verifySubscriptionRazorpayPayment,
  cancelSubscriptionRazorpayOrder,
  paySubscriptionFromWallet,
  getVendorBankAccount,
  sendVendorBankOtp,
  verifyAndSaveVendorBankAccount,
  verifyVendorUpiId,
  lookupVendorUpi,
  setupSecurityPin,
  toggleBiometricSecurity,
  verifySecurityPin,
  searchMerchantForPayment,
  processMerchantPayment,
  createMerchantPaymentOrder,
  verifyMerchantPayment,
  getVendorGSTReport,
  exportVendorGST,
  fileVendorGST,
  getVendorGSTFilingHistory,
  toggleStoreStatus,
  checkVendorExpiryAlertsEndpoint,
  discardExpiredProductStock,
  applyProductClearanceDiscount,
  updateVendorUpiId,
  UPLOAD_FIELDS as APPLICATION_UPLOAD_FIELDS,
} from '../controllers/vendor.controller.js';
import { getVendorReviews, replyToReview } from '../controllers/review.controller.js';
import { getVendorProductReviews, replyToProductReview } from '../controllers/productReview.controller.js';
import { getMyMedia, uploadMedia, deleteMedia, getMyPromotions, createPromotion, togglePromotion, deletePromotion } from '../controllers/storefront.controller.js';
import { saveVendorFcmToken } from '../controllers/notification.controller.js';
import { createTicket, getUserTickets } from '../controllers/support.controller.js';
import { protect, requireRole, requireApprovedVendor } from '../middlewares/auth.middleware.js';
import { pinLimiter, searchLimiter } from '../middlewares/rateLimit.middleware.js';
import { upload } from '../middlewares/multer.middleware.js';

import { vendorGetSettlement, vendorRequestPayout, vendorCancelPayoutRequest } from '../controllers/settlement.controller.js';

const router = express.Router();

// Apply auth middleware to all routes in this file
router.use(protect);
router.use(requireRole('vendor'));

// Profile Routes — open regardless of approval status
router.get('/me', getProfile);
router.put('/me', upload.fields(APPLICATION_UPLOAD_FIELDS), updateProfile);
router.patch('/store-status', toggleStoreStatus);
router.post('/store-status', toggleStoreStatus);

// Biometric & PIN Security
router.post('/security/setup-pin', pinLimiter, setupSecurityPin);
router.post('/security/toggle-biometric', toggleBiometricSecurity);
router.post('/security/verify-pin', pinLimiter, verifySecurityPin);

// Vendor Onboarding — open regardless of approval status (this IS the approval flow)
router.patch('/application/draft', upload.fields(APPLICATION_UPLOAD_FIELDS), saveApplicationDraft);
router.post('/application/submit', upload.fields(APPLICATION_UPLOAD_FIELDS), submitApplication);
router.post('/application/resubmit', upload.fields(APPLICATION_UPLOAD_FIELDS), resubmitApplication);

// Everything below requires an Approved (status: Verified) vendor account.

// Dashboard Routes
router.get('/dashboard/stats', requireApprovedVendor, getDashboardStats);
router.get('/sales-analytics', requireApprovedVendor, getVendorSalesAnalytics);
router.get('/dashboard/sales-analytics', requireApprovedVendor, getVendorSalesAnalytics);

// Product Routes (Phase 3B)
router.get('/categories', requireApprovedVendor, getVendorCategories);
router.post('/categories', requireApprovedVendor, addVendorCategory);
router.delete('/categories/:category', requireApprovedVendor, deleteVendorCategory);

router.route('/products')
  .get(requireApprovedVendor, getProducts)
  .post(
    requireApprovedVendor,
    upload.fields([
      { name: 'image', maxCount: 1 },
      { name: 'images', maxCount: 5 },
      { name: 'brandLogo', maxCount: 1 }
    ]),
    createProduct
  );

router.route('/products/:id')
  .put(
    requireApprovedVendor,
    upload.fields([
      { name: 'image', maxCount: 1 },
      { name: 'images', maxCount: 5 },
      { name: 'brandLogo', maxCount: 1 }
    ]),
    updateProduct
  )
  .delete(requireApprovedVendor, deleteProduct);

// Expiry Alert, Clearance Discount & Expired Stock Write-off Routes
router.post('/products/check-expiry-alerts', requireApprovedVendor, checkVendorExpiryAlertsEndpoint);
router.post('/products/:id/discard-expired', requireApprovedVendor, discardExpiredProductStock);
router.post('/products/:id/clearance-discount', requireApprovedVendor, applyProductClearanceDiscount);

// Subscription Routes (Phase 6) — available to all authenticated vendors
router.get('/subscription/plans', getVendorSubscriptionPlans);
router.get('/subscription/status', getVendorSubscriptionStatus);
router.get('/subscription/usage', getVendorOrderUsage);
router.get('/subscription/dues', getVendorOrderDues);
router.post('/subscription/dues/pay', payVendorOrderDues);
router.get('/subscription/usage/history', getVendorOrderUsageHistory);
router.get('/subscription/usage/cycles/:cycleId', getVendorCycleOrders);
router.post('/subscription/create-order', createSubscriptionRazorpayOrder);
router.post('/subscription/verify-payment', verifySubscriptionRazorpayPayment);
router.post('/subscription/cancel-order', cancelSubscriptionRazorpayOrder);
router.post('/subscription/pay-from-wallet', paySubscriptionFromWallet);
router.post('/subscription/subscribe', subscribePlan);

// Transaction & Wallet Routes (Phase 3C & 3D)
router.get('/customers/list', requireApprovedVendor, getVendorCustomers);
router.get('/qr-token', requireApprovedVendor, getVendorQrToken);
router.get('/customers/:phone', requireApprovedVendor, lookupCustomerByPhone);
router.post('/transactions/log', requireApprovedVendor, logPurchase);
router.get('/transactions', requireApprovedVendor, getVendorTransactions);
router.get('/wallet', requireApprovedVendor, getVendorWallet);
router.get('/cashback-settlement', requireApprovedVendor, getSmartCashbackSettlement);
router.post('/wallet/create-order', requireApprovedVendor, createRazorpayOrder);
router.post('/wallet/verify-payment', requireApprovedVendor, verifyRazorpayPayment);
router.post('/wallet/withdraw', requireApprovedVendor, requestWithdrawal);
router.put('/upi-id', requireApprovedVendor, updateVendorUpiId);

// Merchant-to-Merchant (B2B) Payments & Cashback
router.get('/merchant-payment/search', requireApprovedVendor, searchLimiter, searchMerchantForPayment);
router.post('/merchant-payment/pay', requireApprovedVendor, processMerchantPayment);
router.post('/merchant-payment/razorpay/order', requireApprovedVendor, createMerchantPaymentOrder);
router.post('/merchant-payment/razorpay/verify', requireApprovedVendor, verifyMerchantPayment);

// GST & Tax Filing Routes
router.get('/gst-report', requireApprovedVendor, getVendorGSTReport);
router.get('/gst-export', requireApprovedVendor, exportVendorGST);
router.post('/gst-file', requireApprovedVendor, fileVendorGST);
router.get('/gst-history', requireApprovedVendor, getVendorGSTFilingHistory);

// Bank Account with OTP Verification
router.get('/bank-account', requireApprovedVendor, getVendorBankAccount);
router.post('/bank-account/send-otp', requireApprovedVendor, sendVendorBankOtp);
router.post('/bank-account/verify', requireApprovedVendor, verifyAndSaveVendorBankAccount);
router.post('/bank-account/verify-upi', requireApprovedVendor, verifyVendorUpiId);
// Name lookup against the UPI network. Deliberately NOT requireApprovedVendor:
// sellers check their UPI ID while still filling in the onboarding wizard.
router.post('/bank-account/lookup-upi', searchLimiter, lookupVendorUpi);

// Cashback Requests (Phase 4 Approvals)
router.get('/requests/pending', requireApprovedVendor, getPendingRequests);
// Cashback comes from orders and store bills only, so an old request can still be
// rejected but no longer approved.
const refuseCashbackApproval = (req, res, next) =>
  req.body?.action === 'Approve'
    ? res.status(410).json({
        success: false,
        code: 'CASHBACK_CLAIMS_REMOVED',
        message: 'Cashback requests can no longer be approved. Please create a store bill for the customer instead.',
      })
    : next();
router.post('/requests/:id/respond', requireApprovedVendor, refuseCashbackApproval, respondToCashbackRequest);
router.post('/requests/:id/hold', requireApprovedVendor, holdCashbackTransaction);
router.post('/requests/:id/unhold', requireApprovedVendor, unholdCashbackTransaction);

// Reviews (Phase 7)
router.get('/reviews', requireApprovedVendor, getVendorReviews);
router.post('/reviews/:id/reply', requireApprovedVendor, replyToReview);
router.get('/product-reviews', requireApprovedVendor, getVendorProductReviews);
router.post('/product-reviews/:id/reply', requireApprovedVendor, replyToProductReview);

// Storefront Media (Phase 9B)
router.route('/media')
  .get(requireApprovedVendor, getMyMedia)
  .post(requireApprovedVendor, upload.single('mediaFile'), uploadMedia);
router.delete('/media/:id', requireApprovedVendor, deleteMedia);

// Storefront Promotions (Phase 9B)
router.route('/promotions')
  .get(requireApprovedVendor, getMyPromotions)
  .post(requireApprovedVendor, createPromotion);
router.route('/promotions/:id')
  .put(requireApprovedVendor, togglePromotion)
  .delete(requireApprovedVendor, deletePromotion);

// Support — open regardless of approval status (vendor may need help during onboarding)
router.post('/support', createTicket);
router.get('/support', getUserTickets);

// FCM Token — open regardless of approval status (needed to receive the approval push)
router.post('/fcm-token', saveVendorFcmToken);
router.post('/push-test', vendorPushTest);

// ── Centralized settlement: admin owes seller for online/COD orders ──
router.get('/settlement', vendorGetSettlement);
router.post('/settlement/withdraw', requireApprovedVendor, vendorRequestPayout);
router.post('/settlement/requests/:id/cancel', vendorCancelPayoutRequest);

export default router;
