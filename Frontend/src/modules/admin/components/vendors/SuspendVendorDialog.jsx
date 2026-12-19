import { useState } from 'react';
import { createPortal } from 'react-dom';

export default function SuspendVendorDialog({ vendorName, mode = 'suspend', onConfirm, onClose }) {
  const [reason, setReason] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  const isReactivate = mode === 'reactivate';

  const handleConfirm = async () => {
    const trimmed = reason.trim();
    if (!isReactivate && trimmed.length < 5) {
      setError('Please enter a reason (at least 5 characters).');
      return;
    }
    if (isSubmitting) return;
    setError('');
    setIsSubmitting(true);
    try {
      await onConfirm(trimmed);
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || `Failed to ${mode} vendor.`);
    } finally {
      setIsSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 bg-black/50 z-[70] flex items-center justify-center p-4"
      style={{ backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
    >
      <div className="bg-white rounded-2xl w-full max-w-[440px] shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="p-6 overflow-y-auto">
          <div className={`w-14 h-14 rounded-full flex items-center justify-center mb-4 ${isReactivate ? 'bg-emerald-100' : 'bg-rose-100'}`}>
            <span className={`material-symbols-outlined text-[28px] ${isReactivate ? 'text-emerald-600' : 'text-rose-600'}`}>
              {isReactivate ? 'check_circle' : 'block'}
            </span>
          </div>
          <h3 className="font-bold text-[18px] text-on-surface mb-1">
            {isReactivate ? 'Reactivate Vendor' : 'Suspend Vendor'}
          </h3>
          <p className="text-[13.5px] text-on-surface-variant mb-5">
            {isReactivate ? (
              <>
                Reactivating <span className="font-bold">{vendorName}</span> will restore store visibility and allow them to log in and accept orders again.
              </>
            ) : (
              <>
                Suspending <span className="font-bold">{vendorName}</span> will immediately hide their store and products from customers, block new orders, and prevent login. The vendor will see this exact reason when trying to log in.
              </>
            )}
          </p>

          <label className="block text-[11px] font-bold text-on-surface-variant uppercase tracking-wider mb-1.5">
            {isReactivate ? 'Reactivation Note (Optional)' : 'Suspension Reason *'}
          </label>
          <textarea
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              if (error) setError('');
            }}
            rows={3}
            placeholder={
              isReactivate
                ? 'E.g., Issue resolved after verification call.'
                : 'E.g., Repeated customer complaints about fake bills / counterfeit items.'
            }
            className="w-full px-3 py-2.5 border border-outline-variant/30 rounded-xl outline-none focus:border-primary text-[13.5px] resize-none"
            autoFocus
          />
          {error && <p className="text-[12px] text-red-600 font-semibold mt-2">{error}</p>}
        </div>
        <div className="p-4 border-t border-outline-variant/10 flex gap-3 bg-surface-container-lowest shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="flex-1 h-11 rounded-xl border border-outline-variant/20 font-bold text-[13.5px] text-on-surface-variant hover:bg-surface-container-low transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={isSubmitting || (!isReactivate && reason.trim().length < 5)}
            className={`flex-1 h-11 rounded-xl text-white font-bold text-[13.5px] transition-colors cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2 ${
              isReactivate ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
            }`}
          >
            {isSubmitting ? (
              <span className="w-4 h-4 border-2 border-white/60 border-t-transparent rounded-full animate-spin" />
            ) : isReactivate ? (
              'Reactivate Store'
            ) : (
              'Suspend Store'
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
