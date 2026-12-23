import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { OrderAPI } from '../../../services/api';

// Store-pickup online payment: a DIRECT UPI intent into the store owner's own
// UPI ID (no Razorpay, no admin collection) — the customer is buying straight
// from the store, so the money goes straight to the store.
const fmt = (n) => {
  const num = Math.round((Number(n) || 0) * 100) / 100;
  return Number.isInteger(num) ? num.toString() : num.toFixed(2);
};

export default function StoreUpiPaymentCard({ order, onSubmitted }) {
  const upi = order?.upiDetails || {};
  const amount = Number(order?.finalPayableAmount || 0);
  const [qrUrl, setQrUrl] = useState(null);
  const [utr, setUtr] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (upi.upiUri) {
      QRCode.toDataURL(upi.upiUri, { width: 260, margin: 1, color: { dark: '#4a0093', light: '#ffffff' } })
        .then((url) => !cancelled && setQrUrl(url))
        .catch(() => !cancelled && setQrUrl(null));
    }
    return () => {
      cancelled = true;
    };
  }, [upi.upiUri]);

  const handleCopy = () => {
    if (!upi.payeeVpa) return;
    navigator.clipboard.writeText(upi.payeeVpa);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleVerify = async () => {
    const clean = utr.replace(/\D/g, '');
    if (clean.length !== 12) {
      setError('Enter the 12-digit UPI reference (UTR) from your payment app.');
      return;
    }
    setError('');
    setIsVerifying(true);
    try {
      const res = await OrderAPI.verifyOrderUpi(order.orderId, clean);
      if (res.success) {
        setUtr('');
        onSubmitted?.(res.data.order);
      } else {
        setError(res.message || 'Could not send this. Please check the UTR.');
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Could not send this. Please check the UTR.');
    } finally {
      setIsVerifying(false);
    }
  };

  // The UTR is with the store. Do not offer to pay again meanwhile.
  if (upi.submittedUtr) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex items-start gap-3 shadow-2xs">
        <span className="material-symbols-outlined text-amber-700 text-[24px] shrink-0">hourglass_top</span>
        <div className="text-[12px] text-amber-900 space-y-0.5">
          <p className="font-black text-[13px]">Sent. Waiting for the store to confirm your payment.</p>
          <p>
            ₹{fmt(amount)} to {upi.payeeName || order.storeName} · UTR ends in {upi.submittedUtr.slice(-4)}
          </p>
          <p className="text-[11px] text-amber-800">Please do not pay again. This page updates by itself.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-purple-50 border border-purple-200 rounded-2xl p-4 space-y-3 shadow-2xs">
      {upi.notReceivedAt && (
        <p className="text-[12px] font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-2.5">
          The store could not find your payment. If you already paid, check the UTR and send it again.
        </p>
      )}
      <div className="flex items-center justify-between">
        <div>
          <p className="text-[11px] font-black text-purple-900 uppercase tracking-wider">Pay the Store by UPI</p>
          <p className="text-[11px] text-purple-800">
            Paying {upi.payeeName || order.storeName} directly — no gateway in between.
          </p>
        </div>
        <span className="font-mono font-black text-[16px] text-purple-900">₹{fmt(amount)}</span>
      </div>

      <div className="flex flex-col items-center gap-1.5 bg-white rounded-xl p-3 border border-purple-100">
        {qrUrl ? (
          <img src={qrUrl} alt="Store UPI QR" className="w-44 h-44" />
        ) : (
          <div className="w-44 h-44 bg-slate-100 rounded-lg animate-pulse" />
        )}
        {upi.payeeVpa && (
          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1.5 text-[11px] font-mono font-bold text-slate-700 cursor-pointer"
          >
            <span>{upi.payeeVpa}</span>
            <span className="material-symbols-outlined text-[14px] text-purple-700">
              {copied ? 'check_circle' : 'content_copy'}
            </span>
          </button>
        )}
        {upi.upiUri && (
          <a
            href={upi.upiUri}
            className="mt-1 w-full text-center py-2.5 rounded-xl bg-purple-700 text-white font-black text-[12.5px]"
          >
            Open UPI App (GPay / PhonePe / Paytm)
          </a>
        )}
        <p className="text-[10.5px] text-slate-400 text-center leading-snug">
          Scan or tap to pay. The money goes straight to the store. Then send the UTR below.
        </p>
      </div>

      <div className="space-y-2">
        <label className="text-[11px] font-bold text-purple-900">Paid already? Enter the 12-digit UPI reference (UTR)</label>
        <div className="flex gap-2">
          <input
            value={utr}
            onChange={(e) => setUtr(e.target.value.replace(/\D/g, '').slice(0, 12))}
            inputMode="numeric"
            placeholder="123456789012"
            className="flex-1 px-3 py-2.5 rounded-xl border border-purple-200 bg-white font-mono text-[13px] tracking-wider focus:outline-none focus:ring-2 focus:ring-purple-500/30"
          />
          <button
            type="button"
            onClick={handleVerify}
            disabled={isVerifying}
            className={`px-4 rounded-xl bg-purple-700 text-white font-black text-[12.5px] cursor-pointer active:scale-95 transition-all ${
              isVerifying ? 'opacity-70 cursor-not-allowed' : ''
            }`}
          >
            {isVerifying ? 'Sending…' : 'Submit'}
          </button>
        </div>
        {error && <p className="text-[11px] font-bold text-rose-600">{error}</p>}
        <p className="text-[10.5px] text-slate-500">
          The store checks its account and confirms. Your order is accepted after that.
        </p>
      </div>
    </div>
  );
}
