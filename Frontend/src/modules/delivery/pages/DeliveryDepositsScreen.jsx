import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DeliveryAPI } from '../../../services/api';
import DeliveryBottomNav from '../components/DeliveryBottomNav';

const STATUS = {
  COMPLETED: { label: 'Accepted', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: 'check_circle' },
  PENDING: { label: 'Waiting for approval', cls: 'bg-amber-50 text-amber-800 border-amber-200', icon: 'schedule' },
  REJECTED: { label: 'Rejected', cls: 'bg-rose-50 text-rose-700 border-rose-200', icon: 'cancel' },
};
const FILTERS = [
  ['ALL', 'All'],
  ['PENDING', 'Waiting'],
  ['COMPLETED', 'Accepted'],
  ['REJECTED', 'Rejected'],
];

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const when = (d) =>
  d
    ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';

/** Rider: every cash deposit, with UTR, status and when admin accepted or rejected it. */
export default function DeliveryDepositsScreen() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('ALL');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await DeliveryAPI.getCashDeposits();
      if (res?.success) setData(res.data);
      else setError(res?.message || 'Could not load deposits');
    } catch (err) {
      setError(err.response?.data?.message || 'Could not load deposits');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const deposits = data?.deposits || [];
  const shown = useMemo(() => (filter === 'ALL' ? deposits : deposits.filter((d) => d.status === filter)), [deposits, filter]);
  const summary = data?.summary || {};

  return (
    <div className="min-h-screen bg-[#f5f6f8] text-slate-900 pb-24 font-sans">
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-md px-4 py-3 border-b border-slate-100 flex items-center justify-between shadow-2xs">
        <button
          onClick={() => navigate('/delivery/pocket')}
          className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-800 transition-all active:scale-95 cursor-pointer"
        >
          <span className="material-symbols-outlined text-[22px]">arrow_back</span>
        </button>
        <h2 className="font-display font-black text-sm text-slate-900">Cash Deposits</h2>
        <button
          onClick={load}
          className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-600 cursor-pointer"
          title="Refresh"
        >
          <span className={`material-symbols-outlined text-[20px] ${loading ? 'animate-spin' : ''}`}>refresh</span>
        </button>
      </header>

      <main className="max-w-[480px] mx-auto p-4 space-y-4 text-left">
        {/* Summary */}
        <div className="grid grid-cols-3 gap-2">
          {[
            ['Accepted', summary.totalAccepted, 'text-emerald-700'],
            ['Waiting', summary.totalPending, 'text-amber-700'],
            ['Rejected', summary.totalRejected, 'text-rose-600'],
          ].map(([label, value, cls]) => (
            <div key={label} className="bg-white rounded-2xl p-3 border border-slate-100 shadow-2xs">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</p>
              <p className={`font-display font-black text-[15px] mt-0.5 ${cls}`}>{money(value)}</p>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between bg-white rounded-2xl px-3.5 py-2.5 border border-amber-200 shadow-2xs">
          <span className="text-[12px] font-bold text-slate-700">Cash in hand right now</span>
          <span className="font-black text-amber-700">{money(summary.cashInHand)}</span>
        </div>

        {/* Filters */}
        <div className="flex gap-2 overflow-x-auto scrollbar-hide">
          {FILTERS.map(([k, l]) => (
            <button
              key={k}
              onClick={() => setFilter(k)}
              className={`shrink-0 h-8 px-3.5 rounded-full text-[12px] font-bold cursor-pointer transition-all ${
                filter === k ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-700'
              }`}
            >
              {l}
            </button>
          ))}
        </div>

        {/* List */}
        {loading && !data ? (
          <div className="py-16 flex justify-center">
            <div className="w-7 h-7 border-2 border-emerald-500/30 border-t-emerald-600 rounded-full animate-spin" />
          </div>
        ) : error ? (
          <div className="bg-rose-50 border border-rose-200 rounded-2xl p-4 text-center space-y-2">
            <p className="text-[13px] font-bold text-rose-800">{error}</p>
            <button onClick={load} className="px-4 py-2 rounded-xl bg-rose-600 text-white text-[12px] font-bold cursor-pointer">Try again</button>
          </div>
        ) : shown.length === 0 ? (
          <div className="py-16 text-center space-y-1">
            <span className="material-symbols-outlined text-slate-300 text-[44px]">receipt_long</span>
            <p className="font-bold text-slate-700">{filter === 'ALL' ? 'No deposits yet' : 'Nothing here'}</p>
            <p className="text-[12px] text-slate-500">Cash you deposit from Pocket shows up here.</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {shown.map((d) => {
              const st = STATUS[d.status] || STATUS.COMPLETED;
              return (
                <div key={d._id} className="bg-white rounded-2xl p-3.5 border border-slate-100 shadow-2xs space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-display font-black text-[17px] text-slate-900">{money(d.amount)}</p>
                      <p className="text-[11.5px] font-semibold text-slate-500">{d.methodLabel}</p>
                    </div>
                    <span className={`shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-full border text-[10.5px] font-black ${st.cls}`}>
                      <span className="material-symbols-outlined text-[14px]">{st.icon}</span>
                      {st.label}
                    </span>
                  </div>

                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11.5px]">
                    {d.utr && (
                      <>
                        <dt className="text-slate-500 font-semibold">UTR</dt>
                        <dd className="font-mono font-bold text-slate-800 break-all">{d.utr}</dd>
                      </>
                    )}
                    {!d.utr && d.reference && (
                      <>
                        <dt className="text-slate-500 font-semibold">Reference</dt>
                        <dd className="font-mono text-slate-700 break-all">{d.reference}</dd>
                      </>
                    )}
                    <dt className="text-slate-500 font-semibold">Submitted</dt>
                    <dd className="text-slate-800">{when(d.submittedAt)}</dd>
                    {d.status === 'COMPLETED' && (
                      <>
                        <dt className="text-slate-500 font-semibold">Accepted</dt>
                        <dd className="text-emerald-700 font-bold">{when(d.acceptedAt)}</dd>
                      </>
                    )}
                    {d.status === 'REJECTED' && (
                      <>
                        <dt className="text-slate-500 font-semibold">Rejected</dt>
                        <dd className="text-rose-600 font-bold">{when(d.rejectedAt)}</dd>
                      </>
                    )}
                    {d.verifiedBy && (
                      <>
                        <dt className="text-slate-500 font-semibold">Checked by</dt>
                        <dd className="text-slate-800">{d.verifiedBy}</dd>
                      </>
                    )}
                  </dl>

                  {d.status === 'PENDING' && (
                    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-2.5 py-1.5">
                      Your cash in hand clears once admin checks this UTR.
                    </p>
                  )}
                  {d.note && d.status !== 'PENDING' && (
                    <p className={`text-[11px] rounded-xl px-2.5 py-1.5 border ${d.status === 'REJECTED' ? 'text-rose-800 bg-rose-50 border-rose-200' : 'text-slate-600 bg-slate-50 border-slate-200'}`}>
                      {d.note}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>

      <DeliveryBottomNav />
    </div>
  );
}
