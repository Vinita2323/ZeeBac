import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { UserAPI, OrderAPI, API_BASE_URL } from '../../../services/api';
import useAuthStore from '../../../store/useAuthStore';
import BottomNavBar from '../components/common/BottomNavBar';
import { calculateDistance } from '../../../utils/distance';
import NotificationPanel from '../components/common/NotificationPanel';
import useNotifications from '../../../hooks/useNotifications';
import PermissionPrimerModal, { LocationPreview } from '../../../components/common/PermissionPrimerModal';
import { hasSeenPrimer, markPrimerSeen, usePrimerGate, usePrimerSlot, PRIMER_PRIORITY } from '../../../utils/permissionPrimer.util';
import useLanguageStore from '../../../store/useLanguageStore';
import { getSocket } from '../../../services/socket';

const demoShops = [
  {
    _id: 'demo-1',
    zeebacId: 'ZBV-1001',
    storeName: 'Sharma General Store',
    cashbackRate: 3,
    distanceDisplay: '0.6 km',
    cityDisplay: 'Lucknow',
    address: 'Kirana • FMCG • Household, Hazratganj, Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?w=300&auto=format&fit=crop&q=80',
    category: 'Grocery'
  },
  {
    _id: 'demo-2',
    zeebacId: 'ZBV-1002',
    storeName: 'Gupta Kirana Store',
    cashbackRate: 3,
    distanceDisplay: '1.2 km',
    cityDisplay: 'Lucknow',
    address: 'Grocery • Spices • Dairy, Aliganj, Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1542838132-92c53300491e?w=300&auto=format&fit=crop&q=80',
    category: 'Grocery'
  },
  {
    _id: 'demo-3',
    zeebacId: 'ZBV-1003',
    storeName: 'Ravi Super Mart',
    cashbackRate: 3,
    distanceDisplay: '2.4 km',
    cityDisplay: 'Lucknow',
    address: 'Supermarket • FMCG, Gomti Nagar, Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1604719312566-8912e9227c6a?w=300&auto=format&fit=crop&q=80',
    category: 'FMCG'
  },
  {
    _id: 'demo-4',
    zeebacId: 'ZBV-1004',
    storeName: 'Modern Grocery',
    cashbackRate: 3,
    distanceDisplay: '3.1 km',
    cityDisplay: 'Lucknow',
    address: 'Organic & Daily Needs, Indira Nagar, Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1583258292688-d0213dc5a3a8?w=300&auto=format&fit=crop&q=80',
    category: 'Grocery'
  },
  {
    _id: 'demo-5',
    zeebacId: 'ZBV-1005',
    storeName: 'Zebac Store',
    cashbackRate: 3,
    distanceDisplay: '3.8 km',
    cityDisplay: 'Lucknow',
    address: 'Express Mart & FMCG, Hazratganj, Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?w=300&auto=format&fit=crop&q=80',
    category: 'FMCG'
  }
];

const UNPAID_METHODS = ['ONLINE', 'RAZORPAY', 'UPI', 'UPI_INTENT'];
const TERMINAL_STATUSES = ['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'];
// An online order the customer never paid for is abandoned after this long. The
// store never saw it, so it must stop being presented as something to pay.
const ABANDONED_AFTER_MS = 30 * 60 * 1000;
// How long a finished order stays on the home screen after it closes.
const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000;

// True while the customer still owes the payment that places the order.
// A finished order is never "awaiting payment", whatever its payment row says:
// a pickup order is settled in cash at the counter, which closes it without the
// gateway ever being involved.
const isOrderAwaitingPayment = (order) =>
  !TERMINAL_STATUSES.includes(order?.orderStatus) &&
  UNPAID_METHODS.includes(order?.paymentMethod) &&
  order?.paymentStatus !== 'PAID';

/**
 * The order worth showing in the home banner.
 *
 * `orders` arrives newest-first. A live order always wins. An unpaid online
 * order only counts while it is still payable — otherwise an abandoned one
 * would sit on the home screen forever, hiding the order the customer actually
 * has in progress.
 */
const pickBannerOrder = (orders = [], now = Date.now()) => {
  const isLive = (o) => !TERMINAL_STATUSES.includes(o?.orderStatus);
  const isFresh = (o) => now - new Date(o?.createdAt).getTime() < ABANDONED_AFTER_MS;

  // 1. A live order the store has actually received.
  const placed = orders.find((o) => isLive(o) && !isOrderAwaitingPayment(o));
  if (placed) return placed;

  // 2. An online order still waiting to be paid, while that is still useful.
  const payable = orders.find((o) => isLive(o) && isOrderAwaitingPayment(o) && isFresh(o));
  if (payable) return payable;

  // 3. Nothing live — show the most recent order if it only just finished.
  const latest = orders[0];
  if (!latest || isOrderAwaitingPayment(latest)) return null;
  return now - new Date(latest.createdAt).getTime() < RECENT_WINDOW_MS ? latest : null;
};

export default function HomeScreen() {
  const navigate = useNavigate();
  const { language, setLanguage, t } = useLanguageStore();
  const bellRef = useRef(null);
  const [isNotifOpen, setIsNotifOpen] = useState(false);
  const { unreadCount } = useNotifications();

  // The first few of the admin's active categories that actually have a store.
  // Same endpoint the Explore strip uses, so the two can never disagree about
  // what a category is called, which icon it carries or whether it exists.
  const [popularCategories, setPopularCategories] = useState([]);
  useEffect(() => {
    UserAPI.getCategories()
      .then((res) => {
        if (res.success && Array.isArray(res.data)) {
          // The same categories the admin put on top in Explore, so the two
          // screens never disagree about what is prominent.
          const onTop = res.data.filter((c) => c.showInStrip !== false);
          setPopularCategories((onTop.length ? onTop : res.data).slice(0, 4));
        }
      })
      .catch(() => {});
  }, []);


  const handleVendorClick = (vendor) => {
    navigate('/vendor-detail', { state: { vendor } });
  };

  // Same thumbnail resolution order the Shops page uses, so a vendor looks
  // identical in both lists.
  const getVendorThumb = (vendor) => {
    const img =
      vendor.storeLogo ||
      vendor.profilePic ||
      vendor.storeCoverImage ||
      (vendor.storeImages && vendor.storeImages[0]);
    if (!img) return null;
    if (img.startsWith('http') || img.startsWith('data:')) return img;
    return `${API_BASE_URL}${img}`;
  };

  const currentUser = useAuthStore((state) => state.currentUser);
  const [vendors, setVendors] = useState([]);
  const [recentVendors, setRecentVendors] = useState([]);
  const [activeOrder, setActiveOrder] = useState(null);
  // An order row exists before the gateway / UPI payment completes. Until the money
  // is in, it is NOT a placed order and must never be shown as one.
  const isAwaitingPayment = Boolean(activeOrder) && isOrderAwaitingPayment(activeOrder);
  const [isLoading, setIsLoading] = useState(true);
  const [location, setLocation] = useState(null);
  const [homeSearchQuery, setHomeSearchQuery] = useState('');

  // Real-time socket updates for active order
  useEffect(() => {
    let socket;
    try {
      socket = getSocket();
      if (socket) {
        const handleStatus = (data) => {
          if (data?.orderId) {
            setActiveOrder((prev) => {
              if (prev && prev.orderId === data.orderId) {
                return { ...prev, ...data };
              }
              return prev;
            });
          }
        };
        socket.on('order:status_update', handleStatus);
        socket.on('order:rider_assigned', handleStatus);
        socket.on('order:out_for_delivery', handleStatus);
        socket.on('order:delivered', handleStatus);
        socket.on('order:cancelled', handleStatus);
        return () => {
          socket.off('order:status_update', handleStatus);
          socket.off('order:rider_assigned', handleStatus);
          socket.off('order:out_for_delivery', handleStatus);
          socket.off('order:delivered', handleStatus);
          socket.off('order:cancelled', handleStatus);
        };
      }
    } catch (_) {}
  }, []);

  const handleSearchSubmit = (e) => {
    e?.preventDefault();
    if (homeSearchQuery.trim()) {
      navigate('/explore', { state: { searchQuery: homeSearchQuery.trim() } });
    } else {
      navigate('/explore');
    }
  };

  useEffect(() => {
    const fetchData = async () => {
      try {
        // Fetch Active / Recent Order for live tracking banner
        try {
          const ordersRes = await OrderAPI.getMyOrders({ limit: 5 });
          if (ordersRes?.success && Array.isArray(ordersRes.data) && ordersRes.data.length > 0) {
            setActiveOrder(pickBannerOrder(ordersRes.data));
          }
        } catch (ordErr) {
          console.warn("Could not fetch active order for home banner", ordErr);
        }

        // Fetch Recent Vendors
        const recentRes = await UserAPI.getRecentVendors();
        if (recentRes.success) setRecentVendors(recentRes.data || []);

        let lat = null, lng = null;
        const locationAlreadyPrimed = hasSeenPrimer('location');

        // Try getting live location
        if (navigator.geolocation && locationAlreadyPrimed) {
          try {
            const pos = await new Promise((resolve, reject) => {
              navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 3000 });
            });
            lat = pos.coords.latitude;
            lng = pos.coords.longitude;
            localStorage.setItem('zeebac_location', JSON.stringify({ lat, lng }));
          } catch (geoErr) {
            console.warn("Could not get live location on home, using fallback.");
            const stored = localStorage.getItem('zeebac_location');
            if (stored) {
              const parsed = JSON.parse(stored);
              lat = parsed.lat;
              lng = parsed.lng;
            }
          }
        } else if (!locationAlreadyPrimed) {
          // Primer is showing — use any previously cached location meanwhile
          const stored = localStorage.getItem('zeebac_location');
          if (stored) {
            const parsed = JSON.parse(stored);
            lat = parsed.lat;
            lng = parsed.lng;
          }
        }

        let vendorRes;
        if (lat && lng) {
          setLocation({ lat, lng });
          vendorRes = await UserAPI.getNearbyVendors(lat, lng);
        } else {
          vendorRes = await UserAPI.getVendorsByCategory('All');
        }

        if (vendorRes?.success && Array.isArray(vendorRes.data) && vendorRes.data.length > 0) {
          setVendors(vendorRes.data);
        } else {
          const allRes = await UserAPI.getVendorsByCategory('All');
          if (allRes?.success && Array.isArray(allRes.data) && allRes.data.length > 0) {
            setVendors(allRes.data);
          } else {
            setVendors(demoShops);
          }
        }

      } catch (err) {
        console.error('Failed to load home screen data', err);
      } finally {
        setIsLoading(false);
      }
    };
    fetchData();
  }, [currentUser]);

  // Explain why we need location before the native prompt ever fires, the
  // very first time — queued behind any higher-priority primer (e.g. the
  // data-usage consent) via the shared gate instead of stacking on top of it.
  const showLocationPrimer = usePrimerSlot(
    'location',
    PRIMER_PRIORITY.location,
    !!navigator.geolocation && !hasSeenPrimer('location')
  );

  const handleAllowLocation = () => {
    markPrimerSeen('location');
    usePrimerGate.getState().release('location');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        localStorage.setItem('zeebac_location', JSON.stringify(coords));
        setLocation(coords);
        UserAPI.getNearbyVendors(coords.lat, coords.lng).then((res) => {
          if (res?.success && Array.isArray(res.data) && res.data.length > 0) {
            setVendors(res.data);
          } else {
            UserAPI.getVendorsByCategory('All').then((allRes) => {
              if (allRes?.success && Array.isArray(allRes.data) && allRes.data.length > 0) {
                setVendors(allRes.data);
              } else {
                setVendors(demoShops);
              }
            });
          }
        });
      },
      (err) => console.warn('Location permission declined:', err.message),
      { timeout: 5000 }
    );
  };

  const handleSkipLocation = () => {
    markPrimerSeen('location');
    usePrimerGate.getState().release('location');
  };
  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-32 md:pb-24">


      <PermissionPrimerModal
        open={showLocationPrimer}
        visual={<LocationPreview />}
        title="Find deals near you"
        message="Allow location access to see the best cashback offers from stores around you."
        onAllow={handleAllowLocation}
        onSkip={handleSkipLocation}
      />

      {/* Notification Panel (slide-in from right) */}
      <NotificationPanel
        isOpen={isNotifOpen}
        onClose={() => setIsNotifOpen(false)}
        triggerRef={bellRef}
      />

      {/* ── TOP HEADER BAR (ZEEBAC LOGO, CHAT & NOTIFICATIONS) ── */}
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-md px-4 py-2.5 border-b border-slate-100 shadow-2xs">
        <div className="app-container flex items-center justify-between">
          {/* Left: ZeeBac Logo */}
          <div
            onClick={() => navigate('/home')}
            className="flex items-center gap-2 cursor-pointer active:scale-95 transition-transform"
          >
            <img
              alt="ZeeBac Logo"
              src="/Logo (6).png"
              className="h-9 md:h-12 w-auto object-contain"
            />
          </div>

          {/* Right: Chat Support & Notifications Bell */}
          <div className="flex items-center gap-2 md:gap-4">
            {/* Chat Support */}
            <button
              type="button"
              onClick={() => navigate('/chat')}
              className="w-9 h-9 rounded-full bg-slate-50 hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200/80 flex items-center justify-center transition-all cursor-pointer active:scale-90 shadow-2xs"
              title={t('Chat Support')}
              aria-label="Chat Support"
            >
              <span className="material-symbols-outlined text-[20px]">chat_bubble</span>
            </button>

            {/* Notification Bell with Badge */}
            <button
              ref={bellRef}
              type="button"
              onClick={() => setIsNotifOpen(true)}
              className="relative w-9 h-9 rounded-full bg-slate-50 hover:bg-purple-50 text-slate-700 hover:text-purple-700 border border-slate-200/80 flex items-center justify-center transition-all cursor-pointer active:scale-90 shadow-2xs"
              title={t('Notifications')}
              aria-label="Notifications"
            >
              <span className="material-symbols-outlined text-[20px]">notifications</span>
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[17px] h-[17px] bg-red-500 text-white text-[9.5px] font-black rounded-full flex items-center justify-center px-1 shadow-sm border-2 border-white">
                  {unreadCount > 9 ? '9+' : unreadCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 app-container px-container-margin pt-3 pb-2 space-y-4 text-left">

        {/* Top row: search card + live order (side by side on desktop) */}
        {/* min-w-0 on the grid items: a grid item defaults to min-width:auto and
            will not shrink below its content's intrinsic width. The search
            <input> carries its own default width, which otherwise pushes this
            row — and with it the whole page — wider than the screen. */}
        <div className={`grid gap-4 [&>*]:min-w-0 ${activeOrder ? 'lg:grid-cols-[1.4fr_1fr]' : ''}`}>
        {/* Search Product Card matching Brand Purple Theme */}
        <div className="min-w-0 rounded-3xl p-4 sm:p-5 bg-gradient-to-br from-[#16082f] via-[#2d0554] to-[#6000da] text-white shadow-lg relative overflow-hidden">
          {/* Subtle decorative circles */}
          <div className="absolute -right-8 -top-8 w-32 h-32 rounded-full bg-white/5 pointer-events-none" />
          <div className="absolute -left-6 -bottom-6 w-24 h-24 rounded-full bg-white/5 pointer-events-none" />

          {/* Search Product Bar */}
          <form onSubmit={handleSearchSubmit} className="relative z-10 flex items-center min-w-0">
            <button
              type="submit"
              className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-purple-700 transition-colors cursor-pointer flex items-center justify-center"
              title="Search"
            >
              <span className="material-symbols-outlined text-[20px]">search</span>
            </button>

            <input
              type="text"
              value={homeSearchQuery}
              onChange={(e) => setHomeSearchQuery(e.target.value)}
              placeholder={t('Search products, stores & daily needs...')}
              className="w-full min-w-0 h-11 pl-11 pr-20 bg-white text-slate-900 rounded-full font-medium text-[13.5px] placeholder:text-slate-400 italic shadow-sm outline-none border-2 border-transparent focus:border-purple-300 transition-all"
            />

            <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
              {homeSearchQuery && (
                <button
                  type="button"
                  onClick={() => setHomeSearchQuery('')}
                  className="w-7 h-7 rounded-full hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-colors cursor-pointer"
                  title="Clear"
                >
                  <span className="material-symbols-outlined text-[16px]">close</span>
                </button>
              )}

              <button
                type="submit"
                className="w-8 h-8 rounded-full btn-primary-gradient text-white flex items-center justify-center transition-all cursor-pointer active:scale-95 shadow-xs"
                title="Search"
              >
                <span className="material-symbols-outlined text-[16px]">arrow_forward</span>
              </button>
            </div>
          </form>

          {/* Zeebac Points Balance Quick Link */}
          <div
            onClick={() => navigate('/wallet')}
            className="mt-3 pt-2.5 border-t border-white/15 flex items-center justify-between cursor-pointer group relative z-10"
          >
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-amber-300 text-[18px]">stars</span>
              <span className="text-[11px] text-purple-100 font-bold">Zeebac Points (1 Pt = ₹1)</span>
            </div>
            <div className="flex items-center gap-1 text-white text-[11.5px] font-bold group-hover:text-purple-200 transition-colors">
              <span className="text-amber-300 inline-flex items-center gap-1"><span className="material-symbols-outlined text-[14px]" style={{ fontVariationSettings: "'FILL' 1" }}>star</span> Redeem Points</span>
              <span className="material-symbols-outlined text-[14px]">chevron_right</span>
            </div>
          </div>
        </div>

        {/* Live Order Tracker Banner */}
        {activeOrder && (
          <div
            onClick={() => navigate(`/orders/${activeOrder.orderId}`)}
            className={`text-white p-3.5 lg:p-5 rounded-2xl lg:rounded-3xl shadow-md border flex items-center justify-between gap-3 cursor-pointer transition-all active:scale-[0.99] ${
              isAwaitingPayment
                ? 'bg-gradient-to-r from-amber-600 via-orange-600 to-amber-600 border-amber-300/40 hover:border-amber-200'
                : 'bg-gradient-to-r from-purple-900 via-indigo-950 to-purple-900 border-purple-400/30 hover:border-purple-300'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-purple-500/25 border border-purple-400/40 flex items-center justify-center text-amber-300 shrink-0">
                <span className="material-symbols-outlined text-[22px]">
                  {isAwaitingPayment
                    ? 'shopping_cart_checkout'
                    : activeOrder.fulfillmentType === 'pickup'
                    ? 'storefront'
                    : 'two_wheeler'}
                </span>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className={`text-[9.5px] font-black uppercase tracking-wider px-1.5 py-0.2 rounded ${
                    isAwaitingPayment
                      ? 'bg-white text-amber-700'
                      : activeOrder.orderStatus === 'DELIVERED'
                      ? 'bg-emerald-500 text-white'
                      : activeOrder.orderStatus === 'OUT_FOR_DELIVERY' || activeOrder.orderStatus === 'PICKED_UP'
                      ? 'bg-amber-400 text-purple-950 animate-pulse'
                      : activeOrder.orderStatus === 'READY_FOR_PICKUP'
                      ? 'bg-indigo-400 text-purple-950'
                      : activeOrder.orderStatus === 'CONFIRMED' || activeOrder.orderStatus === 'PREPARING'
                      ? 'bg-purple-300 text-purple-950'
                      : 'bg-white/20 text-white'
                  }`}>
                    {isAwaitingPayment
                      ? 'Checkout Incomplete'
                      : activeOrder.orderStatus === 'READY_FOR_PICKUP'
                      ? (activeOrder.fulfillmentType === 'pickup' ? 'Ready at Counter' : 'Ready for Pickup')
                      : activeOrder.orderStatus === 'OUT_FOR_DELIVERY' || activeOrder.orderStatus === 'PICKED_UP'
                      ? 'Out for Delivery'
                      : activeOrder.orderStatus === 'RIDER_ASSIGNED'
                      ? 'Rider Assigned'
                      : activeOrder.orderStatus === 'CONFIRMED' || activeOrder.orderStatus === 'PREPARING'
                      ? 'Store Preparing'
                      : activeOrder.orderStatus === 'DELIVERED'
                      ? 'Delivered'
                      : 'Order Placed'}
                  </span>
                  {/* No order number while the checkout is unfinished: nothing
                      was placed, so an order id would only confuse. */}
                  {!isAwaitingPayment && (
                    <span className="text-[10.5px] font-mono text-purple-200">#{activeOrder.orderId}</span>
                  )}
                </div>
                <p className="font-display font-black text-[13px] text-white truncate mt-0.5">
                  {activeOrder.storeName || 'Partner Store'}
                </p>
                <p className={`text-[10.5px] truncate ${isAwaitingPayment ? 'text-amber-100' : 'text-purple-200'}`}>
                  {isAwaitingPayment
                    ? `${activeOrder.items?.length || 1} item${(activeOrder.items?.length || 1) > 1 ? 's' : ''} • ₹${
                        activeOrder.finalPayableAmount || activeOrder.totalAmount
                      } — payment not completed`
                    : `₹${activeOrder.finalPayableAmount || activeOrder.totalAmount} • ${activeOrder.items?.length || 1} items`}
                </p>
              </div>
            </div>
            <div
              className={`shrink-0 flex items-center gap-1 bg-white font-black text-[11.5px] px-3 py-1.5 rounded-xl shadow-xs ${
                isAwaitingPayment ? 'text-amber-700' : 'text-purple-900'
              }`}
            >
              <span>{isAwaitingPayment ? 'Complete Payment' : 'Track'}</span>
              <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
            </div>
          </div>
        )}
        </div>

        {/* Quick Actions */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-[15px] font-black text-on-surface">
              {t('Quick Actions')}
            </h2>
          </div>

          {/* Primary 5 Actions: Scan & Pay | My Orders | My QR | Wallet | History */}
          <div className="grid grid-cols-5 gap-1.5 sm:gap-2 lg:gap-4">
            {[
              { label: t('Scan & Pay'), icon: 'qr_code_scanner', onClick: () => navigate('/scan'), bg: 'from-[#16082f] via-[#3b0764] to-[#6000da]' },
              { label: t('My Orders'), icon: 'local_shipping', onClick: () => navigate('/orders'), bg: 'from-[#4c1d95] via-[#6d28d9] to-[#7c3aed]', highlight: Boolean(activeOrder) },
              { label: t('My QR'), icon: 'qr_code_2', onClick: () => navigate('/profile/qr-code'), bg: 'from-[#16082f] via-[#3b0764] to-[#6000da]' },
              { label: t('Wallet'), icon: 'account_balance_wallet', onClick: () => navigate('/wallet'), bg: 'from-[#16082f] via-[#3b0764] to-[#6000da]' },
              { label: t('History'), icon: 'history', onClick: () => navigate('/passbook'), bg: 'from-[#16082f] via-[#3b0764] to-[#6000da]' },
            ].map((action) => (
              <button
                key={action.label}
                onClick={action.onClick}
                className="relative flex flex-col items-center justify-center gap-1.5 py-2.5 lg:py-5 px-0.5 rounded-2xl bg-white/90 hover:bg-white border border-outline-variant/15 shadow-xs hover:shadow-sm transition-all active:scale-[0.94] cursor-pointer"
              >
                <div className={`w-10 h-10 sm:w-11 sm:h-11 rounded-full bg-gradient-to-br ${action.bg} flex items-center justify-center text-white shadow-xs relative`}>
                  <span className="material-symbols-outlined text-[19px] sm:text-[20px]">{action.icon}</span>
                  {action.highlight && (
                    <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-400 ring-2 ring-white animate-ping" />
                  )}
                </div>
                <span className="text-[9.5px] sm:text-[11px] font-bold text-on-surface-variant text-center leading-[1.15] h-[24px] flex items-center justify-center px-0.5">
                  {action.label}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Cashback Banner matching Brand Theme */}
        <div className="rounded-3xl p-4 md:p-6 lg:px-8 bg-gradient-to-r from-purple-50 via-indigo-50/70 to-purple-100/60 border border-purple-200/60 shadow-xs flex items-center justify-between gap-3 relative overflow-hidden">
          <div className="min-w-0 space-y-1.5 z-10">
            <div>
              <p className="font-display font-black text-[17px] md:text-[22px] lg:text-[26px] text-slate-900 leading-tight">
                {t('Get 3%+ Cashback')}
              </p>
              <p className="text-[12px] text-slate-600 font-medium">
                {t('at Zeebac Merchants')}
              </p>
            </div>
            <button
              onClick={() => navigate('/explore')}
              className="px-4 py-2 btn-primary-gradient text-white rounded-full font-black text-[11px] shadow-sm shadow-primary/20 active:scale-95 transition-all cursor-pointer inline-flex items-center gap-1"
            >
              <span>{t('Shop Now')}</span>
              <span className="material-symbols-outlined text-[13px]">arrow_forward</span>
            </button>
          </div>

          {/* Friendly Zeebac Cashback Mascot SVG */}
          <div className="shrink-0 relative z-10 w-24 h-24 md:w-32 md:h-32 flex items-center justify-center">
            <svg viewBox="0 0 100 100" className="w-full h-full drop-shadow-md">
              {/* Leaves */}
              <path d="M 65 30 C 80 15, 85 40, 68 45 Z" fill="#9333ea" />
              <path d="M 25 35 C 10 20, 15 45, 30 50 Z" fill="#7c3aed" />
              {/* Antenna */}
              <circle cx="50" cy="18" r="4" fill="#a855f7" />
              <path d="M 50 18 L 50 26" stroke="#6000da" strokeWidth="2.5" strokeLinecap="round" />
              {/* Head / Monitor */}
              <rect x="22" y="26" width="56" height="46" rx="14" fill="#fb923c" stroke="#ea580c" strokeWidth="2" />
              {/* Inner Screen */}
              <rect x="28" y="32" width="44" height="34" rx="8" fill="#ffffff" />
              {/* Eyes */}
              <circle cx="41" cy="46" r="3.5" fill="#1e293b" />
              <circle cx="59" cy="46" r="3.5" fill="#1e293b" />
              <circle cx="42" cy="44.5" r="1.2" fill="#ffffff" />
              <circle cx="60" cy="44.5" r="1.2" fill="#ffffff" />
              {/* Rosy Cheeks */}
              <circle cx="36" cy="51" r="2.5" fill="#f472b6" opacity="0.6" />
              <circle cx="64" cy="51" r="2.5" fill="#f472b6" opacity="0.6" />
              {/* Smile */}
              <path d="M 46 52 Q 50 56 54 52" fill="none" stroke="#1e293b" strokeWidth="2" strokeLinecap="round" />
              {/* Body */}
              <path d="M 36 72 L 64 72 L 68 88 L 32 88 Z" fill="#6000da" />
              {/* Coin / Cash Badge */}
              <circle cx="50" cy="80" r="6" fill="#fbbf24" stroke="#d97706" strokeWidth="1" />
              <text x="50" y="83" textAnchor="middle" fontSize="7" fontWeight="bold" fill="#78350f">₹</text>
            </svg>
          </div>
        </div>

        {/* Popular Categories -- the admin's own list, never a hardcoded one.
            These used to be four fixed tiles (Grocery, FMCG, Household,
            Personal Care); no store was ever filed under any of those names,
            so every tile opened an empty Explore screen. */}
        {popularCategories.length > 0 && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-[15px] font-black text-on-surface">
              {t('Popular Categories')}
            </h2>
            {/* Only the first four fit here, and nothing said so: there was no
                way from this screen to reach the rest. */}
            <button
              onClick={() => navigate('/explore')}
              className="flex items-center gap-0.5 text-[12px] font-bold text-primary hover:opacity-80 active:scale-95 transition-all cursor-pointer"
            >
              {t('See all')}
              <span className="material-symbols-outlined text-[16px]">chevron_right</span>
            </button>
          </div>

          <div className="grid grid-cols-4 gap-2 sm:gap-2.5">
            {popularCategories.map((cat) => (
              <button
                key={cat.slug}
                onClick={() => navigate('/explore', { state: { category: cat.slug } })}
                className="flex flex-col items-center justify-center gap-1.5 p-2 rounded-2xl bg-white border border-outline-variant/15 hover:border-primary/30 shadow-xs hover:shadow-sm transition-all active:scale-95 cursor-pointer"
              >
                <div className="w-11 h-11 rounded-2xl flex items-center justify-center border bg-purple-50 text-primary border-purple-100">
                  <span className="material-symbols-outlined text-[22px]">{cat.icon || 'category'}</span>
                </div>
                <span className="text-[10px] sm:text-[10.5px] font-bold text-on-surface text-center truncate max-w-full">
                  {t(cat.name)}
                </span>
              </button>
            ))}
          </div>
        </div>
        )}

        {/* Upload Bill Banner (Flow 1 Banner) */}
        {/* <div 
          onClick={() => navigate('/request-cashback')}
          className="bg-gradient-to-r from-[#16082f] via-[#3b0764] to-[#6000da] rounded-2xl p-4 text-white shadow-md cursor-pointer hover:shadow-lg transition-all active:scale-[0.98] flex items-center justify-between"
        >
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center text-white flex-shrink-0">
              <span className="material-symbols-outlined text-[24px]">receipt_long</span>
            </div>
            <div className="text-left">
              <p className="text-[13px] font-extrabold text-white leading-tight">Claim Cashback on Cash Bills</p>
              <p className="text-[10px] text-white/80 font-medium mt-0.5">Upload receipt photo & earn instant rewards</p>
            </div>
          </div>
          <button className="px-3.5 py-2 bg-white text-[#6000da] rounded-xl font-extrabold text-[11px] shadow-sm hover:bg-white/90 whitespace-nowrap">
            Upload
          </button>
        </div> */}

        {/* Recently Visited */}
        {recentVendors.length > 0 && (
          <div className="space-y-2">
            <h3 className="font-display text-headline-sm text-on-surface font-black tracking-tight">{t('Recently Visited')}</h3>
            <div className="flex gap-3 overflow-x-auto pb-2 scrollbar-hide snap-x">
              {recentVendors.map((vendor) => (
                <div
                  key={vendor._id}
                  onClick={() => handleVendorClick(vendor)}
                  className="snap-start flex flex-col items-center gap-1 cursor-pointer min-w-[72px]"
                >
                  <div className="w-16 h-16 rounded-full bg-surface-container-high border-2 border-primary/20 overflow-hidden shadow-sm">
                    {vendor.storeLogo || vendor.profilePic ? (
                      <img alt={vendor.storeName} className="w-full h-full object-cover" src={(vendor.storeLogo || vendor.profilePic).startsWith('http') || (vendor.storeLogo || vendor.profilePic).startsWith('data:') ? (vendor.storeLogo || vendor.profilePic) : `${API_BASE_URL}${vendor.storeLogo || vendor.profilePic}`} />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center font-black text-xl text-primary">
                        {vendor.storeName?.charAt(0).toUpperCase()}
                      </div>
                    )}
                  </div>
                  <span className="text-[10px] font-bold text-center leading-tight line-clamp-1 w-16">{vendor.storeName}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Nearby Vendors List */}
        <div className="space-y-md">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-headline-sm text-on-surface font-black tracking-tight">{t('Nearby Partner Vendors')}</h3>
            <button
              onClick={() => navigate('/explore')}
              className="text-body-sm text-primary font-bold hover:underline cursor-pointer"
            >
              {t('See All')}
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 md:gap-3">
            {isLoading ? (
              <div className="flex justify-center items-center py-10 md:col-span-2">
                <div className="animate-spin rounded-full h-7 w-7 border-2 border-primary/20 border-t-primary"></div>
              </div>
            ) : (
              (vendors.length > 0 ? vendors : demoShops).map((vendor) => (
                <div
                  key={vendor._id || vendor.zeebacId}
                  onClick={() => handleVendorClick(vendor)}
                  className="bg-white rounded-2xl p-3 border border-slate-100 shadow-2xs hover:shadow-md cursor-pointer transition-all flex items-center justify-between gap-3 group active:scale-[0.99]"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    {/* Storefront thumbnail — same fixed 4:5 tile as the Shops page */}
                    <div className="w-[62px] sm:w-[68px] aspect-[4/5] rounded-xl overflow-hidden bg-purple-50 border border-purple-100 shrink-0 flex items-center justify-center">
                      {getVendorThumb(vendor) ? (
                        <img
                          alt={vendor.storeName}
                          className="w-full h-full object-cover"
                          src={getVendorThumb(vendor)}
                        />
                      ) : (
                        <div className="w-full h-full bg-purple-50 flex items-center justify-center text-primary">
                          <span className="material-symbols-outlined text-[30px]">storefront</span>
                        </div>
                      )}
                    </div>
                    <div className="text-left space-y-0.5 min-w-0 flex-1">
                      <h4 className="font-display text-slate-900 font-extrabold text-[14px] leading-tight truncate">
                        {vendor.storeName}
                      </h4>
                      <p className="flex items-center gap-1 text-slate-500 text-[11.5px] font-medium truncate">
                        <span className="material-symbols-outlined text-[13px] text-slate-400">location_on</span>
                        <span>
                          {vendor.distanceDisplay || (location && vendor.location?.coordinates ? `${calculateDistance(location.lat, location.lng, vendor.location.coordinates[1], vendor.location.coordinates[0])} km` : '0.6 km')}
                        </span>
                        <span>•</span>
                        <span>{vendor.cityDisplay || vendor.city || 'Lucknow'}</span>
                      </p>
                      <div className="flex items-center gap-1.5 pt-0.5 flex-wrap">
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-amber-50 border border-amber-200 text-amber-900 font-extrabold text-[10.5px]">
                          <span className="material-symbols-outlined text-amber-500 text-[14px] align-middle" style={{ fontVariationSettings: "'FILL' 1" }}>star</span>
                          <span>{vendor.stats?.totalReviews > 0 ? vendor.stats.avgRating : (vendor.rating || 4.5)}</span>
                          {vendor.stats?.totalReviews > 0 && (
                            <span className="text-slate-400 font-medium text-[9px]">({vendor.stats.totalReviews})</span>
                          )}
                        </span>
                        <span className="text-[11px] font-extrabold text-primary">
                          • {vendor.cashbackRate ? `${vendor.cashbackRate}%+ Cashback` : '3%+ Cashback'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleVendorClick(vendor);
                    }}
                    className="px-4 py-1.5 rounded-xl btn-primary-gradient text-white text-[12px] font-black shrink-0 shadow-xs active:scale-95 transition-all cursor-pointer"
                  >
                    {t('Visit')}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
</main>

      {/* Shared Bottom NavBar */}
      <BottomNavBar />
    </div>
  );
}
