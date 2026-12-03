import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import useNotifications from '../../../../hooks/useNotifications';
import NotificationItemCard from '../../../../components/common/NotificationItemCard';

const TYPE_ROUTES = {
  VENDOR_KYC: '/admin/vendors',
  RIDER_KYC: '/admin/delivery-partners',
  FRAUD_ALERT: '/admin/fraud',
  HIGH_VALUE_REQUEST: '/admin/fraud',
  SUPPORT_TICKET: '/admin/support',
  PAYOUT_REQUEST: '/admin/payouts',
};

const MAX_IN_DRAWER = 30;

// Full-height side drawer (right edge) listing recent admin notifications.
export default function AdminNotificationDropdown({ onClose }) {
  const navigate = useNavigate();
  const { notifications, isLoading, markAsRead, markAllAsRead, fetchNotifications } = useNotifications();
  const [tab, setTab] = useState('all');
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    fetchNotifications();
  }, [fetchNotifications]);

  // Slide-in animation + Esc to close + lock page scroll while open
  useEffect(() => {
    const raf = requestAnimationFrame(() => setVisible(true));
    const onKey = (e) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => {
    setVisible(false);
    setTimeout(onClose, 200);
  };

  const handleCardClick = (notif) => {
    onClose();
    if (notif.referenceId && notif.type === 'VENDOR_KYC') return navigate(`/admin/vendors/${notif.referenceId}`);
    if (notif.referenceId && notif.type === 'RIDER_KYC') return navigate(`/admin/delivery-partners?id=${notif.referenceId}`);
    navigate(TYPE_ROUTES[notif.type] || '/admin/notifications');
  };

  const all = notifications || [];
  const unreadCount = all.filter((n) => !n.isRead).length;
  const list = (tab === 'unread' ? all.filter((n) => !n.isRead) : all).slice(0, MAX_IN_DRAWER);

  return createPortal(
    <div className="fixed inset-0 z-[1000]">
      {/* Backdrop */}
      <div
        onClick={close}
        className={`absolute inset-0 bg-slate-900/30 backdrop-blur-[2px] transition-opacity duration-200 ${visible ? 'opacity-100' : 'opacity-0'}`}
      />

      {/* Drawer */}
      <aside
        role="dialog"
        aria-label="Notifications"
        className={`absolute top-0 right-0 h-full w-full sm:w-[420px] bg-slate-50 shadow-2xl flex flex-col transition-transform duration-200 ease-out ${
          visible ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        {/* Header */}
        <div className="bg-white border-b border-slate-200 px-5 pt-4 pb-3 shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-primary text-[22px]">notifications</span>
              <h3 className="font-black text-slate-900 text-[16px]">Notifications</h3>
              {unreadCount > 0 && (
                <span className="text-[11px] font-bold bg-red-500 text-white px-2 py-0.5 rounded-full">{unreadCount} new</span>
              )}
            </div>
            <button
              type="button"
              onClick={close}
              aria-label="Close notifications"
              className="w-9 h-9 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[20px]">close</span>
            </button>
          </div>

          <div className="mt-3 flex items-center justify-between">
            <div className="flex bg-slate-100 rounded-lg p-0.5 text-[12px] font-bold">
              {[
                { id: 'all', label: 'All' },
                { id: 'unread', label: `Unread${unreadCount ? ` (${unreadCount})` : ''}` },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`px-3 py-1.5 rounded-md cursor-pointer transition-colors ${
                    tab === t.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={markAllAsRead}
                className="text-[12px] text-slate-600 hover:text-primary font-semibold cursor-pointer flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[16px]">done_all</span>
                Mark all read
              </button>
            )}
          </div>
        </div>

        {/* List */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-2">
          {isLoading ? (
            <div className="p-8 flex justify-center">
              <div className="animate-spin rounded-full h-6 w-6 border-2 border-primary border-t-transparent"></div>
            </div>
          ) : list.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center text-slate-500 p-8">
              <span className="material-symbols-outlined text-[44px] text-slate-300 mb-2">notifications_off</span>
              <p className="text-[14px] font-bold text-slate-700">
                {tab === 'unread' ? "You're all caught up" : 'No notifications yet'}
              </p>
              <p className="text-[12px] mt-1">New alerts will show up here.</p>
            </div>
          ) : (
            list.map((notif) => (
              <NotificationItemCard
                key={notif._id}
                notif={notif}
                onMarkAsRead={markAsRead}
                onCardClick={handleCardClick}
              />
            ))
          )}
        </div>

        {/* Footer */}
        <div className="bg-white border-t border-slate-200 p-3 shrink-0">
          <button
            type="button"
            onClick={() => { onClose(); navigate('/admin/notifications'); }}
            className="w-full py-2.5 rounded-xl bg-primary/10 hover:bg-primary/15 text-primary font-bold text-[13px] cursor-pointer"
          >
            View all notifications
          </button>
        </div>
      </aside>
    </div>,
    document.body
  );
}
