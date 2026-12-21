import { getToken, onMessage, deleteToken } from 'firebase/messaging';
import { messaging } from '../config/firebase.js';
import { apiClient, AdminAPI } from '../services/api.js';
import { hasNativeShell, callNative } from '../services/nativeBridge.js';

const VAPID_KEY = import.meta.env.VITE_FIREBASE_VAPID_KEY;

const waitForActiveWorker = (registration, timeoutMs = 10000) =>
  new Promise((resolve) => {
    if (!registration || registration.active) return resolve();
    const worker = registration.installing || registration.waiting;
    if (!worker) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated') {
        clearTimeout(timer);
        resolve();
      }
    });
  });

// localStorage key holding the FCM token a given role registered. The rider app
// already used 'zeebac_delivery_fcm_token'; the same shape now covers every role.
export const pushTokenKey = (role = 'customer') => `zeebac_${role}_fcm_token`;

export const getStoredPushToken = (role = 'customer') => {
  try {
    return localStorage.getItem(pushTokenKey(role));
  } catch {
    return null;
  }
};

/**
 * Forget this device's push token on sign-out.
 *
 * Returns the token that was registered so the caller can send it to the server
 * for removal, and deletes it with Firebase so the browser stops receiving
 * pushes for it at all. Deleting the Firebase token is per-device, not
 * per-role, so it only runs when no other role is still signed in on this
 * device -- otherwise logging out of the partner app would mute the customer
 * app too.
 * @param {string} role
 * @param {{ deleteDeviceToken?: boolean }} options
 */
export const clearPushToken = async (role = 'customer', { deleteDeviceToken = false } = {}) => {
  const token = getStoredPushToken(role);
  try {
    localStorage.removeItem(pushTokenKey(role));
  } catch { /* storage unavailable — the server-side removal still happens */ }

  if (deleteDeviceToken && hasNativeShell()) {
    await callNative('deletePushToken').catch(() => null);
  }
  if (deleteDeviceToken && messaging) {
    try {
      await deleteToken(messaging);
    } catch (err) {
      console.warn('Could not delete device push token:', err?.message || err);
    }
  }
  return token;
};

/**
 * Request notification permission and save FCM token to backend
 * @param {string} role - 'customer' | 'vendor' | 'admin' | 'delivery'
 */
export const requestNotificationPermission = (role = 'customer') => {
  // Several screens ask at the same moment. Running them in parallel could
  // register one phone under two tokens, and every push then arrived twice.
  if (!registrations[role]) {
    registrations[role] = registerForPush(role).finally(() => { delete registrations[role]; });
  }
  return registrations[role];
};

const registrations = {};

// Why the last push sign-up on this device failed, in words a store owner or
// rider can act on. Read by the "Test order alert" button.
let lastPushProblem = '';
const fail = (msg) => { lastPushProblem = msg; return null; };
export const getLastPushProblem = () => lastPushProblem;


// Register a push token (browser or native) with the server for one role.
const saveTokenForRole = async (role, token) => {
  // Delivery partners: authenticated rider endpoint only (token saved on the rider account)
  if (role === 'delivery') {
    try {
      await apiClient.post('/delivery/fcm-token', { token });
      localStorage.setItem(pushTokenKey('delivery'), token);
    } catch (saveErr) {
      console.warn('Could not save rider push token:', saveErr?.response?.data?.message || saveErr.message);
      return null;
    }
    return token;
  }

  // The role's own endpoint is the one that matters, so it goes first and its
  // failure counts. The generic /v1 save used to run first: if it failed, the
  // store/customer endpoint was never called and the device stayed unregistered
  // with only a console warning.
  try {
    if (role === 'admin') {
      await AdminAPI.saveAdminFcmToken(token);
    } else if (role === 'vendor') {
      await apiClient.post('/vendor/fcm-token', { token });
    } else {
      await apiClient.post('/user/fcm-token', { token });
    }
    // Remember which token this role registered, so logout can hand it back
    // to the server to be unregistered. Without it the account kept receiving
    // pushes -- new orders included -- long after signing out.
    localStorage.setItem(pushTokenKey(role), token);
  } catch (saveErr) {
    console.warn(`Could not save FCM token to backend for role ${role}:`, saveErr?.response?.data?.message || saveErr.message);
    return null;
  }
  apiClient.post('/v1/fcm-tokens/mobile/save', { token, role, deviceType: 'mobile' }).catch(() => {});

  return token;
};

// Inside the Android/iOS wrapper. A webview has no Web Push, so the browser
// token path below never worked there; the wrapper hands over the phone's
// native FCM token instead, which also rings new orders while the app is shut.
let lastNativeError = '';
const getNativePushToken = async () => {
  const res = await callNative('getPushToken');
  lastNativeError = res && typeof res === 'object' ? String(res.error || '') : 'no_handler';
  return res && typeof res === 'object' && res.token ? String(res.token) : null;
};

// What the phone's Firebase said, in words a store owner or rider can act on.
const nativePushProblem = (code) => {
  if (code === 'permission_denied') return 'Notifications are turned off for the Zeebac app. Open phone Settings → Apps → Zeebac → Notifications, turn them on, then tap again.';
  if (code === 'firebase_unavailable') return 'This copy of the Zeebac app could not start Firebase. Reinstall the latest app from the store.';
  if (code === 'no_handler') return 'This version of the Zeebac app cannot receive notifications. Please install the latest app update.';
  if (/SERVICE_NOT_AVAILABLE|TIMEOUT|network/i.test(code)) return 'The phone could not reach Google to set up notifications. Check the internet (and Google Play services), then tap again.';
  return `The phone could not set up notifications (${code || 'no token'}). Restart the app and tap again.`;
};

// The native token can be replaced by Firebase at any time; re-register it.
if (typeof window !== 'undefined') {
  window.addEventListener('native:pushTokenRefresh', (e) => {
    const token = e?.detail;
    if (!token) return;
    for (const role of ['customer', 'vendor', 'admin', 'delivery']) {
      if (getStoredPushToken(role)) saveTokenForRole(role, token).catch(() => {});
    }
  });
}

const registerForPush = async (role) => {
  lastPushProblem = '';
  try {
    if (hasNativeShell()) {
      const nativeToken = await getNativePushToken();
      if (nativeToken) {
        const saved = await saveTokenForRole(role, nativeToken);
        return saved || fail('The phone gave a notification token but the server did not save it. Check your internet and try again.');
      }
      // Inside the app only native Firebase push can work: an Android WebView
      // has no Web Push, so trying the browser path here just ended in
      // "Could not set up notifications: unknown error". Say what the phone said.
      if (lastNativeError !== 'no_handler' || typeof window === 'undefined' || !('Notification' in window)) {
        console.warn('[push] native token unavailable:', lastNativeError);
        return fail(nativePushProblem(lastNativeError));
      }
    }

    if (typeof window === 'undefined' || !('Notification' in window)) {
      console.log('This browser does not support web notifications');
      return fail('This browser cannot show notifications. Open Zeebac in Chrome or install the Zeebac app.');
    }

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      console.log('Notification permission was not granted:', permission);
      return fail(permission === 'denied'
        ? 'Notifications are blocked for Zeebac. Turn them on in your phone/browser settings for this site, then try again.'
        : 'Notifications were not allowed. Tap the button again and choose Allow.');
    }

    if (!messaging) {
      console.log('Firebase Messaging is not initialized');
      return fail('Notifications are not available in this browser.');
    }

    let registration = null;
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
        // Exactly one push worker per phone. An older build let Firebase add
        // its own registration (scope /firebase-cloud-messaging-push-scope)
        // next to ours; each one showed every push, so alerts came in twice.
        try {
          const all = await navigator.serviceWorker.getRegistrations();
          await Promise.all(all
            .filter((r) => r.scope !== registration.scope && /firebase|messaging|push/i.test(r.scope + (r.active?.scriptURL || '')))
            .map((r) => r.unregister()));
        } catch { /* best effort */ }
        console.log('Firebase Service Worker registered successfully:', registration.scope);
        // getToken() fails with "no active Service Worker" if called before the worker activates
        // (always the case the very first time someone allows notifications).
        await waitForActiveWorker(registration);
      } catch (swErr) {
        console.warn('Service worker registration fallback:', swErr);
      }
    }

    // Firebase only accepts a real ServiceWorkerRegistration of this page's own
    // window (an `instanceof` check). Anything else -- a registration that was
    // swapped out mid-update, or one from another frame -- made getToken throw
    // "messaging/invalid-sw-registration" and the device never got a token.
    // Pass the current one if it is valid, otherwise let Firebase register
    // /firebase-messaging-sw.js itself.
    if (registration && 'serviceWorker' in navigator) {
      const current = await navigator.serviceWorker.getRegistration('/').catch(() => null);
      registration = current || registration;
    }
    const validRegistration =
      typeof ServiceWorkerRegistration !== 'undefined' && registration instanceof ServiceWorkerRegistration
        ? registration
        : null;
    const baseOptions = VAPID_KEY ? { vapidKey: VAPID_KEY } : {};
    let token;
    try {
      token = await getToken(messaging, {
        ...baseOptions,
        ...(validRegistration ? { serviceWorkerRegistration: validRegistration } : {}),
      });
    } catch (tokenErr) {
      if (!validRegistration || !/invalid-sw-registration|no active service worker/i.test(String(tokenErr?.code || tokenErr?.message))) throw tokenErr;
      console.warn('Retrying push token without our worker registration:', tokenErr?.message);
      token = await getToken(messaging, baseOptions);
    }
    if (!token) {
      console.log('No FCM token obtained from Firebase');
      return fail('Could not get a notification token from Firebase. Try again in a minute.');
    }

    console.log('🔑 FCM Token obtained successfully:', token);

    return await saveTokenForRole(role, token);
  } catch (error) {
    console.error('Error requesting FCM notification permission:', error);
    return fail(`Could not set up notifications: ${error?.code || error?.message || String(error) || 'unknown error'}`);
  }
};

/**
 * Listen for foreground push notifications (when app is open)
 */
export const onForegroundMessage = (callback) => {
  if (!messaging) return () => {};
  try {
    return onMessage(messaging, (payload) => {
      console.log('🔔 Foreground FCM notification received:', payload);
      if (callback) callback(payload);
    });
  } catch (err) {
    console.warn('Error listening to foreground FCM notifications:', err);
    return () => {};
  }
};

