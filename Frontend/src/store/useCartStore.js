import { create } from 'zustand';

const CART_STORAGE_KEY = 'zeebac_customer_cart';

/**
 * A cart line is identified by product AND variant, not by product alone.
 *
 * Two different options of the same product (500 g and 1 kg) are two separate
 * lines at two different prices. Keying on the product id alone merged them,
 * which would have charged whichever price happened to be stored first.
 */
export const cartLineKey = (productId, variantId) =>
  variantId ? `${String(productId)}::${String(variantId)}` : String(productId);

const keyOfItem = (item) => cartLineKey(item._id || item.id, item.variantId);

/** Variants a customer may actually choose right now. */
export const activeVariantsOf = (product) =>
  (product?.variants || []).filter((v) => v && v.isActive !== false);

/** True when this product cannot go in a basket until an option is chosen. */
export const requiresVariant = (product) => activeVariantsOf(product).length > 0;

export const useCartStore = create((set, get) => ({
  vendor: null, // Active vendor for the cart
  items: [], // [{ _id, id, name, price, originalPrice, cashbackPercentage, image, quantity, category }]
  fulfillmentType: 'delivery', // 'delivery' | 'pickup'
  deliveryAddress: '',
  orderNotes: '',

  // Initialize cart from localStorage
  initCart: () => {
    try {
      const stored = localStorage.getItem(CART_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed?.items)) {
          set({
            items: parsed.items,
            vendor: parsed.vendor || null,
            fulfillmentType: parsed.fulfillmentType || 'delivery',
            deliveryAddress: parsed.deliveryAddress || '',
          });
        }
      }
    } catch (e) {
      console.warn('Failed to parse cart storage', e);
    }
  },

  // Set active vendor
  setVendor: (vendor) => {
    set({ vendor });
    const current = get();
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      items: current.items,
      vendor,
      fulfillmentType: current.fulfillmentType,
      deliveryAddress: current.deliveryAddress
    }));
  },

  /**
   * Add a product to the cart.
   *
   * @param {object} product
   * @param {object} vendor
   * @param {object} [variant] The option the customer chose. REQUIRED when the
   *        product has active variants — without it the line would have no
   *        price the customer actually agreed to, so the call is refused.
   * @returns {{ok: boolean, error?: string}} so the caller can prompt instead
   *          of silently doing nothing.
   */
  addItem: (product, vendor, variant = null) => {
    const currentVendor = get().vendor;
    let items = [...get().items];

    const options = activeVariantsOf(product);
    // An option already on the line (re-add from the cart or a +1 tap) is
    // resolved back to the catalogue row so a stale stored price is never
    // trusted — the price always comes from the product we were just handed.
    const chosen = variant
      ? options.find(
          (v) =>
            String(v._id) === String(variant._id ?? variant.variantId ?? variant) ||
            String(v.label).toLowerCase() === String(variant.label ?? variant).toLowerCase()
        ) || null
      : null;

    if (options.length > 0 && !chosen) {
      return {
        ok: false,
        error: `Please choose an option for "${product.name}" before adding it to your basket.`,
      };
    }
    if (chosen && Number(chosen.stock) <= 0) {
      return { ok: false, error: `"${product.name} — ${chosen.label}" is out of stock.` };
    }
    // A product without options: its own stock decides. Only when the caller
    // knows it, so a line with no stock figure is left for checkout to check.
    const hasStockFigure = product.stock !== undefined && product.stock !== null && product.stock !== '';
    if (!chosen && options.length === 0 && (product.isActive === false || (hasStockFigure && Number(product.stock) <= 0))) {
      return { ok: false, error: `"${product.name}" is out of stock.` };
    }

    // If switching to a new vendor and cart has items from another vendor, reset items
    if (currentVendor && vendor && String(currentVendor._id || currentVendor.zeebacId) !== String(vendor._id || vendor.zeebacId) && items.length > 0) {
      items = [];
    }

    const productId = String(product._id || product.id || product.name);
    const variantId = chosen ? String(chosen._id) : null;
    const lineKey = cartLineKey(productId, variantId);
    const existingIndex = items.findIndex((item) => keyOfItem(item) === lineKey);

    // The price the customer is charged comes from the chosen option, never
    // from the parent product — that is what keeps the basket, the order and
    // the bill in agreement.
    const unitPrice = chosen ? Number(chosen.price) || 0 : Number(product.price) || 0;
    const unitMrp = chosen
      ? Number(chosen.mrp) || unitPrice
      : Number(product.mrp) || 0;
    const availableStock = chosen ? Number(chosen.stock) || 0 : Number(product.stock) || 0;

    const rawCashback = product.cashbackPercentage ?? product.branding?.cashbackPercentage ?? product.cashbackRate ?? vendor?.cashbackRate ?? 0;
    const cashbackRate = Math.max(0, Math.min(100, Number(rawCashback) || 0));
    const effectiveVendor = vendor || currentVendor;

    if (existingIndex > -1) {
      const nextQty = items[existingIndex].quantity + 1;
      if (availableStock > 0 && nextQty > availableStock) {
        return {
          ok: false,
          error: `Only ${availableStock} left of "${product.name}${chosen ? ` — ${chosen.label}` : ''}".`,
        };
      }
      items[existingIndex] = {
        ...items[existingIndex],
        // Re-price from the catalogue on every add, so a price change while
        // the basket sat untouched is picked up rather than carried stale.
        price: unitPrice,
        quantity: nextQty,
      };
    } else {
      items.push({
        _id: productId,
        id: productId,
        // Which option this line is for. `variant` is the label the customer
        // saw; `variantId` is what the server re-prices against at checkout.
        variantId,
        variantLabel: chosen ? chosen.label : '',
        availableStock,
        name: product.name,
        price: unitPrice,
        originalPrice: unitMrp > unitPrice
          ? unitMrp
          : Number(product.discountPrice ? product.discountPrice : Math.round(unitPrice * 1.15)),
        cashbackPercentage: cashbackRate,
        // The product's own GST rate, charged on this line at checkout. Null (not 0)
        // when the product has none, so the admin's fallback rate applies instead.
        gstPercentage: Number.isFinite(Number(product.gst)) ? Number(product.gst) : null,
        // Full taxation settings, so the cart can show the same tax the backend
        // will charge (flat vs %, inclusive pricing, cess). See Product.taxation.
        taxation: {
          gstApplicable: product.taxation?.gstApplicable !== false,
          hsnCode: product.taxation?.hsnCode || '',
          gstMode: product.taxation?.gstMode === 'FLAT' ? 'FLAT' : 'PERCENTAGE',
          flatTaxAmount: Number(product.taxation?.flatTaxAmount) || 0,
          priceIncludesGst: Boolean(product.taxation?.priceIncludesGst),
          cessPercentage: Number(product.taxation?.cessPercentage) || 0,
        },
        unit: product.unit || '',
        image: (chosen && chosen.image) || product.image || (Array.isArray(product.images) ? product.images[0] : ''),
        sku: (chosen && chosen.sku) || product.sku || '',
        variant: chosen ? chosen.label : (product.unit && product.unit !== 'Pcs' ? product.unit : ''),
        category: product.category || 'General',
        quantity: 1,
      });
    }

    set({ items, vendor: effectiveVendor });
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      items,
      vendor: effectiveVendor,
      fulfillmentType: get().fulfillmentType,
      deliveryAddress: get().deliveryAddress
    }));
    return { ok: true };
  },

  /**
   * Change a line's quantity by delta (+1 / −1).
   * `variantId` is needed to tell two options of the same product apart; it is
   * optional so existing callers for single-SKU products keep working.
   */
  updateQuantity: (productId, delta, variantId = null) => {
    const targetKey = cartLineKey(productId, variantId);
    let items = [...get().items];
    let index = items.findIndex((item) => keyOfItem(item) === targetKey);
    // Caller did not say which option: fall back to the only line for this
    // product, and do nothing if it is ambiguous rather than guessing.
    if (index === -1 && !variantId) {
      const matches = items
        .map((item, i) => ({ item, i }))
        .filter(({ item }) => String(item._id || item.id) === String(productId));
      if (matches.length === 1) index = matches[0].i;
    }
    if (index === -1) return;

    const newQuantity = items[index].quantity + delta;
    if (newQuantity <= 0) {
      items.splice(index, 1);
    } else {
      items[index] = { ...items[index], quantity: newQuantity };
    }

    const newVendor = items.length === 0 ? null : get().vendor;
    set({ items, vendor: newVendor });
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      items,
      vendor: newVendor,
      fulfillmentType: get().fulfillmentType,
      deliveryAddress: get().deliveryAddress
    }));
  },

  // Remove a specific line. Without a variantId every option of that product
  // goes, which is what "remove this product" means from a product page.
  removeItem: (productId, variantId = null) => {
    const targetKey = cartLineKey(productId, variantId);
    const items = get().items.filter((item) =>
      variantId
        ? keyOfItem(item) !== targetKey
        : String(item._id || item.id) !== String(productId)
    );
    const newVendor = items.length === 0 ? null : get().vendor;
    set({ items, vendor: newVendor });
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      items,
      vendor: newVendor,
      fulfillmentType: get().fulfillmentType,
      deliveryAddress: get().deliveryAddress
    }));
  },

  // Clear entire cart
  clearCart: () => {
    set({ items: [], vendor: null, orderNotes: '' });
    localStorage.removeItem(CART_STORAGE_KEY);
  },

  /**
   * Quantity in the basket. With a variantId, that option only; without one,
   * every option of the product added together — which is what a product tile
   * showing "3 in basket" should say.
   */
  getItemQuantity: (productId, variantId = null) => {
    const items = get().items;
    if (variantId) {
      const targetKey = cartLineKey(productId, variantId);
      const item = items.find((i) => keyOfItem(i) === targetKey);
      return item ? item.quantity : 0;
    }
    return items
      .filter((i) => String(i._id || i.id) === String(productId))
      .reduce((sum, i) => sum + i.quantity, 0);
  },

  /** The lines in the basket for one product, one per chosen option. */
  getProductLines: (productId) =>
    get().items.filter((i) => String(i._id || i.id) === String(productId)),

  // Total quantity of items in cart
  getTotalItemsCount: () => {
    return get().items.reduce((sum, item) => sum + item.quantity, 0);
  },

  // Total gross amount
  getTotalAmount: () => {
    const total = get().items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    return Math.round(total * 100) / 100;
  },

  // Total cashback earned on all items in cart
  getTotalCashback: () => {
    const total = get().items.reduce((sum, item) => {
      const itemCashback = Math.round((item.price * item.quantity * (item.cashbackPercentage / 100)) * 100) / 100;
      return sum + itemCashback;
    }, 0);
    return Math.round(total * 100) / 100;
  },

  setFulfillmentType: (fulfillmentType) => {
    set({ fulfillmentType });
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      items: get().items,
      vendor: get().vendor,
      fulfillmentType,
      deliveryAddress: get().deliveryAddress
    }));
  },

  setDeliveryAddress: (deliveryAddress) => {
    set({ deliveryAddress });
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({
      items: get().items,
      vendor: get().vendor,
      fulfillmentType: get().fulfillmentType,
      deliveryAddress
    }));
  },

  setOrderNotes: (orderNotes) => set({ orderNotes })
}));

export default useCartStore;
