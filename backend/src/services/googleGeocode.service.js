import logger from '../utils/logger.js';

const TIMEOUT_MS = 4000;
const RETRY_AFTER_MS = 10 * 60 * 1000;
let disabledUntil = 0;

/** Google results -> the address shape the frontend uses. */
export const parseGoogleResults = (results = []) => {
  // Plus-code-only results ("QV3V+8F") are not postal addresses.
  const usable = results.filter((r) => !r.types?.includes('plus_code'));
  const best = usable[0];
  if (!best) return null;

  const find = (list, ...types) => {
    for (const type of types) {
      for (const r of list) {
        const c = r.address_components?.find((x) => x.types.includes(type));
        if (c) return c.long_name;
      }
    }
    return '';
  };
  const own = (...types) => find([best], ...types);
  const any = (...types) => find(usable, ...types);

  const area = any('sublocality_level_1', 'sublocality', 'neighborhood');
  const parts = [
    own('subpremise'), own('premise'), own('street_number'), own('route'),
    own('sublocality_level_3'), own('sublocality_level_2', 'neighborhood'), area,
  ];
  const fullAddress = [...new Set(parts.filter(Boolean))].join(', ');
  const city = any('locality', 'administrative_area_level_3', 'administrative_area_level_2');
  if (!fullAddress || !city) return null;

  return {
    fullAddress,
    landmark: own('landmark', 'point_of_interest', 'establishment'),
    area: area || city,
    city,
    state: any('administrative_area_level_1'),
    pincode: any('postal_code'),
    country: any('country'),
    displayName: best.formatted_address || fullAddress,
  };
};

/** Exact address from Google, or null when it is not configured or unavailable. */
export async function googleReverseGeocode(lat, lng) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key || Date.now() < disabledUntil) return null;
  try {
    const params = new URLSearchParams({ latlng: `${lat},${lng}`, language: 'en', key });
    const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${params}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json();
    if (json.status === 'OK') return parseGoogleResults(json.results);
    if (json.status === 'REQUEST_DENIED' || json.status === 'OVER_QUERY_LIMIT') {
      disabledUntil = Date.now() + RETRY_AFTER_MS; // don't slow every lookup down
      logger.warn(`Google geocoding unavailable (${json.status}): ${json.error_message || ''}`);
    }
  } catch (err) {
    logger.warn(`Google geocoding failed: ${err.name}`);
  }
  return null;
}
