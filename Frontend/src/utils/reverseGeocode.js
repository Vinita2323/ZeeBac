// Turns coordinates into a usable Indian postal address.
//
// Uses OpenStreetMap's Nominatim service — the same provider whose tiles the
// map already renders, so no extra key or vendor is involved. Nominatim asks
// for at most 1 request/second and no identifying personal data, so callers
// are debounced and nothing but the coordinates is sent.

const NOMINATIM_REVERSE = 'https://nominatim.openstreetmap.org/reverse';

/** House/road/area, in the order a delivery rider would read them. */
const buildStreetAddress = (a = {}) => {
  const parts = [
    a.house_number,
    a.house_name,
    a.road || a.pedestrian || a.footway,
    a.neighbourhood || a.residential,
    a.suburb || a.city_district || a.village || a.hamlet,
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
  a.suburb || a.neighbourhood || a.city_district || a.residential ||
  a.village || a.town || a.hamlet || a.county || '';

const pickCity = (a = {}) =>
  a.city || a.town || a.municipality || a.village || a.county || a.state_district || '';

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
export async function reverseGeocode(lat, lng, { signal } = {}) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw new Error('Invalid coordinates');
  }

  const url = `${NOMINATIM_REVERSE}?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18&addressdetails=1`;

  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });

  if (!res.ok) throw new Error(`Address lookup failed (${res.status})`);

  const json = await res.json();
  const a = json?.address;
  if (!a) throw new Error('No address found for this location');

  return {
    fullAddress: buildStreetAddress(a) || json.display_name || '',
    landmark: (a.amenity || a.shop || a.building || '').trim(),
    area: cleanPlace(pickArea(a)),
    city: cleanPlace(pickCity(a)),
    state: cleanPlace(a.state || a.region || ''),
    pincode: String(a.postcode || '').replace(/\D/g, '').slice(0, 6),
    country: a.country || '',
    displayName: json.display_name || '',
  };
}

export default reverseGeocode;
