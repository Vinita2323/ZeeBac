import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { playOrderPlacedCelebration } from '../../../utils/voiceUtils';

// How long the celebration holds before it hands over to live tracking.
const AUTO_FORWARD_MS = 3600;

// Confetti is decorative only, so it is generated once and never re-randomised
// on re-render (which would make the pieces jump).
const CONFETTI_COLORS = ['#7c3aed', '#a855f7', '#f59e0b', '#10b981', '#ef4444', '#3b82f6'];

const buildConfetti = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: i,
    left: Math.round(Math.random() * 100),
    delay: Math.round(Math.random() * 700),
    duration: 1800 + Math.round(Math.random() * 1400),
    size: 6 + Math.round(Math.random() * 6),
    color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
    rotate: Math.round(Math.random() * 360),
    drift: Math.round(Math.random() * 120) - 60,
  }));

const formatMoney = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
};

/**
 * The moment between paying and tracking.
 *
 * Checkout used to drop the customer straight onto the tracking page, which
 * made a successful order feel identical to a page refresh. This screen gives
 * that moment a sound and an animation, then forwards to tracking on its own
 * so nobody has to tap to continue.
 */
export default function OrderPlacedScreen() {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { orderId: routeOrderId } = useParams();

  const order = state?.order || state?.initialOrder || null;
  const orderId = order?.orderId || routeOrderId || '';
  // Everything the tracking page was going to receive is passed straight through.
  const trackingState = state?.trackingState || (order ? { initialOrder: order } : undefined);

  const [visible, setVisible] = useState(false);
  const forwardedRef = useRef(false);

  const prefersReducedMotion = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    []
  );

  const confetti = useMemo(() => (prefersReducedMotion ? [] : buildConfetti(26)), [prefersReducedMotion]);

  const goToTracking = () => {
    if (forwardedRef.current) return;
    forwardedRef.current = true;
    if (!orderId) {
      navigate('/orders', { replace: true });
      return;
    }
    navigate(`/orders/${orderId}`, { replace: true, state: trackingState });
  };

  // Sound + auto-forward. The audio context was unlocked by the customer's own
  // tap on "Place Order", so this is allowed to make noise without a gesture here.
  useEffect(() => {
    const paint = requestAnimationFrame(() => setVisible(true));
    playOrderPlacedCelebration({ storeName: order?.storeName || '' });
    const timer = setTimeout(goToTracking, AUTO_FORWARD_MS);
    return () => {
      cancelAnimationFrame(paint);
      clearTimeout(timer);
    };
    // Runs once: this screen is mounted fresh for each placed order.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const amount = formatMoney(order?.finalPayableAmount ?? order?.totalAmount);
  const points = Number(order?.totalCashbackPoints) || 0;

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden bg-gradient-to-b from-[#4c1d95] via-[#6d28d9] to-[#7c3aed] text-white"
      role="status"
      aria-live="polite"
    >
      {/* Confetti */}
      {confetti.length > 0 && (
        <div className="pointer-events-none absolute inset-0" aria-hidden="true">
          {confetti.map((c) => (
            <span
              key={c.id}
              className="absolute top-[-8%] rounded-[2px] opacity-90 animate-order-confetti"
              style={{
                left: `${c.left}%`,
                width: `${c.size}px`,
                height: `${c.size * 1.6}px`,
                backgroundColor: c.color,
                animationDelay: `${c.delay}ms`,
                animationDuration: `${c.duration}ms`,
                '--confetti-rotate': `${c.rotate}deg`,
                '--confetti-drift': `${c.drift}px`,
              }}
            />
          ))}
        </div>
      )}

      <div className="relative h-full flex flex-col items-center justify-center px-7 text-center">
        {/* Check mark with expanding rings */}
        <div className="relative w-32 h-32 flex items-center justify-center mb-7">
          {!prefersReducedMotion && (
            <>
              <span className="absolute inset-0 rounded-full bg-white/20 animate-order-ring" aria-hidden="true" />
              <span
                className="absolute inset-0 rounded-full bg-white/15 animate-order-ring"
                style={{ animationDelay: '600ms' }}
                aria-hidden="true"
              />
            </>
          )}
          <div
            className={`relative w-24 h-24 rounded-full bg-white shadow-2xl shadow-black/30 flex items-center justify-center transition-all duration-500 ease-out ${
              visible ? 'scale-100 opacity-100' : 'scale-50 opacity-0'
            }`}
          >
            <span
              className="material-symbols-outlined text-[56px] text-emerald-600"
              style={{ fontVariationSettings: "'FILL' 1, 'wght' 700" }}
            >
              check_circle
            </span>
          </div>
        </div>

        <div
          className={`transition-all duration-500 delay-150 ease-out ${
            visible ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0'
          }`}
        >
          <h1 className="font-display font-black text-[27px] leading-tight">Order Placed!</h1>
          <p className="text-[13px] text-white/80 font-medium mt-1.5 max-w-[17rem]">
            {order?.storeName
              ? `${order.storeName} has been notified and will accept it shortly.`
              : 'The store has been notified and will accept it shortly.'}
          </p>
        </div>

        {/* Order summary chip */}
        <div
          className={`mt-6 w-full max-w-xs rounded-2xl bg-white/12 border border-white/20 backdrop-blur-sm px-4 py-3.5 space-y-2 transition-all duration-500 delay-300 ease-out ${
            visible ? 'translate-y-0 opacity-100' : 'translate-y-5 opacity-0'
          }`}
        >
          {orderId && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] font-semibold text-white/70">Order No.</span>
              <span className="font-mono font-black text-[12.5px]">#{orderId}</span>
            </div>
          )}
          {amount && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] font-semibold text-white/70">Amount</span>
              <span className="font-mono font-black text-[13px]">₹{amount}</span>
            </div>
          )}
          {points > 0 && (
            <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/15">
              <span className="text-[11px] font-semibold text-white/70">Cashback earning</span>
              <span className="text-[11.5px] font-black bg-white text-purple-800 px-2 py-0.5 rounded-md">
                +{points} Pts
              </span>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={goToTracking}
          className={`mt-7 w-full max-w-xs py-3.5 rounded-2xl bg-white text-purple-800 font-black text-[13.5px] shadow-xl shadow-black/20 cursor-pointer active:scale-95 transition-all duration-500 delay-[450ms] flex items-center justify-center gap-2 ${
            visible ? 'translate-y-0 opacity-100' : 'translate-y-5 opacity-0'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]">local_shipping</span>
          <span>Track your order</span>
        </button>

        <p className="mt-3 text-[10.5px] text-white/60 font-medium">Taking you to live tracking…</p>
      </div>
    </div>
  );
}
