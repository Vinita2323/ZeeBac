import Razorpay from 'razorpay';
import crypto from 'crypto';

let instance = null;

// A single shared Razorpay SDK instance instead of `new Razorpay(...)` being
// constructed separately (and identically) in three different controllers.
export const getRazorpayInstance = () => {
  if (!instance) {
    instance = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return instance;
};

export const verifyRazorpaySignature = (orderId, paymentId, signature) => {
  const body = `${orderId}|${paymentId}`;
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(body)
    .digest('hex');
  // Constant-time comparison — a plain === leaks timing information about
  // how many leading bytes matched, which is unnecessary risk for a check
  // this cheap to do properly.
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// The signature only proves (order_id, payment_id) is a genuine Razorpay
// pair — it says nothing about the amount, since the signature formula never
// includes it. Anything that credits a wallet based on a Razorpay payment
// MUST fetch the payment from Razorpay's own API and use ITS amount/status,
// never a client-supplied `amount` field. Returns the verified amount in
// rupees, or throws if the payment isn't actually captured.
export const fetchVerifiedPaymentAmount = async (paymentId) => {
  const payment = await getRazorpayInstance().payments.fetch(paymentId);
  if (!payment || payment.status !== 'captured') {
    throw new Error(`Payment ${paymentId} is not in a captured state (status: ${payment?.status})`);
  }
  return payment.amount / 100; // paise -> rupees
};

// ── UPI (VPA) name resolution ──
// Checks a UPI ID against the UPI network through Razorpay's Validate VPA API
// and returns the name registered against it, so a seller can confirm the ID
// really points at their own account before customers start paying into it.
//
// This is a genuine network lookup — it is NEVER faked. When the feature is
// not enabled on the Razorpay account, or keys are absent, it reports
// `available: false` and the caller must say so plainly rather than inventing
// a name.
//
// Returns:
//   { available: true,  valid: true,  customerName: 'R KHANAM' | null }
//   { available: true,  valid: false, customerName: null }   → no such VPA
//   { available: false, reason: '...' }                      → cannot check
export const validateUpiWithPsp = async (vpa, { timeoutMs = 8000 } = {}) => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    return { available: false, reason: 'UPI_LOOKUP_NOT_CONFIGURED' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.razorpay.com/v1/payments/validate/vpa', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ vpa }),
      signal: controller.signal,
    });

    const body = await res.json().catch(() => null);

    if (res.status === 400 && body?.error?.description) {
      // Razorpay answers 400 both for "this VPA does not exist" and for
      // "your account cannot use this API" — only the former is a verdict.
      const desc = String(body.error.description);
      if (/not\s+valid|invalid\s+vpa|does\s+not\s+exist/i.test(desc)) {
        return { available: true, valid: false, customerName: null };
      }
      return { available: false, reason: desc };
    }

    if (res.status === 401 || res.status === 403) {
      return { available: false, reason: 'UPI_LOOKUP_NOT_PERMITTED' };
    }

    if (!res.ok) {
      return { available: false, reason: `UPI_LOOKUP_FAILED_${res.status}` };
    }

    if (body?.success === false) {
      return { available: true, valid: false, customerName: null };
    }

    return {
      available: true,
      valid: true,
      customerName: body?.customer_name || null,
    };
  } catch (err) {
    return {
      available: false,
      reason: err?.name === 'AbortError' ? 'UPI_LOOKUP_TIMEOUT' : 'UPI_LOOKUP_UNREACHABLE',
    };
  } finally {
    clearTimeout(timer);
  }
};
