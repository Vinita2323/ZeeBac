import express from 'express';
import { razorpayReturn } from './controllers/razorpayReturn.controller.js';
import cors from 'cors';
import path from 'path';
import morgan from 'morgan';
import logger from './utils/logger.js';

const app = express();

// Behind Nginx reverse proxy: trust the proxy hop so client IPs (and express-rate-limit) work accurately
app.set('trust proxy', process.env.TRUST_PROXY ? (Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY) : 1);

const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:5001',
  'https://zeebac-uds7.onrender.com',
  process.env.CLIENT_URL
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin) || origin.endsWith('.onrender.com') || origin.includes('localhost') || origin.includes('127.0.0.1')) {
      return callback(null, true);
    }
    return callback(null, true); // Fallback allow in dev
  },
  credentials: true
}));
app.use(express.json({ limit: '50mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// HTTP request logging (only in development)
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
} else {
  // Minimal logging for production
  app.use(morgan('combined', { stream: { write: (message) => logger.info(message.trim()) } }));
}

// Legacy /uploads handler — all permanent files are served via Cloudinary CDN; prevent local temp exposure
app.use('/uploads', (req, res) => {
  res.status(404).json({ success: false, message: 'Legacy local uploads are deprecated. Assets are served via Cloudinary CDN.' });
});

// Simple health check route
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'OK', message: 'API is running properly!' });
});

// Normalize accidentally doubled /api/api/ prefixes from reverse proxy / client baseURL misalignments
app.use((req, res, next) => {
  if (req.url.startsWith('/api/api/')) {
    req.url = req.url.replace('/api/api/', '/api/');
  }
  next();
});

// Import routes
import authRoutes from './routes/auth.routes.js';
import { vendorLogin } from './controllers/auth.controller.js';
import adminRoutes from './routes/admin.routes.js';
import vendorRoutes from './routes/vendor.routes.js';
import userRoutes from './routes/user.routes.js';
import chatRoutes from './routes/chat.routes.js';
import supportRoutes from './routes/support.routes.js';
import notificationRoutes from './routes/notification.routes.js';
import webhookRoutes from './routes/webhook.routes.js';
import posRoutes from './routes/pos.routes.js';
import fcmRoutes from './routes/fcm.routes.js';
import storyRoutes from './routes/story.routes.js';
import orderRoutes from './routes/order.routes.js';
import b2bRoutes from './routes/b2b.routes.js';
import deliveryRoutes from './routes/delivery.routes.js';
import putawayRoutes from './routes/putaway.routes.js';
import returnRoutes from './routes/return.routes.js';
import geoRoutes from './routes/geo.routes.js';

app.use('/api/auth', authRoutes);
app.post('/api/vendor-app/login', vendorLogin); // Direct fallback alias for legacy client route
app.use('/api/admin', adminRoutes);
app.use('/api/vendor', vendorRoutes);
app.use('/api/putaway', putawayRoutes);
app.use('/api/vendor/putaway', putawayRoutes);
app.use('/api/b2b', b2bRoutes);
app.use('/api/delivery', deliveryRoutes);
app.use('/api/user', userRoutes);
app.use('/api/orders', orderRoutes);
// Razorpay redirect-mode return for non-order checkouts (no login token on this POST)
app.post('/api/payments/razorpay/return', razorpayReturn);
app.use('/api/returns', returnRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/stories', storyRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/pos', posRoutes);
app.use('/api/v1/fcm-tokens', fcmRoutes);
app.use('/api/fcm-tokens', fcmRoutes);
app.use('/api/geo', geoRoutes);

// Error handling middleware
app.use((err, req, res, next) => {
  const statusCode = err.statusCode || 500;
  res.status(statusCode).json({
    message: err.message || 'Server Error',
    stack: process.env.NODE_ENV === 'production' ? null : err.stack,
  });
});

export default app;
