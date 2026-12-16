const EARTH_RADIUS_METERS = 6371000;
const toRadians = (deg) => (deg * Math.PI) / 180;

// Great-circle distance between two GeoJSON [longitude, latitude] points, in
// meters. Good enough for "is this customer plausibly standing at this
// vendor's shop" — no need for anything more precise than the Haversine
// formula at this scale.
export const haversineDistanceMeters = ([lng1, lat1], [lng2, lat2]) => {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_METERS * c);
};

/**
 * Is this a usable point on Earth?
 *
 * Rejects NaN, out-of-range values, and the [0, 0] "Null Island" point that a
 * half-filled form or an unset default produces. Null Island is 8,500 km from
 * India, so letting it through turns a 2 km delivery into a four-figure
 * distance and a four-figure rider payout.
 */
export const isValidLatLng = (lat, lng) => {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (la < -90 || la > 90) return false;
  if (ln < -180 || ln > 180) return false;
  // Exactly zero on both axes is never a real Indian address.
  if (la === 0 && ln === 0) return false;
  return true;
};

/**
 * Accepts the several coordinate shapes used across this codebase and returns
 * `{ lat, lng }`, or null when the input is unusable.
 *
 * GeoJSON arrays are [longitude, latitude] — the reverse of how people say it —
 * so every read goes through here rather than indexing [0]/[1] by hand.
 */
export const normalizeCoordinates = (input) => {
  if (!input) return null;

  let lat = null;
  let lng = null;

  if (Array.isArray(input)) {
    if (input.length !== 2) return null;
    lng = Number(input[0]);
    lat = Number(input[1]);
  } else if (typeof input === 'object') {
    // A GeoJSON Point wrapper, e.g. { type: 'Point', coordinates: [lng, lat] }.
    if (Array.isArray(input.coordinates)) return normalizeCoordinates(input.coordinates);
    if (input.latitude !== undefined && input.longitude !== undefined) {
      lat = Number(input.latitude);
      lng = Number(input.longitude);
    } else if (input.lat !== undefined && (input.lng !== undefined || input.lon !== undefined)) {
      lat = Number(input.lat);
      lng = Number(input.lng !== undefined ? input.lng : input.lon);
    } else {
      return null;
    }
  } else {
    return null;
  }

  return isValidLatLng(lat, lng) ? { lat, lng } : null;
};

/**
 * Straight-line km between two points in any accepted shape, or null if either
 * point is unusable. Returning null — rather than a fallback number — lets the
 * caller decide what an unknown distance should mean.
 */
export const distanceKmBetween = (a, b) => {
  const p1 = normalizeCoordinates(a);
  const p2 = normalizeCoordinates(b);
  if (!p1 || !p2) return null;
  const meters = haversineDistanceMeters([p1.lng, p1.lat], [p2.lng, p2.lat]);
  return Math.round((meters / 1000) * 10) / 10;
};
