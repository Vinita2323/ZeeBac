import { describe, it, expect } from 'vitest';
import Product, { effectivePricing, productRequiresVariant, findVariant } from './Product.js';
import mongoose from 'mongoose';

const base = { vendorId: new mongoose.Types.ObjectId(), name: 'Atta', price: 200, mrp: 250 };
const err = (doc) => new Product(doc).validateSync();

describe('MRP must never be below the selling price', () => {
  it('accepts MRP above and equal to price', () => {
    expect(err(base)).toBeUndefined();
    expect(err({ ...base, mrp: 200 })).toBeUndefined();
  });
  it('rejects MRP below price on the parent', () => {
    const e = err({ ...base, price: 250, mrp: 200 });
    expect(e).toBeDefined();
    expect(e.message).toMatch(/MRP ₹200 is less than the selling price ₹250/);
  });
  it('allows an unset MRP (means same as price)', () => {
    expect(err({ vendorId: base.vendorId, name: 'X', price: 99 })).toBeUndefined();
  });
  it('rejects MRP below price on a variant and names it', () => {
    const e = err({ ...base, variants: [{ label: '1 kg', price: 400, mrp: 300 }] });
    expect(e).toBeDefined();
    expect(e.message).toMatch(/Variant "1 kg": MRP ₹300 is less than the selling price ₹400/);
  });
  it('does not trip on floating-point equality', () => {
    expect(err({ ...base, price: 0.1 + 0.2, mrp: 0.3 })).toBeUndefined();
  });
});

describe('variant resolution and pricing', () => {
  const p = new Product({ ...base, price: 200, mrp: 250, stock: 5, variants: [
    { label: '500 g', price: 120, mrp: 150, stock: 7, sku: 'A-500' },
    { label: '1 kg', price: 220, mrp: 260, stock: 0, sku: 'A-1K' },
    { label: 'old', price: 50, mrp: 60, stock: 3, isActive: false },
  ]});

  it('knows a variant must be chosen', () => {
    expect(productRequiresVariant(p)).toBe(true);
    expect(productRequiresVariant({ variants: [] })).toBe(false);
    expect(productRequiresVariant({ variants: [{ label: 'x', isActive: false }] })).toBe(false);
  });
  it('prices from the chosen variant, not the parent', () => {
    const r = effectivePricing(p, String(p.variants[0]._id));
    expect(r.price).toBe(120);
    expect(r.stock).toBe(7);
    expect(r.variantLabel).toBe('500 g');
    expect(r.sku).toBe('A-500');
  });
  it('resolves by label too, case-insensitively', () => {
    expect(findVariant(p, '1 KG').price).toBe(220);
  });
  it('never resolves an inactive variant', () => {
    expect(findVariant(p, 'old')).toBeNull();
  });
  it('falls back to the parent when there are no variants', () => {
    const plain = new Product({ ...base, stock: 9 });
    const r = effectivePricing(plain, null);
    expect(r.price).toBe(200);
    expect(r.stock).toBe(9);
    expect(r.variantId).toBeNull();
  });
});
