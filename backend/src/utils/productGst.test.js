import { describe, it, expect } from 'vitest';
import { computeOrderCharges, computeItemsTax, resolveLineGstRate } from './orderPricing.util.js';

const config = { enableOrderTax: true, orderGstTaxPercent: 5, orderDeliveryCharge: 40, orderFreeDeliveryAbove: 0 };

// Only a GST-registered seller may collect GST, so every pricing case here
// needs a vendor carrying a valid GSTIN.
const gstVendor = (extra = {}) => ({ gstNumber: '09AAACH7409R1ZZ', ...extra });

describe('GST is charged at each product rate', () => {
  it('charges every line at its own rate and adds them up', () => {
    const tax = computeItemsTax({
      lines: [
        { price: 100, quantity: 2, gstPercentage: 5 },   // 200 → 10
        { price: 50, quantity: 1, gstPercentage: 18 },   // 50  → 9
        { price: 40, quantity: 1, gstPercentage: 0 },    // 40  → 0
      ],
      taxPercent: 5,
    });
    expect(tax.lines.map((l) => l.taxAmount)).toEqual([10, 9, 0]);
    expect(tax.taxAmount).toBe(19);
    expect(tax.itemTotal).toBe(290);
    expect(tax.taxPercentage).toBe(6.55); // blended, for the headline only
  });

  it('respects a product set to 0% instead of falling back to the admin rate', () => {
    const tax = computeItemsTax({ lines: [{ price: 100, quantity: 1, gstPercentage: 0 }], taxPercent: 5 });
    expect(tax.taxAmount).toBe(0);
  });

  it('falls back to the admin rate only when the product carries none', () => {
    expect(resolveLineGstRate(undefined, 5)).toBe(5);
    expect(resolveLineGstRate(null, 5)).toBe(5);
    expect(resolveLineGstRate(0, 5)).toBe(0);
    expect(resolveLineGstRate(18, 5)).toBe(18);
    const tax = computeItemsTax({ lines: [{ price: 200, quantity: 1 }], taxPercent: 5 });
    expect(tax.taxAmount).toBe(10);
  });

  it('charges nothing anywhere when admin switches order tax off', () => {
    const charges = computeOrderCharges({
      itemTotal: 300,
      items: [{ price: 100, quantity: 1, gstPercentage: 18 }, { price: 200, quantity: 1, gstPercentage: 28 }],
      fulfillmentType: 'pickup',
      rewardConfig: { enableOrderTax: false, orderGstTaxPercent: 5 },
    });
    expect(charges.taxAmount).toBe(0);
    expect(charges.taxPercentage).toBe(0);
  });

  it('still prices a caller that passes no line detail, using the admin rate', () => {
    const charges = computeOrderCharges({ itemTotal: 200, fulfillmentType: 'pickup', vendor: gstVendor(), rewardConfig: config });
    expect(charges.taxAmount).toBe(10);
    expect(charges.taxPercentage).toBe(5);
  });

  it('keeps the grand total equal to items plus every charge', () => {
    const charges = computeOrderCharges({
      itemTotal: 250,
      items: [{ price: 100, quantity: 1, gstPercentage: 12 }, { price: 150, quantity: 1, gstPercentage: 18 }],
      fulfillmentType: 'delivery',
      vendor: gstVendor({ deliverySettings: { packagingCharge: 10 } }),
      rewardConfig: config,
      tip: 20,
    });
    expect(charges.taxAmount).toBe(39); // 12 + 27
    expect(charges.grossTotal).toBe(r2(250 + 10 + 40 + 0 + 39 + 20));
    expect(charges.taxLines).toHaveLength(2);
  });
});

const r2 = (n) => Math.round(n * 100) / 100;
