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
  markGatewayStart();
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
  // Result carried back over the gateway pages (see rewindPastGateway).
  const carried = takeGatewayReturn(`rzp:${flow}`);
  if (carried) return carried.ret;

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

  const ret = { status, reason, response, context: saved?.context || {}, hasContext: Boolean(saved) };
  // Jump back over the Razorpay / bank pages so Back never reopens them; the
  // page reloads at its original entry and gets `ret` from the line above.
  if (rewindPastGateway({ kind: `rzp:${flow}`, ret })) return null;
  return ret;
};

// ── Keep the bank / Razorpay pages out of the Back button ──────────────────
// In redirect mode the tab visits Razorpay and the bank as real pages, so they
// sit in history between the app page and the result, and Back reopens the
// payment page. A site can't delete another site's history entries, but it can
// jump back over them: remember where the app page was before leaving, and on
// return go back to that very entry and show the result there. The gateway
// pages are then *ahead* in history and the next navigation discards them.

const START_KEY = 'zeebac_gateway_start_len';
const PENDING_KEY = 'zeebac_gateway_pending_return';

/** Call right before handing the tab to the payment gateway. */
export const markGatewayStart = () => {
  try {
    sessionStorage.setItem(START_KEY, String(window.history.length));
  } catch {
    /* ignore */
  }
};

/**
 * Call when the app is back from the gateway, with what the page needs to
 * finish. Returns true if the tab is jumping back (the page will reload at the
 * original entry: read the payload there with takeGatewayReturn), or false if
 * it can't, in which case finish on this page as usual.
 */
export const rewindPastGateway = (payload) => {
  try {
    const start = Number(sessionStorage.getItem(START_KEY));
    sessionStorage.removeItem(START_KEY);
    const steps = window.history.length - start;
    // history.length tops out at 50; only rewind when the count is trustworthy.
    if (!start || steps <= 0 || steps > 20 || window.history.length >= 50) return false;
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...payload, at: Date.now() }));
    window.history.go(-steps);
    return true;
  } catch {
    return false;
  }
};

/** On page load: the result carried back by rewindPastGateway, if any (used once). */
export const takeGatewayReturn = (kind) => {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const payload = JSON.parse(raw);
    if (payload.kind !== kind || Date.now() - payload.at > 10 * 60 * 1000) return null;
    sessionStorage.removeItem(PENDING_KEY);
    return payload;
  } catch {
    return null;
  }
};

// The original entry can come back from the browser's page cache, with no
// effects re-run; reload it so the page picks up the carried result.
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    try {
      if (sessionStorage.getItem(PENDING_KEY)) window.location.reload();
    } catch {
      /* ignore */
    }
  });
}
