/**
 * Live delivery ETA helpers.
 *
 * The rider app pushes GPS fixes (lat/lng/heading/speed) over
 * `delivery:location_update`. From a fix we derive what the customer actually
 * wants to know: how far away the rider is and roughly when they will arrive.
 *
 * Everything here is an approximation and is labelled as such in the UI — we
 * have no routing engine, so a straight-line distance is inflated by a road
 * factor rather than pretending to know the real road path.
 */

// Straight-line distances underestimate road distance in a city grid.
const ROAD_FACTOR = 1.35;

// Speed bounds in km/h. A GPS fix taken at a traffic light reports ~0 km/h,
// which would blow the ETA up to infinity, so we never trust it below the floor.
const MIN_SPEED_KMPH = 12;
const MAX_SPEED_KMPH = 45;
const DEFAULT_SPEED_KMPH = 18;

// Minutes the rider spends at the store collecting the order.
const PICKUP_DWELL_MIN = 3;
// Minutes for parking, finding the door and handing over.
const HANDOVER_MIN = 2;

// A fix older than this is not "live" any more.
export const STALE_FIX_MS = 2 * 60 * 1000;

/** Great-circle distance between two [lat, lng] points, in kilometres. */
export const haversineKm = (a, b) => {
  if (!a || !b) return null;
  const [lat1, lng1] = a;
  const [lat2, lng2] = b;
  if (![lat1, lng1, lat2, lng2].every((n) => Number.isFinite(Number(n)))) return null;

  const toRad = (deg) => (Number(deg) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
};

/** Road-ish distance in km between two [lat, lng] points. */
export const roadDistanceKm = (a, b) => {
  const km = haversineKm(a, b);
  return km === null ? null : km * ROAD_FACTOR;
};

/** Human distance label: "450 m" under a km, otherwise "2.3 km". */
export const formatDistance = (km) => {
  if (km === null || km === undefined || !Number.isFinite(km)) return '';
  if (km < 1) return `${Math.max(50, Math.round((km * 1000) / 50) * 50)} m`;
  return `${km.toFixed(1)} km`;
};

/** Minutes → "4 min" / "1 hr 5 min". */
export const formatEtaMinutes = (minutes) => {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return '';
  const mins = Math.max(1, Math.round(minutes));
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hrs} hr ${rest} min` : `${hrs} hr`;
};

/** Clock time the rider is expected at, e.g. "7:42 PM". */
export const formatArrivalClock = (minutes, from = new Date()) => {
  if (!Number.isFinite(minutes)) return '';
  const at = new Date(from.getTime() + Math.max(1, Math.round(minutes)) * 60000);
  return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

/** Statuses where the rider is still heading to the store, not to the customer. */
const TO_STORE_STATUSES = ['RIDER_ASSIGNED', 'ACCEPTED', 'ARRIVED_AT_PICKUP'];

/**
 * Work out the live ETA for an order.
 *
 * @param {object} args
 * @param {[number,number]|null} args.riderCoords  Latest rider fix.
 * @param {[number,number]|null} args.storeCoords  Pickup point.
 * @param {[number,number]|null} args.customerCoords Drop point.
 * @param {string} args.orderStatus
 * @param {number} [args.speedMps] Speed reported with the last fix, m/s.
 * @param {Date|string|number} [args.fixUpdatedAt] When the last fix was taken.
 * @returns {{
 *   hasFix: boolean, isStale: boolean, phase: 'to_store'|'to_customer'|'arrived'|'done',
 *   distanceKm: number|null, minutes: number|null,
 *   etaLabel: string, distanceLabel: string, arrivalClock: string, headline: string,
 * }}
 */
export const computeDeliveryEta = ({
  riderCoords,
  storeCoords,
  customerCoords,
  orderStatus,
  speedMps,
  fixUpdatedAt,
} = {}) => {
  const fixAgeMs = fixUpdatedAt ? Date.now() - new Date(fixUpdatedAt).getTime() : null;
  const isStale = fixAgeMs !== null && fixAgeMs > STALE_FIX_MS;
  const hasFix = Array.isArray(riderCoords) && Number.isFinite(Number(riderCoords[0]));

  if (orderStatus === 'DELIVERED') {
    return {
      hasFix, isStale, phase: 'done',
      distanceKm: null, minutes: null,
      etaLabel: '', distanceLabel: '', arrivalClock: '',
      headline: 'Delivered',
    };
  }

  if (orderStatus === 'ARRIVED_AT_CUSTOMER') {
    return {
      hasFix, isStale, phase: 'arrived',
      distanceKm: null, minutes: null,
      etaLabel: '', distanceLabel: '', arrivalClock: '',
      headline: 'Rider is at your door',
    };
  }

  const goingToStore = TO_STORE_STATUSES.includes(orderStatus);
  const phase = goingToStore ? 'to_store' : 'to_customer';

  if (!hasFix) {
    return {
      hasFix: false, isStale, phase,
      distanceKm: null, minutes: null,
      etaLabel: '', distanceLabel: '', arrivalClock: '',
      headline: 'Locating your rider…',
    };
  }

  // Legs still to travel: to the store first when the order is not picked up yet.
  const legs = goingToStore
    ? [
        roadDistanceKm(riderCoords, storeCoords),
        roadDistanceKm(storeCoords, customerCoords),
      ]
    : [roadDistanceKm(riderCoords, customerCoords)];

  // With no measurable leg — the order has no store or drop coordinate — there
  // is no honest ETA to give. Reporting one built only from the handover
  // allowance would read as "arriving in 3 min" for a trip of unknown length.
  if (legs.every((leg) => leg === null)) {
    return {
      hasFix, isStale, phase,
      distanceKm: null, minutes: null,
      etaLabel: '', distanceLabel: '', arrivalClock: '',
      headline: goingToStore ? 'Rider is heading to the store' : 'Rider is on the way',
    };
  }

  const distanceKm = legs.reduce((sum, leg) => (leg === null ? sum : sum + leg), 0);
  // Distance left on the current leg — that is what the customer sees as "away".
  const legDistanceKm = legs[0];

  const reportedKmph = Number(speedMps) > 0 ? Number(speedMps) * 3.6 : 0;
  const speedKmph = Math.min(
    MAX_SPEED_KMPH,
    Math.max(MIN_SPEED_KMPH, reportedKmph || DEFAULT_SPEED_KMPH)
  );

  const travelMinutes = (distanceKm / speedKmph) * 60;
  const minutes =
    travelMinutes + HANDOVER_MIN + (goingToStore ? PICKUP_DWELL_MIN : 0);

  const etaLabel = formatEtaMinutes(minutes);
  const distanceLabel = formatDistance(legDistanceKm);

  return {
    hasFix: true,
    isStale,
    phase,
    distanceKm: legDistanceKm,
    minutes,
    etaLabel,
    distanceLabel,
    arrivalClock: formatArrivalClock(minutes),
    headline: isStale ? 'Reconnecting to rider…' : `Arriving in ~${etaLabel}`,
  };
};
