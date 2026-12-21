import { useEffect, useState } from 'react';
import { AuthAPI } from '../services/api';

/*
 * Minimum customer cashback per store type, as the admin set it on the
 * Cashback Rules page (served by /auth/vendor/cashback-rules). Every screen
 * that mentions these numbers reads them from here, so an admin change shows
 * up everywhere. `loaded` is false until the server has answered; until then
 * screens should not print a number.
 */

let cache = null; // { at, rates }
const FRESH_MS = 60 * 1000;
let inflight = null;

const fetchRates = () => {
  if (cache && Date.now() - cache.at < FRESH_MS) return Promise.resolve(cache.rates);
  if (!inflight) {
    inflight = AuthAPI.getCashbackRules()
      .then((res) => {
        const rates = res?.success && res.data?.minRates ? res.data.minRates : null;
        if (rates) cache = { at: Date.now(), rates };
        return rates;
      })
      .catch(() => null)
      .finally(() => { inflight = null; });
  }
  return inflight;
};

export default function useShopTypeMinRates() {
  const [rates, setRates] = useState(cache?.rates || null);
  useEffect(() => {
    let alive = true;
    fetchRates().then((r) => { if (alive && r) setRates(r); });
    return () => { alive = false; };
  }, []);
  return {
    loaded: Boolean(rates),
    rates: rates || {},
    independent: rates?.['Independent Store'],
    chain: rates?.['Chain & Brand'],
    /** e.g. "5%" — or '' while loading, so nothing wrong is ever shown. */
    label: (shopType) => (rates && rates[shopType] != null ? `${rates[shopType]}%` : ''),
  };
}
