import { useEffect } from 'react';
import toast, { useToasterStore } from 'react-hot-toast';

/**
 * Only one toast on screen at a time: a new one replaces the one before it.
 * Without this, tapping "add" on an out-of-stock item ten times filled the
 * whole screen with ten identical cards running down the page.
 */
export default function ToastLimiter({ max = 1 }) {
  const { toasts } = useToasterStore();
  useEffect(() => {
    toasts
      .filter((t) => t.visible)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(max)
      .forEach((t) => toast.dismiss(t.id));
  }, [toasts, max]);
  return null;
}
