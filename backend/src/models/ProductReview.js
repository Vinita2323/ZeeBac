import mongoose from 'mongoose';

// A customer's rating of a product they received. Store ratings live in Review.
const productReviewSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // The delivered order that last entitled the customer to rate this product.
    orderId: { type: String, required: true },
    // Snapshots, so the store can still read the review if the product is deleted.
    productName: { type: String, default: '' },
    productImage: { type: String, default: '' },
    customerName: { type: String, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    text: { type: String, trim: true, default: '', maxlength: 1000 },
    reply: {
      text: { type: String, trim: true },
      repliedAt: Date,
    },
    isVisible: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// One review per customer per product: buying again updates it, so a repeat
// buyer cannot weigh on the average more than once.
productReviewSchema.index({ productId: 1, customerId: 1 }, { unique: true });
productReviewSchema.index({ vendorId: 1, updatedAt: -1 });

export default mongoose.model('ProductReview', productReviewSchema);
