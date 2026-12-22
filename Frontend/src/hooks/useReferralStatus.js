import { useEffect, useState } from 'react';
import { AuthAPI } from '../services/api';

// Shared across the app: one request per page load, refreshed after 5 minutes.
let cache = null;
let cachedAt = 0;
let inflight = null;
const TTL_MS = 5 * 60 * 1000;

const load = () => {
  if (cache && Date.now() - cachedAt < TTL_MS) return Promise.resolve(cache);
  if (!inflight) {
    inflight = AuthAPI.getReferralStatus()
      .then((res) => {
        cache = res?.success ? res.data : { enabled: false };
        cachedAt = Date.now();
        return cache;
      })
      // If the check fails, hide referrals rather than advertise a reward that may be off.
      .catch(() => ({ enabled: false }))
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
};

/**
 * Admin's refer & earn switch and amounts.
 * Returns { loading, enabled, referrerReward, refereeReward, minOrderAmount }.
 */
export default function useReferralStatus() {
  const [state, setState] = useState(() => (cache ? { loading: false, ...cache } : { loading: true, enabled: false }));
  useEffect(() => {
    let alive = true;
    load().then((data) => {
      if (alive) setState({ loading: false, ...data });
    });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}
