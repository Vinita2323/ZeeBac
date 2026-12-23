/**
 * Where a notification should open, per panel.
 *
 * Every panel (customer, vendor, admin, rider) has its own notification
 * screens and its own deep-link targets. The in-app heads-up toast, the
 * native OS notification and the service worker all resolve destinations
 * through here so an admin alert can never drop the admin into the customer
 * app — which is what happened while the only branch was `isVendor ? … : …`.
 */

// Admin notification type → admin screen that acts on it.
const ADMIN_TYPE_ROUTES = {
  VENDOR_KYC: '/admin/vendors',
  RIDER_KYC: '/admin/delivery-partners',
  NEW_USER: '/admin/users',
  FRAUD_ALERT: '/admin/fraud',
  HIGH_VALUE_REQUEST: '/admin/fraud',
  SUPPORT_TICKET: '/admin/support',
  RETURN_REQUEST: '/admin/returns',
  RETURN_PICKUP_PAID: '/admin/returns',
  PAYOUT_REQUEST: '/admin/payouts',
  RIDER_CASH_DEPOSIT: '/admin/rider-settlements',
  COIN_TOPUP_REQUEST: '/admin/coins',
  INVENTORY_EXPIRY_ALERT: '/admin/supply-chain',
};

/** Normalises every role spelling used across the app to one of 4 panels. */
export const panelOf = (role) => {
  if (role === 'admin' || role === 'super_admin') return 'admin';
  if (role === 'vendor') return 'vendor';
  if (role === 'delivery' || role === 'rider' || role === 'delivery_partner') return 'rider';
  return 'customer';
};

const HOME = {
  admin: '/admin/notifications',
  vendor: '/vendor/notifications',
  rider: '/delivery/updates',
  customer: '/notifications',
};

const CHAT = {
  admin: '/admin/support',
  vendor: '/vendor/chat',
  rider: '/delivery/dashboard',
  customer: '/chat',
};

/** The chat screen, opened on one conversation when its id is known. */
const chatRouteFor = (panel, conversationId) =>
  conversationId && (panel === 'vendor' || panel === 'customer')
    ? `${CHAT[panel]}?c=${encodeURIComponent(String(conversationId))}`
    : CHAT[panel];

const WALLET = {
  admin: '/admin/transactions',
  vendor: '/vendor/wallet',
  rider: '/delivery/pocket',
  customer: '/wallet',
};

/**
 * @param {object} notif  A Notification document (or an FCM data payload).
 * @param {string} role   The signed-in user's role.
 * @returns {string} An in-app path, always inside the caller's own panel.
 */
export const resolveNotificationRoute = (notif = {}, role) => {
  const panel = panelOf(role);
  const type = notif.type;
  const refType = notif.referenceType;
  const refId = notif.referenceId;

  // A destination the server picked explicitly always wins, but only when it
  // belongs to this panel — otherwise it is another panel's link.
  const explicitRaw = notif.url || notif.data?.url;
  const explicit = typeof explicitRaw === 'string' && explicitRaw.startsWith('/') ? explicitRaw : null;
  if (explicit) {
    const belongs =
      (panel === 'admin' && explicit.startsWith('/admin')) ||
      (panel === 'vendor' && explicit.startsWith('/vendor')) ||
      (panel === 'rider' && explicit.startsWith('/delivery')) ||
      (panel === 'customer' && !/^\/(admin|vendor|delivery)/.test(explicit));
    if (belongs) return explicit;
  }

  if (panel === 'admin') {
    // Deep-link straight to the record the alert is about where admin has a
    // detail screen for it; otherwise to the screen that handles the type.
    if (refId && type === 'VENDOR_KYC') return `/admin/vendors/${refId}`;
    if (refId && type === 'RIDER_KYC') return `/admin/delivery-partners?id=${refId}`;
    if (refId && type === 'NEW_USER') return `/admin/users/${refId}`;
    return ADMIN_TYPE_ROUTES[type] || HOME.admin;
  }

  if (refType === 'conversation' || notif.isChat === 'true' || notif.conversationId || notif.data?.conversationId) {
    return chatRouteFor(panel, notif.conversationId || notif.data?.conversationId || (refType === 'conversation' ? refId : null));
  }
  if (refType === 'transaction' || type === 'credit' || type === 'cashback_credited') return WALLET[panel];
  if (panel === 'rider' && (type === 'rider_order' || refType === 'Order')) return '/delivery/dashboard';
  if (panel === 'rider' && (type === 'rider_payout' || type === 'rider_cash')) return WALLET.rider;

  return HOME[panel];
};

export const notificationHomeRoute = (role) => HOME[panelOf(role)];
export const notificationChatRoute = (role, conversationId) => chatRouteFor(panelOf(role), conversationId);
