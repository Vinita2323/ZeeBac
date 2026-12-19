import { useState, useEffect, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { UserAPI, API_BASE_URL } from '../../../services/api';
import BottomNavBar from '../components/common/BottomNavBar';
import { calculateDistance } from '../../../utils/distance';
import { toCategorySlug as toSlug } from '../../../utils/categorySlug';
import { MapContainer, TileLayer, Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';
import PermissionPrimerModal, { LocationPreview } from '../../../components/common/PermissionPrimerModal';
import { hasSeenPrimer, markPrimerSeen, usePrimerGate, usePrimerSlot, PRIMER_PRIORITY } from '../../../utils/permissionPrimer.util';
import useLanguageStore from '../../../store/useLanguageStore';
import StoriesReel from '../components/StoriesReel';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

const demoShops = [
  {
    _id: 'demo-1',
    storeName: 'Sharma General Store',
    cashbackRate: 3,
    distanceDisplay: '0.6 km',
    cityDisplay: 'Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?w=300&auto=format&fit=crop&q=80',
    category: 'Grocery'
  },
  {
    _id: 'demo-2',
    storeName: 'Gupta Kirana Store',
    cashbackRate: 3,
    distanceDisplay: '1.2 km',
    cityDisplay: 'Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1542838132-92c53300491e?w=300&auto=format&fit=crop&q=80',
    category: 'Grocery'
  },
  {
    _id: 'demo-3',
    storeName: 'Ravi Super Mart',
    cashbackRate: 3,
    distanceDisplay: '2.4 km',
    cityDisplay: 'Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1604719312566-8912e9227c6a?w=300&auto=format&fit=crop&q=80',
    category: 'FMCG'
  },
  {
    _id: 'demo-4',
    storeName: 'Modern Grocery',
    cashbackRate: 3,
    distanceDisplay: '3.1 km',
    cityDisplay: 'Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1583258292688-d0213dc5a3a8?w=300&auto=format&fit=crop&q=80',
    category: 'Grocery'
  },
  {
    _id: 'demo-5',
    storeName: 'Zebac Store',
    cashbackRate: 3,
    distanceDisplay: '3.8 km',
    cityDisplay: 'Lucknow',
    storeLogo: 'https://images.unsplash.com/photo-1534723452862-4c874018d66d?w=300&auto=format&fit=crop&q=80',
    category: 'FMCG'
  }
];

export default function ExploreScreen() {
  const navigate = useNavigate();
  const locationState = useLocation();
  const { t } = useLanguageStore();

  // 'near_me' and 'all' are view modes over the whole catalogue, not rows in
  // the Category collection -- there is no such store category and an admin
  // must never be able to rename or retire them. Everything after them comes
  // from the server, in the admin's order, with the admin's icons.
  const SPECIAL_FILTERS = useMemo(() => ([
    { slug: 'near_me', name: t('Near Me'), icon: 'near_me', special: true },
    { slug: 'all', name: t('All'), icon: 'storefront', special: true },
  ]), [t]);

  const [activeSlug, setActiveSlug] = useState(toSlug(locationState.state?.category) || 'near_me');
  const [searchQuery, setSearchQuery] = useState(locationState.state?.searchQuery || '');
  const [showMap, setShowMap] = useState(false);
  const [vendors, setVendors] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [location, setLocation] = useState(null);

  const [adminCategories, setAdminCategories] = useState([]);
  const [showAllCategories, setShowAllCategories] = useState(false);

  // The top strip only fits a handful, so the admin marks which belong there.
  // The rest are one tap away behind "All Categories" rather than scrolled
  // off the right edge where nobody finds them.
  const strippedCategories = useMemo(
    () => adminCategories.filter((c) => c.showInStrip !== false),
    [adminCategories]
  );

  // A category the admin left out of the strip still has to be reachable, and
  // still has to show as selected once picked -- otherwise tapping it from the
  // sheet would highlight nothing.
  const activeOffStrip = useMemo(
    () => adminCategories.find((c) => c.slug === activeSlug && c.showInStrip === false),
    [adminCategories, activeSlug]
  );

  const categories = useMemo(
    () => [...SPECIAL_FILTERS, ...(activeOffStrip ? [activeOffStrip] : []), ...strippedCategories],
    [SPECIAL_FILTERS, activeOffStrip, strippedCategories]
  );

  useEffect(() => {
    if (locationState.state?.category) {
      setActiveSlug(toSlug(locationState.state.category));
    }
    if (locationState.state?.searchQuery) {
      setSearchQuery(locationState.state.searchQuery);
    }
  }, [locationState.state]);

  // The admin panel is the only source. Nothing is prepended, injected or
  // guessed here: if a chip is on screen, an admin put it there.
  useEffect(() => {
    const fetchCategories = async () => {
      try {
        const res = await UserAPI.getCategories();
        if (res.success && Array.isArray(res.data)) {
          setAdminCategories(res.data.filter((c) => c && c.slug));
        }
      } catch (err) {
        console.warn('Failed to fetch categories', err);
      }
    };
    fetchCategories();
  }, []);

  // A category the admin retired, renamed away or that lost its last store is
  // no longer in the strip. Falling back keeps the customer from staring at a
  // list filtered by a chip that is not there.
  useEffect(() => {
    if (!adminCategories.length) return;
    const known = new Set([...SPECIAL_FILTERS.map((f) => f.slug), ...adminCategories.map((c) => c.slug)]);
    if (!known.has(activeSlug)) setActiveSlug('near_me');
  }, [adminCategories, SPECIAL_FILTERS, activeSlug]);

  // Fetch vendors by category or Near Me
  useEffect(() => {
    const fetchVendors = async () => {
      setIsLoading(true);
      try {
        let lat = null, lng = null;
        const locationAlreadyPrimed = hasSeenPrimer('location');

        if (navigator.geolocation && locationAlreadyPrimed) {
          try {
            const pos = await new Promise((resolve, reject) => {
              navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 3500 });
            });
            lat = pos.coords.latitude;
            lng = pos.coords.longitude;
            localStorage.setItem('zeebac_location', JSON.stringify({ lat, lng }));
            setLocation({ lat, lng });
          } catch (geoErr) {
            const stored = localStorage.getItem('zeebac_location');
            if (stored) {
              const parsed = JSON.parse(stored);
              lat = parsed.lat;
              lng = parsed.lng;
              setLocation({ lat, lng });
            }
          }
        } else {
          const stored = localStorage.getItem('zeebac_location');
          if (stored) {
            const parsed = JSON.parse(stored);
            lat = parsed.lat;
            lng = parsed.lng;
            setLocation({ lat, lng });
          }
        }

        // Both view modes ask for the whole catalogue; 'Near Me' differs only
        // in that the results below are sorted by distance.
        const catParam = (activeSlug === 'near_me' || activeSlug === 'all') ? 'All' : activeSlug;
        const res = await UserAPI.getVendorsByCategory(catParam, lat, lng);
        if (res.success && Array.isArray(res.data) && res.data.length > 0) {
          let sorted = res.data;
          if (lat && lng) {
            sorted = [...res.data].sort((a, b) => {
              const distA = a.location?.coordinates ? calculateDistance(lat, lng, a.location.coordinates[1], a.location.coordinates[0]) : 999;
              const distB = b.location?.coordinates ? calculateDistance(lat, lng, b.location.coordinates[1], b.location.coordinates[0]) : 999;
              return distA - distB;
            });
          }
          setVendors(sorted);
        } else {
          setVendors([]);
        }
      } catch (err) {
        console.warn('Failed to fetch vendors by category', err);
        setVendors([]);
      } finally {
        setIsLoading(false);
      }
    };

    if (!searchQuery) fetchVendors();
  }, [activeSlug, searchQuery]);

  // Primer for location
  const showLocationPrimer = usePrimerSlot(
    'location',
    PRIMER_PRIORITY.location,
    !!navigator.geolocation && !hasSeenPrimer('location')
  );

  const handleAllowLocation = () => {
    markPrimerSeen('location');
    usePrimerGate.getState().release('location');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        localStorage.setItem('zeebac_location', JSON.stringify(coords));
        setLocation(coords);
        UserAPI.getVendorsByCategory('All', coords.lat, coords.lng).then((res) => {
          if (res.success && res.data) setVendors(res.data);
        });
      },
      (err) => console.warn('Location permission declined:', err.message),
      { timeout: 5000 }
    );
  };

  const handleSkipLocation = () => {
    markPrimerSeen('location');
    usePrimerGate.getState().release('location');
  };

  // Debounced search
  useEffect(() => {
    if (!searchQuery.trim()) return;
    const timeout = setTimeout(async () => {
      setIsLoading(true);
      try {
        let lat = location?.lat;
        let lng = location?.lng;
        if (!lat || !lng) {
          const stored = localStorage.getItem('zeebac_location');
          if (stored) {
            const parsed = JSON.parse(stored);
            lat = parsed.lat;
            lng = parsed.lng;
          }
        }
        const res = await UserAPI.searchVendors(searchQuery, lat, lng);
        if (res.success && Array.isArray(res.data)) {
          setVendors(res.data);
        }
      } catch (err) {
        console.warn('Failed to search vendors', err);
      } finally {
        setIsLoading(false);
      }
    }, 450);
    return () => clearTimeout(timeout);
  }, [searchQuery, location]);

  const handleVendorClick = (vendor) => {
    navigate('/vendor-detail', { state: { vendor } });
  };

  const getVendorImage = (vendor) => {
    const img = vendor.storeLogo || vendor.profilePic || vendor.storeCoverImage || (vendor.storeImages && vendor.storeImages[0]);
    if (!img) return null;
    if (img.startsWith('http') || img.startsWith('data:')) return img;
    return `${API_BASE_URL}${img}`;
  };

  const getVendorDistance = (vendor) => {
    if (vendor.distanceDisplay) return vendor.distanceDisplay;
    if (location && vendor.location?.coordinates && vendor.location.coordinates.length === 2) {
      const d = calculateDistance(
        location.lat,
        location.lng,
        vendor.location.coordinates[1],
        vendor.location.coordinates[0]
      );
      return `${d} km`;
    }
    return '0.6 km';
  };

  const getVendorCity = (vendor) => {
    if (vendor.cityDisplay) return vendor.cityDisplay;
    if (vendor.city) return vendor.city;
    if (vendor.address?.city) return vendor.address.city;
    if (typeof vendor.address === 'string' && vendor.address.trim()) {
      const parts = vendor.address.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length > 1) return parts[parts.length - 1];
      return parts[0];
    }
    return 'Lucknow';
  };

  // Determine shops to show: use database vendors, or demo mockup shops if none found
  const displayedShops = vendors.length > 0
    ? vendors
    : (!searchQuery ? demoShops : []);

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-32">
      <PermissionPrimerModal
        open={showLocationPrimer}
        visual={<LocationPreview />}
        title={t('Find deals near you')}
        message={t('Allow location access to see the best cashback offers from stores around you.')}
        onAllow={handleAllowLocation}
        onSkip={handleSkipLocation}
      />

      {/* Top Header matching Mockup Phone 3 */}
      <header className="sticky top-0 z-50 bg-white/90 backdrop-blur-md px-4 pt-3 pb-2.5 border-b border-slate-100 shadow-xs space-y-3">
        <div className="app-container space-y-3">
          {/* Header Title Bar with Back Arrow */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <button
                onClick={() => navigate('/home')}
                className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-800 cursor-pointer transition-colors"
                title={t('Back')}
              >
                <span className="material-symbols-outlined text-[24px]">arrow_back</span>
              </button>
              <h1 className="font-display font-black text-[22px] text-slate-900 tracking-tight leading-none">
                {t('Zeebac Shops')}
              </h1>
            </div>

            {/* Map Toggle Button (clean minimal icon) */}
            <button
              onClick={() => setShowMap(!showMap)}
              className="w-9 h-9 rounded-full hover:bg-slate-100 text-slate-600 flex items-center justify-center cursor-pointer transition-colors"
              title={showMap ? t('List View') : t('Map View')}
            >
              <span className="material-symbols-outlined text-[20px]">
                {showMap ? 'format_list_bulleted' : 'map'}
              </span>
            </button>
          </div>

          {/* Search by shop name or location Bar */}
          <div className="relative">
            <span className="material-symbols-outlined absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-[20px]">
              search
            </span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by shop name or locatio...."
              className="w-full h-11 pl-11 pr-10 bg-white rounded-2xl border border-slate-200/90 focus:border-primary focus:ring-1 focus:ring-primary outline-none text-[13.5px] text-slate-800 placeholder:text-slate-400 shadow-xs transition-all"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            )}
          </div>

          {/* Two view modes, then the admin's categories in the admin's order.
              The "All Categories" button is deliberately OUTSIDE the scrolling
              row: inside it, it sat after the last chip and scrolled off the
              right edge with everything else -- exactly the problem it exists
              to solve. Pinned here it is always on screen. */}
          <div className="flex items-center gap-2">
          <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-hide flex-1 min-w-0">
            {categories.map((cat) => {
              const isSelected = activeSlug === cat.slug;
              return (
                <button
                  key={cat.slug}
                  onClick={() => setActiveSlug(cat.slug)}
                  title={cat.special ? undefined : `${cat.storeCount} ${cat.storeCount === 1 ? 'store' : 'stores'}`}
                  className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[13px] whitespace-nowrap cursor-pointer transition-all ${
                    isSelected
                      ? 'btn-primary-gradient text-white font-bold shadow-md shadow-primary/20'
                      : 'bg-[#F3F4F6] text-on-surface-variant hover:bg-slate-200 font-semibold'
                  }`}
                >
                  <span className="material-symbols-outlined text-[16px]">{cat.icon || 'category'}</span>
                  {cat.special ? cat.name : t(cat.name)}
                </button>
              );
            })}

          </div>

          {/* This used to render only when at least one category was marked
              showInStrip:false. That flag defaults to TRUE, so on a normal
              install the condition was never met and the button never appeared
              -- leaving the horizontal strip, where everything past the first
              few chips is off the right edge, as the only way to browse. The
              sheet is worth having whenever there is anything to show: it lists
              every category at once, with store counts. */}
          {adminCategories.length > 0 && (
            <button
              onClick={() => setShowAllCategories(true)}
              title={t('All Categories')}
              className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[13px] whitespace-nowrap cursor-pointer font-semibold bg-white border border-primary/30 text-primary hover:bg-primary/5 transition-all"
            >
              <span className="material-symbols-outlined text-[16px]">apps</span>
              <span>{t('All')}</span>
            </button>
          )}
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-grow app-container px-4 py-4 relative text-left">
        {/* 24-hour store stories from verified stores within 10 km */}
        {!showMap && (
          <div className="mb-4">
            <StoriesReel location={location} />
          </div>
        )}

        {showMap ? (
          /* Map View */
          <div className="w-full h-[450px] rounded-3xl overflow-hidden relative shadow-lg animate-reveal border border-slate-200">
            <MapContainer
              center={location ? [location.lat, location.lng] : [26.8467, 80.9462]}
              zoom={location ? 13 : 11}
              style={{ height: '100%', width: '100%' }}
            >
              <TileLayer
                attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              />
              {displayedShops.map((vendor) => {
                const coords = vendor.location?.coordinates;
                const pos = coords && coords.length === 2 ? [coords[1], coords[0]] : null;
                if (!pos) return null;
                return (
                  <Marker key={vendor._id} position={pos}>
                    <Popup>
                      <div className="p-1 text-left cursor-pointer" onClick={() => handleVendorClick(vendor)}>
                        <h4 className="font-bold text-sm text-primary">{vendor.storeName}</h4>
                        <p className="text-xs text-slate-600">{getVendorCity(vendor)} • {vendor.cashbackRate || 3}%+ Cashback</p>
                        <p className="text-[11px] font-bold text-primary mt-1">{t('Tap to Visit')}</p>
                      </div>
                    </Popup>
                  </Marker>
                );
              })}
            </MapContainer>
          </div>
        ) : (
          /* List View: Shop Cards matching Mockup Phone 3 with Brand Theme */
          <div className="space-y-2.5">
            {isLoading ? (
              <div className="flex justify-center items-center py-16">
                <div className="w-7 h-7 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
              </div>
            ) : displayedShops.length === 0 ? (
              <div className="py-20 text-center space-y-2">
                <span className="material-symbols-outlined text-slate-400 text-[44px]">storefront</span>
                <p className="font-bold text-[15px] text-slate-800">{t('No shops found')}</p>
                <p className="text-[12px] text-slate-500">{t('Try searching with a different name or category')}</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5">
                {displayedShops.map((vendor) => (
                  <div
                    key={vendor._id}
                    onClick={() => handleVendorClick(vendor)}
                    className="bg-white rounded-2xl p-3 sm:p-3.5 border border-slate-100 shadow-xs hover:shadow-md transition-all cursor-pointer flex items-center justify-between gap-3 text-left"
                  >
                    <div className="flex items-stretch gap-3 min-w-0 flex-1">
                      {/* Storefront Image */}
                      <div className="w-[62px] sm:w-[68px] aspect-[4/5] rounded-xl overflow-hidden bg-purple-50 border border-purple-100 shrink-0 flex items-center justify-center">
                        {getVendorImage(vendor) ? (
                          <img
                            alt={vendor.storeName}
                            src={getVendorImage(vendor)}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full bg-purple-50 flex items-center justify-center text-primary font-black text-xl">
                            <span className="material-symbols-outlined text-[30px]">storefront</span>
                          </div>
                        )}
                      </div>

                      {/* Store Details matching Mockup */}
                      <div className="min-w-0 flex-1">
                        <h3 className="font-bold text-[14.5px] sm:text-[15px] text-slate-900 truncate leading-tight">
                          {vendor.storeName}
                        </h3>
                        <p className="text-[11.5px] sm:text-[12px] text-slate-500 font-medium flex items-center gap-1 mt-1 truncate">
                          <span className="material-symbols-outlined text-[13px] text-slate-400">location_on</span>
                          <span>{getVendorDistance(vendor)} • {getVendorCity(vendor)}</span>
                        </p>
                        <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-900 font-extrabold text-[10.5px]">
                            <span className="material-symbols-outlined text-amber-500 text-[14px] align-middle" style={{ fontVariationSettings: "'FILL' 1" }}>star</span>
                            <span>{vendor.stats?.totalReviews > 0 ? vendor.stats.avgRating : (vendor.rating || 4.5)}</span>
                            {vendor.stats?.totalReviews > 0 && (
                              <span className="text-slate-400 font-medium text-[9.5px]">({vendor.stats.totalReviews})</span>
                            )}
                          </span>
                          <span className="text-[12px] font-extrabold text-primary">
                            • {vendor.cashbackRate ? `${vendor.cashbackRate}%+ Cashback` : '3%+ Cashback'}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Shop Button matching Brand Theme */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleVendorClick(vendor);
                      }}
                      className="btn-primary-gradient text-white font-bold text-[12.5px] sm:text-[13px] px-5 py-2 rounded-full shadow-md shadow-primary/25 active:scale-95 transition-all cursor-pointer shrink-0"
                    >
                      {t('Shop')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Shared Bottom NavBar */}
      {/* Every category, the way a quick-commerce app shows them: a grid, not
          a strip you have to scroll sideways through. */}
      {showAllCategories && (
        <div
          className="fixed inset-0 z-50 flex items-end bg-black/40"
          onClick={() => setShowAllCategories(false)}
        >
          <div
            className="w-full max-h-[78vh] overflow-y-auto rounded-t-3xl bg-white p-4 pb-8 animate-reveal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-200" />
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-display text-[16px] font-black text-on-surface">{t('All Categories')}</h3>
              <button
                onClick={() => setShowAllCategories(false)}
                className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 cursor-pointer"
                aria-label={t('Close')}
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4">
              {adminCategories.map((cat) => {
                const isSelected = activeSlug === cat.slug;
                return (
                  <button
                    key={cat.slug}
                    onClick={() => {
                      setActiveSlug(cat.slug);
                      setShowAllCategories(false);
                    }}
                    className={`flex flex-col items-center gap-1.5 rounded-2xl border p-3 transition-all active:scale-95 cursor-pointer ${
                      isSelected
                        ? 'border-primary bg-primary/5'
                        : 'border-outline-variant/20 bg-white hover:border-primary/30'
                    }`}
                  >
                    <div className={`flex h-12 w-12 items-center justify-center rounded-2xl border ${
                      isSelected ? 'border-primary/30 bg-primary/10 text-primary' : 'border-purple-100 bg-purple-50 text-primary'
                    }`}>
                      <span className="material-symbols-outlined text-[24px]">{cat.icon || 'category'}</span>
                    </div>
                    <span className="line-clamp-2 text-center text-[11px] font-bold leading-tight text-on-surface">
                      {t(cat.name)}
                    </span>
                    <span className="text-[10px] font-semibold text-on-surface-variant">
                      {cat.storeCount} {cat.storeCount === 1 ? t('store') : t('stores')}
                    </span>
                  </button>
                );
              })}
            </div>

            {adminCategories.length === 0 && (
              <p className="py-8 text-center text-[13px] font-semibold text-slate-400">
                {t('No categories yet.')}
              </p>
            )}
          </div>
        </div>
      )}

      <BottomNavBar />
    </div>
  );
}
