import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'react-hot-toast';
import { OrderAPI, getMediaUrl } from '../../services/api';
import { getReturnStatusMeta } from '../../utils/returnStatus';

const money = (n) =>
  `₹${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;

const when = (d) =>
  d
    ? new Date(d).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';

const formatAddress = (addr) => {
  if (!addr) return '';
  if (typeof addr === 'string') return addr;
  return [addr.fullAddress || addr.street, addr.landmark, addr.city, addr.state, addr.pincode]
    .filter(Boolean)
    .join(', ');
};

const REASON_LABELS = {
  DAMAGED: 'Arrived damaged',
  WRONG_ITEM: 'Wrong item sent',
  MISSING_ITEM: 'Missing item',
  QUALITY_ISSUE: 'Quality issue',
  EXPIRED: 'Expired / near expiry',
  SIZE_FIT_ISSUE: 'Size / fit issue',
  NOT_AS_DESCRIBED: 'Not as described',
  OTHER: 'Other',
};

const FILTER_TABS = [
  { id: 'All', label: 'All' },
  // Not a status: a parcel a rider is carrying to the store, whatever the return
  // itself now reads. The store needs these in one place to receive them.
  { id: 'IN_TRANSIT_TO_STORE', label: 'Incoming Parcels' },
  { id: 'REQUESTED', label: 'Requested' },
  { id: 'APPROVED', label: 'Approved' },
  { id: 'RIDER_ASSIGNED', label: 'Rider Assigned' },
  { id: 'PICKED_UP', label: 'Picked Up' },
  { id: 'HANDED_TO_SELLER', label: 'At Store' },
  { id: 'QUALITY_CHECKED', label: 'Checked In' },
  { id: 'REFUND_INITIATED', label: 'Refund Pending' },
  { id: 'COMPLETED', label: 'Completed' },
  { id: 'PICKUP_FAILED', label: 'Pickup Failed' },
  { id: 'REJECTED', label: 'Rejected' },
  { id: 'CANCELLED', label: 'Cancelled' },
];

export function ReturnDetailModal({ ret, role = 'vendor', onClose, onUpdated, onViewOrder }) {
  const [riders, setRiders] = useState([]);
  const [selectedRiderId, setSelectedRiderId] = useState('');
  const [approveNote, setApproveNote] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [counterOtp, setCounterOtp] = useState('');
  const [qcResult, setQcResult] = useState('PASSED');
  const [qcNote, setQcNote] = useState('');
  const [sellerRefundMethod, setSellerRefundMethod] = useState('UPI');
  const [sellerRefundRef, setSellerRefundRef] = useState('');
  const [sellerRefundNote, setSellerRefundNote] = useState('');
  // Admin's refund: how it is paid, and the UTR for a UPI / bank transfer made by hand.
  const [adminRefundMethod, setAdminRefundMethod] = useState(() =>
    ['UPI', 'BANK'].includes(ret?.payoutDestination?.type) ? ret.payoutDestination.type : 'WALLET'
  );
  const [adminRefundRef, setAdminRefundRef] = useState('');
  const [adminRefundNote, setAdminRefundNote] = useState('');
  const [itemQcMap, setItemQcMap] = useState(() => {
    const map = {};
    (ret?.items || []).forEach((_, idx) => {
      map[idx] = 'PASSED';
    });
    return map;
  });
  const [busy, setBusy] = useState('');
  const [previewImageUrl, setPreviewImageUrl] = useState('');

  const needRiders =
    ret?.status === 'APPROVED' &&
    ret?.pickupMode === 'RIDER' &&
    (ret?.pickupMode !== 'RIDER' || ret?.pickupFee?.status === 'PAID');

  useEffect(() => {
    if (!needRiders) return;
    let cancelled = false;
    OrderAPI.getReturnRiders()
      .then((res) => {
        if (!cancelled && res?.success && Array.isArray(res.data)) {
          setRiders(res.data);
          if (res.data.length > 0 && !selectedRiderId) {
            setSelectedRiderId(res.data[0]._id);
          }
        }
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [needRiders, selectedRiderId]);

  if (!ret) return null;

  const meta = getReturnStatusMeta(ret.status, {
    pickupMode: ret.pickupMode,
    pickupFeeStatus: ret.pickupFee?.status,
    refundStatus: ret.refund?.status,
  });

  // Money the customer paid the store directly (their own UPI, counter UPI, or
  // cash at a store pickup). ZeeBac never held it, so the store refunds it at the
  // counter and records it — there is nothing for the platform to pay out.
  const isSellerDirect = ret.refund?.method === 'SELLER_DIRECT';
  const refundAlreadySettled = ['COMPLETED', 'REFUNDED_BY_SELLER'].includes(ret.refund?.status);
  const itemIsBack = ['PICKED_UP', 'HANDED_TO_SELLER', 'QUALITY_CHECKED'].includes(ret.status);

  // Custody, tracked apart from status and from the money. Admin may pay the
  // refund while the parcel is still in the rider's bag, so a return can read
  // COMPLETED before it reaches the shop — keying the handover panel off status
  // would hide the very code the store needs to receive its goods.
  const awaitingRiderDropOff = Boolean(ret.pickup?.pickedUpAt) && !ret.pickup?.handedOverAt;
  const riderOnTheWayToCustomer = ret.status === 'RIDER_ASSIGNED' && !ret.pickup?.pickedUpAt;

  const pickupFeePending = ret.pickupMode === 'RIDER' && ret.pickupFee?.status !== 'PAID';
  const isAdmin = role === 'admin';
  // The item is back (rider verified it at the door, or the store checked an
  // in-store drop-off), so the refund is due. Only admin pays it, by hand.
  const refundDue =
    !isSellerDirect &&
    ((ret.refund?.status === 'PENDING' &&
      (ret.status === 'QUALITY_CHECKED' ||
        (ret.pickupMode === 'RIDER' && ['PICKED_UP', 'HANDED_TO_SELLER'].includes(ret.status)))) ||
      (ret.status === 'REFUND_INITIATED' && ret.refund?.status === 'FAILED'));
  const canProcessRefund = refundDue && isAdmin;
  const payout = ret.payoutDestination || {};

  const runAction = async (key, fn, successFallback) => {
    if (busy) return;
    setBusy(key);
    try {
      const res = await fn();
      if (res?.success) {
        toast.success(res.message || successFallback);
        onUpdated?.(res.data);
        // The seller menu's Returns badge counts returns awaiting action.
        window.dispatchEvent(new Event('zeebac:returns-changed'));
      } else {
        toast.error(res?.message || 'Action failed');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Action failed');
    } finally {
      setBusy('');
    }
  };

  const pickupAddressText = formatAddress(ret.orderId?.deliveryAddress);
  const storeAddressText = formatAddress(ret.returnLocation);

  return createPortal(
    <div
      className="fixed inset-0 z-[220] bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white w-full sm:max-w-2xl sm:rounded-3xl rounded-t-3xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden text-left"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-3 shrink-0 bg-white">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono font-black text-[15px] text-slate-900">#{ret.returnId}</span>
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-black border ${meta.badgeClass}`}
              >
                <span className="material-symbols-outlined text-[13px]">{meta.icon}</span>
                <span>{meta.label}</span>
              </span>
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                {ret.pickupMode === 'IN_STORE' ? 'Store Drop-off' : 'Home Pickup'}
              </span>
            </div>
            <p className="text-[12px] text-slate-500 font-medium">
              Order #{ret.orderCode} • Requested {when(ret.createdAt)}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {onViewOrder && ret.orderCode && (
              <button
                type="button"
                onClick={() => onViewOrder(ret.orderCode)}
                className="px-2.5 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 font-bold text-[11px] cursor-pointer"
              >
                View Order
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-600 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[20px]">close</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Customer & Store Summary */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-1">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Customer</p>
              <p className="font-bold text-[13px] text-slate-900">{ret.customerName || 'Customer'}</p>
              {ret.customerPhone && (
                <a
                  href={`tel:${ret.customerPhone}`}
                  className="text-[12px] font-bold text-purple-700 inline-flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-[14px]">call</span>
                  <span>{ret.customerPhone}</span>
                </a>
              )}
              {pickupAddressText && (
                <p className="text-[11px] text-slate-600 leading-snug pt-0.5">{pickupAddressText}</p>
              )}
            </div>

            <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-1">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                {isAdmin ? 'Store & Collection' : 'Collection & Fee'}
              </p>
              <p className="font-bold text-[13px] text-slate-900">{ret.storeName || ret.returnLocation?.storeName || 'Store'}</p>
              <p className="text-[11.5px] font-semibold text-slate-700">
                Mode: {ret.pickupMode === 'IN_STORE' ? 'Customer Drops at Store (Free)' : 'Rider Home Pickup'}
              </p>
              {ret.pickupMode === 'RIDER' && (
                <p className="text-[11px] font-bold text-slate-600">
                  Pickup Fee: {money(ret.pickupFee?.amount)} ({ret.pickupFee?.status || 'PENDING'})
                </p>
              )}
              {storeAddressText && (
                <p className="text-[11px] text-slate-500 leading-snug">{storeAddressText}</p>
              )}
            </div>
          </div>

          {/* Reason & Proof */}
          <div className="p-3.5 rounded-2xl bg-amber-50/60 border border-amber-200 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10.5px] font-black uppercase tracking-wider text-amber-800">
                Return Reason &amp; Proof Photos
              </span>
              <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 font-bold text-[11px]">
                {REASON_LABELS[ret.reason] || ret.reason}
              </span>
            </div>
            {ret.reasonNote && (
              <p className="text-[12px] text-slate-800 font-medium">&ldquo;{ret.reasonNote}&rdquo;</p>
            )}
            {Array.isArray(ret.images) && ret.images.length > 0 ? (
              <div className="space-y-1.5 pt-1">
                <p className="text-[10px] font-black uppercase tracking-wider text-amber-800/80">
                  Customer Proof Photos ({ret.images.length}) — tap to enlarge
                </p>
                <div className="flex items-center gap-2 flex-wrap">
                  {ret.images.map((img, i) => {
                    const resolved = getMediaUrl(img);
                    return (
                      <button
                        key={i}
                        type="button"
                        onClick={() => setPreviewImageUrl(resolved)}
                        className="block w-20 h-20 rounded-xl overflow-hidden border-2 border-amber-200 hover:border-purple-500 bg-white cursor-pointer transition-all"
                        title={`View proof photo ${i + 1}`}
                      >
                        <img src={resolved} alt={`Customer proof ${i + 1}`} className="w-full h-full object-cover" />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-amber-800/80 italic">No proof photos attached.</p>
            )}
          </div>

          {/* ── A rider is bringing this parcel in ──
              Driven by custody, so it stays on screen even after the refund has
              closed the return. Without it the store has no code to quote. */}
          {awaitingRiderDropOff && (
            <div className="p-4 rounded-2xl border-2 border-indigo-400 bg-indigo-50/70 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-black uppercase tracking-wider text-indigo-900">
                  Rider Is Bringing This Parcel To You
                </span>
                <span className="px-2 py-0.5 rounded-md bg-indigo-600 text-white font-black text-[10px]">
                  IN TRANSIT
                </span>
              </div>
              <p className="text-[11.5px] text-slate-700 leading-snug">
                {ret.pickup?.riderName || 'The rider'} collected it from{' '}
                {ret.customerName || 'the customer'} on {when(ret.pickup?.pickedUpAt)} and will drop
                it at {ret.returnLocation?.storeName || ret.storeName || 'your store'} when they next
                pass by — there is no fixed time. Give them the code below to complete the handover.
              </p>
              {ret.pickup?.sellerOtp && (
                <div className="bg-white border-2 border-indigo-300 rounded-xl p-3 text-center">
                  <p className="text-[10px] font-black uppercase tracking-wider text-indigo-700">
                    Your Handover Code — read it out to the rider
                  </p>
                  <p className="font-mono font-black text-[28px] text-indigo-950 tracking-[0.3em] leading-tight">
                    {ret.pickup.sellerOtp}
                  </p>
                </div>
              )}
              {ret.pickup?.riderPhone && (
                <a
                  href={`tel:${ret.pickup.riderPhone}`}
                  className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-black text-[12px] flex items-center justify-center gap-1.5"
                >
                  <span className="material-symbols-outlined text-[16px]">call</span>
                  <span>Call {ret.pickup.riderName || 'Rider'}</span>
                </a>
              )}
              {refundAlreadySettled && (
                <p className="text-[11px] text-indigo-800 leading-snug">
                  The customer has already been refunded — the rider verified this item at their
                  door. This step is only about getting the goods back to you.
                </p>
              )}
            </div>
          )}

          {riderOnTheWayToCustomer && (
            <div className="p-3.5 rounded-2xl border border-blue-200 bg-blue-50/60 space-y-1">
              <p className="text-[11px] font-black uppercase tracking-wider text-blue-900">
                Rider Assigned — Collecting From Customer
              </p>
              <p className="text-[11.5px] text-slate-700 leading-snug">
                {ret.pickup?.riderName || 'A rider'} will compare the item against the customer&apos;s
                photos at their door. If it matches they collect it and the refund is released; if it
                does not, nothing is collected and you will see the reason here.
              </p>
            </div>
          )}

          {/* Returned Items */}
          <div className="rounded-2xl border border-slate-200 overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <span className="text-[11px] font-black uppercase tracking-wider text-slate-600">
                Returned Items ({ret.items?.length || 0})
              </span>
              <span className="text-[11px] font-bold text-slate-500">Line + Tax Refund</span>
            </div>
            <div className="divide-y divide-slate-100">
              {(ret.items || []).map((item, idx) => (
                <div key={idx} className="p-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {item.image ? (
                      <img
                        src={getMediaUrl(item.image)}
                        alt={item.name}
                        className="w-11 h-11 rounded-xl object-cover border border-slate-200 shrink-0"
                      />
                    ) : (
                      <div className="w-11 h-11 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center shrink-0">
                        <span className="material-symbols-outlined text-[18px]">inventory_2</span>
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="font-bold text-[12.5px] text-slate-900 truncate">{item.name}</p>
                      <p className="text-[11px] text-slate-500">
                        Qty: {item.quantity} × {money(item.price)}
                        {item.variant ? ` • ${item.variant}` : ''}
                        {item.sku ? ` • SKU: ${item.sku}` : ''}
                      </p>
                      {item.qcResult && item.qcResult !== 'PENDING' && (
                        <span
                          className={`inline-block mt-0.5 px-1.5 py-0.2 rounded text-[10px] font-black ${
                            item.qcResult === 'PASSED'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-rose-100 text-rose-700'
                          }`}
                        >
                          QC: {item.qcResult}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="font-mono font-black text-[12.5px] text-slate-900">
                      {money((Number(item.lineRefund) || 0) + (Number(item.taxRefund) || 0))}
                    </p>
                    {Number(item.taxRefund) > 0 && (
                      <p className="text-[10px] text-slate-400">incl. {money(item.taxRefund)} tax</p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Rider & Seller Handover OTP */}
          {(ret.pickup?.riderName || ret.pickup?.sellerOtp || ret.pickup?.proofImage) && (
            <div className="p-3.5 rounded-2xl bg-indigo-50/70 border border-indigo-200 space-y-2.5">
              <p className="text-[10.5px] font-black uppercase tracking-wider text-indigo-800">
                Pickup & Handover Details
              </p>
              {ret.pickup?.riderName && (
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <div>
                    <span className="font-bold text-slate-900">{ret.pickup.riderName}</span>
                    {ret.pickup.riderPhone && (
                      <span className="text-slate-600 ml-2">{ret.pickup.riderPhone}</span>
                    )}
                  </div>
                  {ret.pickup.riderPhone && (
                    <a
                      href={`tel:${ret.pickup.riderPhone}`}
                      className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white font-bold text-[11px]"
                    >
                      Call Rider
                    </a>
                  )}
                </div>
              )}
              {ret.pickup?.handedOverAt && (
                <p className="text-[11.5px] font-bold text-emerald-800">
                  Parcel received at the store on {when(ret.pickup.handedOverAt)}.
                </p>
              )}
              {ret.pickup?.proofImage && (
                <a
                  href={getMediaUrl(ret.pickup.proofImage)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11.5px] font-bold text-indigo-700 underline"
                >
                  <span className="material-symbols-outlined text-[15px]">photo_camera</span>
                  <span>View Rider Pickup Proof</span>
                </a>
              )}
            </div>
          )}

          {/* Refund Breakdown */}
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1.5 text-[12px]">
            <div className="flex items-center justify-between pb-1 border-b border-slate-200">
              <span className="text-[10.5px] font-black uppercase tracking-wider text-slate-500">
                Refund Summary
              </span>
              <span className="text-[10.5px] font-black px-2 py-0.5 rounded bg-purple-100 text-purple-800">
                {isSellerDirect
                  ? 'Store Refunds Directly • UPI / Cash'
                  : ret.refund?.method === 'ORIGINAL'
                  ? 'Admin • Original Method'
                  : refundAlreadySettled
                  ? `Admin • Paid by ${ret.refund?.method || '—'}`
                  : `Admin • Customer asked for ${payout.type || 'Wallet'}`}
              </span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>Items Refund</span>
              <span className="font-mono font-bold text-slate-900">{money(ret.refund?.itemsAmount)}</span>
            </div>
            {Number(ret.refund?.taxAmount) > 0 && (
              <div className="flex justify-between text-slate-600">
                <span>GST / Tax Refund</span>
                <span className="font-mono font-bold text-slate-900">{money(ret.refund?.taxAmount)}</span>
              </div>
            )}
            {Number(ret.refund?.deliveryRefund) > 0 && (
              <div className="flex justify-between text-slate-600">
                <span>Delivery Refund</span>
                <span className="font-mono font-bold text-slate-900">{money(ret.refund?.deliveryRefund)}</span>
              </div>
            )}
            {Number(ret.refund?.platformFeeRetained) > 0 && (
              <div className="flex justify-between text-slate-500">
                <span>Platform Fee Retained</span>
                <span className="font-mono">{money(ret.refund?.platformFeeRetained)}</span>
              </div>
            )}
            {Number(ret.refund?.pointsReversal) > 0 && (
              <div className="flex justify-between text-amber-700">
                <span>Cashback Points Reversed</span>
                <span className="font-mono font-bold">-{ret.refund.pointsReversal} Pts</span>
              </div>
            )}
            {Number(ret.refund?.pointsRefund) > 0 && (
              <div className="flex justify-between text-emerald-700">
                <span>Redeemed Points Returned</span>
                <span className="font-mono font-bold">+{ret.refund.pointsRefund} Pts</span>
              </div>
            )}
            <div className="flex justify-between pt-1.5 border-t border-slate-200 font-black text-[13.5px] text-slate-900">
              <span>Net Cash Refund ({ret.refund?.status || 'PENDING'})</span>
              <span className="font-mono text-emerald-700">{money(ret.refund?.totalAmount)}</span>
            </div>
            {ret.refund?.razorpayRefundId && (
              <p className="text-[11px] font-mono text-slate-500">
                Razorpay Refund ID: {ret.refund.razorpayRefundId}
              </p>
            )}
            {ret.refund?.failureReason && (
              <p className="text-[11px] font-bold text-rose-700">
                Failure: {ret.refund.failureReason}
              </p>
            )}
          </div>

          {/* Action Panel */}
          {ret.status === 'REQUESTED' && (
            <div className="p-4 rounded-2xl border border-purple-200 bg-purple-50/40 space-y-3">
              <p className="text-[11px] font-black uppercase tracking-wider text-purple-800">
                Review Return Request
              </p>
              {pickupFeePending && (
                <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11.5px] font-bold">
                  Home pickup selected ({money(ret.pickupFee?.amount)} pickup charge). Once approved, the customer will pay this pickup fee before rider assignment.
                </div>
              )}
              <input
                type="text"
                value={approveNote}
                onChange={(e) => setApproveNote(e.target.value)}
                placeholder="Approval note (optional)"
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-[12px]"
              />
              {showRejectBox && (
                <input
                  type="text"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="Enter rejection reason (required)"
                  className="w-full px-3 py-2 rounded-xl border border-rose-300 bg-white text-[12px]"
                />
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    runAction(
                      'approve',
                      () => OrderAPI.approveReturn(ret.returnId, approveNote),
                      'Return approved'
                    )
                  }
                  className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[12px] cursor-pointer disabled:opacity-40"
                >
                  {busy === 'approve' ? 'Approving…' : 'Approve Return'}
                </button>
                {!showRejectBox ? (
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => setShowRejectBox(true)}
                    className="py-2.5 px-4 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-black text-[12px] cursor-pointer"
                  >
                    Reject
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(busy) || !rejectReason.trim()}
                    onClick={() =>
                      runAction(
                        'reject',
                        () => OrderAPI.rejectReturn(ret.returnId, rejectReason.trim()),
                        'Return rejected'
                      )
                    }
                    className="py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black text-[12px] cursor-pointer disabled:opacity-40"
                  >
                    {busy === 'reject' ? 'Rejecting…' : 'Confirm Reject'}
                  </button>
                )}
              </div>
            </div>
          )}

          {ret.status === 'APPROVED' && ret.pickupMode === 'RIDER' && (
            <div className="p-4 rounded-2xl border border-blue-200 bg-blue-50/50 space-y-2.5">
              <p className="text-[11px] font-black uppercase tracking-wider text-blue-800">
                Assign Return Pickup Rider
              </p>
              {pickupFeePending ? (
                <p className="text-[12px] font-bold text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
                  Return is approved. Waiting for the customer to pay the {money(ret.pickupFee?.amount)} pickup charge before assigning a rider.
                </p>
              ) : riders.length === 0 ? (
                <p className="text-[12px] text-slate-600">No approved delivery partners available right now.</p>
              ) : (
                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={selectedRiderId}
                    onChange={(e) => setSelectedRiderId(e.target.value)}
                    className="flex-1 px-3 py-2.5 rounded-xl border border-blue-200 bg-white text-[12.5px] font-semibold"
                  >
                    {riders.map((r) => (
                      <option key={r._id} value={r._id}>
                        {r.name || r.fullName} ({r.phone}) {r.isOnline ? '• Online' : '• Offline'}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={Boolean(busy) || !selectedRiderId}
                    onClick={() =>
                      runAction(
                        'assign',
                        () => OrderAPI.assignReturnRider(ret.returnId, selectedRiderId),
                        'Rider assigned'
                      )
                    }
                    className="py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-black text-[12px] cursor-pointer disabled:opacity-40 shrink-0"
                  >
                    {busy === 'assign' ? 'Assigning…' : 'Assign Rider'}
                  </button>
                </div>
              )}
            </div>
          )}

          {ret.status === 'APPROVED' && ret.pickupMode === 'IN_STORE' && (
            <div className="p-4 rounded-2xl border border-indigo-200 bg-indigo-50/60 space-y-2.5">
              <p className="text-[11px] font-black uppercase tracking-wider text-indigo-800">
                Receive In-Store Drop-off
              </p>
              <p className="text-[11.5px] text-slate-600">
                Ask the customer for the 4-digit return code shown on their order page and enter it below.
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={counterOtp}
                  onChange={(e) => setCounterOtp(e.target.value)}
                  placeholder="Enter customer code"
                  className="flex-1 px-3 py-2.5 rounded-xl border border-indigo-200 bg-white font-mono font-bold text-[13px]"
                />
                <button
                  type="button"
                  disabled={Boolean(busy) || !counterOtp.trim()}
                  onClick={() =>
                    runAction(
                      'receive',
                      () => OrderAPI.receiveReturnInStore(ret.returnId, { otp: counterOtp.trim() }),
                      'Item received at store'
                    )
                  }
                  className="py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-black text-[12px] cursor-pointer disabled:opacity-40 shrink-0"
                >
                  {busy === 'receive' ? 'Verifying…' : 'Confirm Received'}
                </button>
              </div>
            </div>
          )}

          {ret.status === 'HANDED_TO_SELLER' && (
            <div className="p-4 rounded-2xl border border-teal-200 bg-teal-50/50 space-y-3">
              <p className="text-[11px] font-black uppercase tracking-wider text-teal-800">
                Record Item Condition
              </p>
              <p className="text-[11.5px] text-slate-600 leading-snug">
                This records the condition for your own files. It cannot reject the return:
                {ret.pickupMode === 'RIDER'
                  ? ' the rider already verified this item against the customer\u2019s photos and accepted it at their door.'
                  : ' the item has been received at your counter.'}{' '}
                If you believe the wrong item came back, raise it with admin — they can see the
                rider\u2019s verdict and photos on this request.
              </p>
              <div className="grid grid-cols-2 gap-2">
                {['PASSED', 'PARTIAL'].map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => setQcResult(opt)}
                    className={`py-2 rounded-xl font-black text-[11.5px] border cursor-pointer ${
                      qcResult === opt
                        ? 'bg-teal-600 text-white border-teal-600'
                        : 'bg-white text-slate-700 border-slate-200'
                    }`}
                  >
                    {opt}
                  </button>
                ))}
              </div>
              {qcResult === 'PARTIAL' && (
                <div className="space-y-1.5 bg-white p-2.5 rounded-xl border border-teal-200">
                  <p className="text-[10.5px] font-bold text-slate-500">Mark each item:</p>
                  {(ret.items || []).map((item, idx) => (
                    <div key={idx} className="flex items-center justify-between gap-2 text-[12px]">
                      <span className="truncate font-semibold">{item.name}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setItemQcMap((prev) => ({
                            ...prev,
                            [idx]: prev[idx] === 'FAILED' ? 'PASSED' : 'FAILED',
                          }))
                        }
                        className={`px-2 py-0.5 rounded font-black text-[10.5px] cursor-pointer ${
                          itemQcMap[idx] === 'FAILED'
                            ? 'bg-rose-100 text-rose-700'
                            : 'bg-emerald-100 text-emerald-700'
                        }`}
                      >
                        {itemQcMap[idx] || 'PASSED'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <input
                type="text"
                value={qcNote}
                onChange={(e) => setQcNote(e.target.value)}
                placeholder="Quality check note (optional)"
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-[12px]"
              />
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() =>
                  runAction(
                    'qc',
                    () =>
                      OrderAPI.qualityCheckReturn(ret.returnId, {
                        result: qcResult,
                        note: qcNote.trim(),
                        itemResults:
                          qcResult === 'PARTIAL'
                            ? Object.entries(itemQcMap).map(([index, res]) => ({
                                index: Number(index),
                                qcResult: res,
                              }))
                            : [],
                      }),
                    `Quality check saved (${qcResult})`
                  )
                }
                className="w-full py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-black text-[12.5px] cursor-pointer disabled:opacity-40"
              >
                {busy === 'qc' ? 'Saving…' : 'Record Condition'}
              </button>
            </div>
          )}

          {/* ── The rider's verdict at the customer's door ── */}
          {ret.pickupVerification?.result && (
            <div
              className={`p-4 rounded-2xl border space-y-2 ${
                ret.pickupVerification.result === 'SAME'
                  ? 'border-emerald-200 bg-emerald-50/60'
                  : 'border-rose-200 bg-rose-50/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`text-[11px] font-black uppercase tracking-wider ${
                    ret.pickupVerification.result === 'SAME' ? 'text-emerald-800' : 'text-rose-800'
                  }`}
                >
                  Rider Verification at Customer
                </span>
                <span
                  className={`px-2 py-0.5 rounded-md font-black text-[11px] ${
                    ret.pickupVerification.result === 'SAME'
                      ? 'bg-emerald-100 text-emerald-900'
                      : 'bg-rose-100 text-rose-900'
                  }`}
                >
                  {ret.pickupVerification.result === 'SAME' ? 'SAME ITEM' : 'NOT THE SAME'}
                </span>
              </div>
              <p className="text-[12px] text-slate-700 leading-snug">
                {ret.pickupVerification.result === 'SAME'
                  ? `${ret.pickup?.riderName || 'The rider'} compared the item with the customer\u2019s photos, accepted it and collected it on ${when(ret.pickupVerification.verifiedAt)}. The refund was released on that confirmation — it cannot be rejected afterwards.`
                  : `${ret.pickup?.riderName || 'The rider'} found the item did not match the customer\u2019s photos on ${when(ret.pickupVerification.verifiedAt)}, so nothing was collected. The customer was charged no pickup fee and received no refund.`}
              </p>
              {ret.pickupVerification.reason && (
                <p className="text-[12px] font-bold text-rose-900">
                  Reason: {ret.pickupVerification.reason}
                </p>
              )}
              {Number(ret.pickupVerification.failedPickupPayout) > 0 && (
                <p className="text-[11.5px] font-bold text-slate-700">
                  Admin owes the rider {money(ret.pickupVerification.failedPickupPayout)} for the
                  failed pickup trip (credited to their earnings).
                </p>
              )}
              {Array.isArray(ret.pickupVerification.images) &&
                ret.pickupVerification.images.length > 0 && (
                  <div className="flex items-center gap-2 flex-wrap pt-0.5">
                    {ret.pickupVerification.images.map((img, i) => {
                      const resolved = getMediaUrl(img);
                      return (
                        <button
                          key={i}
                          type="button"
                          onClick={() => setPreviewImageUrl(resolved)}
                          className="block w-16 h-16 rounded-xl overflow-hidden border-2 border-white shadow-xs cursor-pointer"
                          title={`Rider photo ${i + 1}`}
                        >
                          <img src={resolved} alt={`Rider photo ${i + 1}`} className="w-full h-full object-cover" />
                        </button>
                      );
                    })}
                  </div>
                )}
            </div>
          )}

          {/* ── Seller-direct refund: the store hands the money back itself ── */}
          {isSellerDirect && !refundAlreadySettled && itemIsBack && (
            <div className="p-4 rounded-2xl border border-emerald-300 bg-emerald-50/70 space-y-3">
              <p className="text-[11px] font-black uppercase tracking-wider text-emerald-900">
                Refund the Customer Directly
              </p>
              <p className="text-[11.5px] text-slate-700 leading-snug">
                The customer paid this order straight to the store, so ZeeBac never held the money
                and cannot refund it. Pay the customer {money(ret.refund?.totalAmount)} by UPI or
                cash, then record it here. No ZeeBac Wallet credit is made.
              </p>
              <div className="grid grid-cols-2 gap-2">
                {['UPI', 'CASH'].map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => setSellerRefundMethod(opt)}
                    className={`py-2 rounded-xl font-black text-[11.5px] border cursor-pointer ${
                      sellerRefundMethod === opt
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'bg-white text-slate-700 border-slate-200'
                    }`}
                  >
                    {opt === 'UPI' ? 'Paid by UPI' : 'Paid in Cash'}
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={sellerRefundRef}
                onChange={(e) => setSellerRefundRef(e.target.value)}
                placeholder={
                  sellerRefundMethod === 'UPI'
                    ? 'UPI transaction reference / UTR (required)'
                    : 'Cash receipt or bill number (optional)'
                }
                className="w-full px-3 py-2 rounded-xl border border-emerald-200 bg-white text-[12px]"
              />
              <input
                type="text"
                value={sellerRefundNote}
                onChange={(e) => setSellerRefundNote(e.target.value)}
                placeholder="Note (optional)"
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-[12px]"
              />
              <button
                type="button"
                disabled={
                  Boolean(busy) || (sellerRefundMethod === 'UPI' && !sellerRefundRef.trim())
                }
                onClick={() =>
                  runAction(
                    'sellerRefund',
                    () =>
                      OrderAPI.recordSellerDirectRefund(ret.returnId, {
                        method: sellerRefundMethod,
                        transactionReference: sellerRefundRef.trim(),
                        note: sellerRefundNote.trim(),
                      }),
                    'Refund recorded'
                  )
                }
                className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[13px] cursor-pointer disabled:opacity-40"
              >
                {busy === 'sellerRefund'
                  ? 'Recording…'
                  : `Confirm ${money(ret.refund?.totalAmount)} Refunded by ${sellerRefundMethod}`}
              </button>
            </div>
          )}

          {/* ── Proof of a refund the store already made in person ── */}
          {ret.refund?.status === 'REFUNDED_BY_SELLER' && (
            <div className="p-4 rounded-2xl border border-emerald-200 bg-emerald-50/60 space-y-1.5">
              <p className="text-[11px] font-black uppercase tracking-wider text-emerald-900">
                Refunded by the Store Directly
              </p>
              <p className="text-[12.5px] font-bold text-slate-900">
                {money(ret.sellerRefund?.amount)} paid by {ret.sellerRefund?.method || '—'} on{' '}
                {when(ret.sellerRefund?.confirmedAt)}
              </p>
              {ret.sellerRefund?.transactionReference && (
                <p className="text-[11.5px] font-mono text-slate-600">
                  Reference: {ret.sellerRefund.transactionReference}
                </p>
              )}
              {ret.sellerRefund?.note && (
                <p className="text-[11.5px] text-slate-600 italic">{ret.sellerRefund.note}</p>
              )}
              <p className="text-[11px] text-emerald-800 pt-0.5">
                Confirmed by {ret.sellerRefund?.confirmedBy === 'ADMIN' ? 'Admin' : 'the store'}. No
                ZeeBac Wallet credit and no platform refund were raised for this order.
              </p>
            </div>
          )}

          {/* ── Admin pays the refund by hand: wallet, UPI or bank ── */}
          {refundDue && (
            <div className="p-4 rounded-2xl border border-emerald-200 bg-emerald-50/60 space-y-2.5">
              <p className="text-[11px] font-black uppercase tracking-wider text-emerald-800">
                {ret.refund?.status === 'FAILED' ? 'Retry Customer Refund' : 'Process Customer Refund'}
              </p>
              {ret.refund?.status === 'FAILED' && ret.refund?.failureReason && (
                <p className="text-[11.5px] text-red-700 font-semibold">Last attempt failed: {ret.refund.failureReason}</p>
              )}
              {canProcessRefund ? (
                <>
                  {/* What the customer gave us when they raised the return. */}
                  <div className="p-2.5 rounded-xl bg-white border border-emerald-100 text-[11.5px] text-slate-700 space-y-0.5">
                    <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Customer&apos;s refund details</p>
                    {payout.type === 'UPI' ? (
                      <p className="font-mono font-bold text-slate-900">UPI: {payout.upiId}</p>
                    ) : payout.type === 'BANK' ? (
                      <>
                        <p className="font-bold text-slate-900">{payout.accountHolderName}</p>
                        <p className="font-mono">A/c {payout.accountNumber} • IFSC {payout.ifscCode}</p>
                        {payout.bankName && <p>{payout.bankName}</p>}
                      </>
                    ) : (
                      <p>None given — refund to the ZeeBac Wallet.</p>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { m: 'WALLET', label: 'Wallet' },
                      { m: 'UPI', label: 'UPI' },
                      { m: 'BANK', label: 'Bank' },
                    ].map(({ m, label }) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setAdminRefundMethod(m)}
                        className={`py-2 rounded-xl font-black text-[11.5px] border cursor-pointer ${
                          adminRefundMethod === m
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-white text-slate-700 border-slate-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {adminRefundMethod === 'WALLET' ? (
                    <p className="text-[11.5px] text-slate-600 leading-snug">
                      {money(ret.refund?.totalAmount)} will be credited to the customer&apos;s ZeeBac Wallet straight away.
                    </p>
                  ) : (
                    <>
                      <p className="text-[11.5px] text-slate-600 leading-snug">
                        Send {money(ret.refund?.totalAmount)} by {adminRefundMethod === 'UPI' ? 'UPI' : 'bank transfer'} first,
                        then enter its reference here to record it.
                      </p>
                      <input
                        type="text"
                        value={adminRefundRef}
                        onChange={(e) => setAdminRefundRef(e.target.value)}
                        placeholder="UTR / transaction reference (required)"
                        className="w-full px-3 py-2 rounded-xl border border-emerald-200 bg-white text-[12px]"
                      />
                    </>
                  )}
                  <input
                    type="text"
                    value={adminRefundNote}
                    onChange={(e) => setAdminRefundNote(e.target.value)}
                    placeholder="Note (optional)"
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-[12px]"
                  />
                  <p className="text-[10.5px] text-slate-500 leading-snug">
                    Cashback given on these items is taken back from the customer, points they spent are returned to
                    them and taken from the store, and the seller&apos;s held credit is reduced by the refund.
                  </p>
                  <button
                    type="button"
                    disabled={Boolean(busy) || (adminRefundMethod !== 'WALLET' && !adminRefundRef.trim())}
                    onClick={() =>
                      runAction(
                        'refund',
                        () =>
                          OrderAPI.processReturnRefund(ret.returnId, {
                            method: adminRefundMethod,
                            transactionReference: adminRefundRef.trim(),
                            note: adminRefundNote.trim(),
                          }),
                        'Refund processed'
                      )
                    }
                    className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[13px] cursor-pointer disabled:opacity-40"
                  >
                    {busy === 'refund'
                      ? 'Processing Refund…'
                      : adminRefundMethod === 'WALLET'
                      ? `Credit ${money(ret.refund?.totalAmount)} to Wallet`
                      : `Confirm ${money(ret.refund?.totalAmount)} Paid by ${adminRefundMethod}`}
                  </button>
                </>
              ) : (
                <p className="text-[12px] font-bold text-slate-700">
                  Admin processes the {money(ret.refund?.totalAmount)} refund to the customer. Nothing more is needed
                  from the store.
                </p>
              )}
            </div>
          )}

          {/* ── A refund admin has paid ── */}
          {ret.refund?.status === 'COMPLETED' && ['WALLET', 'UPI', 'BANK'].includes(ret.refund?.method) && (
            <div className="p-4 rounded-2xl border border-emerald-200 bg-emerald-50/60 space-y-1">
              <p className="text-[11px] font-black uppercase tracking-wider text-emerald-900">Refunded by Admin</p>
              <p className="text-[12.5px] font-bold text-slate-900">
                {money(ret.refund?.totalAmount)} by {ret.refund.method} on {when(ret.refund?.completedAt)}
              </p>
              {ret.refund?.transactionReference && (
                <p className="text-[11.5px] font-mono text-slate-600">Reference: {ret.refund.transactionReference}</p>
              )}
              {(Number(ret.refund?.cashbackReversed) > 0 || Number(ret.refund?.storeCoinsReversed) > 0) && (
                <p className="text-[11px] text-slate-600">
                  {Number(ret.refund?.cashbackReversed) > 0 && `${ret.refund.cashbackReversed} cashback pts taken back. `}
                  {Number(ret.refund?.storeCoinsReversed) > 0 && `${ret.refund.storeCoinsReversed} redeemed pts taken from the store.`}
                </p>
              )}
              {ret.refund?.note && <p className="text-[11.5px] text-slate-600 italic">{ret.refund.note}</p>}
            </div>
          )}

          {/* Audit Timeline */}
          {Array.isArray(ret.timeline) && ret.timeline.length > 0 && (
            <div className="space-y-2 pt-1">
              <p className="text-[10.5px] font-black uppercase tracking-wider text-slate-400">
                Return Timeline
              </p>
              <div className="space-y-2 pl-3 border-l-2 border-purple-200">
                {ret.timeline.map((ev, i) => (
                  <div key={i} className="text-[11.5px] relative">
                    <span className="font-black text-slate-800">
                      {String(ev.status || '').replace(/_/g, ' ')}
                    </span>
                    <span className="text-slate-400 ml-2 text-[10.5px]">
                      {ev.by ? `by ${ev.by}` : ''} • {when(ev.at)}
                    </span>
                    {ev.note && <p className="text-slate-600 text-[11px]">{ev.note}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {previewImageUrl && (
        <div
          className="fixed inset-0 z-[260] bg-black/85 flex items-center justify-center p-4"
          onClick={() => setPreviewImageUrl('')}
        >
          <button
            type="button"
            onClick={() => setPreviewImageUrl('')}
            className="absolute top-4 right-4 w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
          >
            <span className="material-symbols-outlined text-[24px]">close</span>
          </button>
          <img
            src={previewImageUrl}
            alt="Return proof full preview"
            className="max-w-full max-h-[88vh] rounded-2xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>,
    document.body
  );
}

/**
 * Shared Return Requests management board for both Vendor (/vendor/returns & Orders tab)
 * and Admin (/admin/returns).
 */
export default function ReturnManagementBoard({ role = 'vendor', onNavigateOrder }) {
  const [returns, setReturns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('All');
  const [search, setSearch] = useState('');
  const [selectedReturn, setSelectedReturn] = useState(null);

  const loadReturns = useCallback(async () => {
    try {
      setLoading(true);
      const res = await OrderAPI.listReturns();
      if (res?.success && Array.isArray(res.data)) {
        setReturns(res.data);
        setSelectedReturn((prev) =>
          prev ? res.data.find((r) => r.returnId === prev.returnId) || prev : null
        );
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load return requests');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadReturns();
  }, [loadReturns]);

  // A parcel in a rider's bag is tracked by custody, not status: the refund now
  // closes the return at pickup, so an in-transit parcel usually sits on a return
  // that already reads COMPLETED.
  const isInTransitToStore = (r) => Boolean(r.pickup?.pickedUpAt) && !r.pickup?.handedOverAt;

  const counts = useMemo(() => {
    return {
      requested: returns.filter((r) => r.status === 'REQUESTED').length,
      inTransit: returns.filter(
        (r) => ['APPROVED', 'RIDER_ASSIGNED', 'PICKED_UP'].includes(r.status) || isInTransitToStore(r)
      ).length,
      incomingParcels: returns.filter(isInTransitToStore).length,
      awaitingQc: returns.filter((r) => r.status === 'HANDED_TO_SELLER').length,
      refundReady: returns.filter((r) => ['QUALITY_CHECKED', 'REFUND_INITIATED'].includes(r.status)).length,
      completed: returns.filter((r) => r.status === 'COMPLETED').length,
      pickupFailed: returns.filter((r) => r.status === 'PICKUP_FAILED').length,
    };
  }, [returns]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return returns.filter((r) => {
      if (statusFilter === 'IN_TRANSIT_TO_STORE') {
        if (!isInTransitToStore(r)) return false;
      } else if (statusFilter !== 'All' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.returnId?.toLowerCase().includes(q) ||
        r.orderCode?.toLowerCase().includes(q) ||
        r.customerName?.toLowerCase().includes(q) ||
        r.customerPhone?.toLowerCase().includes(q) ||
        r.storeName?.toLowerCase().includes(q) ||
        r.items?.some((it) => it.name?.toLowerCase().includes(q))
      );
    });
  }, [returns, statusFilter, search]);

  return (
    <div className="space-y-4 text-left">
      {/* KPI strip */}
      <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
        {[
          { label: 'Pending Review', val: counts.requested, cls: 'bg-amber-50 border-amber-200 text-amber-900' },
          { label: 'Incoming Parcels', val: counts.incomingParcels, cls: 'bg-indigo-50 border-indigo-200 text-indigo-900' },
          { label: 'At Store', val: counts.awaitingQc, cls: 'bg-purple-50 border-purple-200 text-purple-900' },
          { label: 'Refund Pending', val: counts.refundReady, cls: 'bg-sky-50 border-sky-200 text-sky-900' },
          { label: 'Completed', val: counts.completed, cls: 'bg-emerald-50 border-emerald-200 text-emerald-900' },
          { label: 'Pickup Failed', val: counts.pickupFailed, cls: 'bg-rose-50 border-rose-200 text-rose-900' },
        ].map((k) => (
          <div key={k.label} className={`rounded-2xl p-3 border ${k.cls}`}>
            <p className="text-[10px] font-black uppercase tracking-wider opacity-75">{k.label}</p>
            <p className="font-display font-black text-xl mt-0.5">{k.val}</p>
          </div>
        ))}
      </div>

      {/* Search + Refresh */}
      <div className="flex flex-col sm:flex-row gap-2.5">
        <div className="relative flex-1">
          <span className="material-symbols-outlined absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">
            search
          </span>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by return ID, order ID, customer, store, or product..."
            className="w-full h-10 pl-10 pr-4 bg-white border border-slate-200 rounded-2xl text-[12.5px] focus:outline-none focus:border-purple-600"
          />
        </div>
        <button
          type="button"
          onClick={loadReturns}
          className="h-10 px-4 rounded-2xl bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-bold text-[12px] inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
        >
          <span className={`material-symbols-outlined text-[17px] ${loading ? 'animate-spin' : ''}`}>refresh</span>
          <span>Refresh</span>
        </button>
      </div>

      {/* Status Filter Pills */}
      <div className="flex items-center gap-1.5 overflow-x-auto hide-scrollbar pb-1">
        {FILTER_TABS.map((t) => {
          const active = statusFilter === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setStatusFilter(t.id)}
              className={`px-3 py-1.5 rounded-full text-[11px] font-black whitespace-nowrap cursor-pointer transition-all ${
                active
                  ? 'bg-purple-700 text-white shadow-xs'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Returns List */}
      {loading ? (
        <div className="py-12 text-center text-[13px] font-bold text-slate-500">Loading return requests…</div>
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-3xl border border-slate-200 p-10 text-center space-y-2">
          <span className="material-symbols-outlined text-[38px] text-slate-300">assignment_return</span>
          <p className="font-bold text-[14px] text-slate-800">No Return Requests Found</p>
          <p className="text-[12px] text-slate-500">
            {search || statusFilter !== 'All'
              ? 'Try clearing your search or status filter.'
              : 'Customer return requests will appear here with full item, pickup, QC, and refund details.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {filtered.map((ret) => {
            const meta = getReturnStatusMeta(ret.status, {
              pickupMode: ret.pickupMode,
              pickupFeeStatus: ret.pickupFee?.status,
              refundStatus: ret.refund?.status,
            });
            const itemSummary = (ret.items || [])
              .slice(0, 2)
              .map((i) => `${i.quantity}× ${i.name}`)
              .join(', ');
            const extraItems = (ret.items?.length || 0) - 2;
            // A parcel on its way in needs to be visible without opening the card:
            // the store is waiting to receive goods and has to quote a code.
            const inTransitToStore = Boolean(ret.pickup?.pickedUpAt) && !ret.pickup?.handedOverAt;

            return (
              <div
                key={ret.returnId || ret._id}
                onClick={() => setSelectedReturn(ret)}
                className="bg-white rounded-2xl border border-slate-200/90 hover:border-purple-300 hover:shadow-md p-4 space-y-2.5 cursor-pointer transition-all"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono font-black text-[13.5px] text-slate-900">#{ret.returnId}</span>
                      <span className="text-[11px] font-bold text-slate-400">• Order #{ret.orderCode}</span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      {ret.customerName || 'Customer'}
                      {role === 'admin' && ret.storeName ? ` → ${ret.storeName}` : ''} • {when(ret.createdAt)}
                    </p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black border shrink-0 ${meta.badgeClass}`}
                  >
                    <span className="material-symbols-outlined text-[12px]">{meta.icon}</span>
                    <span>{meta.shortLabel}</span>
                  </span>
                </div>

                <p className="text-[12px] font-semibold text-slate-700 truncate">
                  {itemSummary || 'Returned items'}
                  {extraItems > 0 ? ` +${extraItems} more` : ''}
                </p>

                {inTransitToStore && (
                  <div className="rounded-xl bg-indigo-50 border border-indigo-200 px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-black text-indigo-900 inline-flex items-center gap-1 min-w-0">
                      <span className="material-symbols-outlined text-[14px]">local_shipping</span>
                      <span className="truncate">
                        {ret.pickup?.riderName || 'Rider'} bringing it in
                      </span>
                    </span>
                    {ret.pickup?.sellerOtp && (
                      <span className="font-mono font-black text-[12.5px] text-indigo-950 tracking-widest shrink-0">
                        {ret.pickup.sellerOtp}
                      </span>
                    )}
                  </div>
                )}

                {Array.isArray(ret.images) && ret.images.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    {ret.images.slice(0, 3).map((img, i) => (
                      <img
                        key={i}
                        src={getMediaUrl(img)}
                        alt={`Proof ${i + 1}`}
                        className="w-10 h-10 rounded-lg object-cover border border-slate-200 bg-slate-50 shrink-0"
                      />
                    ))}
                    <span className="text-[10.5px] font-bold text-slate-500 ml-1">
                      {ret.images.length} proof {ret.images.length === 1 ? 'photo' : 'photos'}
                    </span>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100 text-[11px]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-bold">
                      {ret.pickupMode === 'IN_STORE' ? 'Store Drop-off' : 'Home Pickup'}
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 font-bold">
                      {REASON_LABELS[ret.reason] || ret.reason}
                    </span>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="font-mono font-black text-[13px] text-emerald-700">
                      {money(ret.refund?.totalAmount)}
                    </span>
                    <span className="block text-[9.5px] font-bold text-slate-400">
                      {ret.refund?.bearer === 'SELLER' ? 'Seller / Wallet' : 'Admin / Razorpay'}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {selectedReturn && (
        <ReturnDetailModal
          ret={selectedReturn}
          role={role}
          onClose={() => setSelectedReturn(null)}
          onUpdated={(updated) => {
            if (updated) {
              setReturns((prev) =>
                prev.map((r) => (r.returnId === updated.returnId ? { ...r, ...updated } : r))
              );
              setSelectedReturn((prev) => (prev ? { ...prev, ...updated } : prev));
            }
            loadReturns();
          }}
          onViewOrder={onNavigateOrder}
        />
      )}
    </div>
  );
}
