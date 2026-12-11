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
import './models/RewardConfig.js';
import { assertQrSecretConfigured } from './utils/qr.util.js';

const PORT = process.env.PORT || 5000;

// Fail fast rather than serve forgeable customer QR codes.
try {
  assertQrSecretConfigured({ log: logger });
} catch (err) {
  logger.error(err.message);
  process.exit(1);
}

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

  // Load admin's "hide stores at 0 coins" switch before serving store searches
  refreshZeroCoinGate();

  httpServer.listen(PORT, () => {
    logger.info(`🚀 Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
  });
});

