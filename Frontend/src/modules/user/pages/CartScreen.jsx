import { toast } from 'react-hot-toast';
import { openOrderRazorpayCheckout } from '../../../utils/razorpayOrderCheckout';
import { markGatewayStart, rewindPastGateway, takeGatewayReturn } from '../../../utils/razorpayRedirect';
import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { safeNavigateBack } from '../../../utils/navigationUtils';
import { OrderAPI, UserAPI } from '../../../services/api';
import useAuthStore from '../../../store/useAuthStore';
import useCartStore from '../../../store/useCartStore';
import useLanguageStore from '../../../store/useLanguageStore';
import BottomNavBar from '../components/common/BottomNavBar';
import { getStoreTimingStatus } from '../../../utils/storeTiming';
import { getVendorCity, getVendorAddressLine } from '../../../utils/vendorLocation';
import MapPicker from '../../vendor/pages/onboarding/components/MapPicker';

// Helper to format address object or string
const formatAddress = (addr) => {
  if (!addr) return '';
  if (typeof addr === 'string') return addr;
  if (typeof addr === 'object') {
    return [addr.fullAddress || addr.street, addr.landmark, addr.city, addr.state, addr.pincode]
      .filter(Boolean)
      .join(', ');
  }
  return String(addr);
};

export const formatSavedAddressString = (addr) => {
  if (!addr) return '';
  const parts = [
    addr.houseNo,
    addr.street,
    addr.landmark ? `Near ${addr.landmark}` : '',
    addr.city,
    addr.pincode ? `PIN: ${addr.pincode}` : '',
  ].filter(Boolean);
  return parts.join(', ');
};

const formatCurrency = (val) => {
  const num = Math.round((Number(val) || 0) * 100) / 100;
  return Number.isInteger(num) ? num.toString() : num.toFixed(2);
};

export default function CartScreen() {
  const navigate = useNavigate();

  // Back from the bank page (Razorpay redirect mode): finish the checkout.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    let result = params.get('payment');
    let returnedOrderId = params.get('order');
    if (result && returnedOrderId) {
      window.history.replaceState(null, '', window.location.pathname);
      // Jump back over the Razorpay / bank pages so Back never reopens them;
      // the result is finished at the original cart entry (below).
      if (rewindPastGateway({ kind: 'order_checkout', result, orderId: returnedOrderId })) return;
    } else {
      const carried = takeGatewayReturn('order_checkout');
      if (!carried) return;
      result = carried.result;
      returnedOrderId = carried.orderId;
    }

    if (result === 'failed') {
      OrderAPI.abandonRazorpayPayment(returnedOrderId)
        .then(() => toast.error('Payment failed. Your order was not placed — please try again.'))
        .catch((e) => {
          if (e.response?.data?.code === 'PAYMENT_IN_PROGRESS') {
            navigate(`/order-placed/${returnedOrderId}`, { replace: true });
          } else {
            toast.error('Payment failed. Please try again.');
          }
        });
      return;
    }

    // success, or pending (paid, confirmation still on its way)
    clearCart();
    OrderAPI.getOrderById(returnedOrderId)
      .then((res) => {
        const order = res?.data || { orderId: returnedOrderId };
        navigate(`/order-placed/${order.orderId || returnedOrderId}`, {
          replace: true,
          state: { order, trackingState: { initialOrder: order } },
        });
      })
      .catch(() => navigate(`/order-placed/${returnedOrderId}`, { replace: true }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { t } = useLanguageStore();

  const currentUser = useAuthStore((state) => state.currentUser);
  const rawWalletBalance = useAuthStore((state) => state.walletBalance) || 0;
  const walletBalance = Math.round((Number(rawWalletBalance) || 0) * 100) / 100; // Zeebac Points balance (1 Point = ₹1)
  const updateBalance = useAuthStore((state) => state.updateBalance);

  // Cart store
  const items = useCartStore((state) => state.items);
  const vendor = useCartStore((state) => state.vendor);
  const updateQuantity = useCartStore((state) => state.updateQuantity);
  const removeItem = useCartStore((state) => state.removeItem);
  const clearCart = useCartStore((state) => state.clearCart);
  const totalAmount = useCartStore((state) => state.getTotalAmount());
  const totalCashback = useCartStore((state) => state.getTotalCashback());
  const totalItemsCount = useCartStore((state) => state.getTotalItemsCount());
  const fulfillmentType = useCartStore((state) => state.fulfillmentType);
  const setFulfillmentType = useCartStore((state) => state.setFulfillmentType);

  // Vendor & Delivery Settings State (configured by store owner & admin)
  const [storeDeliveryConfig, setStoreDeliveryConfig] = useState({
    deliveryCharge: 30,
    freeDeliveryAbove: 499,
    packagingCharge: 10,
    minOrderAmount: 0,
    isDeliveryAvailable: true,
    platformTaxPercent: 5,
    platformTaxEnabled: true,
    gstRegistered: true,
    platformFeeFixed: 0,
    platformFeePercent: 0,
    redemptionCapacity: null,
  });

  // Saved Delivery Addresses (Zomato-style step-by-step management)
  const [savedAddresses, setSavedAddresses] = useState(() => {
    try {
      const cached = localStorage.getItem('zeebac_saved_addresses');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (_) {}
    return [];
  });
  const [selectedAddressId, setSelectedAddressId] = useState(() => {
    try {
      const cachedId = localStorage.getItem('zeebac_selected_address_id');
      if (cachedId) return cachedId;
      const cached = localStorage.getItem('zeebac_saved_addresses');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const def = parsed.find((a) => a.isDefault) || parsed[0];
          return def?._id || null;
        }
      }
    } catch (_) {}
    return null;
  });
  const [editingAddressId, setEditingAddressId] = useState(null); // null = new, string = editing existing
  const [isLoadingAddresses, setIsLoadingAddresses] = useState(false);
  const [showAddressPickerModal, setShowAddressPickerModal] = useState(false);
  const [showAddAddressModal, setShowAddAddressModal] = useState(false);

  // Add / Edit Address Form State
  const [newAddressForm, setNewAddressForm] = useState({
    houseNo: '',
    street: '',
    landmark: '',
    city: 'Indore',
    state: 'Madhya Pradesh',
    pincode: '',
    receiverName: currentUser?.name || '',
    receiverPhone: currentUser?.phone || '',
    label: 'Home', // 'Home', 'Work', 'Other'
    latitude: null,
    longitude: null,
    isDefault: false,
  });
  const [isSavingAddress, setIsSavingAddress] = useState(false);
  const [addressFormError, setAddressFormError] = useState('');

  // Fallback / legacy delivery address string with instant localStorage cache
  const [deliveryAddress, setDeliveryAddress] = useState(() => {
    try {
      const cachedStr = localStorage.getItem('zeebac_delivery_address_str');
      if (cachedStr) return cachedStr;
      const cached = localStorage.getItem('zeebac_saved_addresses');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const def = parsed.find((a) => a.isDefault) || parsed[0];
          return formatSavedAddressString(def);
        }
      }
    } catch (_) {}
    return (
      formatAddress(currentUser?.location?.address) ||
      formatAddress(currentUser?.address) ||
      ''
    );
  });

  // Delivery Instructions (Zomato-style pills & custom notes)
  const [orderNotes, setOrderNotes] = useState('');
  const [selectedInstructionPill, setSelectedInstructionPill] = useState('');

  // Display-only placeholder for an empty/unresolved cart. It deliberately
  // carries NO zeebacId: this object used to hold 'ZBV-1001', which is a real
  // seed store, so any cart that lost its vendor silently checked out against
  // that shop and the true seller never saw the order.
  const effectiveVendor = vendor || {
    storeName: 'Your store',
    cashbackRate: 5,
    city: '',
    address: '',
    phone: '',
  };

  // Only a vendor the cart genuinely knows can receive an order.
  const hasResolvedVendor = Boolean(vendor && (vendor.zeebacId || vendor._id));

  // Live store timing fetched from the server (the cart's vendor is a snapshot taken
  // when the item was added, so its hours can be stale after the vendor edits them).
  const [liveStoreTiming, setLiveStoreTiming] = useState(null);

  // Store Open / Closed Status based on operatingHours or businessHours
  const storeTimingInfo = useMemo(() => {
    return getStoreTimingStatus(liveStoreTiming ? { ...effectiveVendor, ...liveStoreTiming } : effectiveVendor);
  }, [effectiveVendor, liveStoreTiming]);

  // Delivery Scheduling state (Instant vs Scheduled delivery)
  const [deliveryType, setDeliveryType] = useState(() => (storeTimingInfo.isOpen ? 'INSTANT' : 'SCHEDULED'));

  // Custom Date and Time scheduling state
  const [dateMode, setDateMode] = useState(() => {
    const h = new Date().getHours();
    return (!storeTimingInfo.isOpen || h >= 20) ? 'tomorrow' : 'today';
  });
  const [customDate, setCustomDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    const yr = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${yr}-${mo}-${da}`;
  });

  const [timeMode, setTimeMode] = useState('slot'); // 'slot' | 'custom'
  const [selectedSlot, setSelectedSlot] = useState('Morning'); // 'Morning' | 'Afternoon' | 'Evening' | 'Night'
  const [customTime, setCustomTime] = useState('11:00'); // 24hr HH:mm

  // Keep delivery mode in sync with the (live) open status. If the store turns out
  // to be open once fresh timings load, switch back from the forced "tomorrow" schedule.
  const wasOpenRef = useRef(storeTimingInfo.isOpen);
  useEffect(() => {
    if (!storeTimingInfo.isOpen && deliveryType !== 'SCHEDULED') {
      setDeliveryType('SCHEDULED');
      setDateMode('tomorrow');
    } else if (storeTimingInfo.isOpen && !wasOpenRef.current) {
      setDeliveryType('INSTANT');
      setDateMode(new Date().getHours() >= 20 ? 'tomorrow' : 'today');
    }
    wasOpenRef.current = storeTimingInfo.isOpen;
  }, [storeTimingInfo.isOpen]);

  // Helpers for date calculations & formatting
  const dateCalculations = useMemo(() => {
    const now = new Date();
    const currentHour = now.getHours();

    const todayObj = new Date(now);
    const tomorrowObj = new Date(now);
    tomorrowObj.setDate(todayObj.getDate() + 1);
    const dayAfterObj = new Date(now);
    dayAfterObj.setDate(todayObj.getDate() + 2);
    const maxDateObj = new Date(now);
    maxDateObj.setDate(todayObj.getDate() + 14);

    const fmtShort = (d) => d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    const fmtIso = (d) => {
      const yr = d.getFullYear();
      const mo = String(d.getMonth() + 1).padStart(2, '0');
      const da = String(d.getDate()).padStart(2, '0');
      return `${yr}-${mo}-${da}`;
    };

    const isTodayDisabled = !storeTimingInfo.isOpen || currentHour >= 21;

    return {
      currentHour,
      todayIso: fmtIso(todayObj),
      tomorrowIso: fmtIso(tomorrowObj),
      maxDateIso: fmtIso(maxDateObj),
      todayShortLabel: fmtShort(todayObj),
      tomorrowShortLabel: fmtShort(tomorrowObj),
      dayAfterShortLabel: fmtShort(dayAfterObj),
      isTodayDisabled,
      fmtShort,
    };
  }, [storeTimingInfo.isOpen]);

  // Standard predefined delivery slots
  const standardSlots = useMemo(() => [
    { id: 'morning', name: 'Morning', label: 'Morning (09:00 AM - 12:00 PM)', time: '09:00 AM - 12:00 PM', icon: 'wb_sunny', endHour: 12 },
    { id: 'afternoon', name: 'Afternoon', label: 'Afternoon (12:00 PM - 04:00 PM)', time: '12:00 PM - 04:00 PM', icon: 'light_mode', endHour: 16 },
    { id: 'evening', name: 'Evening', label: 'Evening (04:00 PM - 07:00 PM)', time: '04:00 PM - 07:00 PM', icon: 'wb_twilight', endHour: 19 },
    { id: 'night', name: 'Night', label: 'Night (07:00 PM - 09:30 PM)', time: '07:00 PM - 09:30 PM', icon: 'bedtime', endHour: 21.5 },
  ], []);

  // Helper to format 24h string to 12h AM/PM
  const format12hTime = (timeStr) => {
    if (!timeStr) return '';
    const parts = timeStr.split(':');
    if (parts.length < 2) return timeStr;
    let h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10) || 0;
    if (isNaN(h)) return timeStr;
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12;
    h = h ? h : 12;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
  };

  // Formatted date string for order payload & UI summary
  const formattedScheduledDate = useMemo(() => {
    if (dateMode === 'today') return `Today (${dateCalculations.todayShortLabel})`;
    if (dateMode === 'tomorrow') return `Tomorrow (${dateCalculations.tomorrowShortLabel})`;
    if (dateMode === 'day_after') return `Day After (${dateCalculations.dayAfterShortLabel})`;
    if (dateMode === 'custom' && customDate) {
      const d = new Date(customDate + 'T00:00:00');
      return !isNaN(d.getTime()) ? dateCalculations.fmtShort(d) : customDate;
    }
    return `Tomorrow (${dateCalculations.tomorrowShortLabel})`;
  }, [dateMode, customDate, dateCalculations]);

  // Formatted custom date preview for input badge
  const formattedCustomDatePreview = useMemo(() => {
    if (!customDate) return '';
    const d = new Date(customDate + 'T00:00:00');
    return !isNaN(d.getTime()) ? dateCalculations.fmtShort(d) : customDate;
  }, [customDate, dateCalculations]);

  // Formatted slot/time string for order payload & UI summary
  const formattedScheduledSlot = useMemo(() => {
    if (timeMode === 'slot') {
      const match = standardSlots.find((s) => s.name === selectedSlot || s.label === selectedSlot);
      return match ? match.label : selectedSlot;
    }
    return `${format12hTime(customTime)} (Custom Time)`;
  }, [timeMode, selectedSlot, customTime, standardSlots]);

  // 1. Fetch Store Delivery Settings & Admin Tax Rate
  useEffect(() => {
    const fetchVendorConfig = async () => {
      try {
        const queryId = vendor?.zeebacId || vendor?._id || vendor?.id;
        if (!queryId) return;
        const res = await UserAPI.getVendorDetails(queryId);
        if (res.success && res.data) {
          const v = res.data;
          setLiveStoreTiming({
            businessHours: v.businessHours,
            operatingHours: v.operatingHours,
            isStoreOpen: v.isStoreOpen,
          });
          setStoreDeliveryConfig({
            deliveryCharge: Number(v.deliverySettings?.deliveryCharge ?? 30),
            freeDeliveryAbove: Number(v.deliverySettings?.freeDeliveryAbove ?? 499),
            packagingCharge: Number(v.deliverySettings?.packagingCharge ?? 10),
            minOrderAmount: Number(v.deliverySettings?.minOrderAmount ?? 0),
            isDeliveryAvailable: v.deliverySettings?.isDeliveryAvailable !== false,
            platformTaxPercent: Number(v.platformTaxPercent ?? 5),
            platformTaxEnabled: v.platformTaxEnabled !== false,
            gstRegistered: v.gstRegistered !== false,
            platformFeeFixed: Number(v.platformFee?.fixed ?? 0),
            platformFeePercent: Number(v.platformFee?.percent ?? 0),
            redemptionCapacity: v.redemptionCapacity || null,
          });
        }
      } catch (e) {
        console.warn('Could not load vendor delivery config, using platform defaults', e);
      }
    };
    fetchVendorConfig();
  }, [vendor?.zeebacId, vendor?._id]);

  // 2. Fetch User Saved Addresses on mount & sync with localStorage
  useEffect(() => {
    const loadSavedAddresses = async () => {
      setIsLoadingAddresses(true);
      try {
        const res = await UserAPI.getSavedAddresses();
        if (res.success && res.data?.addresses?.length > 0) {
          const list = res.data.addresses;
          setSavedAddresses(list);
          try {
            localStorage.setItem('zeebac_saved_addresses', JSON.stringify(list));
          } catch (_) {}

          const cachedId = localStorage.getItem('zeebac_selected_address_id');
          const active =
            list.find((a) => a._id === selectedAddressId) ||
            list.find((a) => a._id === cachedId) ||
            list.find((a) => a.isDefault) ||
            list[0];

          if (active) {
            setSelectedAddressId(active._id);
            const str = formatSavedAddressString(active);
            setDeliveryAddress(str);
            try {
              localStorage.setItem('zeebac_selected_address_id', active._id);
              localStorage.setItem('zeebac_delivery_address_str', str);
            } catch (_) {}
          }
        } else if (currentUser?.location?.address && formatAddress(currentUser.location.address)) {
          const autoAddr = {
            _id: 'auto_addr_1',
            label: 'Home',
            houseNo: formatAddress(currentUser.location.address),
            street: '',
            landmark: '',
            city: currentUser.location.city || 'Indore',
            state: currentUser.location.state || 'Madhya Pradesh',
            pincode: currentUser.location.pincode || '',
            receiverName: currentUser.name || 'Customer',
            receiverPhone: currentUser.phone || '',
            isDefault: true,
          };
          setSavedAddresses([autoAddr]);
          setSelectedAddressId(autoAddr._id);
          const str = formatSavedAddressString(autoAddr);
          setDeliveryAddress(str);
          try {
            localStorage.setItem('zeebac_saved_addresses', JSON.stringify([autoAddr]));
            localStorage.setItem('zeebac_selected_address_id', autoAddr._id);
            localStorage.setItem('zeebac_delivery_address_str', str);
          } catch (_) {}
        }
      } catch (err) {
        console.warn('Failed to load saved addresses', err);
      } finally {
        setIsLoadingAddresses(false);
      }
    };
    loadSavedAddresses();
  }, [currentUser]);

  const selectedSavedAddress = savedAddresses.find((a) => a._id === selectedAddressId) || savedAddresses[0] || null;

  // ── Financial Calculations (Zomato Breakdown) ──
  const isPickup = fulfillmentType === 'pickup';

  // Rider Tip State (100% passed to delivery partner)
  const [riderTip, setRiderTip] = useState(0);
  const [customTipInput, setCustomTipInput] = useState('');
  const [showCustomTipInput, setShowCustomTipInput] = useState(false);
  const safeTip = !isPickup && riderTip > 0 ? Number(riderTip) : 0;

  // Points redemption (1 Point = ₹1) capped to store remaining redemption limit
  const [usePoints, setUsePoints] = useState(false);
  // Server enforces the same minimum (RewardConfig.minRedeemablePoints, default 100).
  const MIN_REDEEMABLE_POINTS = 100;
  const meetsMinRedeem = walletBalance >= MIN_REDEEMABLE_POINTS;

  // The bill comes from the server, priced by the same code that places the order,
  // so the cart and the order cannot disagree on price, GST or cashback. The sums
  // below are only the fallback while a quote is loading or unavailable.
  const quoteKey =
    hasResolvedVendor && currentUser && items.length > 0
      ? JSON.stringify({
          vendorZeebacId: vendor.zeebacId || vendor._id,
          fulfillmentType,
          tipAmount: safeTip,
          redeemPoints: usePoints && meetsMinRedeem ? walletBalance : 0,
          items: items.map((item) => ({
            productId: item._id || item.id,
            name: item.name,
            price: item.price,
            quantity: item.quantity,
            cashbackPercentage: item.cashbackPercentage,
            gstPercentage: item.gstPercentage,
            variantId: item.variantId || null,
            variant: item.variant || '',
          })),
        })
      : null;
  const [quoteResult, setQuoteResult] = useState({ key: null, data: null });
  useEffect(() => {
    if (!quoteKey) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      let data = null;
      try {
        const res = await OrderAPI.getQuote(JSON.parse(quoteKey));
        if (res.success) data = res.data;
      } catch (e) {
        console.warn('Could not load the cart bill from the server, using local totals', e);
      }
      if (!cancelled) setQuoteResult({ key: quoteKey, data });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [quoteKey]);
  // A quote for an earlier version of the cart is never shown.
  const quote = quoteKey && quoteResult.key === quoteKey ? quoteResult.data : null;
  const isQuoting = Boolean(quoteKey) && quoteResult.key !== quoteKey;

  const itemTotal = quote?.itemTotal ?? totalAmount;
  // Mirrors backend utils/orderPricing.util.js: delivery/platform fee/GST by admin, packaging by seller
  const qualifiesForFreeDelivery =
    isPickup || (storeDeliveryConfig.freeDeliveryAbove > 0 && itemTotal >= storeDeliveryConfig.freeDeliveryAbove);
  const deliveryFee = quote ? quote.deliveryCharge : isPickup ? 0 : qualifiesForFreeDelivery ? 0 : storeDeliveryConfig.deliveryCharge;
  const packagingFee = quote ? quote.packagingCharge : isPickup ? 0 : storeDeliveryConfig.packagingCharge;
  // GST is charged per product (Product.gst). The admin rate is only the fallback
  // for an item with no rate of its own, and platformTaxEnabled switches it all off.
  // Mirrors backend utils/orderPricing.util.js — computeItemsTax.
  const taxEnabled = storeDeliveryConfig.platformTaxEnabled !== false;
  const fallbackTaxRate = Number(storeDeliveryConfig.platformTaxPercent) || 0;
  // An unregistered seller must not collect GST separately.
  const sellerGstRegistered = storeDeliveryConfig.gstRegistered !== false;
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const taxLines = quote?.items ?? items.map((item) => {
    const quantity = Number(item.quantity) || 0;
    const lineTotal = r2((Number(item.price) || 0) * quantity);
    const tx = item.taxation || {};
    // null / undefined mean the product has no rate of its own, so the admin
    // rate applies. Number(null) is 0, hence the explicit check.
    const given = item.gstPercentage !== null && item.gstPercentage !== undefined && item.gstPercentage !== '';
    const own = Number(item.gstPercentage);

    if (!taxEnabled || !sellerGstRegistered || tx.gstApplicable === false) {
      return { name: item.name, lineTotal, taxable: lineTotal, rate: 0, tax: 0, addedTax: 0, includedTax: 0 };
    }

    const inclusive = Boolean(tx.priceIncludesGst);
    const cess = Math.max(0, Number(tx.cessPercentage) || 0);
    let taxable;
    let tax;
    let rate;

    if (tx.gstMode === 'FLAT') {
      const flat = r2(Math.max(0, Number(tx.flatTaxAmount) || 0) * quantity);
      tax = inclusive ? r2(Math.min(flat, lineTotal)) : flat;
      taxable = inclusive ? r2(lineTotal - tax) : lineTotal;
      rate = taxable > 0 ? r2((tax / taxable) * 100) : 0;
    } else {
      rate = given && Number.isFinite(own) && own >= 0 ? own : fallbackTaxRate;
      const totalRate = rate + cess;
      taxable = inclusive && totalRate > 0 ? r2(lineTotal / (1 + totalRate / 100)) : lineTotal;
      tax = r2(taxable * (rate / 100));
    }

    const cessAmount = cess > 0 ? r2(taxable * (cess / 100)) : 0;
    return {
      name: item.name,
      lineTotal,
      taxable,
      rate,
      tax: r2(tax + cessAmount),
      // Inclusive tax is already inside the price and must not be added again.
      addedTax: inclusive ? 0 : r2(tax + cessAmount),
      includedTax: inclusive ? r2(tax + cessAmount) : 0,
    };
  });
  // Only the tax that is ADDED on top goes into the bill total.
  const taxAmount = Math.round(taxLines.reduce((sum, l) => sum + l.addedTax, 0) * 100) / 100;
  const includedTaxAmount = Math.round(taxLines.reduce((sum, l) => sum + l.includedTax, 0) * 100) / 100;
  // Headline rate for the bill row: the one rate when the cart shares a rate,
  // otherwise the blended rate across the cart.
  const distinctTaxRates = [...new Set(taxLines.filter((l) => l.lineTotal > 0 && l.rate > 0).map((l) => l.rate))];
  const taxRate =
    distinctTaxRates.length === 1
      ? distinctTaxRates[0]
      : itemTotal > 0
      ? Math.round((taxAmount / itemTotal) * 100 * 100) / 100
      : 0;
  const hasMixedTaxRates = distinctTaxRates.length > 1;
  const platformFee = quote?.platformFee ??
    Math.round((storeDeliveryConfig.platformFeeFixed + (itemTotal * storeDeliveryConfig.platformFeePercent) / 100) * 100) / 100;

  // Gross total bill before points redemption
  const grossBillTotal = quote?.grossTotal ?? Math.round((itemTotal + deliveryFee + packagingFee + platformFee + taxAmount + safeTip) * 100) / 100;

  // Smart Cashback Redemption Capacity Check for effectiveVendor
  const vendorCapacity = storeDeliveryConfig.redemptionCapacity || effectiveVendor?.redemptionCapacity;
  const storeRemainingCapacity = vendorCapacity ? Number(vendorCapacity.remainingCapacity) : 1000;
  const canStoreRedeem = vendorCapacity ? (storeRemainingCapacity > 0) : true;

  const maxRedeemablePoints = Math.max(0, Math.round(Math.min(walletBalance, grossBillTotal, storeRemainingCapacity) * 100) / 100);
  const pointsRedeemed = quote ? quote.pointsRedeemed : (usePoints && canStoreRedeem && meetsMinRedeem) ? maxRedeemablePoints : 0;
  const finalPayableAmount = quote?.finalPayableAmount ?? Math.max(0, Math.round((grossBillTotal - pointsRedeemed) * 100) / 100);

  // Cashback is a % of the product subtotal (never of GST or fees), and only for
  // the share of the bill paid with money rather than with points.
  const paidRatio = grossBillTotal > 0 ? finalPayableAmount / grossBillTotal : 0;
  const storeCashbackLeft = Number(vendorCapacity?.remainingIssuanceCapacity ?? Infinity) + pointsRedeemed;
  const cashbackToEarn = quote?.totalCashbackPoints ?? r2(Math.min(totalCashback * paidRatio, storeCashbackLeft));

  // Checkout states
  // 'Online' (Razorpay into admin account) | 'Cash' (COD / pay at store) | 'Points'
  const [paymentMethod, setPaymentMethod] = useState(finalPayableAmount === 0 && walletBalance >= grossBillTotal ? 'Points' : 'Online');
  const [isProcessing, setIsProcessing] = useState(false);

  // Direct UPI Intent Modal state
  const [upiIntentData, setUpiIntentData] = useState(null);
  const [utrInput, setUtrInput] = useState('');
  const [isVerifyingUpi, setIsVerifyingUpi] = useState(false);
  const [copySuccess, setCopySuccess] = useState(false);

  // Sync payment method when points redemption changes
  useEffect(() => {
    if (finalPayableAmount === 0 && pointsRedeemed > 0) {
      setPaymentMethod('Points');
    } else if (paymentMethod === 'Points' && finalPayableAmount > 0) {
      setPaymentMethod('Online');
    }
  }, [finalPayableAmount, pointsRedeemed]);

  // Copy Payee UPI ID
  const handleCopyVpa = (vpa) => {
    if (!vpa) return;
    navigator.clipboard.writeText(vpa);
    setCopySuccess(true);
    setTimeout(() => setCopySuccess(false), 2500);
  };

  // ── Address Actions (Add, Edit, Select, Delete) ──
  const handleOpenEditAddress = (addr, e) => {
    if (e) e.stopPropagation();
    setEditingAddressId(addr._id);
    setNewAddressForm({
      label: addr.label || 'Home',
      houseNo: addr.houseNo || '',
      street: addr.street || '',
      landmark: addr.landmark || '',
      city: addr.city || currentUser?.location?.city || 'Indore',
      state: addr.state || currentUser?.location?.state || 'Madhya Pradesh',
      pincode: addr.pincode || '',
      receiverName: addr.receiverName || currentUser?.name || '',
      receiverPhone: addr.receiverPhone || currentUser?.phone || '',
      latitude: Number.isFinite(Number(addr.latitude)) && addr.latitude !== null && addr.latitude !== '' ? Number(addr.latitude) : null,
      longitude: Number.isFinite(Number(addr.longitude)) && addr.longitude !== null && addr.longitude !== '' ? Number(addr.longitude) : null,
      isDefault: Boolean(addr.isDefault),
    });
    setAddressFormError('');
    setShowAddressPickerModal(false);
    setShowAddAddressModal(true);
  };

  const handleOpenAddNewAddress = () => {
    setEditingAddressId(null);
    setNewAddressForm({
      label: 'Home',
      houseNo: '',
      street: '',
      landmark: '',
      city: currentUser?.location?.city || 'Indore',
      state: currentUser?.location?.state || 'Madhya Pradesh',
      pincode: currentUser?.location?.pincode || '',
      receiverName: currentUser?.name || '',
      receiverPhone: currentUser?.phone || '',
      latitude: null,
      longitude: null,
      isDefault: savedAddresses.length === 0,
    });
    setAddressFormError('');
    setShowAddressPickerModal(false);
    setShowAddAddressModal(true);
  };

  const handleSaveNewAddress = async (e) => {
    e.preventDefault();
    if (!newAddressForm.houseNo.trim()) {
      setAddressFormError(t('Please enter House/Flat No. and building details'));
      return;
    }
    setAddressFormError('');
    setIsSavingAddress(true);

    try {
      if (editingAddressId) {
        // UPDATE EXISTING ADDRESS
        let updatedDoc = null;
        try {
          const res = await UserAPI.updateSavedAddress(editingAddressId, newAddressForm);
          if (res.success && res.addresses) {
            setSavedAddresses(res.addresses);
            updatedDoc = res.addresses.find((a) => a._id === editingAddressId) || res.data;
            try {
              localStorage.setItem('zeebac_saved_addresses', JSON.stringify(res.addresses));
            } catch (_) {}
          }
        } catch (apiErr) {
          console.warn('Backend address update failed, updating locally:', apiErr);
        }

        if (!updatedDoc) {
          setSavedAddresses((prev) =>
            prev.map((a) => (a._id === editingAddressId ? { ...a, ...newAddressForm } : a))
          );
          updatedDoc = { _id: editingAddressId, ...newAddressForm };
          try {
            const current = JSON.parse(localStorage.getItem('zeebac_saved_addresses') || '[]');
            const nextList = current.map((a) => (a._id === editingAddressId ? { ...a, ...newAddressForm } : a));
            localStorage.setItem('zeebac_saved_addresses', JSON.stringify(nextList));
          } catch (_) {}
        }

        setSelectedAddressId(updatedDoc._id);
        const str = formatSavedAddressString(updatedDoc);
        setDeliveryAddress(str);
        try {
          localStorage.setItem('zeebac_selected_address_id', updatedDoc._id);
          localStorage.setItem('zeebac_delivery_address_str', str);
        } catch (_) {}
      } else {
        // CREATE NEW ADDRESS
        let savedDoc = null;
        try {
          const res = await UserAPI.addSavedAddress(newAddressForm);
          if (res.success && (res.addresses || res.data)) {
            const list = res.addresses || [...savedAddresses, res.data];
            setSavedAddresses(list);
            savedDoc = res.data || list[list.length - 1];
            try {
              localStorage.setItem('zeebac_saved_addresses', JSON.stringify(list));
            } catch (_) {}
          }
        } catch (apiErr) {
          console.warn('Backend address save failed, falling back to local address:', apiErr);
        }

        if (!savedDoc) {
          savedDoc = {
            _id: 'addr_' + Date.now(),
            ...newAddressForm,
          };
          setSavedAddresses((prev) => {
            const next = [...prev, savedDoc];
            try {
              localStorage.setItem('zeebac_saved_addresses', JSON.stringify(next));
            } catch (_) {}
            return next;
          });
        }

        setSelectedAddressId(savedDoc._id);
        const str = formatSavedAddressString(savedDoc);
        setDeliveryAddress(str);
        try {
          localStorage.setItem('zeebac_selected_address_id', savedDoc._id);
          localStorage.setItem('zeebac_delivery_address_str', str);
        } catch (_) {}
      }

      setShowAddAddressModal(false);
      setShowAddressPickerModal(false);
      setEditingAddressId(null);
      setNewAddressForm({
        houseNo: '',
        street: '',
        landmark: '',
        city: currentUser?.location?.city || 'Indore',
        state: currentUser?.location?.state || 'Madhya Pradesh',
        pincode: '',
        receiverName: currentUser?.name || '',
        receiverPhone: currentUser?.phone || '',
        label: 'Home',
        latitude: null,
        longitude: null,
        isDefault: false,
      });
    } catch (err) {
      setAddressFormError(err.response?.data?.message || err.message || 'Error saving address');
    } finally {
      setIsSavingAddress(false);
    }
  };

  const handleSelectAddress = (addr) => {
    setSelectedAddressId(addr._id);
    const str = formatSavedAddressString(addr);
    setDeliveryAddress(str);
    try {
      localStorage.setItem('zeebac_selected_address_id', addr._id);
      localStorage.setItem('zeebac_delivery_address_str', str);
    } catch (_) {}
    setShowAddressPickerModal(false);
  };

  const handleDeleteAddress = async (id, e) => {
    e.stopPropagation();
    try {
      const res = await UserAPI.deleteSavedAddress(id);
      if (res.success) {
        const remaining = res.addresses || savedAddresses.filter((a) => a._id !== id);
        setSavedAddresses(remaining);
        try {
          localStorage.setItem('zeebac_saved_addresses', JSON.stringify(remaining));
        } catch (_) {}
        if (selectedAddressId === id) {
          const next = remaining[0] || null;
          setSelectedAddressId(next?._id || null);
          const str = next ? formatSavedAddressString(next) : '';
          setDeliveryAddress(str);
          try {
            if (next?._id) {
              localStorage.setItem('zeebac_selected_address_id', next._id);
              localStorage.setItem('zeebac_delivery_address_str', str);
            } else {
              localStorage.removeItem('zeebac_selected_address_id');
              localStorage.removeItem('zeebac_delivery_address_str');
            }
          } catch (_) {}
        }
      }
    } catch (err) {
      console.error('Failed to delete address', err);
    }
  };

  // ─────────────────────────────────────────────────────────────
  // Core Checkout: End-to-End Direct UPI Intent & Points Handler
  // ─────────────────────────────────────────────────────────────
  /**
   * Hand the customer to the "order placed" celebration, which plays the
   * confirmation sound and then forwards to live tracking by itself.
   *
   * Everything the tracking page expects is carried through untouched in
   * `trackingState`, so nothing is lost by the extra hop.
   */
  const navigateToOrderTracking = (order, extraState = {}) => {
    navigate(`/order-placed/${order.orderId}`, {
      replace: true,
      state: {
        order,
        trackingState: {
          initialOrder: order,
          ...extraState,
        },
      },
    });
  };

  /**
   * The drop point for this order, or null when it genuinely cannot be known.
   *
   * Returning null is deliberate: the server treats a missing point as unknown
   * and falls back to a short default distance, which is far better than
   * sending a wrong point and billing a rider for a cross-country trip.
   */
  const resolveDeliveryCoordinates = async () => {
    // 1. A saved address that was pinned on a map already knows where it is.
    const saved = selectedSavedAddress;
    if (saved && Number.isFinite(Number(saved.latitude)) && Number.isFinite(Number(saved.longitude))) {
      return { latitude: Number(saved.latitude), longitude: Number(saved.longitude) };
    }

    // 2. Otherwise ask the device, but never hold up checkout for it: a short
    //    timeout and any failure simply means "unknown".
    if (typeof navigator === 'undefined' || !navigator.geolocation) return null;
    try {
      const position = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          timeout: 4000,
          maximumAge: 120000,
          enableHighAccuracy: false,
        });
      });
      const { latitude, longitude } = position?.coords || {};
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
      // Null Island means the fix failed, not that the customer is at sea.
      if (latitude === 0 && longitude === 0) return null;
      return { latitude, longitude };
    } catch {
      return null;
    }
  };

  const handlePlaceOrder = async () => {
    if (items.length === 0 || isProcessing || isQuoting) return;

    // Refuse rather than guess. A cart that has lost its vendor used to fall
    // back to a hardcoded store id, which quietly sent the order to the wrong
    // seller — the customer's items never reached the shop they bought from.
    if (!hasResolvedVendor) {
      alert(
        'We could not tell which store this cart belongs to. Please open the store and add the items again.'
      );
      return;
    }

    if (storeDeliveryConfig.minOrderAmount > 0 && itemTotal < storeDeliveryConfig.minOrderAmount) {
      alert(`Minimum order value for delivery from this store is ₹${storeDeliveryConfig.minOrderAmount}. Please add more items.`);
      return;
    }

    if (fulfillmentType === 'delivery' && !deliveryAddress.trim()) {
      setShowAddAddressModal(true);
      return;
    }

    setIsProcessing(true);

    try {
      // Both fulfilment types carry a note; only the suggestions differ. The
      // seller's order page and the rider's active-order card both render
      // orderNotes, so a pickup note has a reader too.
      const combinedNotes = [selectedInstructionPill, orderNotes].filter(Boolean).join(' • ');

      const payload = {
        vendorZeebacId: vendor?.zeebacId || vendor?._id,
        fulfillmentType,
        deliverySchedule: {
          deliveryType: !storeTimingInfo.isOpen ? 'SCHEDULED' : deliveryType,
          scheduledDate: deliveryType === 'SCHEDULED' || !storeTimingInfo.isOpen ? formattedScheduledDate : '',
          scheduledSlot: deliveryType === 'SCHEDULED' || !storeTimingInfo.isOpen ? formattedScheduledSlot : '',
        },
        // Where this parcel is actually going. Without it the server fell back
        // to the customer's profile GPS — their last login fix, often another
        // city — which is what produced ~1000 km trips between a shop and a
        // customer standing in it.
        deliveryCoordinates: await resolveDeliveryCoordinates(),
        deliveryAddress: selectedSavedAddress
          ? `${selectedSavedAddress.houseNo}, ${selectedSavedAddress.street}${selectedSavedAddress.landmark ? `, Near ${selectedSavedAddress.landmark}` : ''}, ${selectedSavedAddress.city} - ${selectedSavedAddress.pincode} (${selectedSavedAddress.receiverName}, ${selectedSavedAddress.receiverPhone})`
          : deliveryAddress,
        orderNotes: combinedNotes,
        paymentMethod:
          paymentMethod === 'Points' || (finalPayableAmount === 0 && pointsRedeemed > 0)
            ? 'ZEEBAC_POINTS'
            : paymentMethod === 'Cash'
            ? 'CASH'
            : 'ONLINE',
        tipAmount: isPickup ? 0 : safeTip,
        redeemPoints: usePoints ? pointsRedeemed : 0,
        items: items.map((item) => ({
          productId: item._id || item.id,
          name: item.name,
          price: item.price,
          quantity: item.quantity,
          cashbackPercentage: item.cashbackPercentage,
          // Sent for items the server cannot look up; for catalogue products the
          // server always uses the product's own rate, never this one.
          gstPercentage: item.gstPercentage,
          image: item.image,
          sku: item.sku || '',
          // The option the customer chose. The server re-prices the line from
          // this, so the price above is only a hint for off-catalogue items —
          // it can never override what the chosen variant actually costs.
          variantId: item.variantId || null,
          variant: item.variant || '',
          category: item.category,
        })),
      };

      const res = await OrderAPI.createOrder(payload);

      if (!res.success) {
        alert(res.message || 'Failed to place order');
        setIsProcessing(false);
        return;
      }

      const { order, upiDetails, pointsSummary } = res.data;

      if (pointsSummary?.availablePointsAfter !== undefined && updateBalance) {
        updateBalance(pointsSummary.availablePointsAfter);
      }

      // ── CASE 1: DIRECT UPI INTENT FLOW (INSTANT APP LAUNCH, NO BARCODE) ──
      if (order.paymentMethod === 'UPI_INTENT' && order.finalPayableAmount > 0) {
        setUpiIntentData({
          ...upiDetails,
          orderId: order.orderId,
          order,
        });

        // Instantly trigger native UPI App (GPay, PhonePe, Paytm, BHIM)
        if (upiDetails.upiUri) {
          try {
            const link = document.createElement('a');
            link.href = upiDetails.upiUri;
            link.target = '_self';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
          } catch {
            window.location.href = upiDetails.upiUri;
          }
        }

        setIsProcessing(false);
        return;
      }

      // ── CASE 2: CASH ON DELIVERY (COD) / PAY ON DELIVERY ──
      if (order.paymentMethod === 'CASH') {
        clearCart();
        setIsProcessing(false);
        navigateToOrderTracking(order);
        return;
      }

      // ── CASE 3: ONLINE PAYMENT via Razorpay (collected into ZeeBac admin account) ──
      if ((order.paymentMethod === 'ONLINE' || order.paymentMethod === 'RAZORPAY') && res.data.razorpay) {
        const rzp = { ...res.data.razorpay, orderId: order.orderId };
        // Pay first, on this screen. The order only counts as placed (and the
        // "order placed" screen only shows) once the payment is confirmed. If
        // the customer closes the payment sheet, the unpaid order is dropped
        // and they stay on the cart with their basket intact.
        let settled = false;
        markGatewayStart();
        const opened = await openOrderRazorpayCheckout(rzp, {
          onVerified: (paidOrder) => {
            settled = true;
            clearCart();
            setIsProcessing(false);
            navigateToOrderTracking(paidOrder || order);
          },
          onPending: () => {
            // Paid, but the confirmation is still on its way (webhook decides).
            settled = true;
            clearCart();
            setIsProcessing(false);
            navigateToOrderTracking(order);
          },
          onPaymentFailed: (msg) => {
            toast.error(msg);
          },
          onDismiss: () => {
            if (settled) return;
            setIsProcessing(false);
            OrderAPI.abandonRazorpayPayment(order.orderId)
              .then(() => toast('Payment not completed. Your order was not placed.', { icon: 'ℹ️' }))
              .catch((e) => {
                if (e.response?.data?.code === 'PAYMENT_IN_PROGRESS') {
                  clearCart();
                  navigateToOrderTracking(order);
                }
              });
          },
          onLoadFailed: () => {
            setIsProcessing(false);
            OrderAPI.abandonRazorpayPayment(order.orderId).catch(() => {});
            toast.error('Could not open the payment page. Please check your internet and try again.');
          },
        });
        if (!opened) setIsProcessing(false);
        return;
      }

      // ── CASE 4: 100% ZEEBAC POINTS FLOW ──
      clearCart();
      setIsProcessing(false);
      navigateToOrderTracking(order);
    } catch (err) {
      console.error('Order checkout error', err);
      const data = err.response?.data;
      // Store pickup can only be paid into the store's own UPI. If the store has
      // not added a UPI ID, fall the customer back to paying at the counter.
      if (data?.code === 'STORE_UPI_UNAVAILABLE') {
        setPaymentMethod('Cash');
        alert(data.message || 'This store has not added a UPI ID yet. Please pay at the store counter on pickup.');
        setIsProcessing(false);
        return;
      }
      alert(data?.message || 'Unable to process order right now. Please try again.');
      setIsProcessing(false);
    }
  };

  // Verify UPI Payment with 12-digit UTR
  const handleVerifyUpiPayment = async () => {
    if (!upiIntentData?.orderId || isVerifyingUpi) return;
    const cleanUtr = utrInput.trim();

    if (cleanUtr && !/^\d{12}$/.test(cleanUtr)) {
      alert('Please enter a valid 12-digit UPI Reference ID (UTR)');
      return;
    }

    setIsVerifyingUpi(true);
    try {
      const res = await OrderAPI.verifyOrderUpi(upiIntentData.orderId, cleanUtr);
      if (res.success && res.data?.order) {
        clearCart();
        setUpiIntentData(null);
        navigateToOrderTracking(res.data.order);
      } else {
        alert(res.message || 'Payment verification failed');
      }
    } catch (err) {
      console.error('Verification error', err);
      alert(err.response?.data?.message || 'Could not verify UPI payment. Please check UTR number.');
    } finally {
      setIsVerifyingUpi(false);
    }
  };

  // 1-Click Dummy Test Payment for development & manual testing
  const handleDummyTestPay = async () => {
    if (!upiIntentData?.orderId || isVerifyingUpi) return;
    const dummyUtr = '9' + Date.now().toString().slice(-11);
    setUtrInput(dummyUtr);
    setIsVerifyingUpi(true);
    try {
      const res = await OrderAPI.verifyOrderUpi(upiIntentData.orderId, dummyUtr);
      if (res.success && res.data?.order) {
        clearCart();
        setUpiIntentData(null);
        navigateToOrderTracking(res.data.order);
      } else {
        alert(res.message || 'Payment verification failed');
      }
    } catch (err) {
      alert(err.response?.data?.message || 'Could not verify test payment.');
    } finally {
      setIsVerifyingUpi(false);
    }
  };

  // ─────────────────────────────────────────────────────────────
  // 1. EMPTY CART STATE
  // ─────────────────────────────────────────────────────────────
  if (items.length === 0 && !upiIntentData) {
    return (
      <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-28">
        <header className="sticky top-0 z-40 bg-white/90 backdrop-blur-md px-4 py-3 border-b border-slate-100 shadow-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <button
              onClick={() => safeNavigateBack(navigate, '/home')}
              className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-800 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[24px]">arrow_back</span>
            </button>
            <h1 className="font-display font-black text-[18px] text-slate-900 leading-tight">
              {t('Your Cart')}
            </h1>
          </div>
        </header>

        <main className="flex-1 app-container px-4 py-12 flex flex-col items-center justify-center text-center space-y-4">
          <div className="w-24 h-24 rounded-full bg-purple-50 text-primary flex items-center justify-center shadow-inner">
            <span className="material-symbols-outlined text-[48px]">shopping_cart</span>
          </div>

          <div className="space-y-1.5 max-w-xs">
            <h2 className="font-display font-black text-[20px] text-slate-900">
              {t('Your cart is empty')}
            </h2>
            <p className="text-[12.5px] text-slate-500 leading-relaxed">
              {t('Explore nearby partner shops to add products and get decided cashback points on every product!')}
            </p>
          </div>

          <div className="w-full max-w-xs space-y-2 mt-2">
            <button
              onClick={() => navigate('/explore')}
              className="w-full btn-primary-gradient text-white px-6 py-3 rounded-2xl font-bold text-[13px] flex items-center justify-center gap-2 shadow-md shadow-primary/25 cursor-pointer active:scale-95 transition-all"
            >
              <span className="material-symbols-outlined text-[18px]">storefront</span>
              <span>{t('Explore Partner Stores')}</span>
            </button>
            <button
              onClick={() => navigate('/orders')}
              className="w-full py-2.5 px-4 rounded-2xl border border-purple-200 bg-purple-50/60 hover:bg-purple-100/60 text-purple-700 font-bold text-[12px] flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-all"
            >
              <span className="material-symbols-outlined text-[16px]">local_shipping</span>
              <span>View My Online Orders & Deliveries</span>
            </button>
          </div>
        </main>

        <BottomNavBar />
      </div>
    );
  }

  // ─────────────────────────────────────────────────────────────
  // 2. FULL SHOPPING CART & ZOMATO-STYLE STEP-BY-STEP FLOW
  // ─────────────────────────────────────────────────────────────
  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-36">
      {/* Top Header */}
      <header className="sticky top-0 z-40 bg-white/90 backdrop-blur-md px-4 py-3 border-b border-slate-100 shadow-xs flex items-center justify-between">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            onClick={() => safeNavigateBack(navigate, '/vendor-detail')}
            className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-800 cursor-pointer transition-colors shrink-0"
            title={t('Back')}
          >
            <span className="material-symbols-outlined text-[24px]">arrow_back</span>
          </button>
          <div className="min-w-0">
            <h1 className="font-display font-black text-[17px] text-slate-900 truncate leading-tight">
              {effectiveVendor.storeName}
            </h1>
            <p className="text-[11px] text-slate-500 font-medium truncate">
              {totalItemsCount} {totalItemsCount === 1 ? 'item' : 'items'} in cart{getVendorCity(effectiveVendor) ? ` • ${getVendorCity(effectiveVendor)}` : ''}
            </p>
          </div>
        </div>

        <button
          onClick={clearCart}
          className="text-[11.5px] font-bold text-red-500 hover:text-red-700 px-2 py-1 rounded-lg hover:bg-red-50 transition-colors cursor-pointer"
        >
          {t('Clear')}
        </button>
      </header>

      {/* Main Content */}
      <main className="flex-1 app-container px-3.5 sm:px-4 py-4 text-left lg:grid lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-5 lg:items-start">
        {/* Left column: cart, fulfillment & timing */}
        <div className="space-y-3.5">
        {/* 1 Zeebac Point = 1 Rs. Banner */}
        <div className="bg-gradient-to-r from-purple-900 via-indigo-900 to-purple-950 text-white px-4 py-2.5 rounded-2xl shadow-xs flex items-center justify-center gap-2 text-center">
          <span className="material-symbols-outlined text-amber-400 text-[18px]">stars</span>
          <span className="text-[13px] font-black text-amber-300 tracking-wide">
            1 Zeebac Point = 1 Rs.
          </span>
        </div>

        {/* Fulfillment Type Toggle (Pickup vs Delivery) */}
        <div className="bg-white rounded-2xl p-1.5 border border-slate-100 shadow-2xs grid grid-cols-2 gap-1.5">
          <button
            onClick={() => {
              setFulfillmentType('delivery');
              setSelectedInstructionPill('');
            }}
            className={`py-2 px-3 rounded-xl text-[12px] font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              fulfillmentType === 'delivery'
                ? 'btn-primary-gradient text-white shadow-xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            <span className="material-symbols-outlined text-[16px]">local_shipping</span>
            <span>{t('Rider Delivery')}</span>
          </button>

          <button
            onClick={() => {
              setFulfillmentType('pickup');
              setSelectedInstructionPill('');
            }}
            className={`py-2 px-3 rounded-xl text-[12px] font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              fulfillmentType === 'pickup'
                ? 'btn-primary-gradient text-white shadow-xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            <span className="material-symbols-outlined text-[16px]">storefront</span>
            <span>{t('Store Pickup')}</span>
          </button>
        </div>

        {/* ── STEP 1: CART ITEMS LIST (ZOMATO STYLE) ── */}
        <div className="bg-white rounded-3xl p-3.5 sm:p-4 border border-slate-100 shadow-2xs space-y-3">
          <div className="flex items-center justify-between border-b border-slate-100 pb-2">
            <h2 className="font-display font-black text-[14px] text-slate-900">
              {t('Items in Order')} ({items.length})
            </h2>
            <button
              onClick={() => navigate('/vendor-detail', { state: { vendor: effectiveVendor } })}
              className="text-[11.5px] font-bold text-primary hover:underline cursor-pointer flex items-center gap-0.5"
            >
              <span className="material-symbols-outlined text-[14px]">add</span>
              <span>{t('Add more items')}</span>
            </button>
          </div>

          <div className="divide-y divide-slate-100">
            {items.map((item, index) => {
              const quoted = quote?.items?.[index];
              const unitPrice = quoted?.price ?? item.price;
              const cashbackPercentage = quoted?.cashbackPercentage ?? item.cashbackPercentage;
              const itemCashback = quoted?.cashbackPoints ?? r2(unitPrice * item.quantity * (cashbackPercentage / 100));

              return (
                <div
                  key={`${item._id || item.id}::${item.variantId || ''}`}
                  className="py-3 flex items-center justify-between gap-3"
                >
                  {/* Thumbnail & Product Details */}
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <div className="w-12 h-12 rounded-xl bg-slate-50 border border-slate-100 shrink-0 overflow-hidden flex items-center justify-center p-1">
                      {item.image ? (
                        <img src={item.image} alt={item.name} className="w-full h-full object-contain" />
                      ) : (
                        <span className="material-symbols-outlined text-slate-400 text-[20px]">shopping_bag</span>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-[13px] text-slate-900 truncate leading-tight">{item.name}</p>
                      {/* The option chosen, so the basket shows exactly what is
                          being bought — and at that option's price. */}
                      {item.variant && (
                        <span className="inline-block text-[10px] font-black text-primary bg-purple-50 border border-purple-100 px-1.5 py-0.5 rounded mt-0.5">
                          {item.variant}
                        </span>
                      )}
                      <div className="flex items-center gap-2 mt-0.5">
                        <span className="font-black text-[13px] text-slate-900">₹{unitPrice}</span>
                        {item.originalPrice && item.originalPrice > unitPrice && (
                          <span className="text-[11px] text-slate-400 line-through">₹{item.originalPrice}</span>
                        )}
                      </div>
                      {/* Product Specific Cashback Badge */}
                      <span className="inline-block text-[9.5px] font-extrabold text-primary bg-purple-50 px-1.5 py-0.2 rounded-md mt-0.5">
                        {cashbackPercentage}% Cashback = +{formatCurrency(itemCashback)} Zeebac Points
                      </span>
                    </div>
                  </div>

                  {/* Quantity Stepper */}
                  <div className="h-8 rounded-xl btn-primary-gradient text-white flex items-center justify-between px-1.5 shadow-2xs font-black text-[12px] shrink-0 w-22">
                    <button
                      onClick={() => updateQuantity(item._id || item.id, -1, item.variantId || null)}
                      className="w-6 h-6 flex items-center justify-center rounded-lg hover:bg-white/20 active:scale-90 transition-transform cursor-pointer"
                      title="Decrease"
                    >
                      <span className="material-symbols-outlined text-[15px]">remove</span>
                    </button>
                    <span className="font-mono font-bold text-[12px] px-1">{item.quantity}</span>
                    <button
                      onClick={() => updateQuantity(item._id || item.id, 1, item.variantId || null)}
                      className="w-6 h-6 flex items-center justify-center rounded-lg hover:bg-white/20 active:scale-90 transition-transform cursor-pointer"
                      title="Increase"
                    >
                      <span className="material-symbols-outlined text-[15px]">add</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* ── STEP 2: DELIVERY TIMING (INSTANT VS SCHEDULED) ── */}
        <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-purple-700 text-[20px]">schedule</span>
              <h3 className="font-display font-black text-[13.5px] text-slate-900">
                Delivery Timing
              </h3>
            </div>
            {storeTimingInfo.isOpen ? (
              <span className="text-[10px] font-extrabold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Store Open
              </span>
            ) : (
              <span className="text-[10px] font-extrabold text-amber-800 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200">
                Store Closed • Opens {storeTimingInfo.openTimeStr}
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={!storeTimingInfo.isOpen}
              onClick={() => setDeliveryType('INSTANT')}
              className={`p-3 rounded-xl border text-left transition-all ${
                !storeTimingInfo.isOpen
                  ? 'opacity-40 border-slate-200 bg-slate-50 cursor-not-allowed'
                  : deliveryType === 'INSTANT'
                  ? 'border-purple-600 bg-purple-50/60 shadow-xs'
                  : 'border-slate-200 hover:border-slate-300 bg-white cursor-pointer'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-black text-[12.5px] text-slate-900 flex items-center gap-1">
                  <span className="material-symbols-outlined text-[14px] align-middle">bolt</span> Instant
                </span>
                {deliveryType === 'INSTANT' && storeTimingInfo.isOpen && (
                  <span className="w-2 h-2 rounded-full bg-purple-600" />
                )}
              </div>
              <p className="text-[10.5px] text-slate-500 mt-0.5">
                {storeTimingInfo.isOpen ? '10-15 mins delivery' : 'Store is closed'}
              </p>
            </button>

            <button
              type="button"
              onClick={() => setDeliveryType('SCHEDULED')}
              className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                deliveryType === 'SCHEDULED' || !storeTimingInfo.isOpen
                  ? 'border-purple-600 bg-purple-50/60 shadow-xs'
                  : 'border-slate-200 hover:border-slate-300 bg-white'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-black text-[12.5px] text-slate-900 flex items-center gap-1">
                  <span className="material-symbols-outlined text-[14px] align-middle">calendar_month</span> Scheduled
                </span>
                {(deliveryType === 'SCHEDULED' || !storeTimingInfo.isOpen) && (
                  <span className="w-2 h-2 rounded-full bg-purple-600" />
                )}
              </div>
              <p className="text-[10.5px] text-slate-500 mt-0.5">
                Choose delivery slot
              </p>
            </button>
          </div>

          {(deliveryType === 'SCHEDULED' || !storeTimingInfo.isOpen) && (
            <div className="pt-2 space-y-3 animate-fadeIn">
              {/* 1. Date Selection Section */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[11.5px] font-black text-slate-800 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[15px] text-purple-700">calendar_today</span>
                    Select Delivery Date:
                  </label>
                  <span className="text-[10px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-full">
                    {formattedScheduledDate}
                  </span>
                </div>

                <div className="grid grid-cols-4 gap-1.5">
                  {/* Today Button */}
                  <button
                    type="button"
                    disabled={dateCalculations.isTodayDisabled}
                    onClick={() => setDateMode('today')}
                    className={`py-2 px-1 rounded-xl text-center border transition-all cursor-pointer ${
                      dateCalculations.isTodayDisabled
                        ? 'opacity-40 border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                        : dateMode === 'today'
                        ? 'border-purple-600 bg-purple-600 text-white shadow-xs font-black'
                        : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold'
                    }`}
                  >
                    <span className="block text-[11px] leading-tight">Today</span>
                    <span className={`block text-[9px] truncate ${dateMode === 'today' ? 'text-purple-100' : 'text-slate-400'}`}>
                      {dateCalculations.todayShortLabel}
                    </span>
                  </button>

                  {/* Tomorrow Button */}
                  <button
                    type="button"
                    onClick={() => setDateMode('tomorrow')}
                    className={`py-2 px-1 rounded-xl text-center border transition-all cursor-pointer ${
                      dateMode === 'tomorrow'
                        ? 'border-purple-600 bg-purple-600 text-white shadow-xs font-black'
                        : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold'
                    }`}
                  >
                    <span className="block text-[11px] leading-tight">Tomorrow</span>
                    <span className={`block text-[9px] truncate ${dateMode === 'tomorrow' ? 'text-purple-100' : 'text-slate-400'}`}>
                      {dateCalculations.tomorrowShortLabel}
                    </span>
                  </button>

                  {/* Day After Button */}
                  <button
                    type="button"
                    onClick={() => setDateMode('day_after')}
                    className={`py-2 px-1 rounded-xl text-center border transition-all cursor-pointer ${
                      dateMode === 'day_after'
                        ? 'border-purple-600 bg-purple-600 text-white shadow-xs font-black'
                        : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold'
                    }`}
                  >
                    <span className="block text-[11px] leading-tight">Day After</span>
                    <span className={`block text-[9px] truncate ${dateMode === 'day_after' ? 'text-purple-100' : 'text-slate-400'}`}>
                      {dateCalculations.dayAfterShortLabel}
                    </span>
                  </button>

                  {/* Custom Calendar Date Button */}
                  <button
                    type="button"
                    onClick={() => setDateMode('custom')}
                    className={`py-2 px-1 rounded-xl text-center border transition-all cursor-pointer ${
                      dateMode === 'custom'
                        ? 'border-purple-600 bg-purple-600 text-white shadow-xs font-black'
                        : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold'
                    }`}
                  >
                    <span className="block text-[11px] leading-tight"><span className="material-symbols-outlined text-[12px] align-middle">calendar_month</span> Custom</span>
                    <span className={`block text-[9px] truncate ${dateMode === 'custom' ? 'text-purple-100' : 'text-slate-400'}`}>
                      Pick Date
                    </span>
                  </button>
                </div>

                {/* When Custom Date is chosen, show date input */}
                {dateMode === 'custom' && (
                  <div className="pt-1.5 flex items-center gap-2">
                    <input
                      type="date"
                      min={dateCalculations.todayIso}
                      max={dateCalculations.maxDateIso}
                      value={customDate}
                      onChange={(e) => setCustomDate(e.target.value)}
                      className="flex-1 h-9 px-3 bg-purple-50/50 border border-purple-300 rounded-xl text-[12px] font-bold text-slate-800 focus:bg-white focus:border-purple-600 outline-none cursor-pointer"
                    />
                    <span className="text-[11px] font-black text-purple-700 shrink-0">
                      {formattedCustomDatePreview}
                    </span>
                  </div>
                )}
              </div>

              {/* 2. Time Mode Selection (Slots vs Custom Time) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[11.5px] font-black text-slate-800 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[15px] text-purple-700">schedule</span>
                    Select Delivery Time:
                  </label>
                  <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
                    <button
                      type="button"
                      onClick={() => setTimeMode('slot')}
                      className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold transition-all cursor-pointer ${
                        timeMode === 'slot' ? 'bg-white text-purple-700 shadow-2xs' : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      Time Slot
                    </button>
                    <button
                      type="button"
                      onClick={() => setTimeMode('custom')}
                      className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold transition-all cursor-pointer ${
                        timeMode === 'custom' ? 'bg-white text-purple-700 shadow-2xs' : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[14px] align-middle">schedule</span> Custom Time
                    </button>
                  </div>
                </div>

                {/* Mode A: Standard Slots */}
                {timeMode === 'slot' && (
                  <div className="grid grid-cols-2 gap-1.5">
                    {standardSlots.map((slot) => {
                      const isPast = dateMode === 'today' && dateCalculations.currentHour >= slot.endHour - 1;
                      const isSelected = selectedSlot === slot.name || selectedSlot === slot.label;
                      return (
                        <button
                          key={slot.id}
                          type="button"
                          disabled={isPast}
                          onClick={() => setSelectedSlot(slot.name)}
                          className={`p-2 rounded-xl border text-left transition-all ${
                            isPast
                              ? 'opacity-40 border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                              : isSelected
                              ? 'border-purple-600 bg-purple-50 text-purple-950 shadow-2xs font-bold cursor-pointer'
                              : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700 font-medium cursor-pointer'
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] font-black flex items-center gap-1">
                              <span className="material-symbols-outlined text-[13px] text-purple-600">{slot.icon}</span>
                              {slot.name}
                            </span>
                            {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-purple-600" />}
                          </div>
                          <p className="text-[9.5px] text-slate-500 mt-0.5">
                            {isPast ? 'Slot Passed' : slot.time}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Mode B: Custom Exact Time */}
                {timeMode === 'custom' && (
                  <div className="space-y-2 p-2.5 bg-slate-50 rounded-xl border border-slate-200">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-bold text-slate-600 shrink-0">Choose Time:</span>
                      <input
                        type="time"
                        value={customTime}
                        min="07:00"
                        max="22:30"
                        step="900"
                        onChange={(e) => setCustomTime(e.target.value)}
                        className="flex-1 h-9 px-3 bg-white border border-purple-300 rounded-xl text-[12.5px] font-black text-purple-950 focus:border-purple-600 outline-none cursor-pointer"
                      />
                      <span className="text-[11.5px] font-black text-purple-700 bg-purple-100 px-2.5 py-1 rounded-lg shrink-0">
                        {format12hTime(customTime)}
                      </span>
                    </div>

                    {/* Quick Suggestions */}
                    <div>
                      <span className="text-[9.5px] font-bold text-slate-400 uppercase tracking-wider block mb-1">
                        Quick Times:
                      </span>
                      <div className="flex flex-wrap gap-1">
                        {['09:00', '11:00', '14:00', '16:30', '18:30', '20:30'].map((timeStr) => (
                          <button
                            key={timeStr}
                            type="button"
                            onClick={() => setCustomTime(timeStr)}
                            className={`px-2 py-1 rounded-lg text-[10px] font-extrabold transition-all cursor-pointer ${
                              customTime === timeStr
                                ? 'bg-purple-600 text-white shadow-xs'
                                : 'bg-white border border-slate-200 text-slate-700 hover:bg-purple-50'
                            }`}
                          >
                            {format12hTime(timeStr)}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* 3. Live Confirmation Badge */}
              <div className="bg-purple-50/80 border border-purple-200/80 rounded-xl p-2.5 flex items-center gap-2 text-purple-950">
                <span className="material-symbols-outlined text-purple-700 text-[18px] shrink-0">
                  check_circle
                </span>
                <p className="text-[11px] font-bold leading-tight">
                  Delivery will arrive: <span className="font-black text-purple-700">{formattedScheduledDate}</span> at <span className="font-black text-purple-700">{formattedScheduledSlot}</span>
                </p>
              </div>

              {!storeTimingInfo.isOpen && (
                <p className="text-[10.5px] text-amber-700 bg-amber-50 p-2 rounded-lg leading-tight border border-amber-200">
                  <span className="material-symbols-outlined text-[14px] align-middle">bedtime</span> Note: Store is closed right now. Your order will be prepared and delivered on this scheduled date and slot.
                </p>
              )}
            </div>
          )}
        </div>

        {/* ── STEP 3: INSTRUCTIONS ──
            Shown for both fulfilment types; the suggestions change, because
            "Leave at door" means nothing when the customer collects in person.
            Either way the text reaches the seller, and the rider too on a
            delivery, so nothing typed here is thrown away. */}
        <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-2.5 animate-fadeIn">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-purple-700 text-[18px]">notes</span>
              <h3 className="font-display font-black text-[13.5px] text-slate-900">
                {isPickup ? 'Note for the store' : 'Delivery Instructions'}
              </h3>
            </div>

            <div className="flex gap-2 overflow-x-auto hide-scrollbar py-0.5">
              {(isPickup
                ? [
                    { label: 'Pack separately', icon: 'inventory_2' },
                    { label: 'Call when ready', icon: 'ring_volume' },
                    { label: 'Need a carry bag', icon: 'shopping_bag' },
                    { label: 'Keep the bill inside', icon: 'receipt_long' },
                  ]
                : [
                    { label: 'Avoid calling', icon: 'notifications_off' },
                    { label: 'Leave at door', icon: 'door_front' },
                    { label: 'Call on arrival', icon: 'ring_volume' },
                    { label: 'Leave with guard', icon: 'shield_person' },
                  ]
              ).map((pill) => {
                const isSelected = selectedInstructionPill === pill.label;
                return (
                  <button
                    key={pill.label}
                    type="button"
                    onClick={() => setSelectedInstructionPill(isSelected ? '' : pill.label)}
                    className={`px-3 py-1.5 rounded-xl text-[11px] font-bold whitespace-nowrap flex items-center gap-1 transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-purple-700 text-white shadow-xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    }`}
                  >
                    <span className="material-symbols-outlined text-[14px]">{pill.icon}</span>
                    <span>{pill.label}</span>
                  </button>
                );
              })}
            </div>

            <input
              type="text"
              value={orderNotes}
              onChange={(e) => setOrderNotes(e.target.value)}
              placeholder={
                isPickup
                  ? 'e.g. I will collect after 7pm, please keep it ready'
                  : 'e.g. Leave package at security gate or call on arrival'
              }
              className="w-full h-9 px-3 bg-slate-50 border border-slate-200 rounded-xl text-[12px] text-slate-800 focus:bg-white outline-none"
            />
            <p className="text-[10px] text-slate-400 leading-snug">
              {isPickup
                ? 'The store sees this with your order.'
                : 'The store and your delivery partner both see this.'}
            </p>
        </div>
        </div>

        {/* Right column (desktop): sticky order summary & payment */}
        <div className="space-y-3.5 mt-3.5 lg:mt-0 lg:sticky lg:top-20">
        {/* ── STEP 4: ZEEBAC POINTS REDEMPTION (1 POINT = ₹1) ── */}
        <div className="bg-white rounded-2xl p-4 border border-purple-100 shadow-2xs space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-purple-100 text-primary flex items-center justify-center">
                <span className="material-symbols-outlined text-[20px]">stars</span>
              </div>
              <div>
                <p className="font-black text-[13px] text-slate-900">Use Zeebac Points</p>
                <p className="text-[11px] text-slate-500">
                  Wallet: <strong className={walletBalance < 0 ? 'text-red-600' : 'text-primary'}>{formatCurrency(walletBalance)} Points</strong>
                </p>
                {!meetsMinRedeem && (
                  <p className="text-[10.5px] text-amber-700 font-semibold mt-0.5">
                    Minimum {MIN_REDEEMABLE_POINTS} points needed to redeem
                  </p>
                )}
              </div>
            </div>

            <button
              disabled={!meetsMinRedeem || !canStoreRedeem}
              onClick={() => setUsePoints(!usePoints)}
              className={`px-3 py-1.5 rounded-xl text-[12px] font-bold transition-all cursor-pointer ${
                !meetsMinRedeem || !canStoreRedeem
                  ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                  : usePoints
                  ? 'btn-primary-gradient text-white shadow-xs'
                  : 'bg-purple-50 text-primary hover:bg-purple-100'
              }`}
            >
              {!meetsMinRedeem ? `Min ${MIN_REDEEMABLE_POINTS} pts` : !canStoreRedeem ? 'Limit Reached' : usePoints ? 'Points Applied' : 'Apply Points'}
            </button>
          </div>

          {/* Store Redemption Limit Status */}
          {canStoreRedeem ? (
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-purple-50/50 border border-purple-100/60 text-[11px]">
              <span className="text-slate-600 flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px] text-purple-700">storefront</span>
                <span>Store Redemption Capacity:</span>
              </span>
              <span className="font-mono font-bold text-purple-900">
                ₹{formatCurrency(storeRemainingCapacity)} available
              </span>
            </div>
          ) : (
            <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11.5px] flex items-start gap-2">
              <span className="material-symbols-outlined text-[17px] text-amber-600 shrink-0 mt-0.5">warning</span>
              <div>
                <p className="font-bold text-[12px]">Customer can't redeem points</p>
                <p className="text-[11px] text-amber-800 font-medium">Reason: Redemption limit reached for this store.</p>
              </div>
            </div>
          )}

          {usePoints && canStoreRedeem && (
            <div className="bg-purple-50/70 p-2.5 rounded-xl border border-purple-100 text-[11.5px] text-slate-700 flex justify-between items-center">
              <span>Redeemed for Purchase (1 Pt = ₹1):</span>
              <span className="font-black text-primary font-mono">-₹{formatCurrency(pointsRedeemed)}</span>
            </div>
          )}
        </div>

        {/* ── RIDER TIP COMPONENT (ONLY FOR HOME DELIVERY) ── */}
        {!isPickup && (
          <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-full bg-purple-50 text-primary flex items-center justify-center font-bold">
                  <span className="material-symbols-outlined text-[18px]">volunteer_activism</span>
                </div>
                <div>
                  <h4 className="font-display font-black text-[13.5px] text-slate-900 leading-tight">
                    Tip Your Delivery Partner
                  </h4>
                  <p className="text-[11px] text-slate-500 font-medium">
                    100% of your tip goes directly to your rider
                  </p>
                </div>
              </div>
              {riderTip > 0 && (
                <button
                  type="button"
                  onClick={() => { setRiderTip(0); setCustomTipInput(''); setShowCustomTipInput(false); }}
                  className="text-red-500 hover:text-red-700 text-[11px] font-bold cursor-pointer transition-colors"
                >
                  Clear Tip
                </button>
              )}
            </div>

            {/* Quick Tip Chips */}
            <div className="grid grid-cols-5 gap-1.5 sm:gap-2">
              {[10, 20, 30, 50].map((amt) => {
                const isSelected = riderTip === amt && !showCustomTipInput;
                return (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => {
                      setRiderTip(amt);
                      setShowCustomTipInput(false);
                      setCustomTipInput('');
                    }}
                    className={`py-2 px-1 rounded-xl text-[12px] font-black font-mono transition-all cursor-pointer border flex flex-col items-center justify-center ${
                      isSelected
                        ? 'bg-purple-600 text-white border-purple-600 shadow-sm scale-102'
                        : 'bg-slate-50 hover:bg-purple-50 text-slate-700 border-slate-200/80 hover:border-purple-200'
                    }`}
                  >
                    <span>₹{amt}</span>
                  </button>
                );
              })}

              {/* Custom Tip Button */}
              <button
                type="button"
                onClick={() => setShowCustomTipInput(!showCustomTipInput)}
                className={`py-2 px-1 rounded-xl text-[11px] font-bold transition-all cursor-pointer border flex items-center justify-center ${
                  showCustomTipInput || (riderTip > 0 && ![10, 20, 30, 50].includes(riderTip))
                    ? 'bg-purple-600 text-white border-purple-600 shadow-sm'
                    : 'bg-slate-50 hover:bg-purple-50 text-slate-700 border-slate-200/80'
                }`}
              >
                <span>Custom</span>
              </button>
            </div>

            {/* Custom Tip Input */}
            {showCustomTipInput && (
              <div className="pt-1 flex items-center gap-2 animate-fadeIn">
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-xs">₹</span>
                  <input
                    type="number"
                    min="1"
                    max="1000"
                    value={customTipInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomTipInput(val);
                      const num = Math.max(0, parseInt(val, 10) || 0);
                      setRiderTip(num);
                    }}
                    placeholder="Enter tip amount"
                    className="w-full h-9 pl-7 pr-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-primary"
                  />
                </div>
                {riderTip > 0 && (
                  <span className="text-[11px] font-bold text-emerald-600 shrink-0">
                    +₹{riderTip} Applied
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* ── STEP 5: BILL DETAILS (ZOMATO BREAKDOWN: TAX, DELIVERY & PACKAGING) ── */}
        <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-2.5 text-[12.5px]">
          <h3 className="font-display font-black text-[14px] text-slate-900 border-b border-slate-100 pb-2">
            {t('Bill Details')}
          </h3>

          {/* 1. Item Total */}
          <div className="flex justify-between items-center text-slate-600">
            <span>{t('Item Total')}</span>
            <span className="font-bold text-slate-900 font-mono">₹{formatCurrency(itemTotal)}</span>
          </div>

          {/* 2. Delivery Partner Fee */}
          <div className="flex justify-between items-center text-slate-600">
            <div className="flex items-center gap-1">
              <span>Delivery Fee</span>
              {!isPickup && qualifiesForFreeDelivery && (
                <span className="text-[10px] bg-emerald-100 text-emerald-800 font-extrabold px-1.5 py-0.2 rounded">
                  Above ₹{storeDeliveryConfig.freeDeliveryAbove}
                </span>
              )}
            </div>
            <span className="font-mono">
              {isPickup ? (
                <span className="text-slate-500 font-bold">₹0 (Store Pickup)</span>
              ) : qualifiesForFreeDelivery ? (
                <span>
                  <span className="line-through text-slate-400 mr-1.5">₹{storeDeliveryConfig.deliveryCharge}</span>
                  <span className="font-black text-emerald-600 uppercase text-[11px] bg-emerald-50 px-2 py-0.5 rounded-full">
                    FREE
                  </span>
                </span>
              ) : (
                <span className="font-bold text-slate-900">₹{formatCurrency(deliveryFee)}</span>
              )}
            </span>
          </div>

          {/* Free delivery upsell message */}
          {!isPickup && !qualifiesForFreeDelivery && storeDeliveryConfig.freeDeliveryAbove > 0 && (
            <p className="text-[10.5px] text-purple-700 font-medium bg-purple-50/70 px-2.5 py-1 rounded-lg">
              Add ₹{formatCurrency(storeDeliveryConfig.freeDeliveryAbove - itemTotal)} more to get <strong>FREE Delivery</strong>!
            </p>
          )}

          {/* 3. Packaging & Handling Charge (Set by Store Owner) */}
          {!isPickup && packagingFee > 0 && (
            <div className="flex justify-between items-center text-slate-600">
              <span>Packaging & Handling Fee</span>
              <span className="font-bold text-slate-900 font-mono">₹{formatCurrency(packagingFee)}</span>
            </div>
          )}

          {/* Platform fee (set by admin) */}
          {platformFee > 0 && (
            <div className="flex justify-between items-center text-slate-600">
              <span>Platform Fee</span>
              <span className="font-bold text-slate-900 font-mono">₹{formatCurrency(platformFee)}</span>
            </div>
          )}

          {/* 4. Govt Taxes & GST — the rate on each product */}
          {taxAmount > 0 && (
            <div className="space-y-1">
              <div className="flex justify-between items-center text-slate-600">
                <span>Govt Taxes & GST {hasMixedTaxRates ? '(as per item)' : `(${taxRate}%)`}</span>
                <span className="font-bold text-slate-900 font-mono">₹{formatCurrency(taxAmount)}</span>
              </div>
              {hasMixedTaxRates && (
                <div className="pl-3 space-y-0.5">
                  {[...new Set(taxLines.filter((l) => l.tax > 0).map((l) => l.rate))]
                    .sort((a, b) => a - b)
                    .map((rate) => {
                      const slab = taxLines.filter((l) => l.rate === rate);
                      const slabTax = Math.round(slab.reduce((sum, l) => sum + l.tax, 0) * 100) / 100;
                      const slabValue = Math.round(slab.reduce((sum, l) => sum + l.taxable, 0) * 100) / 100;
                      return (
                        <div key={rate} className="flex justify-between items-center text-[11px] text-slate-400">
                          <span>GST {rate}% on ₹{formatCurrency(slabValue)}</span>
                          <span className="font-mono">₹{formatCurrency(slabTax)}</span>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          )}

          {/* GST already inside the listed price — shown, never added again */}
          {includedTaxAmount > 0 && (
            <div className="flex justify-between items-center text-slate-400 text-[11px]">
              <span>Incl. GST in item price</span>
              <span className="font-mono">₹{formatCurrency(includedTaxAmount)}</span>
            </div>
          )}

          {/* 5. Delivery Partner Tip */}
          {!isPickup && safeTip > 0 && (
            <div className="flex justify-between items-center text-slate-600">
              <span className="flex items-center gap-1.5">
                <span className="inline-flex items-center gap-1"><span className="material-symbols-outlined text-[14px] align-middle">two_wheeler</span> Delivery Partner Tip</span>
                <span className="text-[9.5px] bg-purple-100 text-purple-800 font-black px-1.5 py-0.2 rounded">100% to rider</span>
              </span>
              <span className="font-bold text-slate-900 font-mono">₹{formatCurrency(safeTip)}</span>
            </div>
          )}

          {/* 6. Zeebac Points Discount */}
          {usePoints && pointsRedeemed > 0 && (
            <div className="flex justify-between items-center text-emerald-600 font-bold">
              <span>Zeebac Points Applied (Discount):</span>
              <span className="font-mono">-₹{formatCurrency(pointsRedeemed)}</span>
            </div>
          )}

          {/* 6. Total Payable */}
          <div className="pt-2 border-t border-slate-100 flex justify-between items-center text-[14px] font-black">
            <span className="text-slate-900">{t('To Pay')}</span>
            <span className="text-primary font-mono text-[17px]">₹{formatCurrency(finalPayableAmount)}</span>
          </div>

          {/* Total Cashback Earned Badge */}
          <div className="flex justify-between items-center gap-2 text-[12px] font-bold text-purple-800 bg-purple-50 px-3 py-2.5 rounded-xl border border-purple-100">
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="material-symbols-outlined text-[16px] text-primary shrink-0">redeem</span>
              <span className="truncate">You&apos;ll earn on delivery</span>
            </span>
            <span className="font-mono font-extrabold text-[13px] text-primary whitespace-nowrap shrink-0">
              +{formatCurrency(cashbackToEarn)} pts
            </span>
          </div>
          {quote?.cashbackLimitedByStore ? (
            <p className="text-[10.5px] text-slate-500">This store has limited cashback points left right now.</p>
          ) : (
            pointsRedeemed > 0 &&
            totalCashback > 0 && (
              <p className="text-[10.5px] text-slate-500">Cashback is not earned on the part paid with points.</p>
            )
          )}
        </div>

        {/* ── STEP 5: DELIVERY ADDRESS / STORE PICKUP (RIGHT BEFORE PAYMENT) ── */}
        <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-3 animate-reveal">
          {fulfillmentType === 'pickup' ? (
            <div className="flex items-start gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-purple-50 text-purple-700 flex items-center justify-center shrink-0 mt-0.5">
                <span className="material-symbols-outlined text-[20px]">storefront</span>
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between">
                  <p className="font-bold text-[13px] text-slate-900">{effectiveVendor.storeName} Counter</p>
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md">
                    Store Pickup
                  </span>
                </div>
                <p className="text-[11.5px] text-slate-500 mt-0.5 leading-tight">{formatAddress(effectiveVendor.address) || getVendorAddressLine(effectiveVendor) || 'Address not added'}</p>
                <span className="inline-block mt-1 text-[10.5px] font-semibold text-emerald-700">
                  Ready in 10-15 mins • No Waiting
                </span>
              </div>
            </div>
          ) : selectedSavedAddress ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-purple-700 text-[20px]">location_on</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-black text-slate-900">
                      Deliver to: {selectedSavedAddress.label || 'Home'}
                    </span>
                    <span className="text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.2 bg-purple-100 text-purple-800 rounded">
                      {selectedSavedAddress.label || 'Home'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={(e) => handleOpenEditAddress(selectedSavedAddress, e)}
                    className="text-[11.5px] font-bold text-slate-700 hover:text-slate-900 cursor-pointer flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 transition-colors"
                  >
                    <span className="material-symbols-outlined text-[13px]">edit</span>
                    <span>Edit</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddressPickerModal(true)}
                    className="text-[11.5px] font-bold text-purple-700 hover:text-purple-900 cursor-pointer flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-50 hover:bg-purple-100 transition-colors"
                  >
                    <span className="material-symbols-outlined text-[13px]">swap_horiz</span>
                    <span>Change</span>
                  </button>
                </div>
              </div>

              <div className="pl-6 space-y-0.5">
                <p className="text-[12px] font-bold text-slate-800 leading-snug">
                  {selectedSavedAddress.houseNo}, {selectedSavedAddress.street}
                  {selectedSavedAddress.landmark ? `, Near ${selectedSavedAddress.landmark}` : ''}
                </p>
                <p className="text-[11px] text-slate-500">
                  {selectedSavedAddress.city} - {selectedSavedAddress.pincode}
                </p>
                <p className="text-[11px] text-slate-500">
                  Recipient: <span className="text-slate-700 font-semibold">{selectedSavedAddress.receiverName}</span> ({selectedSavedAddress.receiverPhone})
                </p>
              </div>
            </div>
          ) : (
            <div className="bg-gradient-to-r from-purple-50 via-indigo-50/70 to-purple-50 rounded-2xl p-4 border-2 border-dashed border-purple-300 shadow-2xs space-y-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center shrink-0">
                  <span className="material-symbols-outlined text-[24px]">add_location_alt</span>
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="font-display font-black text-[14px] text-slate-900">
                    Step 1: Add Delivery Address
                  </h3>
                  <p className="text-[11.5px] text-slate-600">
                    Please provide your delivery address to proceed to payment.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowAddAddressModal(true)}
                className="w-full py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white text-[12.5px] font-bold shadow-xs cursor-pointer active:scale-95 transition-all flex items-center justify-center gap-1.5"
              >
                <span className="material-symbols-outlined text-[16px]">add_circle</span>
                <span>+ Add Delivery Address</span>
              </button>
            </div>
          )}
        </div>

        {/* ── STEP 6: PAYMENT METHOD SELECTOR (UNLOCKED ONLY AFTER ADDRESS IS SET OR STORE PICKUP) ── */}
        {!isPickup && !selectedSavedAddress && !deliveryAddress?.trim() ? (
          <div className="bg-slate-50/90 rounded-2xl p-4 border border-dashed border-slate-200 shadow-2xs space-y-2 text-center animate-fadeIn">
            <div className="flex items-center justify-center gap-2 text-slate-500 font-bold text-[13px]">
              <span className="material-symbols-outlined text-[20px] text-slate-400">lock</span>
              <span>Step 2: Payment Method Locked</span>
            </div>
            <p className="text-[11.5px] text-slate-500 max-w-xs mx-auto">
              Please add your delivery address above. Once address is set, payment options (Direct UPI, Cash on Delivery & Online) will unlock automatically.
            </p>
          </div>
        ) : (
          <div className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-3 animate-fadeIn">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-black text-[14px] text-slate-900">
                {t('Select Payment Method')}
              </h3>
              <span className="text-[11px] font-bold text-slate-500">
                {paymentMethod === 'Cash'
                  ? isPickup
                    ? 'Pay at Store Selected'
                    : 'COD Selected'
                  : paymentMethod === 'Online'
                  ? isPickup
                    ? 'Store UPI Selected'
                    : 'Online Selected'
                  : 'Points Selected'}
              </span>
            </div>

            <div className="space-y-2.5">
              {/* 2. Cash on Delivery (COD) / Pay on Delivery */}
              {finalPayableAmount > 0 && (
                <label
                  onClick={() => setPaymentMethod('Cash')}
                  className={`p-3 rounded-2xl border flex items-center justify-between cursor-pointer transition-all ${
                    paymentMethod === 'Cash'
                      ? 'border-emerald-600 bg-emerald-50/50 shadow-xs ring-1 ring-emerald-600/20'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center transition-colors ${
                        paymentMethod === 'Cash' ? 'bg-emerald-600 text-white shadow-xs' : 'bg-emerald-100 text-emerald-700'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[20px]">payments</span>
                    </div>
                    <div>
                      <div className="flex items-center gap-1.5">
                        <p className="font-bold text-[13px] text-slate-900">
                          {isPickup ? 'Pay on Store Pickup' : 'Cash on Delivery (COD)'}
                        </p>
                        <span className="text-[10px] font-extrabold bg-blue-100 text-blue-800 px-1.5 py-0.5 rounded">
                          {isPickup ? 'Counter Pay' : 'Doorstep Pay'}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500">
                        {isPickup
                          ? 'Pay via Cash or UPI at store counter upon pickup'
                          : 'Pay via Cash or UPI to rider at doorstep upon delivery'}
                      </p>
                    </div>
                  </div>
                  <div
                    className={`w-4 h-4 rounded-full border-2 flex items-center justify-center transition-colors ${
                      paymentMethod === 'Cash' ? 'border-emerald-600' : 'border-slate-300'
                    }`}
                  >
                    {paymentMethod === 'Cash' && <div className="w-2 h-2 rounded-full bg-emerald-600" />}
                  </div>
                </label>
              )}

              {/* 3. Cards & Netbanking (Online) */}
              {finalPayableAmount > 0 && (
                <label
                  onClick={() => setPaymentMethod('Online')}
                  className={`p-3 rounded-2xl border flex items-center justify-between cursor-pointer transition-all ${
                    paymentMethod === 'Online'
                      ? 'border-indigo-600 bg-indigo-50/50 shadow-xs ring-1 ring-indigo-600/20'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center transition-colors ${
                        paymentMethod === 'Online' ? 'bg-indigo-600 text-white shadow-xs' : 'bg-indigo-100 text-indigo-700'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[20px]">{isPickup ? 'account_balance_wallet' : 'credit_card'}</span>
                    </div>
                    <div>
                      <div className="flex items-center gap-1.5">
                        <p className="font-bold text-[13px] text-slate-900">{isPickup ? 'Pay by UPI to Store' : 'Pay Online'}</p>
                        <span className="text-[10px] font-extrabold bg-purple-100 text-purple-800 px-1.5 py-0.5 rounded">
                          {isPickup ? 'Direct to Store UPI' : 'Secure via Razorpay'}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500">
                        {isPickup
                          ? `Opens GPay / PhonePe / Paytm and pays ${effectiveVendor?.storeName || 'the store'} directly — just like buying at the counter`
                          : 'UPI (GPay, PhonePe, Paytm), Cards, Netbanking, Wallets'}
                      </p>
                    </div>
                  </div>
                  <div
                    className={`w-4 h-4 rounded-full border-2 flex items-center justify-center transition-colors ${
                      paymentMethod === 'Online' ? 'border-indigo-600' : 'border-slate-300'
                    }`}
                  >
                    {paymentMethod === 'Online' && <div className="w-2 h-2 rounded-full bg-indigo-600" />}
                  </div>
                </label>
              )}

              {/* 4. 100% Zeebac Points Payment */}
              {finalPayableAmount === 0 && pointsRedeemed > 0 && (
                <label
                  onClick={() => setPaymentMethod('Points')}
                  className={`p-3 rounded-2xl border flex items-center justify-between cursor-pointer transition-all ${
                    paymentMethod === 'Points'
                      ? 'border-emerald-600 bg-emerald-50/50 shadow-xs ring-1 ring-emerald-600/20'
                      : 'border-slate-200'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-xs">
                      <span className="material-symbols-outlined text-[20px]">stars</span>
                    </div>
                    <div>
                      <p className="font-bold text-[12.5px] text-emerald-900">100% Zeebac Points Purchase</p>
                      <p className="text-[10.5px] text-emerald-700">₹0 Payable • Covered by {formatCurrency(pointsRedeemed)} Points</p>
                    </div>
                  </div>
                  <div className="w-4 h-4 rounded-full border-2 border-emerald-600 flex items-center justify-center">
                    <div className="w-2 h-2 rounded-full bg-emerald-600" />
                  </div>
                </label>
              )}
            </div>
          </div>
        )}
        </div>
      </main>

      {/* ── STICKY BOTTOM CHECKOUT BAR (ZOMATO STYLE) ── */}
      <footer className="fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-100 px-4 py-3 shadow-lg">
        <div className="max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto flex items-center justify-between lg:justify-end gap-3 lg:gap-6">
          <div>
            <p className="text-[11px] text-slate-500 font-bold uppercase tracking-wider">{t('Total Payable')}</p>
            <div className="flex items-baseline gap-1.5">
              <span className="font-display font-black text-[20px] text-slate-900 font-mono">
                ₹{formatCurrency(finalPayableAmount)}
              </span>
              {pointsRedeemed > 0 && (
                <span className="text-[11px] text-emerald-600 font-bold font-mono">
                  ({formatCurrency(pointsRedeemed)} pts used)
                </span>
              )}
            </div>
          </div>

          {!isPickup && !selectedSavedAddress && !deliveryAddress?.trim() ? (
            <button
              type="button"
              onClick={() => setShowAddAddressModal(true)}
              className="flex-1 lg:flex-none lg:w-[400px] py-3.5 px-4 rounded-2xl bg-gradient-to-r from-purple-700 to-indigo-600 hover:opacity-95 text-white font-bold text-[13.5px] flex items-center justify-center gap-2 shadow-md shadow-purple-600/25 cursor-pointer active:scale-95 transition-all"
            >
              <span className="material-symbols-outlined text-[18px]">add_location_alt</span>
              <span>Add Address to Proceed</span>
            </button>
          ) : (
            <button
              onClick={handlePlaceOrder}
              disabled={isProcessing || isQuoting}
              className={`flex-1 lg:flex-none lg:w-[400px] py-3.5 px-4 rounded-2xl btn-primary-gradient text-white font-bold text-[13.5px] flex items-center justify-center gap-2 shadow-md shadow-primary/25 cursor-pointer active:scale-95 transition-all ${
                isProcessing || isQuoting ? 'opacity-70 cursor-not-allowed' : ''
              }`}
            >
              {isProcessing ? (
                <>
                  <span className="animate-spin material-symbols-outlined text-[18px]">progress_activity</span>
                  <span>Processing Order...</span>
                </>
              ) : paymentMethod === 'Points' ? (
                <>
                  <span className="material-symbols-outlined text-[18px]">stars</span>
                  <span>Place Order with Points</span>
                </>
              ) : paymentMethod === 'Cash' ? (
                <>
                  <span className="material-symbols-outlined text-[18px]">payments</span>
                  <span>Place Order (Cash on Delivery)</span>
                </>
              ) : paymentMethod === 'Online' ? (
                <>
                  <span className="material-symbols-outlined text-[18px]">{isPickup ? 'bolt' : 'credit_card'}</span>
                  <span>
                    Pay ₹{formatCurrency(finalPayableAmount)} {isPickup ? 'via Store UPI' : 'Online'}
                  </span>
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined text-[18px]">bolt</span>
                  <span>Pay ₹{formatCurrency(finalPayableAmount)} via Direct UPI</span>
                </>
              )}
            </button>
          )}
        </div>
      </footer>

      {/* ───────────────────────────────────────────────────────────── */}
      {/* MODAL 1: SAVED ADDRESSES SELECTOR / PICKER (ZOMATO STYLE) */}
      {/* ───────────────────────────────────────────────────────────── */}
      {showAddressPickerModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 animate-reveal">
          <div className="bg-white w-full max-w-md rounded-t-3xl sm:rounded-3xl p-5 pb-[calc(1.25rem+max(1.25rem,env(safe-area-inset-bottom)))] sm:pb-5 shadow-2xl space-y-4 max-h-[85vh] flex flex-col text-left">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-purple-700 text-[22px]">location_on</span>
                <h3 className="font-display font-black text-base text-slate-900">Select Delivery Address</h3>
              </div>
              <button
                onClick={() => setShowAddressPickerModal(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              {savedAddresses.map((addr) => {
                const isSelected = addr._id === selectedAddressId;
                return (
                  <div
                    key={addr._id}
                    onClick={() => handleSelectAddress(addr)}
                    className={`p-3.5 rounded-2xl border-2 transition-all cursor-pointer relative ${
                      isSelected
                        ? 'border-purple-600 bg-purple-50/40'
                        : 'border-slate-100 hover:border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-purple-700 text-[18px]">
                          {addr.label?.toLowerCase() === 'work' ? 'work' : 'home'}
                        </span>
                        <span className="font-black text-sm text-slate-900">{addr.label || 'Home'}</span>
                        {addr.isDefault && (
                          <span className="text-[9px] font-black uppercase tracking-wider bg-slate-100 text-slate-600 px-1.5 py-0.2 rounded">
                            Default
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          onClick={(e) => handleOpenEditAddress(addr, e)}
                          className="w-7 h-7 rounded-full text-slate-400 hover:text-purple-700 hover:bg-purple-50 flex items-center justify-center transition-colors cursor-pointer"
                          title="Edit address"
                        >
                          <span className="material-symbols-outlined text-[15px]">edit</span>
                        </button>
                        <button
                          onClick={(e) => handleDeleteAddress(addr._id, e)}
                          className="w-7 h-7 rounded-full text-slate-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center transition-colors cursor-pointer"
                          title="Delete address"
                        >
                          <span className="material-symbols-outlined text-[16px]">delete</span>
                        </button>
                        <div
                          className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                            isSelected ? 'border-purple-600' : 'border-slate-300'
                          }`}
                        >
                          {isSelected && <div className="w-2 h-2 rounded-full bg-purple-600" />}
                        </div>
                      </div>
                    </div>

                    <p className="text-xs text-slate-700 font-medium mt-1 leading-snug">
                      {addr.houseNo}, {addr.street}
                      {addr.landmark ? `, Near ${addr.landmark}` : ''}
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      {addr.city} - {addr.pincode} • Phone: {addr.receiverPhone || currentUser?.phone}
                    </p>
                    {Number.isFinite(Number(addr.latitude)) && Number.isFinite(Number(addr.longitude)) && !(Number(addr.latitude) === 0 && Number(addr.longitude) === 0) ? (
                      <span className="inline-flex items-center gap-1 mt-1.5 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                        <span className="material-symbols-outlined text-[12px]">my_location</span>
                        Exact map pin saved
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 mt-1.5 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-700 text-[10px] font-bold">
                        <span className="material-symbols-outlined text-[12px]">location_searching</span>
                        Tap edit to pin exact map location
                      </span>
                    )}
                  </div>
                );
              })}

              {savedAddresses.length === 0 && (
                <div className="text-center py-6 text-slate-400">
                  <span className="material-symbols-outlined text-[36px] opacity-40">location_off</span>
                  <p className="text-xs font-bold mt-1">No saved addresses yet</p>
                </div>
              )}
            </div>

            <button
              onClick={handleOpenAddNewAddress}
              className="w-full py-3 rounded-xl border-2 border-dashed border-purple-300 text-purple-700 hover:bg-purple-50 font-bold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">add_circle</span>
              <span>+ Add New Address</span>
            </button>
          </div>
        </div>
      )}

      {/* ───────────────────────────────────────────────────────────── */}
      {/* MODAL 2: ADD / EDIT DELIVERY ADDRESS (ZOMATO STEP-BY-STEP FORM) */}
      {/* ───────────────────────────────────────────────────────────── */}
      {showAddAddressModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 animate-reveal">
          <div className="bg-white w-full max-w-md rounded-t-3xl sm:rounded-3xl p-5 pb-[calc(1.25rem+max(1.25rem,env(safe-area-inset-bottom)))] sm:pb-5 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto text-left">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-purple-700 text-[22px]">
                  {editingAddressId ? 'edit_location' : 'add_location'}
                </span>
                <h3 className="font-display font-black text-base text-slate-900">
                  {editingAddressId ? 'Edit Delivery Address' : 'Add Delivery Address'}
                </h3>
              </div>
              <button
                onClick={() => {
                  setShowAddAddressModal(false);
                  setEditingAddressId(null);
                }}
                className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {addressFormError && (
              <div className="p-3 bg-red-50 border border-red-200 text-red-600 rounded-xl text-xs font-bold flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[16px]">error</span>
                <span>{addressFormError}</span>
              </div>
            )}

            <form onSubmit={handleSaveNewAddress} className="space-y-3.5 text-xs">
              {/* Pin Exact Delivery Location on Map */}
              <div className="bg-slate-50/80 border border-slate-200 rounded-2xl p-3 space-y-2">
                <MapPicker
                  lat={newAddressForm.latitude}
                  lng={newAddressForm.longitude}
                  label="Pin Exact Location on Map"
                  required={false}
                  height={200}
                  foreignErrorText="This pin appears to be outside India. Please pick a delivery location in India."
                  hintText={
                    newAddressForm.latitude != null && newAddressForm.longitude != null
                      ? 'Exact pin saved — drag to adjust so the rider reaches your exact doorstep.'
                      : 'Tap the map or use "Use Current Location" so the rider gets your exact drop pin.'
                  }
                  onChange={(lat, lng) =>
                    setNewAddressForm((prev) => ({
                      ...prev,
                      latitude: Number(lat),
                      longitude: Number(lng),
                    }))
                  }
                  onAddressResolved={(resolved) =>
                    setNewAddressForm((prev) => ({
                      ...prev,
                      street: resolved.fullAddress || prev.street,
                      landmark: resolved.landmark || prev.landmark,
                      city: resolved.city || prev.city,
                      state: resolved.state || prev.state,
                      pincode: resolved.pincode || prev.pincode,
                    }))
                  }
                />
                {newAddressForm.latitude != null && newAddressForm.longitude != null && (
                  <div className="flex items-center justify-between text-[10.5px] text-emerald-700 font-bold pt-0.5">
                    <span className="flex items-center gap-1">
                      <span className="material-symbols-outlined text-[13px]">pin_drop</span>
                      Pinned: {Number(newAddressForm.latitude).toFixed(5)}, {Number(newAddressForm.longitude).toFixed(5)}
                    </span>
                    <button
                      type="button"
                      onClick={() => setNewAddressForm((prev) => ({ ...prev, latitude: null, longitude: null }))}
                      className="text-slate-500 hover:text-red-600 underline cursor-pointer"
                    >
                      Clear pin
                    </button>
                  </div>
                )}
              </div>

              {/* Tag Selection */}
              <div>
                <label className="block font-bold text-slate-700 mb-1.5">Save Address As</label>
                <div className="grid grid-cols-3 gap-2">
                  {['Home', 'Work', 'Other'].map((lbl) => (
                    <button
                      key={lbl}
                      type="button"
                      onClick={() => setNewAddressForm({ ...newAddressForm, label: lbl })}
                      className={`py-2 px-3 rounded-xl font-bold flex items-center justify-center gap-1 border transition-all cursor-pointer ${
                        newAddressForm.label === lbl
                          ? 'border-purple-600 bg-purple-50 text-purple-700 shadow-2xs'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[16px]">
                        {lbl === 'Home' ? 'home' : lbl === 'Work' ? 'work' : 'location_on'}
                      </span>
                      <span>{lbl}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* House / Flat / Floor / Apartment */}
              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  House / Flat / Block No. & Floor *
                </label>
                <input
                  type="text"
                  required
                  value={newAddressForm.houseNo}
                  onChange={(e) => setNewAddressForm({ ...newAddressForm, houseNo: e.target.value })}
                  placeholder="e.g. Flat 402, 4th Floor, Royal Heights"
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                />
              </div>

              {/* Street / Area / Locality */}
              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  Apartment / Road / Area *
                </label>
                <input
                  type="text"
                  required
                  value={newAddressForm.street}
                  onChange={(e) => setNewAddressForm({ ...newAddressForm, street: e.target.value })}
                  placeholder="e.g. Hazratganj, Park Road"
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                />
              </div>

              {/* Landmark */}
              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  Landmark (Optional)
                </label>
                <input
                  type="text"
                  value={newAddressForm.landmark}
                  onChange={(e) => setNewAddressForm({ ...newAddressForm, landmark: e.target.value })}
                  placeholder="e.g. Near City Mall / Opposite Metro Pillar"
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                />
              </div>

              {/* City & Pincode */}
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">City</label>
                  <input
                    type="text"
                    value={newAddressForm.city}
                    onChange={(e) => setNewAddressForm({ ...newAddressForm, city: e.target.value })}
                    className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Pincode</label>
                  <input
                    type="text"
                    maxLength={6}
                    value={newAddressForm.pincode}
                    onChange={(e) => setNewAddressForm({ ...newAddressForm, pincode: e.target.value.replace(/\D/g, '') })}
                    placeholder="e.g. 226001"
                    className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                  />
                </div>
              </div>

              {/* Recipient Details */}
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Receiver Name</label>
                  <input
                    type="text"
                    value={newAddressForm.receiverName}
                    onChange={(e) => setNewAddressForm({ ...newAddressForm, receiverName: e.target.value })}
                    placeholder="Name"
                    className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Receiver Phone</label>
                  <input
                    type="tel"
                    maxLength={10}
                    value={newAddressForm.receiverPhone}
                    onChange={(e) => setNewAddressForm({ ...newAddressForm, receiverPhone: e.target.value.replace(/\D/g, '') })}
                    placeholder="10-digit Mobile"
                    className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:bg-white focus:border-purple-600 outline-none font-medium text-xs"
                  />
                </div>
              </div>

              {/* Set as Default Checkbox */}
              <label className="flex items-center gap-2 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newAddressForm.isDefault}
                  onChange={(e) => setNewAddressForm({ ...newAddressForm, isDefault: e.target.checked })}
                  className="rounded text-purple-600 focus:ring-purple-500 w-4 h-4 cursor-pointer"
                />
                <span className="text-xs text-slate-700 font-bold">Set as default delivery address</span>
              </label>

              <button
                type="submit"
                disabled={isSavingAddress}
                className="w-full py-3.5 rounded-xl btn-primary-gradient text-white font-bold text-sm shadow-md shadow-primary/25 active:scale-95 transition-all cursor-pointer flex items-center justify-center gap-2 mt-2 disabled:opacity-50"
              >
                {isSavingAddress ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    <span>{editingAddressId ? 'Updating Address...' : 'Saving Address...'}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[18px]">check_circle</span>
                    <span>{editingAddressId ? 'Update & Deliver Here' : 'Save & Deliver Here'}</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ───────────────────────────────────────────────────────────── */}
      {/* DIRECT UPI INTENT INTERACTIVE MODAL */}
      {/* ───────────────────────────────────────────────────────────── */}
      {upiIntentData && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 animate-reveal">
          <div className="bg-white w-full max-w-md rounded-t-3xl sm:rounded-3xl p-5 pb-[calc(1.25rem+max(1.25rem,env(safe-area-inset-bottom)))] sm:pb-5 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto text-left">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-purple-100 text-primary flex items-center justify-center">
                  <span className="material-symbols-outlined text-[18px]">account_balance</span>
                </div>
                <div>
                  <h3 className="font-display font-black text-[15px] text-slate-900">
                    Pay the Store by UPI
                  </h3>
                  <p className="text-[11px] text-slate-500">Order #{upiIntentData.orderId}</p>
                </div>
              </div>

              <button
                onClick={() => setUpiIntentData(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {/* Amount Banner */}
            <div className="bg-purple-50 p-3 rounded-2xl text-center space-y-0.5 border border-purple-100">
              <p className="text-[11px] uppercase tracking-wider text-purple-900 font-extrabold">Payable Amount</p>
              <p className="font-display font-black text-[26px] text-primary font-mono">
                ₹{formatCurrency(upiIntentData.amount)}
              </p>
              <p className="text-[11px] text-slate-600">
                To: <strong className="text-slate-900">{upiIntentData.payeeName}</strong>
              </p>
            </div>

            {/* Direct UPI App Launch Button */}
            <a
              href={upiIntentData.upiUri}
              className="w-full py-3.5 px-4 rounded-2xl btn-primary-gradient text-white font-bold text-[14px] flex items-center justify-center gap-2 shadow-md shadow-primary/25 cursor-pointer active:scale-95 transition-all text-center"
            >
              <span className="material-symbols-outlined text-[20px]">open_in_new</span>
              <span>Open in UPI App (GPay / PhonePe / Paytm)</span>
            </a>

            {/* Payee UPI ID display & copy (Clean single row, No QR / Barcode) */}
            <div className="flex items-center justify-between p-3 bg-slate-50 rounded-xl border border-slate-200/80 text-[12px]">
              <div className="flex items-center gap-2">
                <span className="text-slate-500 font-medium">Store UPI:</span>
                <span className="font-mono font-bold text-slate-900">{upiIntentData.payeeVpa}</span>
              </div>
              <button
                type="button"
                onClick={() => handleCopyVpa(upiIntentData.payeeVpa)}
                className="text-primary hover:bg-purple-50 px-2 py-1 rounded-md font-bold text-[11px] flex items-center gap-1 cursor-pointer transition-colors"
              >
                <span className="material-symbols-outlined text-[14px]">
                  {copySuccess ? 'check' : 'content_copy'}
                </span>
                <span>{copySuccess ? 'Copied' : 'Copy'}</span>
              </button>
            </div>

            {/* 12-Digit UTR Verification Form */}
            <div className="bg-purple-50/60 p-3.5 rounded-2xl border border-purple-100 space-y-2">
              <div>
                <p className="font-bold text-[12px] text-purple-950">
                  Payment done? Enter 12-Digit UPI UTR / Ref No:
                </p>
                <p className="text-[10.5px] text-slate-500">
                  Found on your payment success receipt in Google Pay / PhonePe / Paytm.
                </p>
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  maxLength={12}
                  value={utrInput}
                  onChange={(e) => setUtrInput(e.target.value.replace(/\D/g, ''))}
                  placeholder="e.g. 425612345678"
                  className="flex-1 h-10 px-3 bg-white border border-purple-200 rounded-xl text-[13px] font-mono font-bold text-slate-900 tracking-wider focus:outline-none focus:border-primary"
                />

                <button
                  onClick={handleVerifyUpiPayment}
                  disabled={isVerifyingUpi || !utrInput.trim()}
                  className="px-4 h-10 rounded-xl btn-primary-gradient text-white font-bold text-[12px] shrink-0 active:scale-95 transition-all shadow-xs disabled:opacity-50 cursor-pointer"
                >
                  {isVerifyingUpi ? 'Verifying...' : 'Verify'}
                </button>
              </div>

              {/* One-Tap Test Dummy Payment Button for Manual E2E Testing */}
              <button
                type="button"
                onClick={handleDummyTestPay}
                disabled={isVerifyingUpi}
                className="w-full py-2 px-3 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-900 text-[11px] font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[15px] text-amber-600">bolt</span>
                <span>Test Mode: 1-Click Dummy Payment & Verify</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
