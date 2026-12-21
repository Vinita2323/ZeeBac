// Firebase Cloud Messaging Service Worker
// Handles background push notifications when the app is closed/in background

importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyAAScPjwJ9iRxixhTpr63fmgi1seA2zKMI",
  authDomain: "zeebac-e96fb.firebaseapp.com",
  projectId: "zeebac-e96fb",
  storageBucket: "zeebac-e96fb.firebasestorage.app",
  messagingSenderId: "230717734580",
  appId: "1:230717734580:web:81f74fd072555464a461e1",
  measurementId: "G-KHXPMT5Y25"
});

const messaging = firebase.messaging();

// One alert per notification, however many copies of the push reach this phone.
// A phone can hold several FCM tokens that share one browser push subscription
// (Firebase gets a new installation id after its data is reset, the
// subscription stays), and the server sends to each of them, so the same push
// arrives two or three times within a second. Remember what was shown, and
// also check what is still in the notification shade.
const recentlyShown = new Map();
const DEDUP_WINDOW_MS = 5 * 60 * 1000;

const dedupKeyOf = (data, title, body) =>
  data.notificationId ? `n:${data.notificationId}`
  : data.broadcastId ? `b:${data.broadcastId}`
  : data.updateId ? `u:${data.updateId}`
  : `c:${title}::${body}`;

const alreadyShown = async (key, tag) => {
  const now = Date.now();
  for (const [k, at] of recentlyShown) if (now - at > DEDUP_WINDOW_MS) recentlyShown.delete(k);
  if (recentlyShown.has(key)) return true;
  recentlyShown.set(key, now);
  try {
    // Look at everything in the shade, not only this tag: a copy shown under
    // another tag (older app version, other worker) is still the same alert.
    const open = await self.registration.getNotifications();
    const copies = open.filter((n) => n.data && n.data.__dedupKey === key);
    const sameTag = copies.some((n) => n.tag === tag);
    copies.filter((n) => n.tag !== tag).forEach((n) => n.close());
    return sameTag;
  } catch {
    return false;
  }
};

// Handle background messages when app is closed / in background
messaging.onBackgroundMessage((payload) => {
  console.log('[firebase-messaging-sw.js] Background message received:', payload);

  // Firebase has already shown a message that carries a `notification` block
  // (for example one sent from the Firebase console); showing it here too is
  // what used to double every alert.
  if (payload.notification) return;
  return displayPush(payload.data || {});
});

// An open Zeebac tab hands its foreground pushes here (see src/utils/pushDisplay.js)
// so every alert is shown by this one worker with one dedup memory, whether the
// window is visible, minimised or closed, and whichever panel the tab shows.
self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'zeebac-show-push') return;
  const port = event.ports && event.ports[0];
  const done = displayPush(msg.data || {})
    .then(() => port && port.postMessage({ ok: true }))
    .catch(() => port && port.postMessage({ ok: false }));
  if (event.waitUntil) event.waitUntil(done);
});

function displayPush(data) {
  const title = data.title || '🔔 Zeebac';
  const body = data.body || data.message || 'You have a new update';

  // A new store order is the one alert the seller cannot afford to scroll past,
  // and it is the case where the app is most often closed. Make it sticky, give
  // it a longer alarm pattern and a direct way into the accept/reject card,
  // and key it to the order so repeated pushes replace rather than stack.
  // Same treatment for a store's new order and a rider's delivery offer: both
  // are time-critical, both are usually missed because the app is closed, and
  // both are acted on by opening the app.
  const isNewOrder = ['NEW_ORDER', 'NEW_DELIVERY_ORDER', 'RIDER_ORDER_ASSIGNED'].includes(data.kind);
  const isDeliveryOffer = data.kind === 'NEW_DELIVERY_ORDER';

  const notificationOptions = {
    body,
    icon: '/Logo (6).png',
    badge: '/Logo (6).png',
    data,
    vibrate: isNewOrder
      ? [400, 150, 400, 150, 400, 150, 400]
      : [200, 100, 200, 100, 200],
    tag: data.tag || (isNewOrder && data.orderId ? `zeebac-new-order-${data.orderId}` : `zeebac-${data.notificationId || data.broadcastId || data.updateId || `${title}::${body}`}`),
    renotify: true,
    // silent:false = the operating system's own sound (Windows default chime).
    // Stays on screen until the seller acts on it, instead of auto-dismissing
    // while the phone is in a pocket.
    requireInteraction: isNewOrder,
    silent: false,
    actions: isNewOrder
      ? [
          { action: 'open-order', title: isDeliveryOffer ? 'View & Accept' : 'Accept / Reject' },
          { action: 'dismiss', title: 'Later' },
        ]
      : undefined,
  };

  const dedupKey = dedupKeyOf(data, title, body);
  notificationOptions.data = { ...data, __dedupKey: dedupKey };
  // Every push must end with a notification on screen. If the handler shows
  // nothing, Chrome posts its own blank "Zeebac — updated in the background"
  // alert instead. So a repeat copy is not dropped: it silently replaces the
  // first one (same tag, no sound, no vibration, no re-alert).
  return alreadyShown(dedupKey, notificationOptions.tag)
    .catch(() => false)
    .then((seen) => {
      const options = seen
        ? { ...notificationOptions, renotify: false, silent: true, vibrate: undefined }
        : notificationOptions;
      return self.registration.showNotification(title, options);
    })
    .catch(() => self.registration.showNotification(title, { body, icon: '/Logo (6).png', data }));
}

// Handle tap on system notification in mobile notification shade / lock screen
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};

  // "Later" on a new-order alert: close it and do not open the app.
  if (event.action === 'dismiss') return;

  // Which panel this alert belongs to. `recipientType` is what the server
  // stamps on the notification; `role` is the older key some senders use.
  const rawPanel = data.recipientType || data.role || 'customer';
  const panel =
    rawPanel === 'admin' || rawPanel === 'super_admin'
      ? 'admin'
      : rawPanel === 'vendor'
      ? 'vendor'
      : rawPanel === 'delivery' || rawPanel === 'rider' || rawPanel === 'delivery_partner'
      ? 'rider'
      : 'customer';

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
  const WALLET = {
    admin: '/admin/transactions',
    vendor: '/vendor/wallet',
    rider: '/delivery/pocket',
    customer: '/wallet',
  };
  // Admin alert type → the admin screen that acts on it.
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
    INVENTORY_EXPIRY_ALERT: '/admin/supply-chain',
  };

  let targetUrl = HOME[panel];

  // An explicit destination from the server wins, but only when it is a path
  // inside this panel — otherwise it is some other panel's link and following
  // it would drop, say, an admin into the customer app.
  const explicit = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : null;
  const explicitBelongs =
    explicit &&
    ((panel === 'admin' && explicit.indexOf('/admin') === 0) ||
      (panel === 'vendor' && explicit.indexOf('/vendor') === 0) ||
      (panel === 'rider' && explicit.indexOf('/delivery') === 0) ||
      (panel === 'customer' && !/^\/(admin|vendor|delivery)/.test(explicit)));

  if (explicitBelongs) {
    targetUrl = explicit;
  } else if (panel === 'admin') {
    if (data.referenceId && data.type === 'VENDOR_KYC') {
      targetUrl = '/admin/vendors/' + data.referenceId;
    } else if (data.referenceId && data.type === 'RIDER_KYC') {
      targetUrl = '/admin/delivery-partners?id=' + data.referenceId;
    } else if (data.referenceId && data.type === 'NEW_USER') {
      targetUrl = '/admin/users/' + data.referenceId;
    } else {
      targetUrl = ADMIN_TYPE_ROUTES[data.type] || HOME.admin;
    }
  } else if (data.isChat === 'true' || data.conversationId) {
    targetUrl = CHAT[panel];
    if (data.conversationId && (panel === 'vendor' || panel === 'customer')) {
      targetUrl += '?c=' + encodeURIComponent(data.conversationId);
    }
  } else if (data.referenceType === 'transaction' || data.type === 'credit' || data.type === 'cashback_credited') {
    targetUrl = WALLET[panel];
  } else if (panel === 'rider' && (data.type === 'rider_payout' || data.type === 'rider_cash')) {
    targetUrl = WALLET.rider;
  } else if (panel === 'rider' && (data.type === 'rider_order' || data.referenceType === 'Order')) {
    targetUrl = '/delivery/dashboard';
  }

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
