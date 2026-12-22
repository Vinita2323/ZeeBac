import express from 'express';
import {
  getOrderReturnEligibility,
  createReturnRequest,
  uploadReturnProofImages,
  getMyReturns,
  getReturnById,
  cancelReturnRequest,
  verifyReturnPickupFee,
  getReturnPickupFeeCheckout,
  switchReturnToStore,
  listReturns,
  getSellerReturnCount,
  getReturnRiders,
  approveReturn,
  rejectReturn,
  assignReturnRider,
  receiveInStoreReturn,
  getRiderReturns,
  riderPickupReturn,
  riderRejectReturnPickup,
  riderHandoverReturn,
  qualityCheckReturn,
  processReturnRefund,
  recordSellerDirectRefund,
} from '../controllers/return.controller.js';
import { protect, requireRole } from '../middlewares/auth.middleware.js';
import { upload } from '../middlewares/multer.middleware.js';

const router = express.Router();

// ── Customer ──
router.post('/upload-proof', protect, requireRole('customer'), upload.array('returnProof', 3), uploadReturnProofImages);
router.get('/order/:orderId/eligibility', protect, requireRole('customer'), getOrderReturnEligibility);
router.post('/order/:orderId', protect, requireRole('customer'), createReturnRequest);
router.get('/my', protect, requireRole('customer'), getMyReturns);
router.patch('/:returnId/cancel', protect, requireRole('customer'), cancelReturnRequest);
// Home-pickup charge: confirm payment, or drop it and go to the store instead.
router.get('/:returnId/pickup-fee/checkout', protect, requireRole('customer'), getReturnPickupFeeCheckout);
router.post('/:returnId/pickup-fee/verify', protect, requireRole('customer'), verifyReturnPickupFee);
router.patch('/:returnId/switch-to-store', protect, requireRole('customer'), switchReturnToStore);

// ── Rider ── (before /:returnId so "rider" is not read as an id)
router.get('/rider/assigned', protect, requireRole('delivery_partner'), getRiderReturns);
// The rider's verdict at the customer's door: /pickup is SAME (verified, collect),
// /not-same is NOT_SAME (mismatch, collect nothing, charge the customer nothing).
router.post('/:returnId/rider/pickup', protect, requireRole('delivery_partner'), riderPickupReturn);
router.post('/:returnId/rider/not-same', protect, requireRole('delivery_partner'), riderRejectReturnPickup);
router.post('/:returnId/rider/handover', protect, requireRole('delivery_partner'), riderHandoverReturn);

// ── Seller / Admin ──
router.get('/riders', protect, requireRole('vendor', 'admin'), getReturnRiders);
router.get('/seller/pending-count', protect, requireRole('vendor'), getSellerReturnCount);
router.get('/', protect, requireRole('vendor', 'admin'), listReturns);
router.patch('/:returnId/approve', protect, requireRole('vendor', 'admin'), approveReturn);
router.patch('/:returnId/reject', protect, requireRole('vendor', 'admin'), rejectReturn);
router.post('/:returnId/assign-rider', protect, requireRole('vendor', 'admin'), assignReturnRider);
// In-store drop-off: the counter handover that stands in for the whole rider leg.
router.post('/:returnId/receive-in-store', protect, requireRole('vendor', 'admin'), receiveInStoreReturn);
router.post('/:returnId/quality-check', protect, requireRole('vendor', 'admin'), qualityCheckReturn);
// Admin only: pays the refund by wallet, UPI or bank (sellers never push refunds).
router.post('/:returnId/refund', protect, requireRole('admin'), processReturnRefund);
// Seller-direct orders (their own UPI, counter UPI, pickup cash): the seller
// refunds the customer in person and records it here. No ZeeBac money moves.
router.post('/:returnId/seller-refund', protect, requireRole('vendor', 'admin'), recordSellerDirectRefund);

// Shared read — the controller scopes it by role.
router.get('/:returnId', protect, getReturnById);

export default router;
