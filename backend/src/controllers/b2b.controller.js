import mongoose from 'mongoose';
import Product from '../models/Product.js';
import Vendor from '../models/Vendor.js';
import B2BInvoice from '../models/B2BInvoice.js';
import StockMovement from '../models/StockMovement.js';
import logger from '../utils/logger.js';
import { getIO } from '../socket/index.js';

/** Business types that may sell stock into the supply chain. */
const SUPPLIER_TYPES = ['Manufacturer', 'Wholesaler', 'Distributor', 'manufacturer', 'wholesaler', 'distributor'];

/**
 * Where a buyer's money should go for this seller.
 *
 * B2B payment is merchant-to-merchant: the UPI intent names the supplier's own
 * UPI ID, so funds land with them directly and the platform never holds or
 * settles anything. If the supplier has not set a UPI ID there is no honest
 * payee -- the original invoice path quietly fell back to the platform's own
 * `zeebac@icici`, which would take a buyer's money with no route onward to the
 * supplier. A buyer-initiated order refuses to be created in that state
 * instead.
 */
const resolveSellerPayee = (seller) => {
  const upiId = String(seller?.bankDetails?.upiId || seller?.upiId || '').trim();
  if (!upiId) return null;
  // The UPI ID counts as confirmed only while it still equals the value the
  // supplier verified by OTP; any later edit silently un-verifies it.
  const isVerified = Boolean(
    seller?.bankDetails?.upiVerifiedValue &&
    seller.bankDetails.upiVerifiedValue === seller.bankDetails.upiId
  );
  return { upiId, isVerified };
};

const buildUpiIntent = ({ payeeUpi, payeeName, amount, invoiceNumber }) =>
  `upi://pay?pa=${payeeUpi}`
  + `&pn=${encodeURIComponent(payeeName || 'Zeebac Merchant')}`
  + `&am=${amount.toFixed(2)}&cu=INR&tr=${invoiceNumber}`
  + `&tn=${encodeURIComponent(`B2B Invoice ${invoiceNumber}`)}`;

const makeInvoiceNumber = () => {
  const randomSuffix = Math.floor(100000 + Math.random() * 900000);
  return `INV-B2B-${Date.now().toString().slice(-4)}${randomSuffix.toString().slice(-3)}`;
};

const partyDetails = (v, fallbackType) => ({
  storeName: v.storeName || v.ownerName,
  zeebacId: v.zeebacId,
  phone: v.phone,
  businessType: v.businessType || fallbackType,
  address: v.address?.street || v.address?.fullAddress || '',
  city: v.address?.city || v.city || '',
});

// Helper to emit socket events safely
const safeSocketEmit = (room, event, data) => {
  try {
    const io = getIO();
    if (io) {
      io.to(room).emit(event, data);
    }
  } catch (err) {
    logger.warn(`[B2B Socket] Could not emit ${event}: ${err.message}`);
  }
};

// A total cannot say which option was counted or received.
const soldInOptionsMessage = (product) =>
  `"${product.name}" is sold in options. Update the stock of each option from Inventory.`;

/**
 * 1. Search products by Barcode, Product ID, or Name for Scanner / Cashier Billing / Master Catalogue
 * @route GET /api/b2b/products/search
 */
export const searchB2BProducts = async (req, res) => {
  try {
    const sellerId = req.user?.id;
    const { query, barcode, productId, catalogue, mode } = req.query;

    const isCatalogue = catalogue === 'true' || mode === 'catalogue';
    const filter = { isActive: true };

    if (!isCatalogue && sellerId) {
      filter.vendorId = sellerId;
    }

    if (barcode && barcode.trim()) {
      filter.barcode = barcode.trim();
    } else if (productId && productId.trim()) {
      const p = productId.trim();
      const isObjectId = mongoose.Types.ObjectId.isValid(p);
      if (isObjectId) {
        filter.$or = [{ productId: { $regex: `^${p}$`, $options: 'i' } }, { _id: p }];
      } else {
        filter.productId = { $regex: `^${p}$`, $options: 'i' };
      }
    } else if (query && query.trim()) {
      const q = query.trim();
      const isObjectId = mongoose.Types.ObjectId.isValid(q);

      filter.$or = [
        { productId: { $regex: q, $options: 'i' } },
        { barcode: { $regex: q, $options: 'i' } },
        { name: { $regex: q, $options: 'i' } },
        { brand: { $regex: q, $options: 'i' } },
        { sku: { $regex: q, $options: 'i' } },
      ];
      if (isObjectId) {
        filter.$or.push({ _id: q });
      }
    }

    const queryExec = Product.find(filter)
      .select('name productId barcode mrp wholesalePrice price stock variants unit category image images description brand expiryDate batchNumber cashbackPercentage branding supplierDetails sourceProductId vendorId')
      .limit(50);

    if (isCatalogue) {
      queryExec.populate('vendorId', 'storeName ownerName zeebacId businessType city phone');
    }

    const products = await queryExec.lean();

    return res.status(200).json({
      success: true,
      count: products.length,
      data: products,
    });
  } catch (error) {
    logger.error(`[searchB2BProducts] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error searching products' });
  }
};

/**
 * 2. Search Wholesalers, Distributors & Retailers by Zeebac ID, phone, or store name
 * @route GET /api/b2b/buyers/search
 */
export const searchB2BBuyers = async (req, res) => {
  try {
    const sellerId = req.user?.id;
    const { query, businessType } = req.query;

    const filter = { status: 'Verified' };
    if (sellerId) {
      filter._id = { $ne: sellerId };
    }

    if (businessType && businessType.trim()) {
      filter.businessType = new RegExp(`^${businessType.trim()}$`, 'i');
    }

    if (query && query.trim()) {
      const q = query.trim();
      filter.$or = [
        { zeebacId: { $regex: q, $options: 'i' } },
        { phone: { $regex: q, $options: 'i' } },
        { storeName: { $regex: q, $options: 'i' } },
        { ownerName: { $regex: q, $options: 'i' } },
      ];
    }

    const buyers = await Vendor.find(filter)
      .select('zeebacId storeName ownerName phone email businessType address city')
      .limit(30)
      .lean();

    return res.status(200).json({
      success: true,
      count: buyers.length,
      data: buyers,
    });
  } catch (error) {
    logger.error(`[searchB2BBuyers] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error searching buyers' });
  }
};

/**
 * 2b. Search Manufacturers & Wholesalers for retail merchants looking to buy stock online
 * @route GET /api/b2b/suppliers/search
 */
export const searchB2BSuppliers = async (req, res) => {
  try {
    const merchantId = req.user?.id;
    const { query, businessType } = req.query;

    const filter = {
      status: 'Verified',
      businessType: { $in: ['Manufacturer', 'Wholesaler', 'Distributor', 'manufacturer', 'wholesaler', 'distributor'] },
    };
    if (merchantId) {
      filter._id = { $ne: merchantId };
    }

    if (businessType && businessType.trim() && businessType !== 'all') {
      filter.businessType = new RegExp(`^${businessType.trim()}$`, 'i');
    }

    if (query && query.trim()) {
      const q = query.trim();
      filter.$or = [
        { zeebacId: { $regex: q, $options: 'i' } },
        { phone: { $regex: q, $options: 'i' } },
        { storeName: { $regex: q, $options: 'i' } },
        { ownerName: { $regex: q, $options: 'i' } },
        { category: { $regex: q, $options: 'i' } },
      ];
    }

    const suppliers = await Vendor.find(filter)
      .select('zeebacId storeName ownerName phone email businessType category address city storeLogo bankDetails upiId')
      .limit(40)
      .lean();

    // A supplier with no UPI ID has nowhere to be paid, so a buyer must see
    // that before building a basket they cannot check out. Listed, not hidden:
    // hiding them would leave the buyer wondering where the supplier went, and
    // it is the supplier who needs chasing.
    const data = suppliers.map((v) => {
      const payee = resolveSellerPayee(v);
      const missing = [];
      if (!payee) missing.push('UPI ID');
      const { bankDetails, upiId, ...rest } = v;
      return {
        ...rest,
        canReceivePayment: Boolean(payee),
        upiVerified: Boolean(payee?.isVerified),
        // Never the full UPI ID: a buyer has no need for it until an order
        // exists, and it is the supplier's banking handle.
        missingForTrade: missing,
      };
    });

    return res.status(200).json({
      success: true,
      count: data.length,
      readyCount: data.filter((v) => v.canReceivePayment).length,
      data,
    });
  } catch (error) {
    logger.error(`[searchB2BSuppliers] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error searching suppliers' });
  }
};

/**
 * 3. Create B2B Invoice with Barcode / Scanned Items & Direct UPI Intent
 * @route POST /api/b2b/invoices
 */
export const createB2BInvoice = async (req, res) => {
  try {
    const sellerId = req.user.id;
    const { buyerId, buyerZeebacId, items, paymentMethod = 'UPI_INTENT', notes } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one product item is required' });
    }

    const seller = await Vendor.findById(sellerId);
    if (!seller) {
      return res.status(404).json({ success: false, message: 'Seller not found' });
    }

    let buyer = null;
    if (buyerId) {
      buyer = await Vendor.findById(buyerId);
    } else if (buyerZeebacId) {
      buyer = await Vendor.findOne({ zeebacId: buyerZeebacId.trim().toUpperCase() });
    }

    if (!buyer) {
      return res.status(404).json({ success: false, message: 'Buyer (Wholesaler/Distributor/Retailer) not found' });
    }

    if (String(buyer._id) === String(seller._id)) {
      return res.status(400).json({ success: false, message: 'Seller and Buyer cannot be the same entity' });
    }

    // Verify that the selected account is an eligible buyer
    if (buyer.status !== 'Verified') {
      return res.status(400).json({ success: false, message: 'Selected buyer account is not verified for B2B transactions' });
    }

    // Validate each item and check seller's stock
    const validatedItems = [];
    let subtotal = 0;
    let totalQuantity = 0;

    for (const item of items) {
      const product = await Product.findOne({ _id: item.productId, vendorId: seller._id });
      if (!product) {
        return res.status(404).json({
          success: false,
          message: `Product ${item.name || item.productId} not found in seller inventory`,
        });
      }

      const requestedQty = Number(item.quantity) || 1;
      if (requestedQty <= 0) {
        return res.status(400).json({ success: false, message: `Invalid quantity for ${product.name}` });
      }

      if (product.stock < requestedQty) {
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for "${product.name}". Available: ${product.stock}, Requested: ${requestedQty}`,
        });
      }

      const rate = Number(item.rate !== undefined ? item.rate : (product.wholesalePrice || product.price));
      const lineTotal = Math.round(rate * requestedQty * 100) / 100;

      validatedItems.push({
        productId: product._id,
        productIdString: product.productId || product._id.toString(),
        name: product.name,
        barcode: product.barcode || '',
        image: product.image || '',
        category: product.category || 'General',
        quantity: requestedQty,
        rate,
        mrp: product.mrp || product.price,
        unit: product.unit || 'Pcs',
        totalAmount: lineTotal,
        cashbackPercentage: product.cashbackPercentage || 0,
      });

      subtotal += lineTotal;
      totalQuantity += requestedQty;
    }

    subtotal = Math.round(subtotal * 100) / 100;
    const gstAmount = 0; // Default flat B2B net total
    const totalAmount = subtotal + gstAmount;

    // Generate unique invoice number
    const randomSuffix = Math.floor(100000 + Math.random() * 900000);
    const invoiceNumber = `INV-B2B-${Date.now().toString().slice(-4)}${randomSuffix.toString().slice(-3)}`;

    // Direct UPI Intent URI, payable to this seller and nobody else.
    //
    // This used to fall back to `process.env.MERCHANT_UPI_ID || 'zeebac@icici'`
    // when the seller had no UPI ID, which quietly sent the buyer's money to
    // the platform with no route onward to the merchant who was owed it. B2B
    // payment is merchant-to-merchant, so a missing UPI ID is a blocker, not
    // something to paper over.
    const payee = resolveSellerPayee(seller);
    if (!payee) {
      return res.status(409).json({
        success: false,
        code: 'SELLER_NO_UPI',
        missingForTrade: ['UPI ID'],
        message: 'Add your UPI ID in bank details before raising a B2B invoice — there is nowhere to receive the payment.',
      });
    }
    const upiIntentUri = buildUpiIntent({
      payeeUpi: payee.upiId,
      payeeName: seller.storeName || seller.ownerName,
      amount: totalAmount,
      invoiceNumber,
    });

    const invoice = await B2BInvoice.create({
      invoiceNumber,
      sellerId: seller._id,
      sellerDetails: {
        storeName: seller.storeName || seller.ownerName,
        zeebacId: seller.zeebacId,
        phone: seller.phone,
        businessType: seller.businessType || 'Manufacturer',
        address: seller.address?.street || seller.address || '',
        city: seller.address?.city || seller.city || '',
      },
      buyerId: buyer._id,
      buyerDetails: {
        storeName: buyer.storeName || buyer.ownerName,
        zeebacId: buyer.zeebacId,
        phone: buyer.phone,
        businessType: buyer.businessType || 'Wholesaler',
        address: buyer.address?.street || buyer.address || '',
        city: buyer.address?.city || buyer.city || '',
      },
      items: validatedItems,
      subtotal,
      gstAmount,
      totalAmount,
      totalQuantity,
      paymentMethod,
      paymentStatus: 'PENDING',
      upiDetails: {
        intentUri: upiIntentUri,
      },
      payeeSnapshot: { upiId: payee.upiId, isVerified: payee.isVerified },
      isTransferred: false,
      status: 'ISSUED',
      initiatedBy: 'SELLER',
      notes,
    });

    safeSocketEmit(`vendor:${buyer._id}`, 'b2b:invoice_created', {
      invoiceNumber,
      sellerName: seller.storeName,
      totalAmount,
      totalQuantity,
      invoiceId: invoice._id,
    });

    logger.info(`[B2B] Invoice created: ${invoiceNumber} | Seller: ${seller.zeebacId} -> Buyer: ${buyer.zeebacId} | Total: ₹${totalAmount}`);

    return res.status(201).json({
      success: true,
      message: 'B2B Invoice generated successfully',
      data: {
        invoice,
        upiIntentUri,
      },
    });
  } catch (error) {
    logger.error(`[createB2BInvoice] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message || 'Server error creating B2B invoice' });
  }
};

/**
 * 3b. A retailer orders stock from a supplier's catalogue.
 *
 * The missing half of the B2B flow. Supplier discovery and a shared catalogue
 * already existed, but only `createB2BInvoice` could start a trade and that is
 * seller-initiated (`sellerId = req.user.id`) -- so a retailer could find a
 * manufacturer and browse their stock with no way to buy any of it, and the
 * first order always had to be arranged off the platform.
 *
 * Payment is a direct UPI intent to the supplier. No platform settlement, no
 * escrow, no admin step: the buyer pays the supplier, submits the UTR, and
 * stock moves through the existing verify-and-transfer path.
 *
 * @route POST /api/b2b/purchase-orders
 */
export const createPurchaseOrder = async (req, res) => {
  try {
    const buyerId = req.user.id;
    const { sellerId, sellerZeebacId, items, notes } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Add at least one product to the order' });
    }

    const buyer = await Vendor.findById(buyerId);
    if (!buyer) {
      return res.status(404).json({ success: false, message: 'Your merchant account was not found' });
    }
    if (buyer.status !== 'Verified') {
      return res.status(403).json({
        success: false,
        code: 'BUYER_NOT_VERIFIED',
        message: 'Your account must be verified before you can order stock.',
      });
    }

    let seller = null;
    if (sellerId && mongoose.Types.ObjectId.isValid(sellerId)) {
      seller = await Vendor.findById(sellerId);
    } else if (sellerZeebacId) {
      seller = await Vendor.findOne({ zeebacId: String(sellerZeebacId).trim().toUpperCase() });
    }
    if (!seller) {
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }
    if (String(seller._id) === String(buyer._id)) {
      return res.status(400).json({ success: false, message: 'You cannot order from your own account' });
    }
    if (seller.status !== 'Verified') {
      return res.status(400).json({ success: false, message: 'That supplier is not verified for B2B trade' });
    }
    if (!SUPPLIER_TYPES.includes(String(seller.businessType || ''))) {
      return res.status(400).json({
        success: false,
        code: 'NOT_A_SUPPLIER',
        message: `${seller.storeName || 'That account'} is a retail store, not a supplier. You can only order stock from a manufacturer, wholesaler or distributor.`,
      });
    }

    // Decide the payee before validating the basket: there is no point pricing
    // an order that cannot be paid for.
    const payee = resolveSellerPayee(seller);
    if (!payee) {
      return res.status(409).json({
        success: false,
        code: 'SUPPLIER_NO_UPI',
        message: `${seller.storeName || 'This supplier'} has not added a UPI ID yet, so there is nowhere to send the payment. Ask them to add one in their bank details.`,
      });
    }

    const validatedItems = [];
    let subtotal = 0;
    let totalQuantity = 0;

    for (const item of items) {
      if (!mongoose.Types.ObjectId.isValid(item.productId)) {
        return res.status(400).json({ success: false, message: `Invalid product reference in the order` });
      }
      // Scoped to this seller, so a buyer cannot name someone else's product
      // and have it deducted from this supplier's stock.
      const product = await Product.findOne({ _id: item.productId, vendorId: seller._id });
      if (!product) {
        return res.status(404).json({
          success: false,
          message: `"${item.name || 'A product'}" is not in ${seller.storeName || 'this supplier'}'s catalogue`,
        });
      }
      if (product.isActive === false) {
        return res.status(400).json({ success: false, message: `"${product.name}" is no longer available` });
      }

      const requestedQty = Number(item.quantity) || 0;
      if (!Number.isFinite(requestedQty) || requestedQty <= 0 || !Number.isInteger(requestedQty)) {
        return res.status(400).json({ success: false, message: `Enter a whole quantity for "${product.name}"` });
      }
      if (product.stock < requestedQty) {
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_STOCK',
          message: `${seller.storeName || 'The supplier'} has only ${product.stock} of "${product.name}" left (you asked for ${requestedQty})`,
        });
      }

      // The rate is the supplier's, never the buyer's. createB2BInvoice lets
      // the caller pass `rate` because there the caller IS the seller; here
      // accepting it would let a buyer set their own price.
      const rate = Number(product.wholesalePrice || product.price || 0);
      if (!(rate > 0)) {
        return res.status(400).json({
          success: false,
          message: `"${product.name}" has no wholesale price set, so it cannot be ordered yet`,
        });
      }

      const lineTotal = Math.round(rate * requestedQty * 100) / 100;
      validatedItems.push({
        productId: product._id,
        productIdString: product.productId || product._id.toString(),
        name: product.name,
        barcode: product.barcode || '',
        image: product.image || '',
        category: product.category || 'General',
        quantity: requestedQty,
        rate,
        mrp: product.mrp || product.price,
        unit: product.unit || 'Pcs',
        totalAmount: lineTotal,
        cashbackPercentage: product.cashbackPercentage || 0,
      });
      subtotal += lineTotal;
      totalQuantity += requestedQty;
    }

    subtotal = Math.round(subtotal * 100) / 100;
    const gstAmount = 0;
    const totalAmount = subtotal + gstAmount;

    const invoiceNumber = makeInvoiceNumber();
    const upiIntentUri = buildUpiIntent({
      payeeUpi: payee.upiId,
      payeeName: seller.storeName || seller.ownerName,
      amount: totalAmount,
      invoiceNumber,
    });

    const invoice = await B2BInvoice.create({
      invoiceNumber,
      sellerId: seller._id,
      sellerDetails: partyDetails(seller, 'Manufacturer'),
      buyerId: buyer._id,
      buyerDetails: partyDetails(buyer, 'Retailer'),
      items: validatedItems,
      subtotal,
      gstAmount,
      totalAmount,
      totalQuantity,
      paymentMethod: 'UPI_INTENT',
      paymentStatus: 'PENDING',
      upiDetails: { intentUri: upiIntentUri },
      payeeSnapshot: { upiId: payee.upiId, isVerified: payee.isVerified },
      isTransferred: false,
      status: 'ISSUED',
      initiatedBy: 'BUYER',
      notes,
    });

    // The supplier is the one who has to part with stock, so they hear about
    // it immediately rather than discovering it in a list later.
    safeSocketEmit(`vendor:${seller._id}`, 'b2b:purchase_order_received', {
      invoiceId: invoice._id,
      invoiceNumber,
      buyerName: buyer.storeName || buyer.ownerName,
      buyerZeebacId: buyer.zeebacId,
      totalAmount,
      totalQuantity,
    });

    logger.info(`[B2B] Purchase order ${invoiceNumber} | Buyer: ${buyer.zeebacId} -> Seller: ${seller.zeebacId} | Total: Rs.${totalAmount}`);

    return res.status(201).json({
      success: true,
      message: 'Purchase order created. Pay the supplier by UPI to confirm it.',
      data: {
        invoice,
        upiIntentUri,
        payee: {
          upiId: payee.upiId,
          name: seller.storeName || seller.ownerName,
          // Surfaced so the app can caution the buyer: an unverified UPI ID is
          // one the supplier never confirmed by OTP.
          isVerified: payee.isVerified,
        },
      },
    });
  } catch (error) {
    logger.error(`[createPurchaseOrder] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message || 'Server error creating the purchase order' });
  }
};

/**
 * 4. Verify Payment & Automatically Transfer Products & Stock through Supply Chain
 *    - Manufacturer -> Wholesaler -> Distributor -> Retailer
 *    - Guarantees IDEMPOTENCY: Repeated calls will NOT double-transfer stock!
 * @route POST /api/b2b/invoices/:id/verify-and-transfer
 */
export const verifyAndTransferB2BStock = async (req, res) => {
  try {
    const { id } = req.params;
    const { paymentMethod = 'UPI_INTENT', utr, cashConfirmed, confirmedBy, notes } = req.body;

    const invoice = await B2BInvoice.findById(id);
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'B2B Invoice not found' });
    }

    // ── AUTHORIZATION ──
    // This route moves stock between inventories and marks money as received,
    // and it had no caller check at all: any logged-in vendor could pass any
    // invoice id and transfer two other merchants' stock. Only the two parties
    // on the invoice -- or an admin -- may settle it.
    const callerId = String(req.user?.id || '');
    const callerRole = String(req.user?.role || '');
    const isParty = callerId === String(invoice.sellerId) || callerId === String(invoice.buyerId);
    const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';
    if (!isParty && !isAdmin) {
      logger.warn(`[B2B Transfer] Blocked: ${callerId} is not a party to invoice ${invoice.invoiceNumber}`);
      return res.status(403).json({
        success: false,
        code: 'NOT_INVOICE_PARTY',
        message: 'Only the buyer or the seller on this invoice can settle it.',
      });
    }

    // ── IDEMPOTENCY GUARD ──
    // If invoice is already transferred, return existing state without duplicate stock movement!
    if (invoice.isTransferred) {
      logger.warn(`[B2B Transfer] Idempotency catch: Invoice ${invoice.invoiceNumber} has already been transferred.`);
      return res.status(200).json({
        success: true,
        alreadyTransferred: true,
        message: 'Payment verified and stock has already been transferred for this invoice.',
        data: { invoice },
      });
    }

    let paymentReference = '';

    // ── PAYMENT VERIFICATION ──
    if (paymentMethod === 'UPI_INTENT') {
      if (!utr || !/^\d{12}$/.test(String(utr).trim())) {
        return res.status(400).json({ success: false, message: 'Please provide a valid 12-digit UPI UTR number' });
      }

      const cleanUtr = String(utr).trim();
      const existingUtr = await B2BInvoice.findOne({
        _id: { $ne: invoice._id },
        'upiDetails.utr': cleanUtr,
        paymentStatus: 'PAID',
      });

      if (existingUtr) {
        return res.status(400).json({
          success: false,
          message: `This UPI UTR (${cleanUtr}) has already been used for invoice ${existingUtr.invoiceNumber}`,
        });
      }

      paymentReference = cleanUtr;
      invoice.upiDetails = {
        ...invoice.upiDetails,
        utr: cleanUtr,
        paidAt: new Date(),
      };
    } else if (paymentMethod === 'CASH') {
      if (!cashConfirmed) {
        return res.status(400).json({ success: false, message: 'Authorized cash-received confirmation is required' });
      }

      const authorizer = confirmedBy || req.user?.storeName || req.user?.name || 'Authorized Merchant';
      paymentReference = `CASH_AUTH_${Date.now()}`;
      invoice.cashDetails = {
        receivedBy: authorizer,
        confirmedAt: new Date(),
        notes: notes || 'Cash received and authorized by seller at counter',
      };
    }

    const seller = await Vendor.findById(invoice.sellerId);
    const buyer = await Vendor.findById(invoice.buyerId);

    if (!seller || !buyer) {
      return res.status(404).json({ success: false, message: 'Seller or Buyer vendor record not found' });
    }

    // ── ATOMIC STOCK DEDUCTION & MULTI-TIER BUYER INVENTORY TRANSFER ──
    const transferAuditEntries = [];

    for (const item of invoice.items) {
      // 1. Decrement Seller's stock atomically
      const sellerProduct = await Product.findOneAndUpdate(
        {
          _id: item.productId,
          vendorId: seller._id,
          stock: { $gte: item.quantity },
        },
        { $inc: { stock: -item.quantity } },
        { returnDocument: 'after' }
      );

      if (!sellerProduct) {
        return res.status(400).json({
          success: false,
          message: `Transfer failed: Insufficient stock for ${item.name} in seller inventory`,
        });
      }

      const sellerStockAfter = sellerProduct.stock;
      const sellerStockBefore = sellerStockAfter + item.quantity;

      // Maintain root master product reference across multi-tier supply chain!
      const rootSourceId = sellerProduct.sourceProductId || sellerProduct._id;
      const masterProductId = sellerProduct.productId || ('ZBP-' + Math.floor(100000 + Math.random() * 900000));

      // 2. Check if product already exists in Buyer's inventory
      const buyerQuery = {
        vendorId: buyer._id,
        $or: [
          { sourceProductId: rootSourceId },
          { _id: rootSourceId },
        ],
      };
      if (sellerProduct.barcode) {
        buyerQuery.$or.push({ barcode: sellerProduct.barcode });
      }
      if (masterProductId) {
        buyerQuery.$or.push({ productId: masterProductId });
      }

      let buyerProduct = await Product.findOne(buyerQuery);
      let buyerStockBefore = 0;
      let buyerStockAfter = 0;

      if (buyerProduct) {
        // Product already exists in Buyer's inventory -> Increment stock!
        buyerStockBefore = buyerProduct.stock || 0;
        buyerProduct = await Product.findByIdAndUpdate(
          buyerProduct._id,
          {
            $inc: { stock: item.quantity },
            isActive: true,
            purchaseInvoiceId: invoice._id,
            productId: buyerProduct.productId || masterProductId,
            barcode: buyerProduct.barcode || sellerProduct.barcode,
            sourceProductId: buyerProduct.sourceProductId || rootSourceId,
          },
          { returnDocument: 'after' }
        );
        buyerStockAfter = buyerProduct.stock;
      } else {
        // Product does NOT exist yet -> Automatically clone product for Buyer with locked cashback %
        buyerStockBefore = 0;
        buyerStockAfter = item.quantity;

        buyerProduct = await Product.create({
          vendorId: buyer._id,
          productId: masterProductId,
          name: sellerProduct.name,
          price: sellerProduct.price || sellerProduct.mrp,
          discountPrice: sellerProduct.discountPrice,
          category: sellerProduct.category,
          sku: sellerProduct.sku,
          barcode: sellerProduct.barcode || item.barcode || '',
          mrp: sellerProduct.mrp || item.mrp || sellerProduct.price,
          wholesalePrice: sellerProduct.wholesalePrice || item.rate,
          unit: sellerProduct.unit || item.unit || 'Pcs',
          gst: sellerProduct.gst || 0,
          expiryDate: sellerProduct.expiryDate,
          batchNumber: sellerProduct.batchNumber || '',
          brand: sellerProduct.brand,
          description: sellerProduct.description,
          image: sellerProduct.image,
          images: sellerProduct.images && sellerProduct.images.length > 0 ? sellerProduct.images : (sellerProduct.image ? [sellerProduct.image] : []),
          stock: item.quantity,
          isActive: true,
          // LOCKED: Manufacturer cashback percentage is preserved and cannot be altered
          cashbackPercentage: sellerProduct.cashbackPercentage || 0,
          branding: sellerProduct.branding,
          sourceProductId: rootSourceId,
          supplierId: seller._id,
          supplierDetails: {
            storeName: seller.storeName || seller.ownerName,
            zeebacId: seller.zeebacId,
            phone: seller.phone,
            businessType: seller.businessType || 'Supplier',
          },
          purchaseInvoiceId: invoice._id,
        });
      }

      // Unique movement IDs for audit ledger
      const movementIdOut = `SMV-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const movementIdIn = `SMV-${Date.now() + 1}-${Math.floor(1000 + Math.random() * 9000)}`;

      // Record Seller OUT movement
      await StockMovement.create({
        movementId: movementIdOut,
        vendorId: seller._id,
        productId: sellerProduct._id,
        productIdString: masterProductId,
        barcode: sellerProduct.barcode || '',
        productName: sellerProduct.name,
        movementType: 'OUT',
        quantity: item.quantity,
        previousStock: sellerStockBefore,
        newStock: sellerStockAfter,
        beforeSellerStock: sellerStockBefore,
        afterSellerStock: sellerStockAfter,
        beforeBuyerStock: buyerStockBefore,
        afterBuyerStock: buyerStockAfter,
        sourceMerchantId: seller._id,
        destinationMerchantId: buyer._id,
        sourceZeebacId: seller.zeebacId,
        destinationZeebacId: buyer.zeebacId,
        invoiceNumber: invoice.invoiceNumber,
        paymentReference,
        transactionStatus: 'COMPLETED',
        reason: 'B2B_SALE',
        referenceId: invoice._id,
        referenceType: 'B2BInvoice',
        notes: `Sold to ${buyer.businessType || 'Buyer'} ${buyer.storeName} (${buyer.zeebacId})`,
      });

      // Record Buyer IN movement
      await StockMovement.create({
        movementId: movementIdIn,
        vendorId: buyer._id,
        productId: buyerProduct._id,
        productIdString: masterProductId,
        barcode: buyerProduct.barcode || '',
        productName: buyerProduct.name,
        movementType: 'IN',
        quantity: item.quantity,
        previousStock: buyerStockBefore,
        newStock: buyerStockAfter,
        beforeSellerStock: sellerStockBefore,
        afterSellerStock: sellerStockAfter,
        beforeBuyerStock: buyerStockBefore,
        afterBuyerStock: buyerStockAfter,
        sourceMerchantId: seller._id,
        destinationMerchantId: buyer._id,
        sourceZeebacId: seller.zeebacId,
        destinationZeebacId: buyer.zeebacId,
        invoiceNumber: invoice.invoiceNumber,
        paymentReference,
        transactionStatus: 'COMPLETED',
        reason: 'B2B_PURCHASE',
        referenceId: invoice._id,
        referenceType: 'B2BInvoice',
        notes: `Purchased from ${seller.businessType || 'Seller'} ${seller.storeName} (${seller.zeebacId})`,
      });

      transferAuditEntries.push({
        productId: sellerProduct._id,
        productIdString: masterProductId,
        barcode: sellerProduct.barcode || '',
        name: sellerProduct.name,
        quantity: item.quantity,
        sellerStockBefore,
        sellerStockAfter,
        buyerStockBefore,
        buyerStockAfter,
        buyerProductId: buyerProduct._id,
        transferredAt: new Date(),
      });
    }

    // 3. Mark Invoice as PAID and TRANSFERRED
    invoice.paymentStatus = 'PAID';
    invoice.paymentMethod = paymentMethod;
    invoice.isTransferred = true;
    invoice.transferredAt = new Date();
    invoice.status = 'COMPLETED';
    invoice.transferAudit = transferAuditEntries;
    await invoice.save();

    // 4. Real-time Socket Events
    safeSocketEmit(`vendor:${buyer._id}`, 'b2b:inventory_received', {
      invoiceNumber: invoice.invoiceNumber,
      sellerName: seller.storeName,
      itemsCount: invoice.items.length,
      totalQuantity: invoice.totalQuantity,
      transferredAt: invoice.transferredAt,
    });

    safeSocketEmit(`vendor:${seller._id}`, 'b2b:payment_received', {
      invoiceNumber: invoice.invoiceNumber,
      buyerName: buyer.storeName,
      amount: invoice.totalAmount,
    });

    logger.info(`[B2B Transfer] SUCCESS: Invoice ${invoice.invoiceNumber} | Transferred ${invoice.totalQuantity} items from ${seller.zeebacId} to ${buyer.zeebacId}`);

    return res.status(200).json({
      success: true,
      message: `Payment verified and inventory successfully transferred to ${buyer.businessType || 'Buyer'}`,
      data: {
        invoice,
        transferAudit: transferAuditEntries,
      },
    });
  } catch (error) {
    logger.error(`[verifyAndTransferB2BStock] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: error.message || 'Server error verifying B2B transfer' });
  }
};

/**
 * 5. Get Invoices Issued by Seller (Sales)
 * @route GET /api/b2b/invoices/seller
 */
export const getSellerInvoices = async (req, res) => {
  try {
    const sellerId = req.user.id;
    const { status, paymentStatus, page = 1, limit = 20 } = req.query;

    const filter = { sellerId };
    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;

    const skip = (Number(page) - 1) * Number(limit);
    const [invoices, total] = await Promise.all([
      B2BInvoice.find(filter).sort({ createdAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      B2BInvoice.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: invoices,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    logger.error(`[getSellerInvoices] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching seller invoices' });
  }
};

/**
 * 6. Get Invoices Received by Buyer (Purchases)
 * @route GET /api/b2b/invoices/buyer
 */

/**
 * 6b. Get Products Previously Purchased by Merchant/Buyer for 1-Click Re-Purchase
 * @route GET /api/b2b/repurchase-products
 */
export const getRepurchaseProducts = async (req, res) => {
  try {
    const buyerId = req.user.id;

    // 1. Fetch B2B invoices where this vendor was the buyer
    const invoices = await B2BInvoice.find({ buyerId }).sort({ createdAt: -1 }).lean();

    // 2. Fetch inventory products that originated from an upstream supplier
    const inventoryProducts = await Product.find({
      vendorId: buyerId,
      $or: [
        { supplierId: { $ne: null } },
        { sourceProductId: { $ne: null } },
        { purchaseInvoiceId: { $ne: null } }
      ]
    }).lean();

    // 3. Aggregate unique products previously purchased
    const productMap = new Map();

    // From historical B2B invoices
    for (const inv of invoices) {
      const seller = inv.sellerDetails || {};
      for (const item of (inv.items || [])) {
        const key = item.productIdString || (item.productId ? String(item.productId) : item.name.toLowerCase().trim());
        if (!productMap.has(key)) {
          productMap.set(key, {
            key,
            productId: item.productId,
            productIdString: item.productIdString || '',
            name: item.name,
            barcode: item.barcode || '',
            image: item.image || '',
            category: item.category || 'General',
            unit: item.unit || 'Pcs',
            lastPurchasedRate: item.rate,
            mrp: item.mrp || item.rate,
            supplierId: inv.sellerId,
            supplierDetails: {
              storeName: seller.storeName || 'Verified Supplier',
              zeebacId: seller.zeebacId || '',
              phone: seller.phone || '',
              businessType: seller.businessType || 'Wholesaler / Manufacturer',
              city: seller.city || ''
            },
            lastPurchasedAt: inv.createdAt,
            lastInvoiceNumber: inv.invoiceNumber,
            currentStock: 0,
            totalTimesPurchased: 1
          });
        } else {
          const existing = productMap.get(key);
          existing.totalTimesPurchased = (existing.totalTimesPurchased || 1) + 1;
        }
      }
    }

    // From current inventory products with supplier info
    for (const p of inventoryProducts) {
      const key = p.productId || (p.sourceProductId ? String(p.sourceProductId) : p.name.toLowerCase().trim());
      if (productMap.has(key)) {
        const existing = productMap.get(key);
        existing.currentStock = p.stock || 0;
        existing.inventoryProductId = p._id;
        if (!existing.supplierDetails?.zeebacId && p.supplierDetails?.zeebacId) {
          existing.supplierDetails = p.supplierDetails;
        }
      } else {
        productMap.set(key, {
          key,
          productId: p.sourceProductId || p._id,
          productIdString: p.productId || '',
          name: p.name,
          barcode: p.barcode || '',
          image: p.image || '',
          category: p.category || 'General',
          unit: p.unit || 'Pcs',
          lastPurchasedRate: p.wholesalePrice || p.price,
          mrp: p.mrp || p.price,
          supplierId: p.supplierId,
          supplierDetails: p.supplierDetails || {
            storeName: 'Verified Supplier',
            zeebacId: '',
            phone: '',
            businessType: 'Wholesaler / Manufacturer'
          },
          lastPurchasedAt: p.createdAt,
          lastInvoiceNumber: '',
          currentStock: p.stock || 0,
          inventoryProductId: p._id,
          totalTimesPurchased: 1
        });
      }
    }

    const repurchaseList = Array.from(productMap.values()).sort(
      (a, b) => new Date(b.lastPurchasedAt || 0) - new Date(a.lastPurchasedAt || 0)
    );

    return res.status(200).json({
      success: true,
      count: repurchaseList.length,
      data: repurchaseList
    });
  } catch (error) {
    logger.error(`[getRepurchaseProducts] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching repurchase products' });
  }
};

export const getBuyerInvoices = async (req, res) => {
  try {
    const buyerId = req.user.id;
    const { status, paymentStatus, page = 1, limit = 20 } = req.query;

    const filter = { buyerId };
    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;

    const skip = (Number(page) - 1) * Number(limit);
    const [invoices, total] = await Promise.all([
      B2BInvoice.find(filter).sort({ createdAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      B2BInvoice.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: invoices,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    logger.error(`[getBuyerInvoices] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching buyer invoices' });
  }
};

/**
 * 7. Get Single B2B Invoice by ID
 * @route GET /api/b2b/invoices/:id
 */
export const getB2BInvoiceById = async (req, res) => {
  try {
    const { id } = req.params;
    const invoice = await B2BInvoice.findById(id).lean();
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'B2B Invoice not found' });
    }

    return res.status(200).json({
      success: true,
      data: invoice,
    });
  } catch (error) {
    logger.error(`[getB2BInvoiceById] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching invoice' });
  }
};

/**
 * 8. Stock Movement History / Audit Ledger
 * @route GET /api/b2b/stock-ledger
 */

/**
 * 8b. Record Stock Putaway (Inward Receiving)
 * @route POST /api/b2b/putaway
 */
export const recordStockPutaway = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const { productId, quantity, batchNumber, expiryDate, locationRack, notes, sourceSupplier } = req.body;

    if (!productId) {
      return res.status(400).json({ success: false, message: 'Product is required for putaway' });
    }

    const qtyNumber = Number(quantity);
    if (!qtyNumber || qtyNumber <= 0) {
      return res.status(400).json({ success: false, message: 'Valid inward quantity is required' });
    }

    const product = await Product.findOne({ _id: productId, vendorId });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found in your inventory' });
    }

    if (product.variants?.length) return res.status(400).json({ success: false, message: soldInOptionsMessage(product) });

    const previousStock = Number(product.stock) || 0;
    const newStock = previousStock + qtyNumber;

    product.stock = newStock;
    if (batchNumber && String(batchNumber).trim()) {
      product.batchNumber = String(batchNumber).trim();
    }
    if (expiryDate) {
      product.expiryDate = expiryDate;
    }
    await product.save();

    const movementId = `SMV-PUTAWAY-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const movement = await StockMovement.create({
      movementId,
      vendorId,
      productId: product._id,
      productIdString: product.productId || '',
      barcode: product.barcode || '',
      productName: product.name,
      movementType: 'IN',
      quantity: qtyNumber,
      previousStock,
      newStock,
      beforeBuyerStock: previousStock,
      afterBuyerStock: newStock,
      sourceZeebacId: sourceSupplier || 'Putaway Inward',
      destinationZeebacId: req.user.zeebacId || '',
      reason: 'INITIAL_IMPORT',
      referenceType: 'Manual',
      notes: `Stock Putaway ${locationRack ? `[Rack: ${locationRack}] ` : ''}${batchNumber ? `[Batch: ${batchNumber}] ` : ''}${notes || ''}`.trim(),
    });

    logger.info(`[recordStockPutaway] Vendor ${vendorId} completed putaway for ${product.name}: +${qtyNumber} (Stock: ${previousStock} -> ${newStock})`);

    return res.status(201).json({
      success: true,
      message: `Putaway recorded! +${qtyNumber} ${product.unit || 'Pcs'} added to stock.`,
      data: {
        product,
        movement,
      },
    });
  } catch (error) {
    logger.error(`[recordStockPutaway] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error recording putaway' });
  }
};

/**
 * 8c. Record Stock Audit (Physical Reconciliation & Discrepancy Adjustment)
 * @route POST /api/b2b/audit
 */
export const recordStockAudit = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const { productId, countedStock, auditReason, notes } = req.body;

    if (!productId) {
      return res.status(400).json({ success: false, message: 'Product is required for audit' });
    }

    if (countedStock === undefined || countedStock === null || countedStock === '') {
      return res.status(400).json({ success: false, message: 'Physical counted stock is required' });
    }

    const physicalStock = Math.max(0, Number(countedStock));
    const product = await Product.findOne({ _id: productId, vendorId });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found in your inventory' });
    }

    if (product.variants?.length) return res.status(400).json({ success: false, message: soldInOptionsMessage(product) });

    const previousStock = Number(product.stock) || 0;
    const variance = physicalStock - previousStock;

    product.stock = physicalStock;
    await product.save();

    const movementId = `SMV-AUDIT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const movement = await StockMovement.create({
      movementId,
      vendorId,
      productId: product._id,
      productIdString: product.productId || '',
      barcode: product.barcode || '',
      productName: product.name,
      movementType: variance >= 0 ? 'IN' : 'OUT',
      quantity: Math.abs(variance),
      previousStock,
      newStock: physicalStock,
      beforeBuyerStock: previousStock,
      afterBuyerStock: physicalStock,
      reason: 'MANUAL_ADJUSTMENT',
      referenceType: 'Manual',
      notes: `Audit Adjustment [${auditReason || 'Physical Reconciliation'}]: Variance ${variance >= 0 ? '+' : ''}${variance} ${product.unit || 'Pcs'}. ${notes || ''}`.trim(),
    });

    logger.info(`[recordStockAudit] Vendor ${vendorId} audited ${product.name}: ${previousStock} -> ${physicalStock} (Variance: ${variance})`);

    return res.status(200).json({
      success: true,
      message: `Stock audit saved! Stock updated to ${physicalStock} ${product.unit || 'Pcs'} (Variance: ${variance >= 0 ? '+' : ''}${variance})`,
      data: {
        product,
        movement,
        variance,
      },
    });
  } catch (error) {
    logger.error(`[recordStockAudit] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error recording stock audit' });
  }
};

export const getStockLedger = async (req, res) => {
  try {
    const vendorId = req.user.id;
    const { productId, barcode, movementType, page = 1, limit = 30 } = req.query;

    const filter = { vendorId };
    if (productId) filter.productId = productId;
    if (barcode) filter.barcode = barcode;
    if (movementType) filter.movementType = movementType;

    const skip = (Number(page) - 1) * Number(limit);
    const [movements, total] = await Promise.all([
      StockMovement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      StockMovement.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: movements,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    logger.error(`[getStockLedger] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching stock ledger' });
  }
};

/**
 * 9. Manufacturer Dashboard Stats
 * @route GET /api/b2b/dashboard-stats
 */
export const getManufacturerDashboardStats = async (req, res) => {
  try {
    const vendorId = req.user.id;

    const [totalProducts, activeProducts, stockAggregation, salesAggregation] = await Promise.all([
      Product.countDocuments({ vendorId }),
      Product.countDocuments({ vendorId, isActive: true }),
      Product.aggregate([
        { $match: { vendorId: new mongoose.Types.ObjectId(vendorId) } },
        { $group: { _id: null, totalUnits: { $sum: '$stock' } } },
      ]),
      B2BInvoice.aggregate([
        { $match: { sellerId: new mongoose.Types.ObjectId(vendorId), isTransferred: true } },
        {
          $group: {
            _id: null,
            totalSalesVolume: { $sum: '$totalAmount' },
            totalUnitsSold: { $sum: '$totalQuantity' },
            totalInvoicesCount: { $sum: 1 },
          },
        },
      ]),
    ]);

    const totalStockUnits = stockAggregation[0]?.totalUnits || 0;
    const totalSalesVolume = salesAggregation[0]?.totalSalesVolume || 0;
    const totalUnitsSold = salesAggregation[0]?.totalUnitsSold || 0;
    const totalInvoicesCount = salesAggregation[0]?.totalInvoicesCount || 0;

    return res.status(200).json({
      success: true,
      data: {
        totalProducts,
        activeProducts,
        totalStockUnits,
        totalSalesVolume,
        totalUnitsSold,
        totalInvoicesCount,
      },
    });
  } catch (error) {
    logger.error(`[getManufacturerDashboardStats] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching dashboard stats' });
  }
};

/**
 * 10. Admin: Get all B2B Invoices with rich filters
 * @route GET /api/b2b/admin/invoices
 */
export const getAdminB2BInvoices = async (req, res) => {
  try {
    const { 
      sellerId, buyerId, invoiceNumber, paymentStatus, status, paymentMethod,
      startDate, endDate, page = 1, limit = 20 
    } = req.query;

    const filter = {};
    if (sellerId) filter.sellerId = sellerId;
    if (buyerId) filter.buyerId = buyerId;
    if (invoiceNumber) filter.invoiceNumber = { $regex: invoiceNumber.trim(), $options: 'i' };
    if (paymentStatus) filter.paymentStatus = paymentStatus;
    if (status) filter.status = status;
    if (paymentMethod) filter.paymentMethod = paymentMethod;

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [invoices, total] = await Promise.all([
      B2BInvoice.find(filter)
        .populate('sellerId', 'storeName ownerName zeebacId businessType')
        .populate('buyerId', 'storeName ownerName zeebacId businessType')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      B2BInvoice.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: invoices,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    logger.error(`[getAdminB2BInvoices] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching B2B invoices' });
  }
};

/**
 * 11. Admin: Complete Stock Movement Audit Ledger
 * @route GET /api/b2b/admin/stock-ledger
 */
export const getAdminStockLedger = async (req, res) => {
  try {
    const { 
      merchantId, productIdString, barcode, movementType, reason,
      startDate, endDate, page = 1, limit = 30 
    } = req.query;

    const filter = {};
    if (merchantId) {
      filter.$or = [{ vendorId: merchantId }, { sourceMerchantId: merchantId }, { destinationMerchantId: merchantId }];
    }
    if (productIdString) filter.productIdString = { $regex: productIdString.trim(), $options: 'i' };
    if (barcode) filter.barcode = barcode.trim();
    if (movementType) filter.movementType = movementType;
    if (reason) filter.reason = reason;

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [movements, total] = await Promise.all([
      StockMovement.find(filter)
        .populate('vendorId', 'storeName zeebacId businessType')
        .populate('sourceMerchantId', 'storeName zeebacId businessType')
        .populate('destinationMerchantId', 'storeName zeebacId businessType')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      StockMovement.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: movements,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    logger.error(`[getAdminStockLedger] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching stock ledger' });
  }
};

/**
 * 12. Admin: Master Product Catalogue Supply Chain Ownership View
 * @route GET /api/b2b/admin/catalogue-ownership
 */
export const getAdminSupplyChainCatalogue = async (req, res) => {
  try {
    const { search, page = 1, limit = 20 } = req.query;

    // Master products are root listings (sourceProductId == null)
    const filter = { sourceProductId: null };
    if (search && search.trim()) {
      const q = search.trim();
      filter.$or = [
        { name: { $regex: q, $options: 'i' } },
        { productId: { $regex: q, $options: 'i' } },
        { barcode: { $regex: q, $options: 'i' } },
        { brand: { $regex: q, $options: 'i' } },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [masterProducts, total] = await Promise.all([
      Product.find(filter)
        .populate('vendorId', 'storeName ownerName zeebacId businessType phone city')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      Product.countDocuments(filter),
    ]);

    // For each master product, aggregate all derivative holdings across the supply chain
    const enrichedCatalogue = await Promise.all(
      masterProducts.map(async (master) => {
        const derivatives = await Product.find({
          sourceProductId: master._id,
        })
          .populate('vendorId', 'storeName ownerName zeebacId businessType city phone')
          .select('vendorId stock price wholesalePrice isActive updatedAt')
          .lean();

        // Calculate total stock in circulation across all tiers
        const rootStock = master.stock || 0;
        const downstreamStock = derivatives.reduce((acc, d) => acc + (d.stock || 0), 0);
        const totalStockInCirculation = rootStock + downstreamStock;

        // Breakdown by tier
        const holdings = [
          {
            tier: master.vendorId?.businessType || 'Manufacturer',
            vendor: master.vendorId,
            stock: rootStock,
            isRoot: true,
          },
          ...derivatives.map((d) => ({
            tier: d.vendorId?.businessType || 'Merchant',
            vendor: d.vendorId,
            stock: d.stock || 0,
            isRoot: false,
            updatedAt: d.updatedAt,
          })),
        ];

        return {
          ...master,
          totalStockInCirculation,
          downstreamHoldersCount: derivatives.length,
          holdings,
        };
      })
    );

    return res.status(200).json({
      success: true,
      data: enrichedCatalogue,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    logger.error(`[getAdminSupplyChainCatalogue] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error fetching supply chain catalogue' });
  }
};
