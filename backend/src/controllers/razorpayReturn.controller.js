// POST /api/payments/razorpay/return — Razorpay "redirect" mode for every
// checkout that is not a customer order (wallet top-up, subscription, merchant
// payment, return pickup fee).
//
// Netbanking runs on the bank's own page. In popup mode that opens a new
// window that browsers often leave blank, so these checkouts redirect the
// whole tab instead. Razorpay posts the result here; this only sends the
// browser back to the page that started the payment, with Razorpay's fields
// in the URL. That page then calls its usual verify endpoint, which checks the
// signature and the amount, so nothing is trusted or credited here.

const RETURN_ORIGINS = () =>
  ['https://zeebac.com', 'https://www.zeebac.com', 'http://localhost:5173', 'http://localhost:3000', process.env.CLIENT_URL]
    .filter(Boolean)
    .map((o) => o.replace(/\/+$/, ''));

const safeOrigin = (raw) => {
  const allowed = RETURN_ORIGINS();
  const wanted = String(raw || '').replace(/\/+$/, '');
  return allowed.includes(wanted) ? wanted : (process.env.CLIENT_URL || 'https://zeebac.com').replace(/\/+$/, '');
};

// Only a path on our own site: "/vendor/subscription", never "//evil.com" or "https://…".
const safePath = (raw) => {
  const p = String(raw || '/');
  return /^\/(?!\/)[\w\-./?=&%]*$/.test(p) ? p : '/';
};

const pick = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');

export const razorpayReturn = (req, res) => {
  const origin = safeOrigin(req.query.r);
  const path = safePath(req.query.p);
  const body = req.body || {};
  const params = new URLSearchParams();

  if (body.razorpay_payment_id && body.razorpay_order_id && body.razorpay_signature) {
    params.set('rzp', 'success');
    params.set('razorpay_order_id', pick(body.razorpay_order_id));
    params.set('razorpay_payment_id', pick(body.razorpay_payment_id));
    params.set('razorpay_signature', pick(body.razorpay_signature));
  } else {
    let meta = {};
    const err = body.error || {};
    try {
      meta = typeof err.metadata === 'string' ? JSON.parse(err.metadata) : err.metadata || {};
    } catch {
      meta = {};
    }
    params.set('rzp', 'failed');
    if (meta.order_id) params.set('razorpay_order_id', pick(meta.order_id));
    params.set('reason', pick(err.description || 'Payment was not completed'));
  }

  const sep = path.includes('?') ? '&' : '?';
  return res.redirect(303, `${origin}${path}${sep}${params.toString()}`);
};
