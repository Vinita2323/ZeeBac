import { useState, useRef, useEffect } from 'react';
import { MapContainer, TileLayer, Marker, useMapEvents, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';
import useUIStore from '../../../../../store/useUIStore';
import { reverseGeocode } from '../../../../../utils/reverseGeocode';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

const GOOD_ACCURACY_M = 25; // stop early once the fix is this tight
const POOR_ACCURACY_M = 150; // beyond this, ask the user to check the pin
const MAX_LOCATE_MS = 12000;

const DEFAULT_CENTER = [20.5937, 78.9629]; // India, used only when no pin is set yet

function ClickHandler({ onPick }) {
  useMapEvents({
    click(e) {
      onPick(e.latlng.lat, e.latlng.lng);
    },
  });
  return null;
}

/** Keeps the viewport on the pin — without this the map stays over India
 *  after "Use Current Location" and the new pin is off-screen. */
function RecenterOnPin({ lat, lng, hasPin }) {
  const map = useMap();
  useEffect(() => {
    if (hasPin) map.setView([lat, lng], Math.max(map.getZoom(), 16), { animate: true });
  }, [lat, lng, hasPin, map]);
  return null;
}

/** Fixes blank/grey tiles when the map mounts inside an animated modal or bottom sheet. */
function InvalidateSize() {
  const map = useMap();
  useEffect(() => {
    const t1 = setTimeout(() => map.invalidateSize(), 150);
    const t2 = setTimeout(() => map.invalidateSize(), 450);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [map]);
  return null;
}

/**
 * @param onChange          (lat, lng) — always called when the pin moves.
 * @param onAddressResolved (address)  — optional; called with the real
 *        reverse-geocoded {fullAddress, landmark, city, state, pincode} so the
 *        parent can fill its address fields. Never called with made-up values:
 *        if the lookup fails the user is told and the fields are left alone.
 */
export default function MapPicker({
  lat,
  lng,
  onChange,
  onAddressResolved,
  error,
  label = 'Business Location',
  required = true,
  height = 260,
  hintText,
  foreignErrorText,
}) {
  const [locating, setLocating] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [resolvedLabel, setResolvedLabel] = useState('');
  const abortRef = useRef(null);
  const stopLocatingRef = useRef(null);
  const hasPin = typeof lat === 'number' && typeof lng === 'number';
  const center = hasPin ? [lat, lng] : DEFAULT_CENTER;

  useEffect(() => () => {
    abortRef.current?.abort();
    stopLocatingRef.current?.();
  }, []);

  const toast = (message, type) => useUIStore.getState().showSnackbar(message, type);

  const fillAddressFrom = async (nextLat, nextLng, accuracy = 0) => {
    const isRough = accuracy > POOR_ACCURACY_M;
    const roughMessage = `Your location is only accurate to about ${Math.round(accuracy)} m. Turn on GPS / precise location, or drag the pin to the exact spot.`;
    if (isRough && !onAddressResolved) toast(roughMessage, 'info');
    if (!onAddressResolved) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setResolving(true);
    setResolvedLabel('');
    try {
      const address = await reverseGeocode(nextLat, nextLng, { signal: controller.signal });
      if (controller.signal.aborted) return;

      if (address.country && !/india/i.test(address.country)) {
        toast(foreignErrorText || `This pin is in ${address.country}. ZeeBac stores must be in India.`, 'error');
        return;
      }

      onAddressResolved(address);
      setResolvedLabel(address.displayName || '');

      const gaps = [];
      if (!address.fullAddress) gaps.push('street address');
      if (!address.city) gaps.push('city');
      if (!address.state) gaps.push('state');
      if (!address.pincode) gaps.push('pincode');

      if (isRough) {
        toast(roughMessage, 'info');
      } else if (gaps.length) {
        toast(`Address filled in — please add the ${gaps.join(', ')} yourself.`, 'info');
      } else {
        toast('Address filled in from the pin.', 'success');
      }
    } catch {
      if (controller.signal.aborted) return;
      toast('Could not look up the address for this pin. Please type it in below.', 'error');
    } finally {
      if (!controller.signal.aborted) setResolving(false);
    }
  };

  const useCurrentLocation = () => {
    if (!navigator.geolocation) {
      toast('Your browser does not support location. Please drop a pin on the map.', 'error');
      return;
    }
    stopLocatingRef.current?.();
    setLocating(true);

    // The first fix is often a rough network/cell estimate that can be off by
    // kilometres, so keep listening briefly and use the most accurate one.
    let best = null;
    let watchId = null;
    let timer = null;
    let done = false;

    const stop = () => {
      done = true;
      clearTimeout(timer);
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      stopLocatingRef.current = null;
    };

    const finish = (geoErr) => {
      if (done) return;
      stop();
      setLocating(false);
      if (!best) {
        const message =
          geoErr?.code === 1
            ? 'Location permission denied. Allow location access, or drop a pin on the map.'
            : !geoErr || geoErr.code === 3
            ? 'Getting your location timed out. Please try again or drop a pin on the map.'
            : 'Could not get your location. Please drop a pin on the map instead.';
        toast(message, 'error');
        return;
      }
      const { latitude, longitude, accuracy } = best;
      onChange(latitude, longitude);
      fillAddressFrom(latitude, longitude, accuracy);
    };

    stopLocatingRef.current = stop;
    timer = setTimeout(() => finish(), MAX_LOCATE_MS);
    watchId = navigator.geolocation.watchPosition(
      ({ coords }) => {
        if (done) return;
        if (!best || coords.accuracy < best.accuracy) best = coords;
        if (best.accuracy <= GOOD_ACCURACY_M) finish();
      },
      (geoErr) => {
        // Only a denial is final; other errors may be followed by a good fix.
        if (geoErr?.code === 1) finish(geoErr);
      },
      { enableHighAccuracy: true, timeout: MAX_LOCATE_MS, maximumAge: 0 }
    );
    if (done) navigator.geolocation.clearWatch(watchId);
  };

  // Moving the pin by hand re-resolves too, so the address always matches it.
  const handleManualPick = (nextLat, nextLng) => {
    stopLocatingRef.current?.();
    setLocating(false);
    onChange(nextLat, nextLng);
    fillAddressFrom(nextLat, nextLng);
  };

  const busy = locating || resolving;

  return (
    <div className="space-y-2">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-2">
        <label className="block text-[12px] font-bold text-gray-500 uppercase tracking-wider">
          {label}{required && <span className="text-red-500">*</span>}
        </label>
        <button
          type="button"
          onClick={useCurrentLocation}
          disabled={busy}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#7c3aed]/10 text-[#7c3aed] text-[12px] font-bold hover:bg-[#7c3aed]/15 transition-colors cursor-pointer disabled:opacity-50 self-start sm:self-auto"
        >
          <span className={`material-symbols-outlined text-[16px] ${busy ? 'animate-spin' : ''}`}>
            {busy ? 'progress_activity' : 'my_location'}
          </span>
          {locating ? 'Locating...' : resolving ? 'Fetching address...' : 'Use Current Location'}
        </button>
      </div>

      <div className={`rounded-xl overflow-hidden border-2 ${error ? 'border-red-300' : 'border-gray-200'}`} style={{ height }}>
        <MapContainer center={center} zoom={hasPin ? 16 : 5} style={{ height: '100%', width: '100%' }}>
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
          <InvalidateSize />
          <ClickHandler onPick={handleManualPick} />
          <RecenterOnPin lat={lat} lng={lng} hasPin={hasPin} />
          {hasPin && (
            <Marker
              position={center}
              draggable
              eventHandlers={{
                dragend: (e) => {
                  const { lat: newLat, lng: newLng } = e.target.getLatLng();
                  handleManualPick(newLat, newLng);
                },
              }}
            />
          )}
        </MapContainer>
      </div>

      {resolvedLabel && (
        <p className="text-[11.5px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 flex items-start gap-1.5">
          <span className="material-symbols-outlined text-[14px] mt-px">check_circle</span>
          <span className="min-w-0">{resolvedLabel}</span>
        </p>
      )}

      <p className="text-[11px] text-gray-500 flex items-center gap-1 ml-1">
        <span className="material-symbols-outlined text-[13px]">info</span>
        {hintText || (hasPin
          ? 'Drag the pin to fine-tune — the address below updates to match.'
          : 'Tap the map to drop a pin, or use "Use Current Location" to fill the address automatically.')}
      </p>
      {error && (
        <p className="text-[11.5px] font-bold text-red-500 flex items-center gap-1 ml-1">
          <span className="material-symbols-outlined text-[13px]">error</span>{error}
        </p>
      )}
    </div>
  );
}
