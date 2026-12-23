/** Store side: a cancelled or refused order's parcel is on its way back with the rider. */
export default function ParcelReturnNotice({ order, onOpen }) {
  const pr = order?.parcelReturn;
  if (!pr?.status) return null;

  if (pr.status === 'RETURNED') {
    return (
      <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-[12.5px] text-emerald-950">
        <p className="font-bold">Parcel returned to your store</p>
        <p className="mt-0.5">
          {pr.closedBy === 'ADMIN' ? 'Marked as returned by Zeebac' : `Handed back by ${pr.riderName || 'the rider'}`}
          {pr.returnedAt ? ` on ${new Date(pr.returnedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}.
        </p>
      </div>
    );
  }

  const what =
    order.orderStatus === 'FAILED_DELIVERY'
      ? 'The order could not be delivered.'
      : order.cancelledBy === 'CUSTOMER'
      ? 'The customer cancelled this order.'
      : 'This order was cancelled.';

  return (
    <div className="p-4 rounded-2xl bg-amber-50 border-2 border-amber-300 text-[13px] text-amber-950 text-left">
      <div className="flex items-start gap-3">
        <span className="material-symbols-outlined text-amber-700 text-[24px]">assignment_return</span>
        <div className="flex-1 min-w-0">
          <p className="font-black">Parcel of order #{order.orderId} is with the delivery partner</p>
          <p className="mt-0.5">{what} The rider is bringing the parcel back to your store.</p>
          {order.cancellationReason && <p className="mt-0.5 text-[12px]">Reason: {order.cancellationReason}</p>}
          {order.items?.length > 0 && (
            <p className="mt-1 text-[12px] text-amber-900">{order.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}</p>
          )}
          <p className="mt-1 text-[12px]">
            Rider: <strong>{pr.riderName || 'Delivery partner'}</strong>
            {pr.riderPhone && (
              <a href={`tel:${pr.riderPhone}`} className="ml-2 font-bold text-amber-800 underline">
                Call {pr.riderPhone}
              </a>
            )}
          </p>
        </div>
      </div>
      {pr.otp && (
        <div className="mt-3 flex items-center justify-between gap-3 bg-white rounded-xl border border-amber-300 px-3.5 py-2.5">
          <div>
            <p className="font-bold text-[12.5px]">Return OTP</p>
            <p className="text-[11.5px] text-amber-900">Give it only after you have the parcel in hand.</p>
          </div>
          <span className="font-mono font-black text-2xl tracking-[0.2em]">{pr.otp}</span>
        </div>
      )}
      {onOpen && (
        <button type="button" onClick={onOpen} className="mt-2 text-[12px] font-bold text-amber-800 underline cursor-pointer">
          View order
        </button>
      )}
    </div>
  );
}
