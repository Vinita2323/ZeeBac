import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'react-hot-toast';
import { B2BAPI } from '../../../services/api';
import useAuthStore from '../../../store/useAuthStore';

/**
 * Buy Stock — a retailer browses verified suppliers and orders from them.
 *
 * This is the half of the B2B flow that was missing. Supplier search and a
 * shared product catalogue already existed, but the only way to start a trade
 * was `createB2BInvoice`, which is seller-initiated — so a shop could find a
 * manufacturer and look at their stock with no way to buy any of it, and every
 * first order had to be arranged off the platform.
 *
 * Payment is a UPI intent straight to the supplier's own UPI ID. ZeeBac never
 * holds the money and there is no admin settlement step.
 */
export default function SupplierStorePage() {
  const navigate = useNavigate();
  const currentUser = useAuthStore((s) => s.currentUser);

  const [suppliers, setSuppliers] = useState([]);
  const [isLoadingSuppliers, setIsLoadingSuppliers] = useState(true);
  const [supplierQuery, setSupplierQuery] = useState('');

  const [activeSupplier, setActiveSupplier] = useState(null);
  const [catalogue, setCatalogue] = useState([]);
  const [isLoadingCatalogue, setIsLoadingCatalogue] = useState(false);

  // productId -> quantity
  const [cart, setCart] = useState({});
  const [isPlacing, setIsPlacing] = useState(false);
  const [placedOrder, setPlacedOrder] = useState(null);
  const [utr, setUtr] = useState('');
  const [isConfirming, setIsConfirming] = useState(false);

  const loadSuppliers = useCallback(async () => {
    setIsLoadingSuppliers(true);
    try {
      const res = await B2BAPI.searchSuppliers(supplierQuery.trim() ? { query: supplierQuery.trim() } : {});
      if (res.success) setSuppliers(res.data || []);
    } catch {
      toast.error('Could not load suppliers');
    } finally {
      setIsLoadingSuppliers(false);
    }
  }, [supplierQuery]);

  useEffect(() => {
    const id = setTimeout(loadSuppliers, 300);
    return () => clearTimeout(id);
  }, [loadSuppliers]);

  const openSupplier = async (supplier) => {
    setActiveSupplier(supplier);
    setCart({});
    setPlacedOrder(null);
    setIsLoadingCatalogue(true);
    try {
      // The shared catalogue, narrowed to this supplier's own stock.
      const res = await B2BAPI.searchProducts({ catalogue: 'true' });
      const mine = (res.data || []).filter(
        (p) => String(p.vendorId?._id || p.vendorId) === String(supplier._id)
      );
      setCatalogue(mine);
    } catch {
      toast.error('Could not load this supplier’s products');
      setCatalogue([]);
    } finally {
      setIsLoadingCatalogue(false);
    }
  };

  const setQty = (product, qty) => {
    const next = Math.max(0, Math.min(Number(product.stock) || 0, Math.floor(Number(qty) || 0)));
    setCart((c) => {
      const copy = { ...c };
      if (next === 0) delete copy[product._id];
      else copy[product._id] = next;
      return copy;
    });
  };

  const blockedCount = useMemo(
    () => suppliers.filter((s) => s.canReceivePayment === false).length,
    [suppliers]
  );

  const lines = useMemo(
    () => catalogue
      .filter((p) => cart[p._id])
      .map((p) => ({ product: p, qty: cart[p._id], rate: Number(p.wholesalePrice || p.price || 0) })),
    [catalogue, cart]
  );
  const orderTotal = useMemo(
    () => Math.round(lines.reduce((sum, l) => sum + l.rate * l.qty, 0) * 100) / 100,
    [lines]
  );

  const placeOrder = async () => {
    if (!lines.length || isPlacing) return;
    setIsPlacing(true);
    try {
      const res = await B2BAPI.createPurchaseOrder({
        sellerId: activeSupplier._id,
        items: lines.map((l) => ({ productId: l.product._id, quantity: l.qty, name: l.product.name })),
      });
      if (res.success) {
        setPlacedOrder(res.data);
        toast.success('Order created. Pay the supplier to confirm it.');
      } else {
        toast.error(res.message || 'Could not create the order');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not create the order');
    } finally {
      setIsPlacing(false);
    }
  };

  const confirmPayment = async () => {
    const clean = utr.trim();
    if (!/^\d{12}$/.test(clean)) {
      toast.error('Enter the 12-digit UPI reference (UTR) from your payment app');
      return;
    }
    setIsConfirming(true);
    try {
      const res = await B2BAPI.verifyAndTransferStock(placedOrder.invoice._id, {
        paymentMethod: 'UPI_INTENT',
        utr: clean,
      });
      if (res.success) {
        toast.success('Payment recorded — the stock is now in your inventory.');
        navigate('/vendor/products');
      } else {
        toast.error(res.message || 'Could not confirm the payment');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not confirm the payment');
    } finally {
      setIsConfirming(false);
    }
  };

  const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // ── Step 3: pay ──
  if (placedOrder) {
    const { invoice, upiIntentUri, payee } = placedOrder;
    return (
      <div className="space-y-4 pb-16 pt-1 text-left">
        <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
          <p className="text-[11px] font-black uppercase tracking-wider text-on-surface-variant">Purchase order</p>
          <h2 className="font-display text-[18px] font-black text-on-surface">{invoice.invoiceNumber}</h2>
          <p className="mt-0.5 text-[12.5px] font-semibold text-on-surface-variant">
            {invoice.sellerDetails?.storeName} · {invoice.totalQuantity} unit(s)
          </p>

          <div className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
            {invoice.items.map((it) => (
              <div key={String(it.productId)} className="flex items-center justify-between text-[13px]">
                <span className="font-semibold text-on-surface">{it.name} × {it.quantity}</span>
                <span className="font-bold text-on-surface">{money(it.totalAmount)}</span>
              </div>
            ))}
            <div className="flex items-center justify-between border-t border-slate-100 pt-2 text-[14px]">
              <span className="font-black text-on-surface">Total</span>
              <span className="font-black text-primary">{money(invoice.totalAmount)}</span>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
          <h3 className="text-[14px] font-black text-on-surface">Pay {invoice.sellerDetails?.storeName}</h3>
          <p className="mt-1 text-[12.5px] leading-relaxed text-on-surface-variant">
            This pays the supplier directly at <strong className="font-mono">{payee?.upiId}</strong>.
            ZeeBac does not hold the money and there is no settlement step.
          </p>

          {payee && payee.isVerified === false && (
            <div className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-2.5">
              <p className="text-[12px] font-semibold text-amber-800">
                This supplier has not confirmed this UPI ID by OTP. Check it against their invoice before paying a
                large amount.
              </p>
            </div>
          )}

          <a
            href={upiIntentUri}
            className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl btn-primary-gradient text-[14px] font-bold text-white active:scale-[0.98]"
          >
            <span className="material-symbols-outlined text-[20px]">account_balance</span>
            Pay {money(invoice.totalAmount)} by UPI
          </a>

          <div className="mt-4 border-t border-slate-100 pt-3">
            <label className="mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-on-surface-variant">
              UPI reference (UTR) after paying
            </label>
            <input
              value={utr}
              onChange={(e) => setUtr(e.target.value.replace(/\D/g, '').slice(0, 12))}
              inputMode="numeric"
              placeholder="12-digit reference"
              className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 font-mono text-[14px] font-semibold outline-none focus:border-primary"
            />
            <p className="mt-1 text-[11.5px] text-on-surface-variant">
              The stock moves into your inventory once this is submitted.
            </p>
            <button
              onClick={confirmPayment}
              disabled={isConfirming || utr.trim().length !== 12}
              className="mt-2.5 h-11 w-full rounded-xl btn-primary-gradient text-[13.5px] font-bold text-white disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              {isConfirming ? 'Confirming…' : 'I have paid — add stock to my inventory'}
            </button>
          </div>
        </div>

        <button
          onClick={() => { setPlacedOrder(null); setUtr(''); }}
          className="h-11 w-full rounded-xl border border-slate-200 text-[13px] font-bold text-slate-500 hover:bg-slate-50 cursor-pointer"
        >
          Back to catalogue
        </button>
      </div>
    );
  }

  // ── Step 2: a supplier's catalogue ──
  if (activeSupplier) {
    return (
      <div className="space-y-3 pb-28 pt-1 text-left">
        <button
          onClick={() => setActiveSupplier(null)}
          className="flex items-center gap-1 text-[13px] font-bold text-primary cursor-pointer"
        >
          <span className="material-symbols-outlined text-[18px]">arrow_back</span>
          All suppliers
        </button>

        <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
          <h2 className="font-display text-[17px] font-black text-on-surface">{activeSupplier.storeName}</h2>
          <p className="text-[12px] font-semibold text-on-surface-variant">
            {activeSupplier.businessType} · {activeSupplier.zeebacId}
            {activeSupplier.address?.city ? ` · ${activeSupplier.address.city}` : ''}
          </p>
        </div>

        {isLoadingCatalogue ? (
          <p className="py-10 text-center text-[13px] text-on-surface-variant">Loading products…</p>
        ) : catalogue.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center">
            <span className="material-symbols-outlined text-[32px] text-slate-300">inventory_2</span>
            <p className="mt-1 text-[13px] font-semibold text-on-surface">No stock listed yet</p>
            <p className="text-[12px] text-on-surface-variant">This supplier has not published any products.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {catalogue.map((p) => {
              const rate = Number(p.wholesalePrice || p.price || 0);
              const qty = cart[p._id] || 0;
              const unavailable = !(rate > 0) || Number(p.stock) <= 0;
              return (
                <div key={p._id} className="flex items-center gap-3 rounded-2xl border border-slate-100 bg-white p-3 shadow-xs">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-purple-100 bg-purple-50">
                    {p.image ? (
                      <img src={p.image} alt={p.name} className="h-full w-full object-cover" />
                    ) : (
                      <span className="material-symbols-outlined text-[22px] text-primary">inventory_2</span>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13.5px] font-bold text-on-surface">{p.name}</p>
                    <p className="text-[11.5px] font-semibold text-on-surface-variant">
                      {rate > 0 ? `${money(rate)} / ${p.unit || 'Pcs'}` : 'No wholesale price'}
                      {' · '}
                      {Number(p.stock) > 0 ? `${p.stock} in stock` : 'Out of stock'}
                    </p>
                  </div>
                  {unavailable ? (
                    <span className="text-[11px] font-bold text-slate-400">Unavailable</span>
                  ) : (
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => setQty(p, qty - 1)}
                        disabled={qty === 0}
                        className="h-8 w-8 rounded-lg border border-slate-200 text-slate-600 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                      >
                        −
                      </button>
                      <input
                        value={qty}
                        onChange={(e) => setQty(p, e.target.value)}
                        inputMode="numeric"
                        className="h-8 w-11 rounded-lg border border-slate-200 text-center text-[13px] font-bold outline-none focus:border-primary"
                      />
                      <button
                        onClick={() => setQty(p, qty + 1)}
                        disabled={qty >= Number(p.stock)}
                        className="h-8 w-8 rounded-lg border border-slate-200 text-slate-600 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                      >
                        +
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {lines.length > 0 && (
          <div className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white/95 p-3 backdrop-blur">
            <div className="mx-auto flex max-w-[640px] items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-bold uppercase tracking-wider text-on-surface-variant">
                  {lines.length} item(s)
                </p>
                <p className="text-[16px] font-black text-on-surface">{money(orderTotal)}</p>
              </div>
              <button
                onClick={placeOrder}
                disabled={isPlacing}
                className="h-11 rounded-xl btn-primary-gradient px-5 text-[13.5px] font-bold text-white disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              >
                {isPlacing ? 'Creating…' : 'Place order'}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Step 1: pick a supplier ──
  return (
    <div className="space-y-3 pb-16 pt-1 text-left">
      <div>
        <h1 className="font-display text-[19px] font-black text-on-surface">Buy Stock</h1>
        <p className="text-[12.5px] font-medium text-on-surface-variant">
          Order wholesale from verified manufacturers, wholesalers and distributors. You pay them directly by UPI.
        </p>
      </div>

      {blockedCount > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2">
          <p className="text-[12px] font-semibold text-amber-800">
            {blockedCount} supplier{blockedCount === 1 ? '' : 's'} cannot accept orders yet — they have not added a
            UPI ID, so there is nowhere to send the payment.
          </p>
        </div>
      )}

      <input
        value={supplierQuery}
        onChange={(e) => setSupplierQuery(e.target.value)}
        placeholder="Search by name, ZeeBac ID or phone…"
        className="h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13.5px] font-semibold outline-none focus:border-primary"
      />

      {isLoadingSuppliers ? (
        <p className="py-10 text-center text-[13px] text-on-surface-variant">Loading suppliers…</p>
      ) : suppliers.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center">
          <span className="material-symbols-outlined text-[32px] text-slate-300">store</span>
          <p className="mt-1 text-[13px] font-semibold text-on-surface">No suppliers found</p>
        </div>
      ) : (
        <div className="space-y-2">
          {suppliers.filter((s) => String(s._id) !== String(currentUser?._id)).map((s) => {
            // Suppliers who cannot be paid are listed, not hidden: a buyer who
            // searched for them by name would otherwise think they had left
            // the platform, and it is the supplier who needs chasing.
            const blocked = s.canReceivePayment === false;
            return (
              <button
                key={s._id}
                onClick={() => !blocked && openSupplier(s)}
                disabled={blocked}
                className={`flex w-full items-center gap-3 rounded-2xl border p-3.5 text-left shadow-xs transition-all ${
                  blocked
                    ? 'border-amber-200 bg-amber-50/60 cursor-not-allowed'
                    : 'border-slate-100 bg-white hover:border-primary/30 active:scale-[0.99] cursor-pointer'
                }`}
              >
                <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${
                  blocked
                    ? 'border-amber-200 bg-amber-100 text-amber-700'
                    : 'border-indigo-100 bg-indigo-50 text-indigo-700'
                }`}>
                  <span className="material-symbols-outlined text-[22px]">
                    {blocked ? 'account_balance_wallet' : 'conveyor_belt'}
                  </span>
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-bold text-on-surface">{s.storeName || s.ownerName}</p>
                  <p className="text-[11.5px] font-semibold text-on-surface-variant">
                    {s.businessType} · {s.zeebacId}
                    {s.address?.city ? ` · ${s.address.city}` : ''}
                  </p>
                  {blocked && (
                    <p className="mt-1 inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-[10.5px] font-black uppercase tracking-wider text-amber-800">
                      <span className="material-symbols-outlined text-[13px]">error</span>
                      No {s.missingForTrade?.join(', ') || 'UPI ID'} — cannot accept orders
                    </p>
                  )}
                  {!blocked && s.upiVerified === false && (
                    <p className="mt-1 inline-flex items-center gap-1 text-[10.5px] font-bold text-amber-700">
                      <span className="material-symbols-outlined text-[13px]">info</span>
                      UPI ID not OTP-confirmed
                    </p>
                  )}
                </div>
                {!blocked && <span className="material-symbols-outlined text-[20px] text-slate-400">chevron_right</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
