import { useEffect, useRef, useState } from 'react';

const THRESHOLD = 70; // px pulled (after resistance) needed to refresh
const MAX_PULL = 110;

// Is any scrollable box between the touch point and the page scroller already
// scrolled down? Then the finger is scrolling that box, not pulling the page.
const innerScrolled = (target, root) => {
  let el = target;
  while (el && el !== root && el !== document.body) {
    if (el.scrollTop > 0) return true;
    el = el.parentElement;
  }
  return false;
};

/**
 * Pull down from the top of a page to reload it, like a native app. Works on
 * touch screens; `scrollRef` is the element the page scrolls in (or omit it for
 * the window). The phone app has no browser reload button, so this is the
 * only way to refresh there.
 */
export default function PullToRefresh({ scrollRef, onRefresh }) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startY = useRef(null);
  const pullRef = useRef(0);

  useEffect(() => {
    const scroller = () => scrollRef?.current || document.scrollingElement || document.documentElement;
    const root = scrollRef?.current || document;

    const onStart = (e) => {
      if (refreshing || e.touches.length !== 1) return;
      const el = scroller();
      // Only from the very top, and not while a popup/sheet is open.
      if (el.scrollTop > 0 || document.querySelector('[role="dialog"], .fixed.inset-0')) {
        startY.current = null;
        return;
      }
      if (innerScrolled(e.target, scrollRef?.current)) {
        startY.current = null;
        return;
      }
      startY.current = e.touches[0].clientY;
    };

    const onMove = (e) => {
      if (startY.current === null) return;
      const dy = e.touches[0].clientY - startY.current;
      if (dy <= 0 || scroller().scrollTop > 0) {
        if (pullRef.current) {
          pullRef.current = 0;
          setPull(0);
        }
        return;
      }
      // Resistance: the further you pull, the slower it moves.
      const eased = Math.min(MAX_PULL, dy * 0.5);
      pullRef.current = eased;
      setPull(eased);
      if (eased > 8 && e.cancelable) e.preventDefault();
    };

    const onEnd = () => {
      if (startY.current === null) return;
      startY.current = null;
      if (pullRef.current >= THRESHOLD) {
        setRefreshing(true);
        setPull(THRESHOLD);
        Promise.resolve(onRefresh ? onRefresh() : window.location.reload()).finally(() => {
          if (onRefresh) {
            setRefreshing(false);
            setPull(0);
          }
        });
      } else {
        setPull(0);
      }
      pullRef.current = 0;
    };

    root.addEventListener('touchstart', onStart, { passive: true });
    root.addEventListener('touchmove', onMove, { passive: false });
    root.addEventListener('touchend', onEnd, { passive: true });
    root.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      root.removeEventListener('touchstart', onStart);
      root.removeEventListener('touchmove', onMove);
      root.removeEventListener('touchend', onEnd);
      root.removeEventListener('touchcancel', onEnd);
    };
  }, [scrollRef, onRefresh, refreshing]);

  if (pull <= 0 && !refreshing) return null;
  const ready = pull >= THRESHOLD;
  return (
    <div
      className="fixed left-0 right-0 z-[60] flex justify-center pointer-events-none"
      style={{ top: `calc(env(safe-area-inset-top, 0px) + ${Math.max(8, pull - 30)}px)` }}
      aria-live="polite"
    >
      <div className="w-10 h-10 rounded-full bg-white shadow-lg border border-slate-200 flex items-center justify-center">
        <span
          className={`material-symbols-outlined text-[22px] text-primary ${refreshing ? 'animate-spin' : ''}`}
          style={refreshing ? undefined : { transform: `rotate(${pull * 3}deg)`, opacity: ready ? 1 : 0.6 }}
        >
          refresh
        </span>
      </div>
      <span className="sr-only">{refreshing ? 'Refreshing' : ready ? 'Release to refresh' : 'Pull to refresh'}</span>
    </div>
  );
}
