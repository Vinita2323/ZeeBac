import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { UserAPI, API_BASE_URL } from '../../../services/api';
import useCartStore from '../../../store/useCartStore';
import useLanguageStore from '../../../store/useLanguageStore';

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

  // The store page passes the product it already has, so the page paints at once
  // and the fetch below only fills in what the list did not carry.
  const [product, setProduct] = useState(() => location.state?.product || null);
  const [vendor, setVendor] = useState(() => location.state?.vendor || null);
  const [tax, setTax] = useState(null);
  const [isLoading, setIsLoading] = useState(!location.state?.product);
  const [loadError, setLoadError] = useState('');
  const [activeImage, setActiveImage] = useState(0);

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
  const qty = product ? getItemQuantity(product._id || product.id) : 0;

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

  const price = Number(product.price) || 0;
  const mrp = Number(product.mrp) || 0;
  const showMrp = mrp > price;
  const saving = showMrp ? Math.round((mrp - price) * 100) / 100 : 0;
  const stock = Number(product.stock) || 0;
  const inStock = stock > 0;
  const cashbackRate = Math.max(
    0,
    Math.min(100, Number(product.cashbackPercentage ?? product.branding?.cashbackPercentage ?? vendor?.cashbackRate ?? 0))
  );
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
      ) : qty === 0 ? (
        <button
          onClick={() => addItem(product, vendor)}
          className="flex-1 max-w-[220px] lg:max-w-none py-3.5 rounded-2xl btn-primary-gradient text-white font-bold text-[13.5px] lg:text-[15px] flex items-center justify-center gap-2 shadow-md shadow-primary/25 cursor-pointer active:scale-95 transition-all"
        >
          <span className="material-symbols-outlined text-[18px]">shopping_cart</span>
          <span>{t('Add to Cart')}</span>
        </button>
      ) : (
        <div className="flex-1 max-w-[220px] lg:max-w-none h-12 lg:h-14 rounded-2xl btn-primary-gradient text-white flex items-center justify-between px-3 lg:px-5 shadow-md shadow-primary/25 font-black">
          <button
            onClick={() => updateQuantity(product._id || product.id, -1)}
            className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/20 active:scale-90 transition-transform cursor-pointer"
            aria-label="Decrease quantity"
          >
            <span className="material-symbols-outlined text-[18px]">remove</span>
          </button>
          <span className="font-mono text-[15px] lg:text-[17px]">{qty}</span>
          <button
            onClick={() => addItem(product, vendor)}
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

          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="font-black text-[24px] lg:text-[32px] text-slate-900 font-mono">₹{fmt(price)}</span>
            {showMrp && <span className="text-[13px] text-slate-400 line-through font-mono">₹{fmt(mrp)}</span>}
            {saving > 0 && (
              <span className="text-[10.5px] font-black bg-emerald-50 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded">
                Save ₹{fmt(saving)}
              </span>
            )}
            {product.unit && <span className="text-[12px] text-slate-500">/ {product.unit}</span>}
          </div>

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
