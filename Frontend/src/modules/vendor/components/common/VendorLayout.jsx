import { useState, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import VendorSidebar from './VendorSidebar';
import VendorTopBar from './VendorTopBar';
import VendorBottomNav from './VendorBottomNav';
import { connectSocket, getSocket } from '../../../../services/socket';
import { startStoreOrderContinuousBell, stopStoreOrderContinuousBell } from '../../../../utils/voiceUtils';
import { OrderAPI } from '../../../../services/api';
import { toast } from 'react-hot-toast';
import useAuthStore from '../../../../store/useAuthStore';
import PullToRefresh from '../../../../components/common/PullToRefresh';
import UpiPaymentConfirm from '../../../../components/vendor/UpiPaymentConfirm';
import { isStoreUpiUnconfirmed } from '../../../../utils/orderBill';

/** True when two order payloads are the same order (human id or Mongo _id). */
const sameOrder = (a, b) => {
  if (!a || !b) return false;
  const ids = (o) => [o.orderId, o._id, o.id].filter(Boolean).map(String);
  const bs = ids(b);
  return ids(a).some((x) => bs.includes(x));
};

export default function VendorLayout({ children }) {
  const [isDesktopCollapsed, setIsDesktopCollapsed] = useState(false);
  const [incomingOrderAlert, setIncomingOrderAlert] = useState(null);
  const [selectedPrepMinutes, setSelectedPrepMinutes] = useState(15);
  const [isAcceptingOrder, setIsAcceptingOrder] = useState(false);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState('Kitchen too busy');
  const [isRejectingOrder, setIsRejectingOrder] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  // Mobile/app navigation drawer. The bottom bar only has room for 5 tabs, so
  // without this every other page (wallet, settlements, GST, POS, chat, …) was
  // unreachable below the lg breakpoint.
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);

  const location = useLocation();

  // Pages scroll inside <main>, not the window, so the app-wide ScrollToTop
  // never reached them: a new page opened at the old page's scroll position.
  // Jump (not smooth-scroll) to the top on every page change.
  const mainScrollRef = useRef(null);
  useEffect(() => {
    const el = mainScrollRef.current;
    if (el) el.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    window.scrollTo(0, 0);
  }, [location.pathname]);
  const navigate = useNavigate();

  // The vendor session drives every alert below: no token, no popup, no bell.
  const vendorToken = useAuthStore((s) => s.vendorToken);
  const vendorId = String(useAuthStore((s) => s.vendorUser?._id || s.vendorUser?.id) || '');

  // Which order last rang, so order:new and order:paid for the same order (and a
  // catch-up fetch for one already shown) don't restart the bell.
  const lastAlertedOrderIdRef = useRef(null);
  const incomingOrderAlertRef = useRef(null);
  useEffect(() => { incomingOrderAlertRef.current = incomingOrderAlert; }, [incomingOrderAlert]);

  const dismissIncomingAlert = () => {
    stopStoreOrderContinuousBell();
    incomingOrderAlertRef.current = null;
    setIncomingOrderAlert(null);
    setShowRejectModal(false);
  };

  // Same vendor order changed in this tab (order page, dashboard) → same thing.
  useEffect(() => {
    const onLocalUpdate = (e) => {
      const d = e.detail || {};
      if (String(d.status || d.orderStatus || '').toUpperCase() === 'PLACED') return;
      if (sameOrder(incomingOrderAlertRef.current, d)) dismissIncomingAlert();
    };
    window.addEventListener('vendor:order_updated', onLocalUpdate);
    return () => window.removeEventListener('vendor:order_updated', onLocalUpdate);
  }, []);

  // Navigating away always closes the drawer, including a tap on the page the
  // vendor is already on.
  useEffect(() => {
    setIsMobileNavOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!isMobileNavOpen) return undefined;
    const onKeyDown = (e) => { if (e.key === 'Escape') setIsMobileNavOpen(false); };
    document.addEventListener('keydown', onKeyDown);
    // Stop the page behind the drawer from scrolling with it.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [isMobileNavOpen]);

  // The incoming-order alert used to do a bare getSocket() once on mount. That
  // returns null whenever the socket has not been opened yet -- a cold load of
  // /vendor, a hard refresh, or any mount that beats the connect call -- and the
  // effect then returned without attaching a single listener, so the seller got
  // no popup and no bell for the rest of the session. Connect with the vendor's
  // own token first, and re-attach whenever that token changes.
  useEffect(() => {
    // No vendor signed in: make sure nothing is left ringing or on screen, and
    // attach nothing. Without this the previous session's socket kept its
    // listeners and a logged-out seller still got order popups and the bell.
    if (!vendorToken) {
      stopStoreOrderContinuousBell();
      setIncomingOrderAlert(null);
      setShowRejectModal(false);
      return undefined;
    }

    let socket;
    try {
      socket = connectSocket(vendorToken) || getSocket();
    } catch (err) {
      console.warn('Vendor order socket unavailable:', err?.message || err);
      return undefined;
    }
    if (!socket) return undefined;

    const handleGlobalNewOrder = (data) => {
      const order = data?.order || data;
      if (!order) return;

      // A socket that outlived a role switch can still deliver another store's
      // order. Only alert on orders that belong to the signed-in vendor.
      const orderVendorId = String(order.vendorId?._id || order.vendorId || '');
      if (vendorId && orderVendorId && orderVendorId !== vendorId) return;

      // Already accepted (or beyond) — nothing to accept or reject.
      const status = String(order.status || order.orderStatus || 'PLACED').toUpperCase();
      if (status && !['PLACED', 'CONFIRMED'].includes(status)) return;

      // Don't restart the bell for an order already on screen (order:new and
      // order:paid both fire for a prepaid order).
      const incomingId = String(order.orderId || order._id || '');
      if (incomingId && incomingId === String(lastAlertedOrderIdRef.current || '')) return;
      lastAlertedOrderIdRef.current = incomingId;

      // Start loud restaurant continuous bell chime
      setIsMuted(false);
      startStoreOrderContinuousBell({
        orderId: order.orderId,
        amount: order.finalPayableAmount || order.totalAmount,
        customerName: order.customerName,
      });

      // Set active incoming order modal
      setIncomingOrderAlert(order);
      setSelectedPrepMinutes(order.estimatedPrepTime || 15);
    };

    // The order on screen was accepted, rejected or cancelled somewhere else —
    // the order page, another device, the customer, admin or the system. Stop
    // the bell and take the popup down; there is nothing left to accept.
    const handleOrderMoved = (data) => {
      const status = String(data?.orderStatus || data?.status || (data?.cancelledBy || data?.reason ? 'CANCELLED' : '')).toUpperCase();
      if (status === 'PLACED') return;
      if (!sameOrder(incomingOrderAlertRef.current, data)) return;
      dismissIncomingAlert();
    };

    // Money confirmed. For the order on screen just show it as paid; an
    // order:paid without the order itself has nothing to put in a new popup.
    const handleOrderPaid = (data) => {
      if (sameOrder(incomingOrderAlertRef.current, data)) {
        setIncomingOrderAlert((prev) => (prev ? { ...prev, paymentStatus: 'PAID' } : prev));
      } else if (data?.order) {
        handleGlobalNewOrder(data);
      }
    };

    // "Not received": back to the customer. Forget it was alerted, so it rings
    // again when they send a corrected UTR.
    const handlePaymentNotReceived = (data) => {
      if (String(data?.orderId || '') === String(lastAlertedOrderIdRef.current || '')) lastAlertedOrderIdRef.current = null;
      if (sameOrder(incomingOrderAlertRef.current, data)) dismissIncomingAlert();
    };

    socket.on('order:new', handleGlobalNewOrder);
    socket.on('order:paid', handleOrderPaid);
    socket.on('order:payment_not_received', handlePaymentNotReceived);
    socket.on('order:status_update', handleOrderMoved);
    socket.on('order:status', handleOrderMoved);
    socket.on('order:cancelled', handleOrderMoved);

    return () => {
      socket.off('order:new', handleGlobalNewOrder);
      socket.off('order:paid', handleOrderPaid);
      socket.off('order:payment_not_received', handlePaymentNotReceived);
      socket.off('order:status_update', handleOrderMoved);
      socket.off('order:status', handleOrderMoved);
      socket.off('order:cancelled', handleOrderMoved);
      stopStoreOrderContinuousBell();
    };
  }, [vendorToken, vendorId]);

  // Catch-up for an order that arrived while the app was closed, killed or
  // simply not connected. The push notification tells the seller an order came
  // in; this makes the accept/reject card actually be there when they open the
  // app, instead of only for orders that arrive while it is already running.
  useEffect(() => {
    if (!vendorToken) return undefined;
    let cancelled = false;

    const pickUpPendingOrder = async () => {
      try {
        const res = await OrderAPI.getVendorOrders({ status: 'PLACED', limit: 20 });
        if (cancelled) return;
        const list = res?.data?.orders || res?.data || [];
        // An alert already up: keep it only while that order is still waiting.
        // A status change missed while offline or in the background would
        // otherwise leave the bell ringing for an order that is already done.
        if (incomingOrderAlertRef.current) {
          const stillWaiting = Array.isArray(list) && list.some((o) => sameOrder(incomingOrderAlertRef.current, o));
          if (!stillWaiting) dismissIncomingAlert();
          return;
        }
        const pending = Array.isArray(list) ? list[0] : null;
        if (!pending) return;
        const status = String(pending.status || pending.orderStatus || '').toUpperCase();
        if (status && status !== 'PLACED') return;
        const pendingId = String(pending.orderId || pending._id || '');
        if (pendingId && pendingId === String(lastAlertedOrderIdRef.current || '')) return;
        lastAlertedOrderIdRef.current = pendingId;
        setIsMuted(false);
        startStoreOrderContinuousBell({
          orderId: pending.orderId,
          amount: pending.finalPayableAmount || pending.totalAmount,
          customerName: pending.customerName,
        });
        setIncomingOrderAlert(pending);
        setSelectedPrepMinutes(pending.estimatedPrepTime || 15);
      } catch (err) {
        // A failed catch-up must never break the shell around every vendor page.
        console.warn('Pending order check failed:', err?.message || err);
      }
    };

    pickUpPendingOrder();
    // Coming back from the background is the other moment an order may have been
    // missed, so re-check then too.
    const onVisible = () => { if (!document.hidden) pickUpPendingOrder(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [vendorToken]);

  // Mute audio bell
  const handleMute = () => {
    stopStoreOrderContinuousBell();
    setIsMuted(true);
    toast('Audio alarm muted', { icon: '🔇' });
  };

  // Open the full order page for whichever order the alert is showing. The
  // detail route resolves either the human order id or the Mongo _id.
  const handleViewIncomingOrder = () => {
    if (!incomingOrderAlert) return;
    const targetId = incomingOrderAlert.orderId || incomingOrderAlert._id;
    if (!targetId) return;
    stopStoreOrderContinuousBell();
    setIncomingOrderAlert(null);
    setShowRejectModal(false);
    navigate(`/vendor/orders/${targetId}`, { state: { initialOrder: incomingOrderAlert } });
  };

  // Answered in the popup: paid → the Accept button takes over; not received →
  // nothing to accept until the customer sends a new UTR.
  const handleIncomingUpiAnswered = (updated) => {
    stopStoreOrderContinuousBell();
    if (updated.paymentStatus === 'PAID') {
      setIncomingOrderAlert((prev) => (prev ? { ...prev, paymentStatus: 'PAID' } : prev));
    } else {
      lastAlertedOrderIdRef.current = null;
      dismissIncomingAlert();
    }
  };

  // Accept Order with Preparation Time
  const handleAcceptIncomingOrder = async () => {
    if (!incomingOrderAlert || isAcceptingOrder) return;
    const targetId = incomingOrderAlert.orderId || incomingOrderAlert._id;

    setIsAcceptingOrder(true);
    stopStoreOrderContinuousBell();

    try {
      const res = await OrderAPI.updateOrderStatus(targetId, {
        status: 'PREPARING',
        estimatedPrepTime: selectedPrepMinutes,
      });

      if (res.success || res.data) {
        toast.success(`🎉 Order #${incomingOrderAlert.orderId} Accepted! Prep time: ~${selectedPrepMinutes} mins.`);
        setIncomingOrderAlert(null);
        setShowRejectModal(false);
        // Refresh page state if needed
        window.dispatchEvent(new CustomEvent('vendor:order_updated', { detail: { orderId: incomingOrderAlert.orderId, status: 'PREPARING' } }));
        // The seller's next step is always this order, so go there.
        if (targetId) navigate(`/vendor/orders/${targetId}`);
      } else {
        toast.error(res.message || 'Failed to accept order');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not accept order');
    } finally {
      setIsAcceptingOrder(false);
    }
  };

  // Reject Order with Reason
  const handleRejectIncomingOrder = async () => {
    if (!incomingOrderAlert || isRejectingOrder) return;
    const targetId = incomingOrderAlert.orderId || incomingOrderAlert._id;

    setIsRejectingOrder(true);
    stopStoreOrderContinuousBell();

    try {
      const res = await OrderAPI.updateOrderStatus(targetId, {
        status: 'CANCELLED',
        cancellationReason: rejectReason,
      });

      if (res.success || res.data) {
        toast('Order rejected & customer notified', { icon: 'ℹ️' });
        setIncomingOrderAlert(null);
        setShowRejectModal(false);
        window.dispatchEvent(new CustomEvent('vendor:order_updated', { detail: { orderId: incomingOrderAlert.orderId, status: 'CANCELLED' } }));
      } else {
        toast.error(res.message || 'Failed to reject order');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not reject order');
    } finally {
      setIsRejectingOrder(false);
    }
  };

  return (
    <div className="h-[100dvh] bg-[#f9f9ff] text-on-surface font-body-lg flex overflow-hidden print:block print:h-auto print:overflow-visible print:bg-white">
      {/* ─── FULLSCREEN INCOMING STORE ORDER MODAL (Zomato Merchant Partner Style) ─── */}
      {incomingOrderAlert && (
        <div className="fixed inset-0 z-[9999] bg-black/80 backdrop-blur-md flex flex-col justify-end sm:justify-center items-center p-0 sm:p-4 overflow-y-auto animate-in fade-in">
          <div className="w-full max-w-lg bg-white rounded-t-[32px] sm:rounded-[32px] shadow-2xl border border-purple-200 overflow-hidden flex flex-col max-h-[94vh] sm:max-h-[90vh] animate-in slide-in-from-bottom duration-300">
            {/* Top Flashing Alert Header */}
            <div className="bg-gradient-to-r from-purple-700 via-rose-600 to-purple-800 text-white px-5 py-3.5 flex items-center justify-between shrink-0 shadow-md">
              <div className="flex items-center gap-2.5">
                <span className="relative flex h-3.5 w-3.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-amber-400" />
                </span>
                <div>
                  <h3 className="font-display font-black text-sm uppercase tracking-wider text-white leading-tight">
                    NEW STORE ORDER RECEIVED!
                  </h3>
                  <p className="text-[11px] text-purple-200 font-semibold">
                    Order #{incomingOrderAlert.orderId} • {incomingOrderAlert.fulfillmentType === 'delivery' ? '🛵 Rider Delivery' : '🛍️ Store Pickup'}
                  </p>
                </div>
              </div>

              {/* Soundbox Mute Toggle */}
              <button
                type="button"
                onClick={handleMute}
                className={`px-3 py-1 rounded-full text-xs font-black transition-all cursor-pointer flex items-center gap-1 active:scale-95 ${
                  isMuted ? 'bg-white/20 text-white' : 'bg-amber-400 text-slate-950 shadow-md animate-pulse'
                }`}
                title="Mute Soundbox Bell"
              >
                <span>{isMuted ? '🔇 Muted' : '🔔 Mute Bell'}</span>
              </button>
            </div>

            {/* Body Info Area */}
            <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1 text-left hide-scrollbar">
              {/* Order Total & Customer Name */}
              <div className="bg-slate-50 rounded-2xl p-4 border border-slate-200/80 flex items-center justify-between gap-3">
                <div>
                  <span className="text-[11px] font-black uppercase text-slate-500 tracking-wider block">
                    Total Order Value
                  </span>
                  <span className="text-3xl sm:text-4xl font-display font-black text-purple-950">
                    ₹{incomingOrderAlert.finalPayableAmount || incomingOrderAlert.totalAmount || 0}
                  </span>
                  <span className="text-[11px] font-bold text-emerald-700 block mt-0.5">
                    {incomingOrderAlert.paymentStatus === 'PAID'
                      ? '🟢 Paid Online (Prepaid)'
                      : isStoreUpiUnconfirmed(incomingOrderAlert)
                      ? '🟡 UPI payment, please confirm'
                      : incomingOrderAlert.fulfillmentType === 'pickup'
                      ? '💵 Pay at Store'
                      : '💵 Cash on Delivery'}
                  </span>
                </div>

                <div className="text-right">
                  <span className="text-[11px] font-black uppercase text-slate-500 tracking-wider block">
                    Customer
                  </span>
                  <span className="font-display font-black text-slate-900 text-base block">
                    {incomingOrderAlert.customerName || 'Customer'}
                  </span>
                  {incomingOrderAlert.customerPhone && (
                    <a
                      href={`tel:${incomingOrderAlert.customerPhone}`}
                      className="text-xs font-bold text-purple-700 hover:underline flex items-center justify-end gap-0.5 mt-0.5"
                    >
                      <span className="material-symbols-outlined text-[14px]">call</span>
                      <span>{incomingOrderAlert.customerPhone}</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Delivery Address (if Delivery) */}
              {incomingOrderAlert.deliveryAddress && (
                <div className="p-3 bg-purple-50/60 rounded-xl border border-purple-100 text-xs">
                  <span className="text-[10px] font-black uppercase tracking-wider text-purple-800 block mb-0.5">
                    📍 Delivery Address:
                  </span>
                  <p className="text-slate-700 font-medium leading-relaxed">
                    {typeof incomingOrderAlert.deliveryAddress === 'string'
                      ? incomingOrderAlert.deliveryAddress
                      : `${incomingOrderAlert.deliveryAddress.houseNo || ''}, ${incomingOrderAlert.deliveryAddress.street || ''}, ${incomingOrderAlert.deliveryAddress.city || ''}`}
                  </p>
                </div>
              )}

              {/* Order Items List */}
              <div className="space-y-2">
                <span className="text-xs font-black uppercase tracking-wider text-slate-800 flex items-center gap-1">
                  <span className="material-symbols-outlined text-[16px] text-purple-700">receipt_long</span>
                  <span>Items Ordered ({incomingOrderAlert.items?.length || 1}):</span>
                </span>

                <div className="bg-slate-50 rounded-2xl p-3 border border-slate-200/80 divide-y divide-slate-200/60 text-xs">
                  {(incomingOrderAlert.items || []).map((item, idx) => (
                    <div key={idx} className="py-2 first:pt-0 last:pb-0 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="w-5 h-5 rounded-md bg-purple-100 text-purple-900 font-black text-[11px] flex items-center justify-center">
                          {item.quantity || 1}
                        </span>
                        <span className="font-bold text-slate-900">
                          {item.name || item.title || 'Product'}
                        </span>
                      </div>
                      <span className="font-mono font-bold text-slate-700">
                        ₹{item.price ? item.price * (item.quantity || 1) : 0}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Order Notes / Instructions (if any).
                  Delivery orders carry the customer's *delivery* instruction
                  here, which belongs to the rider -- see VendorOrderDetailPage.
                  Only a pickup note is the store's to read. */}
              {incomingOrderAlert.orderNotes
                && String(incomingOrderAlert.fulfillmentType || '').toLowerCase() !== 'delivery' && (
                <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 text-xs">
                  <span className="text-[10px] font-black uppercase tracking-wider text-amber-900 block mb-0.5">
                    📝 Cooking / Packing Instructions:
                  </span>
                  <p className="text-amber-950 font-semibold">
                    {incomingOrderAlert.orderNotes}
                  </p>
                </div>
              )}

              {isStoreUpiUnconfirmed(incomingOrderAlert) && (
                <UpiPaymentConfirm order={incomingOrderAlert} onUpdated={handleIncomingUpiAnswered} />
              )}

              {/* ── Preparation Time Selector ── */}
              {!isStoreUpiUnconfirmed(incomingOrderAlert) && (
              <div className="space-y-2 pt-2 border-t border-slate-100">
                <span className="text-xs font-black uppercase tracking-wider text-slate-900 flex items-center justify-between">
                  <span>How much time to prepare this order?</span>
                  <span className="text-purple-700 font-black">~{selectedPrepMinutes} mins</span>
                </span>

                <div className="grid grid-cols-5 gap-1.5">
                  {[10, 15, 20, 30, 45].map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      onClick={() => setSelectedPrepMinutes(mins)}
                      className={`py-2 px-1 rounded-xl text-xs font-black transition-all cursor-pointer ${
                        selectedPrepMinutes === mins
                          ? 'bg-purple-700 text-white shadow-md scale-105'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {mins}m
                    </button>
                  ))}
                </div>
              </div>
              )}

              {/* Rejection Reason Dropdown (if rejecting) */}
              {showRejectModal && (
                <div className="p-3.5 bg-rose-50 rounded-2xl border border-rose-200 space-y-2.5">
                  <span className="text-xs font-black text-rose-900 block">
                    Select Rejection Reason:
                  </span>
                  <select
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    className="w-full h-10 px-3 bg-white border border-rose-300 rounded-xl text-xs font-bold text-slate-900 focus:outline-none"
                  >
                    <option value="Kitchen too busy">Kitchen too busy</option>
                    <option value="Item out of stock">Item out of stock</option>
                    <option value="Store closing soon">Store closing soon</option>
                    <option value="Order capacity reached">Order capacity reached</option>
                  </select>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setShowRejectModal(false)}
                      className="flex-1 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-xs font-bold cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleRejectIncomingOrder}
                      disabled={isRejectingOrder}
                      className="flex-1 py-2 rounded-xl bg-rose-600 text-white text-xs font-bold hover:bg-rose-700 cursor-pointer shadow-sm"
                    >
                      {isRejectingOrder ? 'Rejecting...' : 'Confirm Reject'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Sticky Action Footer */}
            {!showRejectModal && (
              <div className="p-4 bg-white border-t border-slate-100 flex items-center gap-3 shrink-0 shadow-lg">
                <button
                  type="button"
                  onClick={() => setShowRejectModal(true)}
                  className="px-4 py-3.5 rounded-2xl bg-slate-100 hover:bg-rose-50 hover:text-rose-700 text-slate-700 text-xs font-black transition-all cursor-pointer active:scale-95"
                >
                  Reject ✕
                </button>

                <button
                  type="button"
                  onClick={handleViewIncomingOrder}
                  title="Open the full order page"
                  className="px-4 py-3.5 rounded-2xl bg-slate-100 hover:bg-purple-50 hover:text-purple-700 text-slate-700 text-xs font-black transition-all cursor-pointer active:scale-95 flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-[16px]">open_in_new</span>
                  <span>View</span>
                </button>

                {!isStoreUpiUnconfirmed(incomingOrderAlert) && (
                <button
                  type="button"
                  onClick={handleAcceptIncomingOrder}
                  disabled={isAcceptingOrder}
                  className="flex-1 py-3.5 rounded-2xl btn-primary-gradient text-white font-display font-black text-sm shadow-xl shadow-purple-600/30 transition-all cursor-pointer active:scale-95 flex items-center justify-center gap-2"
                >
                  <span className="material-symbols-outlined text-[18px]">timer</span>
                  <span>
                    {isAcceptingOrder ? 'Accepting Order...' : `Accept & Prepare (~${selectedPrepMinutes}m)`}
                  </span>
                </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Mobile / app navigation drawer (below lg, where there is no sidebar).
          Reuses the same VendorSidebar as desktop, so the two never drift
          apart as pages are added. */}
      <div
        className={`lg:hidden print:hidden fixed inset-0 z-[60] ${isMobileNavOpen ? '' : 'pointer-events-none'}`}
        aria-hidden={!isMobileNavOpen}
      >
        <div
          onClick={() => setIsMobileNavOpen(false)}
          className={`absolute inset-0 bg-slate-900/40 backdrop-blur-[2px] transition-opacity duration-300 ${
            isMobileNavOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Vendor menu"
          className={`absolute inset-y-0 left-0 w-[82vw] max-w-[300px] bg-white shadow-2xl transition-transform duration-300 ease-out ${
            isMobileNavOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <VendorSidebar onClose={() => setIsMobileNavOpen(false)} />
        </div>
      </div>

      {/* Desktop Sidebar (from 1024px; phones & tablets use the bottom nav) */}
      <div className={`hidden lg:block print:!hidden flex-shrink-0 transition-all duration-300 relative z-20 ${isDesktopCollapsed ? 'w-[88px]' : 'w-[260px]'}`}>
        <VendorSidebar 
          isCollapsed={isDesktopCollapsed} 
          onToggleCollapse={() => setIsDesktopCollapsed(!isDesktopCollapsed)} 
        />
      </div>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden relative z-10 lg:mesh-gradient print:block print:overflow-visible">
        {/* Top Bar — fixed at top across all vendor pages on mobile, tablet & desktop */}
        <div className="print:hidden shrink-0 relative z-30">
          <VendorTopBar onOpenMenu={() => setIsMobileNavOpen(true)} />
        </div>

        {/* Page Content */}
        {/* Pull down at the top of any page to reload (no reload button in the app) */}
        <PullToRefresh scrollRef={mainScrollRef} />
        <main ref={mainScrollRef} className="flex-1 overflow-y-auto scroll-smooth bg-[#f8f9fc] print:overflow-visible print:bg-white">
          <div className="w-full max-w-full sm:max-w-none lg:max-w-7xl 2xl:max-w-[1600px] mx-auto px-3 sm:px-4 md:px-6 lg:px-8 py-3 sm:py-4 md:py-6 lg:py-8 pb-28 lg:pb-8 space-y-4 md:space-y-6 print:p-0 print:max-w-none">
            {children}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <VendorBottomNav />
    </div>
  );
}
