import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { UserAPI, API_BASE_URL } from '../../../services/api';
import BottomNavBar from '../components/common/BottomNavBar';
import useLanguageStore from '../../../store/useLanguageStore';

export default function WishlistScreen() {
  const navigate = useNavigate();
  const { t } = useLanguageStore();
  const [vendors, setVendors] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [removingId, setRemovingId] = useState(null);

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
              {isLoading ? t('Loading...') : `${vendors.length} ${vendors.length === 1 ? t('saved store') : t('saved stores')}`}
            </p>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-md md:max-w-[720px] lg:max-w-[1120px] mx-auto px-4 py-4 md:py-6">
        {isLoading ? (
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
