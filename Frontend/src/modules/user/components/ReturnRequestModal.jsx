import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'react-hot-toast';
import { OrderAPI, getMediaUrl } from '../../../services/api';
import { TERMINAL_RETURN_STATUSES } from '../../../utils/returnStatus';

/**
 * Customer-facing return request flow for a delivered order.
 *
 * The whole return pipeline already existed on the server (eligibility, per-line
 * windows, pickup fee, refund maths, rider collection, seller quality check) but
 * nothing in the customer app ever called it, so there was no way to start a
 * return. This is that entry point.
 *
 * Everything shown here comes from the eligibility endpoint — which lines are
 * still returnable, how many of each, the window, and what each pickup mode
 * costs. Nothing is decided locally, so the screen cannot promise a return the
 * server would refuse.
 */

// Mirrors the enum on ReturnRequest.reason.
const REASONS = [
  { code: 'DAMAGED', label: 'Arrived damaged', icon: 'broken_image' },
  { code: 'WRONG_ITEM', label: 'Wrong item sent', icon: 'swap_horiz' },
  { code: 'MISSING_ITEM', label: 'Item missing from the order', icon: 'remove_shopping_cart' },
  { code: 'QUALITY_ISSUE', label: 'Quality is not acceptable', icon: 'thumb_down' },
  { code: 'EXPIRED', label: 'Expired or near expiry', icon: 'event_busy' },
  { code: 'SIZE_FIT_ISSUE', label: 'Size or fit is wrong', icon: 'straighten' },
  { code: 'NOT_AS_DESCRIBED', label: 'Not as described', icon: 'report' },
  { code: 'OTHER', label: 'Something else', icon: 'more_horiz' },
];

const rupees = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;

// buildReturnLocation sends the shop address in parts, never as one string.
const formatStoreAddress = (loc) =>
  [loc?.fullAddress, loc?.landmark, loc?.city, loc?.state, loc?.pincode]
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .join(', ');

const formatWindow = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};

export default function ReturnRequestModal({ order, onClose, onCreated }) {
  const [isLoading, setIsLoading] = useState(true);
  const [eligibility, setEligibility] = useState(null);
  const [loadError, setLoadError] = useState('');

  // index -> quantity chosen for return
  const [picked, setPicked] = useState({});
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [proofFiles, setProofFiles] = useState([]);
  const proofFilesRef = useRef([]);
  const [pickupMode, setPickupMode] = useState('');
  // Where the refund is sent. Admin pays it by hand, so it is asked for up front.
  const [payoutType, setPayoutType] = useState('UPI');
  const [upiId, setUpiId] = useState('');
  const [bank, setBank] = useState({ accountHolderName: '', accountNumber: '', ifscCode: '', bankName: '' });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const orderId = order?.orderId;

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setIsLoading(true);
      setLoadError('');
      try {
        const res = await OrderAPI.getReturnEligibility(orderId);
        if (cancelled) return;
        if (res?.success) {
          setEligibility(res.data);
          const onlyReturnable = (res.data?.lines || []).filter((l) => l.returnable);
          if (onlyReturnable.length === 1 && Number(onlyReturnable[0].availableQuantity) === 1) {
            setPicked({ [onlyReturnable[0].index]: 1 });
          }
        } else {
          setLoadError(res?.message || 'Could not check whether this order can be returned.');
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err.response?.data?.message || 'Could not check whether this order can be returned.'
          );
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    if (orderId) load();
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  // Memoised so the per-unit refund maths below is not rebuilt on every render.
  const lines = useMemo(() => eligibility?.lines || [], [eligibility?.lines]);
  const returnableLines = lines.filter((l) => l.returnable);
  const blockedLines = lines.filter((l) => !l.returnable);

  // A return already running blocks a second one — the server enforces one open
  // return per order, so say that instead of letting them fill the form in vain.
  const openReturn = (eligibility?.existingReturns || []).find(
    (r) => !TERMINAL_RETURN_STATUSES.includes(r.status)
  );

  const selectedItems = useMemo(
    () =>
      Object.entries(picked)
        .map(([index, quantity]) => ({ index: Number(index), quantity: Number(quantity) }))
        .filter((r) => r.quantity > 0),
    [picked]
  );

  // What the selection is actually worth. The eligibility response prices each
  // line per unit so this can be recomputed as items are ticked, without another
  // round trip — the server re-checks it authoritatively on submit either way.
  const estimatedRefund = useMemo(() => {
    const byIndex = new Map(lines.map((l) => [l.index, Number(l.unitRefund) || 0]));
    const total = selectedItems.reduce(
      (sum, row) => sum + (byIndex.get(row.index) || 0) * row.quantity,
      0
    );
    return Math.round(total * 100) / 100;
  }, [lines, selectedItems]);

  const pickupFeeAmount = Number(eligibility?.pickupFee || 0);

  /**
   * The two rules that withdraw home pickup, mirrored from the server so the
   * screen never offers a collection the submit would then refuse:
   *   - the order was paid straight to the store, which refunds in person; and
   *   - the refund would not exceed the pickup charge, so paying to have it
   *     collected would leave the customer out of pocket.
   */
  const pickupOptions = useMemo(
    () =>
      (eligibility?.pickupOptions || []).map((opt) => {
        if (opt.mode !== 'RIDER' || !opt.available) return opt;
        if (selectedItems.length > 0 && estimatedRefund > 0 && estimatedRefund <= pickupFeeAmount) {
          return {
            ...opt,
            available: false,
            unavailableReason: `The ₹${pickupFeeAmount} pickup charge is not less than your ₹${estimatedRefund} refund on these items, so home pickup is not worth it. A store drop-off is free.`,
          };
        }
        return opt;
      }),
    [eligibility?.pickupOptions, selectedItems.length, estimatedRefund, pickupFeeAmount]
  );

  const chosenOption = pickupOptions.find((o) => o.mode === pickupMode);
  const pickupFee = Number(chosenOption?.fee || 0);

  // Drop a mode that the current selection has just made unavailable, rather
  // than leaving an impossible choice selected and failing at submit.
  useEffect(() => {
    if (!pickupMode) return;
    const still = pickupOptions.find((o) => o.mode === pickupMode);
    if (still && still.available === false) setPickupMode('');
  }, [pickupOptions, pickupMode]);

  const setQuantity = (line, quantity) => {
    const capped = Math.max(0, Math.min(quantity, line.availableQuantity));
    setPicked((prev) => ({ ...prev, [line.index]: capped }));
  };

  useEffect(() => {
    proofFilesRef.current = proofFiles;
  }, [proofFiles]);

  useEffect(() => {
    return () => {
      proofFilesRef.current.forEach((p) => {
        if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
      });
    };
  }, []);

  const handleProofFilesChange = (e) => {
    const incoming = Array.from(e.target.files || []);
    e.target.value = '';
    if (incoming.length === 0) return;

    const validImages = incoming.filter((f) => f.type?.startsWith('image/'));
    if (validImages.length !== incoming.length) {
      toast.error('Only image files (JPG, PNG, WEBP) are allowed.');
    }
    if (validImages.length === 0) return;

    const remainingSlots = 3 - proofFiles.length;
    if (remainingSlots <= 0) {
      toast.error('You can upload a maximum of 3 proof images.');
      return;
    }

    const accepted = validImages.slice(0, remainingSlots);
    if (validImages.length > remainingSlots) {
      toast.error('Maximum 3 proof images allowed.');
    }

    setProofFiles((prev) => [
      ...prev,
      ...accepted.map((file) => ({
        file,
        previewUrl: URL.createObjectURL(file),
      })),
    ]);
  };

  const removeProofFile = (idx) => {
    setProofFiles((prev) => {
      const target = prev[idx];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== idx);
    });
  };

  // Same rules as the server (normalizeRefundPayoutDestination).
  const payoutDestination =
    payoutType === 'UPI'
      ? { type: 'UPI', upiId: upiId.trim() }
      : {
          type: 'BANK',
          accountHolderName: bank.accountHolderName.trim(),
          accountNumber: bank.accountNumber.replace(/\s+/g, ''),
          ifscCode: bank.ifscCode.trim().toUpperCase(),
          bankName: bank.bankName.trim(),
        };
  const payoutValid =
    payoutType === 'UPI'
      ? /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/.test(payoutDestination.upiId)
      : payoutDestination.accountHolderName.length >= 2 &&
        /^\d{9,18}$/.test(payoutDestination.accountNumber) &&
        /^[A-Z]{4}0[A-Z0-9]{6}$/.test(payoutDestination.ifscCode);

  const canSubmit =
    !openReturn &&
    payoutValid &&
    selectedItems.length > 0 &&
    Boolean(reason) &&
    proofFiles.length >= 1 &&
    proofFiles.length <= 3 &&
    Boolean(pickupMode) &&
    !isSubmitting;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setIsSubmitting(true);
    try {
      const uploadRes = await OrderAPI.uploadReturnProofImages(proofFiles.map((p) => p.file));
      const uploadedUrls = uploadRes?.data?.urls || [];
      if (!uploadRes?.success || uploadedUrls.length === 0) {
        toast.error(uploadRes?.message || 'Could not upload proof images.');
        return;
      }

      const res = await OrderAPI.createReturn(orderId, {
        items: selectedItems,
        reason,
        reasonNote: note.trim(),
        images: uploadedUrls,
        pickupMode,
        payoutDestination,
      });
      if (res?.success) {
        toast.success(
          res.message ||
            (pickupMode === 'RIDER' && pickupFee > 0
              ? 'Return request submitted. Pay the pickup charge once approved.'
              : 'Return requested. The store or admin will review it.')
        );
        onCreated?.(res.data);
        onClose?.();
      } else {
        toast.error(res?.message || 'Could not raise this return.');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not raise this return.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[220] bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4">
      <div className="bg-white w-full sm:max-w-md sm:rounded-3xl rounded-t-3xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden">
        {/* Header */}
        <div className="px-5 pt-4 pb-3 border-b border-slate-100 flex items-start justify-between gap-3 shrink-0">
          <div>
            <h3 className="font-display font-black text-[17px] text-slate-900 leading-tight">
              Return an item
            </h3>
            <p className="text-[11.5px] text-slate-500 font-medium mt-0.5">
              Order #{orderId} • {order?.storeName}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-600 cursor-pointer active:scale-95 shrink-0"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {isLoading && (
            <div className="py-14 flex flex-col items-center gap-3 text-slate-400">
              <div className="w-7 h-7 border-2 border-purple-600 border-t-transparent rounded-full animate-spin" />
              <p className="text-[12.5px] font-medium">Checking what can be returned…</p>
            </div>
          )}

          {!isLoading && loadError && (
            <div className="py-10 text-center space-y-2">
              <span className="material-symbols-outlined text-[32px] text-slate-400">error</span>
              <p className="text-[13px] font-bold text-slate-700">{loadError}</p>
            </div>
          )}

          {!isLoading && !loadError && openReturn && (
            <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 space-y-1">
              <p className="font-black text-[13.5px] text-amber-950">
                A return is already in progress
              </p>
              <p className="text-[12px] text-amber-900 leading-snug">
                Return <strong>{openReturn.returnId}</strong> for this order is currently{' '}
                <strong>{String(openReturn.status).replace(/_/g, ' ').toLowerCase()}</strong>. You can
                raise another once it is finished.
              </p>
            </div>
          )}

          {/* Nothing is returnable: say why, per the server's own reason. */}
          {!isLoading && !loadError && !openReturn && !eligibility?.eligible && (
            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
              <p className="font-black text-[13.5px] text-slate-800">This order cannot be returned</p>
              <p className="text-[12px] text-slate-600 leading-snug">
                {eligibility?.reason || 'No item in this order is eligible for return.'}
              </p>
            </div>
          )}

          {!isLoading && !loadError && !openReturn && eligibility?.eligible && (
            <>
              {eligibility.windowExpiresAt && (
                <p className="text-[11.5px] font-bold text-slate-500">
                  Return window closes {formatWindow(eligibility.windowExpiresAt)}
                </p>
              )}

              {/* ── Pick the items and how many ── */}
              <div className="space-y-2">
                <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                  What are you returning?
                </p>

                {returnableLines.map((line) => {
                  const qty = Number(picked[line.index] || 0);
                  const isOn = qty > 0;
                  const item = order?.items?.[line.index];
                  const img = getMediaUrl(item?.image || '');

                  return (
                    <div
                      key={line.index}
                      className={`p-3 rounded-2xl border transition-colors ${
                        isOn ? 'border-purple-400 bg-purple-50/60' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        {img ? (
                          <img
                            src={img}
                            alt={line.name}
                            className="w-12 h-12 rounded-xl object-cover border border-slate-200 bg-slate-50 shrink-0"
                          />
                        ) : (
                          <div className="w-12 h-12 rounded-xl bg-purple-50 text-purple-500 border border-purple-100 flex items-center justify-center shrink-0">
                            <span className="material-symbols-outlined text-[20px]">inventory_2</span>
                          </div>
                        )}

                        <div className="min-w-0 flex-1">
                          <p className="text-[13px] font-bold text-slate-900 leading-snug break-words">
                            {line.name}
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            Up to {line.availableQuantity} can be returned
                            {line.windowDays ? ` • ${line.windowDays}-day window` : ''}
                          </p>
                          {line.policyNote && (
                            <p className="text-[10.5px] text-slate-400 mt-0.5">{line.policyNote}</p>
                          )}
                        </div>
                      </div>

                      {/* Quantity selector:
                          - Single item with qty 1: auto-selected, no stepper needed.
                          - Multiple items where this line has qty 1: simple Select/Selected toggle.
                          - Qty > 1: full increment/decrement stepper. */}
                      {returnableLines.length === 1 && line.availableQuantity === 1 ? (
                        <div className="flex items-center justify-between mt-2.5 pl-[3.75rem]">
                          <span className="text-[11.5px] font-bold text-slate-600">Quantity: 1</span>
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-100 text-purple-800 text-[11px] font-black">
                            <span className="material-symbols-outlined text-[14px]">check_circle</span>
                            <span>Selected</span>
                          </span>
                        </div>
                      ) : line.availableQuantity === 1 ? (
                        <div className="flex items-center justify-between mt-2.5 pl-[3.75rem]">
                          <span className="text-[11.5px] font-bold text-slate-600">Quantity: 1</span>
                          <button
                            type="button"
                            onClick={() => setQuantity(line, isOn ? 0 : 1)}
                            className={`px-3 py-1.5 rounded-lg text-[11.5px] font-black cursor-pointer transition-colors ${
                              isOn
                                ? 'bg-purple-600 text-white'
                                : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                            }`}
                          >
                            {isOn ? 'Selected ✓' : 'Select'}
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between mt-2.5 pl-[3.75rem]">
                          <span className="text-[11.5px] font-bold text-slate-600">Quantity</span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setQuantity(line, qty - 1)}
                              disabled={qty <= 0}
                              className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-black cursor-pointer disabled:opacity-40 active:scale-95"
                            >
                              −
                            </button>
                            <span className="w-8 text-center font-display font-black text-[15px] text-slate-900">
                              {qty}
                            </span>
                            <button
                              type="button"
                              onClick={() => setQuantity(line, qty + 1)}
                              disabled={qty >= line.availableQuantity}
                              className="w-8 h-8 rounded-lg bg-purple-100 hover:bg-purple-200 text-purple-800 font-black cursor-pointer disabled:opacity-40 active:scale-95"
                            >
                              +
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Lines that cannot come back, with the server's reason, so the
                    absence of a checkbox is never a mystery. */}
                {blockedLines.map((line) => (
                  <div
                    key={line.index}
                    className="p-3 rounded-2xl border border-slate-200 bg-slate-50 flex items-start gap-2.5 opacity-80"
                  >
                    <span className="material-symbols-outlined text-[18px] text-slate-400 mt-0.5">block</span>
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-bold text-slate-700 break-words">{line.name}</p>
                      <p className="text-[11px] text-slate-500">{line.reason}</p>
                    </div>
                  </div>
                ))}
              </div>

              {/* ── Reason ── */}
              <div className="space-y-2">
                <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                  Why are you returning it?
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  {REASONS.map((r) => (
                    <button
                      key={r.code}
                      type="button"
                      onClick={() => setReason(r.code)}
                      className={`px-2.5 py-2 rounded-xl border text-[11.5px] font-bold text-left flex items-center gap-1.5 cursor-pointer transition-colors ${
                        reason === r.code
                          ? 'border-purple-500 bg-purple-50 text-purple-800 ring-2 ring-purple-500/20'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[16px] shrink-0">{r.icon}</span>
                      <span className="leading-tight">{r.label}</span>
                    </button>
                  ))}
                </div>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  maxLength={500}
                  placeholder="Add a detail for the store (optional)"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[12.5px] focus:outline-none focus:border-purple-500"
                />
              </div>

              {/* ── Proof Images (1 to 3 required) ── */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                    Proof photos of item <span className="text-rose-600">*</span>
                  </p>
                  <span className="text-[11px] font-bold text-slate-500">
                    {proofFiles.length}/3 uploaded (min 1)
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {proofFiles.map((item, idx) => (
                    <div
                      key={item.previewUrl}
                      className="relative aspect-square rounded-2xl overflow-hidden border border-slate-200 bg-slate-50"
                    >
                      <img
                        src={item.previewUrl}
                        alt={`Proof ${idx + 1}`}
                        className="w-full h-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => removeProofFile(idx)}
                        className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-black/70 text-white flex items-center justify-center cursor-pointer hover:bg-black"
                        title="Remove photo"
                      >
                        <span className="material-symbols-outlined text-[14px]">close</span>
                      </button>
                    </div>
                  ))}

                  {proofFiles.length < 3 && (
                    <label className="aspect-square rounded-2xl border-2 border-dashed border-purple-300 bg-purple-50/50 hover:bg-purple-50 flex flex-col items-center justify-center gap-1 text-purple-700 cursor-pointer transition-colors p-2 text-center">
                      <span className="material-symbols-outlined text-[24px]">add_a_photo</span>
                      <span className="text-[10.5px] font-black leading-tight">
                        {proofFiles.length === 0 ? 'Add Photo' : 'Add More'}
                      </span>
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp,image/jpg"
                        multiple
                        onChange={handleProofFilesChange}
                        className="hidden"
                      />
                    </label>
                  )}
                </div>
                <p className="text-[10.5px] text-slate-500">
                  Upload 1 to 3 clear photos showing the item or issue for store &amp; admin verification.
                </p>
              </div>

              {/* ── How it comes back. Never preselected: one option costs money. ── */}
              <div className="space-y-2">
                <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                  How should we collect it?
                </p>
                {pickupOptions.map((opt) => {
                  const unavailable = opt.available === false;
                  return (
                    <button
                      key={opt.mode}
                      type="button"
                      disabled={unavailable}
                      onClick={() => !unavailable && setPickupMode(opt.mode)}
                      className={`w-full p-3 rounded-2xl border text-left flex items-start gap-2.5 transition-colors ${
                        unavailable
                          ? 'border-slate-200 bg-slate-50 opacity-70 cursor-not-allowed'
                          : pickupMode === opt.mode
                          ? 'border-purple-500 bg-purple-50 ring-2 ring-purple-500/20 cursor-pointer'
                          : 'border-slate-200 bg-white hover:bg-slate-50 cursor-pointer'
                      }`}
                    >
                      <span
                        className={`material-symbols-outlined text-[20px] mt-0.5 ${
                          unavailable ? 'text-slate-400' : 'text-purple-700'
                        }`}
                      >
                        {unavailable ? 'block' : opt.mode === 'RIDER' ? 'two_wheeler' : 'storefront'}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`text-[13px] font-black ${
                              unavailable ? 'text-slate-500' : 'text-slate-900'
                            }`}
                          >
                            {opt.label}
                          </span>
                          <span
                            className={`text-[11.5px] font-black shrink-0 ${
                              unavailable
                                ? 'text-slate-400'
                                : Number(opt.fee) > 0
                                ? 'text-amber-700'
                                : 'text-emerald-700'
                            }`}
                          >
                            {unavailable
                              ? 'Not available'
                              : Number(opt.fee) > 0
                              ? rupees(opt.fee)
                              : 'Free'}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 leading-snug mt-0.5">
                          {unavailable ? opt.unavailableReason : opt.description}
                        </p>
                      </div>
                    </button>
                  );
                })}

                {eligibility.sellerDirectRefund && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 flex items-start gap-2">
                    <span className="material-symbols-outlined text-[18px] text-emerald-700 mt-0.5">
                      storefront
                    </span>
                    <p className="text-[11.5px] text-emerald-900 leading-snug">
                      You paid this order straight to the store, so they refund you in person at
                      their counter by UPI or cash. Nothing will be added to your ZeeBac Wallet.
                    </p>
                  </div>
                )}

                {estimatedRefund > 0 && (
                  <div className="flex items-center justify-between px-1 pt-0.5">
                    <span className="text-[11px] font-bold text-slate-500">
                      Estimated refund on the items you picked
                    </span>
                    <span className="text-[12px] font-black text-slate-900">
                      {rupees(estimatedRefund)}
                    </span>
                  </div>
                )}

                {pickupMode === 'IN_STORE' && eligibility.returnLocation && (
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <p className="text-[11px] font-black uppercase tracking-wider text-slate-500 mb-0.5">
                      Drop it at
                    </p>
                    <p className="text-[12px] font-bold text-slate-800">
                      {eligibility.returnLocation.storeName}
                    </p>
                    <p className="text-[11.5px] text-slate-600 leading-snug">
                      {formatStoreAddress(eligibility.returnLocation) || 'Address not on file'}
                    </p>
                    {eligibility.returnLocation.phone && (
                      <a
                        href={`tel:${eligibility.returnLocation.phone}`}
                        className="text-[11.5px] font-bold text-purple-700 mt-1 inline-flex items-center gap-1"
                      >
                        <span className="material-symbols-outlined text-[14px]">call</span>
                        <span>{eligibility.returnLocation.phone}</span>
                      </a>
                    )}
                    {eligibility.returnLocation.hours && (
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Open {eligibility.returnLocation.hours}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Where the refund goes. Required: admin sends it here by hand. */}
              <div className="space-y-2">
                <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                  Where should we send your refund?
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { type: 'UPI', label: 'UPI ID', icon: 'qr_code_2' },
                    { type: 'BANK', label: 'Bank account', icon: 'account_balance' },
                  ].map((opt) => (
                    <button
                      key={opt.type}
                      type="button"
                      onClick={() => setPayoutType(opt.type)}
                      className={`py-2.5 rounded-xl border text-[12px] font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-all ${
                        payoutType === opt.type
                          ? 'border-purple-600 bg-purple-50 text-purple-800'
                          : 'border-slate-200 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[16px]">{opt.icon}</span>
                      {opt.label}
                    </button>
                  ))}
                </div>
                {payoutType === 'UPI' ? (
                  <input
                    type="text"
                    value={upiId}
                    onChange={(e) => setUpiId(e.target.value)}
                    placeholder="yourname@okaxis"
                    autoComplete="off"
                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[12.5px] font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-purple-500"
                  />
                ) : (
                  <div className="space-y-2">
                    <input
                      type="text"
                      value={bank.accountHolderName}
                      onChange={(e) => setBank((b) => ({ ...b, accountHolderName: e.target.value }))}
                      placeholder="Account holder name"
                      className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[12.5px] font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-purple-500"
                    />
                    <input
                      type="text"
                      inputMode="numeric"
                      value={bank.accountNumber}
                      onChange={(e) => setBank((b) => ({ ...b, accountNumber: e.target.value.replace(/[^\d\s]/g, '') }))}
                      placeholder="Account number"
                      autoComplete="off"
                      className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[12.5px] font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-purple-500"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={bank.ifscCode}
                        onChange={(e) => setBank((b) => ({ ...b, ifscCode: e.target.value.toUpperCase() }))}
                        placeholder="IFSC code"
                        maxLength={11}
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[12.5px] font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-purple-500"
                      />
                      <input
                        type="text"
                        value={bank.bankName}
                        onChange={(e) => setBank((b) => ({ ...b, bankName: e.target.value }))}
                        placeholder="Bank name (optional)"
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-[12.5px] font-semibold text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-purple-500"
                      />
                    </div>
                  </div>
                )}
                <p className="text-[11px] text-slate-500 leading-snug">
                  {eligibility.sellerDirectRefund
                    ? 'The store refunds this order itself; they can use these details to pay you.'
                    : 'Once your item is received and checked, admin sends the refund here or to your ZeeBac Wallet.'}
                </p>
              </div>

              {/* What they actually get back. Stated before they commit. */}
              {(pickupFee > 0 || Number(eligibility.platformFeeRetained) > 0) && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 space-y-1">
                  {pickupFee > 0 && (
                    <p className="text-[11.5px] text-amber-900 font-semibold leading-snug">
                      Once your return is approved, a pickup charge of {rupees(pickupFee)} will be payable
                      before a rider is assigned. Choose “Return at store” to avoid it.
                    </p>
                  )}
                  {Number(eligibility.platformFeeRetained) > 0 && (
                    <p className="text-[11.5px] text-amber-900 font-semibold leading-snug">
                      The {rupees(eligibility.platformFeeRetained)} platform fee on this order is not
                      refunded.
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        {!isLoading && !loadError && !openReturn && eligibility?.eligible && (
          <div className="px-5 py-3.5 border-t border-slate-100 shrink-0 bg-white">
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!canSubmit}
              className="w-full py-3.5 rounded-2xl bg-purple-700 hover:bg-purple-800 text-white font-display font-black text-[14px] shadow-lg shadow-purple-600/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed active:scale-95 transition-all"
            >
              {isSubmitting
                ? 'Uploading & Sending…'
                : selectedItems.length === 0
                ? 'Choose what to return'
                : !reason
                ? 'Choose a reason'
                : proofFiles.length === 0
                ? 'Upload at least 1 proof photo'
                : !pickupMode
                ? 'Choose how to return it'
                : !payoutValid
                ? 'Add your UPI or bank details'
                : 'Request return'}
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
