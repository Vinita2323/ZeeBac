import express from 'express';
import rateLimit from 'express-rate-limit';
import { lookupPincode } from '../utils/pincodeLookup.util.js';
import { googleReverseGeocode } from '../services/googleGeocode.service.js';
import logger from '../utils/logger.js';

const router = express.Router();

// Public because it is also used before an account is approved; limited since
// lookups can be billed. The client falls back to OpenStreetMap on a 429.
const geoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many location lookups. Please try again shortly.' },
});

// GET /api/geo/reverse?lat=..&lng=..[&areaOnly=1]
// -> { pincode, area, address } — address is null unless Google is available.
router.get('/reverse', geoLimiter, async (req, res) => {
  const lat = Number.parseFloat(req.query.lat);
  const lng = Number.parseFloat(req.query.lng);
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) {
    return res.status(400).json({ success: false, message: 'Valid lat and lng are required' });
  }
  const [postal, address] = await Promise.all([
    lookupPincode(lat, lng).catch((err) => {
      logger.error(`Pincode lookup failed: ${err.message}`);
      return null;
    }),
    req.query.areaOnly ? null : googleReverseGeocode(lat, lng),
  ]);
  res.json({
    success: true,
    data: { pincode: postal?.pincode || '', area: postal?.area || '', address },
  });
});

export default router;
