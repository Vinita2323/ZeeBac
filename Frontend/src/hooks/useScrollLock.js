import { useEffect } from 'react';

/**
 * Stops the page behind a modal from scrolling while `active` is true.
 *
 * Locks the window (html/body) and the app layouts' own scroll containers —
 * the vendor layout scrolls inside <main>, not the window, so locking the body
 * alone isn't enough there. Previous inline styles are restored on unlock.
 */
export default function useScrollLock(active) {
  useEffect(() => {
    if (!active) return undefined;
    const targets = [document.documentElement, document.body, ...document.querySelectorAll('main')];
    const previous = targets.map((el) => el.style.overflow);
    targets.forEach((el) => {
      el.style.overflow = 'hidden';
    });
    return () => {
      targets.forEach((el, i) => {
        el.style.overflow = previous[i];
      });
    };
  }, [active]);
}
