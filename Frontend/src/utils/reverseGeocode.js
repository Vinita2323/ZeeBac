// Turns coordinates into a usable Indian postal address.
//
// Our own API is asked first: it knows the official India Post pincode for any
// point, and returns a house-level Google address when that is enabled.
// Otherwise the street comes from OpenStreetMap's Nominatim service — the same provider whose tiles the
// map already renders, so no extra key or vendor is involved. Nominatim asks
// for at most 1 request/second and no identifying personal data, so callers
// are debounced and nothing but the coordinates is sent.

import { API_BASE_URL } from '../services/api.js';

const NOMINATIM_REVERSE = 'https://nominatim.openstreetmap.org/reverse';
// Same OSM data, but returns the nearest named places rather than one road.
const PHOTON_REVERSE = 'https://photon.komoot.io/reverse';
const NEARBY_TIMEOUT_MS = 4000;
const SERVER_TIMEOUT_MS = 6000;

/** Units like "Juni Indore Tahsil" or "Mumbai Zone 3" cover a whole city — never a useful address. */
const isAdminUnit = (v) => /\b(tahsil|tehsil|taluka?|taluk|mandal|subdistrict|sub-district|corporation|zone)\b/i.test(v || '');
const notAdmin = (v) => (v && !isAdminUnit(v) ? v : '');

/** city_district is often just the city again ("Indore City"), which says nothing. */
const pickDistrict = (a = {}) => {
  const d = notAdmin(a.city_district);
  const city = (a.city || a.town || '').toLowerCase();
  return d && d.toLowerCase().replace(/\s+city$/, '') === city ? '' : d;
};

/** "Ward 93 Banjara Hills" -> "Banjara Hills"; a bare "Ward 136" -> "". */
const tidyLocality = (v) => (v || '').replace(/^(ward|zone)\s*(no\.?\s*)?\d+\s*/i, '').trim();

const isLatin = (v) => /[A-Za-z]/.test(v || '');

const distanceMeters = (lat1, lng1, lat2, lng2) => {
  const rad = Math.PI / 180;
  const x = (lng2 - lng1) * rad * Math.cos(((lat1 + lat2) / 2) * rad);
  const y = (lat2 - lat1) * rad;
  return Math.hypot(x, y) * 6371000;
};

/** Official pincode (and Google address, if enabled) from our API; {} on failure. */
async function fetchFromServer(lat, lng, { signal, areaOnly }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, SERVER_TIMEOUT_MS);
  signal?.addEventListener('abort', abort);
  try {
    const query = `lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}${areaOnly ? '&areaOnly=1' : ''}`;
    const res = await fetch(`${API_BASE_URL}/geo/reverse?${query}`, { signal: controller.signal });
    return res.ok ? (await res.json())?.data || {} : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Street / area / landmark of the closest named places. Best effort: returns {}
 * on any failure. A neighbour's house number is deliberately not returned.
 */
async function findNearby(lat, lng, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, NEARBY_TIMEOUT_MS);
  signal?.addEventListener('abort', abort);
  try {
    const res = await fetch(
      `${PHOTON_REVERSE}?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&limit=10&radius=0.3&lang=en`,
      { signal: controller.signal }
    );
    if (!res.ok) return {};
    const places = ((await res.json())?.features || [])
      .map((f) => ({
        ...f.properties,
        meters: distanceMeters(lat, lng, f.geometry.coordinates[1], f.geometry.coordinates[0]),
      }))
      .filter((p) => p.meters <= 300)
      .sort((p, q) => p.meters - q.meters);

    const streetPlace = places.find((p) => isLatin(p.type === 'street' ? p.name : p.street));
    const areaPlace = places.find((p) => isLatin(p.locality) || pickDistrict({ city: p.city, city_district: p.district }));
    const landmarkPlace = places.find((p) => p.type !== 'street' && p.meters <= 200 && isLatin(p.name));
    return {
      street: streetPlace ? (streetPlace.type === 'street' ? streetPlace.name : streetPlace.street) : '',
      area: areaPlace
        ? areaPlace.locality || pickDistrict({ city: areaPlace.city, city_district: areaPlace.district })
        : '',
      landmark: landmarkPlace ? `Near ${landmarkPlace.name}` : '',
    };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** House/road/area, in the order a delivery rider would read them. */
const buildStreetAddress = (a = {}) => {
  const parts = [
    a.house_number,
    a.house_name,
    a.road || a.pedestrian || a.footway,
    a.neighbourhood || a.quarter || a.residential,
    a.suburb || pickDistrict(a) || a.village || a.hamlet,
  ];
  // Drop blanks and consecutive duplicates (Nominatim often repeats a name
  // across suburb/city_district for small towns).
  const seen = new Set();
  return parts
    .map((p) => (p || '').trim())
    .filter((p) => {
      if (!p) return false;
      const key = p.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(', ');
};

/** The locality a rider would name if asked "which area are you in?". */
const pickArea = (a = {}) =>
  a.suburb || a.neighbourhood || a.quarter || pickDistrict(a) || a.residential ||
  a.village || a.town || a.hamlet || '';

const pickCity = (a = {}) =>
  a.city || a.town || a.municipality || a.village || notAdmin(a.county) || a.state_district || '';

/** Strip digits/symbols Nominatim sometimes includes, so the field passes validation. */
const cleanPlace = (v) =>
  String(v || '')
    .replace(/\d/g, '')
    .replace(/[^A-Za-z\s.'&()-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * @returns {Promise<{fullAddress, landmark, area, city, state, pincode, displayName, country}>}
 * @throws  when the lookup fails or returns no address — callers must surface
 *          that, never silently substitute placeholder data.
 */
export async function reverseGeocode(lat, lng, { signal, areaOnly = false } = {}) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw new Error('Invalid coordinates');
  }

  const postal = await fetchFromServer(lat, lng, { signal, areaOnly });
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (postal.address) {
    const g = postal.address;
    return {
      ...g,
      city: cleanPlace(g.city),
      state: cleanPlace(g.state),
      pincode: g.pincode || postal.pincode || '',
    };
  }

  const url = `${NOMINATIM_REVERSE}?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18&addressdetails=1&accept-language=en`;

  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });

  if (!res.ok) throw new Error(`Address lookup failed (${res.status})`);

  const json = await res.json();
  const a = json?.address;
  if (!a) throw new Error('No address found for this location');
  for (const k of ['neighbourhood', 'quarter', 'suburb']) a[k] = tidyLocality(a[k]);

  // Many Indian roads are unnamed in OSM, leaving only the tahsil and city.
  // Fill the missing street/area from the closest named places instead.
  const road = a.road || a.pedestrian || a.footway;
  const hasArea = !!pickArea(a);
  let nearby = {};
  if (!road || !hasArea) {
    nearby = await findNearby(lat, lng, signal);
    if (!road && nearby.street) a.road = nearby.street;
    if (!hasArea) a.suburb = nearby.area || postal.area || '';
  }

  const landmark = (a.amenity || a.shop || a.building || nearby.landmark || '').trim();
  const street = buildStreetAddress(a);
  const city = cleanPlace(pickCity(a));
  const state = cleanPlace(a.state || a.region || '');
  const pincode = postal.pincode || String(a.postcode || '').replace(/\D/g, '').slice(0, 6);

  return {
    // Left blank when nothing street-level is known, so the user is asked for it.
    fullAddress: street,
    landmark,
    area: cleanPlace(pickArea(a)) || city,
    city,
    state,
    pincode,
    country: a.country || '',
    displayName: [...new Set([landmark, street, city, state, pincode].filter(Boolean))].join(', '),
  };
}

export default reverseGeocode;
