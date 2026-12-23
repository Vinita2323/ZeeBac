import Product from '../models/Product.js';
import ProductReview from '../models/ProductReview.js';

/** Recompute the average and count stored on a product from its reviews. */
export const refreshProductRating = async (productId) => {
  const [stats] = await ProductReview.aggregate([
    { $match: { productId, isVisible: true } },
    { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
  ]);
  const summary = {
    ratingAvg: stats ? Math.round(stats.avg * 10) / 10 : 0,
    ratingCount: stats?.count || 0,
  };
  // A rating is not an edit by the seller, so updatedAt stays put.
  await Product.updateOne({ _id: productId }, { $set: summary }, { timestamps: false });
  return summary;
};
