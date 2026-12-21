import { calculateDistance } from './distance';

/**
 * A store's location as the store itself registered it.
 *
 * Nothing here invents a place. Pages used to fall back to "Lucknow",
 * "Hazratganj, Lucknow" and "0.6 km" whenever a field was missing, so every
 * store in every city looked like it was 600 m away in Lucknow. When the data
 * is not there these return an empty string / null and the page leaves the
 * line out.
 */

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

/** City of the store, from its address. '' when unknown. */
export const getVendorCity = (vendor) => {
  if (!vendor) return '';
  const fromAddress = vendor.address && typeof vendor.address === 'object' ? clean(vendor.address.city) : '';
  if (fromAddress) return fromAddress;
  if (clean(vendor.city)) return clean(vendor.city);
  if (clean(vendor.cityDisplay)) return clean(vendor.cityDisplay);
  return '';
};

/** One-line street address: full address, landmark, city, state, pincode. '' when unknown. */
export const getVendorAddressLine = (vendor) => {
  if (!vendor) return '';
  const a = vendor.address;
  if (typeof a === 'string') return clean(a);
  if (a && typeof a === 'object') {
    const parts = [a.fullAddress, a.landmark, a.city, a.state, a.pincode].map(clean).filter(Boolean);
    // Don't repeat the city if the full address already ends with it.
    const unique = parts.filter((p, i) => parts.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i);
    return unique.join(', ');
  }
  return '';
};

/**
 * Distance from the customer, e.g. "1.4 km". null when either side's
 * position is unknown — never a made-up figure.
 */
export const getVendorDistanceText = (vendor, coords) => {
  if (!vendor) return null;
  if (clean(vendor.distanceDisplay)) return clean(vendor.distanceDisplay);
  const c = vendor.location?.coordinates;
  if (coords?.lat != null && coords?.lng != null && Array.isArray(c) && c.length === 2 && (c[0] || c[1])) {
    const d = calculateDistance(coords.lat, coords.lng, c[1], c[0]);
    return d == null ? null : `${d} km`;
  }
  return null;
};

/** "1.4 km • Indore", "Indore", "1.4 km" or '' — whatever is actually known. */
export const getVendorLocationLabel = (vendor, coords) =>
  [getVendorDistanceText(vendor, coords), getVendorCity(vendor)].filter(Boolean).join(' • ');
