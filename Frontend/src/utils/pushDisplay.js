// Shows an FCM push as a system (Windows / Android) notification from the page
// while Zeebac is open. Chrome hands a push to the page's onMessage handler
// whenever a Zeebac tab is open and visible; when the window is minimised or
// the tab is in the background it goes to the service worker's
// onBackgroundMessage instead. Both paths build the alert the same way (same
// title, body, logo, tag and dedup key as public/firebase-messaging-sw.js), so
// a push handled twice replaces the first copy instead of stacking.

const LOGO = '/Logo (6).png';
const RING_KINDS = ['NEW_ORDER', 'NEW_DELIVERY_ORDER', 'RIDER_ORDER_ASSIGNED'];

export const pushDedupKey = (data, title, body) =>
  data.notificationId ? `n:${data.notificationId}`
  : data.broadcastId ? `b:${data.broadcastId}`
  : data.updateId ? `u:${data.updateId}`
  : `c:${title}::${body}`;

export const buildPushNotification = (payload = {}) => {
  const data = { ...(payload.data || {}) };
  const title = data.title || payload.notification?.title || 'Zeebac';
  const body = data.body || data.message || payload.notification?.body || 'You have a new update';
  const isNewOrder = RING_KINDS.includes(data.kind);
  const isDeliveryOffer = data.kind === 'NEW_DELIVERY_ORDER';
  const dedupKey = pushDedupKey(data, title, body);
  const tag =
    data.tag ||
    (isNewOrder && data.orderId
      ? `zeebac-new-order-${data.orderId}`
      : `zeebac-${data.notificationId || data.broadcastId || data.updateId || `${title}::${body}`}`);

  return {
    title,
    dedupKey,
    options: {
      body,
      icon: LOGO,
      badge: LOGO,
      tag,
      // silent:false plays the operating system's own notification sound
      // (the Windows default chime on desktop Chrome).
      silent: false,
      renotify: true,
      requireInteraction: isNewOrder,
      vibrate: isNewOrder ? [400, 150, 400, 150, 400, 150, 400] : [200, 100, 200, 100, 200],
      data: { ...data, __dedupKey: dedupKey },
      actions: isNewOrder
        ? [
            { action: 'open-order', title: isDeliveryOffer ? 'View & Accept' : 'Accept / Reject' },
            { action: 'dismiss', title: 'Later' },
          ]
        : undefined,
    },
  };
};

const shownAt = new Map();

/** Show the push through the service worker registration. Resolves true if a new alert went up. */
export const showForegroundPush = async (payload) => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return false;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;

  const { title, options, dedupKey } = buildPushNotification(payload);
  const now = Date.now();
  for (const [k, at] of shownAt) if (now - at > 5 * 60 * 1000) shownAt.delete(k);
  // Already handed to the system tray (another listener in this tab got it first).
  if (shownAt.has(dedupKey)) return true;
  shownAt.set(dedupKey, now);

  // Hand it to the push service worker first: it is one instance for every open
  // Zeebac tab and for background pushes, so its dedup memory sees every copy
  // and the alert goes up exactly once.
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const worker = registration?.active;
    if (worker && /firebase-messaging-sw/.test(worker.scriptURL)) {
      const ok = await new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(false), 3000);
        channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(Boolean(e.data?.ok)); };
        worker.postMessage({ type: 'zeebac-show-push', data: payload.data || {} }, [channel.port2]);
      });
      if (ok) return true;
    }
  } catch { /* fall back to showing it from the page */ }

  try {
    const registration = await navigator.serviceWorker.ready;
    const open = await registration.getNotifications().catch(() => []);
    if (open.some((n) => n.data && n.data.__dedupKey === dedupKey)) return true;
    // Actions are only allowed on notifications shown by a service worker,
    // which this is.
    try {
      await registration.showNotification(title, options);
    } catch (optErr) {
      // A browser that rejects one of the extras (actions, vibrate, renotify)
      // still gets the plain system notification.
      console.warn('Retrying notification without extras', optErr);
      await registration.showNotification(title, { body: options.body, icon: options.icon, tag: options.tag, data: options.data });
    }
    return true;
  } catch (err) {
    console.warn('Could not show foreground notification', err);
    return false;
  }
};
