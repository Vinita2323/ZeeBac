import express from 'express';
import {
  createOrder,
  quoteOrder,
  verifyOrderUpiPayment,
  answerOrderUpiPayment,
  assignRider,
  updateOrderStatus,
  getMyCustomerOrders,
  getOrderById,
  getVendorOrders,
  createVendorCashbackReserveUpiIntent,
  claimVendorCashbackReserveUpi,
  getVendorTopupRequests,
  submitOrderFeedback,
  rateRiderByVendor,
  startOrderPicking,
  pickOrderItem,
  finishOrderPacking,
  generateStoreBill,
  confirmStoreBillPayment,
  verifyOrderRazorpayPayment,
  getOrderRazorpayCheckout,
  getCustomerCancelPreview,
  cancelOrderByCustomer,
  abandonOrderPayment,
  razorpayOrderCallback,
} from '../controllers/order.controller.js';
import { getOrderProductReviews, submitProductReview } from '../controllers/productReview.controller.js';
import { protect, requireRole } from '../middlewares/auth.middleware.js';

const router = express.Router();

// ── Customer Order Routes ──
router.post('/', protect, requireRole('customer'), createOrder);
router.post('/quote', protect, requireRole('customer'), quoteOrder);
router.get('/my-orders', protect, requireRole('customer'), getMyCustomerOrders);
router.post('/:orderId/feedback', protect, requireRole('customer'), submitOrderFeedback);
router.get('/:orderId/product-reviews', protect, requireRole('customer'), getOrderProductReviews);
router.post('/:orderId/product-reviews', protect, requireRole('customer'), submitProductReview);
router.post('/:orderId/verify-upi', protect, verifyOrderUpiPayment);
router.get('/:orderId/razorpay/checkout', protect, requireRole('customer'), getOrderRazorpayCheckout);
router.post('/:orderId/razorpay/callback', razorpayOrderCallback);
router.post('/:orderId/razorpay/abandon', protect, requireRole('customer'), abandonOrderPayment);
router.post('/:orderId/razorpay/verify', protect, requireRole('customer'), verifyOrderRazorpayPayment);
router.get('/:orderId/cancel-preview', protect, requireRole('customer'), getCustomerCancelPreview);
router.post('/:orderId/cancel', protect, requireRole('customer'), cancelOrderByCustomer);
router.get('/:id', protect, getOrderById);

// ── Vendor Order & Delivery Management Routes ──
router.get('/vendor/list', protect, requireRole('vendor'), getVendorOrders);
router.patch('/:orderId/assign-rider', protect, requireRole('vendor'), assignRider);
router.patch('/:orderId/status', protect, updateOrderStatus);
router.post('/:orderId/rate-rider', protect, requireRole('vendor'), rateRiderByVendor);

// ── Store Pickup: In-Store Billing (pay directly to seller UPI / cash) ──
router.post('/:orderId/upi-payment', protect, requireRole('vendor'), answerOrderUpiPayment);
router.post('/:orderId/store-bill', protect, requireRole('vendor'), generateStoreBill);
router.post('/:orderId/store-bill/confirm', protect, requireRole('vendor'), confirmStoreBillPayment);

// ── Dark Store WMS Picking & Packing Routes (Zepto / Blinkit Flow) ──
router.post('/:orderId/start-picking', protect, requireRole('vendor'), startOrderPicking);
router.post('/:orderId/pick-item', protect, requireRole('vendor'), pickOrderItem);
router.post('/:orderId/finish-packing', protect, requireRole('vendor'), finishOrderPacking);

// ── Merchant Prepaid Cashback Reserve Pool Routes ──
router.post('/vendor/cashback-reserve/upi-intent', protect, requireRole('vendor'), createVendorCashbackReserveUpiIntent);
router.post('/vendor/cashback-reserve/claim-upi', protect, requireRole('vendor'), claimVendorCashbackReserveUpi);
router.get('/vendor/cashback-reserve/requests', protect, requireRole('vendor'), getVendorTopupRequests);

export default router;
