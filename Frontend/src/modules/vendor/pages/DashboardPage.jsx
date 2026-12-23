import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import OrderDuesBanner from '../components/OrderDuesBanner';
import { createPortal } from 'react-dom';
import useAuthStore from '../../../store/useAuthStore';
import { VendorAPI, PosAPI, OrderAPI, API_BASE_URL } from '../../../services/api';
import VendorQRModal from '../components/VendorQRModal';
import StoreHeroIllustration from '../components/StoreHeroIllustration';
import StoreStoriesModal from '../components/StoreStoriesModal';
import VendorLoanModal from '../components/VendorLoanModal';
import VendorPayLaterModal from '../components/VendorPayLaterModal';
import B2BRepurchaseModal from '../components/B2BRepurchaseModal';
import SalesAnalyticsModal from '../components/SalesAnalyticsModal';
import { getSocket } from '../../../services/socket';
import UpiPaymentConfirm from '../../../components/vendor/UpiPaymentConfirm';
import { isStoreUpiUnconfirmed } from '../../../utils/orderBill';
import useLanguageStore from '../../../store/useLanguageStore';
import { formatOrderTime, playStoreNewOrderAlarm, playRiderDeclinedTone } from '../../../utils/voiceUtils';
import { isManufacturerOrWholesaler } from '../../../utils/vendorSectorUtils';
import useSupportConfig from '../../../hooks/useSupportConfig';
import OrderUsageCard from '../components/OrderUsageCard';

export default function DashboardPage() {
  const { supportPhone: helplinePhone } = useSupportConfig();
  const navigate = useNavigate();
  const { t } = useLanguageStore();
  const [showQRModal, setShowQRModal] = useState(false);
  const [showPosModal, setShowPosModal] = useState(false);
  const [showStoriesModal, setShowStoriesModal] = useState(false);
  const [showLoanModal, setShowLoanModal] = useState(false);
  const [showPayLaterModal, setShowPayLaterModal] = useState(false);
  const [showRepurchaseModal, setShowRepurchaseModal] = useState(false);
  const [showSalesModal, setShowSalesModal] = useState(false);
  const [posAmount, setPosAmount] = useState('1590');
  const [generatedPosBill, setGeneratedPosBill] = useState(null);
  const [isGeneratingPos, setIsGeneratingPos] = useState(false);
  const [subscriptionInfo, setSubscriptionInfo] = useState(null);
  // Orders a rider is bringing back (customer unavailable / refused)
  const [returningOrders, setReturningOrders] = useState([]);
  const [dashboardData, setDashboardData] = useState(null);
  const [recentTransactions, setRecentTransactions] = useState([]);
  const [pendingRequests, setPendingRequests] = useState([]);
  const [dashboardOrders, setDashboardOrders] = useState([]);
  const [isOrdersLoading, setIsOrdersLoading] = useState(true);
  const [isAcceptingOrder, setIsAcceptingOrder] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [viewReceiptUrl, setViewReceiptUrl] = useState(null);

  const currentUser = useAuthStore((state) => state.currentUser) || {};
  const zeebacId = currentUser.zeebacId || 'ZBV-0000';
  const businessType = currentUser?.businessType || dashboardData?.data?.businessType;
  const tradeReadiness = dashboardData?.data?.tradeReadiness || null;
  const isB2B = isManufacturerOrWholesaler(businessType);

  useEffect(() => {
    const handleOpenQR = () => setShowQRModal(true);
    window.addEventListener('open-store-qr', handleOpenQR);
    return () => window.removeEventListener('open-store-qr', handleOpenQR);
  }, []);

  // Check for openPayLater query param
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('openPayLater') === 'true') {
      setShowPayLaterModal(true);
    }
  }, []);
  const cashbackRate = currentUser?.cashbackRate ?? dashboardData?.data?.cashbackRate ?? 5;

  useEffect(() => {
    const fetchStats = async () => {
      try {
        const [statsRes, txnsRes, reqsRes, subRes, ordersRes] = await Promise.allSettled([
          VendorAPI.getDashboardStats(),
          VendorAPI.getTransactions(),
          VendorAPI.getPendingRequests(),
          VendorAPI.getSubscriptionStatus(),
          OrderAPI.getVendorOrders(),
        ]);

        if (statsRes.status === 'fulfilled') {
          setDashboardData(statsRes.value);
          const patch = {};
          if (statsRes.value.success && statsRes.value.data?.cashbackRate && !currentUser.cashbackRate) {
            patch.cashbackRate = statsRes.value.data.cashbackRate;
          }
          if (statsRes.value.success && statsRes.value.data?.businessType && !currentUser.businessType) {
            patch.businessType = statsRes.value.data.businessType;
          }
          if (Object.keys(patch).length > 0) {
            useAuthStore.getState().updateProfile(patch);
          }
        }

        if (subRes.status === 'fulfilled' && subRes.value.success) {
          setSubscriptionInfo(subRes.value.data);
        }

        if (ordersRes.status === 'fulfilled' && ordersRes.value.success) {
          setDashboardOrders(ordersRes.value.data || []);
        }

        if (reqsRes.status === 'fulfilled' && reqsRes.value.success) {
          const raw = reqsRes.value.data || [];
          const seenBills = new Set();
          const seenCashCustomers = new Set();
          const deduplicated = raw.filter(r => {
            if (r.paymentMethod === 'Cash' || r.requestType === 'cash_claim') {
              const custId = r.customerId?._id || r.customerId?.id || r.customerId?.phone || r.customerId?.name;
              if (custId) {
                if (seenCashCustomers.has(String(custId))) return false;
                seenCashCustomers.add(String(custId));
              }
              return true;
            }
            if (!r.billNumber) return true;
            const key = String(r.billNumber).trim().toUpperCase();
            if (seenBills.has(key)) return false;
            seenBills.add(key);
            return true;
          });
          setPendingRequests(deduplicated);
        }

        if (txnsRes.status === 'fulfilled' && txnsRes.value.success) {
          setRecentTransactions(txnsRes.value.data.slice(0, 5).map(t => ({
            id: t.transactionId,
            customer: t.customerName || t.customerPhone,
            amount: `₹${t.amount.toLocaleString()}`,
            cashback: `₹${t.cashbackAmount?.toLocaleString()}`,
            time: new Date(t.timestamp).toLocaleDateString(),
            status: t.status
          })));
        }
      } catch (error) {
        console.error('Failed to fetch dashboard stats', error);
      } finally {
        setIsLoading(false);
        setIsOrdersLoading(false);
      }
    };
    fetchStats();
  }, [currentUser.cashbackRate]);

  // A subscription can also be activated by the Razorpay webhook — for example
  // when the vendor paid but closed the checkout before the in-app callback
  // ran. Re-read the status when the tab comes back to the foreground, and on
  // the subscription notification the webhook sends, so the store shows Live
  // without the vendor reloading the app.
  useEffect(() => {
    let inFlight = false;
    const refreshSubscription = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const res = await VendorAPI.getSubscriptionStatus();
        if (res?.success) setSubscriptionInfo(res.data);
      } catch {
        // Keep the last known status rather than falsely claiming Live.
      } finally {
        inFlight = false;
      }
    };

    const onVisible = () => { if (!document.hidden) refreshSubscription(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refreshSubscription);

    const socket = getSocket();
    const onNotification = (n) => {
      if (n?.type === 'subscription') refreshSubscription();
    };
    socket?.on('new_notification', onNotification);

    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refreshSubscription);
      socket?.off('new_notification', onNotification);
    };
  }, []);

  // Real-time socket sync for incoming orders and cash requests
  useEffect(() => {
    const socket = getSocket();
    if (!socket) return;

    const handleNewOrder = (data) => {
      if (data?.order) {
        setDashboardOrders(prev => [data.order, ...prev.filter(o => o._id !== data.order._id && o.orderId !== data.order.orderId)]);
      }
    };

    const handleOrderPaid = (data) => {
      setDashboardOrders(prev =>
        prev.map(o => (o.orderId === data.orderId ? { ...o, paymentStatus: 'PAID', orderStatus: data.orderStatus || o.orderStatus } : o))
      );
    };

    const handlePaymentNotReceived = (data) => {
      setDashboardOrders(prev => prev.filter(o => o.orderId !== data?.orderId));
    };

    const handleStatusUpdate = (data) => {
      if (data?.orderId) {
        setDashboardOrders(prev =>
          prev.map(o => (o.orderId === data.orderId ? { ...o, orderStatus: data.orderStatus } : o))
        );
      }
    };

    const handleRiderAssigned = (data) => {
      if (data?.orderId) {
        setDashboardOrders(prev =>
          prev.map(o =>
            o.orderId === data.orderId
              ? { ...o, orderStatus: data.orderStatus || 'RIDER_ASSIGNED', riderDetails: data.rider || o.riderDetails }
              : o
          )
        );
      }
    };

    const handleRiderDeclined = (data) => {
      if (data?.orderId) {
        setDashboardOrders(prev =>
          prev.map(o => {
            if (o.orderId === data.orderId) {
              const existing = o.riderRejections || [];
              return {
                ...o,
                riderRejections: [
                  ...existing,
                  {
                    riderName: data.riderName,
                    riderPhone: data.riderPhone,
                    reason: data.reason,
                    rejectedAt: data.timestamp || new Date(),
                  },
                ],
              };
            }
            return o;
          })
        );
      }
    };

    const handleOrderCancelled = (data) => {
      if (data?.orderId) {
        setDashboardOrders(prev =>
          prev.map(o =>
            o.orderId === data.orderId
              ? { ...o, orderStatus: 'CANCELLED', cancellationReason: data.cancellationReason || o.cancellationReason }
              : o
          )
        );
      }
    };

    const handleOrderReturning = (data) => {
      if (!data?.orderId) return;
      setReturningOrders((prev) => [data, ...prev.filter((r) => r.orderId !== data.orderId)]);
      setDashboardOrders((prev) => prev.map((o) => (o.orderId === data.orderId ? { ...o, orderStatus: 'FAILED_DELIVERY' } : o)));
    };

    const handleNewCashRequest = (data) => {
      setPendingRequests(prev => {
        const newCustId = data.customerId?._id || data.customerId || data.customerName;
        const filtered = prev.filter(r => {
          if (r._id === data.requestId) return false;
          if (r.paymentMethod === 'Cash' || r.requestType === 'cash_claim') {
            const prevCustId = r.customerId?._id || r.customerId?.id || r.customerId?.phone || r.customerId?.name;
            if (prevCustId && newCustId && String(prevCustId) === String(newCustId)) {
              return false;
            }
          }
          return true;
        });

        const newReq = {
          _id: data.requestId,
          amount: data.amount,
          cashbackAmount: data.cashbackAmount,
          verificationCode: data.verificationCode,
          customerId: typeof data.customerId === 'object' && data.customerId?.name ? data.customerId : { name: data.customerName, _id: data.customerId },
          paymentMethod: data.paymentMethod || 'Cash',
          status: 'Pending',
          createdAt: new Date().toISOString()
        };
        return [newReq, ...filtered];
      });
    };

    const handleCashVerified = (data) => {
      setPendingRequests(prev => prev.filter(r => r._id !== data.requestId && r.verificationCode !== data.verificationCode));
    };

    socket.on('order:new', handleNewOrder);
    socket.on('order:paid', handleOrderPaid);
    socket.on('order:payment_not_received', handlePaymentNotReceived);
    socket.on('order:status_update', handleStatusUpdate);
    socket.on('order:rider_assigned', handleRiderAssigned);
    socket.on('delivery:rider_declined', handleRiderDeclined);
    socket.on('order:cancelled', handleOrderCancelled);
    socket.on('order:returning', handleOrderReturning);
    socket.on('new_cash_request', handleNewCashRequest);
    socket.on('cash_request_verified', handleCashVerified);

    return () => {
      socket.off('order:new', handleNewOrder);
      socket.off('order:paid', handleOrderPaid);
      socket.off('order:payment_not_received', handlePaymentNotReceived);
      socket.off('order:status_update', handleStatusUpdate);
      socket.off('order:rider_assigned', handleRiderAssigned);
      socket.off('delivery:rider_declined', handleRiderDeclined);
      socket.off('order:cancelled', handleOrderCancelled);
      socket.off('order:returning', handleOrderReturning);
      socket.off('new_cash_request', handleNewCashRequest);
      socket.off('cash_request_verified', handleCashVerified);
    };
  }, []);

  // The store answered a customer's UPI payment from the dashboard.
  const handleUpiAnswered = (updated) => {
    setDashboardOrders(prev =>
      updated.paymentStatus === 'PAID'
        ? prev.map(o => (o.orderId === updated.orderId ? { ...o, paymentStatus: 'PAID' } : o))
        : prev.filter(o => o.orderId !== updated.orderId)
    );
  };

  // Quick Accept Order from Dashboard
  const handleQuickAcceptOrder = async (orderId) => {
    setIsAcceptingOrder(true);
    try {
      const res = await OrderAPI.updateOrderStatus(orderId, { status: 'PREPARING' });
      if (res.success) {
        setDashboardOrders(prev =>
          prev.map(o => (o.orderId === orderId ? { ...o, ...res.data.order } : o))
        );
      }
    } catch (err) {
      console.error('Failed to accept order', err);
      alert(err.response?.data?.message || 'Failed to accept order');
    } finally {
      setIsAcceptingOrder(false);
    }
  };

  const todaySales = dashboardData?.data?.todaySales || {
    total: 0,
    cash: 0,
    digital: 0,
    transactions: 0
  };

  const stats = [
    {
      id: 'active-orders',
      label: isB2B ? t('Purchase Orders') : t('Customer Orders'),
      value: `${dashboardOrders.length}`,
      icon: 'receipt_long',
      trend: `${dashboardOrders.filter(o => o.orderStatus === 'PLACED').length} ${isB2B ? 'B2B New' : 'New'}`,
      isLive: dashboardOrders.filter(o => o.orderStatus === 'PLACED').length > 0,
      link: '/vendor/requests'
    },
    {
      id: 'today-sales',
      label: t("Today's Sale") || "Today's Sale",
      value: `₹${(todaySales.total || 0).toLocaleString('en-IN')}`,
      icon: 'point_of_sale',
      trend: t('Today') || 'Today',
      isLive: true,
      cash: todaySales.cash || 0,
      digital: todaySales.digital || 0,
      onClick: () => setShowSalesModal(true)
    },
    {
      id: 'total-revenue',
      label: t('Total Revenue'),
      value: dashboardData ? `₹${dashboardData.data?.totalRevenue?.toLocaleString('en-IN') || 0}` : '₹0',
      icon: 'account_balance',
      trend: t('All time'),
      link: '/vendor/transactions'
    },
    {
      id: 'customers',
      label: isB2B ? t('Retailers') : t('Customers'),
      value: dashboardData ? (dashboardData.data?.totalCustomers || 0).toLocaleString('en-IN') : '0',
      icon: 'groups',
      trend: isB2B ? t('Clients') : t('Unique'),
      link: '/vendor/customers'
    },
  ];

  const handleRequestAction = async (requestId, action) => {
    setIsProcessing(true);
    try {
      const targetReq = pendingRequests.find(req => req._id === requestId);
      const targetBillNumber = targetReq?.billNumber ? String(targetReq.billNumber).trim().toUpperCase() : null;
      const targetCustId = targetReq?.customerId?._id || targetReq?.customerId?.id || targetReq?.customerId?.name;
      const isCash = targetReq?.paymentMethod === 'Cash' || targetReq?.requestType === 'cash_claim';

      const res = await VendorAPI.respondToRequest(requestId, action);
      if (res.success) {
        setPendingRequests(prev => prev.filter(req => {
          if (req._id === requestId) return false;
          if (targetBillNumber && req.billNumber && String(req.billNumber).trim().toUpperCase() === targetBillNumber) {
            return false;
          }
          if (isCash && targetCustId) {
            const cId = req.customerId?._id || req.customerId?.id || req.customerId?.name;
            if (cId && String(cId) === String(targetCustId)) return false;
          }
          return true;
        }));
        // Refresh stats
        const statsRes = await VendorAPI.getDashboardStats();
        setDashboardData(statsRes);
      }
    } catch (error) {
      console.error('Failed to process request', error);
      alert(error.response?.data?.message || 'Failed to process request');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleGeneratePosBill = async () => {
    if (!posAmount || parseFloat(posAmount) <= 0) return;
    setIsGeneratingPos(true);
    try {
      const res = await PosAPI.createBill(zeebacId, parseFloat(posAmount));
      if (res.success) {
        setGeneratedPosBill(res.data);
      }
    } catch (err) {
      alert(err.response?.data?.message || 'Failed to generate POS Bill');
    } finally {
      setIsGeneratingPos(false);
    }
  };

  const displaySales = typeof todaySales?.total === 'number'
    ? todaySales.total
    : (typeof dashboardData?.data?.todaySales?.total === 'number'
        ? dashboardData.data.todaySales.total
        : (typeof dashboardData?.data?.todaySales === 'number' ? dashboardData.data.todaySales : 0));

  const displayCashback = typeof todaySales?.cashbackGiven === 'number' && todaySales.cashbackGiven > 0
    ? todaySales.cashbackGiven
    : (typeof dashboardData?.data?.todaySales?.cashbackGiven === 'number' && dashboardData.data.todaySales.cashbackGiven > 0
        ? dashboardData.data.todaySales.cashbackGiven
        : (typeof dashboardData?.data?.todayCashback === 'number' && dashboardData.data.todayCashback > 0
            ? dashboardData.data.todayCashback
            : (displaySales > 0 ? Math.round(displaySales * (cashbackRate / 100)) : 0)));

  // `subscriptionInfo` is null both before the fetch resolves and if it fails,
  // so an explicit flag is what distinguishes "unknown" from "not subscribed".
  const isStatusKnown = subscriptionInfo !== null;
  const subStatus = subscriptionInfo?.effectiveStatus;
  const isStoreLive =
    (subStatus === 'ACTIVE' || (subStatus === 'EXPIRED' && subscriptionInfo?.inGracePeriod)) &&
    !subscriptionInfo?.hiddenForNoCoins;

  // A Manufacturer or Wholesaler is deliberately excluded from customer-facing
  // store discovery (getStoreVisibilityQuery filters to retailers), so a plain
  // green "Live" pill told them something untrue: they had a paid, approved,
  // apparently live store that no shopper could ever find. B2B accounts get
  // their own pill, and the banner below says where their buyers actually are.
  const isLiveToShoppers = isStoreLive && !isB2B;
  const isLiveToTrade = isStoreLive && isB2B;

  return (
    <div className="space-y-4 sm:space-y-5 pt-0 pb-12 text-left">
      {/* ── UNPAID EXTRA-ORDER CHARGES (hidden when nothing is owed) ── */}
      <OrderDuesBanner className="mt-1" />

      {/* ── STORE IDENTITY CARD ── */}
      <div
        onClick={() => navigate('/vendor/profile')}
        className="w-full bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-sm hover:shadow-md transition-all active:scale-[0.99] cursor-pointer flex items-center justify-between gap-3 group mt-1"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-12 h-12 rounded-xl bg-purple-50 border border-purple-100 flex items-center justify-center text-purple-700 shrink-0">
            <span className="material-symbols-outlined text-[28px]">storefront</span>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display font-black text-[15px] sm:text-[16px] text-slate-900 truncate group-hover:text-purple-700 transition-colors">
                {currentUser?.storeName || dashboardData?.data?.storeName || currentUser?.ownerName || currentUser?.name || 'My Store'}
              </h2>
              {/* Status pill. Two rules keep this honest:
                  1. Nothing is shown until the subscription status has actually
                     loaded — treating "not loaded yet" as Live made a green
                     Live badge flash every time the vendor came back from the
                     subscription page without buying.
                  2. When a status banner is rendered below (subscription
                     required, expired, out of coins) the pill is omitted, so
                     the same message isn't stated twice. The banner says it
                     once, with the action attached. */}
              {isStatusKnown && isLiveToShoppers && (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  <span>{t('Live')}</span>
                </span>
              )}
              {isStatusKnown && isLiveToTrade && (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-full border border-indigo-200">
                  <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-pulse"></span>
                  <span>{t('Live on B2B')}</span>
                </span>
              )}
              {isB2B && (
                <span className="inline-flex items-center gap-1 text-[10px] font-black uppercase tracking-wider text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-full border border-indigo-200">
                  {businessType === 'Manufacturer' ? '🏭 Manufacturer' : '📦 Wholesaler'}
                </span>
              )}
            </div>
            <p className="text-[11.5px] text-slate-500 font-medium flex items-center gap-1 mt-0.5">
              <span className="material-symbols-outlined text-[14px] text-slate-400">location_on</span>
              <span>{currentUser?.city || currentUser?.address?.city || 'Location not set'}</span>
              <span className="text-slate-300">•</span>
              <span className="font-mono text-[11px] text-purple-700 font-bold">{zeebacId}</span>
            </p>
          </div>
        </div>

        <span className="material-symbols-outlined text-slate-400 text-[20px] group-hover:text-purple-700 group-hover:translate-x-0.5 transition-all">
          chevron_right
        </span>
      </div>

      {/* Subscription & Store Status Banners */}
      {/* Alert 1: Subscription Required / Store Inactive */}
      {subscriptionInfo?.effectiveStatus === 'NONE' && (
        <div className="bg-gradient-to-r from-amber-500/10 via-amber-500/5 to-transparent border border-amber-500/25 rounded-2xl p-4 sm:p-4.5 shadow-xs">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-700 flex items-center justify-center flex-shrink-0">
              <span className="material-symbols-outlined text-[22px]">store_mall_directory</span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800">
                  {t('Onboarding Completed')}
                </span>
                <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-800">
                  {t('Store Inactive')}
                </span>
              </div>
              <h3 className="font-bold text-[14px] text-on-surface leading-tight">
                {t('Subscription Required to Go Live')}
              </h3>
              <p className="text-[12px] text-on-surface-variant mt-1 leading-relaxed">
                {t('Your store is currently hidden from customer discovery and cashback issuance is paused. Choose a plan to activate your store.')}
              </p>
              <div className="mt-3">
                <button
                  onClick={() => navigate('/vendor/subscription')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white text-[12px] font-bold rounded-xl shadow-xs active:scale-95 transition-all cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[15px]">verified</span>
                  <span>{t('Choose Subscription Plan')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── PAYMENT SETUP INCOMPLETE ──
          A UPI ID is mandatory to trade on B2B: payment is merchant-to-
          merchant, so without one there is nowhere for a buyer's money to go.
          Both invoice paths now refuse outright rather than falling back to
          the platform's UPI, which would have collected a buyer's money with
          no route onward. Shown above everything else because nothing else on
          this screen matters until it is fixed. */}
      {tradeReadiness && tradeReadiness.canReceivePayment === false && (
        <div className="bg-gradient-to-r from-rose-500/10 via-rose-500/5 to-transparent border border-rose-500/30 rounded-2xl p-4 sm:p-4.5 shadow-xs">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-500/15 text-rose-700 flex items-center justify-center flex-shrink-0">
              <span className="material-symbols-outlined text-[22px]">account_balance_wallet</span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-800">
                  {t('Action Required')}
                </span>
              </div>
              <h3 className="font-bold text-[14px] text-on-surface leading-tight">
                {t('Add your UPI ID to receive payments')}
              </h3>
              <p className="text-[12px] text-on-surface-variant mt-1 leading-relaxed">
                {isB2B
                  ? t('Retailers can see your products but cannot order them: B2B payments go straight to your UPI, and you have not added one. No order can be placed until you do.')
                  : t('You cannot raise a B2B invoice until you add a UPI ID. B2B payments go merchant-to-merchant, straight to your account.')}
              </p>
              <ul className="mt-2 space-y-1">
                {tradeReadiness.missingForTrade.map((item) => (
                  <li key={item} className="flex items-center gap-1.5 text-[12px] font-bold text-rose-800">
                    <span className="material-symbols-outlined text-[15px]">close</span>
                    {t(item)}
                  </li>
                ))}
              </ul>
              <div className="mt-3">
                <button
                  onClick={() => navigate('/vendor/profile?tab=bank')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white text-[12px] font-bold rounded-xl shadow-xs active:scale-95 transition-all cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[15px]">add_card</span>
                  <span>{t('Add UPI ID')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* A UPI ID that was never OTP-confirmed still works, but buyers are
          shown a caution against it, so nudge the merchant to confirm it. */}
      {tradeReadiness && tradeReadiness.canReceivePayment && !tradeReadiness.upiVerified && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3.5">
          <div className="flex items-start gap-2.5">
            <span className="material-symbols-outlined text-[20px] text-amber-600">verified_user</span>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] font-bold text-amber-900">{t('Confirm your UPI ID')}</p>
              <p className="text-[12px] text-amber-800 mt-0.5 leading-relaxed">
                {t('It works, but buyers see a caution next to it because it has not been confirmed by OTP.')}
              </p>
              <button
                onClick={() => navigate('/vendor/profile?tab=bank')}
                className="mt-2 text-[12px] font-black text-amber-900 underline cursor-pointer"
              >
                {t('Confirm now')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── B2B ACCOUNTS: WHERE YOUR BUYERS ARE ──
          A Manufacturer or Wholesaler is filtered out of customer store
          discovery on purpose: they hold wholesale stock, not a storefront
          with a retail price and a delivery radius. Nothing said so, so a
          supplier would sit there wondering why no shopper could find them.
          Only shown once their subscription is sorted, so it never stacks on
          top of a "subscription required" banner. */}
      {isB2B && isStatusKnown && isStoreLive && (
        <div className="bg-gradient-to-r from-indigo-500/10 via-indigo-500/5 to-transparent border border-indigo-500/25 rounded-2xl p-4 sm:p-4.5 shadow-xs">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/15 text-indigo-700 flex items-center justify-center flex-shrink-0">
              <span className="material-symbols-outlined text-[22px]">conveyor_belt</span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-800">
                  {businessType === 'Manufacturer' ? t('Manufacturer Account') : t('Wholesaler Account')}
                </span>
              </div>
              <h3 className="font-bold text-[14px] text-on-surface leading-tight">
                {t('You sell to shops, not to shoppers')}
              </h3>
              <p className="text-[12px] text-on-surface-variant mt-1 leading-relaxed">
                {t('Your store and products are not listed in the ZeeBac customer app — that is for retail stores. Verified retailers, wholesalers and distributors find you in B2B supplier search and buy your stock in bulk. The cashback rate you set travels down to the shopper who finally buys the item.')}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  onClick={() => navigate('/vendor/b2b')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white text-[12px] font-bold rounded-xl shadow-xs active:scale-95 transition-all cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[15px]">receipt_long</span>
                  <span>{t('Open B2B Trade')}</span>
                </button>
                {/* Deliberately support, not the profile page: the business
                    type is not self-editable there, and switching tier changes
                    minimum cashback rates and which plans apply, so it is an
                    admin decision rather than a toggle. */}
                <button
                  onClick={() => navigate('/vendor/support')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-[12px] font-bold rounded-xl active:scale-95 transition-all cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[15px]">swap_horiz</span>
                  <span>{t('Wrong type? Contact support')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Alert 2: Expired in 24h Grace or Expired > 24h */}
      {subscriptionInfo?.effectiveStatus === 'EXPIRED' && (
        <div className={`rounded-2xl p-4 sm:p-4.5 border shadow-xs ${
          subscriptionInfo?.inGracePeriod
            ? 'bg-gradient-to-r from-amber-500/10 via-amber-500/5 to-transparent border-amber-500/25'
            : 'bg-gradient-to-r from-rose-500/10 via-rose-500/5 to-transparent border-rose-500/25'
        }`}>
          <div className="flex items-start gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
              subscriptionInfo?.inGracePeriod ? 'bg-amber-500/15 text-amber-700' : 'bg-rose-500/15 text-rose-700'
            }`}>
              <span className="material-symbols-outlined text-[20px]">
                {subscriptionInfo?.inGracePeriod ? 'hourglass_top' : 'block'}
              </span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${
                  subscriptionInfo?.inGracePeriod ? 'bg-amber-500/15 text-amber-800' : 'bg-rose-500/15 text-rose-800'
                }`}>
                  {t('Subscription Expired')}
                </span>
                {subscriptionInfo?.inGracePeriod && (
                  <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800">
                    24h Grace ({subscriptionInfo.hoursRemainingInGrace}h left)
                  </span>
                )}
              </div>
              <h3 className="font-bold text-[14px] text-on-surface leading-tight">
                {subscriptionInfo?.inGracePeriod
                  ? t('Cashback Blocked • Store visible in 24h Grace Period')
                  : t('Store Inactive • Hidden from Users')}
              </h3>
              <p className="text-[12px] text-on-surface-variant mt-1 leading-relaxed">
                {subscriptionInfo?.inGracePeriod
                  ? t('Your subscription expired. Renew promptly to keep your store discoverable.')
                  : t('Your subscription expired over 24 hours ago. Renew to reactivate your store.')}
              </p>
              <div className="mt-3">
                <button
                  onClick={() => navigate('/vendor/subscription')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white text-[12px] font-bold rounded-xl shadow-xs active:scale-95 transition-all cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[15px]">autorenew</span>
                  <span>{t('Renew Subscription')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Low Coin Balance Warning (shown early, before cashback starts getting cut) */}
      {subscriptionInfo?.effectiveStatus === 'ACTIVE' && subscriptionInfo?.coinsLow && (
        <div className={`rounded-2xl p-3.5 sm:p-4 flex items-start gap-3 border ${
          Number(subscriptionInfo.cashbackCoinsAvailable) <= 0 ? 'bg-rose-500/10 border-rose-500/30' : 'bg-amber-500/10 border-amber-500/25'
        }`}>
          <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${
            Number(subscriptionInfo.cashbackCoinsAvailable) <= 0 ? 'bg-rose-500/15 text-rose-700' : 'bg-amber-500/15 text-amber-700'
          }`}>
            <span className="material-symbols-outlined text-[20px]">account_balance_wallet</span>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-[13px] font-bold text-on-surface">
              {subscriptionInfo.hiddenForNoCoins
                ? t('Store inactive — your Zeebac coins are used up')
                : Number(subscriptionInfo.cashbackCoinsAvailable) <= 0
                ? t('Cashback coins are empty — customers are getting ₹0 cashback')
                : subscriptionInfo.coinDaysLeft !== null && subscriptionInfo.coinDaysLeft !== undefined
                  ? `${t('Cashback coins running low')} — ${t('about')} ${subscriptionInfo.coinDaysLeft} ${subscriptionInfo.coinDaysLeft === 1 ? t('day') : t('days')} ${t('left')}`
                  : t('Cashback coins running low')}
            </p>
            <p className="text-[11.5px] text-on-surface-variant mt-0.5">
              {t('Balance')}: <strong>₹{Number(subscriptionInfo.cashbackCoinsAvailable || 0).toLocaleString('en-IN')}</strong>
              {Number(subscriptionInfo.avgDailyCashback) > 0 && (
                <> · {t('You give about')} <strong>₹{Number(subscriptionInfo.avgDailyCashback).toLocaleString('en-IN')}</strong>/{t('day')}</>
              )}
              .{' '}
              {subscriptionInfo.hiddenForNoCoins
                ? t('Your store is hidden from customers until you buy more Zeebac coins.')
                : subscriptionInfo.zeroCoinDeactivation
                  ? t('When coins reach 0, your store will be hidden from customers until you buy more. Buy Zeebac coins to stay live.')
                  : t('When coins run out, customers receive reduced or no cashback. Buy Zeebac coins to keep giving full cashback.')}
            </p>
            <button
              onClick={() => navigate('/vendor/wallet')}
              className="mt-2.5 inline-flex items-center gap-1 px-3.5 py-1.5 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white text-[11.5px] font-bold rounded-lg cursor-pointer transition-all"
            >
              <span className="material-symbols-outlined text-[14px]">add_circle</span>
              <span>{t('Buy Zeebac Coins')}</span>
            </button>
          </div>
        </div>
      )}

      {/* ── 3. HERO PROMO BANNER (Matching Reference Screen 1) ── */}
      <div className="w-full bg-gradient-to-r from-purple-700 via-purple-800 to-indigo-900 text-white rounded-2xl sm:rounded-3xl px-3.5 py-3 sm:px-5 sm:py-3.5 relative overflow-hidden shadow-md flex items-center justify-between gap-3">
        <div className="relative z-10 max-w-[62%] sm:max-w-[65%] space-y-1">
          <h3 className="font-display font-black text-[15px] sm:text-[17px] leading-tight">
            {isB2B ? 'Grow Your B2B Enterprise with Zeebac' : 'Grow Your Business with Zeebac'}
          </h3>
          <p className="text-[11px] sm:text-[11.5px] text-purple-100/90 leading-tight line-clamp-2">
            {isB2B
              ? 'Connect with retailers, accept merchant purchase orders & automate GST returns.'
              : 'Get more customers, more sales & cashback on every counter transaction.'}
          </p>
          <button
            onClick={() => navigate('/vendor/products')}
            className="mt-1.5 inline-flex items-center gap-1 px-3.5 py-1.5 bg-amber-400 hover:bg-amber-300 text-slate-950 font-display font-black text-[11.5px] rounded-xl shadow-xs active:scale-95 transition-all cursor-pointer"
          >
            <span>Start Selling</span>
            <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
          </button>
        </div>

        {/* 3D Store Graphic Art on Right */}
        <StoreHeroIllustration className="w-28 h-24 sm:w-36 sm:h-28 shrink-0" />
      </div>

      {/* ── 4. TODAY'S OVERVIEW SECTION (Matching Reference Screen 1) ── */}
      <div className="w-full space-y-3 pt-1">
        <div className="flex items-center justify-between">
          <h3 className="font-display font-black text-[16px] sm:text-[17px] text-slate-900">
            Today's Overview
          </h3>
          <button
            onClick={() => setShowSalesModal(true)}
            className="text-xs font-bold text-purple-700 hover:underline cursor-pointer flex items-center gap-0.5"
          >
            <span>View Details</span>
            <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
          </button>
        </div>

        {/* 3 Metrics Cards in a Row (Matching Screen 1) */}
        <div className="grid grid-cols-3 gap-2.5 sm:gap-3.5">
          {/* 1. New Orders */}
          <div
            onClick={() => navigate('/vendor/orders')}
            className="bg-white rounded-2xl p-3 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-200 transition-all cursor-pointer text-left group"
          >
            <div className="w-8 h-8 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center mb-2 group-hover:scale-105 transition-transform">
              <span className="material-symbols-outlined text-[18px]">shopping_bag</span>
            </div>
            <h4 className="font-display font-black text-[18px] sm:text-[22px] text-slate-900 leading-tight">
              {dashboardOrders.length}
            </h4>
            <p className="text-[11px] font-bold text-slate-500 mt-0.5">{isB2B ? 'Purchase Orders' : 'New Orders'}</p>
          </div>

          {/* 2. Sales */}
          <div
            onClick={() => setShowSalesModal(true)}
            className="bg-white rounded-2xl p-3 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-200 transition-all cursor-pointer text-left group"
          >
            <div className="w-8 h-8 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center mb-2 group-hover:scale-105 transition-transform">
              <span className="material-symbols-outlined text-[18px]">package_2</span>
            </div>
            <h4 className="font-display font-black text-[18px] sm:text-[22px] text-slate-900 leading-tight">
              ₹{displaySales.toLocaleString('en-IN')}
            </h4>
            <p className="text-[11px] font-bold text-slate-500 mt-0.5">Sales</p>
          </div>

          {/* 3. Cashback */}
          <div
            onClick={() => setShowSalesModal(true)}
            className="bg-white rounded-2xl p-3 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-200 transition-all cursor-pointer text-left group"
          >
            <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center mb-2 group-hover:scale-105 transition-transform">
              <span className="material-symbols-outlined text-[18px]">stars</span>
            </div>
            <h4 className="font-display font-black text-[18px] sm:text-[22px] text-slate-900 leading-tight">
              ₹{displayCashback.toLocaleString('en-IN')}
            </h4>
            <p className="text-[11px] font-bold text-slate-500 mt-0.5">{isB2B ? 'B2B Trade' : 'Cashback'}</p>
          </div>
        </div>

        {/* 6 Quick Action Grid Tiles (3 Columns x 2 Rows, Matching Screen 1) */}
        <div className="grid grid-cols-3 gap-2.5 sm:gap-3.5 pt-1">
          {/* Tile 1: Billing */}
          <button
            onClick={() => navigate('/vendor/billing')}
            className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-300 hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col items-center justify-center text-center group"
          >
            <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 group-hover:bg-purple-700 group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-2xs">
              <span className="material-symbols-outlined text-[24px]">barcode_scanner</span>
            </div>
            <p className="font-display font-black text-[13px] text-slate-900 group-hover:text-purple-700 transition-colors">
              {isB2B ? 'B2B Invoices' : 'Billing'}
            </p>
            <p className="text-[10px] text-slate-400 font-medium">{isB2B ? 'Tax Invoices' : 'POS Counter'}</p>
          </button>

          {/* Tile 2: BNPL (Buy Now Pay Later) */}
          <button
            onClick={() => setShowPayLaterModal(true)}
            className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-300 hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col items-center justify-center text-center group"
          >
            <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 group-hover:bg-purple-700 group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-2xs">
              <span className="material-symbols-outlined text-[24px]">handshake</span>
            </div>
            <p className="font-display font-black text-[13px] text-slate-900 group-hover:text-purple-700 transition-colors">
              BNPL
            </p>
            <p className="text-[10px] text-slate-400 font-medium">Pay Later</p>
          </button>

          {/* Tile 3: Check Inventory */}
          <button
            onClick={() => navigate('/vendor/inventory')}
            className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-300 hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col items-center justify-center text-center group"
          >
            <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 group-hover:bg-purple-700 group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-2xs">
              <span className="material-symbols-outlined text-[24px]">inventory_2</span>
            </div>
            <p className="font-display font-black text-[13px] text-slate-900 group-hover:text-purple-700 transition-colors">
              Check Inventory
            </p>
            <p className="text-[10px] text-slate-400 font-medium">Stock Levels</p>
          </button>

          {/* Tile 4: Manage Orders & Delivery */}
          <button
            onClick={() => navigate('/vendor/orders')}
            className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-300 hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col items-center justify-center text-center group"
          >
            <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 group-hover:bg-purple-700 group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-2xs">
              <span className="material-symbols-outlined text-[24px]">local_shipping</span>
            </div>
            <p className="font-display font-black text-[12.5px] text-slate-900 leading-tight group-hover:text-purple-700 transition-colors">
              {isB2B ? 'Purchase Orders' : 'Manage Orders & delivery'}
            </p>
            <p className="text-[10px] text-slate-400 font-medium mt-0.5">{isB2B ? 'Retailer Orders' : 'Live Delivery'}</p>
          </button>

          {/* Tile 5: GST & Tax */}
          <button
            onClick={() => navigate('/vendor/gst')}
            className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-300 hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col items-center justify-center text-center group"
          >
            <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 group-hover:bg-purple-700 group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-2xs">
              <span className="material-symbols-outlined text-[24px]">bar_chart</span>
            </div>
            <p className="font-display font-black text-[13px] text-slate-900 group-hover:text-purple-700 transition-colors">
              Gst & Tax
            </p>
            <p className="text-[10px] text-slate-400 font-medium">Auto File & ITC</p>
          </button>

          {/* Tile 6: Picking/Putting/Audit */}
          <button
            onClick={() => navigate('/vendor/billing?tab=ledger')}
            className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-300 hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col items-center justify-center text-center group"
          >
            <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 group-hover:bg-purple-700 group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-2xs">
              <span className="material-symbols-outlined text-[24px]">checklist</span>
            </div>
            <p className="font-display font-black text-[12.5px] text-slate-900 leading-tight group-hover:text-purple-700 transition-colors">
              Picking/ Putting/ Audit
            </p>
            <p className="text-[10px] text-slate-400 font-medium mt-0.5">Stock Audit</p>
          </button>
        </div>

        {/* ── 5. NEED HELP? CONTACT SUPPORT CARD (Matching Reference Screen 1) ── */}
        <div
          onClick={() => navigate('/vendor/support')}
          className="bg-white rounded-2xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs hover:border-purple-200 transition-all cursor-pointer flex items-center justify-between gap-3 group"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-purple-50 text-purple-700 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[22px]">headphones</span>
            </div>
            <div>
              <p className="font-bold text-[13.5px] text-slate-900 group-hover:text-purple-700 transition-colors">
                Need Help?
              </p>
              <p className="text-[11.5px] text-slate-500">Contact Support • Call {helplinePhone}</p>
            </div>
          </div>
          <span className="material-symbols-outlined text-slate-400 group-hover:text-purple-700 group-hover:translate-x-0.5 transition-all">
            chevron_right
          </span>
        </div>
      </div>

      {/* ── ADDITIONAL VENDOR ADVANCED PANELS (Kept for Full Functionality) ── */}
      <div className="w-full space-y-3 pt-2">
        {/* Store Stories Bar */}
        <div className="bg-white rounded-2xl p-3 border border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="material-symbols-outlined text-[22px] text-purple-700">history_toggle_off</span>
            <div>
              <p className="font-bold text-[13px] text-slate-900">24-Hour Store Stories</p>
              <p className="text-[11px] text-slate-500">Post photos, daily discounts and deals</p>
            </div>
          </div>
          <button
            onClick={() => setShowStoriesModal(true)}
            className="px-3 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 font-bold text-xs cursor-pointer"
          >
            + Add Story
          </button>
        </div>

        {/* B2B Merchant Payment */}
        <div
          onClick={() => navigate('/vendor/merchant-payment')}
          className="bg-gradient-to-r from-purple-900 to-indigo-950 text-white rounded-2xl p-3.5 flex items-center justify-between gap-3 cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <span className="material-symbols-outlined text-[24px] text-amber-300">swap_horiz</span>
            <div>
              <p className="font-bold text-[13.5px]">B2B Merchant Payment</p>
              <p className="text-[11px] text-purple-200">Pay wholesalers directly and claim cashback</p>
            </div>
          </div>
          <span className="material-symbols-outlined text-purple-300">chevron_right</span>
        </div>
      </div>

      {/* Packages coming back to the store */}
      {returningOrders.map((r) => (
        <div key={r.orderId} className="p-4 rounded-2xl bg-amber-50 border-2 border-amber-300 flex items-start gap-3">
          <span className="material-symbols-outlined text-amber-700 text-[24px]">assignment_return</span>
          <div className="flex-1 min-w-0 text-[13px] text-amber-950">
            <p className="font-black">Order #{r.orderId} is being returned to your store</p>
            <p className="mt-0.5">{r.reason}</p>
            {r.items?.length > 0 && (
              <p className="mt-1 text-[12px] text-amber-900">
                {r.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}
              </p>
            )}
            <p className="mt-1 text-[12px]">
              Rider: <strong>{r.riderName}</strong>
              {r.riderPhone && (
                <a href={`tel:${r.riderPhone}`} className="ml-2 font-bold text-amber-800 underline">
                  Call
                </a>
              )}
            </p>
          </div>
          <button
            onClick={() => setReturningOrders((prev) => prev.filter((x) => x.orderId !== r.orderId))}
            className="w-8 h-8 rounded-full hover:bg-amber-100 flex items-center justify-center cursor-pointer shrink-0"
            aria-label="Dismiss"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
      ))}

      {/* Monthly free-order usage for the current billing cycle */}
      {subscriptionInfo?.isSubActive && <OrderUsageCard compact />}

      {/* Alert 3: Active Subscription & Zero Wallet Warning */}
      {subscriptionInfo?.effectiveStatus === 'ACTIVE' && (
        <div className="space-y-2.5">
          {/* Active plan chip */}
          <div className="bg-gradient-to-r from-primary/[0.08] via-primary/[0.04] to-transparent border border-primary/20 rounded-2xl p-3 sm:p-3.5 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <span className="w-2.5 h-2.5 rounded-full bg-primary animate-pulse"></span>
              <div>
                <p className="text-[12px] font-bold text-on-surface flex items-center gap-1.5">
                  <span>{t('Subscription Active')}</span>
                  <span className="text-[10px] font-bold bg-primary/10 text-primary border border-primary/20 px-2 py-0.5 rounded-md">
                    {subscriptionInfo.planType} Plan
                  </span>
                </p>
                {subscriptionInfo.expiresAt && (
                  <p className="text-[10.5px] text-on-surface-variant mt-0.5">
                    Renews on {new Date(subscriptionInfo.expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                  </p>
                )}
              </div>
            </div>
            <button
              onClick={() => navigate('/vendor/subscription')}
              className="text-[11.5px] font-bold text-primary hover:underline cursor-pointer"
            >
              {t('Manage')}
            </button>
          </div>

        </div>
      )}

      {/* Store Stories Widget - Aesthetic & Theme-Colored */}
      <div className="bg-gradient-to-r from-primary/[0.07] via-white to-primary/[0.02] border border-primary/20 rounded-2xl p-3.5 sm:p-4 shadow-[0_2px_12px_rgba(96,0,218,0.04)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-tr from-[#16082f] to-[#6000da] p-0.5 flex-shrink-0 shadow-sm">
            <div className="w-full h-full rounded-[14px] bg-white flex items-center justify-center text-primary font-bold">
              <span className="material-symbols-outlined text-[22px]">auto_stories</span>
            </div>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <h3 className="font-bold text-[13.5px] text-on-surface leading-tight">{t('Store Stories')}</h3>
              <span className="text-[9.5px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20">
                {t('24h Deals')}
              </span>
            </div>
            <p className="text-[11.5px] text-on-surface-variant mt-0.5 truncate">
              {t('Post daily offers, deals & photos to attract nearby customers')}
            </p>
          </div>
        </div>

        <button
          onClick={() => setShowStoriesModal(true)}
          className="px-4 py-2 rounded-xl bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white font-bold text-[12px] shadow-sm hover:shadow active:scale-95 transition-all flex items-center gap-1.5 cursor-pointer flex-shrink-0 ml-2"
        >
          <span className="material-symbols-outlined text-[16px]">add</span>
          <span>{t('Add Story')}</span>
        </button>
      </div>

      {/* Quick Actions Toolbar - Clean B2B & In-Store Actions */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3 mx-auto w-full">
        {/* 1. Merchant Payment */}
        <button
          onClick={() => navigate('/vendor/merchant-payment')}
          className="group relative flex flex-col items-center justify-center p-3 sm:p-3.5 rounded-2xl bg-white border border-primary/25 hover:border-primary shadow-[0_2px_10px_rgba(96,0,218,0.04)] hover:shadow-[0_4px_16px_rgba(96,0,218,0.1)] active:scale-[0.98] transition-all cursor-pointer text-center"
        >
          <span className="absolute top-2 right-2 text-[8px] sm:text-[8.5px] font-extrabold text-purple-700 bg-purple-50 border border-purple-200 px-1.5 py-0.5 rounded-md uppercase">
            {t('B2B')}
          </span>
          <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-gradient-to-tr from-[#16082f] to-[#6000da] text-white group-hover:scale-105 transition-all flex items-center justify-center mb-2 shadow-xs">
            <span className="material-symbols-outlined text-[20px]">swap_horiz</span>
          </div>
          <p className="text-[12px] sm:text-[13px] font-bold text-on-surface leading-tight group-hover:text-primary transition-colors">{t('Merchant Payment')}</p>
          <p className="text-[10px] sm:text-[10.5px] text-on-surface-variant font-medium mt-0.5">{t('Pay Supplier')}</p>
        </button>

        {/* 2. Re-Purchase (Replaces GST & Tax, strictly for B2B supplier reordering) */}
        <button
          onClick={() => setShowRepurchaseModal(true)}
          className="group relative flex flex-col items-center justify-center p-3 sm:p-3.5 rounded-2xl bg-white border border-purple-300 hover:border-purple-600 shadow-[0_2px_10px_rgba(96,0,218,0.04)] hover:shadow-[0_4px_16px_rgba(96,0,218,0.1)] active:scale-[0.98] transition-all cursor-pointer text-center ring-1 ring-purple-100"
        >
          <span className="absolute top-2 right-2 text-[8px] sm:text-[8.5px] font-extrabold text-purple-700 bg-purple-50 border border-purple-200 px-1.5 py-0.5 rounded-md uppercase">
            {t('B2B')}
          </span>
          <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-gradient-to-tr from-[#16082f] to-[#6000da] text-white group-hover:scale-105 transition-all flex items-center justify-center mb-2 shadow-xs">
            <span className="material-symbols-outlined text-[20px]">repeat</span>
          </div>
          <p className="text-[12px] sm:text-[13px] font-bold text-on-surface leading-tight group-hover:text-primary transition-colors">{t('Re-Purchase')}</p>
          <p className="text-[10px] sm:text-[10.5px] text-on-surface-variant font-medium mt-0.5">{t('Reorder Stock')}</p>
        </button>

        {/* 3. Store QR */}
        <button
          onClick={() => setShowQRModal(true)}
          className="group relative flex flex-col items-center justify-center p-3 sm:p-3.5 rounded-2xl bg-white border border-primary/15 hover:border-primary/40 shadow-[0_2px_10px_rgba(96,0,218,0.03)] hover:shadow-[0_4px_16px_rgba(96,0,218,0.08)] active:scale-[0.98] transition-all cursor-pointer text-center"
        >
          <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-primary/10 text-primary group-hover:bg-primary group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-xs">
            <span className="material-symbols-outlined text-[20px]" style={{ fontVariationSettings: "'FILL' 1" }}>qr_code_2</span>
          </div>
          <p className="text-[12px] sm:text-[13px] font-bold text-on-surface leading-tight group-hover:text-primary transition-colors">{t('Store QR')}</p>
          <p className="text-[10px] sm:text-[10.5px] text-on-surface-variant font-medium mt-0.5">{t('Standee')}</p>
        </button>

        {/* 4. B2B Invoices (Replaces Pay Later) */}
        <button
          onClick={() => navigate('/vendor/billing')}
          className="group relative flex flex-col items-center justify-center p-3 sm:p-3.5 rounded-2xl bg-white border border-primary/15 hover:border-primary/40 shadow-[0_2px_10px_rgba(96,0,218,0.03)] hover:shadow-[0_4px_16px_rgba(96,0,218,0.08)] active:scale-[0.98] transition-all cursor-pointer text-center"
        >
          <span className="absolute top-2 right-2 text-[8px] sm:text-[8.5px] font-extrabold text-purple-700 bg-purple-50 border border-purple-200 px-1.5 py-0.5 rounded-md uppercase">
            {t('Invoices')}
          </span>
          <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-primary/10 text-primary group-hover:bg-primary group-hover:text-white transition-all flex items-center justify-center mb-2 shadow-xs">
            <span className="material-symbols-outlined text-[20px]">receipt_long</span>
          </div>
          <p className="text-[12px] sm:text-[13px] font-bold text-on-surface leading-tight group-hover:text-primary transition-colors">{t('B2B Invoices')}</p>
          <p className="text-[10px] sm:text-[10.5px] text-on-surface-variant font-medium mt-0.5">{t('Tax Invoices')}</p>
        </button>
      </div>

      {/* Stats Grid - Aesthetic Theme Accents & Responsive Layout */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3.5">
        {stats.map((stat) => (
          <div
            key={stat.id}
            onClick={() => {
              if (stat.onClick) {
                stat.onClick();
              } else if (stat.link) {
                navigate(stat.link);
              }
            }}
            className={`bg-white rounded-2xl p-3.5 sm:p-4 border shadow-[0_2px_10px_rgba(22,8,47,0.03)] hover:shadow-md transition-all active:scale-[0.98] cursor-pointer flex flex-col justify-between group ${
              stat.id === 'today-sales'
                ? 'border-primary/35 ring-1 ring-primary/20 bg-gradient-to-br from-white via-white to-primary/[0.04]'
                : 'border-primary/15 hover:border-primary/35'
            }`}
          >
            <div>
              <div className="flex justify-between items-start mb-2.5">
                <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-primary/10 text-primary group-hover:bg-primary group-hover:text-white transition-colors flex items-center justify-center shadow-2xs">
                  <span className="material-symbols-outlined text-[18px]">{stat.icon}</span>
                </div>
                <span className={`text-[10px] font-bold tracking-wide px-2.5 py-0.5 rounded-full flex items-center gap-1.5 ${
                  stat.isLive
                    ? 'text-primary bg-primary/10 border border-primary/25'
                    : 'text-on-surface-variant bg-surface-container'
                }`}>
                  {stat.isLive && (
                    <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse"></span>
                  )}
                  {stat.trend}
                </span>
              </div>
              <p className="text-[11px] sm:text-[11.5px] font-bold text-on-surface-variant leading-tight mb-1">{stat.label}</p>
              <h3 className="text-[20px] sm:text-[22px] font-black text-on-surface leading-none tracking-tight">{stat.value}</h3>
            </div>

            {stat.id === 'today-sales' && (
              <div className="mt-3 pt-2.5 border-t border-primary/10 flex items-center justify-between text-[11px] font-medium">
                <span className="flex items-center gap-1 text-on-surface-variant">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                  <span>{t('Cash')}: <strong className="text-on-surface font-bold">₹{(stat.cash || 0).toLocaleString('en-IN')}</strong></span>
                </span>
                <span className="flex items-center gap-1 text-on-surface-variant">
                  <span className="w-1.5 h-1.5 rounded-full bg-primary"></span>
                  <span>{t('Digital')}: <strong className="text-on-surface font-bold">₹{(stat.digital || 0).toLocaleString('en-IN')}</strong></span>
                </span>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Credit & Working Capital Services - Signature Theme Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 sm:gap-4">
        {/* Card 1: Shop & Pay Later */}
        <div 
          onClick={() => setShowPayLaterModal(true)}
          className="group bg-gradient-to-br from-[#16082f] via-[#1f0a42] to-[#2e0075] text-white rounded-2xl p-4 sm:p-5 border border-primary/30 shadow-[0_4px_20px_rgba(22,8,47,0.12)] relative overflow-hidden cursor-pointer hover:border-primary/60 transition-all active:scale-[0.99] flex flex-col justify-between"
        >
          <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full bg-[#6000da]/25 blur-2xl pointer-events-none"></div>

          <div className="relative z-10">
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-white/10 border border-white/15 backdrop-blur-sm flex items-center justify-center text-white shrink-0 group-hover:scale-105 transition-transform">
                <span className="material-symbols-outlined text-[20px]">credit_score</span>
              </div>
              <span className="text-[9.5px] font-bold uppercase tracking-wider bg-white/15 text-purple-100 px-2.5 py-0.5 rounded-full border border-white/15 backdrop-blur-sm">
                {t('Coming Soon')}
              </span>
            </div>
            <div className="mt-3">
              <h4 className="font-extrabold text-[15px] text-white leading-tight">{t('Shop & Pay Later')}</h4>
              <p className="text-[12px] text-purple-200/80 mt-1 leading-relaxed">
                {t('Instant working capital credit limit up to ₹25,000 for your daily store purchases & stock.')}
              </p>
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between relative z-10">
            <span className="text-[11px] font-semibold text-purple-200/90">{t('Credit Limit: Up to ₹25k')}</span>
            <div className="px-3.5 py-1.5 rounded-xl bg-white text-[#16082f] font-bold text-[11.5px] shadow-sm group-hover:bg-purple-50 transition-colors flex items-center gap-1 shrink-0">
              <span>{t('Check Limit')}</span>
              <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
            </div>
          </div>
        </div>

        {/* Card 2: Merchant Business Loan */}
        <div 
          onClick={() => setShowLoanModal(true)}
          className="group bg-gradient-to-br from-[#16082f] via-[#1f0a42] to-[#2e0075] text-white rounded-2xl p-4 sm:p-5 border border-primary/30 shadow-[0_4px_20px_rgba(22,8,47,0.12)] relative overflow-hidden cursor-pointer hover:border-primary/60 transition-all active:scale-[0.99] flex flex-col justify-between"
        >
          <div className="absolute -top-10 -right-10 w-28 h-28 rounded-full bg-[#6000da]/25 blur-2xl pointer-events-none"></div>

          <div className="relative z-10">
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-white/10 border border-white/15 backdrop-blur-sm flex items-center justify-center text-white shrink-0 group-hover:scale-105 transition-transform">
                <span className="material-symbols-outlined text-[20px]">payments</span>
              </div>
              <span className="text-[9.5px] font-bold uppercase tracking-wider bg-white/15 text-purple-100 px-2.5 py-0.5 rounded-full border border-white/15 backdrop-blur-sm">
                {t('Coming Soon')}
              </span>
            </div>
            <div className="mt-3">
              <h4 className="font-extrabold text-[15px] text-white leading-tight">{t('Merchant Business Loan')}</h4>
              <p className="text-[12px] text-purple-200/80 mt-1 leading-relaxed">
                {t('Unsecured business growth capital up to ₹25L with 0% property collateral & micro-deductions.')}
              </p>
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between relative z-10">
            <span className="text-[11px] font-semibold text-purple-200/90">{t('0% Property Collateral')}</span>
            <div className="px-3.5 py-1.5 rounded-xl bg-white text-[#16082f] font-bold text-[11.5px] shadow-sm group-hover:bg-purple-50 transition-colors flex items-center gap-1 shrink-0">
              <span>{t('Apply Loan')}</span>
              <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
            </div>
          </div>
        </div>
      </div>

      {/* ───────────────────────────────────────────────────────────── */}
      {/* LIVE CUSTOMER ORDERS (PRODUCT ORDERS) */}
      {/* ───────────────────────────────────────────────────────────── */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse"></span>
            <h3 className="font-display text-[16px] font-bold text-on-surface">
              {isB2B ? t('Live Merchant Purchase Orders') : t('Live Customer Orders')} ({dashboardOrders.length})
            </h3>
          </div>
          <button
            onClick={() => navigate('/vendor/requests')}
            className="text-[12px] text-primary font-bold cursor-pointer hover:underline flex items-center gap-1"
          >
            <span>{isB2B ? t('View All Purchase Orders') : t('View All Orders')}</span>
            <span className="material-symbols-outlined text-[15px]">arrow_forward</span>
          </button>
        </div>

        {isOrdersLoading ? (
          <div className="bg-white rounded-2xl border border-primary/10 p-6 text-center text-[12px] text-slate-500 font-bold">
            Loading orders...
          </div>
        ) : dashboardOrders.length === 0 ? (
          <div className="bg-white rounded-2xl border border-primary/10 p-6 text-center shadow-[0_2px_8px_rgba(22,8,47,0.02)] space-y-2">
            <div className="w-12 h-12 bg-purple-50 text-primary rounded-full flex items-center justify-center mx-auto">
              <span className="material-symbols-outlined text-[24px]">shopping_bag</span>
            </div>
            <p className="text-[12.5px] font-bold text-slate-800">
              {isB2B ? t('No live merchant purchase orders right now') : t('No live customer orders right now')}
            </p>
            <p className="text-[11.5px] text-slate-500 max-w-xs mx-auto">
              {isB2B
                ? 'When retailers place purchase orders from your factory/wholesale stock, they will appear here live.'
                : 'When customers place delivery or pickup orders from your store, they will appear here live.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {dashboardOrders.slice(0, 4).map((order) => {
              const isDelivered = order.orderStatus === 'DELIVERED';
              const isCancelled = order.orderStatus === 'CANCELLED';
              const isPlaced = order.orderStatus === 'PLACED';

              return (
                <div
                  key={order._id || order.orderId}
                  className={`rounded-2xl border p-4 transition-all space-y-3 shadow-2xs ${
                    isPlaced
                      ? 'bg-amber-50/40 border-amber-300 ring-1 ring-amber-300'
                      : isCancelled
                      ? 'bg-rose-50/30 border-rose-200'
                      : isDelivered
                      ? 'bg-emerald-50/30 border-emerald-200'
                      : 'bg-white border-slate-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-display font-black text-[13.5px] text-slate-900">
                          #{order.orderId}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[9.5px] font-black uppercase tracking-wider ${
                            isPlaced
                              ? 'bg-amber-500 text-white animate-pulse'
                              : isCancelled
                              ? 'bg-rose-100 text-rose-800'
                              : isDelivered
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-indigo-100 text-indigo-800'
                          }`}
                        >
                          {order.orderStatus.replace('_', ' ')}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {order.customerName} ({order.customerPhone})
                      </p>
                      {order.createdAt && (
                        <p className="text-[10px] text-slate-400 font-semibold mt-0.5 flex items-center gap-1">
                          <span className="material-symbols-outlined text-[12px]">schedule</span>
                          <span>{formatOrderTime(order.createdAt)}</span>
                        </p>
                      )}
                      {order.deliverySchedule?.deliveryType === 'SCHEDULED' && (
                        <span className="inline-flex items-center gap-1 text-[9.5px] font-bold text-amber-900 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded-md mt-1">
                          <span className="material-symbols-outlined text-[11px] text-amber-700">calendar_clock</span>
                          <span>Scheduled: {order.deliverySchedule.scheduledDate ? `${order.deliverySchedule.scheduledDate} • ` : ''}{order.deliverySchedule.scheduledSlot || 'Scheduled'}</span>
                        </span>
                      )}
                    </div>

                    <div className="text-right">
                      <p className="font-mono font-black text-[15px] text-slate-900">
                        ₹{order.finalPayableAmount || order.totalAmount}
                      </p>
                      <span className="text-[9.5px] font-extrabold text-primary bg-purple-50 px-1.5 py-0.5 rounded">
                        +{order.totalCashbackPoints} Pts CB
                      </span>
                    </div>
                  </div>

                  {/* Items summary */}
                  <div className="bg-slate-50/80 rounded-xl p-2.5 text-[11.5px] space-y-1">
                    <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                      {order.items?.length || 0} Products
                    </p>
                    <p className="text-slate-700 font-medium truncate">
                      {order.items?.map((it) => `${it.name} (x${it.quantity})`).join(', ') || 'Order details'}
                    </p>
                  </div>

                  {/* Rejections warning */}
                  {order.riderRejections && order.riderRejections.length > 0 && !isDelivered && !isCancelled && (
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-2 text-[11px] text-amber-900">
                      ⚠️ Rider declined: "{order.riderRejections[order.riderRejections.length - 1]?.reason || 'Not available'}". Searching next rider...
                    </div>
                  )}

                  {/* Auto-dispatch / Rider info badge */}
                  {(order.orderStatus === 'CONFIRMED' || order.orderStatus === 'PREPARING' || order.orderStatus === 'READY_FOR_PICKUP') && (
                    <div className="bg-purple-50/70 border border-purple-200/80 rounded-xl px-2.5 py-1.5 flex items-center justify-between text-[11px]">
                      {order.fulfillmentType === 'pickup' ? (
                        <span className="flex items-center gap-1.5 text-amber-900 font-bold truncate">
                          <span className="material-symbols-outlined text-[15px] text-amber-600">storefront</span>
                          <span>Counter Pickup Order</span>
                        </span>
                      ) : order.riderDetails?.name ? (
                        <span className="flex items-center gap-1.5 text-purple-900 font-bold truncate">
                          <span className="material-symbols-outlined text-[15px] text-purple-600">two_wheeler</span>
                          <span>Rider: {order.riderDetails.name} ({order.riderDetails.phone || 'Assigned'})</span>
                        </span>
                      ) : (
                        <span className="flex items-center gap-1.5 text-purple-900 font-bold">
                          <span className="w-2 h-2 rounded-full bg-primary animate-ping"></span>
                          <span>Auto-dispatching to nearby riders...</span>
                        </span>
                      )}
                      <span className="text-[10px] text-purple-700 font-semibold uppercase">{order.orderStatus.replace(/_/g, ' ')}</span>
                    </div>
                  )}

                  {/* Rider handover code — delivery orders only. A self-pickup
                      order has no rider; the customer's own code is verified at
                      the counter instead. */}
                  {order.fulfillmentType !== 'pickup' &&
                    (order.orderStatus === 'CONFIRMED' || order.orderStatus === 'PREPARING' || order.orderStatus === 'READY_FOR_PICKUP' || order.orderStatus === 'RIDER_ASSIGNED') && (
                    <div className="bg-amber-50/80 border border-amber-300 rounded-xl px-3 py-2 flex items-center justify-between shadow-2xs">
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-[18px] text-amber-700">key</span>
                        <div>
                          <span className="text-[11px] font-bold text-slate-700">Store Pickup OTP: </span>
                          <span className="text-sm font-mono font-black text-amber-950 bg-amber-200/70 px-2 py-0.5 rounded-lg tracking-wider">
                            {order.pickupOtp || order.riderDetails?.pickupOtp || String(order.orderId).slice(-4)}
                          </span>
                        </div>
                      </div>
                      <span className="text-[10px] font-bold text-amber-800">Share with rider on pickup</span>
                    </div>
                  )}

                  {/* Out for delivery / Rider info badge */}
                  {(order.orderStatus === 'OUT_FOR_DELIVERY' || order.orderStatus === 'RIDER_ASSIGNED') && (
                    <div className="bg-indigo-50/70 border border-indigo-200/80 rounded-xl px-2.5 py-1.5 flex items-center justify-between text-[11px]">
                      <span className="flex items-center gap-1.5 text-indigo-950 font-bold truncate">
                        <span className="material-symbols-outlined text-[15px] text-indigo-600">two_wheeler</span>
                        <span>Rider: {order.riderDetails?.name || 'Assigned'} ({order.riderDetails?.phone || 'On the way'})</span>
                      </span>
                      {order.riderDetails?.pickupProofImage ? (
                        <span className="text-[10px] text-emerald-700 font-extrabold flex items-center gap-0.5 shrink-0">
                          <span className="material-symbols-outlined text-[12px] text-emerald-600">verified</span>
                          <span>Proof Attached</span>
                        </span>
                      ) : (
                        <span className="text-[10px] text-indigo-700 font-semibold uppercase">
                          {order.orderStatus.replace(/_/g, ' ')}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Terminal state: no action needed, just show final status */}
                  {(isDelivered || isCancelled) ? (
                    <div
                      className={`rounded-xl px-3 py-2 flex items-center gap-2 border ${
                        isDelivered
                          ? 'bg-emerald-50/80 border-emerald-200'
                          : 'bg-rose-50/80 border-rose-200'
                      }`}
                    >
                      <span
                        className={`material-symbols-outlined text-[18px] ${
                          isDelivered ? 'text-emerald-600' : 'text-rose-600'
                        }`}
                      >
                        {isDelivered ? 'task_alt' : 'cancel'}
                      </span>
                      <div className="min-w-0">
                        <p
                          className={`text-[12px] font-black leading-tight ${
                            isDelivered ? 'text-emerald-900' : 'text-rose-900'
                          }`}
                        >
                          {isDelivered ? 'Order Delivered' : 'Order Cancelled'}
                        </p>
                        <p
                          className={`text-[10px] font-semibold truncate ${
                            isDelivered ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {isDelivered
                            ? `Completed${order.deliveredAt ? ` • ${formatOrderTime(order.deliveredAt)}` : ''}`
                            : order.cancellationReason || 'This order was cancelled'}
                        </p>
                      </div>
                    </div>
                  ) : (
                  /* Action buttons */
                  <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
                    {isStoreUpiUnconfirmed(order) && <UpiPaymentConfirm order={order} onUpdated={handleUpiAnswered} />}
                    {isPlaced && !isStoreUpiUnconfirmed(order) && (
                      <button
                        disabled={isAcceptingOrder}
                        onClick={() => handleQuickAcceptOrder(order.orderId)}
                        className="flex-1 py-2 px-3 rounded-xl btn-primary-gradient text-white font-bold text-[11.5px] flex items-center justify-center gap-1 shadow-xs cursor-pointer active:scale-95 transition-all"
                      >
                        <span className="material-symbols-outlined text-[15px]">check_circle</span>
                        <span>{isAcceptingOrder ? 'Accepting...' : 'Accept & Prepare'}</span>
                      </button>
                    )}

                    <button
                      onClick={() => navigate('/vendor/requests')}
                      className={`py-2 px-3 rounded-xl font-bold text-[11.5px] flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-all ${
                        isPlaced
                          ? 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                          : 'w-full btn-primary-gradient text-white'
                      }`}
                    >
                      <span>Manage Order</span>
                      <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
                    </button>
                  </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Action Required (Pending Approvals) */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-[16px] font-bold text-on-surface">{t('Action Required')}</h3>
          <button
            onClick={() => navigate('/vendor/requests')}
            className="text-[12px] text-primary font-bold cursor-pointer hover:underline"
          >
            {t('View All')}
          </button>
        </div>

        <div className="space-y-3">
          {pendingRequests.length === 0 ? (
            <div className="bg-white rounded-2xl border border-primary/10 p-6 text-center shadow-[0_2px_8px_rgba(22,8,47,0.02)]">
              <p className="text-[12px] text-on-surface-variant">{t('No pending requests')}</p>
            </div>
          ) : pendingRequests.slice(0, 3).map(req => {
            const isPendingCashOtp = !!(req.verificationCode && req.status === 'Pending');
            const isApproved = req.status === 'Approved';

            return (
              <div 
                key={req._id} 
                className="bg-white rounded-2xl border border-primary/15 shadow-[0_2px_12px_rgba(22,8,47,0.03)] p-4 sm:p-4.5 transition-all"
              >
                <div className="flex gap-3.5 items-start">
                  <div className="w-11 h-11 rounded-xl bg-primary/10 text-primary border border-primary/20 flex items-center justify-center font-bold text-sm shrink-0">
                    {req.customerId?.name?.charAt(0) || 'C'}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex justify-between items-start">
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h4 className="font-bold text-[14px] text-on-surface truncate">
                            {req.customerId?.name || req.customerId?.phone}
                          </h4>
                          {isPendingCashOtp && (
                            <span className="px-2.5 py-0.5 rounded-lg bg-primary/10 text-primary border border-primary/20 text-[9.5px] font-bold uppercase tracking-wider">
                              Cash OTP
                            </span>
                          )}
                          {isApproved && (
                            <span className="px-2.5 py-0.5 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 text-[9.5px] font-bold uppercase tracking-wider">
                              Verified
                            </span>
                          )}
                        </div>
                        {req.billNumber && (
                          <p className="text-[11px] font-mono font-medium text-on-surface-variant mt-0.5 flex items-center gap-1">
                            <span className="material-symbols-outlined text-[13px]">tag</span>
                            <span>Bill No: <span className="text-on-surface font-bold">{req.billNumber}</span></span>
                          </p>
                        )}
                      </div>
                      
                      {/* Highlighted Amount */}
                      <div className="text-right">
                        <span className="text-[9.5px] font-bold text-on-surface-variant uppercase block">
                          {t('Bill Amount')}
                        </span>
                        <p className="font-mono font-black text-[16px] text-on-surface">
                          ₹{req.amount?.toLocaleString()}
                        </p>
                      </div>
                    </div>

                    <div className="flex justify-between items-center mt-1.5">
                      <p className="text-[11px] text-on-surface-variant">
                        {new Date(req.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} <span className="mx-1">•</span> <span className="font-bold text-primary">{req.paymentMethod === 'Cash' || req.requestType === 'cash_claim' || !req.paymentMethod || String(req.paymentMethod).toLowerCase().includes('cash') ? t('Cash transaction') : t('Digital transaction')}</span>
                      </p>
                      <span className="text-[10.5px] font-bold text-primary bg-primary/10 px-2.5 py-0.5 rounded-md border border-primary/20">
                        {t('Cashback')}: ₹{(req.amount * (cashbackRate / 100)).toFixed(2)}
                      </span>
                    </div>

                    {/* Highlighted OTP Container with Theme Color */}
                    {req.verificationCode && req.status === 'Pending' && (
                      <div className="mt-3 bg-gradient-to-r from-primary/[0.08] to-primary/[0.03] border border-primary/25 rounded-xl p-3 flex items-center justify-between gap-3">
                        <div>
                          <span className="inline-block px-2 py-0.5 bg-primary text-white text-[9.5px] font-extrabold uppercase rounded-md tracking-wider">
                            {t('Customer OTP Code')}
                          </span>
                          <p className="text-[11.5px] font-semibold text-on-surface mt-1">{t('Tell code to customer')}</p>
                        </div>
                        <span className="text-[22px] font-mono font-black text-primary tracking-[0.25em] bg-white px-3.5 py-1.5 rounded-xl border border-primary/25 shadow-xs select-all">
                          {req.verificationCode}
                        </span>
                      </div>
                    )}

                    {req.billImageUrl && (
                      <div
                        onClick={() => setViewReceiptUrl(req.billImageUrl)}
                        className="mt-3 flex items-center justify-between bg-primary/[0.04] border border-primary/15 rounded-xl p-2.5 cursor-pointer active:scale-[0.98] transition-transform"
                      >
                        <div className="flex items-center gap-1.5 text-on-surface">
                          <span className="material-symbols-outlined text-[15px] text-primary">receipt_long</span>
                          <span className="text-[11px] font-bold">View Attached Receipt</span>
                        </div>
                        <span className="material-symbols-outlined text-[16px] text-primary">visibility</span>
                      </div>
                    )}

                    <div className="flex items-center gap-2 mt-3.5">
                      <button
                        disabled={isProcessing}
                        onClick={() => handleRequestAction(req._id, 'Reject')}
                        className="flex-1 h-9 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[12px] active:scale-95 transition-all disabled:opacity-50 cursor-pointer"
                      >
                        {t('Reject')}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Recent Activity */}
      <div className="space-y-3">
        <h3 className="font-display text-[16px] font-bold text-on-surface">{t('Recent Activity')}</h3>

        <div className="space-y-2.5">
          {recentTransactions.map(tx => (
            <div key={tx.id} className="flex items-center justify-between bg-white p-3.5 sm:p-4 rounded-2xl border border-primary/10 shadow-[0_2px_8px_rgba(22,8,47,0.02)] hover:border-primary/25 transition-all">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
                  tx.status === 'Approved'
                    ? 'bg-emerald-50 text-emerald-600'
                    : tx.status === 'Rejected'
                    ? 'bg-rose-50 text-rose-600'
                    : 'bg-primary/10 text-primary'
                }`}>
                  <span className="material-symbols-outlined text-[19px]">
                    {tx.status === 'Approved' ? 'check_circle' : tx.status === 'Rejected' ? 'cancel' : 'pending'}
                  </span>
                </div>
                <div>
                  <h3 className="text-[13.5px] font-bold text-on-surface leading-tight">{tx.customer}</h3>
                  <p className="text-[11px] text-on-surface-variant">{tx.id} • {tx.time}</p>
                </div>
              </div>
              <div className="text-right">
                <p className="text-[15px] font-bold text-on-surface">{tx.amount}</p>
                <p className={`text-[10.5px] font-bold ${
                  tx.status === 'Approved' ? 'text-emerald-600' : 'text-on-surface-variant'
                }`}>{tx.status}</p>
              </div>
            </div>
          ))}
          {recentTransactions.length === 0 && (
            <div className="bg-white rounded-2xl border border-primary/10 p-6 text-center text-on-surface-variant text-xs">
              No recent transactions
            </div>
          )}
        </div>
      </div>

      {/* Receipt Modal */}
      {viewReceiptUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm" onClick={() => setViewReceiptUrl(null)}>
          <div className="relative max-w-full max-h-full overflow-hidden flex flex-col items-center">
            <button
              onClick={() => setViewReceiptUrl(null)}
              className="absolute top-2 right-2 w-10 h-10 bg-black/50 rounded-full flex items-center justify-center text-white hover:bg-black/70 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[24px]">close</span>
            </button>
            <img
              src={viewReceiptUrl.startsWith('data:') || viewReceiptUrl.startsWith('http') ? viewReceiptUrl : `${API_BASE_URL.replace('/api', '')}${viewReceiptUrl}`}
              alt="Receipt"
              className="max-w-full max-h-[85vh] object-contain rounded-xl shadow-2xl bg-white"
              onClick={e => e.stopPropagation()}
            />
          </div>
        </div>
      )}

      {/* QR Modal */}
      <VendorQRModal
        isOpen={showQRModal}
        onClose={() => setShowQRModal(false)}
      />

      {/* POS Bill Simulator Modal */}
      {showPosModal && createPortal(
        <div className="fixed inset-0 z-[200] flex items-center justify-center p-3 sm:p-6 bg-black/60 backdrop-blur-sm animate-reveal m-0">
          <div className="bg-white w-full max-w-[340px] rounded-3xl p-4 sm:p-6 shadow-2xl relative mx-auto text-left max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain">
            <button
              onClick={() => { setShowPosModal(false); setGeneratedPosBill(null); }}
              className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full bg-slate-100 hover:bg-slate-200 transition-colors text-slate-600 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>

            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center flex-shrink-0">
                <span className="material-symbols-outlined text-[20px]">point_of_sale</span>
              </div>
              <div>
                <h3 className="font-display font-bold text-[16px] text-on-surface leading-tight">{t('Cash Bill Barcode (> ₹1,000)')}</h3>
                <p className="text-[10.5px] text-emerald-800 font-semibold bg-emerald-50 px-2 py-0.5 rounded-md inline-block mt-0.5">{t('Instant Withdrawable Cashback')}</p>
              </div>
            </div>

            {!generatedPosBill ? (
              <div className="space-y-3.5 pt-1">
                <p className="text-[12px] text-on-surface-variant leading-snug">
                  {t('Enter cash bill amount above ₹1,000 to generate a one-time barcode for the customer to scan for instant cashback.')}
                </p>

                <div>
                  <label className="text-[10.5px] font-bold text-on-surface-variant uppercase tracking-wider block mb-1">
                    {t('Cash Bill Amount (₹)')}
                  </label>
                  <input
                    type="number"
                    value={posAmount}
                    onChange={(e) => setPosAmount(e.target.value)}
                    placeholder="1500"
                    className="w-full h-11 px-3.5 bg-surface-container-low rounded-xl outline-none border border-primary/20 focus:border-primary text-[17px] font-black text-on-surface"
                  />
                </div>

                {/* Quick amount chips */}
                <div className="flex flex-wrap gap-1.5">
                  {[1200, 1500, 2000, 3000, 5000].map((val) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setPosAmount(String(val))}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer transition-all ${
                        posAmount === String(val)
                          ? 'bg-primary text-white shadow-xs'
                          : 'bg-surface-container text-on-surface-variant hover:bg-surface-container-high'
                      }`}
                    >
                      ₹{val.toLocaleString()}
                    </button>
                  ))}
                </div>

                <div className="bg-primary/[0.04] border border-primary/15 rounded-xl p-2.5 text-[11.5px] text-on-surface flex justify-between items-center">
                  <span>{t('Customer Cashback')} ({cashbackRate}%):</span>
                  <span className="font-black text-primary text-[13px]">
                    ₹{((parseFloat(posAmount) || 0) * (cashbackRate / 100)).toFixed(2)}
                  </span>
                </div>

                <button
                  onClick={handleGeneratePosBill}
                  disabled={isGeneratingPos || !posAmount || parseFloat(posAmount) <= 0}
                  className="w-full h-11 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white font-bold text-[13px] rounded-xl shadow-xs active:scale-[0.98] transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {isGeneratingPos ? t('Generating Barcode...') : t('Generate Cash QR Barcode')}
                </button>
              </div>
            ) : (
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 text-center space-y-3">
                <div className="bg-white border border-dashed border-slate-300 rounded-xl p-3.5 shadow-xs flex flex-col items-center">
                  <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider block mb-1">{t('ONE-TIME CASH QR')}</span>
                  <span className="text-[10px] text-emerald-800 font-semibold bg-emerald-50 px-2 py-0.5 rounded-full mb-2">⚡ {t('Instant Withdrawable')}</span>
                  
                  {/* Scannable Visual QR Code Image */}
                  <div className="w-40 h-40 bg-white border border-slate-200 rounded-xl p-2 shadow-inner flex items-center justify-center mb-2">
                    <img
                      src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${generatedPosBill.billCode}`}
                      alt="Printed Bill QR Code"
                      className="w-full h-full object-contain"
                    />
                  </div>

                  <div className="text-[16px] font-bold tracking-widest text-slate-900 bg-slate-100 py-1.5 px-3 rounded-lg my-1 select-all w-full font-mono">
                    {generatedPosBill.billCode}
                  </div>
                  <div className="flex justify-between w-full text-[12px] font-bold text-on-surface mt-2 px-1">
                    <span>{t('Bill')}: ₹{generatedPosBill.amount}</span>
                    <span className="text-green-600 font-black">{t('Cashback')}: ₹{((generatedPosBill.amount * (generatedPosBill.cashbackRate / 100))).toFixed(2)}</span>
                  </div>
                </div>
                <p className="text-[11px] text-on-surface-variant leading-tight">
                  {t('Ask customer to scan this qr code with scan & pay in zeebac app to gain instant withdrawable cashback!')}
                </p>
                <button
                  onClick={() => setGeneratedPosBill(null)}
                  className="text-[12px] font-semibold text-slate-800 hover:underline cursor-pointer"
                >
                  {t('Generate Another Bill')}
                </button>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* Store Stories Modal */}
      <StoreStoriesModal
        isOpen={showStoriesModal}
        onClose={() => setShowStoriesModal(false)}
      />

      {/* Vendor Loan Modal */}
      <VendorLoanModal
        isOpen={showLoanModal}
        onClose={() => setShowLoanModal(false)}
      />

      {/* Vendor Shop & Pay Later Modal (Credit limit up to ₹25,000) */}
      <VendorPayLaterModal
        isOpen={showPayLaterModal}
        onClose={() => setShowPayLaterModal(false)}
      />

      {/* Sales & Collections Analytics Modal */}
      <SalesAnalyticsModal
        isOpen={showSalesModal}
        onClose={() => setShowSalesModal(false)}
        initialData={dashboardData?.data}
        storeName={currentUser?.storeName || 'Vendor Store'}
      />

      {/* B2B Re-Purchase Modal (Strictly for Merchants, Wholesalers & Manufacturers) */}
      <B2BRepurchaseModal
        isOpen={showRepurchaseModal}
        onClose={() => setShowRepurchaseModal(false)}
      />

    </div>
  );
}
