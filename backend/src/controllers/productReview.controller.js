import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import ProductReview from '../models/ProductReview.js';
import User from '../models/User.js';
import logger from '../utils/logger.js';
import { refreshProductRating } from '../utils/productRating.util.js';

const MAX_TEXT = 1000;

const findOwnDeliveredOrder = async (req, res) => {
  const order = await Order.findOne({ orderId: req.params.orderId, customerId: req.user.id })
    .select('orderId orderStatus vendorId customerName items')
    .lean();
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return null;
  }
  if (order.orderStatus !== 'DELIVERED') {
    res.status(400).json({ success: false, message: 'You can rate products once the order is delivered' });
    return null;
  }
  return order;
};

// GET /orders/:orderId/product-reviews — the order's products, each with the
// customer's own rating if they have already given one.
export const getOrderProductReviews = async (req, res) => {
  try {
    const order = await findOwnDeliveredOrder(req, res);
    if (!order) return;

    // Two variants of one product are two order lines but one product to rate.
    const lines = new Map();
    for (const item of order.items || []) {
      if (item.productId && !lines.has(String(item.productId))) lines.set(String(item.productId), item);
    }
    const ids = [...lines.keys()];
    const [products, reviews] = await Promise.all([
      Product.find({ _id: { $in: ids } }).select('name image images'),
      ProductReview.find({ productId: { $in: ids }, customerId: req.user.id }).lean(),
    ]);
    const reviewByProduct = new Map(reviews.map((r) => [String(r.productId), r]));

    // A product the store has since deleted has nowhere to show a rating.
    const data = products.map((p) => {
      const id = String(p._id);
      const review = reviewByProduct.get(id);
      return {
        productId: id,
        name: lines.get(id).name || p.name,
        image: p.image || p.images?.[0] || lines.get(id).image || '',
        review: review ? { rating: review.rating, text: review.text } : null,
      };
    });
    res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error(`getOrderProductReviews error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to load products' });
  }
};

// POST /orders/:orderId/product-reviews { productId, rating, text }
export const submitProductReview = async (req, res) => {
  try {
    const { productId, text } = req.body || {};
    const rating = Number(req.body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: 'Rating must be a whole number between 1 and 5' });
    }
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (cleanText.length > MAX_TEXT) {
      return res.status(400).json({ success: false, message: `Review cannot be longer than ${MAX_TEXT} characters` });
    }

    const order = await findOwnDeliveredOrder(req, res);
    if (!order) return;

    const item = (order.items || []).find((i) => i.productId && String(i.productId) === String(productId));
    if (!item) {
      return res.status(400).json({ success: false, message: 'This product is not part of the order' });
    }
    const product = await Product.findById(item.productId).select('name image images vendorId');
    if (!product) {
      return res.status(404).json({ success: false, message: 'This product is no longer available' });
    }
    const customer = await User.findById(req.user.id).select('name').lean();

    const filter = { productId: product._id, customerId: req.user.id };
    const update = {
      $set: {
        vendorId: product.vendorId,
        orderId: order.orderId,
        productName: product.name,
        productImage: product.image || product.images?.[0] || '',
        customerName: customer?.name || order.customerName || 'Customer',
        rating,
        text: cleanText,
      },
    };
    const options = { returnDocument: 'after', upsert: true, runValidators: true, setDefaultsOnInsert: true };
    let review;
    try {
      review = await ProductReview.findOneAndUpdate(filter, update, options);
    } catch (err) {
      // Double tap: both requests tried to insert. The row exists now, so update it.
      if (err.code !== 11000) throw err;
      review = await ProductReview.findOneAndUpdate(filter, update, options);
    }
    const summary = await refreshProductRating(product._id);

    res.status(200).json({
      success: true,
      message: 'Thank you for rating this product!',
      data: { productId: String(product._id), rating: review.rating, text: review.text, ...summary },
    });
  } catch (error) {
    logger.error(`submitProductReview error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to submit rating' });
  }
};

// GET /user/products/:productId/reviews?page=1
export const getProductReviews = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const limit = 10;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const match = { productId: new mongoose.Types.ObjectId(productId), isVisible: true };

    const [reviews, groups] = await Promise.all([
      ProductReview.find(match)
        .select('customerName rating text reply updatedAt')
        .sort({ updatedAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ProductReview.aggregate([{ $match: match }, { $group: { _id: '$rating', count: { $sum: 1 } } }]),
    ]);
    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let total = 0;
    let sum = 0;
    for (const g of groups) {
      breakdown[g._id] = g.count;
      total += g.count;
      sum += g._id * g.count;
    }
    res.status(200).json({
      success: true,
      data: {
        reviews,
        ratingAvg: total ? Math.round((sum / total) * 10) / 10 : 0,
        ratingCount: total,
        breakdown,
        hasMore: page * limit < total,
      },
    });
  } catch (error) {
    logger.error(`getProductReviews error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to fetch reviews' });
  }
};

// GET /vendor/product-reviews
export const getVendorProductReviews = async (req, res) => {
  try {
    const reviews = await ProductReview.find({ vendorId: req.user.id, isVisible: true })
      .sort({ updatedAt: -1 })
      .lean();
    res.status(200).json({ success: true, data: reviews.map((r) => ({ ...r, isVerified: true })) });
  } catch (error) {
    logger.error(`getVendorProductReviews error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to fetch product reviews' });
  }
};

// POST /vendor/product-reviews/:id/reply { text }
export const replyToProductReview = async (req, res) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ success: false, message: 'Reply text is required' });

    // timestamps off: updatedAt is the date shown for the customer's review.
    const review = await ProductReview.findOneAndUpdate(
      { _id: req.params.id, vendorId: req.user.id },
      { $set: { reply: { text, repliedAt: new Date() } } },
      { returnDocument: 'after', timestamps: false }
    );
    if (!review) return res.status(404).json({ success: false, message: 'Review not found or unauthorized' });
    res.status(200).json({ success: true, data: review, message: 'Replied to review successfully' });
  } catch (error) {
    logger.error(`replyToProductReview error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to reply to review' });
  }
};
