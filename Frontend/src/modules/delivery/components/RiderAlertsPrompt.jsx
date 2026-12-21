import { useEffect, useState } from 'react';
import { requestNotificationPermission } from '../../../utils/notificationUtils';
import { hasNativeShell } from '../../../services/nativeBridge';

const ASK_AGAIN_AFTER_MS = 3 * 24 * 3600 * 1000;
const pushSupported = () => typeof window !== 'undefined' && 'Notification' in window && 'serviceWorker' in navigator;

/**
 * Registers this phone for the rider's push notifications. Silent when alerts
 * are already allowed; otherwise asks once and stays quiet for three days after
 * "Later". `dismissKey` keeps separate screens from silencing each other.
 */
export default function RiderAlertsPrompt({ title, text, dismissKey, className = 'bottom-[60px]' }) {
  const [show, setShow] = useState(false);
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    if (!localStorage.getItem('zeebac_delivery_token')) return;
    // The rider app: native push, which asks for permission on its own.
    if (hasNativeShell()) {
      requestNotificationPermission('delivery').catch(() => {});
      return;
    }
    if (!pushSupported()) return;
    if (Notification.permission === 'granted') {
      requestNotificationPermission('delivery').catch(() => {}); // refresh / register token silently
    } else if (Notification.permission === 'default') {
      const dismissedAt = Number(localStorage.getItem(dismissKey) || 0);
      if (Date.now() - dismissedAt > ASK_AGAIN_AFTER_MS) setShow(true);
    }
  }, [dismissKey]);

  const dismiss = () => {
    localStorage.setItem(dismissKey, String(Date.now()));
    setShow(false);
  };
  const enable = async () => {
    setEnabling(true);
    await requestNotificationPermission('delivery').catch(() => null);
    setEnabling(false);
    setShow(false);
  };

  if (!show) return null;
  return (
    <div className={`fixed inset-x-0 z-50 px-3 pb-[env(safe-area-inset-bottom)] ${className}`}>
      <div className="max-w-[480px] mx-auto bg-white text-slate-900 border border-slate-200 rounded-2xl p-3 flex items-center gap-3 shadow-lg">
        <span className="w-9 h-9 rounded-full bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0"><span className="material-symbols-outlined text-[20px] text-amber-600">notifications_active</span></span>
        <div className="flex-1 min-w-0">
          <p className="text-xs font-black">{title}</p>
          <p className="text-[10.5px] text-slate-500 leading-snug">{text}</p>
        </div>
        <button onClick={dismiss} className="text-[11px] font-bold text-slate-500 hover:text-slate-800 px-1 cursor-pointer">Later</button>
        <button onClick={enable} disabled={enabling} className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black cursor-pointer disabled:opacity-60">
          {enabling ? '…' : 'Turn on'}
        </button>
      </div>
    </div>
  );
}
