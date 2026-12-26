import mongoose from 'mongoose';
import Product from '../models/Product.js';
import { effectiveProductCashbackRate, getMinRateFor } from './cashbackRules.util.js';
import { r2 } from './orderPricing.util.js';

const validId = (id) => (id && mongoose.Types.ObjectId.isValid(id) ? id : null);

/**
 * Cashback on a counter bill, by the same rule as an online order: every line
 * earns at least the store rate, and a product's own rate only ever raises it.
 *
 * Rates come from the store's own product records, never from the billing
 * screen. The one rate the screen may send is for a custom item (no product
 * behind it), and that too can only raise the store rate.
 *
 *   grossAmount : the bill before redeemed points
 *   paidAmount  : what is actually paid; points earn no cashback
 *   billRate    : optional rate for a bill entered without items
 *
 * Returns the cleaned lines with the rate each one earned, the cashback, and
 * `rate`, the store rate that applies to a bill without items.
 */
export const computePosCashback = async ({ vendor, items = [], grossAmount, paidAmount, billRate = 0 }) => {
  const minRate = await getMinRateFor(vendor.shopType);
  const rateFor = (product) => effectiveProductCashbackRate({ product, storeRate: vendor.cashbackRate, minRate });

  const lines = (Array.isArray(items) ? items : []).map((i) => {
    const price = Math.max(0, Number(i.price || i.rate || 0));
    const quantity = Math.max(1, Number(i.quantity || 1));
    return {
      productId: validId(i.productId),
      variantId: validId(i.variantId),
      name: String(i.name || 'Store Item').trim(),
      price,
      quantity,
      total: Math.max(0, Number(i.total || price * quantity)),
      cashbackPercentage: Number(i.cashbackPercentage) || 0,
    };
  });

  const ids = lines.map((l) => l.productId).filter(Boolean);
  const products = ids.length
    ? await Product.find({ _id: { $in: ids }, vendorId: vendor._id }).select('cashbackPercentage branding.cashbackPercentage').lean()
    : [];
  const byId = new Map(products.map((p) => [String(p._id), p]));
  for (const line of lines) {
    line.cashbackPercentage = rateFor(
      line.productId ? byId.get(String(line.productId)) : { cashbackPercentage: line.cashbackPercentage }
    );
  }

  const rate = rateFor({ cashbackPercentage: Number(billRate) || 0 });
  const paid = Math.max(0, Number(paidAmount) || 0);
  const linesTotal = lines.reduce((s, l) => s + l.total, 0);
  if (!(linesTotal > 0)) return { lines, rate, cashback: r2(paid * (rate / 100)) };

  const paidRatio = paid / Math.max(Number(grossAmount) || 0, linesTotal);
  const cashback = r2(lines.reduce((s, l) => s + r2(l.total * paidRatio * (l.cashbackPercentage / 100)), 0));
  return { lines, rate, cashback };
};
