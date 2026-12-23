import { useState } from 'react';
import { toast } from 'react-hot-toast';
import { AdminAPI } from '../../../services/api';

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const when = (d) =>
  d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

/** Admin: where the parcel of a cancelled or refused order is right now. */
export default function AdminParcelReturn({ order }) {
  const [closed, setClosed] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const pr = closed || order.parcelReturn;
  if (!pr?.status) return null;
  const withRider = pr.status === 'WITH_RIDER';

  const markReturned = async () => {
    setSaving(true);
    try {
      const res = await AdminAPI.markParcelReturned(order._id);
      setClosed(res.data.parcelReturn);
      toast.success(res.message);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save. Please try again.');
    } finally {
      setSaving(false);
      setConfirming(false);
    }
  };

  return (
    <div className={`rounded-2xl p-4 border-2 text-[12.5px] ${withRider ? 'bg-amber-50 border-amber-300 text-amber-950' : 'bg-emerald-50 border-emerald-200 text-emerald-950'}`}>
      <p className="font-black text-[13.5px] flex items-center gap-1.5">
        <span className="material-symbols-outlined text-[18px]">{withRider ? 'two_wheeler' : 'storefront'}</span>
        {withRider ? 'Parcel is with the delivery partner' : 'Parcel is back at the store'}
      </p>
      <p className="mt-1">
        Rider: <strong>{pr.riderName || '—'}</strong>
        {pr.riderPhone ? ` (${pr.riderPhone})` : ''}. {withRider ? `Returning to the store since ${when(pr.startedAt)}.` : `Returned ${when(pr.returnedAt)}${pr.closedBy === 'ADMIN' ? ', marked by admin' : ' with the store OTP'}.`}
      </p>
      {order.cancellationReason && <p className="mt-0.5">Reason: {order.cancellationReason}</p>}
      <p className="mt-0.5">
        Rider {withRider ? 'will get' : 'got'} <strong>{money(pr.riderEarning)}</strong> (delivery {money(pr.deliveryPay)} + return charge {money(pr.returnCharge)}).
      </p>
      {withRider &&
        (confirming ? (
          <div className="mt-3 flex items-center gap-2 flex-wrap">
            <span className="font-bold">Has the store confirmed it has the parcel? This pays the rider.</span>
            <button type="button" disabled={saving} onClick={markReturned} className="py-1.5 px-3 rounded-lg bg-emerald-600 text-white font-bold cursor-pointer disabled:opacity-60">
              {saving ? 'Saving…' : 'Yes, mark returned'}
            </button>
            <button type="button" disabled={saving} onClick={() => setConfirming(false)} className="py-1.5 px-3 rounded-lg bg-white border border-amber-300 font-bold cursor-pointer">
              No
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setConfirming(true)} className="mt-3 py-1.5 px-3 rounded-lg bg-white border border-amber-400 font-bold cursor-pointer">
            Mark parcel returned without OTP
          </button>
        ))}
    </div>
  );
}
