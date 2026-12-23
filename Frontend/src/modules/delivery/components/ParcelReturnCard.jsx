import { useState } from 'react';
import { toast } from 'react-hot-toast';
import { DeliveryAPI } from '../../../services/api';
import OrderItemRow from './OrderItemRow';

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

/**
 * The order was cancelled or refused while the rider had the parcel. Stays on
 * screen until the store has its goods back and gives the return OTP.
 */
export default function ParcelReturnCard({ order, storeName, storeAddress, storePhone, onNavigate, onReturned }) {
  const [otp, setOtp] = useState('');
  const [saving, setSaving] = useState(false);
  const pr = order.parcelReturn;
  const items = Array.isArray(order.items) ? order.items : [];
  const cancelledByCustomer = order.orderStatus === 'CANCELLED' && order.cancelledBy === 'CUSTOMER';

  const submit = async (e) => {
    e.preventDefault();
    if (otp.length !== 4 || saving) return;
    setSaving(true);
    try {
      const res = await DeliveryAPI.returnParcelToStore(order._id, otp);
      toast.success(res.message || 'Parcel returned');
      onReturned();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not submit the OTP. Please try again.');
      setOtp('');
      // Already closed by admin: refresh so the card goes away.
      if (err.response?.status === 409) onReturned();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white rounded-3xl border-2 border-rose-500 shadow-xl overflow-hidden text-left">
      <div className="bg-rose-600 text-white p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display font-black text-base flex items-center gap-1.5">
            <span className="material-symbols-outlined text-[20px]">assignment_return</span>
            {order.orderStatus === 'FAILED_DELIVERY' ? 'Order not delivered' : 'Order cancelled'}
          </h3>
          <span className="font-mono font-bold text-rose-100 text-xs">#{order.orderId}</span>
        </div>
        <p className="text-[13px] mt-1 font-semibold">
          {cancelledByCustomer ? 'The customer cancelled this order. ' : ''}Do not deliver it. Take the parcel back to the store.
        </p>
        {order.cancellationReason && <p className="text-xs text-rose-100 mt-1">Reason: {order.cancellationReason}</p>}
      </div>

      <div className="p-4 space-y-4">
        <div className="bg-purple-50/80 rounded-2xl p-4 border border-purple-200 space-y-3">
          <div>
            <span className="text-[10.5px] font-black uppercase tracking-wider text-purple-700">Return to store</span>
            <h4 className="font-display font-black text-base text-slate-900">{storeName}</h4>
            <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">{storeAddress}</p>
            {storePhone && <p className="text-xs font-bold text-slate-800 mt-1">Phone: {storePhone}</p>}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onNavigate}
              className="flex-1 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-display font-black text-xs flex items-center justify-center gap-1.5 active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">navigation</span>
              Navigate to Store
            </button>
            {storePhone && (
              <a
                href={`tel:${storePhone}`}
                className="px-3.5 py-2.5 rounded-xl bg-white border border-purple-300 text-purple-800 font-bold text-xs flex items-center gap-1 active:scale-95"
              >
                <span className="material-symbols-outlined text-[16px]">call</span>
                Call
              </a>
            )}
          </div>
        </div>

        {items.length > 0 && (
          <div className="bg-slate-50 rounded-2xl p-3 border border-slate-200">
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 block mb-2">Items to give back</span>
            <div className="space-y-2">
              {items.map((itm, i) => (
                <OrderItemRow key={itm._id || i} item={itm} />
              ))}
            </div>
          </div>
        )}

        <div className="rounded-2xl p-3 bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 space-y-1">
          <div className="flex justify-between">
            <span>Delivery earning</span>
            <span className="font-mono font-bold">{money(pr.deliveryPay)}</span>
          </div>
          {pr.returnCharge > 0 && (
            <div className="flex justify-between">
              <span>Return charge</span>
              <span className="font-mono font-bold">{money(pr.returnCharge)}</span>
            </div>
          )}
          <div className="flex justify-between font-black text-sm pt-1 border-t border-emerald-200">
            <span>You get after return</span>
            <span className="font-mono">{money(pr.riderEarning)}</span>
          </div>
        </div>

        <form onSubmit={submit} className="space-y-3">
          <label className="block text-center">
            <span className="font-display font-black text-sm text-slate-900 block">Ask the store for the return OTP</span>
            <span className="text-xs text-slate-500 block mt-0.5">Hand over the parcel first. The store sees the code on its order screen.</span>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={4}
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="0000"
              className="mt-3 w-44 h-14 text-center font-mono font-black text-2xl tracking-[0.4em] pl-[0.4em] text-slate-900 placeholder:text-slate-300 bg-white border-2 border-slate-300 rounded-xl focus:border-emerald-600 focus:outline-none"
            />
          </label>
          <button
            type="submit"
            disabled={otp.length !== 4 || saving}
            className="w-full py-4 rounded-2xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 text-white font-display font-black text-sm active:scale-98 cursor-pointer disabled:cursor-not-allowed"
          >
            {saving ? 'Checking…' : 'Submit OTP & finish return'}
          </button>
        </form>
      </div>
    </div>
  );
}
