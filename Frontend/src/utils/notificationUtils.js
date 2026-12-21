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

  // Save token to backend API (mobile save endpoint + role endpoint)
  try {
    await apiClient.post('/v1/fcm-tokens/mobile/save', { token, role, deviceType: 'mobile' });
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
    console.log(`FCM token successfully registered at /v1/fcm-tokens/mobile/save for role: ${role}`);
  } catch (saveErr) {
    console.warn(`Could not save FCM token to backend for role ${role}:`, saveErr?.response?.data?.message || saveErr.message);
  }

  return token;
};

// Inside the Android/iOS wrapper. A webview has no Web Push, so the browser
// token path below never worked there; the wrapper hands over the phone's
// native FCM token instead, which also rings new orders while the app is shut.
const getNativePushToken = async () => {
  const res = await callNative('getPushToken');
  return res && typeof res === 'object' && res.token ? String(res.token) : null;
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
  try {
    if (hasNativeShell()) {
      const nativeToken = await getNativePushToken();
      if (nativeToken) return await saveTokenForRole(role, nativeToken);
      // No native push in this build of the wrapper: fall through to the web path.
    }

    if (typeof window === 'undefined' || !('Notification' in window)) {
      console.log('This browser does not support web notifications');
      return null;
    }

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      console.log('Notification permission was not granted:', permission);
      return null;
    }

    if (!messaging) {
      console.log('Firebase Messaging is not initialized');
      return null;
    }

    let registration = null;
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
        console.log('Firebase Service Worker registered successfully:', registration.scope);
        // getToken() fails with "no active Service Worker" if called before the worker activates
        // (always the case the very first time someone allows notifications).
        await waitForActiveWorker(registration);
      } catch (swErr) {
        console.warn('Service worker registration fallback:', swErr);
      }
    }

    const tokenOptions = {
      ...(VAPID_KEY ? { vapidKey: VAPID_KEY } : {}),
      ...(registration ? { serviceWorkerRegistration: registration } : {}),
    };
    const token = await getToken(messaging, tokenOptions);
    if (!token) {
      console.log('No FCM token obtained from Firebase');
      return null;
    }

    console.log('🔑 FCM Token obtained successfully:', token);

    return await saveTokenForRole(role, token);
  } catch (error) {
    console.error('Error requesting FCM notification permission:', error);
    return null;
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

