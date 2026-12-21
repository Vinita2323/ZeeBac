import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { OrderAPI } from '../../../services/api';

const POLL_MS = 60 * 1000;

/**
 * Returns waiting on the seller (new requests to approve or reject, and
 * in-store drop-offs to quality-check), for the badge in the seller menu.
 *
 * Refreshes on mount, on every page change, once a minute, when a return
 * notification arrives over the socket, and after the seller acts on a return
 * (both fire the `zeebac:returns-changed` window event).
 */
export default function useVendorReturnCount(enabled = true) {
  const [count, setCount] = useState(0);
  const location = useLocation();

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    const refresh = () => {
      OrderAPI.getSellerReturnCount()
        .then((res) => { if (alive && res?.success) setCount(Number(res.data?.pending) || 0); })
        .catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    window.addEventListener('zeebac:returns-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener('zeebac:returns-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [enabled, location.pathname]);

  return count;
}
