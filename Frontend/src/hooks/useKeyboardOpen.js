import { useEffect, useState } from 'react';

// How much of the viewport has to be covered before we call it a keyboard and
// not a browser toolbar sliding away.
export const MIN_KEYBOARD_PX = 140;

// <input> types that never raise a keyboard.
const NON_TEXT_INPUTS = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image',
  'radio', 'range', 'reset', 'submit',
]);

export const isTextEntry = (el) => {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((el.type || 'text').toLowerCase());
  return false;
};

/**
 * Is the viewport covered by enough to be a keyboard rather than a toolbar?
 * @param {{height:number, offsetTop:number}} viewport visualViewport
 * @param {number} windowHeight window.innerHeight
 */
export const isViewportOccluded = (viewport, windowHeight) => {
  if (!viewport) return false;
  const covered = Number(windowHeight) - (Number(viewport.height) + Number(viewport.offsetTop || 0));
  return Number.isFinite(covered) && covered > MIN_KEYBOARD_PX;
};

/**
 * True while the on-screen keyboard is up.
 *
 * Two signals, because the browsers disagree on what a keyboard does to the
 * viewport:
 *
 *  - Focus. Whatever the browser does to the viewport, a focused text field is
 *    a keyboard on a touch device. This is the signal that catches Android,
 *    where the layout viewport itself shrinks -- `position: fixed; bottom: 0`
 *    is then pinned to the shrunken viewport, i.e. parked directly on top of
 *    the keyboard, which is the bug this exists to fix. Viewport measurements
 *    cannot see that case at all: innerHeight shrinks by the same amount, so
 *    the arithmetic reports nothing is covered.
 *
 *  - visualViewport occlusion. Catches iOS and anything else that leaves the
 *    layout viewport alone and merely covers part of it, including a keyboard
 *    raised without a focus event this document can see.
 *
 * Either one is enough. Used to hide fixed bottom chrome, which otherwise rides
 * up and sits above the keyboard.
 */
export default function useKeyboardOpen() {
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    let focused = isTextEntry(document.activeElement);
    let occluded = false;

    const apply = () => setIsOpen(focused || occluded);

    const onFocusIn = (e) => {
      focused = isTextEntry(e.target);
      apply();
    };
    const onFocusOut = () => {
      // Let focus land on its next target first, so moving between two fields
      // does not flash the nav back on in between.
      window.setTimeout(() => {
        focused = isTextEntry(document.activeElement);
        apply();
      }, 0);
    };

    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);

    const vv = window.visualViewport;
    const onViewport = () => {
      occluded = isViewportOccluded(vv, window.innerHeight);
      apply();
    };
    if (vv) {
      onViewport();
      vv.addEventListener('resize', onViewport);
      vv.addEventListener('scroll', onViewport);
    }

    apply();

    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      if (vv) {
        vv.removeEventListener('resize', onViewport);
        vv.removeEventListener('scroll', onViewport);
      }
    };
  }, []);

  return isOpen;
}
