/**
 * Stock changes on one option of a product. The option's count and the
 * product's total move together in a single atomic write, so Inventory,
 * billing and the customer app never disagree about what is left.
 */
import mongoose from 'mongoose';
import Product from '../models/Product.js';

const toId = (v) => new mongoose.Types.ObjectId(String(v));

/** Update pipeline adding `delta` units to one option (never below 0). */
export const variantStockPipeline = (variantId, delta) => {
  const vid = toId(variantId);
  const current = { $ifNull: ['$$v.stock', 0] };
  const next = { $max: [{ $add: [current, delta] }, 0] };
  return [{
    $set: {
      variants: {
        $map: {
          input: '$variants',
          as: 'v',
          in: { $cond: [{ $eq: ['$$v._id', vid] }, { $mergeObjects: ['$$v', { stock: next }] }, '$$v'] },
        },
      },
      // Hidden options are not part of the total, so they do not move it.
      stock: {
        $max: [{
          $add: [{ $ifNull: ['$stock', 0] }, {
            $sum: {
              $map: {
                input: '$variants',
                as: 'v',
                in: {
                  $cond: [
                    { $and: [{ $eq: ['$$v._id', vid] }, { $ne: ['$$v.isActive', false] }] },
                    { $subtract: [next, current] },
                    0,
                  ],
                },
              },
            },
          }],
        }, 0],
      },
    },
  }];
};

/**
 * Add (or, with a negative delta, remove) units of a product or one of its
 * options. With `requireAvailable` nothing changes unless enough units exist.
 * Returns true when a product was updated.
 */
export const adjustProductStock = async (
  { productId, vendorId, variantId = null, delta, requireAvailable = false },
  { session = null } = {}
) => {
  const filter = { _id: toId(productId) };
  if (vendorId) filter.vendorId = toId(vendorId);
  const enough = requireAvailable && delta < 0 ? { stock: { $gte: -delta } } : {};
  if (variantId) filter.variants = { $elemMatch: { _id: toId(variantId), ...enough } };
  else Object.assign(filter, enough);

  const result = await Product.collection.updateOne(
    filter,
    variantId ? variantStockPipeline(variantId, delta) : { $inc: { stock: delta } },
    session ? { session } : {}
  );
  return result.matchedCount > 0;
};
