import { DeliveryAPI } from '../../../services/api';
import useDeliveryStore from '../../../store/useDeliveryStore';

const getPosition = () =>
  new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      resolve(null);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => {
        console.warn('Current location unavailable:', err.message);
        resolve(null);
      },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 10000 }
    );
  });

const detect = async (isSuperseded) => {
  const coords = await getPosition();
  // The rider picked a zone by hand while GPS was still working: leave it alone.
  if (!coords || isSuperseded()) return { status: 'unknown', coords };
  try {
    const res = await DeliveryAPI.detectWorkingZone(coords);
    if (res.success) return { status: res.data.inZone ? 'zone' : 'outside', coords, ...res.data };
  } catch (err) {
    console.warn('Could not match the current location to a zone', err);
  }
  return { status: 'unknown', coords };
};

const getRiderKey = () => {
  const rider = useDeliveryStore.getState().rider;
  return String(rider?._id || rider?.id || rider?.phone || '');
};

let current = null; // { riderKey, promise }

/**
 * Finds the delivery zone the rider is in and saves it as their working zone.
 *
 * Runs once each time the app is opened (and again for a different rider), so
 * moving between screens never undoes a zone the rider then picks by hand. A
 * failed attempt is not remembered: the next screen tries again.
 */
export const detectWorkingZone = () => {
  const riderKey = getRiderKey();
  if (current?.riderKey !== riderKey) {
    const entry = { riderKey };
    entry.promise = detect(() => current !== entry).then((result) => {
      if (result.status === 'unknown' && current === entry) current = null;
      return result;
    });
    current = entry;
  }
  return current.promise;
};

/** Saves a zone the rider picked by hand; it stays in place until the app is next opened. */
export const chooseWorkingZone = async ({ zoneName, zoneId, city }) => {
  const previous = current;
  const entry = {
    riderKey: getRiderKey(),
    promise: Promise.resolve(previous?.promise).then((before) => ({
      status: 'chosen',
      coords: before?.coords || null,
    })),
  };
  current = entry;
  try {
    return await DeliveryAPI.updateWorkingZone({ zoneName, zoneId, city });
  } catch (err) {
    if (current === entry) current = previous;
    throw err;
  }
};
