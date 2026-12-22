import dotenv from 'dotenv';
dotenv.config();

import { createServer } from 'http';
import app from './app.js';
import { connectDB } from './config/db.js';
import logger from './utils/logger.js';
import { initSocket } from './socket/socket.js';
import { startRiderPresenceSweep } from './utils/riderPresence.util.js';
import { startBroadcastScheduler } from './utils/adminBroadcast.util.js';
import { refreshZeroCoinGate } from './utils/vendorCoinSync.util.js';
import { startFraudScanScheduler } from './utils/fraudDetection.util.js';
import { startDuesScheduler } from './utils/orderDues.util.js';
import { startAccountDeletionSweep } from './utils/accountDeletion.util.js';
import { startSubscriptionActivationSweep } from './utils/subscriptionQueue.util.js';
import { startUnpaidOrderExpirySweep } from './utils/unpaidOrderExpiry.util.js';
import { startReferralOrderSweep } from './utils/referralOrderSweep.util.js';
import { startSellerReturnHoldSweep } from './utils/sellerReturnHold.util.js';
import { startSellerRefundReminderSweep } from './utils/sellerRefundReminder.util.js';
import './models/RewardConfig.js';
import { assertQrSecretConfigured } from './utils/qr.util.js';
import { seedCategories } from './utils/category.util.js';
import { assertTestOtpSafe } from './utils/testOtp.util.js';

const PORT = process.env.PORT || 5000;

// Fail fast rather than serve forgeable customer QR codes.
try {
  assertQrSecretConfigured({ log: logger });
} catch (err) {
  logger.error(err.message);
  process.exit(1);
}

// Loud banner if every OTP in the platform is currently the fixed test code.
assertTestOtpSafe({ log: logger });

connectDB().then(() => {
  const httpServer = createServer(app);
  
  // Initialize Socket.io
  initSocket(httpServer);

  // Auto-offline riders whose app has been inactive (no poll / GPS / socket) for a while
  startRiderPresenceSweep();

  // Sends admin notifications that were scheduled for later
  startBroadcastScheduler();

  // Periodic fraud scan (flags only — admins review every alert before any action)
  startFraudScanScheduler();

  // Daily check that collects unpaid extra-order charges (also retried on every wallet credit)
  startDuesScheduler();

  // Activates plans bought in advance once the plan before them ends (works while vendors are offline)
  startSubscriptionActivationSweep();

  // Anonymises accounts whose 30-day deletion grace period has ended
  startAccountDeletionSweep();

  // Cancels checkouts where the customer never completed the payment, so an
  // unpaid order can never sit in the app looking like a placed order
  startUnpaidOrderExpirySweep();

  // Pays referral bonuses for delivered orders that can no longer be returned
  startReferralOrderSweep();

  // Releases seller credit once an order's return window has closed
  startSellerReturnHoldSweep();

  // Reminds stores, daily, of refunds they owe customers who paid them directly
  startSellerRefundReminderSweep();

  // Load admin's "hide stores at 0 coins" switch before serving store searches
  refreshZeroCoinGate();

  // Fill the category list on a fresh database, and pull in anything existing
  // vendors are listed under. Idempotent, so it is a no-op once the admin owns
  // the list -- it exists so the dropdowns are never empty, not to override
  // what the admin has arranged.
  seedCategories().catch((err) => logger.error(`[seedCategories] ${err.message}`));

  httpServer.listen(PORT, () => {
    logger.info(`🚀 Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
  });
});

