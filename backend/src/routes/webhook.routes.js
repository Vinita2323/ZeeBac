import express from 'express';
import { handleRazorpayWebhook } from '../controllers/webhook.controller.js';

const router = express.Router();

// Payment gateway webhook endpoint -> POST /api/webhooks
// Expects raw body for HMAC SHA-256 signature verification
router.post('/', handleRazorpayWebhook);

// Legacy path, kept so an already-configured dashboard URL keeps working
router.post('/razorpay', handleRazorpayWebhook);

export default router;
