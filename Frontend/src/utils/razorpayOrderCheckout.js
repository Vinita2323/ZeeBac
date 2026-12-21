import { OrderAPI, API_BASE_URL } from '../services/api';
import { withRazorpayRedirect } from './razorpayRedirect';

const RAZORPAY_SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';

/**
 * Dynamically loads Razorpay's checkout script once.
 */
export const loadRazorpayScript = () =>
  new Promise((resolve) => {
    if (window.Razorpay) return resolve(true);
    const existing = document.querySelector(`script[src="${RAZORPAY_SCRIPT_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(true), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = RAZORPAY_SCRIPT_URL;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });

/**
 * Opens Razorpay checkout for an order and verifies payment on completion.
 * Webhook remains the source of truth; client verification confirms immediately.
 */
export async function openOrderRazorpayCheckout(rzp, { onVerified, onPending, onLoadFailed, onPaymentFailed, onDismiss } = {}) {
  const loaded = await loadRazorpayScript();
  if (!loaded) {
    if (onLoadFailed) onLoadFailed();
    else alert('Could not load the payment page. Please check your internet and tap "Complete Payment".');
    return false;
  }

  const instance = new window.Razorpay({
    key: rzp.keyId,
    order_id: rzp.razorpayOrderId,
    amount: rzp.amount,
    currency: rzp.currency || 'INR',
    name: rzp.name || 'ZeeBac',
    description: rzp.description,
    prefill: rzp.prefill,
    theme: { color: '#6d28d9' },
    // Redirect mode: netbanking and other bank-page methods run in this same
    // tab instead of a popup window (which browsers often leave blank), and
    // Razorpay posts the result to the server, which sends the customer back
    // to /cart?payment=success|failed|pending&order=<id>.
    redirect: true,
    callback_url: `${API_BASE_URL}/orders/${encodeURIComponent(rzp.orderId)}/razorpay/callback?r=${encodeURIComponent(window.location.origin)}`,
    modal: {
      ondismiss: () => {
        if (onDismiss) onDismiss();
      },
    },
    handler: async (response) => {
      try {
        const res = await OrderAPI.verifyRazorpayPayment(rzp.orderId, response);
        if (res.success && onVerified) {
          onVerified(res.data.order);
        }
      } catch (err) {
        console.warn('Payment verification pending', err);
        if (onPending) onPending(err);
      }
    },
  });

  instance.on('payment.failed', (resp) => {
    const msg = resp?.error?.description || 'Payment failed. You can try again with "Complete Payment".';
    if (onPaymentFailed) onPaymentFailed(msg, resp);
    else alert(msg);
  });

  instance.open();
  return true;
}

/**
 * Opens Razorpay checkout for a return pickup fee and verifies it with the backend.
 */
export async function openReturnPickupFeeCheckout(
  { returnId, razorpayOrderId, amount, currency = 'INR', keyId },
  { onVerified, onPending, onLoadFailed, onPaymentFailed, onDismiss } = {}
) {
  const loaded = await loadRazorpayScript();
  if (!loaded) {
    if (onLoadFailed) onLoadFailed();
    else alert('Could not load Razorpay checkout. You can retry from the return card.');
    return false;
  }

  const rzpKey = keyId || import.meta.env.VITE_RAZORPAY_KEY_ID;
  // Same tab, not a popup: netbanking pages go blank in popup windows. The
  // ReturnStatusCard finishes verification when the customer comes back.
  const instance = new window.Razorpay(withRazorpayRedirect({
    key: rzpKey,
    order_id: razorpayOrderId,
    amount: Math.round((Number(amount) || 0) * 100),
    currency,
    name: 'ZeeBac',
    description: `Return Pickup Fee (${returnId})`,
    theme: { color: '#6d28d9' },
    modal: {
      ondismiss: () => {
        if (onDismiss) onDismiss();
      },
    },
    handler: async (response) => {
      try {
        const res = await OrderAPI.verifyReturnPickupFee(returnId, response);
        if (res?.success && onVerified) {
          onVerified(res.data);
        }
      } catch (err) {
        console.warn('Return pickup fee verification pending', err);
        if (onPending) onPending(err);
      }
    },
  }, 'return_pickup_fee', { returnId }));

  instance.on('payment.failed', (resp) => {
    const msg = resp?.error?.description || 'Pickup fee payment failed. You can retry from the return card.';
    if (onPaymentFailed) onPaymentFailed(msg, resp);
    else alert(msg);
  });

  instance.open();
  return true;
}
