import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AdminAPI } from '../../../services/api';

// Renders popups on document.body so they are centred on the screen and cover the
// whole app. (The page wrapper is animated with a CSS transform, which would otherwise
// make `position: fixed` relative to the page instead of the viewport.)
function ModalPortal({ onClose, children }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100] bg-slate-900/60 backdrop-blur-[2px] flex items-center justify-center p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}
    >
      {children}
    </div>,
    document.body
  );
}

// Number input + Save button for a single setting. The button is only active when the value
// differs from what is saved; otherwise it shows a calm "Saved" state.
const ACCENTS = {
  emerald: { btn: 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/25', ring: 'border-emerald-300 focus:border-emerald-600 focus:ring-emerald-500/20', dirty: 'border-emerald-500 ring-2 ring-emerald-500/20' },
  amber: { btn: 'bg-amber-600 hover:bg-amber-700 shadow-amber-600/25', ring: 'border-amber-300 focus:border-amber-600 focus:ring-amber-500/20', dirty: 'border-amber-500 ring-2 ring-amber-500/20' },
};

function SettingSaveControl({ value, savedValue, onChange, onSave, saving, prefix, suffix, max, accent = 'emerald', label }) {
  const a = ACCENTS[accent] || ACCENTS.emerald;
  const empty = value === '' || value === null || value === undefined;
  const dirty = !empty && Number(value) !== Number(savedValue);
  const invalid = !empty && (Number(value) < 0 || (max != null && Number(value) > max));
  const canSave = dirty && !invalid && !saving;

  return (
    <div className="flex flex-col items-stretch sm:items-end gap-1 shrink-0">
      <div className="flex items-center gap-2">
        {prefix && <span className="text-[14px] font-bold text-gray-600">{prefix}</span>}
        <input
          type="number"
          min="0"
          max={max}
          step="1"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && canSave && onSave()}
          className={`w-24 h-10 px-3 rounded-xl border bg-white text-[14px] font-bold text-center focus:outline-none focus:ring-2 transition-all ${
            invalid ? 'border-red-400 ring-2 ring-red-500/20' : dirty ? a.dirty : a.ring
          }`}
          aria-label={label}
        />
        {suffix && <span className="text-[12.5px] font-semibold text-gray-600">{suffix}</span>}
        <button
          onClick={onSave}
          disabled={!canSave}
          className={`h-10 min-w-[92px] px-4 rounded-xl text-[12.5px] font-bold flex items-center justify-center gap-1 transition-all ${
            canSave
              ? `${a.btn} text-white shadow-md cursor-pointer`
              : dirty || saving
              ? 'bg-gray-200 text-gray-500 cursor-not-allowed'
              : 'bg-white/70 text-gray-500 border border-gray-200 cursor-default'
          }`}
        >
          {saving ? (
            'Saving…'
          ) : dirty ? (
            'Save'
          ) : (
            <>
              <span className="material-symbols-outlined text-[16px] text-emerald-600">check</span>
              Saved
            </>
          )}
        </button>
      </div>
      <div className="h-4 text-[11px] font-semibold text-right">
        {invalid ? (
          <span className="text-red-600">Enter a value between 0 and {max ?? '∞'}</span>
        ) : dirty ? (
          <span className="text-gray-500">
            Unsaved change (was {prefix}{savedValue}{suffix ? ` ${suffix}` : ''}) ·{' '}
            <button type="button" onClick={() => onChange(savedValue)} className="underline hover:text-gray-800 cursor-pointer">
              Undo
            </button>
          </span>
        ) : null}
      </div>
    </div>
  );
}

// Tick features from the list used across all plans, or add a new one (which is ticked right away).
function FeaturePicker({ catalog, selected, onChange }) {
  const [newFeature, setNewFeature] = useState('');
  const [extra, setExtra] = useState([]); // features added in this form, not yet saved on any plan
  const norm = (f) => String(f).trim().toLowerCase();
  const isSelected = (f) => selected.some((s) => norm(s) === norm(f));

  // Catalog + anything already on this plan + anything added now, without duplicates.
  const options = [];
  for (const f of [...catalog, ...selected, ...extra]) {
    if (f && !options.some((o) => norm(o) === norm(f))) options.push(f);
  }

  const toggle = (f) => onChange(isSelected(f) ? selected.filter((s) => norm(s) !== norm(f)) : [...selected, f]);

  const add = () => {
    const f = newFeature.trim();
    if (!f) return;
    if (!options.some((o) => norm(o) === norm(f))) setExtra((x) => [...x, f]);
    if (!isSelected(f)) onChange([...selected, f]);
    setNewFeature('');
  };

  return (
    <div className="rounded-xl border border-gray-200 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 bg-gray-50 border-b border-gray-200 text-[11.5px]">
        <span className="font-semibold text-gray-600">
          {selected.length} of {options.length} selected
        </span>
        <span className="flex gap-3">
          <button type="button" onClick={() => onChange([...options])} className="font-bold text-purple-700 hover:underline cursor-pointer">
            Select all
          </button>
          <button type="button" onClick={() => onChange([])} className="font-bold text-gray-500 hover:underline cursor-pointer">
            Clear
          </button>
        </span>
      </div>

      <div className="max-h-56 overflow-y-auto divide-y divide-gray-100">
        {options.length === 0 && <p className="px-3 py-3 text-[12.5px] text-gray-500">No features yet — add one below.</p>}
        {options.map((f) => {
          const on = isSelected(f);
          return (
            <label key={f} className={`flex items-start gap-2.5 px-3 py-2.5 cursor-pointer transition-colors ${on ? 'bg-purple-50/60' : 'hover:bg-gray-50'}`}>
              <input type="checkbox" checked={on} onChange={() => toggle(f)} className="mt-0.5 w-4 h-4 accent-purple-600 cursor-pointer shrink-0" />
              <span className={`text-[13px] ${on ? 'text-gray-900 font-semibold' : 'text-gray-600'}`}>{f}</span>
            </label>
          );
        })}
      </div>

      <p className="px-3 py-2 text-[11px] text-gray-500 bg-gray-50 border-t border-gray-200">
        These are shown to vendors as plan highlights. Only list things the app really provides — a new feature you type here is text only and doesn&apos;t switch anything on.
      </p>
      <div className="flex gap-2 p-2.5 border-t border-gray-200 bg-white">
        <input
          type="text"
          value={newFeature}
          onChange={(e) => setNewFeature(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault(); // don't submit the plan form
              add();
            }
          }}
          maxLength={120}
          placeholder="Add a new feature, e.g. Priority support"
          className="flex-1 h-9 px-3 rounded-lg border border-gray-200 text-[12.5px] focus:outline-none focus:border-purple-500"
        />
        <button
          type="button"
          onClick={add}
          disabled={!newFeature.trim()}
          className="h-9 px-3 rounded-lg bg-purple-600 text-white text-[12px] font-bold disabled:opacity-40 cursor-pointer flex items-center gap-1"
        >
          <span className="material-symbols-outlined text-[16px]">add</span>
          Add
        </button>
      </div>
    </div>
  );
}

// Mirrors the backend's normalizeExtraChargeType() / extraChargeLabel().
const isPercentCharge = (type) => String(type || '').toUpperCase() === 'PERCENT';
const extraChargeLabel = (amount, type) =>
  isPercentCharge(type)
    ? `${Number(amount || 0).toLocaleString('en-IN')}% of order value`
    : `₹${Number(amount || 0).toLocaleString('en-IN')}`;

// Mirrors the backend's buildPlanBenefits(): order-limit lines come from the plan's settings.
const benefitPreview = (p) => {
  const free = p.freeOrdersPerMonth === '' || p.freeOrdersPerMonth == null ? null : Number(p.freeOrdersPerMonth);
  if (free == null) return ['Unlimited completed online orders every billing cycle'];
  const rate = Number(p.extraChargePerOrder || 0);
  return [
    `${free.toLocaleString('en-IN')} free completed online orders every billing cycle`,
    rate > 0 ? `${extraChargeLabel(rate, p.extraChargeType)} per completed order after the free limit (deducted from wallet)` : 'No charge for orders after the free limit',
  ];
};

const BLANK_PLAN = {
  isNew: true,
  name: '',
  durationDays: 30,
  pricing: { independentStore: '', chainBrand: '' },
  freeOrdersPerMonth: '',
  extraChargePerOrder: 0,
  extraChargeType: 'FLAT',
  sortOrder: '',
  description: '',
  features: [],
  isActive: true,
};

export default function SubscriptionPlansPage() {
  const [plans, setPlans] = useState([]);
  const [featureCatalog, setFeatureCatalog] = useState([]);
  const [stats, setStats] = useState({
    totalSubscribers: 0,
    monthlySubscribers: 0,
    yearlySubscribers: 0,
    expiredVendors: 0,
  });
  const [loading, setLoading] = useState(true);
  const [editingPlan, setEditingPlan] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [toastMessage, setToastMessage] = useState({ type: '', text: '' });
  const [bonusDays, setBonusDays] = useState('');
  const [savedBonus, setSavedBonus] = useState('');
  const [duesLimit, setDuesLimit] = useState('');
  const [savedDues, setSavedDues] = useState('');
  const [savingDues, setSavingDues] = useState(false);
  const [savingBonus, setSavingBonus] = useState(false);
  const [deletingPlan, setDeletingPlan] = useState(null);
  const [payments, setPayments] = useState([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [paymentsTotal, setPaymentsTotal] = useState(0);
  const [paymentsSummary, setPaymentsSummary] = useState({ totalRevenue: 0, totalBaseRevenue: 0, totalGST: 0 });

  const fetchPlans = async () => {
    setLoading(true);
    try {
      const res = await AdminAPI.getSubscriptionPlans();
      if (res.success) {
        setPlans(res.data.plans || []);
        setFeatureCatalog(res.data.featureCatalog || []);
        if (res.data.stats) setStats(res.data.stats);
        if (res.data.settings) {
          const bonus = String(res.data.settings.newVendorBonusDays ?? 10);
          const dues = String(res.data.settings.maxUnpaidOrderDues ?? 300);
          setBonusDays(bonus);
          setSavedBonus(bonus);
          setDuesLimit(dues);
          setSavedDues(dues);
        }
      }
    } catch (error) {
      console.error('Failed to load subscription plans:', error);
      showToast('error', error.response?.data?.message || 'Failed to load subscription plans');
    } finally {
      setLoading(false);
    }
  };

  const fetchPayments = async (page = 1) => {
    setPaymentsLoading(true);
    try {
      const res = await AdminAPI.getSubscriptionPayments(page);
      if (res.success) {
        setPayments(res.data.payments || []);
        setPaymentsTotal(res.data.total || 0);
        setPaymentsPage(res.data.page || 1);
        if (res.data.summary) {
          setPaymentsSummary(res.data.summary);
        }
      }
    } catch (err) {
      console.error('Failed to load subscription payments:', err);
    } finally {
      setPaymentsLoading(false);
    }
  };

  useEffect(() => {
    fetchPlans();
    fetchPayments(1);
  }, []);

  const showToast = (type, text) => {
    setToastMessage({ type, text });
    setTimeout(() => setToastMessage({ type: '', text: '' }), 4000);
  };

  const handleToggleActive = async (plan) => {
    try {
      const res = await AdminAPI.toggleSubscriptionPlan(plan._id);
      if (res.success) {
        showToast('success', res.message || 'Plan status updated');
        fetchPlans();
      }
    } catch (error) {
      showToast('error', error.response?.data?.message || 'Failed to toggle status');
    }
  };

  const handleDelete = async () => {
    if (!deletingPlan) return;
    setIsSaving(true);
    try {
      const res = await AdminAPI.deleteSubscriptionPlan(deletingPlan._id);
      if (res.success) {
        showToast('success', res.message || 'Plan deleted');
        fetchPlans();
      }
    } catch (error) {
      showToast('error', error.response?.data?.message || 'Failed to delete plan');
    } finally {
      setIsSaving(false);
      setDeletingPlan(null);
    }
  };

  const handleSaveDuesLimit = async () => {
    setSavingDues(true);
    try {
      const res = await AdminAPI.updateSubscriptionSettings({ maxUnpaidOrderDues: Number(duesLimit) });
      if (res.success) {
        const saved = String(res.data?.maxUnpaidOrderDues ?? Number(duesLimit));
        setDuesLimit(saved);
        setSavedDues(saved);
        showToast('success', 'Unpaid dues limit saved. Vendors over the new limit are paused right away.');
      }
    } catch (error) {
      showToast('error', error.response?.data?.message || 'Failed to save dues limit');
    } finally {
      setSavingDues(false);
    }
  };

  const handleSaveBonus = async () => {
    setSavingBonus(true);
    try {
      const res = await AdminAPI.updateSubscriptionSettings({ newVendorBonusDays: Number(bonusDays) });
      if (res.success) {
        const saved = String(res.data?.newVendorBonusDays ?? Number(bonusDays));
        setBonusDays(saved);
        setSavedBonus(saved);
        showToast('success', 'New vendor bonus days saved');
      }
    } catch (error) {
      showToast('error', error.response?.data?.message || 'Failed to save bonus days');
    } finally {
      setSavingBonus(false);
    }
  };

  const subscribersOf = (plan) =>
    stats?.subscribersByPlan?.[plan._id] ?? (plan.tierCode ? stats?.subscribersByTier?.[plan.tierCode] : undefined) ?? 0;

  const handleSaveEdit = async (e) => {
    e.preventDefault();
    if (!editingPlan) return;
    setIsSaving(true);
    try {
      const showQuota = editingPlan.isNew || editingPlan.tierCode;
      const payload = {
        name: editingPlan.name,
        durationDays: Number(editingPlan.durationDays),
        pricing: {
          independentStore: Number(editingPlan.pricing?.independentStore),
          chainBrand: Number(editingPlan.pricing?.chainBrand),
        },
        description: editingPlan.description,
        features: Array.isArray(editingPlan.features)
          ? editingPlan.features
          : String(editingPlan.features || '').split('\n').map((s) => s.trim()).filter(Boolean),
        isActive: editingPlan.isActive,
        ...(editingPlan.sortOrder !== '' && editingPlan.sortOrder !== undefined ? { sortOrder: Number(editingPlan.sortOrder) } : {}),
        ...(showQuota
          ? {
              // Empty = unlimited free orders
              freeOrdersPerMonth: editingPlan.freeOrdersPerMonth === '' || editingPlan.freeOrdersPerMonth === null ? null : Number(editingPlan.freeOrdersPerMonth),
              extraChargePerOrder: Number(editingPlan.extraChargePerOrder || 0),
              extraChargeType: isPercentCharge(editingPlan.extraChargeType) ? 'PERCENT' : 'FLAT',
            }
          : {}),
      };

      const res = editingPlan.isNew
        ? await AdminAPI.createSubscriptionPlan(payload)
        : await AdminAPI.updateSubscriptionPlan(editingPlan._id, payload);
      if (res.success) {
        showToast('success', editingPlan.isNew ? res.message || 'Plan created' : 'Plan details and pricing updated successfully');
        setEditingPlan(null);
        fetchPlans();
      }
    } catch (error) {
      showToast('error', error.response?.data?.message || 'Failed to update plan');
    } finally {
      setIsSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh]">
        <div className="w-10 h-10 border-3 border-primary/20 border-t-primary rounded-full animate-spin mb-3" />
        <p className="text-body-sm text-gray-500 font-medium">Loading subscription plans...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-reveal text-left pb-12">
      {/* Top Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-[26px] font-black text-on-surface tracking-tight">
            Subscription Plans Management
          </h1>
          <p className="text-[13.5px] text-on-surface-variant mt-1">
            Create, edit, hide or delete plans. Duration, prices, order limits and bonus days are all set here.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start md:self-auto">
        <button
          onClick={() =>
            // New plans start with the standard features ticked; the admin can untick any.
            setEditingPlan({ ...BLANK_PLAN, pricing: { ...BLANK_PLAN.pricing }, features: featureCatalog.slice(0, 3) })
          }
          className="px-4 py-2 bg-purple-600 rounded-xl text-white text-[13px] font-bold hover:bg-purple-700 transition-colors flex items-center gap-1.5 shadow-sm cursor-pointer"
        >
          <span className="material-symbols-outlined text-[18px]">add</span>
          New Plan
        </button>
        <button
          onClick={fetchPlans}
          className="self-start md:self-auto px-4 py-2 bg-white rounded-xl border border-outline-variant/30 text-on-surface text-[13px] font-bold hover:bg-gray-50 transition-colors flex items-center gap-1.5 shadow-sm cursor-pointer"
        >
          <span className="material-symbols-outlined text-[18px]">refresh</span>
          Refresh
        </button>
        </div>
      </div>

      {/* Toast Alert */}
      {toastMessage.text && (
        <div
          className={`p-4 rounded-2xl flex items-center gap-3 animate-reveal ${
            toastMessage.type === 'error'
              ? 'bg-red-50 text-red-800 border border-red-200'
              : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
          }`}
        >
          <span className="material-symbols-outlined">
            {toastMessage.type === 'error' ? 'error' : 'verified'}
          </span>
          <p className="text-[13.5px] font-semibold">{toastMessage.text}</p>
        </div>
      )}

      {/* Financial Revenue Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-gradient-to-br from-emerald-600 to-teal-700 rounded-2xl p-5 text-white shadow-md">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-100">Total Subscription Revenue</p>
            <span className="material-symbols-outlined text-[20px] text-emerald-200">payments</span>
          </div>
          <h3 className="text-[30px] font-black font-mono mt-1 text-white leading-tight">
            ₹{(stats.totalSubscriptionRevenue || paymentsSummary.totalRevenue || 0).toLocaleString()}
          </h3>
          <p className="text-[12px] text-emerald-100/90 mt-0.5">
            Total money collected from vendor store subscriptions
          </p>
        </div>

        <div className="bg-gradient-to-br from-purple-700 to-indigo-800 rounded-2xl p-5 text-white shadow-md">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-wider text-purple-200">Net Base Revenue</p>
            <span className="material-symbols-outlined text-[20px] text-purple-200">savings</span>
          </div>
          <h3 className="text-[30px] font-black font-mono mt-1 text-white leading-tight">
            ₹{(stats.totalSubscriptionBase || paymentsSummary.totalBaseRevenue || 0).toLocaleString()}
          </h3>
          <p className="text-[12px] text-purple-200/90 mt-0.5">
            Net revenue retained excluding GST
          </p>
        </div>

        <div className="bg-gradient-to-br from-blue-700 to-indigo-900 rounded-2xl p-5 text-white shadow-md">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-wider text-blue-200">GST Collected (18%)</p>
            <span className="material-symbols-outlined text-[20px] text-blue-200">account_balance</span>
          </div>
          <h3 className="text-[30px] font-black font-mono mt-1 text-white leading-tight">
            ₹{(stats.totalSubscriptionGST || paymentsSummary.totalGST || 0).toLocaleString()}
          </h3>
          <p className="text-[12px] text-blue-200/90 mt-0.5">
            Statutory tax liability on subscription plans
          </p>
        </div>
      </div>

      {/* Subscriber Metric Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
        <div className="bg-white rounded-2xl p-4.5 border border-outline-variant/15 shadow-sm">
          <p className="text-[10.5px] font-bold text-gray-400 uppercase tracking-widest">Active Stores</p>
          <h3 className="text-[24px] font-black text-purple-700 mt-1">{stats.totalSubscribers || 0}</h3>
          <p className="text-[11.5px] text-gray-500 mt-0.5">Live store listings</p>
        </div>

        <div className="bg-white rounded-2xl p-4.5 border border-outline-variant/15 shadow-sm">
          <p className="text-[10.5px] font-bold text-gray-400 uppercase tracking-widest">Plans Offered</p>
          <h3 className="text-[24px] font-black text-gray-900 mt-1">{plans.filter((p) => p.isActive).length}</h3>
          <p className="text-[11.5px] text-gray-500 mt-0.5">Visible to vendors</p>
        </div>

        <div className="bg-white rounded-2xl p-4.5 border border-outline-variant/15 shadow-sm">
          <p className="text-[10.5px] font-bold text-gray-400 uppercase tracking-widest">Hidden Plans</p>
          <h3 className="text-[24px] font-black text-indigo-700 mt-1">{plans.filter((p) => !p.isActive).length}</h3>
          <p className="text-[11.5px] text-gray-500 mt-0.5">Deactivated by admin</p>
        </div>

        <div className="bg-white rounded-2xl p-4.5 border border-outline-variant/15 shadow-sm">
          <p className="text-[10.5px] font-bold text-gray-400 uppercase tracking-widest">New Vendor Bonus</p>
          <h3 className="text-[24px] font-black text-emerald-600 mt-1">+{Number(bonusDays) || 0} days</h3>
          <p className="text-[11.5px] text-gray-500 mt-0.5">On first subscription</p>
        </div>

        <div className="bg-white rounded-2xl p-4.5 border border-outline-variant/15 shadow-sm col-span-2 lg:col-span-1">
          <p className="text-[10.5px] font-bold text-gray-400 uppercase tracking-widest">Expired / None</p>
          <h3 className="text-[24px] font-black text-rose-600 mt-1">{stats.expiredVendors || 0}</h3>
          <p className="text-[11.5px] text-gray-500 mt-0.5">Require renewal</p>
        </div>
      </div>

      {/* New User Extra Validity Bonus Notice */}
      <div className="bg-gradient-to-r from-emerald-500/10 via-teal-500/10 to-indigo-500/10 border border-emerald-500/30 rounded-2xl p-4.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center font-bold text-[20px] shadow-sm shrink-0">
            🎁
          </div>
          <div>
            <h4 className="text-[14.5px] font-black text-gray-900">New Vendor Bonus Days</h4>
            <p className="text-[12.5px] text-gray-600 mt-0.5 leading-relaxed">
              Extra validity added to a vendor&apos;s <strong>first</strong> subscription (e.g. a 30-day plan becomes {30 + (Number(bonusDays) || 0)} days). Renewals get the plan&apos;s normal days. Set 0 to turn the bonus off.
            </p>
          </div>
        </div>
        <SettingSaveControl
          value={bonusDays}
          savedValue={savedBonus}
          onChange={setBonusDays}
          onSave={handleSaveBonus}
          saving={savingBonus}
          suffix="days"
          max={365}
          accent="emerald"
          label="Bonus days"
        />
      </div>

      {/* Unpaid extra-order dues limit */}
      <div className="bg-gradient-to-r from-amber-500/10 via-orange-500/10 to-rose-500/10 border border-amber-500/30 rounded-2xl p-4.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 text-white flex items-center justify-center shadow-sm shrink-0">
            <span className="material-symbols-outlined text-[22px]">pause_circle</span>
          </div>
          <div>
            <h4 className="text-[14.5px] font-black text-gray-900">Unpaid Dues Limit</h4>
            <p className="text-[12.5px] text-gray-600 mt-0.5 leading-relaxed">
              When a vendor&apos;s unpaid extra-order charges reach this amount, <strong>new</strong> online orders to that store are paused and the vendor is notified.
              Orders already placed continue normally. Charges are collected automatically when money reaches the vendor&apos;s wallet and once a day. Set 0 to never pause.
            </p>
          </div>
        </div>
        <SettingSaveControl
          value={duesLimit}
          savedValue={savedDues}
          onChange={setDuesLimit}
          onSave={handleSaveDuesLimit}
          saving={savingDues}
          prefix="₹"
          accent="amber"
          label="Unpaid dues limit in rupees"
        />
      </div>

      {/* Plan Cards Grid */}
      <div className="grid md:grid-cols-3 gap-6">
        {plans.map((plan) => (
          <div
            key={plan._id}
            className={`bg-white rounded-3xl p-6 border-2 shadow-sm flex flex-col justify-between transition-all ${
              plan.isActive ? 'border-outline-variant/20' : 'border-gray-200 opacity-60 bg-gray-50/50'
            }`}
          >
            <div className="space-y-4">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-purple-100 text-purple-700">
                      {plan.planType || `${plan.durationDays} Days`}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                        plan.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-200 text-gray-600'
                      }`}
                    >
                      {plan.isActive ? 'Active' : 'Disabled'}
                    </span>
                  </div>
                  <h3 className="text-[22px] font-black text-gray-900 mt-2">{plan.name}</h3>
                  <p className="text-[13px] text-gray-500 mt-0.5">{plan.description}</p>
                </div>

                <div className="text-right">
                  <span className="text-[11px] font-bold text-gray-400 uppercase block">Validity</span>
                  <span className="text-[16px] font-black text-gray-800">{plan.durationDays} Days</span>
                </div>
              </div>

              {/* Pricing Cards Box */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4 bg-purple-50/50 rounded-2xl border border-purple-100">
                <div className="space-y-0.5">
                  <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wide">
                    Independent Store
                  </span>
                  <div className="text-[22px] font-black text-purple-900">
                    ₹{plan.pricing?.independentStore}
                    <span className="text-[11px] font-semibold text-gray-500"> / {plan.durationDays}d</span>
                  </div>
                </div>

                <div className="space-y-0.5 border-l border-purple-200 pl-3">
                  <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wide">
                    Chain & Brand
                  </span>
                  <div className="text-[22px] font-black text-indigo-900">
                    ₹{plan.pricing?.chainBrand}
                    <span className="text-[11px] font-semibold text-gray-500"> / {plan.durationDays}d</span>
                  </div>
                </div>
              </div>

              {plan.tierCode && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4 bg-emerald-50/60 rounded-2xl border border-emerald-100">
                  <div>
                    <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wide">Free orders / cycle</span>
                    <div className="text-[20px] font-black text-emerald-900">{plan.freeOrdersPerMonth ?? 'Unlimited'}</div>
                  </div>
                  <div className="border-l border-emerald-200 pl-3">
                    <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wide">Extra per order</span>
                    <div className="text-[20px] font-black text-emerald-900">
                      {isPercentCharge(plan.extraChargeType) ? `${plan.extraChargePerOrder}%` : `₹${plan.extraChargePerOrder}`}
                    </div>
                    {isPercentCharge(plan.extraChargeType) && (
                      <div className="text-[10px] font-semibold text-emerald-700">of order value</div>
                    )}
                  </div>
                </div>
              )}
              <p className="text-[12px] text-gray-600">
                Active subscribers: <strong>{subscribersOf(plan)}</strong>
              </p>

              {/* Features List */}
              <div className="space-y-2 pt-1">
                <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Features Included</p>
                <div className="space-y-1.5">
                  {(plan.displayFeatures || plan.features || []).map((feat, i) => (
                    <div key={i} className="flex items-center gap-2 text-[13px] text-gray-700">
                      <span className="material-symbols-outlined text-emerald-600 text-[17px]">check_circle</span>
                      <span>{feat}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="pt-6 border-t border-gray-100 mt-6 flex flex-wrap items-center justify-between gap-2">
              <button
                onClick={() => handleToggleActive(plan)}
                className={`px-3 py-2 rounded-xl text-[12px] font-bold transition-colors cursor-pointer ${
                  plan.isActive
                    ? 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                }`}
              >
                {plan.isActive ? 'Deactivate' : 'Activate'}
              </button>

              <button
                onClick={() => setDeletingPlan(plan)}
                className="px-3 py-2 rounded-xl text-[12px] font-bold text-red-600 hover:bg-red-50 transition-colors cursor-pointer flex items-center gap-1"
                title="Delete plan permanently"
              >
                <span className="material-symbols-outlined text-[16px]">delete</span>
                Delete
              </button>

              <button
                onClick={() => setEditingPlan({ ...plan, features: [...(plan.customFeatures || plan.features || [])] })}
                className="px-4 py-2 rounded-xl bg-purple-600 text-white font-bold text-[12.5px] hover:bg-purple-700 transition-colors shadow-sm flex items-center gap-1 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">edit</span>
                Edit Pricing & Features
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Subscription Payment Transactions Section */}
      <div className="bg-white rounded-3xl p-6 border border-outline-variant/15 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-[18px] font-black text-gray-900 tracking-tight">
              Subscription Payment Transactions
            </h3>
            <p className="text-[12.5px] text-gray-500">
              Audit log of vendor plan purchases and renewals via Razorpay and Wallet.
            </p>
          </div>
          <button
            onClick={() => fetchPayments(paymentsPage)}
            disabled={paymentsLoading}
            className="self-start sm:self-auto px-3.5 py-1.5 rounded-xl border border-gray-200 text-gray-700 text-[12px] font-bold hover:bg-gray-50 transition-colors flex items-center gap-1.5 cursor-pointer"
          >
            <span className={`material-symbols-outlined text-[16px] ${paymentsLoading ? 'animate-spin' : ''}`}>
              refresh
            </span>
            <span>Refresh</span>
          </button>
        </div>

        {paymentsLoading ? (
          <div className="py-12 flex justify-center">
            <div className="w-8 h-8 border-3 border-purple-200 border-t-purple-600 rounded-full animate-spin" />
          </div>
        ) : (!payments || payments.length === 0) ? (
          <div className="py-12 text-center text-gray-400 text-[13px]">
            <span className="material-symbols-outlined text-4xl mb-2 text-gray-300 block">receipt_long</span>
            No subscription payment transactions recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12.5px]">
              <thead className="bg-gray-50 text-gray-500 uppercase tracking-wider text-[10.5px] font-bold">
                <tr>
                  <th className="py-3 px-4 rounded-l-xl">Vendor</th>
                  <th className="py-3 px-4">Plan & Type</th>
                  <th className="py-3 px-4">Gross Paid</th>
                  <th className="py-3 px-4">GST (18%)</th>
                  <th className="py-3 px-4">Net Revenue</th>
                  <th className="py-3 px-4">Method</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Transaction / Gateway ID</th>
                  <th className="py-3 px-4 rounded-r-xl">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 font-medium">
                {payments.map((p) => {
                  const gross = p.amount || 0;
                  const base = p.baseAmount || Math.round((gross / 1.18) * 100) / 100;
                  const gst = p.gstAmount || Math.round((gross - base) * 100) / 100;

                  return (
                    <tr key={p._id} className="hover:bg-gray-50/60 transition-colors">
                      <td className="py-3.5 px-4">
                        <div className="font-bold text-gray-900">{p.vendorId?.storeName || p.vendorId?.ownerName || 'Unknown Vendor'}</div>
                        <div className="text-[11px] font-mono text-gray-400">{p.vendorId?.zeebacId || '—'} · {p.vendorId?.phone || ''}</div>
                      </td>
                      <td className="py-3.5 px-4">
                        <span className="font-bold text-gray-800">{p.planType} Plan</span>
                        <span className="text-[11px] text-gray-500 block">{p.shopType}</span>
                      </td>
                      <td className="py-3.5 px-4 font-black font-mono text-gray-900">
                        ₹{gross.toLocaleString('en-IN')}
                      </td>
                      <td className="py-3.5 px-4 font-mono font-bold text-purple-700">
                        ₹{gst.toFixed(2)}
                      </td>
                      <td className="py-3.5 px-4 font-mono font-bold text-emerald-700">
                        ₹{base.toFixed(2)}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className={`px-2 py-0.5 rounded-md text-[11px] font-bold uppercase tracking-wider ${
                          p.paymentMethod === 'RAZORPAY'
                            ? 'bg-purple-100 text-purple-700 border border-purple-200'
                            : p.paymentMethod === 'WALLET'
                            ? 'bg-emerald-100 text-emerald-700 border border-emerald-200'
                            : 'bg-blue-100 text-blue-700 border border-blue-200'
                        }`}>
                          {p.paymentMethod === 'ADMIN_MANUAL' ? 'Manual Admin' : p.paymentMethod}
                        </span>
                      </td>
                      <td className="py-3.5 px-4">
                        <span className={`px-2 py-0.5 rounded-md text-[11px] font-bold ${
                          p.paymentStatus === 'SUCCESS'
                            ? 'bg-green-100 text-green-800'
                            : p.paymentStatus === 'PENDING'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-red-100 text-red-800'
                        }`}>
                          {p.paymentStatus}
                        </span>
                        {p.errorMessage && (
                          <p className="text-[10.5px] text-red-600 mt-1 max-w-[200px] truncate" title={p.errorMessage}>
                            {p.errorMessage}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-[11px] text-gray-600">
                        <div>{p.transactionId}</div>
                        {p.razorpayPaymentId && (
                          <div className="text-[10px] text-purple-600 font-semibold">{p.razorpayPaymentId}</div>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-gray-500 text-[11.5px] whitespace-nowrap">
                        {new Date(p.createdAt).toLocaleDateString('en-IN', {
                          day: 'numeric',
                          month: 'short',
                          year: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Edit Plan Modal */}
      {editingPlan && (
        <ModalPortal onClose={() => !isSaving && setEditingPlan(null)}>
          <div className="bg-white w-full max-w-lg rounded-3xl p-6 shadow-2xl border border-gray-100 space-y-5 max-h-[90vh] overflow-y-auto text-left">
            <div className="flex items-center justify-between border-b pb-3">
              <div>
                <h3 className="text-[18px] font-black text-gray-900">
                  {editingPlan.isNew ? 'Create New Plan' : `Edit ${editingPlan.name}`}
                </h3>
                <p className="text-[12px] text-gray-500">
                  {editingPlan.isNew ? 'Vendors will see it as soon as it is active' : 'Changes apply to new purchases and renewals'}
                </p>
              </div>
              <button
                onClick={() => setEditingPlan(null)}
                className="w-8 h-8 rounded-full hover:bg-gray-100 flex items-center justify-center text-gray-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div>
                <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                  Plan Display Name
                </label>
                <input
                  type="text"
                  value={editingPlan.name}
                  onChange={(e) => setEditingPlan({ ...editingPlan, name: e.target.value })}
                  required
                  className="w-full h-11 px-3.5 rounded-xl border border-gray-200 text-[13.5px] focus:outline-none focus:border-purple-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                    Independent Store Price (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={editingPlan.pricing?.independentStore}
                    onChange={(e) =>
                      setEditingPlan({
                        ...editingPlan,
                        pricing: { ...editingPlan.pricing, independentStore: e.target.value },
                      })
                    }
                    required
                    className="w-full h-11 px-3.5 rounded-xl border border-gray-200 text-[14px] font-bold text-purple-700 focus:outline-none focus:border-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                    Chain & Brand Price (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={editingPlan.pricing?.chainBrand}
                    onChange={(e) =>
                      setEditingPlan({
                        ...editingPlan,
                        pricing: { ...editingPlan.pricing, chainBrand: e.target.value },
                      })
                    }
                    required
                    className="w-full h-11 px-3.5 rounded-xl border border-gray-200 text-[14px] font-bold text-indigo-700 focus:outline-none focus:border-purple-500"
                  />
                </div>
              </div>

              {(editingPlan.isNew || editingPlan.tierCode) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                      Free orders / cycle
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={editingPlan.freeOrdersPerMonth ?? ''}
                      onChange={(e) => setEditingPlan({ ...editingPlan, freeOrdersPerMonth: e.target.value })}
                      placeholder="Empty = unlimited"
                      className="w-full h-11 px-3.5 rounded-xl border border-gray-200 text-[13.5px] focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                      Extra charge per order {isPercentCharge(editingPlan.extraChargeType) ? '(%)' : '(₹)'}
                    </label>
                    {/* Flat rupees or a percentage of the order value. Flat is the default. */}
                    <div className="flex p-0.5 mb-2 bg-gray-100 rounded-xl" role="group" aria-label="Extra charge type">
                      {[
                        { value: 'FLAT', label: '₹ Flat' },
                        { value: 'PERCENT', label: '% of order' },
                      ].map((opt) => {
                        const active = opt.value === 'PERCENT' ? isPercentCharge(editingPlan.extraChargeType) : !isPercentCharge(editingPlan.extraChargeType);
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setEditingPlan({ ...editingPlan, extraChargeType: opt.value })}
                            className={`flex-1 h-8 rounded-lg text-[12px] font-bold transition ${
                              active ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        max={isPercentCharge(editingPlan.extraChargeType) ? '100' : undefined}
                        step="0.01"
                        value={editingPlan.extraChargePerOrder ?? ''}
                        onChange={(e) => setEditingPlan({ ...editingPlan, extraChargePerOrder: e.target.value })}
                        required
                        className="w-full h-11 pl-3.5 pr-10 rounded-xl border border-gray-200 text-[13.5px] focus:outline-none focus:border-purple-500"
                      />
                      <span className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[13px] font-bold text-gray-400 pointer-events-none">
                        {isPercentCharge(editingPlan.extraChargeType) ? '%' : '₹'}
                      </span>
                    </div>
                  </div>
                  <p className="col-span-2 text-[11.5px] text-gray-500">
                    Free orders reset every 30-day billing cycle; leave empty for unlimited.{' '}
                    {isPercentCharge(editingPlan.extraChargeType)
                      ? 'The percentage is taken from each order’s item subtotal, before delivery, packaging and tax.'
                      : 'A flat amount is deducted per extra order, whatever the order is worth.'}{' '}
                    Changes apply to new purchases and renewals — merchants already subscribed keep what they bought.
                  </p>
                </div>
              )}

              <div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                      Duration (Days)
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="3650"
                      step="1"
                      value={editingPlan.durationDays}
                      onChange={(e) => setEditingPlan({ ...editingPlan, durationDays: e.target.value })}
                      required
                      className="w-full h-11 px-3.5 rounded-xl border border-gray-200 text-[13.5px] focus:outline-none focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                      Display order
                    </label>
                    <input
                      type="number"
                      step="1"
                      value={editingPlan.sortOrder ?? ''}
                      onChange={(e) => setEditingPlan({ ...editingPlan, sortOrder: e.target.value })}
                      placeholder="Auto"
                      className="w-full h-11 px-3.5 rounded-xl border border-gray-200 text-[13.5px] focus:outline-none focus:border-purple-500"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {[30, 90, 180, 365].map((d) => (
                    <button
                      type="button"
                      key={d}
                      onClick={() => setEditingPlan({ ...editingPlan, durationDays: d })}
                      className={`px-2.5 py-1 rounded-lg text-[11.5px] font-bold border cursor-pointer ${
                        Number(editingPlan.durationDays) === d ? 'bg-purple-600 text-white border-purple-600' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      {d === 365 ? '1 year' : d === 30 ? '1 month' : `${d / 30} months`}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                  Description
                </label>
                <textarea
                  rows="2"
                  value={editingPlan.description}
                  onChange={(e) => setEditingPlan({ ...editingPlan, description: e.target.value })}
                  className="w-full p-3 rounded-xl border border-gray-200 text-[13px] focus:outline-none focus:border-purple-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1">
                  Features included
                </label>
                {(editingPlan.isNew || editingPlan.tierCode) && (
                  <div className="mb-2 p-2.5 rounded-xl bg-emerald-50 border border-emerald-100 text-[12px] text-emerald-900 space-y-0.5">
                    <p className="text-[10.5px] font-bold uppercase tracking-wider text-emerald-700">Always included — from the order settings above</p>
                    {benefitPreview(editingPlan).map((line) => (
                      <p key={line}>✓ {line}</p>
                    ))}
                  </div>
                )}
                <FeaturePicker
                  catalog={featureCatalog}
                  selected={Array.isArray(editingPlan.features) ? editingPlan.features : []}
                  onChange={(features) => setEditingPlan({ ...editingPlan, features })}
                />
              </div>

              <div className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  id="modalIsActive"
                  checked={editingPlan.isActive}
                  onChange={(e) => setEditingPlan({ ...editingPlan, isActive: e.target.checked })}
                  className="w-4 h-4 text-purple-600 rounded"
                />
                <label htmlFor="modalIsActive" className="text-[13px] font-semibold text-gray-700 cursor-pointer">
                  Plan is Active and available for vendors
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-4 border-t">
                <button
                  type="button"
                  onClick={() => setEditingPlan(null)}
                  className="px-4 py-2.5 rounded-xl border border-gray-200 text-gray-600 text-[13px] font-bold hover:bg-gray-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-5 py-2.5 rounded-xl bg-purple-600 text-white text-[13px] font-bold hover:bg-purple-700 shadow-md transition-all cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                >
                  {isSaving ? 'Saving...' : editingPlan.isNew ? 'Create Plan' : 'Save Plan Changes'}
                </button>
              </div>
            </form>
          </div>
        </ModalPortal>
      )}

      {deletingPlan && (
        <ModalPortal onClose={() => !isSaving && setDeletingPlan(null)}>
          <div className="bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl text-left" role="alertdialog" aria-modal="true">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-red-50 text-red-600 flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[26px]">delete_forever</span>
              </div>
              <div className="min-w-0">
                <h3 className="text-[18px] font-black text-gray-900 leading-tight">Delete this plan?</h3>
                <p className="text-[13px] text-gray-500 mt-1">This can&apos;t be undone.</p>
              </div>
            </div>

            <div className="mt-4 p-3.5 rounded-2xl bg-gray-50 border border-gray-100 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="font-bold text-[14px] text-gray-900 truncate">{deletingPlan.name}</p>
                <p className="text-[12px] text-gray-500">
                  {deletingPlan.durationDays} days · ₹{deletingPlan.pricing?.independentStore} / ₹{deletingPlan.pricing?.chainBrand}
                </p>
              </div>
              <span className="text-[11px] font-bold text-gray-600 bg-white border border-gray-200 px-2 py-1 rounded-lg whitespace-nowrap">
                {subscribersOf(deletingPlan)} active
              </span>
            </div>

            <p className="mt-3 text-[12.5px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5 flex gap-2">
              <span className="material-symbols-outlined text-[17px] shrink-0">info</span>
              <span>If any vendor has ever bought this plan it can&apos;t be deleted. Use <b>Deactivate</b> instead to hide it from vendors.</span>
            </p>

            <div className="flex gap-2 mt-5">
              <button
                onClick={() => setDeletingPlan(null)}
                disabled={isSaving}
                className="flex-1 py-2.5 rounded-xl border border-gray-200 text-gray-700 text-[13px] font-bold hover:bg-gray-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={isSaving}
                className="flex-1 py-2.5 rounded-xl bg-red-600 text-white text-[13px] font-bold hover:bg-red-700 disabled:opacity-50 cursor-pointer"
              >
                {isSaving ? 'Deleting…' : 'Delete Plan'}
              </button>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
