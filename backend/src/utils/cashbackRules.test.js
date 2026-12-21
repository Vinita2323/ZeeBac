import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import CashbackRule from '../models/CashbackRule.js';
import { getShopTypeMinRates, getMinRateFor } from './cashbackRules.util.js';
import { getPublicCashbackRules } from '../controllers/signup.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const callPublic = () => new Promise((resolve) => {
  const res = { status() { return this; }, json(b) { resolve(b); return this; } };
  getPublicCashbackRules({}, res);
});

describe('store-type minimum cashback follows the admin rules', () => {
  it('falls back to the defaults when the admin has set nothing', async () => {
    expect(await getShopTypeMinRates()).toEqual({ 'Independent Store': 2, 'Chain & Brand': 5 });
  });

  it('uses the admin value everywhere, highest-priority active rule winning', async () => {
    await CashbackRule.create({ shopType: 'Chain & Brand', minCashback: 7, maxCashback: 50, priority: 1, isActive: true });
    await CashbackRule.create({ shopType: 'Chain & Brand', minCashback: 8, maxCashback: 50, priority: 5, isActive: true });
    await CashbackRule.create({ shopType: 'Independent Store', minCashback: 3, maxCashback: 50, isActive: true });
    await CashbackRule.create({ shopType: 'Independent Store', minCashback: 1, maxCashback: 50, priority: 9, isActive: false });

    expect(await getMinRateFor('Chain & Brand')).toBe(8);
    expect(await getMinRateFor('Independent Store')).toBe(3);
    const body = await callPublic();
    expect(body.data.minRates).toEqual({ 'Independent Store': 3, 'Chain & Brand': 8 });
  });
});

describe('effectiveProductCashbackRate', () => {
  it('a product left at 0 earns the store rate', async () => {
    const { effectiveProductCashbackRate } = await import('./cashbackRules.util.js');
    expect(effectiveProductCashbackRate({ product: { cashbackPercentage: 0 }, storeRate: 10, minRate: 5 })).toBe(10);
    expect(effectiveProductCashbackRate({ product: null, storeRate: 10, minRate: 5 })).toBe(10);
  });
  it('a product rate can only raise cashback, never go below the store rate or admin minimum', async () => {
    const { effectiveProductCashbackRate } = await import('./cashbackRules.util.js');
    expect(effectiveProductCashbackRate({ product: { cashbackPercentage: 15 }, storeRate: 10, minRate: 5 })).toBe(15);
    expect(effectiveProductCashbackRate({ product: { cashbackPercentage: 2 }, storeRate: 10, minRate: 5 })).toBe(10);
    expect(effectiveProductCashbackRate({ product: { cashbackPercentage: 2 }, storeRate: 0, minRate: 5 })).toBe(5);
  });
});
