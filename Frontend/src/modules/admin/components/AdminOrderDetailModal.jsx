import AdminParcelReturn from './AdminParcelReturn';

const money = (n) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const formatWhen = (d) =>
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
  if (!addr) return '—';
  if (typeof addr === 'string') return addr;
  if (typeof addr === 'object') {
    const parts = [addr.fullAddress || addr.street, addr.landmark, addr.city, addr.state, addr.pincode].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : '—';
  }
  return String(addr);
};

// Who ends up with a given charge. Styling and wording live together so the
// badge in the table and the per-party cards can never disagree.
const KEEPER_LABEL = {
  SELLER: 'Seller',
  ADMIN: 'Admin',
  RIDER: 'Rider',
  GOVT: 'Govt (GST)',
};

const KEEPER_STYLE = {
  SELLER: 'bg-emerald-100 text-emerald-800',
  ADMIN: 'bg-purple-100 text-purple-800',
  RIDER: 'bg-blue-100 text-blue-800',
  GOVT: 'bg-slate-200 text-slate-700',
};

// A label/amount line inside a settlement card.
function Row({ label, value, tone = 'text-slate-700' }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-slate-500">{label}</span>
      <span className={`font-mono whitespace-nowrap ${tone}`}>{value}</span>
    </div>
  );
}

export function getAdminOrderStageMeta(orderStatus) {
  const map = {
    PLACED: { label: 'New / Pending Store Accept', cls: 'bg-amber-100 text-amber-800', isProcessing: true },
    CONFIRMED: { label: 'Store Accepted', cls: 'bg-purple-100 text-purple-800', isProcessing: true },
    PREPARING: { label: 'Preparing at Store', cls: 'bg-purple-100 text-purple-800', isProcessing: true },
    READY_FOR_PICKUP: { label: 'Packed & Ready', cls: 'bg-indigo-100 text-indigo-800', isProcessing: true },
    RIDER_ASSIGNED: { label: 'Rider Assigned (To Store)', cls: 'bg-blue-100 text-blue-800', isProcessing: true },
    ARRIVED_AT_PICKUP: { label: 'Rider At Store', cls: 'bg-purple-100 text-purple-900', isProcessing: true },
    PICKED_UP: { label: 'Picked Up', cls: 'bg-sky-100 text-sky-800', isProcessing: true },
    OUT_FOR_DELIVERY: { label: 'Out for Delivery', cls: 'bg-blue-600 text-white', isProcessing: true },
    ARRIVED_AT_CUSTOMER: { label: 'At Customer Door', cls: 'bg-teal-100 text-teal-800', isProcessing: true },
    DELIVERED: { label: 'Delivered', cls: 'bg-emerald-100 text-emerald-800', isProcessing: false },
    CANCELLED: { label: 'Cancelled', cls: 'bg-rose-100 text-rose-800', isProcessing: false },
    FAILED_DELIVERY: { label: 'Failed Delivery', cls: 'bg-rose-100 text-rose-800', isProcessing: false },
  };
  return map[orderStatus] || { label: orderStatus || 'Unknown', cls: 'bg-slate-100 text-slate-700', isProcessing: false };
}

// One label/value line of the store profile. Renders nothing when the store
// has not filled that field in, so the card never shows empty rows.
function StoreRow({ icon, label, value, mono = false }) {
  if (!value || value === '—') return null;
  return (
    <div className="flex items-start gap-1.5">
      <span className="material-symbols-outlined text-[13px] text-slate-400 mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0">
        <span className="text-[9.5px] font-bold uppercase text-slate-400 tracking-wide block leading-tight">
          {label}
        </span>
        <span className={`text-[11px] text-slate-700 break-words ${mono ? 'font-mono' : 'font-medium'}`}>
          {value}
        </span>
      </div>
    </div>
  );
}

export default function AdminOrderDetailModal({ order, onClose, isRefreshing = false, lastUpdatedAt = null }) {
  if (!order) return null;

  const stageMeta = getAdminOrderStageMeta(order.orderStatus);
  // `store` is the fully populated vendor from the detail endpoint; the other
  // two are fallbacks for a list row opened before the detail call lands.
  const store =
    (order.store && typeof order.store === 'object' ? order.store : null) ||
    (order.vendorId && typeof order.vendorId === 'object' && order.vendorId.storeName ? order.vendorId : null) ||
    (order.vendor && typeof order.vendor === 'object' ? order.vendor : null);
  const storeName = store?.storeName || order.storeName || 'Partner Store';
  const trail = order.moneyTrail || null;
  const customerName = order.customerName || order.deliveryAddress?.receiverName || order.user?.name || 'Customer';
  const customerPhone = order.customerPhone || order.deliveryAddress?.receiverPhone || order.user?.phone || '';
  const rider = order.riderDetails?.name ? order.riderDetails : order.deliveryPartner;

  const steps = [
    { label: 'Placed', icon: 'receipt' },
    { label: 'Preparing', icon: 'soup_kitchen' },
    { label: 'Packed', icon: 'inventory_2' },
    { label: 'Rider', icon: 'sports_motorsports' },
    { label: 'On Way', icon: 'two_wheeler' },
    { label: 'Delivered', icon: 'check_circle' },
  ];
  const stageOf = {
    PLACED: 0,
    CONFIRMED: 1,
    PREPARING: 1,
    READY_FOR_PICKUP: 2,
    RIDER_ASSIGNED: 3,
    ARRIVED_AT_PICKUP: 3,
    PICKED_UP: 4,
    OUT_FOR_DELIVERY: 4,
    ARRIVED_AT_CUSTOMER: 4,
    DELIVERED: 5,
  };
  const currIdx = stageOf[order.orderStatus] ?? -1;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 text-left"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-3xl w-full max-w-4xl max-h-[90dvh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 bg-white">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="font-black text-[18px] text-slate-900 font-mono">#{order.orderId || order._id}</h2>
              <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${stageMeta.cls}`}>
                {stageMeta.label}
              </span>
              {order.packingStatus && order.orderStatus !== 'DELIVERED' && order.orderStatus !== 'CANCELLED' && (
                <span className="px-2 py-0.5 rounded-full text-[10.5px] font-bold bg-slate-100 text-slate-700">
                  Packing: {order.packingStatus}
                </span>
              )}
              <span
                className={`px-2 py-0.5 rounded-full text-[10.5px] font-black uppercase inline-flex items-center gap-1 ${
                  order.fulfillmentType === 'pickup'
                    ? 'bg-amber-100 text-amber-900'
                    : 'bg-indigo-100 text-indigo-900'
                }`}
              >
                <span className="material-symbols-outlined text-[12px]">
                  {order.fulfillmentType === 'pickup' ? 'storefront' : 'two_wheeler'}
                </span>
                <span>{order.fulfillmentType === 'pickup' ? 'Self Pickup' : 'Rider Delivery'}</span>
              </span>
            </div>
            <p className="text-[11.5px] text-slate-500 mt-0.5 flex items-center gap-1.5 flex-wrap">
              <span>
                {formatWhen(order.createdAt)} • {order.paymentMethod || '—'} ({order.paymentStatus || 'PENDING'})
              </span>
              {/* The view refreshes itself while open, so admin can watch an
                  order move through its stages without closing and reopening. */}
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded ${
                  isRefreshing ? 'bg-purple-100 text-purple-800' : 'bg-emerald-50 text-emerald-700'
                }`}
              >
                <span
                  className={`material-symbols-outlined text-[11px] ${isRefreshing ? 'animate-spin' : ''}`}
                >
                  {isRefreshing ? 'sync' : 'sensors'}
                </span>
                <span>
                  {isRefreshing
                    ? 'Updating…'
                    : lastUpdatedAt
                    ? `Live • updated ${new Date(lastUpdatedAt).toLocaleTimeString('en-IN', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}`
                    : 'Live'}
                </span>
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-600 cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 bg-[#f8f9fc]">
          <AdminParcelReturn key={order._id} order={order} />

          {/* Processing Lifecycle Stepper */}
          {order.orderStatus !== 'CANCELLED' && (
            <div className="bg-white rounded-2xl p-4 border border-slate-200/80 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10.5px] font-black uppercase text-slate-400 tracking-wider">
                  Live Processing &amp; Fulfillment Stage
                </span>
                {order.estimatedPrepTime && stageMeta.isProcessing && (
                  <span className="text-[11px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md">
                    Est. Prep: ~{order.estimatedPrepTime}m
                  </span>
                )}
              </div>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-center">
                {steps.map((step, idx) => {
                  const isCurrent = currIdx === idx;
                  const isDone = currIdx > idx;
                  return (
                    <div
                      key={step.label}
                      className={`p-2 rounded-xl flex flex-col items-center gap-0.5 ${
                        isCurrent
                          ? 'bg-[#7c3aed] text-white font-bold shadow-xs'
                          : isDone
                          ? 'bg-emerald-100 text-emerald-900 font-semibold'
                          : 'bg-slate-50 text-slate-400 border border-slate-100'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[16px]">{isDone ? 'check' : step.icon}</span>
                      <span className="text-[10.5px] leading-tight">{step.label}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Store / Customer / Rider Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-[12px]">
            <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <p className="text-[10px] font-black uppercase text-slate-400 tracking-wider">Store</p>
                {store?.status && (
                  <span
                    className={`text-[9.5px] font-black uppercase px-1.5 py-0.5 rounded ${
                      store.status === 'Verified'
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {store.status}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2.5">
                {store?.storeLogo ? (
                  <img
                    src={store.storeLogo}
                    alt={storeName}
                    className="w-10 h-10 rounded-xl object-cover border border-slate-200 shrink-0 bg-slate-50"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-600 border border-purple-100 flex items-center justify-center shrink-0">
                    <span className="material-symbols-outlined text-[18px]">storefront</span>
                  </div>
                )}
                <div className="min-w-0">
                  <p className="font-black text-slate-900 text-[13.5px] truncate">{storeName}</p>
                  {(store?.zeebacId || order.vendorZeebacId) && (
                    <p className="font-mono text-[11px] text-purple-700">{store?.zeebacId || order.vendorZeebacId}</p>
                  )}
                </div>
              </div>

              {store ? (
                <div className="space-y-1 pt-1 border-t border-slate-100">
                  <StoreRow icon="person" label="Owner" value={store.ownerName} />
                  <StoreRow
                    icon="call"
                    label="Phone"
                    value={store.phone || store.businessContactNumber}
                    mono
                  />
                  <StoreRow icon="mail" label="Email" value={store.email || store.businessEmail} />
                  <StoreRow
                    icon="category"
                    label="Category"
                    value={[store.category, store.subCategory].filter(Boolean).join(' › ')}
                  />
                  <StoreRow icon="receipt_long" label="GSTIN" value={store.gstNumber || order.sellerGstin} mono />
                  <StoreRow icon="verified" label="FSSAI" value={store.fssaiNumber} mono />
                  <StoreRow icon="location_on" label="Address" value={formatAddress(store.address)} />
                  {store.deliverySettings && (
                    <StoreRow
                      icon="local_shipping"
                      label="Store charges"
                      value={`Delivery ${money(store.deliverySettings.deliveryCharge)} • Packaging ${money(
                        store.deliverySettings.packagingCharge
                      )}${
                        store.deliverySettings.freeDeliveryAbove
                          ? ` • Free above ${money(store.deliverySettings.freeDeliveryAbove)}`
                          : ''
                      }`}
                    />
                  )}
                  {store.bankDetails?.accountNumber && (
                    <StoreRow
                      icon="account_balance"
                      label="Payout to"
                      value={`${store.bankDetails.bankName || 'Bank'} ${store.bankDetails.accountNumber}${
                        store.bankDetails.isVerified ? ' ✓' : ' (unverified)'
                      }`}
                      mono
                    />
                  )}
                  {store.bankDetails?.upiId && (
                    <StoreRow icon="qr_code_2" label="UPI" value={store.bankDetails.upiId} mono />
                  )}
                  {store.subscription?.planType && store.subscription.planType !== 'None' && (
                    <StoreRow
                      icon="workspace_premium"
                      label="Plan"
                      value={`${store.subscription.planType} (${store.subscription.status || 'NONE'})`}
                    />
                  )}
                </div>
              ) : (
                <p className="text-[11px] text-slate-400 pt-1 border-t border-slate-100">
                  Loading full store profile…
                </p>
              )}
            </div>

            <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 space-y-1">
              <p className="text-[10px] font-black uppercase text-slate-400 tracking-wider">Customer</p>
              <p className="font-black text-slate-900 text-[13.5px]">{customerName}</p>
              {customerPhone && <p className="font-mono text-[11.5px] text-slate-600">{customerPhone}</p>}
              <p className="text-[11px] text-slate-500">
                {order.fulfillmentType === 'pickup'
                  ? 'Collecting from the store counter'
                  : formatAddress(order.deliveryAddress)}
              </p>
              {/* For a pickup order, show where the customer is collecting from. */}
              {order.fulfillmentType === 'pickup' && order.storeLocation?.fullAddress && (
                <p className="text-[11px] text-amber-800 font-semibold pt-1">
                  Pickup at: {[order.storeLocation.fullAddress, order.storeLocation.city, order.storeLocation.pincode]
                    .filter(Boolean)
                    .join(', ')}
                </p>
              )}
            </div>

            <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 space-y-1">
              <p className="text-[10px] font-black uppercase text-slate-400 tracking-wider">Delivery Partner</p>
              {rider?.name ? (
                <>
                  <p className="font-black text-slate-900 text-[13.5px]">{rider.name}</p>
                  <p className="font-mono text-[11.5px] text-slate-600">{rider.phone || '—'}</p>
                  <p className="text-[11px] text-slate-500">{rider.vehicleNo || rider.vehicleType || 'Bike'}</p>
                </>
              ) : (
                <p className="text-[12px] font-bold text-amber-700 pt-1">
                  {order.fulfillmentType === 'pickup' ? 'Not required (Pickup)' : 'Not assigned yet'}
                </p>
              )}
            </div>
          </div>

          {/* Ordered Products Table (Full Transparency: Photo, Name, Variant, SKU, Qty, Price, Cashback) */}
          <div className="bg-white rounded-2xl border border-slate-200/80 overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200/80 flex items-center justify-between">
              <p className="text-[11px] font-black uppercase tracking-wider text-slate-600">
                Ordered Items ({order.items?.length || 0})
              </p>
              {order.orderNotes && (
                <span className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 px-2.5 py-0.5 rounded-lg font-medium">
                  Note: "{order.orderNotes}"
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[12px]">
                <thead>
                  <tr className="border-b border-slate-100 text-[10px] font-black uppercase text-slate-400 bg-slate-50/40">
                    <th className="py-2.5 px-4">Product</th>
                    <th className="py-2.5 px-3">Variant / SKU</th>
                    <th className="py-2.5 px-2 text-center">Qty</th>
                    <th className="py-2.5 px-3 text-right">Unit Price</th>
                    <th className="py-2.5 px-3 text-right">Cashback</th>
                    <th className="py-2.5 px-4 text-right">Line Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(order.items || []).map((item, idx) => (
                    <tr key={idx}>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-3">
                          {item.image ? (
                            <img
                              src={item.image}
                              alt={item.name}
                              className="w-11 h-11 rounded-xl object-cover border border-slate-200 shrink-0 bg-slate-50"
                            />
                          ) : (
                            <div className="w-11 h-11 rounded-xl bg-purple-50 text-purple-600 border border-purple-100 flex items-center justify-center shrink-0">
                              <span className="material-symbols-outlined text-[18px]">inventory_2</span>
                            </div>
                          )}
                          <div className="min-w-0">
                            <p className="font-bold text-slate-900">{item.name}</p>
                            <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                              {item.category && (
                                <span className="text-[10px] text-slate-500">{item.category}</span>
                              )}
                              {item.binCode && (
                                <span className="text-[10px] font-mono bg-purple-50 text-purple-800 px-1.5 py-0.2 rounded">
                                  Bin: {item.binCode}
                                </span>
                              )}
                              {item.picked && (
                                <span className="text-[9.5px] font-bold bg-emerald-100 text-emerald-800 px-1.5 py-0.2 rounded">
                                  ✓ Picked
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3">
                        <div className="flex flex-col gap-1 items-start">
                          {item.variant ? (
                            <span className="text-[10.5px] font-bold bg-slate-100 text-slate-800 border border-slate-200 px-2 py-0.5 rounded">
                              {item.variant}
                            </span>
                          ) : (
                            <span className="text-[10.5px] text-slate-400">Standard</span>
                          )}
                          {item.sku && (
                            <span className="text-[10.5px] font-mono font-bold bg-indigo-50 text-indigo-800 border border-indigo-200 px-2 py-0.5 rounded">
                              SKU: {item.sku}
                            </span>
                          )}
                          {item.barcode && (
                            <span className="text-[10px] font-mono text-slate-500">EAN: {item.barcode}</span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-2 text-center font-mono font-bold text-slate-800">× {item.quantity}</td>
                      <td className="py-3 px-3 text-right font-mono text-slate-600">{money(item.price)}</td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <span className="text-[11px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded">
                          {item.cashbackPercentage || 0}% (+{item.cashbackPoints || 0} pts)
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-slate-900">
                        {money(Number(item.price || 0) * Number(item.quantity || 1))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* ── Money Trail: every charge, and who keeps it ── */}
          <div className="bg-white rounded-2xl border border-slate-200/80 overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200/80 flex items-center justify-between gap-2 flex-wrap">
              <p className="text-[11px] font-black uppercase tracking-wider text-slate-600">
                Charge Breakdown — What the customer paid &amp; who keeps it
              </p>
              {trail && !trail.reconciles && (
                <span className="text-[10px] font-black uppercase bg-rose-100 text-rose-800 px-2 py-0.5 rounded">
                  ⚠ Does not reconcile
                </span>
              )}
            </div>

            {trail ? (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[12px]">
                    <thead>
                      <tr className="border-b border-slate-100 text-[10px] font-black uppercase text-slate-400 bg-slate-50/40">
                        <th className="py-2.5 px-4">Charge on the bill</th>
                        <th className="py-2.5 px-3 text-right">Amount</th>
                        <th className="py-2.5 px-3">Kept by</th>
                        <th className="py-2.5 px-4">How it is set / where it goes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {trail.charges.map((c) => (
                        <tr key={c.key} className={Number(c.amount) === 0 ? 'opacity-50' : ''}>
                          <td className="py-2.5 px-4 font-bold text-slate-900">{c.label}</td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900 whitespace-nowrap">
                            {money(c.amount)}
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`text-[10px] font-black uppercase px-2 py-0.5 rounded whitespace-nowrap ${
                                KEEPER_STYLE[c.keptBy] || 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {KEEPER_LABEL[c.keptBy] || c.keptBy}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 text-[11px] text-slate-500">{c.note}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="bg-slate-50/70 border-t border-slate-200">
                      <tr>
                        <td className="py-2.5 px-4 font-black text-slate-900">Gross Bill Total</td>
                        <td className="py-2.5 px-3 text-right font-mono font-black text-slate-900">
                          {money(trail.grossTotal)}
                        </td>
                        <td colSpan={2} />
                      </tr>
                      {Number(trail.pointsRedeemed) > 0 && (
                        <tr className="text-emerald-700">
                          <td className="py-2.5 px-4 font-bold">Zeebac Points Redeemed</td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold">
                            −{money(trail.pointsRedeemed)}
                          </td>
                          <td colSpan={2} className="py-2.5 px-4 text-[11px]">
                            Store is credited this as coins in its wallet
                          </td>
                        </tr>
                      )}
                      <tr className="border-t border-slate-200">
                        <td className="py-3 px-4 font-black text-slate-900 text-[13px]">
                          Collected from Customer
                        </td>
                        <td className="py-3 px-3 text-right font-mono font-black text-[#7c3aed] text-[14px]">
                          {money(trail.customerPaid)}
                        </td>
                        <td colSpan={2} className="py-3 px-4 text-[11px] text-slate-500">
                          via {order.paymentMethod || '—'} ({order.paymentStatus || 'PENDING'})
                          {Number(trail.refundedAmount) > 0 && (
                            <span className="ml-1.5 font-bold text-rose-700">
                              • {money(trail.refundedAmount)} refunded
                            </span>
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                {/* Per-party settlement: exactly how much each member walks away with */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 p-4 bg-[#f8f9fc] border-t border-slate-200/80 text-[12px]">
                  {/* Seller */}
                  <div className="bg-white rounded-2xl p-3.5 border border-emerald-200 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10px] font-black uppercase text-emerald-800 tracking-wider">Seller</p>
                      <span className="text-[9.5px] font-black uppercase bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded">
                        {trail.seller.settlementStatus}
                      </span>
                    </div>
                    <Row label="Gross (items + packaging)" value={money(trail.seller.gross)} />
                    {Number(trail.seller.coinPortion) > 0 && (
                      <Row
                        label="Paid as coins (points)"
                        value={`−${money(trail.seller.coinPortion)}`}
                        tone="text-emerald-700"
                      />
                    )}
                    <Row
                      label={`Admin commission (${trail.seller.commissionPercent || 0}%)`}
                      value={`−${money(trail.seller.commissionAmount)}`}
                      tone="text-rose-700"
                    />
                    <Row
                      label="Gateway fee (incl. GST)"
                      value={`−${money(trail.seller.gatewayFee)}`}
                      tone="text-rose-700"
                    />
                    <div className="flex justify-between pt-1.5 border-t border-slate-100 font-black text-emerald-800">
                      <span>Seller Keeps</span>
                      <span className="font-mono">{money(trail.seller.payable)}</span>
                    </div>
                    {trail.seller.creditedAt && (
                      <p className="text-[10px] text-slate-400">Credited {formatWhen(trail.seller.creditedAt)}</p>
                    )}
                  </div>

                  {/* Rider */}
                  <div className="bg-white rounded-2xl p-3.5 border border-blue-200 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10px] font-black uppercase text-blue-800 tracking-wider">
                        Delivery Partner
                      </p>
                      {trail.rider.distanceKm > 0 && (
                        <span className="text-[9.5px] font-black bg-blue-100 text-blue-800 px-1.5 py-0.5 rounded">
                          {trail.rider.distanceKm} km
                        </span>
                      )}
                    </div>
                    {order.fulfillmentType === 'pickup' ? (
                      <p className="text-[11.5px] font-bold text-amber-700 py-2">
                        Self pickup — no rider, no delivery payout.
                      </p>
                    ) : (
                      <>
                        {trail.rider.breakdown && (
                          <>
                            <Row label="Base fare" value={money(trail.rider.breakdown.baseFare)} />
                            <Row
                              label={`Distance (${trail.rider.breakdown.billableDistanceKm ?? 0} km × ${money(
                                trail.rider.breakdown.perKmRate
                              )})`}
                              value={money(trail.rider.breakdown.distancePayout)}
                            />
                            {Number(trail.rider.breakdown.surgeBonus) > 0 && (
                              <Row
                                label="Surge bonus"
                                value={money(trail.rider.breakdown.surgeBonus)}
                                tone="text-amber-700"
                              />
                            )}
                          </>
                        )}
                        <Row label="Trip payout" value={money(trail.rider.payout)} />
                        <Row label="Customer tip" value={money(trail.rider.tip)} tone="text-amber-700" />
                        <div className="flex justify-between pt-1.5 border-t border-slate-100 font-black text-blue-800">
                          <span>Rider Keeps</span>
                          <span className="font-mono">{money(trail.rider.total)}</span>
                        </div>
                        <p className="text-[10px] text-slate-400">
                          Paid by admin out of the {money(trail.admin.deliveryCollected)} delivery charge
                        </p>
                      </>
                    )}
                  </div>

                  {/* Admin */}
                  <div className="bg-white rounded-2xl p-3.5 border border-purple-200 space-y-1.5">
                    <p className="text-[10px] font-black uppercase text-purple-800 tracking-wider">
                      Admin (Platform)
                    </p>
                    <Row label="Delivery charge collected" value={money(trail.admin.deliveryCollected)} />
                    <Row label="Platform fee" value={money(trail.admin.platformFee)} />
                    <Row label="Commission from seller" value={money(trail.admin.commissionEarned)} />
                    <Row
                      label="Gateway fee recovered"
                      value={money(trail.admin.gatewayFeeRecovered)}
                      tone="text-slate-500"
                    />
                    <Row
                      label="GST collected (remitted)"
                      value={money(trail.admin.gstCollected)}
                      tone="text-slate-500"
                    />
                    <Row
                      label="Rider payout"
                      value={`−${money(trail.admin.riderCost)}`}
                      tone="text-rose-700"
                    />
                    {Number(trail.admin.tipPassedThrough) > 0 && (
                      <Row
                        label="Tip passed to rider"
                        value={`−${money(trail.admin.tipPassedThrough)}`}
                        tone="text-rose-700"
                      />
                    )}
                    <div className="flex justify-between pt-1.5 border-t border-slate-100 font-black text-purple-900">
                      <span>Admin Keeps (net)</span>
                      <span className={`font-mono ${Number(trail.admin.net) < 0 ? 'text-rose-700' : ''}`}>
                        {money(trail.admin.net)}
                      </span>
                    </div>
                    <p
                      className={`text-[10px] font-bold ${
                        Number(trail.admin.deliveryMargin) < 0 ? 'text-rose-700' : 'text-slate-400'
                      }`}
                    >
                      Delivery margin: {money(trail.admin.deliveryMargin)}
                      {Number(trail.admin.deliveryMargin) < 0 ? ' (subsidised by admin)' : ''}
                    </p>
                  </div>
                </div>
              </>
            ) : (
              <div className="p-5 text-[12px] text-slate-400 font-bold">Loading charge breakdown…</div>
            )}
          </div>

          {/* Customer cashback — separate from the cash split above */}
          <div className="bg-white rounded-2xl p-4 border border-slate-200/80 space-y-1.5 text-[12px]">
            <p className="text-[10.5px] font-black uppercase text-slate-400 tracking-wider">
              Customer Cashback (Zeebac Points)
            </p>
            <Row
              label="Points earned on this order"
              value={`+${order.totalCashbackPoints || 0} Pts`}
              tone="text-purple-800"
            />
            <Row
              label="Status"
              value={order.cashbackSettled ? 'Settled to customer' : 'Pending (credits on delivery)'}
            />
            {order.cashbackIssued !== null && order.cashbackIssued !== undefined && (
              <Row label="Funded by store" value={`${order.cashbackIssued} Pts`} />
            )}
            {Number(order.cashbackShortfall) > 0 && (
              <Row
                label="Shortfall (store coins ran out)"
                value={`${order.cashbackShortfall} Pts`}
                tone="text-rose-700"
              />
            )}
            {Number(trail?.includedTaxAmount) > 0 && (
              <Row
                label="GST already inside listed prices"
                value={money(trail.includedTaxAmount)}
                tone="text-slate-500"
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
