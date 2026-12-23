import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { OrderAPI } from '../../../services/api';
import useAuthStore from '../../../store/useAuthStore';

/**
 * Stages at which a customer may still cancel: any order that is still open.
 * After Out for Delivery cancelling is charged; the preview call says how much.
 *
 * Mirrors CUSTOMER_CANCELLABLE_STAGES in backend/src/utils/returnPolicy.util.js.
 */
export const CANCELLABLE_STAGES = [
  'PLACED', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'RIDER_ASSIGNED',
  'ARRIVED_AT_PICKUP', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'ARRIVED_AT_CUSTOMER',
];

export const mayShowCancel = (order) => CANCELLABLE_STAGES.includes(order?.orderStatus);

/**
 * The cancel-order confirmation dialog, shared by the orders list and the order
 * tracking screen so both show the same points warning and the same rules.
 *
 * @param {object} order     the order being cancelled
 * @param {Function} onClose called when the dialog is dismissed
 * @param {Function} onCancelled called after a successful cancellation
 */
export default function CancelOrderDialog({ order, onClose, onCancelled }) {
  const updateBalance = useAuthStore((state) => state.updateBalance);
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');

  const [previewVersion, setPreviewVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    OrderAPI.getCancelPreview(order.orderId)
      .then((res) => alive && setPreview(res.data))
      .catch((err) => alive && setError(err.response?.data?.message || 'Could not load cancellation details.'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [order.orderId, previewVersion]);

  const confirm = async () => {
    setSubmitting(true);
    setError('');
    try {
      const res = await OrderAPI.cancelOrder(order.orderId, reason || 'Cancelled by customer', preview.charge);
      if (res.success) {
        if (typeof res.data?.balanceAfter === 'number' && updateBalance) updateBalance(res.data.balanceAfter);
        onCancelled?.(res.data);
        onClose?.();
      } else {
        setError(res.message || 'Could not cancel the order.');
        setSubmitting(false);
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Could not cancel the order.');
      setSubmitting(false);
      // The rider left with the parcel while this was open: show the new charge.
      if (err.response?.data?.code === 'CHARGE_CHANGED') {
        setLoading(true);
        setPreviewVersion((v) => v + 1);
      }
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[9999] bg-black/50 flex items-end sm:items-center justify-center p-3">
      <div className="bg-white w-full max-w-md rounded-3xl p-5 pb-[calc(1.25rem+max(1.25rem,env(safe-area-inset-bottom)))] sm:pb-5 space-y-4 max-h-[90dvh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h3 className="font-black text-[16px] text-slate-900">Cancel order #{order.orderId}?</h3>
          <button
            onClick={() => !submitting && onClose?.()}
            className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {loading ? (
          <div className="h-20 rounded-2xl bg-slate-100 animate-pulse" />
        ) : preview?.canCancel === false ? (
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 text-[12.5px] text-slate-700">
            This order can no longer be cancelled.
            {order.orderStatus === 'DELIVERED'
              ? ' It has already been delivered — you can raise a return instead.'
              : ' It is already closed.'}
          </div>
        ) : preview ? (
          preview.charge > 0 ? (
            <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-[12.5px] text-red-900 space-y-1.5">
              <p className="font-black text-[13.5px]">Cancelling now costs ₹{preview.charge}</p>
              <p>
                {preview.basis === 'ENTIRE_ORDER'
                  ? 'Your food is already out for delivery, so the full order amount is charged.'
                  : 'This order is already out for delivery, so the delivery charge is collected.'}
              </p>
              {preview.chargeFromPayment > 0 && <p>₹{preview.chargeFromPayment} is kept from your online payment.</p>}
              {preview.pointsDeduction > 0 && <p>{preview.pointsDeduction} Zeebac Points are deducted from your wallet.</p>}
              {preview.walletRefund > 0 && <p>₹{preview.walletRefund} is refunded to your Zeebac wallet.</p>}
              {preview.pointsRefund > 0 && <p>{preview.pointsRefund} points you used on this order will be returned.</p>}
              <p>
                Wallet balance after cancelling:{' '}
                <strong className={preview.balanceAfter < 0 ? 'text-red-700' : ''}>{preview.balanceAfter} points</strong>
                {preview.balanceAfter < 0 && ' (negative balance, recovered from your future cashback)'}
              </p>
            </div>
          ) : (
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-[12.5px] text-emerald-900">
              Cancelling now is free.
              {preview.walletRefund > 0 && ` ₹${preview.walletRefund} will be refunded to your Zeebac wallet.`}
              {preview.pointsRefund > 0 && ` ${preview.pointsRefund} points you used on this order will be returned.`}
            </div>
          )
        ) : null}

        {preview?.canCancel !== false && (
          <textarea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason (optional)"
            className="w-full p-3 rounded-xl border border-slate-200 text-[13px] focus:outline-none focus:border-purple-500"
          />
        )}

        {error && <p className="text-[12px] text-red-600 font-semibold">{error}</p>}

        <div className="flex gap-2">
          <button
            onClick={() => onClose?.()}
            disabled={submitting}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 text-slate-700 font-bold text-[13px] cursor-pointer disabled:opacity-50"
          >
            {preview?.canCancel === false ? 'Close' : 'Keep order'}
          </button>
          {preview?.canCancel !== false && (
            <button
              onClick={confirm}
              disabled={submitting || loading || !preview}
              className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-[13px] cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Cancelling…' : preview?.charge > 0 ? `Cancel & pay ₹${preview.charge}` : 'Cancel order'}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
