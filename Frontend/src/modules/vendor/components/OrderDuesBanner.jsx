import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { VendorAPI } from '../../../services/api';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const fmt = (d) => (d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

/**
 * Shows unpaid extra-order charges ("dues") on the vendor dashboard / subscription page.
 * Renders nothing when the vendor owes nothing.
 */
export default function OrderDuesBanner({ className = '' }) {
  const navigate = useNavigate();
  const [dues, setDues] = useState(null);
  const [open, setOpen] = useState(false);
  const [paying, setPaying] = useState(false);
  const [message, setMessage] = useState(null); // { type, text }

  const load = useCallback(async () => {
    try {
      const res = await VendorAPI.getOrderDues();
      if (res.success) setDues(res.data);
    } catch {
      // banner is optional; never break the page
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const payNow = async () => {
    setPaying(true);
    setMessage(null);
    try {
      const res = await VendorAPI.payOrderDues();
      const ok = res.data?.remaining === 0;
      setMessage({ type: ok ? 'success' : 'warn', text: res.message });
      await load();
    } catch (err) {
      setMessage({ type: 'error', text: err.response?.data?.message || 'Payment failed. Please try again.' });
    } finally {
      setPaying(false);
    }
  };

  if (!dues || (dues.pendingCount === 0 && !dues.ordersPaused && !message)) return null;

  const paused = dues.ordersPaused;
  const cleared = dues.pendingCount === 0;
  const pct = dues.limit > 0 ? Math.min(100, Math.round((dues.pendingAmount / dues.limit) * 100)) : 0;

  if (cleared) {
    return message ? (
      <div className={`rounded-2xl p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-800 text-[13px] font-semibold flex items-center gap-2 ${className}`}>
        <span className="material-symbols-outlined text-[20px]">check_circle</span>
        {message.text}
      </div>
    ) : null;
  }

  return (
    <div
      className={`rounded-2xl border shadow-sm overflow-hidden ${paused ? 'bg-red-50 border-red-200' : 'bg-amber-50 border-amber-200'} ${className}`}
      role="alert"
    >
      <div className="p-4 flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="flex items-start gap-3 flex-1 min-w-0">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${paused ? 'bg-red-600 text-white' : 'bg-amber-500 text-white'}`}>
            <span className="material-symbols-outlined text-[22px]">{paused ? 'pause_circle' : 'account_balance_wallet'}</span>
          </div>
          <div className="min-w-0">
            <p className={`font-black text-[14.5px] ${paused ? 'text-red-900' : 'text-amber-900'}`}>
              {paused ? 'New online orders are paused' : 'Unpaid extra-order charges'}
            </p>
            <p className={`text-[12.5px] mt-0.5 ${paused ? 'text-red-800' : 'text-amber-800'}`}>
              You owe <strong>{inr(dues.pendingAmount)}</strong> for {dues.pendingCount} order{dues.pendingCount === 1 ? '' : 's'} beyond your free limit.
              {paused
                ? ' Customers can’t place new online orders until this is paid. Orders already placed are not affected.'
                : dues.limit > 0
                ? ` New online orders pause at ${inr(dues.limit)}.`
                : ''}
            </p>
            {dues.limit > 0 && (
              <div className="mt-2 h-1.5 rounded-full bg-white/70 overflow-hidden max-w-xs">
                <div className={`h-full ${paused ? 'bg-red-600' : 'bg-amber-500'}`} style={{ width: `${pct}%` }} />
              </div>
            )}
            <p className="text-[11.5px] text-slate-600 mt-1.5">
              {dues.shortfall > 0 ? (
                <>
                  You can&apos;t cover this yet (wallet {inr(dues.walletBalance ?? dues.payableBalance)}
                  {dues.salesBalance > 0 && <> + sales money {inr(dues.salesBalance)}</>}). Tap <strong>Add money</strong> to pay{' '}
                  <strong>{inr(dues.shortfall)}</strong> by UPI.
                </>
              ) : dues.salesBalance > 0 && (dues.walletBalance || 0) < dues.pendingAmount ? (
                <>
                  Tap <strong>Pay now</strong> to pay it from your sales money ({inr(dues.salesBalance)} available). It is deducted from what you can withdraw.
                </>
              ) : (
                <>
                  Tap <strong>Pay now</strong> to pay it from your wallet ({inr(dues.walletBalance ?? dues.payableBalance)}).
                </>
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          {dues.shortfall > 0 ? (
            <button
              onClick={() => navigate(`/vendor/wallet?add=${dues.shortfall}`)}
              className={`px-4 py-2.5 rounded-xl text-white text-[12.5px] font-bold cursor-pointer ${paused ? 'bg-red-600 hover:bg-red-700' : 'bg-amber-600 hover:bg-amber-700'}`}
            >
              Add money
            </button>
          ) : null}
          <button
            onClick={payNow}
            disabled={paying}
            className="px-4 py-2.5 rounded-xl bg-slate-900 text-white text-[12.5px] font-bold hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            {paying ? 'Paying…' : 'Pay now'}
          </button>
          <button
            onClick={() => setOpen((o) => !o)}
            className="px-3 py-2.5 rounded-xl bg-white border border-slate-200 text-slate-700 text-[12.5px] font-bold cursor-pointer"
            aria-expanded={open}
          >
            {open ? 'Hide' : 'Details'}
          </button>
        </div>
      </div>

      {message && (
        <p
          className={`mx-4 mb-3 text-[12.5px] font-semibold rounded-lg px-3 py-2 ${
            message.type === 'error' ? 'bg-red-100 text-red-800' : message.type === 'warn' ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-800'
          }`}
        >
          {message.text}
        </p>
      )}

      {open && (
        <div className="bg-white border-t border-slate-200 p-4 grid gap-4 md:grid-cols-2 text-[12.5px]">
          <div>
            <p className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 mb-2">Unpaid charges</p>
            <ul className="divide-y divide-slate-100">
              {dues.pending.map((p) => (
                <li key={p._id} className="py-1.5 flex justify-between gap-2">
                  <span>
                    <span className="font-mono font-bold">#{p.orderCode}</span>
                    <span className="text-slate-400"> · {fmt(p.completedAt)}</span>
                  </span>
                  <span className="font-bold text-red-700">{inr(p.chargeAmount)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 mb-2">Payment history</p>
            {dues.history.length === 0 ? (
              <p className="text-slate-500">No extra-order payments yet.</p>
            ) : (
              <ul className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
                {dues.history.map((h) => (
                  <li key={h._id} className="py-1.5 flex justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block truncate">{h.description}</span>
                      <span className="text-slate-400 text-[11px]">{fmt(h.createdAt)}</span>
                    </span>
                    <span className={`font-bold whitespace-nowrap ${h.type === 'debit' ? 'text-slate-900' : 'text-emerald-700'}`}>
                      {h.type === 'debit' ? '−' : '+'}
                      {inr(h.amount)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
