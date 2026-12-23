import mongoose from 'mongoose';
import { sanitizeMediaUrl } from '../utils/urlSanitizer.util.js';

/**
 * One purchasable variation of a product — a size, weight, colour, pack or any
 * combination the seller sells separately ("500 g", "Red / XL", "Pack of 12").
 *
 * A variant carries its OWN price, MRP and stock, because that is the whole
 * point: 500 g and 1 kg are not the same price and do not share a shelf count.
 * Checkout prices the line from the variant, never from the parent product, so
 * what the customer picked and what they are charged cannot drift apart.
 *
 * Any seller may use variants — a manufacturer selling pack sizes and a
 * clothing retailer selling sizes need the same thing.
 */
const productVariantSchema = new mongoose.Schema(
  {
    // What the customer sees and picks, e.g. "500 g" or "Red / XL".
    label: {
      type: String,
      required: true,
      trim: true,
      maxlength: 60,
    },
    sku: {
      type: String,
      trim: true,
      default: '',
    },
    barcode: {
      type: String,
      trim: true,
      default: '',
    },
    // What the customer actually pays for this variant.
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    // Printed MRP for this variant. Never below `price` — see the validator on
    // the product below, which enforces it for the parent and every variant.
    mrp: {
      type: Number,
      min: 0,
    },
    stock: {
      type: Number,
      default: 0,
      min: 0,
    },
    unit: {
      type: String,
      trim: true,
      default: '',
    },
    image: {
      type: String,
      get: sanitizeMediaUrl,
    },
    // A seller can retire a variant without deleting it, so past orders that
    // reference it still resolve. Inactive variants are not offered for sale.
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { _id: true }
);

const productSchema = new mongoose.Schema({
  vendorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vendor',
    required: true,
  },
  name: {
    type: String,
    required: true,
  },
  price: {
    type: Number,
    required: true,
  },
  discountPrice: {
    type: Number,
  },
  category: {
    type: String,
    default: 'Bestsellers',
  },
  sku: {
    type: String,
  },
  description: {
    type: String,
  },
  image: {
    type: String,
    get: sanitizeMediaUrl,
  },
  images: [{
    type: String,
    get: sanitizeMediaUrl,
  }],
  isHighlight: {
    type: Boolean,
    default: false,
  },
  isActive: {
    type: Boolean,
    default: true,
  },
  stock: {
    type: Number,
    default: 0,
  },
  productId: {
    type: String,
    index: true,
    trim: true,
  },
  barcode: {
    type: String,
    index: true,
    trim: true,
  },
  mrp: {
    type: Number,
  },
  // Purchasable variations. Empty for a product sold as a single SKU.
  //
  // When this has at least one ACTIVE entry the product cannot be bought
  // without choosing one: `price` and `stock` on the parent are then only a
  // display fallback, and checkout reads the chosen variant instead.
  variants: {
    type: [productVariantSchema],
    default: [],
  },
  wholesalePrice: {
    type: Number,
  },
  unit: {
    type: String,
    default: 'Pcs',
    trim: true,
  },
  // Canonical GST rate (%) for this product. Kept top-level for back-compat with
  // everything that already reads product.gst; taxation.* below carries the rest
  // of the statutory detail (HSN, flat tax, inclusive pricing, CGST/SGST vs IGST).
  gst: {
    type: Number,
    default: 0,
  },
  taxation: {
    // Whether GST is charged on this product at all. A seller with no GSTIN
    // must not collect GST — that is enforced at checkout, not here.
    gstApplicable: {
      type: Boolean,
      default: true,
    },
    // HSN / SAC code — required on a tax invoice.
    hsnCode: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    // PERCENTAGE: gst% of the line value. FLAT: a fixed rupee amount per unit
    // (used for a few specific goods billed at a fixed levy per pack).
    gstMode: {
      type: String,
      enum: ['PERCENTAGE', 'FLAT'],
      default: 'PERCENTAGE',
    },
    // Rupees of tax per unit when gstMode is FLAT.
    flatTaxAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // true  → the listed price already contains GST (tax is extracted from it)
    // false → GST is added on top of the listed price at checkout
    priceIncludesGst: {
      type: Boolean,
      default: false,
    },
    // The seller's default. The split actually charged is decided at checkout by
    // comparing the seller's state with the delivery state (intra-state becomes
    // CGST+SGST, inter-state becomes IGST), so this is only the fallback.
    taxType: {
      type: String,
      enum: ['CGST_SGST', 'IGST'],
      default: 'CGST_SGST',
    },
    // Cess (%) on top of GST, for products that attract it (tobacco, aerated
    // drinks, luxury cars). Zero for almost everything.
    cessPercentage: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  // ── Return policy, set by the seller on each product ──
  returnPolicy: {
    // Whether this product can be returned at all.
    //
    // Defaults to true. This used to default to false, which meant a seller who
    // never scrolled to this toggle shipped a product nobody could return — and
    // since no seller ever did, the entire returns feature was unreachable for
    // every customer. Returnable-by-default matches how marketplaces behave and
    // makes the decision an explicit opt-out.
    //
    // Sellers should switch this OFF for perishables, personal-care and
    // made-to-order items, which is a one-tap change on the product form.
    isReturnable: {
      type: Boolean,
      default: true,
    },
    // Days after DELIVERY during which the customer may raise a return.
    // Falls back to the admin default when not set.
    returnWindowDays: {
      type: Number,
      default: null,
      min: 0,
      max: 90,
    },
    // Shown to the customer on the product page and in the return screen.
    policyNote: {
      type: String,
      trim: true,
      default: '',
      maxlength: 300,
    },
  },
  expiryDate: {
    type: String,
  },
  batchNumber: {
    type: String,
    trim: true,
  },
  brand: {
    type: String,
    trim: true,
  },
  documents: [{
    name: String,
    url: { type: String, get: sanitizeMediaUrl },
    docType: String,
  }],
  sourceProductId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
    default: null,
  },
  supplierId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vendor',
    default: null,
  },
  supplierDetails: {
    storeName: String,
    zeebacId: String,
    phone: String,
    businessType: String,
  },
  purchaseInvoiceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'B2BInvoice',
    default: null,
  },
  cashbackPercentage: {
    type: Number,
    default: 0,
    min: 0,
    max: 100,
  },
  branding: {
    isBranded: { type: Boolean, default: false },
    brandName: String,
    brandCompany: String,
    brandWebsite: String,
    brandDescription: String,
    brandEmail: String,
    brandContact: String,
    brandLogo: { type: String, get: sanitizeMediaUrl },
    cashbackPercentage: Number,
  },
  warehouseLocation: {
    zone: { type: String, default: 'Zone A - FMCG' },
    rack: { type: String, default: 'R-01' },
    shelf: { type: String, default: 'S-01' },
    bin: { type: String, default: 'B-01' },
    binCode: { type: String, trim: true, uppercase: true, default: 'A01-S01-B01' },
  },
  putawayStatus: {
    type: String,
    enum: ['PENDING', 'COMPLETED'],
    default: 'COMPLETED',
  },
  // Kept in step with ProductReview by refreshProductRating; never set by hand.
  ratingAvg: { type: Number, default: 0, min: 0, max: 5 },
  ratingCount: { type: Number, default: 0, min: 0 },
  lastPutawayAt: Date,
  lastPutawayBy: String,
}, { 
  timestamps: true,
  toJSON: { getters: true },
  toObject: { getters: true },
});

/**
 * MRP is the printed maximum retail price: selling above it is not a pricing
 * choice, it is illegal under the Legal Metrology (Packaged Commodities)
 * Rules. Nothing enforced this before, so a product could be listed at ₹250
 * against an MRP of ₹200 and the customer was shown a negative "discount".
 *
 * Implemented as path validators rather than a pre('validate') hook so the
 * rule also fires under validateSync(), which callback-style hooks skip.
 * An unset MRP is allowed and means "same as the selling price".
 */
// Throws rather than returning false: Mongoose uses a thrown validator error's
// message verbatim, while a `message` callback is not bound to the document and
// so cannot name which variant was wrong.
const makeMrpValidator = (describe) =>
  function mrpAtLeastPrice(mrp) {
    const m = Number(mrp);
    const p = Number(this.price);
    if (!Number.isFinite(m) || m <= 0) return true;
    if (!Number.isFinite(p)) return true;
    // Compared in paise so floating-point noise alone (250.00000000000003 vs
    // 250) never rejects a legitimate equal pair.
    if (Math.round(m * 100) >= Math.round(p * 100)) return true;
    throw new Error(`${describe(this)}: MRP ₹${m} is less than the selling price ₹${p}`);
  };

// Mongoose puts a thrown validator error on `props.reason` rather than using
// its message directly, so the message callback reads it back out. That is what
// lets the error name the exact variant instead of "Validator failed for mrp".
const mrpMessage = (props) =>
  props?.reason?.message || 'MRP cannot be less than the selling price';

productVariantSchema.path('mrp').validate({
  validator: makeMrpValidator((doc) => `Variant "${doc.label || 'unnamed'}"`),
  message: mrpMessage,
});

productSchema.path('mrp').validate({
  validator: makeMrpValidator(() => 'Product'),
  message: mrpMessage,
});

// Variants a customer may actually buy right now.
productSchema.methods.activeVariants = function activeVariants() {
  return (this.variants || []).filter((v) => v.isActive !== false);
};

// True when a variant MUST be chosen before this product can go in a basket.
productSchema.methods.requiresVariant = function requiresVariant() {
  return this.activeVariants().length > 0;
};

/** Shared, non-document form of the two helpers above, for lean() results. */
export const activeVariantsOf = (product) =>
  (product?.variants || []).filter((v) => v && v.isActive !== false);

export const productRequiresVariant = (product) => activeVariantsOf(product).length > 0;

/**
 * Resolve the variant a cart line refers to.
 * Matches on id first, then on the exact label, so an older cart that only
 * stored the label still resolves rather than silently falling back to the
 * parent price.
 */
export const findVariant = (product, variantRef) => {
  const variants = activeVariantsOf(product);
  if (!variants.length) return null;
  const ref = String(variantRef ?? '').trim();
  if (!ref) return null;
  return (
    variants.find((v) => String(v._id) === ref) ||
    variants.find((v) => String(v.label).trim().toLowerCase() === ref.toLowerCase()) ||
    null
  );
};

/** The price and stock that actually apply to a line, variant-aware. */
export const effectivePricing = (product, variantRef) => {
  const variant = findVariant(product, variantRef);
  if (variant) {
    return {
      variant,
      variantId: String(variant._id),
      variantLabel: variant.label,
      price: Number(variant.price) || 0,
      mrp: Number(variant.mrp) || Number(variant.price) || 0,
      stock: Number(variant.stock) || 0,
      sku: variant.sku || product.sku || '',
      barcode: variant.barcode || product.barcode || '',
    };
  }
  return {
    variant: null,
    variantId: null,
    variantLabel: '',
    price: Number(product?.price) || 0,
    mrp: Number(product?.mrp) || Number(product?.price) || 0,
    stock: Number(product?.stock) || 0,
    sku: product?.sku || '',
    barcode: product?.barcode || '',
  };
};

const Product = mongoose.model('Product', productSchema);
export default Product;
