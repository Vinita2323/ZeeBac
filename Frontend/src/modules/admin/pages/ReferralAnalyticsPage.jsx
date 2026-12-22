import { useState, useEffect } from 'react';
import { AdminAPI } from '../../../services/api';

const FIELDS = [
  { key: 'referralReward', label: 'Referrer reward (₹)', hint: 'Paid to the person who shared their code.' },
  { key: 'refereeReward', label: 'New user (referee) reward (₹)', hint: 'Paid to the friend who joined with the code.' },
  { key: 'referralMinOrderAmount', label: 'Minimum order value (₹)', hint: "The friend's qualifying order must be at least this. 0 = any amount." },
  { key: 'referralMaxPerReferrer', label: 'Max rewarded referrals per person', hint: '0 = no limit.' },
];

/** Refer & earn settings: saved to the reward config and used live by signups and payouts. */
function ReferralSettingsCard() {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    AdminAPI.getRewardConfig()
      .then((res) => {
        const c = res?.data || {};
        setForm({
          referralEnabled: c.referralEnabled !== false,
          referralReward: c.referralReward ?? 150,
          refereeReward: c.refereeReward ?? 0,
          referralMinOrderAmount: c.referralMinOrderAmount ?? 0,
          referralMaxPerReferrer: c.referralMaxPerReferrer ?? 0,
        });
      })
      .catch(() => setMessage('Could not load referral settings.'));
  }, []);

  const save = async () => {
    const bad = FIELDS.find((f) => !(Number(form[f.key]) >= 0));
    if (bad) return setMessage(`${bad.label} must be 0 or more.`);
    setSaving(true);
    setMessage('');
    try {
      const res = await AdminAPI.updateRewardConfig({
        referralEnabled: form.referralEnabled,
        ...Object.fromEntries(FIELDS.map((f) => [f.key, Number(form[f.key])])),
      });
      setMessage(res?.success ? 'Referral settings saved.' : res?.message || 'Could not save.');
    } catch (err) {
      setMessage(err.response?.data?.message || 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  if (!form) {
    return (
      <div className="bg-white border border-outline-variant/10 rounded-2xl p-5 shadow-sm text-[13px] text-on-surface-variant">
        {message || 'Loading referral settings…'}
      </div>
    );
  }

  return (
    <div className="bg-white border border-outline-variant/10 rounded-2xl p-5 shadow-sm space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-[17px] font-black text-on-surface">Referral Settings</h2>
          <p className="text-[12px] text-on-surface-variant mt-0.5">
            Both rewards are paid from the admin wallet once the friend&apos;s first qualifying order is delivered and its
            return window has closed (or on their first qualifying store bill).
          </p>
        </div>
        <label className="flex items-center gap-2 text-[13px] font-bold text-on-surface cursor-pointer">
          <input
            type="checkbox"
            checked={form.referralEnabled}
            onChange={(e) => setForm({ ...form, referralEnabled: e.target.checked })}
            className="w-4 h-4 accent-primary"
          />
          Referral programme {form.referralEnabled ? 'on' : 'off'}
        </label>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {FIELDS.map((f) => (
          <label key={f.key} className="block">
            <span className="text-[12px] font-bold text-on-surface">{f.label}</span>
            <input
              type="number"
              min="0"
              value={form[f.key]}
              onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
              className="mt-1 w-full h-10 px-3 rounded-xl border border-outline-variant/30 bg-surface text-[14px] font-semibold outline-none focus:border-primary"
            />
            <span className="text-[11px] text-on-surface-variant">{f.hint}</span>
          </label>
        ))}
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="px-5 h-10 rounded-xl bg-primary text-white text-[13px] font-black disabled:opacity-50 cursor-pointer"
        >
          {saving ? 'Saving…' : 'Save Settings'}
        </button>
        {message && <span className="text-[12px] font-semibold text-on-surface-variant">{message}</span>}
      </div>
    </div>
  );
}

export default function ReferralAnalyticsPage() {
  const [stats, setStats] = useState({
    totalReferrals: 0,
    totalPayouts: '₹0',
    conversionRate: '0%',
    topReferrers: [],
    recentReferrals: []
  });
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const fetchStats = async () => {
      try {
        const res = await AdminAPI.getReferralStats();
        if (res.success) {
          setStats(res.data);
        }
      } catch (err) {
        console.error("Failed to load referral stats:", err);
      } finally {
        setIsLoading(false);
      }
    };
    fetchStats();
  }, []);

  const handleExportCSV = () => {
    if (!stats.topReferrers || stats.topReferrers.length === 0) return alert('No referral data to export.');
    const headers = ["User Name", "Successful Invites", "Total Earned", "Status"];
    const rows = stats.topReferrers.map(r => [r.name, r.invites, r.earned, r.status]);
    const escapeCell = (c) => `"${String(c ?? '').replace(/"/g, '""')}"`;
    const csvContent = [headers.map(escapeCell).join(","), ...rows.map(r => r.map(escapeCell).join(","))].join("\n");
    // Prefix UTF-8 BOM so Excel renders the ₹ symbol correctly instead of â‚¹
    const blob = new Blob([`\uFEFF${csvContent}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `ReferralAnalytics_${new Date().toISOString().split('T')[0]}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (isLoading) return <div className="p-8 text-center text-on-surface-variant font-bold">Loading Stats...</div>;

  return (
    <div className="space-y-6 animate-reveal text-left">
      <div className="flex-wrap gap-2 flex items-center justify-between">
        <div>
          <h1 className="font-display text-[24px] font-black tracking-tight text-on-surface">Referral Analytics</h1>
          <p className="text-body-md text-on-surface-variant mt-1">Track virality and referral program costs.</p>
        </div>
      </div>

      <ReferralSettingsCard />

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-outline-variant/10 rounded-2xl p-5 shadow-sm">
          <p className="text-on-surface-variant text-[11px] font-bold uppercase tracking-wider">Total Referrals</p>
          <div className="mt-2 flex items-baseline gap-2">
            <h3 className="text-primary text-[28px] font-black leading-none">{stats.totalReferrals}</h3>
          </div>
        </div>
        <div className="bg-white border border-outline-variant/10 rounded-2xl p-5 shadow-sm">
          <p className="text-on-surface-variant text-[11px] font-bold uppercase tracking-wider">Total Payouts</p>
          <div className="mt-2 flex items-baseline gap-2">
            <h3 className="text-primary text-[28px] font-black leading-none">{stats.totalPayouts}</h3>
          </div>
        </div>
        <div className="bg-white border border-outline-variant/10 rounded-2xl p-5 shadow-sm">
          <p className="text-on-surface-variant text-[11px] font-bold uppercase tracking-wider">Conversion Rate</p>
          <div className="mt-2 flex items-baseline gap-2">
            <h3 className="text-primary text-[28px] font-black leading-none">{stats.conversionRate}</h3>
            <span className="text-on-surface-variant text-[12px] font-medium">of invites accepted</span>
          </div>
        </div>
      </div>

      <div className="bg-white border border-outline-variant/10 rounded-2xl flex flex-col shadow-sm overflow-hidden">
        <div className="flex-wrap gap-2 p-5 border-b border-outline-variant/10 flex justify-between items-center">
          <h2 className="text-on-surface font-bold text-[15px]">Referrers</h2>
          <button 
            onClick={handleExportCSV}
            className="flex items-center gap-2 bg-primary/10 text-primary px-3 py-1.5 rounded-lg font-bold text-[11px] hover:bg-primary hover:text-white transition-colors cursor-pointer"
          >
            <span className="material-symbols-outlined text-[14px]">download</span> Export CSV
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-outline-variant/10 bg-[#f8f9fc]">
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">User</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Invites (Converted / Pending)</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Total Earned</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/5">
              {stats.topReferrers.map((user, i) => (
                <tr key={i} className="hover:bg-surface-container-low transition-colors">
                  <td className="py-4 px-5">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-primary/20 text-primary flex items-center justify-center font-bold text-[12px]">
                        {user.name.charAt(0)}
                      </div>
                      <div>
                        <p className="text-on-surface font-bold text-[13px]">{user.name}</p>
                        {user.code && <p className="text-[11px] font-mono text-on-surface-variant">{user.code}</p>}
                      </div>
                    </div>
                  </td>
                  <td className="py-4 px-5 text-[13px] text-on-surface-variant font-medium">
                    {user.invites} <span className="text-[11px]">({user.converted ?? 0} converted / {user.pending ?? 0} pending)</span>
                  </td>
                  <td className="py-4 px-5 text-[13px] text-green-600 font-bold">{user.earned}</td>
                  <td className="py-4 px-5">
                    <span className={`px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider ${
                      user.status === 'Active' ? 'bg-green-50 text-green-600' : 'bg-surface-container text-on-surface-variant'
                    }`}>
                      {user.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {stats.topReferrers.length === 0 && !isLoading && (
            <p className="py-8 text-center text-[13px] text-on-surface-variant">No referral codes have been used yet.</p>
          )}
        </div>
      </div>

      {/* All referrals: who referred whom and current status */}
      <div className="bg-white rounded-2xl shadow-sm border border-outline-variant/10 overflow-hidden">
        <div className="p-5 border-b border-outline-variant/10">
          <h2 className="text-on-surface font-bold text-[15px]">All Referrals</h2>
          <p className="text-[12px] text-on-surface-variant mt-0.5">
            "Pending" = friend has signed up but the reward is not paid yet (it is paid on the friend's first qualifying purchase).
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-outline-variant/10 bg-[#f8f9fc]">
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Referred By</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">New Customer</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Joined</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Reward</th>
                <th className="py-3 px-5 text-[11px] font-bold text-on-surface-variant uppercase tracking-wider">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/5">
              {(stats.recentReferrals || []).map((r) => (
                <tr key={r.id} className="hover:bg-surface-container-low transition-colors">
                  <td className="py-4 px-5">
                    <p className="text-on-surface font-bold text-[13px]">{r.referrerName}</p>
                    <p className="text-[11px] font-mono text-on-surface-variant">{r.referrerCode}</p>
                  </td>
                  <td className="py-4 px-5">
                    <p className="text-on-surface font-bold text-[13px]">{r.referredName}</p>
                    {r.referredZeebacId && <p className="text-[11px] font-mono text-on-surface-variant">{r.referredZeebacId}</p>}
                  </td>
                  <td className="py-4 px-5 text-[12px] text-on-surface-variant">
                    {r.joinedAt ? new Date(r.joinedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}
                  </td>
                  <td className="py-4 px-5 text-[13px] font-bold text-on-surface">₹{r.rewardAmount ?? 0}</td>
                  <td className="py-4 px-5">
                    <span className={`px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider ${
                      r.status === 'Converted' ? 'bg-green-50 text-green-600' : 'bg-amber-50 text-amber-700'
                    }`}>
                      {r.status === 'Converted' ? 'Paid' : 'Pending'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {(stats.recentReferrals || []).length === 0 && !isLoading && (
            <p className="py-8 text-center text-[13px] text-on-surface-variant">No referrals yet.</p>
          )}
        </div>
      </div>
    </div>
  );
}
