import { useState } from 'react';
import { toast } from 'react-hot-toast';
import { OrderAPI } from '../../services/api';

// Store pickup paid by UPI straight to the store. Only the store can see whether
// the money arrived, so the order is paid when the store says so here — the same
// step as confirming a UPI payment on a scanned store bill.
// Render it only while isStoreUpiUnconfirmed(order) is true.
export default function UpiPaymentConfirm({ order, onUpdated }) {
  const [busy, setBusy] = useState(false);
  const utr = order?.upiDetails?.submittedUtr || '';
  const amount = Number(order?.finalPayableAmount || 0).toFixed(2).replace(/\.00$/, '');

  const answer = async (received) => {
    setBusy(true);
    try {
      const res = await OrderAPI.answerUpiPayment(order.orderId, received);
      toast.success(res.message);
      onUpdated?.(res.data.order);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  if (!utr) {
    return (
      <p className="w-full text-[12px] font-bold text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-2.5 text-left">
        Waiting for the customer to pay and send the UTR.
      </p>
    );
  }

  return (
    <div className="w-full space-y-2 p-3 bg-white rounded-2xl border border-purple-200 text-left whitespace-normal" onClick={(e) => e.stopPropagation()}>
      <p className="text-[12px] font-bold text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
        Customer says they paid. UTR ends in {utr.slice(-4)}.
      </p>
      <p className="text-[11px] text-slate-600 leading-snug">
        Check your UPI app or bank that ₹{amount} has arrived before confirming.
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => answer(false)}
          disabled={busy}
          className="px-3 h-10 bg-white hover:bg-rose-50 border border-rose-200 text-rose-600 rounded-xl font-bold text-xs cursor-pointer disabled:opacity-50"
        >
          Not received
        </button>
        <button
          type="button"
          onClick={() => answer(true)}
          disabled={busy}
          className="flex-1 h-10 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs cursor-pointer disabled:opacity-50"
        >
          {busy ? 'Saving...' : `I received ₹${amount}`}
        </button>
      </div>
    </div>
  );
}
