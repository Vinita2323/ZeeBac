import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import useNotifications from '../../../../hooks/useNotifications';
import VendorQRModal from '../VendorQRModal';
import useAuthStore from '../../../../store/useAuthStore';
import { VendorAPI } from '../../../../services/api';
import toast from 'react-hot-toast';
import { getStoreTimingStatus } from '../../../../utils/storeTiming';
import useVendorReturnCount from '../../hooks/useVendorReturnCount';

export default function VendorTopBar({ onOpenMenu }) {
  const navigate = useNavigate();
  const { unreadCount } = useNotifications();
  // Shown as a dot on the menu button (mobile), where the sidebar is hidden.
  const pendingReturns = useVendorReturnCount(Boolean(onOpenMenu));
  const [showQRModal, setShowQRModal] = useState(false);
  const currentUser = useAuthStore((state) => state.currentUser);
  const updateProfile = useAuthStore((state) => state.updateProfile);

  const [isStoreOpen, setIsStoreOpen] = useState(currentUser?.isStoreOpen !== false);
  const [isTogglingStore, setIsTogglingStore] = useState(false);

  useEffect(() => {
    if (currentUser?.isStoreOpen !== undefined) {
      setIsStoreOpen(currentUser.isStoreOpen !== false);
    }
  }, [currentUser?.isStoreOpen]);

  // The switch above is only the manual pause. Whether customers can order
  // also depends on the working hours and days the store set, so the badge
  // shows the same result customers see. Re-checked every minute so it flips
  // at opening and closing time without a reload.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- clock forces a re-check each minute
  const timing = useMemo(() => getStoreTimingStatus({ ...(currentUser || {}), isStoreOpen }), [currentUser, isStoreOpen, clock]);
  const isOpenNow = timing.isOpen;
  const outsideHours = isStoreOpen && !isOpenNow;

  const handleToggleStoreStatus = async () => {
    const nextStatus = !isStoreOpen;
    setIsTogglingStore(true);
    try {
      const res = await VendorAPI.toggleStoreStatus({ isStoreOpen: nextStatus });
      if (res.success) {
        setIsStoreOpen(nextStatus);
        if (updateProfile) {
          updateProfile({ isStoreOpen: nextStatus });
        }
        const timingNext = getStoreTimingStatus({ ...(currentUser || {}), isStoreOpen: nextStatus });
        toast.success(
          !nextStatus
            ? '🔴 Store is now Offline (Closed)'
            : timingNext.isOpen
              ? '🟢 Store is now Online (Accepting Orders)'
              : `🟡 Store switched on, but it is outside your working hours. ${timingNext.statusText}.`
        );
      }
    } catch (err) {
      toast.error('Failed to update store status');
    } finally {
      setIsTogglingStore(false);
    }
  };

  useEffect(() => {
    const handleOpenQR = () => setShowQRModal(true);
    window.addEventListener('open-store-qr', handleOpenQR);
    return () => window.removeEventListener('open-store-qr', handleOpenQR);
  }, []);

  return (
    <>
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-slate-100 shadow-[0_1px_8px_rgba(22,8,47,0.04)]">
        {/* Main App Bar Row — fixed height, never wraps or collapses */}
        <div className="px-3 sm:px-5 h-14 sm:h-[60px] flex items-center justify-between gap-2">
          {/* Left: Menu + Brand Logo on Mobile/Tablet (hidden on lg+ where Sidebar displays the logo) */}
          <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
            {/* Opens the same navigation drawer as the bottom bar's Menu tab.
                Only below lg, where the sidebar isn't rendered. */}
            {onOpenMenu && (
              <button
                type="button"
                onClick={onOpenMenu}
                aria-label={pendingReturns > 0 ? `Open menu (${pendingReturns} returns need action)` : 'Open menu'}
                className="relative flex lg:hidden items-center justify-center w-9 h-9 -ml-1.5 rounded-xl text-slate-700 hover:bg-slate-100 active:scale-95 transition-all cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[24px]">menu</span>
                {pendingReturns > 0 && (
                  <span className="absolute top-0.5 right-0 min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[9.5px] font-bold leading-4 text-center ring-2 ring-white">
                    {pendingReturns > 99 ? '99+' : pendingReturns}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={() => navigate('/vendor')}
              className="flex lg:hidden items-center gap-1.5 sm:gap-2 cursor-pointer active:scale-95 transition-transform shrink-0"
            >
              <img
                alt="ZeeBac Logo"
                className="h-8 w-8 sm:h-10 sm:w-10 object-contain shrink-0"
                src="/Logo (6).png"
              />
              <span className="font-display font-black text-[17px] sm:text-[20px] leading-none tracking-tight text-slate-900 whitespace-nowrap">
                Zee<span className="text-primary">Bac</span>
              </span>
            </button>

            <div className="hidden lg:flex items-center gap-2 min-w-0">
              <span className="font-display font-black text-[15px] text-slate-900 truncate max-w-[260px]">
                {currentUser?.storeName || 'Partner Store'}
              </span>
            </div>

            {currentUser?.businessType === 'Manufacturer' ? (
              <span className="hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-black uppercase tracking-wider bg-indigo-50 text-indigo-700 border border-indigo-200 shadow-2xs whitespace-nowrap shrink-0">
                <span>🏭</span>
                <span>Manufacturer Hub</span>
              </span>
            ) : (currentUser?.businessType === 'Wholesaler' || currentUser?.businessType === 'Distributor') ? (
              <span className="hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-black uppercase tracking-wider bg-blue-50 text-blue-700 border border-blue-200 shadow-2xs whitespace-nowrap shrink-0">
                <span>📦</span>
                <span>Wholesale Hub</span>
              </span>
            ) : (
              <span className="hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-black uppercase tracking-wider bg-purple-50 text-purple-700 border border-purple-200 shadow-2xs whitespace-nowrap shrink-0">
                <span>🏪</span>
                <span>Retail Store</span>
              </span>
            )}
          </div>

          {/* Right Section — never shrinks into the brand logo */}
          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            {/* Store Online / Offline Toggle Pill */}
            <button
              type="button"
              onClick={handleToggleStoreStatus}
              disabled={isTogglingStore}
              className={`h-8 sm:h-9 flex items-center gap-1.5 px-2.5 sm:px-3 rounded-full text-[11px] font-bold transition-all cursor-pointer active:scale-95 shadow-2xs border whitespace-nowrap shrink-0 disabled:opacity-60 ${
                isOpenNow
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                  : outsideHours
                    ? 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                    : 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100'
              }`}
              title={
                isOpenNow
                  ? 'Store is Online & Accepting Orders. Tap to Pause.'
                  : outsideHours
                    ? `${timing.statusText}. Outside your working hours (${timing.timingDisplay}, ${timing.workingDaysText}). Tap to pause the store.`
                    : 'Store is Offline / Closed. Tap to Open.'
              }
            >
              <span className="relative flex h-2 w-2 shrink-0">
                {isOpenNow && (
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                )}
                <span
                  className={`relative inline-flex rounded-full h-2 w-2 ${
                    isOpenNow ? 'bg-emerald-500' : outsideHours ? 'bg-amber-500' : 'bg-rose-500'
                  }`}
                ></span>
              </span>
              {/* Compact single-word label on mobile; detailed schedule shown in strip below */}
              <span className="sm:hidden">
                {isOpenNow ? 'Open' : 'Closed'}
              </span>
              <span className="hidden sm:inline">
                {isOpenNow ? 'Open' : outsideHours ? `Closed · opens ${timing.openTimeStr}` : 'Closed'}
              </span>
            </button>

            {/* 1. Standee Store QR */}
            <button
              type="button"
              onClick={() => setShowQRModal(true)}
              className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-purple-50 hover:bg-purple-100 text-purple-800 flex items-center justify-center transition-all cursor-pointer active:scale-95 border border-purple-100 shadow-xs shrink-0"
              title="Store Standee QR"
              aria-label="Store Standee QR"
            >
              <span className="material-symbols-outlined text-[19px] sm:text-[20px]" style={{ fontVariationSettings: "'FILL' 1" }}>
                qr_code_2
              </span>
            </button>

            {/* 2. Notifications Bell with red badge */}
            <button
              type="button"
              onClick={() => navigate('/vendor/notifications')}
              className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-purple-50 hover:bg-purple-100 text-purple-800 flex items-center justify-center transition-all cursor-pointer active:scale-95 border border-purple-100 shadow-xs relative shrink-0"
              title="Notifications"
              aria-label="Notifications"
            >
              <span className="material-symbols-outlined text-[20px] sm:text-[22px]">notifications</span>
              {unreadCount > 0 && (
                <span className="absolute top-0.5 right-0.5 min-w-[16px] h-4 bg-rose-500 rounded-full flex items-center justify-center text-white text-[9.5px] font-black px-1 border-[1.5px] border-white shadow-xs">
                  {unreadCount > 9 ? '9+' : unreadCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Mobile Status Strip — gives full closing/opening details cleanly below the header */}
        {!isOpenNow && (
          <div
            className={`sm:hidden px-3 py-1.5 flex items-center justify-between gap-2 border-t ${
              outsideHours
                ? 'bg-amber-50/90 border-amber-100 text-amber-900'
                : 'bg-rose-50/90 border-rose-100 text-rose-900'
            }`}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`material-symbols-outlined text-[15px] shrink-0 ${
                  outsideHours ? 'text-amber-600' : 'text-rose-500'
                }`}
              >
                {outsideHours ? 'schedule' : 'pause_circle'}
              </span>
              <span className="text-[11px] font-semibold truncate">
                {outsideHours
                  ? timing.isWorkingDay
                    ? `Outside hours · Opens ${timing.openTimeStr}`
                    : `Closed today · Open ${timing.workingDaysText}`
                  : 'Store offline · Not accepting orders'}
              </span>
            </div>

            {outsideHours ? (
              <button
                type="button"
                onClick={() => navigate('/vendor/profile')}
                className="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-white text-amber-800 border border-amber-200 hover:bg-amber-100 active:scale-95 transition-all cursor-pointer whitespace-nowrap shrink-0"
              >
                Hours
              </button>
            ) : (
              <button
                type="button"
                onClick={handleToggleStoreStatus}
                disabled={isTogglingStore}
                className="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-rose-600 text-white hover:bg-rose-700 active:scale-95 transition-all cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                {isTogglingStore ? 'Opening...' : 'Open Now'}
              </button>
            )}
          </div>
        )}
      </header>

      {/* Counter Standee QR Modal */}
      <VendorQRModal
        isOpen={showQRModal}
        onClose={() => setShowQRModal(false)}
      />
    </>
  );
}
