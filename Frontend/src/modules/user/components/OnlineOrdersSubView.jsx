import { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { OrderAPI, UserAPI } from '../../../services/api';
import useCartStore from '../../../store/useCartStore';
import CancelOrderDialog, { mayShowCancel } from './CancelOrderDialog';
import RateProductsModal from './RateProductsModal';
import {
  getReturnStatusMeta,
  isOrderOnReturn,
  shouldShowReturnStatusOnOrderCard,
} from '../../../utils/returnStatus';

const UNPAID_METHODS = ['ONLINE', 'RAZORPAY', 'UPI', 'UPI_INTENT'];

// True while an order is still waiting for the payment that places it. Until
// then the store has not received it, so it is not a real order.
const isAwaitingPayment = (order) =>
  UNPAID_METHODS.includes(order?.paymentMethod) &&
  order?.paymentStatus !== 'PAID' &&
  !isWaitingForStoreToConfirm(order) &&
  !['DELIVERED', 'CANCELLED'].includes(order?.orderStatus);
import { getOrderCashback, getOrderStore, isWaitingForStoreToConfirm } from '../../../utils/orderBill';
import { getSocket } from '../../../services/socket';
import {
  playNotificationChime,
  playOrderOutForDeliveryChime,
  playOrderDeliveredChime,
} from '../../../utils/voiceUtils';
import LiveOrderTrackingModal from '../../../components/common/LiveOrderTrackingModal';

const FEEDBACK_TAG_ICONS = {
  'Fast Preparation': 'bolt',
  'Fresh & Quality Food': 'eco',
  'Neat Packaging': 'inventory_2',
  'Value for Money': 'sell',
  'Polite Store Team': 'favorite',
  'On-time Delivery': 'schedule',
  'Polite & Professional': 'handshake',
  'Contactless Handover': 'two_wheeler',
  'Handled with Care': 'verified_user',
  'Quick Route Navigation': 'near_me',
};

export default function OnlineOrdersSubView({ onBack, t = (k, d) => d || k }) {
  const navigate = useNavigate();

  const [orders, setOrders] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('all'); // 'all' | 'active' | 'delivered' | 'pickup' | 'cancelled'
  const [searchQuery, setSearchQuery] = useState('');
  const [trackingOrder, setTrackingOrder] = useState(null);
  // The order whose cancel dialog is open, or null. The dialog itself loads the
  // preview and performs the cancellation — see CancelOrderDialog.
  const [cancelOrderTarget, setCancelOrderTarget] = useState(null);

  // orderId whose products are being rated, or null.
  const [rateProductsOrderId, setRateProductsOrderId] = useState(null);

  // Feedback Modal State
  const [feedbackModal, setFeedbackModal] = useState({
    isOpen: false,
    order: null,
    target: 'vendor', // 'vendor' | 'rider'
  });
  const [feedbackRating, setFeedbackRating] = useState(5);
  const [feedbackHoverRating, setFeedbackHoverRating] = useState(0);
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackTags, setFeedbackTags] = useState([]);
  const [isSubmittingFeedback, setIsSubmittingFeedback] = useState(false);
  const [feedbackSuccessMsg, setFeedbackSuccessMsg] = useState(null);

  // Open feedback dialog
  const handleOpenFeedback = (order, target) => {
    const existing = target === 'vendor' ? order.vendorFeedback : order.riderFeedback;
    setFeedbackModal({ isOpen: true, order, target });
    setFeedbackRating(existing?.rating || 5);
    setFeedbackHoverRating(0);
    setFeedbackComment(existing?.comment || '');
    setFeedbackTags(existing?.tags || []);
    setFeedbackSuccessMsg(null);
  };

  // Toggle tag in feedback
  const handleToggleTag = (tag) => {
    setFeedbackTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  };

  // Submit Feedback
  const handleSubmitFeedback = async () => {
    if (!feedbackModal.order) return;
    setIsSubmittingFeedback(true);
    try {
      const orderIdentifier = feedbackModal.order.orderId || feedbackModal.order._id;
      const res = await OrderAPI.submitOrderFeedback(orderIdentifier, {
        target: feedbackModal.target,
        rating: feedbackRating,
        comment: feedbackComment,
        tags: feedbackTags,
      });

      if (res.success) {
        setOrders((prev) =>
          prev.map((o) => {
            if (o.orderId === feedbackModal.order.orderId || o._id === feedbackModal.order._id) {
              if (feedbackModal.target === 'vendor') {
                return {
                  ...o,
                  vendorFeedback: {
                    rating: feedbackRating,
                    comment: feedbackComment,
                    tags: feedbackTags,
                    ratedAt: new Date().toISOString(),
                  },
                };
              } else {
                return {
                  ...o,
                  riderFeedback: {
                    rating: feedbackRating,
                    comment: feedbackComment,
                    tags: feedbackTags,
                    ratedAt: new Date().toISOString(),
                  },
                };
              }
            }
            return o;
          })
        );

        setFeedbackSuccessMsg(
          feedbackModal.target === 'vendor'
            ? 'Thank you! Store review submitted successfully.'
            : 'Thank you! Delivery partner rating submitted.'
        );
        setTimeout(() => {
          setFeedbackModal({ isOpen: false, order: null, target: 'vendor' });
          setFeedbackSuccessMsg(null);
        }, 1400);
      }
    } catch (err) {
      console.error('Failed to submit order feedback', err);
    } finally {
      setIsSubmittingFeedback(false);
    }
  };

  // 1. Fetch Customer's Orders
  const fetchOrders = async () => {
    setIsLoading(true);
    try {
      const res = await OrderAPI.getMyOrders({ limit: 50 });
      if (res.success && Array.isArray(res.data)) {
        setOrders(res.data);
      }
    } catch (err) {
      console.error('Failed to load customer orders', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchOrders();
  }, []);

  // 2. Real-Time Socket Updates
  useEffect(() => {
    let socket;
    try {
      socket = getSocket();
      if (socket) {
        const handleStatusUpdate = (data) => {
          if (!data?.orderId) return;
          const updatedStatus = data.orderStatus;

          setOrders((prev) =>
            prev.map((o) => {
              if (o.orderId === data.orderId || o._id === data.orderId) {
                const nextOrder = {
                  ...o,
                  orderStatus: updatedStatus || o.orderStatus,
                  riderDetails: {
                    ...o.riderDetails,
                    ...(data.riderDetails || {}),
                    name: data.riderName || o.riderDetails?.name,
                    phone: data.riderPhone || o.riderDetails?.phone,
                    vehicleNo: data.vehicleNo || o.riderDetails?.vehicleNo,
                    deliveryOtp: data.deliveryOtp || o.riderDetails?.deliveryOtp,
                    currentLocation: data.currentLocation || o.riderDetails?.currentLocation,
                  },
                };
                return nextOrder;
              }
              return o;
            })
          );

          setTrackingOrder((prev) => {
            if (prev && (prev.orderId === data.orderId || prev._id === data.orderId)) {
              return {
                ...prev,
                orderStatus: updatedStatus || prev.orderStatus,
                riderDetails: {
                  ...prev.riderDetails,
                  ...(data.riderDetails || {}),
                  name: data.riderName || prev.riderDetails?.name,
                  phone: data.riderPhone || prev.riderDetails?.phone,
                  vehicleNo: data.vehicleNo || prev.riderDetails?.vehicleNo,
                  deliveryOtp: data.deliveryOtp || prev.riderDetails?.deliveryOtp,
                },
              };
            }
            return prev;
          });

          if (updatedStatus === 'OUT_FOR_DELIVERY') {
            playOrderOutForDeliveryChime({ riderName: data.riderName });
          } else if (updatedStatus === 'DELIVERED') {
            playOrderDeliveredChime();
          } else if (updatedStatus === 'ARRIVED_AT_PICKUP' || updatedStatus === 'ARRIVED_AT_CUSTOMER') {
            playNotificationChime('incoming');
          }
        };

        const handleLocationUpdate = (data) => {
          if (!data?.orderId && !data?.latitude) return;
          setTrackingOrder((prev) => {
            if (prev && (prev.orderId === data.orderId || prev._id === data.orderId || !data.orderId)) {
              return {
                ...prev,
                riderDetails: {
                  ...prev.riderDetails,
                  currentLocation: {
                    latitude: Number(data.latitude),
                    longitude: Number(data.longitude),
                    heading: Number(data.heading || 0),
                    speed: Number(data.speed || 0),
                    updatedAt: new Date(),
                  },
                },
              };
            }
            return prev;
          });
        };

        const handleRiderAssigned = (data) => {
          if (!data?.orderId) return;
          handleStatusUpdate({ ...data, orderStatus: 'RIDER_ASSIGNED' });
        };

        const handleOrderDelivered = (data) => {
          if (!data?.orderId) return;
          handleStatusUpdate({ ...data, orderStatus: 'DELIVERED', paymentStatus: 'PAID', cashbackSettled: true });
        };

        const handleOrderCancelled = (data) => {
          if (!data?.orderId) return;
          setOrders((prev) =>
            prev.map((o) =>
              o.orderId === data.orderId
                ? {
                    ...o,
                    orderStatus: 'CANCELLED',
                    cancellationReason: data.reason || 'Cancelled by store',
                  }
                : o
            )
          );
        };

        socket.on('order:status_update', handleStatusUpdate);
        socket.on('order:rider_assigned', handleRiderAssigned);
        socket.on('order:out_for_delivery', handleStatusUpdate);
        socket.on('delivery:location_update', handleLocationUpdate);
        socket.on('order:delivered', handleOrderDelivered);
        socket.on('order:cancelled', handleOrderCancelled);

        return () => {
          socket.off('order:status_update', handleStatusUpdate);
          socket.off('order:rider_assigned', handleRiderAssigned);
          socket.off('order:out_for_delivery', handleStatusUpdate);
          socket.off('delivery:location_update', handleLocationUpdate);
          socket.off('order:delivered', handleOrderDelivered);
          socket.off('order:cancelled', handleOrderCancelled);
        };
      }
    } catch (_) {}
  }, []);

  // Format Date and Time
  const formatDateTime = (val) => {
    if (!val) return '';
    try {
      const d = new Date(val);
      if (isNaN(d.getTime())) return String(val);
      return d.toLocaleString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return String(val);
    }
  };

  // Reorder Items
  // Each old line is matched to the store's live catalogue before it goes in
  // the basket: price, option and stock come from today's product, never from
  // the old order. Out-of-stock, hidden and removed items are left out and the
  // customer is told which.
  const [reorderNotice, setReorderNotice] = useState(null); // { added, skipped: [{ name, reason }] }
  const [reorderingId, setReorderingId] = useState(null);

  const handleReorder = async (order) => {
    if (!order.items || order.items.length === 0 || reorderingId) return;

    const reorderVendor = {
      _id: typeof order.vendorId === 'object' ? order.vendorId?._id : order.vendorId,
      zeebacId: order.vendorZeebacId,
      storeName: order.storeName,
      cashbackRate: order.cashbackRate,
    };
    if (!reorderVendor._id && !reorderVendor.zeebacId) {
      setReorderNotice({ added: 0, skipped: [], error: 'We could not identify the store for this order, so it cannot be reordered.' });
      return;
    }

    setReorderingId(order._id || order.orderId);
    let live = [];
    try {
      const res = await UserAPI.getVendorProducts(reorderVendor._id || reorderVendor.zeebacId);
      live = Array.isArray(res?.data) ? res.data : [];
    } catch {
      setReorderingId(null);
      setReorderNotice({ added: 0, skipped: [], error: 'Could not check what the store has in stock. Please try again.' });
      return;
    }
    const byId = new Map(live.map((p) => [String(p._id), p]));

    const { addItem } = useCartStore.getState();
    const skipped = [];
    let added = 0;

    for (const item of order.items) {
      const prodId = String((typeof item.productId === 'object' ? item.productId?._id : item.productId) || item._id || '');
      const label = item.variant ? `${item.name} — ${item.variant}` : item.name;
      const product = byId.get(prodId);
      if (!product || product.isActive === false) {
        skipped.push({ name: label, reason: 'no longer sold by this store' });
        continue;
      }

      const options = (product.variants || []).filter((v) => v && v.isActive !== false);
      let option = null;
      if (options.length) {
        option =
          options.find((v) => item.variantId && String(v._id) === String(item.variantId)) ||
          options.find((v) => item.variant && String(v.label).toLowerCase() === String(item.variant).toLowerCase()) ||
          null;
        if (!option) {
          skipped.push({ name: label, reason: 'this option is no longer available' });
          continue;
        }
      }

      const stock = Number(option ? option.stock : product.stock) || 0;
      if (stock <= 0) {
        skipped.push({ name: label, reason: 'out of stock' });
        continue;
      }

      const wanted = Math.max(1, Number(item.quantity) || 1);
      const qty = Math.min(wanted, stock);
      let lineAdded = 0;
      for (let i = 0; i < qty; i += 1) {
        const r = addItem(product, reorderVendor, option);
        if (r && r.ok === false) break;
        lineAdded += 1;
      }
      if (lineAdded > 0) added += 1;
      if (lineAdded === 0) skipped.push({ name: label, reason: 'out of stock' });
      else if (lineAdded < wanted) skipped.push({ name: label, reason: `only ${lineAdded} of ${wanted} available, added ${lineAdded}` });
    }

    setReorderingId(null);
    if (added > 0 && skipped.length === 0) {
      navigate('/cart');
      return;
    }
    setReorderNotice({ added, skipped });
  };

  // Filtered Orders
  const filteredOrders = useMemo(() => {
    return orders.filter((o) => {
      // 0. An order whose payment never completed was never placed: the store
      //    never received it. It is not shown here at all — the home screen
      //    carries it as "Payment Pending" until it is paid or expires.
      if (isAwaitingPayment(o)) return false;

      // 1. Tab filter
      const hasActiveReturn = isOrderOnReturn(o);
      const isDelivered = o.orderStatus === 'DELIVERED';
      const isCancelled = o.orderStatus === 'CANCELLED';
      const isActive = (!isDelivered && !isCancelled) || hasActiveReturn;
      const isPickup = o.fulfillmentType === 'pickup';

      if (activeTab === 'active' && !isActive) return false;
      if (activeTab === 'delivered' && !isDelivered) return false;
      if (activeTab === 'pickup' && !isPickup) return false;
      if (activeTab === 'cancelled' && !isCancelled) return false;

      // 2. Search query filter
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesStore = o.storeName?.toLowerCase().includes(q);
        const matchesId = o.orderId?.toLowerCase().includes(q);
        const matchesItem = o.items?.some((it) => it.name?.toLowerCase().includes(q));
        if (!matchesStore && !matchesId && !matchesItem) return false;
      }

      return true;
    });
  }, [orders, activeTab, searchQuery]);

  // Active Orders count badge — unpaid checkouts are not orders, so they are
  // not counted here either.
  const activeCount = useMemo(() => {
    return orders.filter(
      (o) =>
        (!['DELIVERED', 'CANCELLED'].includes(o.orderStatus) || isOrderOnReturn(o)) &&
        !isAwaitingPayment(o)
    ).length;
  }, [orders]);

  // Format concise single-line items summary for compact order cards
  const formatItemsSummary = (items = []) => {
    if (!items.length) return 'Order items';
    const shown = items.slice(0, 2).map((it) => `${it.quantity}× ${it.name}`);
    const rest = items.length - shown.length;
    return rest > 0 ? `${shown.join(', ')} +${rest} more` : shown.join(', ');
  };

  return (
    <div className="mesh-gradient text-slate-900 min-h-screen flex flex-col font-body-lg pb-32">
      {/* ── Top Bar ── */}
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-md px-4 py-3 border-b border-slate-200/80 shadow-xs flex items-center justify-between">
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              if (onBack) onBack();
              else navigate(-1);
            }}
            className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-700 cursor-pointer transition-colors"
          >
            <span className="material-symbols-outlined text-[22px]">arrow_back</span>
          </button>
          <div>
            <h1 className="font-display font-black text-[16.5px] text-slate-900 leading-tight">
              {t('My Online Orders & Deliveries', 'My Online Orders & Deliveries')}
            </h1>
            <p className="text-[10.5px] text-slate-500 font-medium">
              {orders.length} {orders.length === 1 ? 'order placed' : 'orders placed'} • Live rider tracking
            </p>
          </div>
        </div>

        <button
          onClick={fetchOrders}
          className="w-8 h-8 rounded-full hover:bg-purple-50 text-purple-700 flex items-center justify-center cursor-pointer transition-all active:scale-95"
          title="Refresh Orders"
        >
          <span className={`material-symbols-outlined text-[20px] ${isLoading ? 'animate-spin' : ''}`}>
            refresh
          </span>
        </button>
      </header>

      {/* ── Main Container ── */}
      <main className="flex-1 app-container px-3 sm:px-4 py-4 space-y-3.5">
        {/* Search + Filters (single row on desktop) */}
        <div className="space-y-3.5 lg:space-y-0 lg:flex lg:items-center lg:gap-4">
        {/* Search Bar */}
        <div className="relative lg:w-[380px] lg:shrink-0">
          <span className="material-symbols-outlined absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">
            search
          </span>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by store, product, or order ID..."
            className="w-full h-10 pl-10 pr-4 bg-white border border-slate-200 rounded-2xl text-[12.5px] text-slate-800 placeholder-slate-400 focus:border-purple-600 focus:ring-1 focus:ring-purple-600 outline-none shadow-2xs"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
            >
              <span className="material-symbols-outlined text-[16px]">close</span>
            </button>
          )}
        </div>

        {/* Filter Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto hide-scrollbar py-1 lg:flex-1 lg:min-w-0">
          {[
            { id: 'all', label: 'All Orders', icon: 'receipt_long' },
            { id: 'active', label: 'Active', icon: 'two_wheeler', count: activeCount },
            { id: 'delivered', label: 'Delivered', icon: 'check_circle' },
            { id: 'pickup', label: 'Counter Pickup', icon: 'storefront' },
            { id: 'cancelled', label: 'Cancelled', icon: 'cancel' },
          ].map((tab) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-xl text-[11px] font-black whitespace-nowrap transition-all cursor-pointer flex items-center gap-1.5 ${
                  isSelected
                    ? 'bg-purple-600 text-white shadow-xs'
                    : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {tab.icon && <span className="material-symbols-outlined text-[15px]">{tab.icon}</span>}
                <span>{tab.label}</span>
                {tab.count !== undefined && tab.count > 0 && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[9px] font-black ${
                      isSelected ? 'bg-white text-purple-700' : 'bg-purple-100 text-purple-800'
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        </div>

        {/* Loading Skeleton */}
        {isLoading && (
          <div className="space-y-3 md:space-y-0 md:grid md:grid-cols-2 md:gap-3 pt-2">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="bg-white rounded-3xl p-4 border border-slate-100 shadow-2xs animate-pulse space-y-3">
                <div className="flex justify-between items-center">
                  <div className="h-4 bg-slate-200 rounded-md w-32" />
                  <div className="h-4 bg-slate-200 rounded-md w-20" />
                </div>
                <div className="h-10 bg-slate-100 rounded-xl" />
                <div className="flex justify-between items-center pt-2">
                  <div className="h-4 bg-slate-200 rounded-md w-24" />
                  <div className="h-4 bg-slate-200 rounded-md w-16" />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Empty State */}
        {!isLoading && filteredOrders.length === 0 && (
          <div className="bg-white rounded-3xl p-8 md:p-12 border border-slate-100 shadow-sm text-center space-y-4 my-6 md:max-w-xl md:mx-auto">
            <div className="w-20 h-20 rounded-full bg-purple-50 text-purple-700 mx-auto flex items-center justify-center">
              <span className="material-symbols-outlined text-[40px]">local_shipping</span>
            </div>
            <div className="space-y-1">
              <h3 className="font-display font-black text-base text-slate-900">
                {searchQuery ? 'No matching orders found' : 'No online orders yet'}
              </h3>
              <p className="text-xs text-slate-500 max-w-xs mx-auto">
                {searchQuery
                  ? 'Try searching with a different store name or product.'
                  : 'Order groceries, food, or products from verified Zeebac stores and track delivery here!'}
              </p>
            </div>
            <button
              onClick={() => navigate('/explore')}
              className="btn-primary-gradient text-white px-5 py-2.5 rounded-xl font-bold text-xs flex items-center gap-1.5 mx-auto shadow-md shadow-primary/20 cursor-pointer active:scale-95 transition-all"
            >
              <span className="material-symbols-outlined text-[16px]">storefront</span>
              <span>Explore Partner Stores</span>
            </button>
          </div>
        )}

        {/* ─── LIVE ACTIVE DELIVERY BANNER ─── */}
        {orders.find((o) => ['RIDER_ASSIGNED', 'ARRIVED_AT_PICKUP', 'OUT_FOR_DELIVERY', 'ARRIVED_AT_CUSTOMER'].includes(o.orderStatus)) && (() => {
          const activeOrder = orders.find((o) => ['RIDER_ASSIGNED', 'ARRIVED_AT_PICKUP', 'OUT_FOR_DELIVERY', 'ARRIVED_AT_CUSTOMER'].includes(o.orderStatus));
          return (
            <div
              onClick={() => setTrackingOrder(activeOrder)}
              className="bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 text-white px-3.5 py-2.5 rounded-2xl shadow-md shadow-emerald-900/15 cursor-pointer hover:shadow-lg transition-all flex items-center justify-between gap-2.5 animate-reveal"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-white/20 backdrop-blur-md flex items-center justify-center shrink-0 border border-white/20">
                  <span className="material-symbols-outlined text-[22px] text-white">two_wheeler</span>
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-display font-black text-[13.5px] leading-tight truncate">
                      Order is on the way!
                    </span>
                    <span className="w-2 h-2 rounded-full bg-emerald-300 animate-ping shrink-0"></span>
                  </div>
                  <p className="text-[11px] text-emerald-50 truncate font-medium">
                    {activeOrder.vendorId?.storeName || activeOrder.storeName || 'Store'} • Tap for live GPS map
                  </p>
                </div>
              </div>

              <div className="px-3 py-1.5 bg-white text-emerald-800 rounded-xl font-black text-[11px] shrink-0 flex items-center gap-1 shadow-xs active:scale-95 transition-all">
                <span>Track Live</span>
                <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
              </div>
            </div>
          );
        })()}

        {/* Orders List (Compact Clickable Cards) */}
        {!isLoading && filteredOrders.length > 0 && (
          <div className="space-y-2.5 md:space-y-0 md:grid md:grid-cols-2 md:gap-3 md:items-start">
            {filteredOrders.map((order) => {
              const isDelivered = order.orderStatus === 'DELIVERED';
              const isCancelled = order.orderStatus === 'CANCELLED';
              const hasActiveReturn = isOrderOnReturn(order);
              const showReturnStatus = shouldShowReturnStatusOnOrderCard(order.returnSummary);
              const isActive = (!isDelivered && !isCancelled) || hasActiveReturn;
              const isPickup = order.fulfillmentType === 'pickup';
              const isScheduled = order.deliverySchedule?.deliveryType === 'SCHEDULED';

              let statusBadgeClass = 'bg-slate-100 text-slate-700 border-slate-200';
              let statusIcon = 'schedule';
              let statusText = order.orderStatus;

              if (order.orderStatus === 'PLACED') {
                statusBadgeClass = 'bg-amber-50 text-amber-800 border-amber-200';
                statusIcon = 'hourglass_top';
                statusText = isWaitingForStoreToConfirm(order) ? 'Store Checking Payment' : 'Waiting for Store';
              } else if (order.orderStatus === 'CONFIRMED' || order.orderStatus === 'PREPARING') {
                statusBadgeClass = 'bg-purple-50 text-purple-800 border-purple-200';
                statusIcon = 'soup_kitchen';
                statusText = 'Preparing';
              } else if (order.orderStatus === 'READY_FOR_PICKUP') {
                statusBadgeClass = 'bg-indigo-50 text-indigo-800 border-indigo-200';
                statusIcon = 'inventory_2';
                statusText = isPickup ? 'Ready at Counter' : 'Ready for Pickup';
              } else if (order.orderStatus === 'RIDER_ASSIGNED' || order.orderStatus === 'ARRIVED_AT_PICKUP') {
                statusBadgeClass = 'bg-blue-50 text-blue-800 border-blue-200';
                statusIcon = 'two_wheeler';
                statusText = 'Rider Assigned';
              } else if (order.orderStatus === 'OUT_FOR_DELIVERY' || order.orderStatus === 'PICKED_UP' || order.orderStatus === 'ARRIVED_AT_CUSTOMER') {
                statusBadgeClass = 'bg-emerald-50 text-emerald-800 border-emerald-300';
                statusIcon = 'electric_moped';
                statusText = 'Out for Delivery';
              } else if (isDelivered && showReturnStatus) {
                const returnMeta = getReturnStatusMeta(order.returnSummary?.lastStatus);
                statusBadgeClass = returnMeta.badgeClass;
                statusIcon = returnMeta.icon;
                statusText = returnMeta.shortLabel;
              } else if (isDelivered) {
                statusBadgeClass = 'bg-emerald-50 text-emerald-800 border-emerald-200';
                statusIcon = 'verified';
                statusText = 'Delivered';
              } else if (isCancelled) {
                statusBadgeClass = 'bg-rose-50 text-rose-700 border-rose-200';
                statusIcon = 'cancel';
                statusText = 'Cancelled';
              }

              return (
                <div
                  key={order.orderId || order._id}
                  onClick={() => navigate(`/orders/${order.orderId}`)}
                  className={`group bg-white rounded-2xl border transition-all cursor-pointer overflow-hidden hover:shadow-md active:scale-[0.995] ${
                    isActive
                      ? 'border-purple-200/90 ring-1 ring-purple-100/70 shadow-xs'
                      : 'border-slate-200/80 hover:border-purple-200 shadow-2xs'
                  }`}
                >
                  {/* Top Summary */}
                  <div className="px-3.5 pt-3 pb-2.5 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <h3 className="font-display font-black text-[14px] text-slate-900 truncate group-hover:text-purple-700 transition-colors">
                          {getOrderStore(order).name}
                        </h3>
                        <p className="text-[10.5px] text-slate-400 font-medium truncate mt-0.5">
                          #{order.orderId} • {formatDateTime(order.createdAt)}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <div className="text-right">
                          <span className="font-display font-black text-[14.5px] text-slate-900 block leading-tight">
                            ₹{order.finalPayableAmount ?? order.totalAmount}
                          </span>
                          {getOrderCashback(order) > 0 && (
                            <span className="text-[9.5px] font-black text-purple-700 bg-purple-50 px-1.5 py-0.2 rounded inline-block">
                              +{getOrderCashback(order)} Pts
                            </span>
                          )}
                        </div>
                        <span className="material-symbols-outlined text-[18px] text-slate-400 group-hover:text-purple-600 group-hover:translate-x-0.5 transition-all">
                          chevron_right
                        </span>
                      </div>
                    </div>

                    {/* Items 1-line preview with photo, variant & SKU */}
                    <div className="flex items-center gap-2.5">
                      {order.items?.[0]?.image ? (
                        <img
                          src={order.items[0].image}
                          alt={order.items[0].name}
                          className="w-10 h-10 rounded-xl object-cover border border-slate-200/80 shrink-0 bg-slate-50"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-600 border border-purple-100 flex items-center justify-center shrink-0">
                          <span className="material-symbols-outlined text-[18px]">shopping_bag</span>
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="text-[11.5px] text-slate-700 font-semibold truncate">
                          {formatItemsSummary(order.items)}
                        </p>
                        {(order.items?.[0]?.variant || order.items?.[0]?.sku) && (
                          <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                            {order.items[0].variant && (
                              <span className="text-[9.5px] font-bold bg-slate-100 text-slate-700 px-1.5 py-0.2 rounded">
                                {order.items[0].variant}
                              </span>
                            )}
                            {order.items[0].sku && (
                              <span className="text-[9.5px] font-mono font-bold bg-purple-50 text-purple-700 px-1.5 py-0.2 rounded">
                                SKU: {order.items[0].sku}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Compact Status & Metadata Pills */}
                    <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10.5px] font-bold border ${statusBadgeClass}`}>
                        <span className="material-symbols-outlined text-[13px]">{statusIcon}</span>
                        <span>{statusText}</span>
                      </span>

                      <span className="text-[10px] font-semibold text-slate-500 bg-slate-50 border border-slate-200/70 px-1.5 py-0.5 rounded-md">
                        {isPickup ? 'Pickup' : 'Delivery'} • {order.paymentMethod}
                      </span>

                      {/* Rider name, phone and the handover OTP deliberately live on the
                          order's own tracking page: repeating them here duplicated the
                          status pill and made every card a wall of tags. */}

                      {isScheduled && (
                        <span className="text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200 px-1.5 py-0.5 rounded-md">
                          <span className="material-symbols-outlined text-[13px] align-middle">calendar_month</span> {order.deliverySchedule?.scheduledDate || 'Scheduled'}
                        </span>
                      )}
                    </div>
                  </div>

                  {isDelivered && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRateProductsOrderId(order.orderId);
                      }}
                      className="w-full px-3 py-2 bg-amber-50/70 hover:bg-amber-50 border-t border-amber-100 text-amber-900 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-amber-500 text-[15px]" style={{ fontVariationSettings: "'FILL' 1" }}>star</span>
                      <span>Rate the products you received</span>
                      <span className="material-symbols-outlined text-[15px] ml-auto">chevron_right</span>
                    </button>
                  )}

                  {/* Compact Footer Actions
                      Kept deliberately thin: this list is a summary. Live map, rider
                      details, the handover OTP, the tax invoice and the return flow all
                      belong to the order's own tracking page, reached by tapping the card. */}
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="px-3 py-2 bg-slate-50/80 border-t border-slate-100 flex items-center justify-between gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => navigate(`/orders/${order.orderId}`)}
                      className="text-[11px] font-bold text-purple-700 hover:underline flex items-center gap-0.5 cursor-pointer min-w-0"
                    >
                      <span className="truncate">
                        {hasActiveReturn
                          ? 'Track Return'
                          : !isDelivered && !isCancelled
                          ? 'Track Order'
                          : 'View Details'}
                      </span>
                      <span className="material-symbols-outlined text-[14px] shrink-0">arrow_forward</span>
                    </button>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {mayShowCancel(order) && (
                        <button
                          type="button"
                          onClick={() => setCancelOrderTarget(order)}
                          className="px-2.5 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-[10.5px] font-bold cursor-pointer transition-colors"
                        >
                          Cancel
                        </button>
                      )}

                      {isDelivered && (
                        <button
                          type="button"
                          onClick={() => handleOpenFeedback(order, 'vendor')}
                          className={`px-2 py-1 rounded-lg text-[10.5px] font-bold flex items-center gap-1 border cursor-pointer transition-colors ${
                            order.vendorFeedback?.rating
                              ? 'bg-amber-50 border-amber-200 text-amber-900'
                              : 'bg-white border-purple-200 text-purple-700 hover:bg-purple-50'
                          }`}
                        >
                          <span className="material-symbols-outlined text-amber-500 text-[13px]" style={{ fontVariationSettings: "'FILL' 1" }}>star</span>
                          <span>{order.vendorFeedback?.rating ? `${order.vendorFeedback.rating}/5` : 'Rate Store'}</span>
                        </button>
                      )}

                      {isDelivered && (
                        <button
                          type="button"
                          onClick={() => handleReorder(order)}
                          disabled={Boolean(reorderingId)}
                          className="px-2.5 py-1 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-[10.5px] font-bold flex items-center gap-1 cursor-pointer transition-all active:scale-95 disabled:opacity-60"
                        >
                          <span className={`material-symbols-outlined text-[13px] ${reorderingId === (order._id || order.orderId) ? 'animate-spin' : ''}`}>
                            {reorderingId === (order._id || order.orderId) ? 'progress_activity' : 'replay'}
                          </span>
                          <span>{reorderingId === (order._id || order.orderId) ? 'Checking…' : 'Reorder'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {rateProductsOrderId && (
        <RateProductsModal orderId={rateProductsOrderId} onClose={() => setRateProductsOrderId(null)} />
      )}

      {/* ── Order Feedback Modal ── */}
      {feedbackModal.isOpen && feedbackModal.order && createPortal(
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-fadeIn">
          <div className="bg-white rounded-3xl max-w-sm w-full p-5 shadow-2xl border border-slate-100 space-y-4 max-h-[92vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <div
                  className={`w-9 h-9 rounded-full flex items-center justify-center font-bold ${
                    feedbackModal.target === 'vendor'
                      ? 'bg-amber-100 text-amber-700'
                      : 'bg-indigo-100 text-indigo-700'
                  }`}
                >
                  <span className="material-symbols-outlined text-[20px]">
                    {feedbackModal.target === 'vendor' ? 'storefront' : 'two_wheeler'}
                  </span>
                </div>
                <div>
                  <h3 className="font-display font-black text-sm text-slate-900 leading-tight">
                    {feedbackModal.target === 'vendor'
                      ? `Rate Store: ${feedbackModal.order.storeName || 'Merchant'}`
                      : `Rate Rider: ${feedbackModal.order.riderDetails?.name || 'Delivery Partner'}`}
                  </h3>
                  <p className="text-[11px] text-slate-500 font-medium">
                    Order #{feedbackModal.order.orderId}
                  </p>
                </div>
              </div>

              <button
                onClick={() => setFeedbackModal({ isOpen: false, order: null, target: 'vendor' })}
                className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {feedbackSuccessMsg ? (
              <div className="py-8 text-center space-y-2 animate-scaleUp">
                <div className="w-14 h-14 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto">
                  <span className="material-symbols-outlined text-[32px]">check_circle</span>
                </div>
                <h4 className="font-display font-black text-slate-900 text-base">Feedback Saved!</h4>
                <p className="text-xs text-slate-600">{feedbackSuccessMsg}</p>
              </div>
            ) : (
              <div className="space-y-4">
                {/* 5-Star Rating Selector */}
                <div className="text-center space-y-1 bg-slate-50/70 p-3.5 rounded-2xl border border-slate-100">
                  <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider block">
                    Your Rating
                  </span>
                  <div className="flex items-center justify-center gap-1.5 py-1">
                    {[1, 2, 3, 4, 5].map((star) => {
                      const isFilled = (feedbackHoverRating || feedbackRating) >= star;
                      return (
                        <button
                          key={star}
                          type="button"
                          onMouseEnter={() => setFeedbackHoverRating(star)}
                          onMouseLeave={() => setFeedbackHoverRating(0)}
                          onClick={() => setFeedbackRating(star)}
                          className="p-1 cursor-pointer transition-transform hover:scale-125 active:scale-95 text-amber-400 focus:outline-hidden"
                        >
                          <span
                            className={`material-symbols-outlined text-[32px] ${
                              isFilled ? 'fill-current text-amber-400' : 'text-slate-300'
                            }`}
                            style={{ fontVariationSettings: isFilled ? "'FILL' 1" : "'FILL' 0" }}
                          >
                            star
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <span className="text-xs font-black text-amber-600 block">
                    {(feedbackHoverRating || feedbackRating) === 5 && 'Excellent! Loved it!'}
                    {(feedbackHoverRating || feedbackRating) === 4 && 'Very Good!'}
                    {(feedbackHoverRating || feedbackRating) === 3 && 'Good, Average'}
                    {(feedbackHoverRating || feedbackRating) === 2 && 'Needs Improvement'}
                    {(feedbackHoverRating || feedbackRating) === 1 && 'Poor Experience'}
                  </span>
                </div>

                {/* Quick Tags Selection */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-black uppercase text-slate-500 tracking-wider block">
                    What stood out? (Quick Tags)
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {(feedbackModal.target === 'vendor'
                      ? [
                          'Fast Preparation',
                          'Fresh & Quality Food',
                          'Neat Packaging',
                          'Value for Money',
                          'Polite Store Team',
                        ]
                      : [
                          'On-time Delivery',
                          'Polite & Professional',
                          'Contactless Handover',
                          'Handled with Care',
                          'Quick Route Navigation',
                        ]
                    ).map((tag) => {
                      const isSelected = feedbackTags.includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => handleToggleTag(tag)}
                          className={`text-xs font-bold px-2.5 py-1.5 rounded-xl border transition-all cursor-pointer ${
                            isSelected
                              ? 'bg-purple-600 text-white border-purple-600 shadow-2xs'
                              : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          <span className="inline-flex items-center gap-1">
                            <span className="material-symbols-outlined text-[14px]">{FEEDBACK_TAG_ICONS[tag] || 'label'}</span>
                            {tag}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Optional Review Comment */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-black uppercase text-slate-500 tracking-wider block">
                    Detailed Review (Optional)
                  </label>
                  <textarea
                    rows={3}
                    value={feedbackComment}
                    onChange={(e) => setFeedbackComment(e.target.value)}
                    placeholder={
                      feedbackModal.target === 'vendor'
                        ? 'Write how was the food, freshness, taste or store service...'
                        : 'Share feedback about the rider behavior and delivery handling...'
                    }
                    className="w-full text-xs p-3 rounded-xl border border-slate-200 focus:outline-hidden focus:ring-2 focus:ring-purple-400 text-slate-800 placeholder-slate-400 resize-none bg-slate-50/50"
                  />
                </div>

                {/* Submit / Cancel Buttons */}
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isSubmittingFeedback}
                    onClick={handleSubmitFeedback}
                    className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-all shadow-xs disabled:opacity-50 active:scale-95"
                  >
                    {isSubmittingFeedback ? (
                      <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <>
                        <span className="material-symbols-outlined text-[16px]">send</span>
                        <span>Submit Feedback</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setFeedbackModal({ isOpen: false, order: null, target: 'vendor' })}
                    className="py-2.5 px-4 rounded-xl border border-slate-200 text-slate-700 font-bold text-xs cursor-pointer hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}
      {/* ─── CANCEL ORDER CONFIRMATION ─── */}
      {cancelOrderTarget && (
        <CancelOrderDialog
          order={cancelOrderTarget}
          onClose={() => setCancelOrderTarget(null)}
          onCancelled={fetchOrders}
        />
      )}

      {/* ─── REORDER RESULT ─── */}
      {reorderNotice && createPortal(
        <div className="fixed inset-0 z-[100] bg-black/50 flex items-end sm:items-center justify-center" onClick={() => setReorderNotice(null)}>
          <div
            role="dialog"
            aria-modal="true"
            className="bg-white w-full sm:max-w-sm rounded-t-3xl sm:rounded-3xl p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <span className={`material-symbols-outlined text-[28px] ${reorderNotice.added > 0 ? 'text-amber-500' : 'text-rose-500'}`}>
                {reorderNotice.added > 0 ? 'info' : 'remove_shopping_cart'}
              </span>
              <div>
                <h3 className="font-extrabold text-[15px] text-gray-900">
                  {reorderNotice.error
                    ? 'Could not reorder'
                    : reorderNotice.added > 0
                      ? 'Some items could not be added'
                      : 'Nothing could be added'}
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  {reorderNotice.error ||
                    (reorderNotice.added > 0
                      ? `${reorderNotice.added} item${reorderNotice.added === 1 ? '' : 's'} added to your basket.`
                      : 'None of the items in this order are available right now.')}
                </p>
              </div>
            </div>
            {reorderNotice.skipped?.length > 0 && (
              <ul className="space-y-1.5 max-h-56 overflow-y-auto">
                {reorderNotice.skipped.map((x, i) => (
                  <li key={i} className="flex items-start justify-between gap-3 text-xs bg-gray-50 rounded-xl px-3 py-2">
                    <span className="font-semibold text-gray-800 min-w-0 break-words">{x.name}</span>
                    <span className="text-rose-600 font-bold shrink-0 text-right">{x.reason}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setReorderNotice(null)}
                className="flex-1 py-3 rounded-xl bg-gray-100 text-gray-700 font-bold text-sm"
              >
                Close
              </button>
              {reorderNotice.added > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setReorderNotice(null);
                    navigate('/cart');
                  }}
                  className="flex-1 py-3 rounded-xl bg-primary text-white font-bold text-sm"
                >
                  Go to basket
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ─── LIVE GPS ORDER & RIDER TRACKING MODAL (MATCHING SCREENSHOT) ─── */}
      {trackingOrder && (
        <LiveOrderTrackingModal
          order={trackingOrder}
          onClose={() => setTrackingOrder(null)}
        />
      )}
    </div>
  );
}
