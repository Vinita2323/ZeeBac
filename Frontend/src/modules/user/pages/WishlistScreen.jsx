import { useState, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { UserAPI, API_BASE_URL } from '../../../services/api';
import BottomNavBar from '../components/common/BottomNavBar';
import useLanguageStore from '../../../store/useLanguageStore';
import useProductWishlistStore from '../../../store/useProductWishlistStore';
import ProductWishlistButton from '../components/ProductWishlistButton';

const mediaUrl = (src) => {
  if (!src) return null;
  return src.startsWith('http') || src.startsWith('data:') ? src : `${API_BASE_URL}${src}`;
};
const fmt = (val) => {
  const num = Math.round((Number(val) || 0) * 100) / 100;
  return Number.isInteger(num) ? num.toString() : num.toFixed(2);
};

export default function WishlistScreen() {
  const navigate = useNavigate();
  const { t } = useLanguageStore();
  const [vendors, setVendors] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [removingId, setRemovingId] = useState(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'stores' ? 'stores' : 'products';
  const setTab = (next) => setSearchParams(next === 'stores' ? { tab: 'stores' } : {}, { replace: true });

  const products = useProductWishlistStore((s) => s.items);
  const productsLoaded = useProductWishlistStore((s) => s.loaded);
  const loadProducts = useProductWishlistStore((s) => s.load);
  const [isLoadingProducts, setIsLoadingProducts] = useState(true);
  useEffect(() => {
    loadProducts().finally(() => setIsLoadingProducts(false));
  }, [loadProducts]);

  const getVendorImage = (vendor) => {
    const img = vendor.storeLogo || vendor.profilePic || vendor.storeCoverImage || (vendor.storeImages && vendor.storeImages[0]);
    if (!img) return null;
    if (img.startsWith('http') || img.startsWith('data:')) return img;
    return `${API_BASE_URL}${img}`;
  };

  const getVendorCity = (vendor) => vendor.address?.city || vendor.city || '';

  const loadFavorites = useCallback(async () => {
    try {
      const res = await UserAPI.getFavorites();
      setVendors(res?.success && Array.isArray(res.data) ? res.data : []);
    } catch (e) {
      console.warn('Failed to load wishlist', e);
      setVendors([]);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { loadFavorites(); }, [loadFavorites]);

  const handleRemove = async (e, vendor) => {
    e.stopPropagation();
    const id = vendor._id;
    setRemovingId(id);
    const prev = vendors;
    setVendors((list) => list.filter((v) => v._id !== id));
    try {
      await UserAPI.toggleFavorite(id);
    } catch (err) {
      console.warn('Failed to remove from wishlist', err);
      setVendors(prev);
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-24 md:pb-12">
      {/* Header */}
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-md border-b border-slate-100">
        <div className="max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto px-4 py-3 md:py-4 flex items-center gap-3">
          <button
            onClick={() => navigate(-1)}
            className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center active:scale-95 transition-transform cursor-pointer"
            aria-label={t('Back')}
          >
            <span className="material-symbols-outlined text-[20px] text-slate-700">arrow_back</span>
          </button>
          <div className="min-w-0">
            <h1 className="font-display text-[17px] md:text-[22px] font-black text-slate-900 leading-tight">{t('My Wishlist')}</h1>
            <p className="text-[11.5px] md:text-[13px] text-slate-500 font-medium">
              {tab === 'products'
                ? isLoadingProducts && !productsLoaded ? t('Loading...') : `${products.length} ${products.length === 1 ? t('saved product') : t('saved products')}`
                : isLoading ? t('Loading...') : `${vendors.length} ${vendors.length === 1 ? t('saved store') : t('saved stores')}`}
            </p>
          </div>
        </div>
        <div className="max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto px-4 pb-2.5">
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl max-w-sm" role="tablist">
            {[
              { key: 'products', label: t('Products'), icon: 'shopping_bag', count: products.length },
              { key: 'stores', label: t('Stores'), icon: 'storefront', count: vendors.length },
            ].map((opt) => (
              <button
                key={opt.key}
                role="tab"
                aria-selected={tab === opt.key}
                onClick={() => setTab(opt.key)}
                className={`flex items-center justify-center gap-1.5 py-2 rounded-lg text-[12.5px] font-bold transition-all cursor-pointer ${
                  tab === opt.key ? 'bg-white text-primary shadow-xs' : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                <span className="material-symbols-outlined text-[17px]">{opt.icon}</span>
                <span>{opt.label}</span>
                {opt.count > 0 && (
                  <span className={`text-[10.5px] px-1.5 rounded-full ${tab === opt.key ? 'bg-purple-50 text-primary' : 'bg-slate-200 text-slate-600'}`}>
                    {opt.count}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto px-4 py-4 md:py-6">
        {tab === 'products' ? (
          isLoadingProducts && !productsLoaded ? (
            <div className="flex justify-center items-center py-20">
              <div className="w-7 h-7 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
            </div>
          ) : products.length === 0 ? (
            <div className="py-20 text-center space-y-3">
              <span className="material-symbols-outlined text-slate-300 text-[52px]">favorite</span>
              <p className="font-bold text-[15px] text-slate-800">{t('No saved products yet')}</p>
              <p className="text-[12px] text-slate-500 px-6">{t('Tap the heart on any product to save it here')}</p>
              <button
                onClick={() => navigate('/explore')}
                className="btn-primary-gradient text-white font-bold text-[13px] px-6 py-2.5 rounded-full shadow-md shadow-primary/25 active:scale-95 transition-all cursor-pointer"
              >
                {t('Explore Stores')}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-2.5 sm:gap-3 lg:gap-4">
              {products.map((product) => {
                const img = mediaUrl(product.image || (product.images && product.images[0]));
                const available = product.isAvailable !== false;
                const price = product.displayPrice ?? product.price;
                const mrp = product.displayMrp ?? product.mrp;
                const open = () => {
                  if (!available) return;
                  navigate(`/product/${product._id}`, { state: { product, vendor: product.vendor } });
                };
                return (
                  <div
                    key={product._id}
                    onClick={open}
                    className={`bg-white rounded-2xl p-3 border border-slate-100 shadow-2xs flex flex-col transition-all ${
                      available ? 'hover:shadow-md hover:border-purple-200 cursor-pointer' : 'opacity-70'
                    }`}
                  >
                    <div className="relative aspect-square w-full rounded-xl overflow-hidden bg-slate-100 border border-slate-200/70 flex items-center justify-center mb-2.5">
                      {img ? (
                        <img src={img} alt={product.name} className={`w-full h-full object-cover ${available ? '' : 'grayscale'}`} loading="lazy" />
                      ) : (
                        <span className="material-symbols-outlined text-slate-300 text-[40px]">inventory_2</span>
                      )}
                      <ProductWishlistButton product={product} className="absolute top-2 right-2" />
                      {!available ? (
                        <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded-md bg-slate-800/80 text-white text-[9.5px] font-bold">
                          {t('No longer available')}
                        </span>
                      ) : product.inStock === false ? (
                        <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded-md bg-rose-600/90 text-white text-[9.5px] font-bold">
                          {t('Out of stock')}
                        </span>
                      ) : null}
                    </div>
                    <h3 className="font-bold text-[13px] sm:text-[13.5px] text-slate-900 leading-snug line-clamp-2 min-h-[36px]">
                      {product.name}
                    </h3>
                    {product.ratingCount > 0 && (
                      <p className="flex items-center gap-1 text-[11px] font-bold text-slate-700">
                        <span className="material-symbols-outlined text-amber-400 text-[14px]" style={{ fontVariationSettings: "'FILL' 1" }}>star</span>
                        {Number(product.ratingAvg).toFixed(1)}
                        <span className="text-slate-400 font-medium">({product.ratingCount})</span>
                      </p>
                    )}
                    <div className="flex items-baseline gap-1.5 pt-0.5">
                      {product.hasOptions && <span className="text-[11px] font-bold text-slate-500">{t('from')}</span>}
                      <span className="font-black text-[15.5px] text-slate-900">₹{fmt(price)}</span>
                      {Number(mrp) > Number(price) && (
                        <span className="text-[11px] text-slate-400 line-through font-medium">₹{fmt(mrp)}</span>
                      )}
                    </div>
                    {product.vendor?.storeName && (
                      <p className="text-[11px] text-slate-500 font-medium truncate flex items-center gap-1 mt-1">
                        <span className="material-symbols-outlined text-[13px] text-slate-400">storefront</span>
                        <span className="truncate">{product.vendor.storeName}</span>
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : isLoading ? (
          <div className="flex justify-center items-center py-20">
            <div className="w-7 h-7 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
          </div>
        ) : vendors.length === 0 ? (
          <div className="py-20 text-center space-y-3">
            <span className="material-symbols-outlined text-slate-300 text-[52px]">favorite</span>
            <p className="font-bold text-[15px] text-slate-800">{t('Your wishlist is empty')}</p>
            <p className="text-[12px] text-slate-500 px-6">{t('Tap the heart icon on any store to save it here')}</p>
            <button
              onClick={() => navigate('/explore')}
              className="btn-primary-gradient text-white font-bold text-[13px] px-6 py-2.5 rounded-full shadow-md shadow-primary/25 active:scale-95 transition-all cursor-pointer"
            >
              {t('Explore Stores')}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-4 gap-2.5 md:gap-4">
            {vendors.map((vendor) => (
              <div
                key={vendor._id}
                onClick={() => navigate('/vendor-detail', { state: { vendor } })}
                className="bg-white rounded-2xl p-3 sm:p-3.5 border border-slate-100 shadow-xs hover:shadow-md hover:border-purple-200 transition-all cursor-pointer flex items-center justify-between gap-3 md:flex-col md:items-stretch md:justify-between md:gap-3 md:h-full text-left"
              >
                <div className="flex items-stretch gap-3 min-w-0 flex-1 md:flex-col md:w-full md:flex-none">
                  <div className="w-[62px] sm:w-[68px] self-stretch md:w-full md:self-auto md:aspect-square rounded-xl overflow-hidden bg-purple-50 border border-purple-100 shrink-0 flex items-center justify-center">
                    {getVendorImage(vendor) ? (
                      <img alt={vendor.storeName} src={getVendorImage(vendor)} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full bg-purple-50 flex items-center justify-center text-primary font-black text-xl">
                        <span className="material-symbols-outlined text-[30px] md:text-[54px]">storefront</span>
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 flex-1 md:flex-none md:w-full">
                    <h3 className="font-bold text-[14.5px] sm:text-[15px] md:text-[15.5px] text-slate-900 truncate leading-tight">
                      {vendor.storeName}
                    </h3>
                    {getVendorCity(vendor) && (
                      <p className="text-[11.5px] sm:text-[12px] text-slate-500 font-medium flex items-center gap-1 mt-1 truncate">
                        <span className="material-symbols-outlined text-[13px] text-slate-400">location_on</span>
                        <span>{getVendorCity(vendor)}</span>
                      </p>
                    )}
                    <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                      {vendor.category && (
                        <span className="text-[10.5px] font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded-md">
                          {vendor.category}
                        </span>
                      )}
                      <span className="text-[12px] font-extrabold text-primary">
                        {vendor.cashbackRate ? `${vendor.cashbackRate}%+ Cashback` : '3%+ Cashback'}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col items-center gap-2 shrink-0 md:flex-row md:w-full md:justify-between md:items-center md:pt-1">
                  <button
                    onClick={(e) => handleRemove(e, vendor)}
                    disabled={removingId === vendor._id}
                    className="w-9 h-9 rounded-full bg-red-50 border border-red-100 flex items-center justify-center active:scale-90 transition-transform cursor-pointer disabled:opacity-50"
                    title={t('Remove from Wishlist')}
                    aria-label={t('Remove from Wishlist')}
                  >
                    <span
                      className="material-symbols-outlined text-[18px] text-red-500"
                      style={{ fontVariationSettings: "'FILL' 1" }}
                    >
                      favorite
                    </span>
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate('/vendor-detail', { state: { vendor } });
                    }}
                    className="btn-primary-gradient text-white font-bold text-[12px] px-4 py-1.5 md:py-2 rounded-full shadow-md shadow-primary/25 active:scale-95 transition-all cursor-pointer md:flex-1 md:text-center"
                  >
                    {t('Shop')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      <BottomNavBar />
    </div>
  );
}
