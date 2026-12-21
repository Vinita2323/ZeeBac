import { API_BASE_URL } from '../services/api';

// Razorpay "redirect" mode for checkouts other than customer orders.
//
// In popup mode, netbanking opens the bank's page in a new window that
// browsers often leave blank. With redirect mode the whole tab goes to the
// bank, and Razorpay posts the result to /api/payments/razorpay/return, which
// sends the browser back to the page that started the payment. The page has
// reloaded by then, so whatever it needs to verify the payment (plan, amount,
// recipient…) is kept in sessionStorage, keyed by the Razorpay order id.

const KEY = (orderId) => `zeebac_rzp_return:${orderId}`;
const RZP_PARAMS = ['rzp', 'razorpay_order_id', 'razorpay_payment_id', 'razorpay_signature', 'reason'];

/**
 * Turn Razorpay checkout options into redirect mode.
 * @param {object} options  Razorpay options (must include order_id)
 * @param {string} flow     which checkout this is, e.g. 'wallet_topup'
 * @param {object} context  anything the page needs to verify after returning
 */
export const withRazorpayRedirect = (options, flow, context = {}) => {
  const orderId = options.order_id;
  const path = window.location.pathname + window.location.search;
  try {
    sessionStorage.setItem(KEY(orderId), JSON.stringify({ flow, context, at: Date.now() }));
  } catch {
    /* private mode: the page falls back to the webhook */
  }
  const qs = new URLSearchParams({ r: window.location.origin, p: path });
  return {
    ...options,
    redirect: true,
    callback_url: `${API_BASE_URL}/payments/razorpay/return?${qs.toString()}`,
  };
};

/**
 * Call once when a page loads. If the browser just came back from Razorpay for
 * this flow, returns { status: 'success' | 'failed', response, context, reason }
 * and removes Razorpay's fields from the address bar. Otherwise null.
 */
export const consumeRazorpayReturn = (flow) => {
  const params = new URLSearchParams(window.location.search);
  const status = params.get('rzp');
  if (!status) return null;
  const orderId = params.get('razorpay_order_id') || '';
  const response = {
    razorpay_order_id: orderId,
    razorpay_payment_id: params.get('razorpay_payment_id') || '',
    razorpay_signature: params.get('razorpay_signature') || '',
  };
  const reason = params.get('reason') || '';

  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(KEY(orderId)) || 'null');
  } catch {
    saved = null;
  }
  // Another page's checkout: leave it for that page.
  if (saved && saved.flow !== flow) return null;

  try {
    sessionStorage.removeItem(KEY(orderId));
  } catch {
    /* ignore */
  }
  RZP_PARAMS.forEach((p) => params.delete(p));
  const rest = params.toString();
  window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''));

  return { status, reason, response, context: saved?.context || {}, hasContext: Boolean(saved) };
};
