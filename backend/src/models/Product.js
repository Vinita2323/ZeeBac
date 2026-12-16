import mongoose from 'mongoose';
import { sanitizeMediaUrl } from '../utils/urlSanitizer.util.js';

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
  lastPutawayAt: Date,
  lastPutawayBy: String,
}, { 
  timestamps: true,
  toJSON: { getters: true },
  toObject: { getters: true },
});

const Product = mongoose.model('Product', productSchema);
export default Product;
