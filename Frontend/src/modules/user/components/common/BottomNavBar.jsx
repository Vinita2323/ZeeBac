import { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import useLanguageStore from '../../../../store/useLanguageStore';
import useCartStore from '../../../../store/useCartStore';
import SiteFooter from './SiteFooter';
import useKeyboardOpen from '../../../../hooks/useKeyboardOpen';

export default function BottomNavBar() {
  const location = useLocation();
  const { t } = useLanguageStore();
  const initCart = useCartStore((state) => state.initCart);
  const cartItemsCount = useCartStore((state) => state.getTotalItemsCount());
  // The bar is pinned to the bottom of the viewport, so when the keyboard comes
  // up it ends up sitting directly on top of it -- covering the field being
  // typed into on a short screen, and looking broken on any screen. Nothing to
  // navigate to mid-typing anyway, so it stands down until the keyboard goes.
  const isKeyboardOpen = useKeyboardOpen();

  useEffect(() => {
    initCart();
  }, [initCart]);

  const navItems = [
    { label: 'Home', icon: 'home', path: '/home' },
    { label: 'Shops', icon: 'storefront', path: '/explore' },
    { label: 'BNPL', icon: 'credit_score', path: '/bnpl' },
    { label: 'Cart', icon: 'shopping_cart', path: '/cart', badge: cartItemsCount },
    { label: 'Profile', icon: 'person', path: '/profile' }
  ];

  const isItemActive = (item) =>
    location.pathname === item.path ||
    (item.path === '/profile' &&
      (location.pathname.startsWith('/profile/') ||
        location.pathname === '/refer-earn' ||
        location.pathname === '/orders' ||
        location.pathname === '/my-orders' ||
        location.pathname.startsWith('/orders/') ||
        location.pathname.startsWith('/my-orders/')));

  return (
    <>
    {/* Tablet / desktop: horizontal nav pinned in the header area */}
    <nav className="hidden md:flex fixed top-0 inset-x-0 z-[60] justify-center pointer-events-none pt-3.5">
      <div className="pointer-events-auto flex items-center gap-2 bg-white/95 backdrop-blur-md border border-slate-200/80 rounded-2xl p-1 shadow-2xs">
        {navItems.map((item) => {
          const isActive = isItemActive(item);
          return (
            <Link
              key={item.label}
              to={item.path}
              className={`relative flex items-center gap-2 px-4 py-1.5 rounded-xl text-[12.5px] font-bold transition-all ${
                isActive
                  ? 'btn-primary-gradient text-white shadow-sm shadow-primary/25'
                  : 'text-slate-600 hover:text-[#7c3aed] hover:bg-[#7c3aed]/5'
              }`}
            >
              <span
                className="material-symbols-outlined text-[18px]"
                style={{ fontVariationSettings: isActive ? "'FILL' 1" : "'FILL' 0" }}
              >
                {item.icon}
              </span>
              <span>{t(item.label)}</span>
              {item.badge > 0 && (
                <span className="min-w-[16px] h-4 px-1 rounded-full bg-amber-400 text-purple-950 font-black text-[9px] flex items-center justify-center">
                  {item.badge > 99 ? '99+' : item.badge}
                </span>
              )}
            </Link>
          );
        })}
      </div>
    </nav>

    {/* Mobile: floating bottom nav */}
    <nav
      aria-hidden={isKeyboardOpen}
      className={`md:hidden fixed bottom-0 inset-x-0 z-50 flex justify-center px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pointer-events-none transition-transform duration-200 ease-out ${
        isKeyboardOpen ? 'translate-y-full invisible' : 'translate-y-0'
      }`}
    >
      <div className="glass-nav pointer-events-auto w-full max-w-[480px] rounded-[1.75rem] flex justify-around items-center h-16 px-2">
        {navItems.map((item) => {
          const isActive = isItemActive(item);
          return (
            <Link
              key={item.label}
              to={item.path}
              className={`relative flex flex-col items-center justify-center gap-0.5 transition-all duration-200 active:scale-90 cursor-pointer py-1.5 px-2.5 sm:px-3.5 rounded-2xl flex-1 max-w-[80px] ${
                isActive
                  ? 'bg-gradient-to-br from-[#7c3aed] to-[#a855f7] text-white shadow-md shadow-black/30 font-semibold'
                  : 'text-white/60 hover:text-white hover:bg-white/10'
              }`}
            >
              <div className="relative flex items-center justify-center">
                <span
                  className="material-symbols-outlined text-[20px]"
                  style={{ fontVariationSettings: isActive ? "'FILL' 1" : "'FILL' 0" }}
                >
                  {item.icon}
                </span>
                {item.badge > 0 && (
                  <span className="absolute -top-1.5 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-amber-400 text-purple-950 font-black text-[9px] flex items-center justify-center shadow-xs">
                    {item.badge > 99 ? '99+' : item.badge}
                  </span>
                )}
              </div>
              <span className="font-display text-[9px] font-bold tracking-wide truncate max-w-full">{t(item.label)}</span>
            </Link>
          );
        })}
      </div>
    </nav>

    {/* Website footer (tablet/desktop only) */}
    <SiteFooter />
    </>
  );
}

