/**
 * Seller credit held for the return window.
 *
 * A delivered order's seller share is credited ON_HOLD while any of its items
 * can still be returned (see creditSellerForDeliveredOrder). Nothing happens at
 * the moment a return window ends, so this sweep finds the credits whose window
 * has passed and releases them, unless a return on the order is still open, in
 * which case the hold simply carries on until that return is finished.
 */
import SellerLedger from '../models/SellerLedger.js';
import { releaseOrderHoldIfClear } from './sellerSettlement.util.js';
import logger from './logger.js';

/** Releases every held credit that has become due. Returns how many orders were released. */
export const runSellerReturnHoldSweep = async (now = new Date()) => {
  const orderIds = await SellerLedger.distinct('orderId', {
    status: 'ON_HOLD',
    codPending: { $ne: true },
    holdUntil: { $lte: now },
  });
  let released = 0;
  for (const orderId of orderIds) {
    if (!orderId) continue;
    try {
      if (await releaseOrderHoldIfClear(orderId, { now })) released += 1;
    } catch (e) {
      logger.error(`[sellerReturnHoldSweep] ${orderId}: ${e.message}`);
    }
  }
  if (released) logger.info(`[sellerReturnHoldSweep] released seller credit for ${released} order(s)`);
  return released;
};

let sweepTimer = null;
export const startSellerReturnHoldSweep = ({ intervalMs = 60 * 60 * 1000 } = {}) => {
  if (sweepTimer) return;
  const run = () => runSellerReturnHoldSweep().catch((e) => logger.warn(`[sellerReturnHoldSweep] ${e.message}`));
  setTimeout(run, 45 * 1000).unref?.();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
  logger.info('[sellerReturnHoldSweep] running every hour');
};
