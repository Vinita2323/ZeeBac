import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { UserAPI, API_BASE_URL } from '../../../services/api';
import { toast } from 'react-hot-toast';
import useCartStore, { activeVariantsOf, requiresVariant } from '../../../store/useCartStore';
import useLanguageStore from '../../../store/useLanguageStore';
import { effectiveCashbackRate } from '../../../utils/cashbackRate';
import useProductWishlistStore from '../../../store/useProductWishlistStore';
import ProductWishlistButton from '../components/ProductWishlistButton';
import ProductReviews from '../components/ProductReviews';
import StarRow from '../../../components/common/StarRow';

const fmt = (val) => {
  const num = Math.round((Number(val) || 0) * 100) / 100;
  return Number.isInteger(num) ? num.toString() : num.toFixed(2);
};

const mediaUrl = (src) => {
  if (!src) return null;
  return src.startsWith('http') || src.startsWith('data:') ? src : `${API_BASE_URL}${src}`;
};

// A date the seller typed can be an ISO string or a plain yyyy-mm-dd.
const formatExpiry = (raw) => {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const daysUntil = (raw) => {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return Math.ceil((d.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
};

function Spec({ label, value, mono }) {
  if (value === null || value === undefined || value === '') return null;
  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-slate-100 last:border-0">
      <span className="text-[12px] text-slate-500 shrink-0">{label}</span>
      <span className={`text-[12.5px] font-bold text-slate-900 text-right ${mono ? 'font-mono' : ''}`}>{value}</span>
    </div>
  );
}

export default function ProductDetailScreen() {
  const { productId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useLanguageStore();

  const addItem = useCartStore((s) => s.addItem);
  const updateQuantity = useCartStore((s) => s.updateQuantity);
  const getItemQuantity = useCartStore((s) => s.getItemQuantity);
  const cartItems = useCartStore((s) => s.items);
  const loadWishlist = useProductWishlistStore((s) => s.load);
  useEffect(() => { loadWishlist(); }, [loadWishlist]);

  // The store page passes the product it already has, so the page paints at once
  // and the fetch below only fills in what the list did not carry.
  const [product, setProduct] = useState(() => location.state?.product || null);
  const [vendor, setVendor] = useState(() => location.state?.vendor || null);
  const [tax, setTax] = useState(null);
  const [isLoading, setIsLoading] = useState(!location.state?.product);
  const [loadError, setLoadError] = useState('');
  const [activeImage, setActiveImage] = useState(0);
  // Which option the customer has picked. Nothing is pre-selected on a product
  // that has options: picking is a decision they must make, and defaulting to
  // the first one is how a customer ends up buying the wrong size.
  const [selectedVariantId, setSelectedVariantId] = useState(null);

  useEffect(() => {
    let alive = true;
    if (!productId) {
      setIsLoading(false);
      setLoadError('Product not found.');
      return undefined;
    }
    UserAPI.getProductDetail(productId)
      .then((res) => {
        if (!alive) return;
        if (res.success && res.data) {
          setProduct(res.data);
          if (res.data.vendor) setVendor(res.data.vendor);
          setTax(res.data.tax || null);
          setLoadError('');
        } else if (!location.state?.product) {
          setLoadError(res.message || 'This product is no longer available.');
        }
      })
      .catch((err) => {
        if (!alive) return;
        if (!location.state?.product) {
          setLoadError(err.response?.data?.message || 'Could not load this product.');
        }
      })
      .finally(() => alive && setIsLoading(false));
    return () => {
      alive = false;
    };
  }, [productId]); // eslint-disable-line react-hooks/exhaustive-deps

  const images = useMemo(() => {
    const list = [product?.image, ...(product?.images || [])].filter(Boolean);
    return [...new Set(list)];
  }, [product]);

  // cartItems is subscribed above, so this recomputes whenever the cart changes.
  const variantOptions = activeVariantsOf(product);
  const needsVariant = requiresVariant(product);
  const selectedVariant =
    variantOptions.find((v) => String(v._id) === String(selectedVariantId)) || null;
  // Quantity of the chosen option, or of the product when it has no options.
  const qty = product
    ? getItemQuantity(product._id || product.id, selectedVariant ? String(selectedVariant._id) : null)
    : 0;

  // A product whose options changed while the page was open: drop a selection
  // that no longer exists rather than letting it be added at a stale price.
  useEffect(() => {
    if (!selectedVariantId) return;
    if (!variantOptions.some((v) => String(v._id) === String(selectedVariantId))) {
      setSelectedVariantId(null);
    }
  }, [variantOptions, selectedVariantId]);

  if (isLoading) {
    return (
      <div className="mesh-gradient min-h-screen flex items-center justify-center">
        <span className="animate-spin material-symbols-outlined text-primary text-[34px]">progress_activity</span>
      </div>
    );
  }

  if (loadError || !product) {
    return (
      <div className="mesh-gradient min-h-screen flex flex-col items-center justify-center gap-3 px-6 text-center">
        <span className="material-symbols-outlined text-slate-300 text-[52px]">inventory_2</span>
        <p className="font-bold text-slate-700 text-[14px]">{loadError || 'Product not found.'}</p>
        <button
          onClick={() => navigate(-1)}
          className="px-5 py-2.5 rounded-xl bg-purple-700 text-white font-bold text-[13px] cursor-pointer active:scale-95 transition-all"
        >
          Go Back
        </button>
      </div>
    );
  }

  // Price and stock follow the chosen option. Before anything is chosen on a
  // variant product we show the cheapest option's price as a "from" figure —
  // never the parent product's price, which is not something anyone can buy.
  const cheapestVariant = needsVariant
    ? variantOptions.reduce((lo, v) => (lo === null || Number(v.price) < Number(lo.price) ? v : lo), null)
    : null;
  const priceSource = selectedVariant || cheapestVariant || product;

  const price = Number(priceSource.price) || 0;
  const mrp = Number(priceSource.mrp) || 0;
  const showMrp = mrp > price;
  const saving = showMrp ? Math.round((mrp - price) * 100) / 100 : 0;
  // On a variant product, stock is the chosen option's; with nothing chosen
  // yet, whether ANY option is available at all.
  const stock = needsVariant
    ? (selectedVariant
        ? Number(selectedVariant.stock) || 0
        : variantOptions.reduce((sum, v) => sum + (Number(v.stock) || 0), 0))
    : Number(product.stock) || 0;
  const inStock = stock > 0;

  // Add to cart, refusing when no option has been chosen and saying why.
  const handleAdd = () => {
    const result = addItem(product, vendor, selectedVariant);
    if (result && result.ok === false) toast.error(result.error);
  };
  const cashbackRate = effectiveCashbackRate(product, vendor);
  const cashbackPoints = Math.round(price * (cashbackRate / 100) * 100) / 100;

  const gstRate = Number(tax?.gstPercentage ?? product.gst ?? 0);
  const gstPerUnit = tax?.gstAmountPerUnit ?? Math.round(price * (gstRate / 100) * 100) / 100;
  const priceWithGst = tax?.priceWithGst ?? Math.round((price + gstPerUnit) * 100) / 100;

  const expiry = formatExpiry(product.expiryDate);
  const expiryIn = daysUntil(product.expiryDate);

  const openStore = () => {
    if (!vendor) return;
    navigate('/vendor-detail', { state: { vendor }, ...(vendor._id ? {} : {}) });
  };

  const buyControls = (
    <>
      {!inStock ? (
        <button
          disabled
          className="flex-1 max-w-[220px] lg:max-w-none py-3.5 rounded-2xl bg-slate-200 text-slate-500 font-bold text-[13.5px] lg:text-[15px] cursor-not-allowed"
        >
          Out of Stock
        </button>
      ) : needsVariant && !selectedVariant ? (
        // A product sold in options cannot go in the basket until one is
        // chosen: without a choice there is no price the customer agreed to.
        <button
          onClick={() => {
            document.getElementById('variant-picker')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            toast.error('Please choose an option first');
          }}
          className="flex-1 max-w-[220px] lg:max-w-none py-3.5 rounded-2xl bg-slate-200 hover:bg-slate-300 text-slate-600 font-bold text-[13.5px] lg:text-[15px] flex items-center justify-center gap-2 cursor-pointer active:scale-95 transition-all"
        >
          <span className="material-symbols-outlined text-[18px]">tune</span>
          <span>Select an option</span>
        </button>
      ) : qty === 0 ? (
        <button
          onClick={handleAdd}
          className="flex-1 max-w-[220px] lg:max-w-none py-3.5 rounded-2xl btn-primary-gradient text-white font-bold text-[13.5px] lg:text-[15px] flex items-center justify-center gap-2 shadow-md shadow-primary/25 cursor-pointer active:scale-95 transition-all"
        >
          <span className="material-symbols-outlined text-[18px]">shopping_cart</span>
          <span>{t('Add to Cart')}</span>
        </button>
      ) : (
        <div className="flex-1 max-w-[220px] lg:max-w-none h-12 lg:h-14 rounded-2xl btn-primary-gradient text-white flex items-center justify-between px-3 lg:px-5 shadow-md shadow-primary/25 font-black">
          <button
            onClick={() =>
              updateQuantity(
                product._id || product.id,
                -1,
                selectedVariant ? String(selectedVariant._id) : null
              )
            }
            className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/20 active:scale-90 transition-transform cursor-pointer"
            aria-label="Decrease quantity"
          >
            <span className="material-symbols-outlined text-[18px]">remove</span>
          </button>
          <span className="font-mono text-[15px] lg:text-[17px]">{qty}</span>
          <button
            onClick={handleAdd}
            disabled={qty >= stock}
            className={`w-8 h-8 flex items-center justify-center rounded-lg transition-transform ${
              qty >= stock ? 'opacity-40 cursor-not-allowed' : 'hover:bg-white/20 active:scale-90 cursor-pointer'
            }`}
            aria-label="Increase quantity"
          >
            <span className="material-symbols-outlined text-[18px]">add</span>
          </button>
        </div>
      )}
    </>
  );

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-28 lg:pb-12">
      <header className="sticky top-0 z-40 bg-white/90 backdrop-blur-md border-b border-slate-100 shadow-xs">
        <div className="max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto w-full px-4 py-3 lg:py-4 flex items-center gap-2 lg:gap-3">
        <button
          onClick={() => navigate(-1)}
          className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-800 cursor-pointer"
          aria-label="Go back"
        >
          <span className="material-symbols-outlined text-[24px]">arrow_back</span>
        </button>
        <h1 className="font-display font-black text-[15px] lg:text-[20px] text-slate-900 truncate flex-1">{product.name}</h1>
        <ProductWishlistButton product={product} variant="plain" className="text-slate-800" />
        <button
          onClick={() => navigate('/cart')}
          className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-800 cursor-pointer relative"
          aria-label="Open cart"
        >
          <span className="material-symbols-outlined text-[22px]">shopping_cart</span>
          {cartItems.length > 0 && (
            <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full bg-purple-700 text-white text-[9.5px] font-black flex items-center justify-center">
              {cartItems.length}
            </span>
          )}
        </button>
        </div>
      </header>

      <main className="flex-1 px-4 py-4 lg:py-8 space-y-4 lg:space-y-0 max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto w-full lg:grid lg:grid-cols-[minmax(0,480px)_minmax(0,1fr)] lg:gap-8 lg:items-start">
        {/* Images — sticky column on desktop */}
        <div className="bg-white rounded-2xl border border-slate-100 shadow-2xs overflow-hidden lg:sticky lg:top-24">
          <div className="aspect-square w-full bg-slate-100 flex items-center justify-center">
            {images[activeImage] ? (
              <img src={mediaUrl(images[activeImage])} alt={product.name} className="w-full h-full object-cover" />
            ) : (
              <span className="material-symbols-outlined text-slate-300 text-[56px]">inventory_2</span>
            )}
          </div>
          {images.length > 1 && (
            <div className="flex gap-2 p-2.5 overflow-x-auto">
              {images.map((img, i) => (
                <button
                  key={img}
                  onClick={() => setActiveImage(i)}
                  className={`w-14 h-14 rounded-xl overflow-hidden border-2 shrink-0 cursor-pointer ${
                    i === activeImage ? 'border-purple-600' : 'border-slate-200'
                  }`}
                >
                  <img src={mediaUrl(img)} alt="" className="w-full h-full object-cover" />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right column */}
        <div className="space-y-4 lg:space-y-5">
        {/* Headline */}
        <div className="bg-white rounded-2xl p-4 lg:p-6 border border-slate-100 shadow-2xs space-y-2.5">
          {product.branding?.isBranded && (
            <span className="inline-flex items-center gap-1.5 bg-purple-50 text-primary border border-purple-100 px-2 py-0.5 rounded-md font-black text-[10px] uppercase tracking-wider">
              <span className="material-symbols-outlined text-[12px]">verified</span>
              {product.branding.brandName || product.brand || 'Verified Brand'}
            </span>
          )}
          <p className="text-[11px] uppercase tracking-wider text-slate-400 font-bold">{product.category || 'General'}</p>
          <h2 className="font-display font-black text-[19px] lg:text-[26px] text-slate-900 leading-snug">{product.name}</h2>
          {product.ratingCount > 0 && (
            <button
              type="button"
              onClick={() => document.getElementById('product-reviews')?.scrollIntoView({ behavior: 'smooth' })}
              className="flex items-center gap-1.5 text-[12px] font-bold text-slate-700 cursor-pointer"
            >
              <StarRow value={product.ratingAvg} />
              <span>{Number(product.ratingAvg).toFixed(1)}</span>
              <span className="text-slate-500 font-medium">({product.ratingCount})</span>
            </button>
          )}

          <div className="flex items-baseline gap-2 flex-wrap">
            {/* Before an option is chosen the headline is a "from" price, so a
                customer is never shown a figure they cannot actually buy at. */}
            {needsVariant && !selectedVariant && (
              <span className="text-[13px] font-bold text-slate-500">from</span>
            )}
            <span className="font-black text-[24px] lg:text-[32px] text-slate-900 font-mono">₹{fmt(price)}</span>
            {showMrp && <span className="text-[13px] text-slate-400 line-through font-mono">₹{fmt(mrp)}</span>}
            {saving > 0 && (
              <span className="text-[10.5px] font-black bg-emerald-50 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded">
                Save ₹{fmt(saving)}
              </span>
            )}
            {product.unit && !needsVariant && (
              <span className="text-[12px] text-slate-500">/ {product.unit}</span>
            )}
            {selectedVariant && (
              <span className="text-[12px] font-bold text-primary">/ {selectedVariant.label}</span>
            )}
          </div>

          {/* ── Option picker ──
              Every option carries its own price and stock, so the customer
              sees exactly what each one costs before choosing, and the price
              shown here is the price charged at checkout. */}
          {needsVariant && (
            <div id="variant-picker" className="pt-1 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
                  Choose an option
                </p>
                {!selectedVariant && (
                  <span className="text-[10.5px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                    Required
                  </span>
                )}
              </div>

              <div className="flex flex-wrap gap-2">
                {variantOptions.map((v) => {
                  const isSelected = String(v._id) === String(selectedVariantId);
                  const soldOut = Number(v.stock) <= 0;
                  return (
                    <button
                      key={v._id}
                      type="button"
                      disabled={soldOut}
                      onClick={() => setSelectedVariantId(String(v._id))}
                      className={`text-left px-3 py-2 rounded-xl border transition-all ${
                        soldOut
                          ? 'bg-slate-50 border-slate-200 text-slate-400 cursor-not-allowed'
                          : isSelected
                          ? 'bg-primary/10 border-primary text-slate-900 cursor-pointer ring-2 ring-primary/20'
                          : 'bg-white border-slate-200 text-slate-700 hover:border-primary/60 cursor-pointer'
                      }`}
                    >
                      <span className="block font-black text-[12.5px] leading-tight">{v.label}</span>
                      <span className="block font-mono font-bold text-[12px] mt-0.5">
                        ₹{fmt(v.price)}
                        {Number(v.mrp) > Number(v.price) && (
                          <span className="ml-1 text-[10.5px] text-slate-400 line-through">
                            ₹{fmt(v.mrp)}
                          </span>
                        )}
                      </span>
                      <span
                        className={`block text-[10px] font-bold mt-0.5 ${
                          soldOut
                            ? 'text-slate-400'
                            : Number(v.stock) <= 5
                            ? 'text-rose-600'
                            : 'text-emerald-700'
                        }`}
                      >
                        {soldOut
                          ? 'Sold out'
                          : Number(v.stock) <= 5
                          ? `Only ${v.stock} left`
                          : 'In stock'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <p className="text-[11.5px] text-slate-500">
            {gstRate > 0 ? (
              <>
                + GST {gstRate}% (₹{fmt(gstPerUnit)}) — <strong className="text-slate-700">₹{fmt(priceWithGst)}</strong> per {product.unit || 'unit'} with tax
              </>
            ) : (
              'No GST is charged on this product.'
            )}
          </p>

          {cashbackRate > 0 && (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 text-amber-800 border border-amber-200 font-black text-[11.5px]">
              <span className="material-symbols-outlined text-[14px]">redeem</span>
              <span>{cashbackRate}% cashback (+{fmt(cashbackPoints)} Pts)</span>
            </div>
          )}

          <div className="flex items-center gap-2 pt-0.5">
            {inStock ? (
              <span
                className={`text-[11px] font-black px-2 py-0.5 rounded ${
                  stock <= 5 ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                }`}
              >
                {stock <= 5 ? `Only ${stock} left` : `In stock (${stock} ${product.unit || 'units'})`}
              </span>
            ) : (
              <span className="text-[11px] font-black px-2 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
                Out of stock
              </span>
            )}
            {expiryIn !== null && expiryIn <= 30 && expiryIn >= 0 && (
              <span className="text-[11px] font-black px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                Expires in {expiryIn} day{expiryIn === 1 ? '' : 's'}
              </span>
            )}
          </div>
        </div>

        {/* Desktop inline buy box (replaces the mobile sticky bar) */}
        <div className="hidden lg:flex items-center gap-4 bg-white rounded-2xl p-5 border border-slate-100 shadow-2xs">
          <div className="shrink-0">
            <p className="text-[11px] text-slate-500 font-bold uppercase tracking-wider">Price</p>
            <div className="flex items-baseline gap-1.5">
              <span className="font-display font-black text-[22px] text-slate-900 font-mono">₹{fmt(price)}</span>
              {gstRate > 0 && <span className="text-[12px] text-slate-500">+ {gstRate}% GST</span>}
            </div>
          </div>
          <div className="flex-1 flex justify-end max-w-[260px] ml-auto">{buyControls}</div>
        </div>

        {/* Description */}
        {product.description && (
          <div className="bg-white rounded-2xl p-4 lg:p-6 border border-slate-100 shadow-2xs space-y-1.5">
            <h3 className="font-display font-black text-[13.5px] lg:text-[15.5px] text-slate-900">Product Description</h3>
            <p className="text-[12.5px] lg:text-[14px] text-slate-600 leading-relaxed whitespace-pre-line">{product.description}</p>
          </div>
        )}

        {/* Specifications */}
        <div className="bg-white rounded-2xl p-4 lg:p-6 border border-slate-100 shadow-2xs">
          <h3 className="font-display font-black text-[13.5px] lg:text-[15.5px] text-slate-900 mb-1">Product Details</h3>
          <Spec label="Unit / Weight" value={product.unit} />
          <Spec label="Brand" value={product.branding?.brandName || product.brand} />
          <Spec label="Category" value={product.subCategory ? `${product.category} · ${product.subCategory}` : product.category} />
          <Spec label="Availability" value={inStock ? `${stock} ${product.unit || 'units'} in stock` : 'Out of stock'} />
          <Spec label="Expiry Date" value={expiry} />
          <Spec label="Batch / Lot No." value={product.batchNumber} mono />
          <Spec label="SKU" value={product.sku || product.productId} mono />
          <Spec label="Barcode" value={product.barcode} mono />
        </div>

        {/* Tax details */}
        <div className="bg-white rounded-2xl p-4 lg:p-6 border border-slate-100 shadow-2xs">
          <h3 className="font-display font-black text-[13.5px] lg:text-[15.5px] text-slate-900 mb-1">Price & GST</h3>
          <Spec label="Price (before GST)" value={`₹${fmt(price)}`} mono />
          <Spec label="GST Rate" value={`${gstRate}%`} mono />
          <Spec label="GST per unit" value={`₹${fmt(gstPerUnit)}`} mono />
          <Spec label="Price incl. GST" value={`₹${fmt(priceWithGst)}`} mono />
          {showMrp && <Spec label="Printed MRP" value={`₹${fmt(mrp)}`} mono />}
          <p className="text-[10.5px] text-slate-400 pt-2 leading-snug">
            GST is charged at this product&apos;s own rate and shown separately in your bill. Delivery, packaging and
            platform fees are added at checkout.
          </p>
        </div>

        {product._id && <ProductReviews key={product._id} productId={product._id} />}

        {/* Store */}
        {vendor && (
          <button
            type="button"
            onClick={openStore}
            className="w-full bg-white rounded-2xl p-3.5 border border-slate-100 shadow-2xs flex items-center gap-3 text-left cursor-pointer hover:border-purple-200 transition-colors"
          >
            <div className="w-11 h-11 rounded-xl bg-purple-50 border border-purple-100 flex items-center justify-center overflow-hidden shrink-0">
              {vendor.storeLogo ? (
                <img src={mediaUrl(vendor.storeLogo)} alt="" className="w-full h-full object-cover" />
              ) : (
                <span className="material-symbols-outlined text-primary text-[22px]">storefront</span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[10.5px] uppercase tracking-wider text-slate-400 font-bold">Sold by</p>
              <p className="font-black text-[13.5px] text-slate-900 truncate">{vendor.storeName}</p>
              {(vendor.address?.city || vendor.city) && (
                <p className="text-[11.5px] text-slate-500 truncate">{vendor.address?.city || vendor.city}</p>
              )}
            </div>
            <span className="material-symbols-outlined text-slate-400 text-[20px]">chevron_right</span>
          </button>
        )}
        </div>
      </main>

      {/* Sticky add to cart (mobile/tablet only) */}
      <div className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-100 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="max-w-md md:max-w-[720px] mx-auto flex items-center justify-between gap-3">
          <div>
            <p className="text-[10.5px] text-slate-500 font-bold uppercase tracking-wider">Price</p>
            <div className="flex items-baseline gap-1.5">
              <span className="font-display font-black text-[18px] text-slate-900 font-mono">₹{fmt(price)}</span>
              {gstRate > 0 && <span className="text-[11px] text-slate-500">+ {gstRate}% GST</span>}
            </div>
          </div>

          {buyControls}
        </div>
      </div>
    </div>
  );
}
