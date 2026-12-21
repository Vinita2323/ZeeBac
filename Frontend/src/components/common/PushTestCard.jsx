import { useState } from 'react';
import { requestNotificationPermission, getLastPushProblem } from '../../utils/notificationUtils';
import { VendorAPI, DeliveryAPI } from '../../services/api';

/**
 * "Test order alert": registers this phone for notifications and sends a real
 * ringing push to it, then says plainly whether it worked and, if not, why.
 * role: 'vendor' | 'delivery'
 */
export default function PushTestCard({ role }) {
  const [state, setState] = useState({ busy: false, ok: null, message: '' });
  const isRider = role === 'delivery';

  const run = async () => {
    setState({ busy: true, ok: null, message: 'Setting up notifications on this phone…' });
    const token = await requestNotificationPermission(role);
    if (!token) {
      setState({ busy: false, ok: false, message: getLastPushProblem() || 'Could not set up notifications on this phone.' });
      return;
    }
    setState({ busy: true, ok: null, message: 'Sending a test alert…' });
    try {
      const res = await (isRider ? DeliveryAPI : VendorAPI).pushTest();
      const tip = res?.success
        ? ' Close the app now and test again — it should still ring.' +
          (/Windows/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent)
            ? ' Nothing popped up? Turn on notifications for your browser in Windows Settings → System → Notifications.'
            : '')
        : '';
      setState({ busy: false, ok: Boolean(res?.success), message: `${res?.message || ''}${tip}` });
    } catch (err) {
      setState({ busy: false, ok: false, message: err.response?.data?.message || 'Could not send the test alert. Check your internet.' });
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3 text-left">
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
          <span className="material-symbols-outlined text-amber-600 text-[22px]">notifications_active</span>
        </div>
        <div className="min-w-0">
          <p className="font-black text-[14px] text-slate-900">{isRider ? 'Delivery alerts' : 'New order alerts'}</p>
          <p className="text-[12px] text-slate-500 leading-snug">
            {isRider
              ? 'Check that this phone rings for new delivery requests, even when the app is closed.'
              : 'Check that this phone rings for new orders, even when the app is closed.'}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={run}
        disabled={state.busy}
        className="w-full h-11 rounded-xl bg-slate-900 text-white text-[13px] font-bold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
      >
        <span className={`material-symbols-outlined text-[18px] ${state.busy ? 'animate-spin' : ''}`}>
          {state.busy ? 'progress_activity' : 'campaign'}
        </span>
        {state.busy ? 'Testing…' : 'Send test alert'}
      </button>
      {state.message && (
        <p
          className={`text-[12px] rounded-xl px-3 py-2 border ${
            state.ok === true
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : state.ok === false
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : 'bg-slate-50 border-slate-200 text-slate-600'
          }`}
        >
          {state.message}
        </p>
      )}
    </div>
  );
}
