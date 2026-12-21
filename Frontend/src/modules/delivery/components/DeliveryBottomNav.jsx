import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { DeliveryAPI } from '../../../services/api';
import { connectSocket, getSocket } from '../../../services/socket';
import RiderAlertsPrompt from './RiderAlertsPrompt';

export default function DeliveryBottomNav() {
  const location = useLocation();
  // The rider app must hold its own live connection (room rider_<id>) — previously it only ever
  // connected with the customer/vendor/admin token, so riders never received live events.
  // This nav is on every rider page and its effect runs before the page's own effects.
  useEffect(() => {
    const token = localStorage.getItem('zeebac_delivery_token');
    if (token) connectSocket(token);
  }, []);

  // Unread notification count for the Updates tab (live via socket)
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    let alive = true;
    const refresh = () =>
      DeliveryAPI.getNotifications()
        .then((r) => alive && r?.success && setUnread(r.data.unread))
        .catch(() => {});
    refresh();
    const socket = getSocket?.();
    const onNew = (n) => n?.recipientType === 'delivery' && setUnread((u) => u + 1);
    socket?.on('new_notification', onNew);
    const handleRiderNotifRead = (e) => {
      if (typeof e?.detail?.unread === 'number') {
        setUnread(e.detail.unread);
      } else {
        refresh();
      }
    };
    window.addEventListener('rider-notifications-read', handleRiderNotifRead);
    return () => {
      alive = false;
      socket?.off('new_notification', onNew);
      window.removeEventListener('rider-notifications-read', handleRiderNotifRead);
    };
  }, [location.pathname]);

  const navItems = [
    { label: 'Feed', icon: 'article', path: '/delivery/dashboard' },
    { label: 'Pocket', icon: 'account_balance_wallet', path: '/delivery/earnings' },
    { label: 'Gigs', icon: 'event_available', path: '/delivery/gigs' },
    { label: 'Updates', icon: 'notifications', path: '/delivery/updates' },
    { label: 'Profile', icon: 'person', path: '/delivery/profile' },
  ];

  return (
    <>
    <RiderAlertsPrompt
      title="Turn on order alerts"
      text="Get a phone notification when an order is assigned, even when the app is closed."
      dismissKey="zeebac_rider_alerts_prompt_dismissed_at"
    />
    <nav className="fixed bottom-0 inset-x-0 z-50 bg-white border-t border-slate-200/90 shadow-[0_-4px_20px_rgba(0,0,0,0.05)]">
      <div
        className="max-w-[480px] mx-auto flex items-center justify-around px-2 pt-2"
        // Same breathing room above the items as below them; on phones with a
        // gesture bar the safe area is added on top of that, never eaten from it.
        style={{ paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom))' }}
      >
        {navItems.map((item) => {
          const isActive =
            location.pathname === item.path ||
            (item.path === '/delivery/dashboard' && location.pathname === '/delivery');
          return (
            <Link
              key={item.label}
              to={item.path}
              className={`flex-1 flex flex-col items-center justify-center py-1 transition-all active:scale-95 cursor-pointer ${
                isActive
                  ? 'text-slate-950 font-black'
                  : 'text-slate-400 font-semibold hover:text-slate-700'
              }`}
            >
              <div className="relative">
                <span
                  className="material-symbols-outlined text-[24px]"
                  style={{
                    fontVariationSettings: isActive ? "'FILL' 1, 'wght' 700" : "'FILL' 0, 'wght' 400",
                  }}
                >
                  {item.icon}
                </span>
                {item.path === '/delivery/updates' && unread > 0 && (
                  <span className="absolute -top-1 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[9px] font-black flex items-center justify-center">
                    {unread > 9 ? '9+' : unread}
                  </span>
                )}
              </div>
              <span className="text-[11px] leading-tight tracking-tight mt-0.5">{item.label}</span>
            </Link>
          );
        })}
      </div>
    </nav>
    </>
  );
}
