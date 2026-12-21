import CashbackRule from '../models/CashbackRule.js';
import { SHOP_TYPE_MIN_RATES } from './cashback.util.js';

/*
 * The minimum customer cashback per store type, as the admin set it on the
 * Cashback Rules page. Every screen and every check reads it from here, so a
 * change in admin shows up everywhere at once. SHOP_TYPE_MIN_RATES is only
 * the fallback for a store type the admin has no active rule for.
 */

const SHOP_TYPES = Object.keys(SHOP_TYPE_MIN_RATES);

/** The rule in force for a store type: active, highest priority, newest first. */
export const getActiveRuleFor = (shopType) =>
  CashbackRule.findOne({ shopType, isActive: true }).sort({ priority: -1, createdAt: -1 }).lean();

/** { 'Independent Store': n, 'Chain & Brand': n } */
export const getShopTypeMinRates = async () => {
  const rules = await CashbackRule.find({ isActive: true, shopType: { $in: SHOP_TYPES } })
    .sort({ priority: -1, createdAt: -1 })
    .lean();
  const out = {};
  for (const type of SHOP_TYPES) {
    const rule = rules.find((r) => r.shopType === type);
    const min = Number(rule?.minCashback);
    out[type] = Number.isFinite(min) ? min : SHOP_TYPE_MIN_RATES[type];
  }
  return out;
};

export const getMinRateFor = async (shopType) => {
  const rule = await getActiveRuleFor(shopType);
  const min = Number(rule?.minCashback);
  if (Number.isFinite(min)) return min;
  return SHOP_TYPE_MIN_RATES[shopType] ?? SHOP_TYPE_MIN_RATES['Independent Store'];
};
