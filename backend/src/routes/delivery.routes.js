import express from 'express';
import { riderPushTest } from '../controllers/pushTest.controller.js';
import { protect, requireRole } from '../middlewares/auth.middleware.js';
import { upload } from '../middlewares/multer.middleware.js';
import {
  checkDeliveryPhone,
  deliveryRegister,
  deliveryLogin,
  getDeliveryStatus,
  resubmitApplication,
  getDeliveryProfile,
  updateDeliveryProfile,
  toggleAvailability,
  updateDeliveryLocation,
  getDeliveryOrders,
  acceptDeliveryOrder,
  rejectDeliveryOrder,
  updateDeliveryOrderStatus,
  returnParcelToStore,
  getDeliveryHistory,
  getDeliveryEarnings,
  getDeliveryPayoutConfig,
  withdrawDeliveryEarnings,
  depositDeliveryCash,
  getRiderCashDeposits,
  deliveryLogout,
  getDeliveryZones,
  updateRiderWorkingZone,
  detectRiderWorkingZone,
  getRiderGigs,
  bookRiderGig,
  cancelRiderGig,
  checkInRiderGig,
} from '../controllers/delivery.controller.js';

import { getRiderDeletionStatus, deleteRiderAccount } from '../controllers/accountDeletion.controller.js';
import { otpLimiter } from '../middlewares/rateLimit.middleware.js';
import { getRiderUpdatesFeed, getRiderNotifications, markRiderNotificationRead, markAllRiderNotificationsRead, saveRiderFcmToken } from '../controllers/riderUpdates.controller.js';

const router = express.Router();

// Public auth endpoints
router.get('/check-phone', checkDeliveryPhone);
router.post('/register', deliveryRegister);
router.post('/login', deliveryLogin);
router.get('/payout-config', getDeliveryPayoutConfig);

// Protected Delivery Partner endpoints
router.use(protect);
router.use(requireRole('delivery_partner', 'admin', 'super_admin'));

router.get('/status', getDeliveryStatus);
router.post('/resubmit', resubmitApplication);
router.get('/profile', getDeliveryProfile);
router.patch('/profile', updateDeliveryProfile);
router.get('/profile/deletion-eligibility', getRiderDeletionStatus);
router.delete('/profile', otpLimiter, deleteRiderAccount);
router.patch('/availability', toggleAvailability);
router.patch('/location', updateDeliveryLocation);

// Zone & Gigs Endpoints
router.get('/zones', getDeliveryZones);
router.put('/zone', updateRiderWorkingZone);
router.post('/zone/detect', detectRiderWorkingZone);
router.get('/gigs', getRiderGigs);
router.post('/gigs/book', bookRiderGig);
router.post('/gigs/:gigId/cancel', cancelRiderGig);
router.post('/gigs/:gigId/check-in', checkInRiderGig);

router.get('/orders', getDeliveryOrders);
router.post('/orders/:id/accept', acceptDeliveryOrder);
router.post('/orders/:id/reject', rejectDeliveryOrder);
router.patch('/orders/:id/status', upload.single('pickupProof'), updateDeliveryOrderStatus);

router.post('/orders/:id/return-to-store', returnParcelToStore);

router.get('/history', getDeliveryHistory);
router.get('/earnings', getDeliveryEarnings);
router.post('/withdraw', withdrawDeliveryEarnings);
router.post('/deposit-cash', depositDeliveryCash);
router.get('/cash-deposits', getRiderCashDeposits);
router.post('/logout', deliveryLogout);

// Updates page: admin announcements / stories / videos + the rider's own notifications
router.get('/updates', getRiderUpdatesFeed);
router.post('/fcm-token', saveRiderFcmToken);
router.post('/push-test', riderPushTest);
router.get('/notifications', getRiderNotifications);
router.post('/notifications/read-all', markAllRiderNotificationsRead);
router.patch('/notifications/:id/read', markRiderNotificationRead);

export default router;
