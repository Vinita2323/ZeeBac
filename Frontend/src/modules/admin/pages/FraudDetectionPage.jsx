import { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { toast } from 'react-hot-toast';
import { AdminAPI } from '../../../services/api';

// ── Display helpers ─────────────────────────────────────────
const STATUSES = ['Pending', 'Under Review', 'Resolved', 'False Positive'];
const CATEGORIES = [
  ['', 'All categories'],
  ['transaction', 'Transactions'],
  ['customer', 'Customers'],
  ['vendor', 'Vendors'],
  ['rider', 'Riders'],
  ['cashback_request', 'Cashback requests'],
  ['referral', 'Referrals'],
  ['cash_transaction', 'Cash transactions'],
];
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.filter(([k]) => k));

const SEVERITY_STYLE = {
  Critical: 'bg-red-100 text-red-700 border-red-200',
  High: 'bg-orange-100 text-orange-700 border-orange-200',
  Medium: 'bg-amber-100 text-amber-800 border-amber-200',
  Low: 'bg-slate-100 text-slate-600 border-slate-200',
};
const STATUS_STYLE = {
  Pending: 'bg-amber-50 text-amber-800 border-amber-200',
  'Under Review': 'bg-indigo-50 text-indigo-700 border-indigo-200',
  Resolved: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  'False Positive': 'bg-slate-100 text-slate-600 border-slate-200',
};
const RISK_STYLE = {
  Critical: { ring: 'border-red-500', text: 'text-red-600', abbr: 'CR' },
  High: { ring: 'border-orange-500', text: 'text-orange-600', abbr: 'HI' },
  Medium: { ring: 'border-amber-500', text: 'text-amber-600', abbr: 'MD' },
  Low: { ring: 'border-emerald-500', text: 'text-emerald-600', abbr: 'LO' },
};
const ACTION_LABEL = {
  TRANSACTION_REFUNDED: 'Transaction refunded',
  ORDER_REFUNDED: 'Order refunded',
  USER_SUSPENDED: 'Customer suspended',
  USER_BANNED: 'Customer banned',
  USER_REACTIVATED: 'Customer reactivated',
  VENDOR_SUSPENDED: 'Vendor suspended',
  VENDOR_REACTIVATED: 'Vendor reactivated',
  RIDER_SUSPENDED: 'Rider suspended',
  RIDER_REACTIVATED: 'Rider reactivated',
  FRAUD_ALERT_STATUS_CHANGED: 'Alert status changed',
  FRAUD_CONFIG_UPDATED: 'Fraud settings changed',
  FRAUD_SCAN_RUN: 'Manual fraud scan',
};

const inr = (n) => (n == null ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const fmt = (d) => (d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const errMsg = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

const Pill = ({ className, children }) => (
  <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10.5px] font-bold whitespace-nowrap ${className}`}>{children}</span>
);

// ── Settings definition ─────────────────────────────────────
const SETTINGS_GROUPS = [
  {
    title: 'General',
    fields: [
      ['enabled', 'Fraud detection enabled', 'Turn automatic scanning on or off.', 'bool'],
      ['lookbackHours', 'Look-back window (hours)', 'How far back each scan looks for daily-volume rules.'],
      ['scanIntervalMinutes', 'Scan every (minutes)', 'Background scan frequency. New transactions also trigger a scan.'],
    ],
  },
  {
    title: 'Transactions',
    fields: [
      ['highValueTxnAmount', 'High value transaction (₹)', 'Flag a single transaction at or above this amount.'],
      ['vendorTxnsPerHour', 'Vendor transactions per hour', 'Flag a vendor with more transactions than this in one hour.'],
      ['customerTxnsPerHour', 'Customer transactions per hour', 'Flag a customer with more transactions than this in one hour.'],
      ['samePairTxnsPerDay', 'Same customer at same vendor', 'Flag when one customer transacts this many times at one vendor in the window.'],
      ['identicalAmountTxnsPerDay', 'Repeated identical amounts', 'Flag a customer repeating the exact same amount this many times.'],
    ],
  },
  {
    title: 'Refunds',
    fields: [
      ['refundsPerEntity', 'Refunds per customer / vendor', 'Flag when refunds reach this count in the refund window.'],
      ['refundWindowDays', 'Refund window (days)', 'Period used for counting refunds.'],
    ],
  },
  {
    title: 'Cashback',
    fields: [
      ['maxCashbackPercent', 'Max cashback %', 'Flag a transaction giving more cashback % than this.'],
      ['customerCashbackPerDay', 'Customer cashback in window (₹)', 'Flag a customer earning this much cashback.'],
      ['vendorCashbackPerDay', 'Vendor cashback in window (₹)', 'Flag a vendor issuing this much cashback.'],
      ['cashbackRequestsPerCustomerPerDay', 'Cashback requests per customer', 'Flag a customer submitting more requests than this.'],
      ['cashbackRequestRejectionsPerCustomer', 'Rejected requests per customer', 'Flag a customer with this many rejected requests.'],
      ['cashbackRequestMaxDistanceMeters', 'Max distance from store (m)', 'Flag a request submitted farther than this from the store.'],
    ],
  },
  {
    title: 'Referrals, cash & riders',
    fields: [
      ['referralsPerReferrerPerDay', 'Referrals per referrer', 'Flag a referrer with more sign-ups than this in the window.'],
      ['highValueCashAmount', 'High value cash transaction (₹)', 'Flag a cash payment at or above this amount.'],
      ['vendorCashTxnsPerDay', 'Cash transactions per vendor', 'Flag a vendor with more cash transactions than this in the window.'],
      ['riderCashOverLimitPercent', 'Rider COD cash (% of limit)', 'Flag a rider whose cash in hand reaches this % of their limit.'],
    ],
  },
];

// ═════════════════════════════════════════════════════════════
export default function FraudDetectionPage() {
  const [tab, setTab] = useState('alerts');
  const [summary, setSummary] = useState(null);
  const [lastScanAt, setLastScanAt] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [selectedId, setSelectedId] = useState(null);

  const runScan = async () => {
    setScanning(true);
    try {
      const res = await AdminAPI.runFraudScan();
      toast.success(res.message || 'Scan complete');
      setRefreshKey((k) => k + 1);
    } catch (err) {
      toast.error(errMsg(err, 'Scan failed'));
    } finally {
      setScanning(false);
    }
  };

  const handleSummary = useCallback((s, scan) => {
    setSummary(s);
    setLastScanAt(scan);
  }, []);

  const risk = RISK_STYLE[summary?.riskLevel || 'Low'];

  return (
    <div className="space-y-5 animate-reveal text-left">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-[24px] font-black tracking-tight text-on-surface">Fraud Detection</h1>
          <p className="text-body-md text-on-surface-variant mt-1">
            Suspicious activity is flagged for review. Nothing is suspended or banned automatically.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-on-surface-variant hidden md:inline">Last scan: {fmt(lastScanAt)}</span>
          <button
            onClick={runScan}
            disabled={scanning}
            className="flex items-center gap-1.5 bg-slate-900 text-white px-4 py-2.5 rounded-xl font-bold text-[13px] hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
          >
            <span className={`material-symbols-outlined text-[18px] ${scanning ? 'animate-spin' : ''}`}>radar</span>
            {scanning ? 'Scanning…' : 'Run scan now'}
          </button>
        </div>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="col-span-2 lg:col-span-1 bg-white border border-outline-variant/10 rounded-2xl p-4 shadow-sm flex items-center gap-3">
          <div className={`w-12 h-12 rounded-full border-4 ${risk.ring} flex items-center justify-center shrink-0 ${summary?.riskLevel === 'Critical' ? 'animate-pulse' : ''}`}>
            <span className={`${risk.text} font-black`}>{risk.abbr}</span>
          </div>
          <div>
            <p className="text-[10.5px] font-bold uppercase tracking-wider text-on-surface-variant">Risk level</p>
            <p className="font-bold text-on-surface">{summary?.riskLevel || 'Low'}</p>
            <p className="text-[11px] text-on-surface-variant">{summary?.openCount ?? 0} open alerts</p>
          </div>
        </div>
        {STATUSES.map((s) => (
          <div key={s} className="bg-white border border-outline-variant/10 rounded-2xl p-4 shadow-sm">
            <p className="text-[10.5px] font-bold uppercase tracking-wider text-on-surface-variant">{s}</p>
            <p className="text-[22px] font-black text-on-surface mt-1">{summary?.byStatus?.[s] ?? 0}</p>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 bg-slate-100 p-1 rounded-2xl w-fit max-w-full overflow-x-auto">
        {[
          ['alerts', 'Alerts', 'warning'],
          ['audit', 'Audit log', 'history'],
          ['settings', 'Settings', 'tune'],
        ].map(([key, label, icon]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`px-4 py-2 rounded-xl text-[12.5px] font-bold flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
              tab === key ? 'bg-white text-primary shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <span className="material-symbols-outlined text-[17px]">{icon}</span>
            {label}
          </button>
        ))}
      </div>

      {tab === 'alerts' && (
        <AlertsTab
          refreshKey={refreshKey}
          onSummary={handleSummary}
          onOpen={setSelectedId}
        />
      )}
      {tab === 'audit' && <AuditTab refreshKey={refreshKey} />}
      {tab === 'settings' && <SettingsTab />}

      {selectedId && (
        <AlertDrawer
          id={selectedId}
          onClose={() => setSelectedId(null)}
          onChanged={() => setRefreshKey((k) => k + 1)}
        />
      )}
    </div>
  );
}

// ── Alerts list ─────────────────────────────────────────────
function AlertsTab({ refreshKey, onSummary, onOpen }) {
  const [filters, setFilters] = useState({ status: 'open', category: '', severity: '', search: '' });
  const [searchInput, setSearchInput] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ alerts: [], pagination: { pages: 1, total: 0 } });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => {
      setFilters((f) => ({ ...f, search: searchInput }));
      setPage(1);
    }, 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = { page, limit: 20 };
      Object.entries(filters).forEach(([k, v]) => v && (params[k] = v));
      const res = await AdminAPI.getFraudAlerts(params);
      if (res.success) {
        setData(res.data);
        onSummary(res.data.summary, res.data.lastScanAt);
      }
    } catch (err) {
      toast.error(errMsg(err, 'Failed to load alerts'));
    } finally {
      setLoading(false);
    }
  }, [filters, page, onSummary]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const setFilter = (k, v) => {
    setFilters((f) => ({ ...f, [k]: v }));
    setPage(1);
  };
  const selectCls = 'h-10 px-3 bg-white border border-outline-variant/30 rounded-xl text-[12.5px] font-semibold focus:outline-none focus:border-primary';

  return (
    <div className="bg-white border border-outline-variant/10 rounded-2xl shadow-sm overflow-hidden">
      <div className="p-4 border-b border-outline-variant/10 flex flex-wrap gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">search</span>
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search transaction ID, customer, vendor, rider…"
            className="w-full h-10 pl-9 pr-3 bg-slate-50 border border-outline-variant/30 rounded-xl text-[12.5px] focus:outline-none focus:border-primary"
          />
        </div>
        <select value={filters.status} onChange={(e) => setFilter('status', e.target.value)} className={selectCls}>
          <option value="open">Open (Pending + Under Review)</option>
          <option value="">All statuses</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={filters.category} onChange={(e) => setFilter('category', e.target.value)} className={selectCls}>
          {CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <select value={filters.severity} onChange={(e) => setFilter('severity', e.target.value)} className={selectCls}>
          <option value="">All severities</option>
          {['Critical', 'High', 'Medium', 'Low'].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] text-left border-collapse">
          <thead>
            <tr className="bg-[#f8f9fc] border-b border-outline-variant/10 text-[10.5px] font-bold uppercase tracking-wider text-on-surface-variant">
              <th className="py-3 px-4">Alert</th>
              <th className="py-3 px-3">Involved</th>
              <th className="py-3 px-3">Amount</th>
              <th className="py-3 px-3">Detected</th>
              <th className="py-3 px-3">Severity</th>
              <th className="py-3 px-3">Status</th>
              <th className="py-3 px-4 text-right"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant/10 text-[12.5px]">
            {data.alerts.map((a) => (
              <tr key={a._id} onClick={() => onOpen(a._id)} className="hover:bg-surface-container-low cursor-pointer align-top">
                <td className="py-3 px-4 max-w-[340px]">
                  <p className="font-bold text-on-surface">{a.title}</p>
                  <p className="text-[11.5px] text-on-surface-variant line-clamp-2 mt-0.5">{a.reason}</p>
                  <p className="text-[10.5px] text-slate-400 mt-1">
                    {CATEGORY_LABEL[a.category] || a.category}
                    {a.transactionId && <> · <span className="font-mono">{a.transactionId}</span></>}
                  </p>
                </td>
                <td className="py-3 px-3 text-[12px]">
                  {a.customerName && <p><span className="text-slate-400">Customer:</span> {a.customerName}</p>}
                  {a.vendorName && <p><span className="text-slate-400">Vendor:</span> {a.vendorName}</p>}
                  {a.riderName && <p><span className="text-slate-400">Rider:</span> {a.riderName}</p>}
                  {!a.customerName && !a.vendorName && !a.riderName && <span className="text-slate-400">—</span>}
                </td>
                <td className="py-3 px-3 font-mono font-bold whitespace-nowrap">{inr(a.amount)}</td>
                <td className="py-3 px-3 text-[11.5px] whitespace-nowrap">
                  {fmt(a.lastDetectedAt)}
                  {a.occurrences > 1 && <p className="text-slate-400">seen {a.occurrences}×</p>}
                </td>
                <td className="py-3 px-3"><Pill className={SEVERITY_STYLE[a.severity]}>{a.severity}</Pill></td>
                <td className="py-3 px-3"><Pill className={STATUS_STYLE[a.status]}>{a.status}</Pill></td>
                <td className="py-3 px-4 text-right">
                  <span className="text-primary font-bold text-[12px] inline-flex items-center gap-0.5">
                    Investigate <span className="material-symbols-outlined text-[16px]">chevron_right</span>
                  </span>
                </td>
              </tr>
            ))}
            {!loading && data.alerts.length === 0 && (
              <tr>
                <td colSpan={7} className="py-12 text-center text-on-surface-variant">No alerts match these filters.</td>
              </tr>
            )}
            {loading && data.alerts.length === 0 && (
              <tr>
                <td colSpan={7} className="py-12 text-center text-on-surface-variant">Loading alerts…</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Pager page={page} pages={data.pagination?.pages || 1} total={data.pagination?.total || 0} onPage={setPage} />
    </div>
  );
}

function Pager({ page, pages, total, onPage }) {
  if (pages <= 1) return <div className="px-4 py-3 text-[11.5px] text-on-surface-variant border-t border-outline-variant/10">{total} total</div>;
  return (
    <div className="flex-wrap gap-2 flex items-center justify-between px-4 py-3 border-t border-outline-variant/10 text-[12px]">
      <span className="text-on-surface-variant">{total} total · page {page} of {pages}</span>
      <div className="flex gap-2">
        <button disabled={page <= 1} onClick={() => onPage(page - 1)} className="px-3 py-1.5 rounded-lg border border-outline-variant/30 font-bold disabled:opacity-40 cursor-pointer">Previous</button>
        <button disabled={page >= pages} onClick={() => onPage(page + 1)} className="px-3 py-1.5 rounded-lg border border-outline-variant/30 font-bold disabled:opacity-40 cursor-pointer">Next</button>
      </div>
    </div>
  );
}

// ── Investigation drawer ────────────────────────────────────
function AlertDrawer({ id, onClose, onChanged }) {
  const navigate = useNavigate();
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState('');
  const [statusDialog, setStatusDialog] = useState(null); // target status
  const [actionDialog, setActionDialog] = useState(null); // { action, label, accountType, accountId, transactionId }
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await AdminAPI.getFraudAlertDetail(id);
      if (res.success) setDetail(res.data);
    } catch (err) {
      toast.error(errMsg(err, 'Failed to load alert'));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const afterChange = async () => {
    await load();
    onChanged();
  };

  const changeStatus = async (status, text = '') => {
    setBusy(true);
    try {
      const res = await AdminAPI.updateFraudAlertStatus(id, status, text);
      toast.success(res.message);
      setStatusDialog(null);
      await afterChange();
    } catch (err) {
      toast.error(errMsg(err, 'Could not update status'));
    } finally {
      setBusy(false);
    }
  };

  const addNote = async () => {
    if (!note.trim()) return;
    setBusy(true);
    try {
      await AdminAPI.addFraudAlertNote(id, note.trim());
      setNote('');
      await load();
    } catch (err) {
      toast.error(errMsg(err, 'Could not add note'));
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (reason) => {
    setBusy(true);
    try {
      const { action, accountType, accountId, transactionId } = actionDialog;
      const res = await AdminAPI.takeFraudAlertAction(id, { action, accountType, accountId, transactionId, reason });
      toast.success(res.message || 'Action completed');
      setActionDialog(null);
      await afterChange();
    } catch (err) {
      toast.error(errMsg(err, 'Action failed'));
    } finally {
      setBusy(false);
    }
  };

  const a = detail?.alert;
  const underReview = a?.status === 'Under Review';
  const closed = a && ['Resolved', 'False Positive'].includes(a.status);
  const { customer, vendor, rider } = detail?.accounts || {};

  const accounts = [
    customer && { type: 'User', label: 'Customer', id: customer._id, name: customer.name, sub: `${customer.phone || ''} ${customer.zeebacId ? '· ' + customer.zeebacId : ''}`, status: customer.status, suspended: customer.status !== 'Active', canBan: customer.status !== 'Banned', link: `/admin/users/${customer._id}` },
    vendor && { type: 'Vendor', label: 'Vendor', id: vendor._id, name: vendor.storeName, sub: `${vendor.ownerName || ''} ${vendor.phone ? '· ' + vendor.phone : ''}`, status: vendor.status, suspended: vendor.status === 'Suspended', link: `/admin/vendors/${vendor._id}` },
    rider && { type: 'DeliveryPartner', label: 'Rider', id: rider._id, name: rider.name, sub: `${rider.phone || ''} · Cash in hand ${inr(rider.cashInHand)}`, status: rider.isSuspended ? 'Suspended' : rider.applicationStatus, suspended: rider.isSuspended, link: '/admin/delivery-partners' },
  ].filter(Boolean);

  // Portal: the page wrapper's CSS transform would otherwise trap this fixed panel inside the page.
  return createPortal(
    <div className="fixed inset-0 z-[100] flex justify-end">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative w-full max-w-2xl h-full bg-[#f8f9fc] shadow-2xl overflow-y-auto">
        <div className="sticky top-0 z-10 bg-white border-b border-outline-variant/10 px-5 py-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10.5px] font-bold uppercase tracking-wider text-on-surface-variant">Fraud investigation</p>
            <h2 className="font-display font-black text-[18px] text-on-surface leading-tight">{a?.title || 'Loading…'}</h2>
            {a && (
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                <Pill className={SEVERITY_STYLE[a.severity]}>{a.severity}</Pill>
                <Pill className={STATUS_STYLE[a.status]}>{a.status}</Pill>
                <Pill className="bg-white text-slate-600 border-slate-200">{CATEGORY_LABEL[a.category] || a.category}</Pill>
              </div>
            )}
          </div>
          <button onClick={onClose} className="w-9 h-9 rounded-xl hover:bg-slate-100 flex items-center justify-center shrink-0 cursor-pointer">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        {loading && !detail ? (
          <p className="p-6 text-center text-on-surface-variant">Loading…</p>
        ) : a ? (
          <div className="p-5 space-y-4">
            {/* Status workflow */}
            <Section title="Review status">
              <div className="flex flex-wrap gap-2">
                {a.status === 'Pending' && (
                  <button disabled={busy} onClick={() => changeStatus('Under Review')} className="px-3.5 py-2 rounded-xl bg-indigo-600 text-white text-[12.5px] font-bold hover:bg-indigo-700 disabled:opacity-50 cursor-pointer">
                    Start review
                  </button>
                )}
                {!closed && (
                  <>
                    <button disabled={busy} onClick={() => setStatusDialog('Resolved')} className="px-3.5 py-2 rounded-xl bg-emerald-600 text-white text-[12.5px] font-bold hover:bg-emerald-700 disabled:opacity-50 cursor-pointer">
                      Mark resolved
                    </button>
                    <button disabled={busy} onClick={() => setStatusDialog('False Positive')} className="px-3.5 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-[12.5px] font-bold hover:bg-slate-50 disabled:opacity-50 cursor-pointer">
                      False positive
                    </button>
                  </>
                )}
                {closed && (
                  <button disabled={busy} onClick={() => changeStatus('Under Review', 'Reopened for review')} className="px-3.5 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-[12.5px] font-bold hover:bg-slate-50 disabled:opacity-50 cursor-pointer">
                    Reopen
                  </button>
                )}
              </div>
              {a.assignedToName && <p className="text-[11.5px] text-on-surface-variant mt-2">Reviewer: {a.assignedToName}</p>}
              {a.resolutionNote && <p className="text-[12px] mt-2 bg-slate-50 border border-slate-200 rounded-lg p-2.5"><b>Outcome:</b> {a.resolutionNote}</p>}
            </Section>

            {/* Reason & details */}
            <Section title="Why this was flagged">
              <p className="text-[13px] text-on-surface">{a.reason}</p>
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2.5 mt-3 text-[12.5px]">
                <Field label="Transaction ID" value={a.transactionId} mono />
                <Field label="Amount" value={inr(a.amount)} mono />
                <Field label="Customer" value={[a.customerName, a.customerPhone].filter(Boolean).join(' · ')} />
                <Field label="Vendor" value={a.vendorName} />
                {a.riderName && <Field label="Rider" value={a.riderName} />}
                <Field label="Activity date" value={fmt(a.occurredAt)} />
                <Field label="First detected" value={fmt(a.firstDetectedAt)} />
                <Field label="Last detected" value={`${fmt(a.lastDetectedAt)}${a.occurrences > 1 ? ` (${a.occurrences}×)` : ''}`} />
              </dl>
              {a.metrics && Object.keys(a.metrics).length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-3">
                  {Object.entries(a.metrics).map(([k, v]) => (
                    <span key={k} className="text-[10.5px] font-mono bg-slate-100 text-slate-700 px-2 py-0.5 rounded">
                      {k}: {Array.isArray(v) ? v.join(', ') : String(v)}
                    </span>
                  ))}
                </div>
              )}
            </Section>

            {/* Accounts */}
            {accounts.length > 0 && (
              <Section title="Accounts involved">
                {!underReview && !closed && (
                  <p className="text-[11.5px] text-indigo-800 bg-indigo-50 border border-indigo-100 rounded-lg px-3 py-2 mb-3">
                    Start a review before suspending accounts or refunding transactions.
                  </p>
                )}
                <div className="space-y-2.5">
                  {accounts.map((acc) => (
                    <div key={acc.type} className="flex flex-wrap items-center justify-between gap-2 border border-slate-200 rounded-xl p-3 bg-white">
                      <div className="min-w-0">
                        <p className="text-[10.5px] font-bold uppercase text-slate-400">{acc.label}</p>
                        <button onClick={() => navigate(acc.link)} className="font-bold text-[13px] text-on-surface hover:text-primary hover:underline cursor-pointer text-left">
                          {acc.name || '—'}
                        </button>
                        <p className="text-[11px] text-on-surface-variant">{acc.sub}</p>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Pill className={acc.suspended ? 'bg-red-50 text-red-700 border-red-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}>{acc.status}</Pill>
                        {acc.suspended ? (
                          <ActionBtn disabled={!underReview} onClick={() => setActionDialog({ action: 'reactivate_account', accountType: acc.type, accountId: acc.id, label: `Reactivate ${acc.label.toLowerCase()} ${acc.name || ''}` })}>
                            Reactivate
                          </ActionBtn>
                        ) : (
                          <ActionBtn danger disabled={!underReview} onClick={() => setActionDialog({ action: 'suspend_account', accountType: acc.type, accountId: acc.id, label: `Suspend ${acc.label.toLowerCase()} ${acc.name || ''}` })}>
                            Suspend
                          </ActionBtn>
                        )}
                        {acc.type === 'User' && acc.canBan && (
                          <ActionBtn danger disabled={!underReview} onClick={() => setActionDialog({ action: 'ban_account', accountType: acc.type, accountId: acc.id, label: `Ban customer ${acc.name || ''}` })}>
                            Ban
                          </ActionBtn>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {/* Transactions */}
            {detail.transactions?.length > 0 && (
              <Section title={`Related transactions (${detail.transactions.length})`}>
                <div className="overflow-x-auto -mx-1">
                  <table className="w-full min-w-[520px] text-[12px]">
                    <thead>
                      <tr className="text-[10px] uppercase text-slate-400 text-left">
                        <th className="py-1.5 px-1">Transaction</th>
                        <th className="py-1.5 px-1">Amount</th>
                        <th className="py-1.5 px-1">Cashback</th>
                        <th className="py-1.5 px-1">Status</th>
                        <th className="py-1.5 px-1"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detail.transactions.map((t) => (
                        <tr key={t._id}>
                          <td className="py-2 px-1">
                            <p className="font-mono font-bold">{t.transactionId}</p>
                            <p className="text-[10.5px] text-slate-400">{fmt(t.createdAt)} · {t.paymentMethod}</p>
                          </td>
                          <td className="py-2 px-1 font-mono">{inr(t.amount)}</td>
                          <td className="py-2 px-1 font-mono">{inr(t.cashbackAmount)} <span className="text-slate-400">({t.cashbackPercent ?? 0}%)</span></td>
                          <td className="py-2 px-1">{t.status}</td>
                          <td className="py-2 px-1 text-right">
                            {t.status === 'Approved' && (
                              <ActionBtn danger disabled={!underReview} onClick={() => setActionDialog({ action: 'refund_transaction', transactionId: t._id, label: `Refund ${t.transactionId} (${inr(t.amount)}) and reverse ${inr(t.cashbackAmount)} cashback` })}>
                                Refund
                              </ActionBtn>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Section>
            )}

            {detail.cashbackRequest && (
              <Section title="Cashback request">
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-[12.5px]">
                  <Field label="Amount" value={inr(detail.cashbackRequest.amount)} />
                  <Field label="Status" value={detail.cashbackRequest.status} />
                  <Field label="Bill number" value={detail.cashbackRequest.billNumber} />
                  <Field label="Distance from store" value={detail.cashbackRequest.distanceFromVendorMeters != null ? `${Math.round(detail.cashbackRequest.distanceFromVendorMeters)} m` : '—'} />
                </dl>
                {detail.cashbackRequest.billImageUrl && (
                  <a href={detail.cashbackRequest.billImageUrl} target="_blank" rel="noreferrer" className="text-primary text-[12px] font-bold hover:underline mt-2 inline-block">
                    View bill image
                  </a>
                )}
              </Section>
            )}

            {detail.otherAlerts?.length > 0 && (
              <Section title="Other alerts for these accounts">
                <div className="space-y-1.5">
                  {detail.otherAlerts.map((o) => (
                    <div key={o._id} className="flex items-center justify-between gap-2 text-[12px]">
                      <span className="truncate">{o.title}</span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        <span className="text-slate-400 text-[11px]">{fmt(o.lastDetectedAt)}</span>
                        <Pill className={STATUS_STYLE[o.status]}>{o.status}</Pill>
                      </span>
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {/* Notes */}
            <Section title="Investigation notes">
              <div className="space-y-2 mb-3">
                {(a.notes || []).length === 0 && <p className="text-[12px] text-on-surface-variant">No notes yet.</p>}
                {(a.notes || []).map((n, i) => (
                  <div key={i} className="bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                    <p className="text-[12.5px] whitespace-pre-wrap">{n.text}</p>
                    <p className="text-[10.5px] text-slate-400 mt-1">{n.adminName} · {fmt(n.at)}</p>
                  </div>
                ))}
              </div>
              <div className="flex gap-2">
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && addNote()}
                  placeholder="Add a finding, e.g. called the vendor, bill verified…"
                  className="flex-1 h-10 px-3 bg-white border border-outline-variant/30 rounded-xl text-[12.5px] focus:outline-none focus:border-primary"
                />
                <button disabled={busy || !note.trim()} onClick={addNote} className="px-4 rounded-xl bg-slate-900 text-white text-[12.5px] font-bold disabled:opacity-40 cursor-pointer">
                  Add
                </button>
              </div>
            </Section>

            {/* History */}
            <Section title="History">
              <ul className="space-y-1.5 text-[12px]">
                <li className="text-on-surface-variant">{fmt(a.firstDetectedAt)} — Alert created by the system</li>
                {[...(a.statusHistory || []).map((h) => ({ at: h.at, text: `${h.adminName}: ${h.from} → ${h.to}${h.note ? ` — "${h.note}"` : ''}` })),
                  ...(a.actionsTaken || []).map((x) => ({ at: x.at, text: `${x.adminName}: ${x.detail}`, action: true }))]
                  .sort((x, y) => new Date(x.at) - new Date(y.at))
                  .map((h, i) => (
                    <li key={i} className={h.action ? 'text-red-700 font-semibold' : 'text-on-surface'}>
                      {fmt(h.at)} — {h.text}
                    </li>
                  ))}
              </ul>
            </Section>
          </div>
        ) : (
          <p className="p-6 text-center text-on-surface-variant">Alert not found.</p>
        )}
      </div>

      {statusDialog && (
        <ReasonDialog
          title={`Mark as ${statusDialog}`}
          description={statusDialog === 'False Positive' ? 'Explain why this activity is legitimate.' : 'Summarise what you found and what was done.'}
          confirmLabel={`Mark ${statusDialog}`}
          busy={busy}
          onCancel={() => setStatusDialog(null)}
          onConfirm={(text) => changeStatus(statusDialog, text)}
        />
      )}
      {actionDialog && (
        <ReasonDialog
          title="Confirm action"
          description={actionDialog.label}
          confirmLabel="Confirm"
          danger={actionDialog.action !== 'reactivate_account'}
          busy={busy}
          onCancel={() => setActionDialog(null)}
          onConfirm={runAction}
        />
      )}
    </div>,
    document.body
  );
}

const Section = ({ title, children }) => (
  <div className="bg-white border border-outline-variant/10 rounded-2xl p-4 shadow-2xs">
    <h3 className="text-[10.5px] font-bold uppercase tracking-wider text-on-surface-variant mb-2.5">{title}</h3>
    {children}
  </div>
);

const Field = ({ label, value, mono }) => (
  <div className="min-w-0">
    <dt className="text-[10.5px] text-slate-400 font-semibold">{label}</dt>
    <dd className={`text-on-surface font-semibold break-words ${mono ? 'font-mono' : ''}`}>{value || '—'}</dd>
  </div>
);

const ActionBtn = ({ danger, disabled, onClick, children }) => (
  <button
    disabled={disabled}
    onClick={onClick}
    title={disabled ? 'Start a review first' : undefined}
    className={`px-2.5 py-1 rounded-lg text-[11.5px] font-bold border disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
      danger ? 'border-red-200 text-red-700 hover:bg-red-50' : 'border-emerald-200 text-emerald-700 hover:bg-emerald-50'
    }`}
  >
    {children}
  </button>
);

function ReasonDialog({ title, description, confirmLabel, danger, busy, onCancel, onConfirm }) {
  const [text, setText] = useState('');
  const valid = text.trim().length >= 5;
  return (
    <div className="fixed inset-0 z-[60] bg-black/50 flex items-center justify-center p-4">
      <div className="max-h-[90dvh] overflow-y-auto overscroll-contain bg-white rounded-2xl max-w-md w-full p-5 shadow-xl">
        <h3 className="font-bold text-[16px] text-on-surface">{title}</h3>
        <p className="text-[12.5px] text-on-surface-variant mt-1">{description}</p>
        <textarea
          autoFocus
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Reason (required, saved to the audit log)"
          className="w-full mt-3 px-3 py-2 bg-slate-50 border border-outline-variant/30 rounded-xl text-[13px] focus:outline-none focus:border-primary"
        />
        <div className="flex gap-2 mt-3">
          <button onClick={onCancel} className="flex-1 py-2.5 rounded-xl border border-slate-300 font-bold text-[13px] cursor-pointer">Cancel</button>
          <button
            disabled={!valid || busy}
            onClick={() => onConfirm(text.trim())}
            className={`flex-1 py-2.5 rounded-xl text-white font-bold text-[13px] disabled:opacity-40 cursor-pointer ${danger ? 'bg-red-600 hover:bg-red-700' : 'bg-slate-900 hover:bg-slate-800'}`}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Audit log ───────────────────────────────────────────────
function AuditTab({ refreshKey }) {
  const [action, setAction] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ logs: [], pagination: {} });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    AdminAPI.getFraudAuditLogs({ page, limit: 25, ...(action ? { action } : {}) })
      .then((res) => alive && res.success && setData(res.data))
      .catch((err) => toast.error(errMsg(err, 'Failed to load audit log')))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [action, page, refreshKey]);

  return (
    <div className="bg-white border border-outline-variant/10 rounded-2xl shadow-sm overflow-hidden">
      <div className="p-4 border-b border-outline-variant/10 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[12.5px] text-on-surface-variant">Every refund, suspension, ban, alert review and settings change by an admin.</p>
        <select
          value={action}
          onChange={(e) => {
            setAction(e.target.value);
            setPage(1);
          }}
          className="h-10 px-3 bg-white border border-outline-variant/30 rounded-xl text-[12.5px] font-semibold"
        >
          <option value="">All actions</option>
          {Object.entries(ACTION_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-[12.5px]">
          <thead>
            <tr className="bg-[#f8f9fc] text-[10.5px] font-bold uppercase tracking-wider text-on-surface-variant">
              <th className="py-3 px-4">When</th>
              <th className="py-3 px-3">Admin</th>
              <th className="py-3 px-3">Action</th>
              <th className="py-3 px-3">Target</th>
              <th className="py-3 px-3">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant/10">
            {data.logs.map((l) => (
              <tr key={l._id} className="align-top">
                <td className="py-2.5 px-4 whitespace-nowrap text-[11.5px]">{fmt(l.createdAt)}</td>
                <td className="py-2.5 px-3">{l.adminName}</td>
                <td className="py-2.5 px-3 font-semibold">{ACTION_LABEL[l.action] || l.action}</td>
                <td className="py-2.5 px-3 text-[11.5px]">
                  {l.entityType}
                  {l.meta?.name && <p className="font-semibold">{l.meta.name}</p>}
                  {l.entityId && <p className="font-mono text-slate-400 break-all">{l.entityId}</p>}
                </td>
                <td className="py-2.5 px-3 text-[11.5px] max-w-[320px]">
                  {l.amount != null && <p>Amount: {inr(l.amount)}</p>}
                  {l.before?.status && <p>{l.before.status} → {l.after?.status}</p>}
                  {l.action === 'FRAUD_CONFIG_UPDATED' && l.after && (
                    <p>{Object.entries(l.after).map(([k, v]) => `${k}: ${l.before?.[k]} → ${v}`).join(', ')}</p>
                  )}
                  {(l.meta?.reason || l.meta?.note) && <p className="text-on-surface-variant">&ldquo;{l.meta.reason || l.meta.note}&rdquo;</p>}
                  {l.meta?.alertTitle && <p className="text-indigo-700">From alert: {l.meta.alertTitle}</p>}
                </td>
              </tr>
            ))}
            {!loading && data.logs.length === 0 && (
              <tr><td colSpan={5} className="py-10 text-center text-on-surface-variant">No audit entries yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager page={page} pages={data.pagination?.pages || 1} total={data.pagination?.total || 0} onPage={setPage} />
    </div>
  );
}

// ── Settings ────────────────────────────────────────────────
function SettingsTab() {
  const [form, setForm] = useState(null);
  const [defaults, setDefaults] = useState({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    AdminAPI.getFraudConfig()
      .then((res) => {
        if (res.success) {
          setForm(res.data);
          setDefaults(res.defaults || {});
        }
      })
      .catch((err) => toast.error(errMsg(err, 'Failed to load settings')));
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const payload = {};
      SETTINGS_GROUPS.forEach((g) => g.fields.forEach(([k]) => (payload[k] = form[k])));
      const res = await AdminAPI.updateFraudConfig(payload);
      setForm(res.data);
      toast.success(res.message || 'Saved');
    } catch (err) {
      toast.error(errMsg(err, 'Could not save settings'));
    } finally {
      setSaving(false);
    }
  };

  if (!form) return <p className="text-center text-on-surface-variant py-10">Loading settings…</p>;

  return (
    <div className="space-y-4">
      <p className="text-[12.5px] text-on-surface-variant bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
        These thresholds only decide what gets <b>flagged for review</b>. No account is suspended, banned or refunded automatically.
      </p>
      {SETTINGS_GROUPS.map((g) => (
        <div key={g.title} className="bg-white border border-outline-variant/10 rounded-2xl p-5 shadow-sm">
          <h3 className="font-bold text-[14px] text-on-surface mb-3">{g.title}</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {g.fields.map(([key, label, help, kind]) => (
              <label key={key} className="block">
                <span className="text-[12.5px] font-bold text-on-surface">{label}</span>
                {kind === 'bool' ? (
                  <div className="mt-1.5 flex items-center gap-2">
                    <input type="checkbox" checked={!!form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.checked })} className="w-4 h-4 accent-purple-700" />
                    <span className="text-[12.5px]">{form[key] ? 'On' : 'Off'}</span>
                  </div>
                ) : (
                  <input
                    type="number"
                    min="0"
                    value={form[key] ?? ''}
                    onChange={(e) => setForm({ ...form, [key]: e.target.value === '' ? '' : Number(e.target.value) })}
                    className="mt-1.5 w-full h-10 px-3 bg-slate-50 border border-outline-variant/30 rounded-xl text-[13px] font-mono focus:outline-none focus:border-primary"
                  />
                )}
                <span className="block text-[11px] text-on-surface-variant mt-1">
                  {help}
                  {defaults[key] != null && kind !== 'bool' && <> Default: {defaults[key]}.</>}
                </span>
              </label>
            ))}
          </div>
        </div>
      ))}
      <div className="flex justify-end">
        <button onClick={save} disabled={saving} className="px-6 py-2.5 rounded-xl bg-primary text-white font-bold text-[13px] disabled:opacity-50 cursor-pointer">
          {saving ? 'Saving…' : 'Save settings'}
        </button>
      </div>
    </div>
  );
}
