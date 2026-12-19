import { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { connectSocket, getSocket } from '../../services/socket';
import useAuthStore from '../../store/useAuthStore';
import { formatDisplayAddress } from '../../utils/addressUtils';
import { computeDeliveryEta } from '../../utils/deliveryEta';

// Fix Leaflet's default marker icons
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
});

// Custom Leaflet HTML Pin Creators
const createStoreIcon = (name) => {
  return L.divIcon({
    className: 'custom-store-pin',
    html: `
      <div style="position: relative; display: flex; flex-direction: column; align-items: center; cursor: pointer;">
        <div style="background: #1e1b4b; color: white; padding: 6px; border-radius: 9999px; box-shadow: 0 4px 14px rgba(0,0,0,0.35); border: 2.5px solid #ffffff; display: flex; align-items: center; justify-content: center; width: 38px; height: 38px;">
          <span class="material-symbols-outlined" style="font-size: 20px;">restaurant</span>
        </div>
        <div style="background: white; color: #1e1b4b; font-size: 10px; font-weight: 800; padding: 2px 8px; border-radius: 9999px; margin-top: 3px; box-shadow: 0 2px 6px rgba(0,0,0,0.15); border: 1px solid #e2e8f0; white-space: nowrap; max-width: 110px; overflow: hidden; text-overflow: ellipsis;">
          ${name || 'Store'}
        </div>
      </div>
    `,
    iconSize: [38, 56],
    iconAnchor: [19, 20],
  });
};

const createCustomerIcon = () => {
  return L.divIcon({
    className: 'custom-customer-pin',
    html: `
      <div style="position: relative; display: flex; flex-direction: column; align-items: center; cursor: pointer;">
        <div style="background: #047857; color: white; padding: 6px; border-radius: 9999px; box-shadow: 0 4px 14px rgba(4,120,87,0.4); border: 2.5px solid #ffffff; display: flex; align-items: center; justify-content: center; width: 38px; height: 38px;">
          <span class="material-symbols-outlined" style="font-size: 20px;">home</span>
        </div>
        <div style="background: white; color: #047857; font-size: 10px; font-weight: 800; padding: 2px 8px; border-radius: 9999px; margin-top: 3px; box-shadow: 0 2px 6px rgba(0,0,0,0.15); border: 1px solid #e2e8f0; white-space: nowrap;">
          Delivery Point
        </div>
      </div>
    `,
    iconSize: [38, 56],
    iconAnchor: [19, 20],
  });
};

const createRiderIcon = (heading = 0) => {
  return L.divIcon({
    className: 'custom-rider-pin',
    html: `
      <div style="position: relative; display: flex; flex-direction: column; align-items: center; cursor: pointer;">
        <!-- Pulsating Radar Ring -->
        <div style="position: absolute; top: -6px; left: -6px; width: 52px; height: 52px; border-radius: 9999px; background: rgba(220, 38, 38, 0.25); animation: ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
        <!-- Scooter Badge -->
        <div style="position: relative; z-index: 10; background: linear-gradient(135deg, #ef4444 0%, #b91c1c 100%); color: white; padding: 8px; border-radius: 9999px; box-shadow: 0 6px 18px rgba(185,28,28,0.5); border: 3px solid #ffffff; display: flex; align-items: center; justify-content: center; width: 44px; height: 44px;">
          <span class="material-symbols-outlined" style="font-size: 22px; transform: rotate(${heading}deg);">two_wheeler</span>
        </div>
        <!-- Live Tag -->
        <div style="position: relative; z-index: 10; background: #b91c1c; color: white; font-size: 9.5px; font-weight: 900; letter-spacing: 0.5px; padding: 2px 8px; border-radius: 9999px; margin-top: 3px; box-shadow: 0 2px 6px rgba(0,0,0,0.2); border: 1px solid white; display: flex; align-items: center; gap: 3px;">
          <span style="display: inline-block; width: 5px; height: 5px; border-radius: 9999px; background: #4ade80;"></span>
          LIVE RIDER
        </div>
      </div>
    `,
    iconSize: [44, 62],
    iconAnchor: [22, 22],
  });
};

// Map View Bounds Auto-Fitter.
// `boundsKey` is a primitive built from the coordinates: `bounds` is a fresh
// array on every render, so depending on it refit the map continuously and
// fought every pan or zoom the user tried.
function MapAutoFitter({ bounds, boundsKey }) {
  const map = useMap();
  useEffect(() => {
    if (bounds && bounds.length >= 2) {
      try {
        map.fitBounds(bounds, { padding: [60, 60], maxZoom: 16 });
      } catch {}
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundsKey, map]);
  return null;
}

// Keeps the rider centred as new GPS fixes arrive.
//
// The store view is about one question — where is my rider right now — so the
// map tracks the rider rather than zooming out to fit store, rider and drop.
// Fitting all three is what produced a map scaled to 938 km when a fix was
// stale or far away, with the rider an invisible dot.
//
// Panning stops as soon as the user drags the map, so they can look around
// without it being yanked back; it resumes when they press Re-centre.
function RiderFollower({ position, enabled, zoom = 16, onUserPan }) {
  const map = useMap();
  const didInitialRef = useRef(false);

  useEffect(() => {
    if (!onUserPan) return undefined;
    // `dragstart` only fires for a real gesture, never for our own panTo.
    const handler = () => onUserPan();
    map.on('dragstart', handler);
    map.on('zoomstart', handler);
    return () => {
      map.off('dragstart', handler);
      map.off('zoomstart', handler);
    };
  }, [map, onUserPan]);

  useEffect(() => {
    if (!position) return;
    if (!didInitialRef.current) {
      didInitialRef.current = true;
      map.setView(position, zoom, { animate: false });
      return;
    }
    if (!enabled) return;
    // Glide to the new fix so the rider visibly moves instead of jumping.
    map.panTo(position, { animate: true, duration: 1.1, easeLinearity: 0.3 });
  }, [position, enabled, zoom, map]);

  return null;
}

// Linear interpolation between the last two GPS fixes.
//
// Fixes land every few seconds, so a marker bound straight to them teleports.
// This walks the marker between them over ~1.2s, which is what makes the rider
// read as "moving" on the map rather than blinking from point to point.
function useSmoothedPosition(target, durationMs = 1200) {
  const [shown, setShown] = useState(target);
  const fromRef = useRef(target);
  const rafRef = useRef(null);

  useEffect(() => {
    if (!target) {
      setShown(null);
      return undefined;
    }
    const from = fromRef.current;
    // First fix, or a jump so large it is a relocation rather than travel:
    // snap instead of animating across the country.
    const jumped =
      !from ||
      Math.abs(from[0] - target[0]) > 0.5 ||
      Math.abs(from[1] - target[1]) > 0.5;
    if (jumped) {
      fromRef.current = target;
      setShown(target);
      return undefined;
    }

    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / durationMs);
      // easeOutQuad — quick off the mark, settling into the new fix.
      const e = 1 - (1 - t) * (1 - t);
      const next = [from[0] + (target[0] - from[0]) * e, from[1] + (target[1] - from[1]) * e];
      setShown(next);
      if (t < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        fromRef.current = target;
      }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      fromRef.current = target;
    };
  }, [target, durationMs]);

  return shown;
}

/**
 * @param {object}  order    The order being tracked.
 * @param {Function} onClose
 * @param {'customer'|'vendor'} variant
 *        'customer' — the full tracking sheet (OTP, payment, cashback, progress).
 *        'vendor'   — map only, plus the rider's details. The store already has
 *        every order detail on the order page behind this modal, and the
 *        handover OTP, the COD amount and the customer's cashback are the
 *        customer's business, not something to repeat here. What the store
 *        actually needs from this screen is one thing: where the rider is.
 */
export default function LiveOrderTrackingModal({ order, onClose, variant = 'customer' }) {
  const isVendorView = variant === 'vendor';
  const [currentOrder, setCurrentOrder] = useState(order);
  // Set when the store pans the map by hand, so auto-follow stops fighting them.
  const [followRider, setFollowRider] = useState(true);
  const [riderCoords, setRiderCoords] = useState(null);
  const [riderHeading, setRiderHeading] = useState(0);
  const [riderSpeed, setRiderSpeed] = useState(0);
  const [fixUpdatedAt, setFixUpdatedAt] = useState(null);
  const [copyFeedback, setCopyFeedback] = useState(false);
  // Re-renders on a timer so the ETA counts down and a dropped GPS feed is
  // noticed even while no new fix arrives.
  const [, setEtaTick] = useState(0);

  // ── Real coordinates for the store and the drop ───────────────────────────
  //
  // This used to fall back to hardcoded Lucknow coordinates whenever the order
  // carried no point of its own, so an Indore shop was drawn 700 km away in
  // Lucknow with a customer pin invented 1.5 km beside it. A map that shows a
  // confident, wrong location is worse than one that admits it does not know,
  // so an unknown point is now null and the map is replaced by a plain notice.
  //
  // `??` rather than `||` throughout: longitude 0 is a real meridian, and `||`
  // would discard it.
  const toPoint = (lat, lng) => {
    const la = Number(lat);
    const ln = Number(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
    if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
    // [0, 0] is the "no fix" sentinel, not a location off West Africa.
    if (la === 0 && ln === 0) return null;
    return [la, ln];
  };

  // The order's own frozen pickup point first; the vendor record only as backup.
  const storePoint =
    toPoint(
      currentOrder.pickupCoordinates?.latitude,
      currentOrder.pickupCoordinates?.longitude
    ) ||
    toPoint(
      currentOrder.vendorId?.location?.coordinates?.[1],
      currentOrder.vendorId?.location?.coordinates?.[0]
    );

  const customerPoint =
    toPoint(
      currentOrder.deliveryCoordinates?.latitude,
      currentOrder.deliveryCoordinates?.longitude
    ) ||
    toPoint(
      currentOrder.customerId?.location?.coordinates?.[1],
      currentOrder.customerId?.location?.coordinates?.[0]
    );

  // There is something worth drawing as soon as any one real point exists.
  const hasMappablePoint = Boolean(storePoint || customerPoint || riderCoords);

  // Follow the order object the parent holds. `useState(order)` only seeds the
  // first render, so without this the modal froze on the snapshot it opened
  // with — the page behind it would advance to OUT_FOR_DELIVERY while the modal
  // still said RIDER_ASSIGNED. Socket patches made inside the modal are merged
  // on top, never discarded, because they can be a beat ahead of the parent.
  useEffect(() => {
    if (!order) return;
    setCurrentOrder((prev) => ({ ...prev, ...order }));
  }, [order]);

  // Seed the rider marker from the last fix the server persisted on the order.
  // If there is no fix we show nothing rather than an invented position — a
  // made-up pin on a live tracking map is worse than an honest "locating".
  useEffect(() => {
    const fix = currentOrder.riderDetails?.currentLocation;
    if (fix?.latitude && fix?.longitude) {
      setRiderCoords([Number(fix.latitude), Number(fix.longitude)]);
      setRiderHeading(Number(fix.heading) || 0);
      setRiderSpeed(Number(fix.speed) || 0);
      setFixUpdatedAt(fix.updatedAt || null);
    }
  }, [currentOrder.riderDetails?.currentLocation]);

  // Keep the ETA honest between GPS pushes.
  useEffect(() => {
    const id = setInterval(() => setEtaTick((n) => n + 1), 15000);
    return () => clearInterval(id);
  }, []);

  // Real-time Socket Listener for Live GPS Telemetry and Status Transitions
  useEffect(() => {
    // Establish the connection if this route has not already done so —
    // getSocket() alone returns null on a cold mount, which silently left the
    // map with no GPS feed at all.
    const token = useAuthStore.getState().accessToken;
    if (token) connectSocket(token);
    const socket = getSocket();
    if (!socket) return;

    socket.emit('order:join', { orderId: currentOrder.orderId });
    if (currentOrder._id && currentOrder._id !== currentOrder.orderId) {
      socket.emit('order:join', { orderId: currentOrder._id });
    }

    // 1. Live Rider GPS Location Update
    const handleLocationUpdate = (data) => {
      if (data.orderId === currentOrder.orderId || data.orderId === currentOrder._id || !data.orderId) {
        if (data.latitude && data.longitude) {
          setRiderCoords([Number(data.latitude), Number(data.longitude)]);
          if (data.heading !== undefined) setRiderHeading(Number(data.heading));
          if (data.speed !== undefined) setRiderSpeed(Number(data.speed) || 0);
          setFixUpdatedAt(data.updatedAt || new Date().toISOString());
        }
      }
    };

    // 2. Lifecycle Status Updates (ARRIVED_AT_PICKUP, OUT_FOR_DELIVERY, DELIVERED)
    const handleStatusUpdate = (data) => {
      if (data.orderId === currentOrder.orderId || data.orderId === currentOrder._id) {
        setCurrentOrder((prev) => ({
          ...prev,
          orderStatus: data.orderStatus || prev.orderStatus,
          riderDetails: {
            ...prev.riderDetails,
            ...(data.riderDetails || {}),
            name: data.riderName || prev.riderDetails?.name,
            phone: data.riderPhone || prev.riderDetails?.phone,
            vehicleNo: data.vehicleNo || prev.riderDetails?.vehicleNo,
          },
        }));
      }
    };

    socket.on('delivery:location_update', handleLocationUpdate);
    socket.on('order:status_update', handleStatusUpdate);
    socket.on('order:out_for_delivery', handleStatusUpdate);
    socket.on('order:rider_assigned', handleStatusUpdate);
    socket.on('order:delivered', handleStatusUpdate);

    return () => {
      socket.emit('order:leave', { orderId: currentOrder.orderId });
      socket.off('delivery:location_update', handleLocationUpdate);
      socket.off('order:status_update', handleStatusUpdate);
      socket.off('order:out_for_delivery', handleStatusUpdate);
      socket.off('order:rider_assigned', handleStatusUpdate);
      socket.off('order:delivered', handleStatusUpdate);
    };
  }, [currentOrder.orderId, currentOrder._id]);

  // Only real points go into the bounds, so the map never zooms out to fit an
  // invented pin in another state.
  //
  // The store view deliberately does NOT auto-fit: it follows the rider at a
  // readable zoom instead (see RiderFollower). Fitting store + rider + drop is
  // what rendered a country-wide map when one fix was far away or stale.
  const mapBounds = useMemo(
    () => (isVendorView ? [] : [storePoint, riderCoords, customerPoint].filter(Boolean)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isVendorView, storePoint?.[0], storePoint?.[1], riderCoords?.[0], riderCoords?.[1], customerPoint?.[0], customerPoint?.[1]]
  );
  // Primitive identity for the fit effect — see MapAutoFitter.
  const boundsKey = mapBounds.map((p) => p.join(',')).join('|');

  // Walk the marker between fixes so the rider is seen to move.
  const smoothRiderCoords = useSmoothedPosition(riderCoords);

  // A route line needs two ends; with one known point there is nothing to draw.
  // The store view shows rider → store only: that is the leg it is waiting on.
  const routePoints = isVendorView
    ? [smoothRiderCoords, storePoint].filter(Boolean)
    : [storePoint, riderCoords, customerPoint].filter(Boolean);
  const showRoute = routePoints.length >= 2;

  const handleCopyOtp = () => {
    const otp = currentOrder.riderDetails?.deliveryOtp || '';
    if (!otp) return;
    navigator.clipboard.writeText(otp);
    setCopyFeedback(true);
    setTimeout(() => setCopyFeedback(false), 2000);
  };

  const storeName = currentOrder.vendorId?.storeName || currentOrder.storeName || 'Shree Shyama';
  const riderName = currentOrder.riderDetails?.name || 'Vikas Sharma';
  const riderPhone = currentOrder.riderDetails?.phone || '9876543210';
  const riderVehicle = currentOrder.riderDetails?.vehicleNo || 'Hero Splendor (DL 04 4821)';
  const isCod = currentOrder.paymentMethod === 'CASH';
  const amountToPay = currentOrder.finalPayableAmount || currentOrder.totalAmount || 0;

  // Live ETA derived from the latest GPS fix, recomputed on every render
  // (new fix, status change, or the 15s tick above).
  const eta = computeDeliveryEta({
    riderCoords,
    storeCoords: storePoint,
    customerCoords: customerPoint,
    orderStatus: currentOrder.orderStatus,
    speedMps: riderSpeed,
    fixUpdatedAt,
  });
  const showEtaPill = Boolean(eta.etaLabel) && !eta.isStale;

  // Header Title & Subtitle based on Order Lifecycle State
  let headerTitle = 'Order is on the way 🤘';
  let headerSubtitle = eta.hasFix
    ? `${eta.headline}${eta.distanceLabel ? ` • ${eta.distanceLabel} away` : ''}`
    : 'Locating your rider…';
  let headerBg = 'bg-emerald-600';

  if (currentOrder.orderStatus === 'RIDER_ASSIGNED') {
    headerTitle = 'Rider is on the way to store 🛵';
    headerSubtitle = eta.hasFix
      ? `${riderName} reaches ${storeName} shortly • ${eta.headline.toLowerCase()} at your door`
      : `${riderName} is heading to ${storeName} to pick up your order`;
    headerBg = 'bg-indigo-700';
  } else if (currentOrder.orderStatus === 'ARRIVED_AT_PICKUP') {
    headerTitle = 'Rider reached store 📍';
    headerSubtitle = `${riderName} is collecting your package${eta.etaLabel ? ` • delivery in ~${eta.etaLabel}` : ''}`;
    headerBg = 'bg-amber-600';
  } else if (currentOrder.orderStatus === 'ARRIVED_AT_CUSTOMER') {
    headerTitle = 'Rider arrived at your location! 🔔';
    headerSubtitle = 'Please share Delivery OTP with the delivery partner to collect your order';
    headerBg = 'bg-purple-700';
  } else if (currentOrder.orderStatus === 'DELIVERED') {
    headerTitle = 'Order Delivered Successfully! 🎉';
    headerSubtitle = 'Hope you enjoy your purchase! Thank you for choosing Zeebac.';
    headerBg = 'bg-emerald-700';
  }

  // The store is tracking a rider coming to IT, so the customer-facing wording
  // ("at your door", "your rider") is wrong here. Keep it short: the order page
  // underneath already carries the detail.
  if (isVendorView) {
    headerTitle = 'Tracking delivery partner';
    headerSubtitle = eta.hasFix
      ? `${riderName}${eta.distanceLabel ? ` • ${eta.distanceLabel} from store` : ''}${
          eta.etaLabel && !eta.isStale ? ` • ~${eta.etaLabel}` : ''
        }`
      : `Waiting for ${riderName}'s location…`;
    headerBg = 'bg-indigo-700';

    if (currentOrder.orderStatus === 'ARRIVED_AT_PICKUP') {
      headerTitle = 'Rider is at your store 📍';
      headerSubtitle = `${riderName} is here to collect the parcel`;
      headerBg = 'bg-amber-600';
    } else if (currentOrder.orderStatus === 'OUT_FOR_DELIVERY') {
      headerTitle = 'Out for delivery 🛵';
      headerSubtitle = eta.hasFix
        ? `${riderName} is on the way to the customer${eta.distanceLabel ? ` • ${eta.distanceLabel} away` : ''}`
        : `${riderName} has left with the parcel`;
      headerBg = 'bg-emerald-600';
    } else if (currentOrder.orderStatus === 'DELIVERED') {
      headerTitle = 'Delivered ✅';
      headerSubtitle = `${riderName} completed this delivery`;
      headerBg = 'bg-emerald-700';
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[9999] bg-black/75 backdrop-blur-xs flex items-center justify-center p-0 sm:p-4 animate-fadeIn">
      <div className="relative w-full max-w-lg h-full sm:h-[92vh] sm:rounded-3xl bg-white shadow-2xl flex flex-col overflow-hidden">
        {/* ─── 1. ZOMATO-STYLE GREEN/BRANDED TOP APP BAR ─── */}
        <div className={`${headerBg} text-white px-4 pt-4 pb-4.5 shrink-0 transition-colors duration-300 shadow-md`}>
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-full bg-black/20 hover:bg-black/35 flex items-center justify-center text-white transition-all cursor-pointer active:scale-95"
            >
              <span className="material-symbols-outlined text-[20px]">arrow_back</span>
            </button>

            <div className="text-center">
              <span className="text-[11px] font-bold uppercase tracking-wider text-white/80 block">
                {storeName}
              </span>
              <p className="text-[10px] text-white/70 font-mono">
                Order #{currentOrder.orderId}
              </p>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-full bg-black/20 hover:bg-black/35 flex items-center justify-center text-white transition-all cursor-pointer active:scale-95"
            >
              <span className="material-symbols-outlined text-[19px]">close</span>
            </button>
          </div>

          <div className="mt-3 text-center">
            <h2 className="text-[20px] font-display font-black tracking-tight text-white flex items-center justify-center gap-1.5">
              <span>{headerTitle}</span>
            </h2>
            <p className="text-[12px] font-semibold text-white/90 mt-0.5">
              {headerSubtitle}
            </p>
          </div>
        </div>

        {/* ─── 2. LIVE INTERACTIVE LEAFLET MAP WITH LIVE MOVING RIDER ─── */}
        <div
          className={`relative w-full bg-slate-100 border-b border-slate-200 ${
            isVendorView ? 'flex-1 min-h-0' : 'h-[320px] sm:h-[340px] shrink-0'
          }`}
        >
          {!hasMappablePoint ? (
            // No real coordinate anywhere on this order. Say so plainly rather
            // than drawing a default city and a made-up pin.
            <div className="w-full h-full flex flex-col items-center justify-center gap-2 px-6 text-center bg-slate-50">
              <span className="material-symbols-outlined text-[34px] text-slate-400">
                location_off
              </span>
              <p className="text-[13px] font-bold text-slate-700">Live map unavailable</p>
              <p className="text-[11.5px] text-slate-500 leading-snug max-w-[18rem]">
                {isVendorView
                  ? "No location has come through for this order yet. The rider's details are below, and the map appears as soon as their first GPS fix arrives."
                  : 'This order has no saved location for the store or the drop, so the route cannot be shown. Your order status below is still live.'}
              </p>
            </div>
          ) : (
          <MapContainer
            center={riderCoords || storePoint || customerPoint}
            zoom={isVendorView ? 16 : 14}
            className="w-full h-full z-0"
            zoomControl={false}
          >
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />

            {!isVendorView && <MapAutoFitter bounds={mapBounds} boundsKey={boundsKey} />}
            {isVendorView && (
              <RiderFollower
                position={smoothRiderCoords}
                enabled={followRider}
                zoom={16}
                onUserPan={() => setFollowRider(false)}
              />
            )}

            {/* Route Polyline (Zomato-style solid blue path) */}
            {showRoute && (
            <Polyline
              positions={routePoints}
              pathOptions={{
                color: '#2563eb',
                weight: 4.5,
                opacity: 0.85,
                dashArray: currentOrder.orderStatus === 'OUT_FOR_DELIVERY' ? undefined : '6, 8',
              }}
            />
            )}

            {/* Store Pin */}
            {storePoint && (
            <Marker position={storePoint} icon={createStoreIcon(storeName)}>
              <Popup>
                <div className="text-xs font-sans text-center">
                  <strong>{storeName}</strong>
                  <p className="text-[10px] text-slate-500">Pickup Store Location</p>
                </div>
              </Popup>
            </Marker>
            )}

            {/* Customer Home Pin — not shown to the store, whose question is
                only where the rider is relative to the shop. */}
            {customerPoint && !isVendorView && (
            <Marker position={customerPoint} icon={createCustomerIcon()}>
              <Popup>
                <div className="text-xs font-sans text-center">
                  <strong>Delivery Destination</strong>
                  <p className="text-[10px] text-slate-500">{formatDisplayAddress(currentOrder.deliveryAddress, 'Your Location')}</p>
                </div>
              </Popup>
            </Marker>
            )}

            {/* LIVE MOVING RIDER MARKER (Scooter Icon with animated radar) */}
            {smoothRiderCoords && (
              <Marker position={smoothRiderCoords} icon={createRiderIcon(riderHeading)}>
                <Popup>
                  <div className="text-xs font-sans text-center space-y-0.5">
                    <strong className="text-red-700">{riderName}</strong>
                    <p className="text-[10px] text-slate-600">{riderVehicle}</p>
                    <p className="text-[9.5px] font-bold text-emerald-600">● LIVE ON MAP</p>
                  </div>
                </Popup>
              </Marker>
            )}
          </MapContainer>
          )}

          {/* Map Overlay Badge — the store's header already spells the stage
              out in words, so this chip would just repeat it. */}
          {!isVendorView && (
          <div className="absolute top-3 left-3 z-[400] bg-white/95 backdrop-blur-md px-3 py-1.5 rounded-full shadow-md border border-slate-200/80 flex items-center gap-2">
            <span className={`w-2 h-2 rounded-full ${eta.isStale || !eta.hasFix ? 'bg-amber-500' : 'bg-emerald-500 animate-ping'}`}></span>
            <span className="text-[11px] font-black text-slate-800 tracking-wide">
              {currentOrder.orderStatus.replace(/_/g, ' ')}
            </span>
          </div>
          )}

          {/* Live ETA Pill (Swiggy/Zomato style). Hidden from the store while
              the fix is stale — an ETA derived from an old position is a guess
              presented as a fact, and the rider card below already says the
              position is last-known. */}
          {(!isVendorView || (eta.hasFix && !eta.isStale)) && (
          <div className="absolute bottom-3 left-3 right-3 z-[400] bg-white/97 backdrop-blur-md px-3.5 py-2.5 rounded-2xl shadow-lg border border-slate-200/80 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                {eta.phase === 'to_store' ? 'Estimated delivery' : 'Arriving in'}
              </p>
              <p className="text-[16px] font-black text-slate-900 leading-tight truncate">
                {showEtaPill ? `~${eta.etaLabel}` : eta.headline}
              </p>
              {showEtaPill && eta.arrivalClock && (
                <p className="text-[10.5px] text-slate-500 font-semibold">
                  by {eta.arrivalClock} • approx.
                </p>
              )}
            </div>
            {eta.distanceLabel && !eta.isStale && (
              <div className="text-right shrink-0">
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  {eta.phase === 'to_store' ? 'Rider → store' : 'Distance'}
                </p>
                <p className="text-[14px] font-black text-emerald-700">{eta.distanceLabel}</p>
              </div>
            )}
          </div>
          )}
        </div>

        {/* ─── 3a. STORE VIEW: rider details only ───
            Everything else about this order (items, charges, customer, OTP,
            payment) lives on the order page this modal opened from, so
            repeating it here only buries the one thing the store came for. */}
        {isVendorView ? (
          <div className="shrink-0 p-3.5 space-y-2.5 bg-white border-t border-slate-200">
            {/* Re-centre appears only once the store has panned away. */}
            {!followRider && smoothRiderCoords && (
              <button
                type="button"
                onClick={() => setFollowRider(true)}
                className="w-full py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-bold text-[11.5px] flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-all"
              >
                <span className="material-symbols-outlined text-[16px]">my_location</span>
                <span>Re-centre on rider</span>
              </button>
            )}

            <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-12 h-12 rounded-full bg-slate-100 border-2 border-indigo-200 flex items-center justify-center shrink-0 overflow-hidden shadow-2xs">
                  <span className="material-symbols-outlined text-indigo-700 text-[28px]">
                    sports_motorsports
                  </span>
                </div>
                <div className="min-w-0">
                  <p className="font-black text-[14px] text-slate-900 leading-tight truncate">
                    {riderName}
                  </p>
                  <p className="text-[11.5px] text-slate-500 font-medium mt-0.5 truncate">
                    {riderVehicle}
                  </p>
                  <p className="text-[11px] font-mono text-slate-600 mt-0.5">{riderPhone}</p>
                </div>
              </div>

              <a
                href={`tel:${riderPhone}`}
                className="h-10 px-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm active:scale-95 transition-all cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[17px]">call</span>
                <span>Call</span>
              </a>
            </div>

            {/* Freshness of the GPS feed — the store should know when a pin is
                last-known rather than live. */}
            <div className="flex items-center justify-between gap-2 px-1 text-[11px]">
              <span className="flex items-center gap-1.5 font-bold">
                <span
                  className={`w-2 h-2 rounded-full ${
                    !eta.hasFix ? 'bg-slate-400' : eta.isStale ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'
                  }`}
                />
                <span className={!eta.hasFix ? 'text-slate-500' : eta.isStale ? 'text-amber-700' : 'text-emerald-700'}>
                  {!eta.hasFix ? 'Awaiting GPS' : eta.isStale ? 'Last known position' : 'Live location'}
                </span>
              </span>
              {eta.distanceLabel && !eta.isStale && (
                <span className="font-bold text-slate-600">
                  {eta.distanceLabel} {eta.phase === 'to_store' ? 'from store' : 'from customer'}
                </span>
              )}
            </div>
          </div>
        ) : (
          /* ─── 3b. CUSTOMER VIEW: the full tracking sheet ─── */
          <div className="flex-1 overflow-y-auto p-4 space-y-3.5 bg-slate-50/50">
          {/* Rewards / Cashback Callout (From Screenshot: "You've won ₹50 Zomato credits") */}
          <div className="bg-white rounded-2xl p-3.5 border border-purple-100 shadow-xs flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-purple-600 text-white flex items-center justify-center font-black text-lg shrink-0 shadow-xs">
              <span className="material-symbols-outlined text-[22px]">stars</span>
            </div>
            <div className="min-w-0 flex-1">
              <h4 className="font-bold text-[13px] text-slate-900 leading-tight">
                You've won ₹{currentOrder.cashbackIssued ?? currentOrder.totalCashbackPoints ?? 0} Zeebac Cashback
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Automatically credited to your Zeebac wallet for subsequent orders and vouchers.
              </p>
            </div>
          </div>

          {/* Delivery OTP Card (Prominent 4-Digit Handover Code) */}
          <div className="bg-gradient-to-r from-purple-800 via-indigo-800 to-purple-900 text-white rounded-2xl p-4 shadow-md flex items-center justify-between">
            <div className="space-y-0.5">
              <span className="text-[10px] uppercase font-bold tracking-wider text-purple-200 flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px]">key</span>
                <span>Delivery Handover OTP</span>
              </span>
              <p className="text-2xl font-mono font-black tracking-widest text-amber-300">
                {currentOrder.riderDetails?.deliveryOtp || '• • • •'}
              </p>
              <p className="text-[10.5px] text-purple-100">
                {currentOrder.riderDetails?.deliveryOtp
                  ? `Share this 4-digit code with ${riderName} at the time of delivery.`
                  : 'Your code appears here once a rider is on the way.'}
              </p>
            </div>

            <button
              type="button"
              onClick={handleCopyOtp}
              disabled={!currentOrder.riderDetails?.deliveryOtp}
              className="px-3.5 py-2 rounded-xl bg-white/20 hover:bg-white/30 text-white text-xs font-bold flex items-center gap-1 active:scale-95 transition-all cursor-pointer shadow-xs disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-[16px]">content_copy</span>
              <span>{copyFeedback ? 'Copied!' : 'Copy'}</span>
            </button>
          </div>

          {/* Payment & Cash Notice (Matching Screenshot: "Pay ₹296 before or on delivery") */}
          <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-xs space-y-1">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-rose-600 text-[20px]">payments</span>
                <div>
                  <p className="font-bold text-[13px] text-slate-900">
                    {isCod ? `Pay ₹${amountToPay} on delivery (COD)` : `₹${amountToPay} Paid Online`}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    {isCod
                      ? 'Please keep exact change handy to avoid hassle.'
                      : 'Payment verified via UPI Intent / Card.'}
                  </p>
                </div>
              </div>
              <span className={`text-[10.5px] font-bold px-2 py-0.5 rounded-full ${isCod ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'}`}>
                {isCod ? 'Cash Due' : 'Paid'}
              </span>
            </div>
          </div>

          {/* Delivery Partner Profile Card (Matching Screenshot: "I'm Chayan, your delivery...") */}
          <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-xs flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-12 h-12 rounded-full bg-slate-100 border-2 border-indigo-200 flex items-center justify-center shrink-0 overflow-hidden shadow-2xs">
                <span className="material-symbols-outlined text-indigo-700 text-[28px]">sports_motorsports</span>
              </div>
              <div className="min-w-0">
                <p className="font-bold text-[13.5px] text-slate-900 leading-tight truncate">
                  I'm {riderName}, your delivery partner
                </p>
                <p className="text-[11px] text-slate-500 font-medium mt-0.5 truncate">
                  {riderVehicle}
                </p>
                <div className="flex items-center gap-1.5 mt-0.5 text-[10.5px] font-bold text-emerald-700">
                  <span className="material-symbols-outlined text-[13px]">verified</span>
                  <span>Vaccinated • Temperature Checked</span>
                </div>
              </div>
            </div>

            <a
              href={`tel:${riderPhone}`}
              className="h-10 px-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm active:scale-95 transition-all cursor-pointer shrink-0"
            >
              <span className="material-symbols-outlined text-[17px]">call</span>
              <span>Call</span>
            </a>
          </div>

          {/* Step-by-Step Delivery Lifecycle Tracker */}
          <div className="bg-white rounded-2xl p-4 border border-slate-200/80 shadow-xs space-y-3">
            <h5 className="text-[11px] font-black uppercase text-slate-400 tracking-wider">
              Delivery Progress
            </h5>

            <div className="space-y-3 pl-1">
              {[
                { id: 'PLACED', label: 'Order Placed & Confirmed', desc: 'Received at store', icon: 'receipt_long' },
                { id: 'PREPARING', label: 'Store Preparing Order', desc: `${storeName} is packing your goods`, icon: 'soup_kitchen' },
                { id: 'ARRIVED_AT_PICKUP', label: 'Rider Reached Store', desc: `${riderName} reached to pick up items`, icon: 'store' },
                { id: 'OUT_FOR_DELIVERY', label: 'Out for Delivery', desc: showEtaPill ? `${riderName} is ${eta.distanceLabel} away • ~${eta.etaLabel}` : `${riderName} is on the way to you`, icon: 'two_wheeler' },
                { id: 'DELIVERED', label: 'Delivered', desc: 'Handed over with OTP verification', icon: 'check_circle' },
              ].map((step, sIdx, arr) => {
                const stageOrder = ['PLACED', 'PREPARING', 'ARRIVED_AT_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED'];
                const currentIdx = stageOrder.indexOf(currentOrder.orderStatus);
                const isPassed = currentIdx > sIdx;
                const isCurrent = currentIdx === sIdx;

                return (
                  <div key={step.id} className="flex items-start gap-3">
                    <div className="flex flex-col items-center">
                      <div
                        className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-all ${
                          isPassed
                            ? 'bg-emerald-600 text-white shadow-xs'
                            : isCurrent
                            ? 'bg-purple-700 text-white ring-4 ring-purple-100 shadow-sm'
                            : 'bg-slate-100 text-slate-400'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[15px]">
                          {isPassed ? 'check' : step.icon}
                        </span>
                      </div>
                      {sIdx < arr.length - 1 && (
                        <div
                          className={`w-0.5 h-6 my-0.5 ${
                            isPassed ? 'bg-emerald-600' : 'bg-slate-200'
                          }`}
                        />
                      )}
                    </div>
                    <div className="pt-0.5 min-w-0 flex-1">
                      <p
                        className={`font-black text-[12.5px] leading-tight ${
                          isCurrent ? 'text-purple-700' : isPassed ? 'text-slate-900' : 'text-slate-400'
                        }`}
                      >
                        {step.label}
                      </p>
                      <p className="text-[11px] text-slate-500 mt-0.5">{step.desc}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        )}
        {/* ─── 4. MODAL FOOTER ─── */}
        <div className="p-3.5 border-t border-slate-200 bg-white shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="w-full py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs uppercase tracking-wider active:scale-95 transition-all cursor-pointer shadow-sm"
          >
            Close Live Tracking
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
