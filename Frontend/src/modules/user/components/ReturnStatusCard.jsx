import { useState, useEffect } from 'react';
import { toast } from 'react-hot-toast';
import { OrderAPI, getMediaUrl } from '../../../services/api';
import { getReturnProcessModel } from '../../../utils/returnStatus';
import { openReturnPickupFeeCheckout } from '../../../utils/razorpayOrderCheckout';
import { consumeRazorpayReturn } from '../../../utils/razorpayRedirect';

const formatCurrency = (val) => {
  const num = Math.round((Number(val) || 0) * 100) / 100;
  return Number.isInteger(num) ? num.toString() : num.toFixed(2);
};

const formatStoreAddress = (loc) =>
  [loc?.fullAddress, loc?.landmark, loc?.city, loc?.state, loc?.pincode]
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .join(', ');

const NON_CANCELLABLE_RETURN_STATUSES = [
  'PICKED_UP',
  'HANDED_TO_SELLER',
  'QUALITY_CHECKED',
  'REFUND_INITIATED',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
  // The rider turned the pickup away as a mismatch; the request is closed.
  'PICKUP_FAILED',
];

/**
 * Displays the active (or latest) return status, visual step progress bar,
 * explicit next-step guidance, and handover/action controls at the top of the
 * specific order page.
 */
export default function ReturnStatusCard({ returnRequest, order, onRefresh }) {
  const [busyAction, setBusyAction] = useState('');
  const model = getReturnProcessModel(returnRequest, order);

  const returnId = returnRequest?.returnId;
  const pickupOtp = returnRequest?.pickup?.customerOtp;
  const showOtp =
    Boolean(pickupOtp) &&
    ((model.status === 'APPROVED' && model.pickupMode === 'IN_STORE') ||
      model.status === 'RIDER_ASSIGNED');

  const canCancelReturn = Boolean(returnId) && !NON_CANCELLABLE_RETURN_STATUSES.includes(model.status);
  const canPayPickupFee =
    Boolean(returnId) &&
    model.status === 'APPROVED' &&
    model.pickupMode === 'RIDER' &&
    returnRequest?.pickupFee?.status !== 'PAID' &&
    Number(returnRequest?.pickupFee?.amount || 0) > 0;
  const canSwitchToStore =
    Boolean(returnId) &&
    ['REQUESTED', 'APPROVED'].includes(model.status) &&
    model.pickupMode === 'RIDER' &&
    returnRequest?.pickupFee?.status !== 'PAID';

  const storeAddressText = formatStoreAddress(returnRequest?.returnLocation);
  const storeCoords = returnRequest?.returnLocation?.coordinates;
  const storeDirectionsUrl =
    model.pickupMode === 'IN_STORE' && model.status === 'APPROVED'
      ? Array.isArray(storeCoords) && storeCoords.length === 2
        ? `https://www.google.com/maps/dir/?api=1&destination=${storeCoords[1]},${storeCoords[0]}`
        : storeAddressText
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
            `${returnRequest?.returnLocation?.storeName || order?.storeName || ''} ${storeAddressText}`
          )}`
        : ''
      : '';

  // Back from the bank page (Razorpay redirect mode): confirm the pickup fee.
  useEffect(() => {
    if (!returnId) return;
    const ret = consumeRazorpayReturn('return_pickup_fee');
    if (!ret) return;
    if (ret.status !== 'success') {
      toast.error(`Pickup fee payment failed: ${ret.reason || 'Gateway error'}`);
      return;
    }
    OrderAPI.verifyReturnPickupFee(ret.context.returnId || returnId, ret.response)
      .then((res) => {
        if (!res?.success) throw new Error(res?.message || 'Verification failed');
        toast.success('Pickup fee paid! A rider will be assigned shortly.');
        onRefresh?.();
      })
      .catch((err) => toast.error(err.response?.data?.message || err.message || 'Could not confirm the pickup fee yet.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returnId]);

  const handlePayPickupFee = async () => {
    if (!returnId || busyAction) return;
    setBusyAction('pay');
    try {
      const res = await OrderAPI.getReturnPickupFeeCheckout(returnId);
      if (!res?.success || !res.data?.razorpayOrderId) {
        toast.error(res?.message || 'Could not start pickup fee checkout.');
        return;
      }
      await openReturnPickupFeeCheckout(res.data, {
        onVerified: () => {
          toast.success('Pickup fee paid! A rider will be assigned shortly.');
          onRefresh?.();
        },
        onPaymentFailed: (msg) => toast.error(msg),
      });
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not start pickup fee payment.');
    } finally {
      setBusyAction('');
    }
  };

  const handleSwitchToStore = async () => {
    if (!returnId || busyAction) return;
    setBusyAction('switch');
    try {
      const res = await OrderAPI.switchReturnToStore(returnId);
      if (res?.success) {
        toast.success(res.message || 'Switched to free store drop-off.');
        onRefresh?.();
      } else {
        toast.error(res?.message || 'Could not switch return mode.');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not switch return mode.');
    } finally {
      setBusyAction('');
    }
  };

  const handleCancelReturn = async () => {
    if (!returnId || busyAction) return;
    setBusyAction('cancel');
    try {
      const res = await OrderAPI.cancelReturn(returnId, 'Cancelled by customer');
      if (res?.success) {
        toast.success(res.message || 'Return request cancelled.');
        onRefresh?.();
      } else {
        toast.error(res?.message || 'Could not cancel return request.');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not cancel return request.');
    } finally {
      setBusyAction('');
    }
  };

  // A return can now end badly in two ways: the store declined it on review, or
  // the rider found the item did not match and never collected it. Both are
  // closed and must not be painted as still in progress.
  const endedBadly = model.isRejected || model.isPickupFailed;

  const cardSurface = endedBadly
    ? 'bg-rose-50/70 border-rose-200'
    : model.isCompleted
    ? 'bg-emerald-50/60 border-emerald-200'
    : 'bg-white border-amber-200';

  const progressBarColor = endedBadly
    ? 'bg-rose-500'
    : model.isCompleted
    ? 'bg-emerald-500'
    : 'bg-purple-600';

  return (
    <section className={`rounded-3xl p-5 border shadow-md space-y-4 transition-all ${cardSurface}`}>
      {/* Header row */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-black border ${model.meta.badgeClass}`}
          >
            <span className="material-symbols-outlined text-[14px]">{model.meta.icon}</span>
            <span>{model.meta.label}</span>
          </span>
          {returnId && (
            <span className="text-[11px] font-mono font-bold text-slate-500">#{returnId}</span>
          )}
        </div>

        <span className="text-[10.5px] font-extrabold px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 inline-flex items-center gap-1">
          <span className="material-symbols-outlined text-[13px]">
            {model.pickupMode === 'IN_STORE' ? 'storefront' : 'two_wheeler'}
          </span>
          <span>{model.pickupMode === 'IN_STORE' ? 'Store Drop-off' : 'Home Pickup'}</span>
        </span>
      </div>

      {/* Headline */}
      <div>
        <p className="text-[10.5px] font-black uppercase tracking-wider text-slate-400">
          Return Status
        </p>
        <h2 className="font-display font-black text-[19px] text-slate-900 leading-snug mt-0.5">
          {model.headline}
        </h2>
      </div>

      {/* Step Process Bar */}
      <div className="space-y-2.5 pt-1">
        <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-500 ${progressBarColor}`}
            style={{ width: `${Math.max(8, model.progressPercent)}%` }}
          />
        </div>

        <div
          className={`grid gap-1.5 text-center ${
            model.steps.length === 5 ? 'grid-cols-5' : 'grid-cols-6'
          }`}
        >
          {model.steps.map((step, idx) => {
            const isDone = model.isCompleted ? true : idx < model.currentStepIndex;
            const isCurrent = !model.isCompleted && idx === model.currentStepIndex;
            const isNext = !model.isTerminal && idx === model.currentStepIndex + 1;

            let circleClass = 'bg-slate-100 text-slate-400 border border-slate-200';
            let labelClass = 'text-slate-400';

            if (isDone) {
              circleClass = endedBadly
                ? 'bg-rose-500 text-white border border-rose-500'
                : 'bg-emerald-600 text-white border border-emerald-600 shadow-xs';
              labelClass = endedBadly ? 'text-rose-700' : 'text-emerald-800';
            } else if (isCurrent) {
              circleClass = endedBadly
                ? 'bg-rose-600 text-white border border-rose-600 ring-4 ring-rose-100'
                : 'btn-primary-gradient text-white ring-4 ring-purple-100 shadow-sm';
              labelClass = endedBadly ? 'text-rose-700' : 'text-purple-800';
            } else if (isNext) {
              circleClass =
                'bg-amber-50 text-amber-700 border-2 border-dashed border-amber-400';
              labelClass = 'text-amber-800';
            }

            return (
              <div key={step.key} className="flex flex-col items-center gap-1 min-w-0">
                <div className="relative">
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center transition-all ${circleClass}`}
                  >
                    <span className="material-symbols-outlined text-[16px]">
                      {isDone ? 'check' : step.icon}
                    </span>
                  </div>
                  {isNext && (
                    <span className="absolute -top-1.5 -right-2.5 px-1 py-0.2 rounded bg-amber-500 text-white text-[8px] font-black tracking-tight uppercase">
                      Next
                    </span>
                  )}
                </div>
                <span className={`text-[9.5px] font-bold leading-tight break-words ${labelClass}`}>
                  {step.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Explicit Next Step Box */}
      <div
        className={`rounded-2xl p-3.5 border flex items-start gap-2.5 ${
          endedBadly
            ? 'bg-white border-rose-200 text-rose-900'
            : model.isCompleted
            ? 'bg-white border-emerald-200 text-emerald-950'
            : 'bg-purple-50/70 border-purple-200 text-slate-900'
        }`}
      >
        <div
          className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
            endedBadly
              ? 'bg-rose-100 text-rose-700'
              : model.isCompleted
              ? 'bg-emerald-100 text-emerald-700'
              : 'bg-purple-600 text-white'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]">{model.nextStep.icon}</span>
        </div>
        <div className="min-w-0 flex-1">
          <p
            className={`text-[10px] font-black uppercase tracking-wider ${
              endedBadly ? 'text-rose-700' : model.isCompleted ? 'text-emerald-700' : 'text-purple-700'
            }`}
          >
            {model.isCompleted ? 'Completed' : model.isTerminal ? 'Return Closed' : 'Next Step'}
          </p>
          <p className="font-bold text-[12.5px] text-slate-900 leading-snug">
            {model.nextStep.label}
          </p>
          <p className="text-[11.5px] text-slate-600 leading-snug mt-0.5">
            {model.nextStep.description}
          </p>
        </div>
      </div>

      {/* Handover OTP Box when ready */}
      {showOtp && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 text-center space-y-0.5">
          <p className="text-[10px] font-black text-amber-800 uppercase tracking-wider">
            {model.pickupMode === 'IN_STORE'
              ? 'Share This Code at the Store Counter'
              : 'Share This Pickup OTP With Your Return Rider'}
          </p>
          <p className="font-mono font-black text-[22px] text-amber-900 tracking-widest">
            {pickupOtp}
          </p>
        </div>
      )}

      {/* Return Rider Card */}
      {returnRequest?.pickup?.riderName && ['RIDER_ASSIGNED', 'PICKED_UP'].includes(model.status) && (
        <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[18px]">two_wheeler</span>
            </div>
            <div className="min-w-0">
              <p className="text-[10px] font-bold uppercase text-slate-400">Return Pickup Rider</p>
              <p className="text-[12.5px] font-black text-slate-900 truncate">
                {returnRequest.pickup.riderName}
              </p>
            </div>
          </div>
          {returnRequest.pickup.riderPhone && (
            <a
              href={`tel:${returnRequest.pickup.riderPhone}`}
              className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-[11px] inline-flex items-center gap-1 shrink-0"
            >
              <span className="material-symbols-outlined text-[14px]">call</span>
              <span>Call</span>
            </a>
          )}
        </div>
      )}

      {/* Store Drop-off Location when IN_STORE & APPROVED */}
      {model.pickupMode === 'IN_STORE' && model.status === 'APPROVED' && (storeAddressText || storeDirectionsUrl) && (
        <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3 space-y-2">
          <div>
            <p className="text-[10px] font-bold uppercase text-slate-400">Drop-off Store</p>
            <p className="text-[12.5px] font-black text-slate-900">
              {returnRequest?.returnLocation?.storeName || order?.storeName}
            </p>
            {storeAddressText && (
              <p className="text-[11px] text-slate-600 leading-snug">{storeAddressText}</p>
            )}
          </div>
          <div className="flex gap-2">
            {storeDirectionsUrl && (
              <a
                href={storeDirectionsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 py-2 rounded-xl btn-primary-gradient text-white font-bold text-[11.5px] flex items-center justify-center gap-1"
              >
                <span className="material-symbols-outlined text-[15px]">directions</span>
                <span>Get Directions</span>
              </a>
            )}
            {returnRequest?.returnLocation?.phone && (
              <a
                href={`tel:${returnRequest.returnLocation.phone}`}
                className="flex-1 py-2 rounded-xl bg-white border border-purple-200 text-purple-700 font-bold text-[11.5px] flex items-center justify-center gap-1"
              >
                <span className="material-symbols-outlined text-[15px]">call</span>
                <span>Call Store</span>
              </a>
            )}
          </div>
        </div>
      )}

      {/* Return Items + Refund Summary */}
      {(returnRequest?.items?.length > 0 || Number(returnRequest?.refund?.totalAmount) > 0) && (
        <div className="bg-slate-50/90 border border-slate-200/80 rounded-2xl p-3 space-y-2 text-[11.5px]">
          {returnRequest?.items?.length > 0 && (
            <div className="space-y-1">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                Returning Items ({returnRequest.items.length})
              </p>
              {returnRequest.items.map((it, i) => (
                <div key={i} className="flex items-center justify-between gap-2 text-slate-700 font-semibold">
                  <span className="truncate">
                    {it.quantity}× {it.name}
                  </span>
                  <span className="font-mono text-slate-900 shrink-0">
                    ₹{formatCurrency((Number(it.lineRefund) || 0) + (Number(it.taxRefund) || 0))}
                  </span>
                </div>
              ))}
            </div>
          )}
          {Number(returnRequest?.refund?.totalAmount) > 0 && (
            <div className="flex items-center justify-between pt-1.5 border-t border-slate-200/80 font-black text-slate-900">
              <span>
                {model.isCompleted ? 'Refunded Amount' : 'Estimated Refund'}{' '}
                <span className="font-semibold text-slate-500">
                  ({returnRequest.refund.method === 'ORIGINAL' ? 'Original Method' : 'Zeebac Wallet'})
                </span>
              </span>
              <span className="font-mono text-emerald-700">
                ₹{formatCurrency(returnRequest.refund.totalAmount)}
              </span>
            </div>
          )}
          {Array.isArray(returnRequest?.images) && returnRequest.images.length > 0 && (
            <div className="pt-1.5 border-t border-slate-200/80 space-y-1.5">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                Your Proof Photos ({returnRequest.images.length})
              </p>
              <div className="flex items-center gap-2 flex-wrap">
                {returnRequest.images.map((img, i) => (
                  <a
                    key={i}
                    href={getMediaUrl(img)}
                    target="_blank"
                    rel="noreferrer"
                    className="w-12 h-12 rounded-xl overflow-hidden border border-slate-200 bg-white block"
                  >
                    <img src={getMediaUrl(img)} alt={`Proof ${i + 1}`} className="w-full h-full object-cover" />
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Return Actions */}
      {(canPayPickupFee || canSwitchToStore || canCancelReturn) && (
        <div className="flex flex-wrap gap-2 pt-0.5">
          {canPayPickupFee && (
            <button
              type="button"
              onClick={handlePayPickupFee}
              disabled={Boolean(busyAction)}
              className="flex-1 min-w-[160px] py-2 px-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11.5px] cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'pay'
                ? 'Opening Payment…'
                : `Pay Pickup Fee ₹${formatCurrency(returnRequest?.pickupFee?.amount)}`}
            </button>
          )}
          {canSwitchToStore && (
            <button
              type="button"
              onClick={handleSwitchToStore}
              disabled={Boolean(busyAction)}
              className="flex-1 min-w-[160px] py-2 px-3 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-800 border border-purple-200 font-bold text-[11.5px] cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'switch' ? 'Switching…' : 'Switch to Free Store Drop-off'}
            </button>
          )}
          {canCancelReturn && (
            <button
              type="button"
              onClick={handleCancelReturn}
              disabled={Boolean(busyAction)}
              className="py-2 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-[11.5px] cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'cancel' ? 'Cancelling…' : 'Cancel Return'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
