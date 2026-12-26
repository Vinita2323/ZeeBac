import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import { OrderAPI } from '../../services/api';

// Everything the store does at the counter for a store pickup order, in one go:
// 1. Collect the amount: cash, or a UPI QR to the SELLER's own UPI ID.
// 2. Verify: the customer reads out the 4-digit pickup code from their app.
//    `onVerify(code)` hands the order over and resolves to { ok, message }.
// The bill is only made after that; the parent opens it once `onVerify` is ok.
// Closing in between is safe: a paid order reopens at step 2.
const fmt = (n) => Number(n || 0).toFixed(2);

export default function StoreBillingModal({ order, onClose, onOrderUpdated, onVerify }) {
  const [step, setStep] = useState(order?.paymentStatus === 'PAID' ? 'VERIFY' : 'COLLECT');
  const [code, setCode] = useState('');
  const [bill, setBill] = useState(order?.storeBill?.status === 'GENERATED' ? order.storeBill : null);
  const [qrUrl, setQrUrl] = useState(null);
  const [mode, setMode] = useState(order?.paymentMethod === 'CASH' ? 'CASH' : 'UPI');
  const [utr, setUtr] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const amount = Number(order?.finalPayableAmount || 0);

  useEffect(() => {
    let cancelled = false;
    if (bill?.upiUri) {
      QRCode.toDataURL(bill.upiUri, { width: 300, margin: 1, color: { dark: '#4a0093', light: '#ffffff' } })
        .then((url) => !cancelled && setQrUrl(url))
        .catch(() => !cancelled && setQrUrl(null));
    }
    return () => {
      cancelled = true;
    };
  }, [bill?.upiUri]);

  const apiError = (err, fallback) => err?.response?.data?.message || fallback;

  const handleGenerate = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await OrderAPI.generateStoreBill(order.orderId);
      if (res.success) {
        setBill(res.data.storeBill);
        onOrderUpdated?.(res.data.order);
      } else setError(res.message || 'Could not create the payment QR');
    } catch (err) {
      setError(apiError(err, 'Could not create the payment QR'));
      if (err?.response?.data?.code === 'SELLER_UPI_MISSING') setMode('CASH');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async () => {
    setError('');
    const payload = { method: mode };
    if (mode === 'UPI' && utr.trim()) payload.utr = utr.trim();
    setBusy(true);
    try {
      const res = await OrderAPI.confirmStoreBillPayment(order.orderId, payload);
      if (res.success) {
        onOrderUpdated?.(res.data.order);
        setStep('VERIFY');
      } else setError(res.message || 'Could not confirm payment');
    } catch (err) {
      // Already confirmed, e.g. from another phone: carry on with the code.
      if (err?.response?.data?.code === 'ALREADY_PAID') setStep('VERIFY');
      else setError(apiError(err, 'Could not confirm payment'));
    } finally {
      setBusy(false);
    }
  };

  const handleVerify = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    const result = await onVerify(code);
    setBusy(false);
    if (!result?.ok) setError(result?.message || 'Could not verify the code. Please try again.');
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1000] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-reveal"
      onClick={() => !busy && onClose?.()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-3xl max-w-sm w-full p-5 space-y-4 shadow-2xl border border-slate-100 text-left max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="font-display font-black text-[16px] text-slate-900">
              {step === 'COLLECT' ? 'Collect Amount' : 'Verify with Customer'}
            </h3>
            <p className="text-[12px] text-slate-500 mt-0.5">
              Order #{order.orderId} · {order.customerName || 'Customer'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onClose?.()}
            disabled={busy}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {step === 'COLLECT' ? (
          <>
            {/* Bill summary */}
            <div className="bg-slate-50 border border-slate-100 rounded-2xl p-3 space-y-1 text-[12px]">
              <div className="flex justify-between text-slate-600">
                <span>Items ({order.items?.length || 0})</span>
                <span className="font-mono">₹{fmt(order.itemTotal ?? order.totalAmount)}</span>
              </div>
              {Number(order.taxAmount) > 0 && (
                <div className="flex justify-between text-slate-600">
                  <span>GST</span>
                  <span className="font-mono">₹{fmt(order.taxAmount)}</span>
                </div>
              )}
              {Number(order.pointsRedeemed) > 0 && (
                <div className="flex justify-between text-emerald-700">
                  <span>Zeebac Points redeemed</span>
                  <span className="font-mono">−₹{fmt(order.pointsRedeemed)}</span>
                </div>
              )}
              <div className="flex justify-between pt-1 border-t border-slate-200 font-black text-[14px] text-slate-900">
                <span>To Collect</span>
                <span className="font-mono text-primary">₹{fmt(amount)}</span>
              </div>
            </div>

            {/* Method tabs */}
            <div className="grid grid-cols-2 gap-2">
              {['UPI', 'CASH'].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setMode(m);
                    setError('');
                  }}
                  className={`py-2 rounded-xl text-[12px] font-bold border cursor-pointer ${
                    mode === m ? 'bg-purple-700 text-white border-purple-700' : 'bg-white text-slate-700 border-slate-200'
                  }`}
                >
                  {m === 'UPI' ? 'UPI (Scan QR)' : 'Cash'}
                </button>
              ))}
            </div>

            {mode === 'UPI' ? (
              !bill ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleGenerate}
                  className="w-full py-3 rounded-2xl bg-purple-700 hover:bg-purple-800 text-white font-black text-[13px] flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[17px]">qr_code_2</span>
                  {busy ? 'Please wait…' : 'Show UPI QR'}
                </button>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-col items-center gap-1.5 bg-white border-2 border-purple-100 rounded-2xl p-3">
                    {qrUrl ? (
                      <img src={qrUrl} alt="UPI payment QR" className="w-52 h-52" />
                    ) : (
                      <div className="w-52 h-52 bg-slate-100 rounded-xl animate-pulse" />
                    )}
                    <p className="text-[12px] font-bold text-slate-900">Pay ₹{fmt(bill.amount)} to {bill.payeeName}</p>
                    <p className="text-[11px] font-mono text-slate-500">{bill.payeeVpa}</p>
                    <p className="text-[10.5px] text-slate-400">Ref: {bill.billRef}</p>
                  </div>
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 text-[11.5px] text-amber-900 leading-snug">
                    Payment goes directly to your UPI account. <b>Check your UPI app</b> for ₹{fmt(bill.amount)} before confirming.
                  </div>
                  <input
                    type="text"
                    value={utr}
                    onChange={(e) => setUtr(e.target.value.slice(0, 40))}
                    placeholder="UTR / Txn ID (optional)"
                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[13px] focus:border-purple-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleConfirm}
                    className="w-full py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[13px] flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-[17px]">check_circle</span>
                    {busy ? 'Confirming…' : 'UPI Received'}
                  </button>
                </div>
              )
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirm}
                className="w-full py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[13px] flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[17px]">payments</span>
                {busy ? 'Saving…' : `Cash Received ₹${fmt(amount)}`}
              </button>
            )}
          </>
        ) : (
          <form onSubmit={handleVerify} className="space-y-3">
            <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-3 text-[12.5px] text-emerald-900">
              <p className="font-black flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[18px]">check_circle</span>
                ₹{fmt(amount)} received
              </p>
            </div>
            <label className="block space-y-1.5">
              <span className="text-[12px] text-slate-700 block">
                Ask the customer for the 4-digit pickup code shown in their app.
              </span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                autoFocus
                maxLength={4}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, '').slice(0, 4));
                  setError('');
                }}
                placeholder="• • • •"
                className="w-full text-center tracking-[0.6em] font-mono font-black text-2xl py-3 rounded-2xl border-2 border-slate-200 focus:border-purple-600 focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy || code.length !== 4}
              className="w-full py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[13px] flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[17px]">verified</span>
              {busy ? 'Verifying…' : 'Verify & Hand Over'}
            </button>
          </form>
        )}

        {error && <p className="text-[12px] font-bold text-rose-600">{error}</p>}

        <p className="text-[10.5px] text-slate-400 leading-snug">
          {step === 'COLLECT'
            ? "Next, you will enter the customer's pickup code. The bill is then made automatically."
            : 'The bill opens automatically once the code is verified.'}
        </p>
      </div>
    </div>,
    document.body
  );
}
