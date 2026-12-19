// Saving and sharing files that the page generated itself (QR images, PDFs).
//
// In a normal browser this is a download link / the Web Share API. Inside the
// mobile app neither exists: a webview ignores blob downloads and has no
// navigator.share, so the Flutter shell does it (native_file_bridge.dart).
// App versions without that bridge get the image full screen to screenshot.
import { callNative, hasNativeShell } from '../services/nativeBridge';
import useUIStore from '../store/useUIStore';

const toast = (message, type) => useUIStore.getState().showSnackbar(message, type);

const isWebView = () => {
  const ua = navigator.userAgent || '';
  const iosWebView =
    /iPhone|iPad|iPod/.test(ua) && !/Safari\//.test(ua) && !window.navigator.standalone;
  return hasNativeShell() || /; wv\)/.test(ua) || iosWebView;
};

/** Older app versions have no file bridge, and may never answer the question. */
const appHandlesFiles = async () => {
  if (!hasNativeShell()) return false;
  const answer = await Promise.race([
    callNative('supportsFiles').catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
  ]);
  return answer === true;
};

/** Decoded by hand: fetch() of a data: URL is refused in some webviews. */
export const dataUrlToBlob = (dataUrl) => {
  const [head, body] = dataUrl.split(',');
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: head.match(/data:([^;]+)/)?.[1] || 'application/octet-stream' });
};

const toBlob = async (source) => {
  if (source instanceof Blob) return source;
  if (source.startsWith('data:')) return dataUrlToBlob(source);
  const res = await fetch(source);
  if (!res.ok) throw new Error(`Could not read file (${res.status})`);
  return res.blob();
};

const toNativePayload = async (blob, filename, extra) => {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { base64: dataUrl.split(',')[1], mimeType: blob.type, fileName: filename, ...extra };
};

/** Full-screen image with its details, for when it cannot be saved or sent. */
const showImageSheet = async (blob, { hint, text }) => {
  const imageUrl = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });

  const el = (tag, style, props = {}) => Object.assign(document.createElement(tag), props, { style });
  const button = (label, background, color, onclick) =>
    el('button', `flex:1;padding:12px;border-radius:12px;font-weight:700;font-size:13px;background:${background};color:${color}`, {
      type: 'button', textContent: label, onclick,
    });

  const sheet = el(
    'div',
    'position:fixed;inset:0;z-index:10000;background:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px;text-align:center;overflow-y:auto'
  );
  sheet.append(el('img', 'width:min(78vw,340px);height:auto', { src: imageUrl, alt: 'QR code' }));
  if (text) sheet.append(el('p', 'font-size:14px;font-weight:600;color:#0f172a;max-width:340px;overflow-wrap:anywhere', { textContent: text }));
  sheet.append(el('p', 'font-size:12.5px;color:#64748b;max-width:320px', { textContent: hint }));

  const actions = el('div', 'display:flex;gap:8px;width:100%;max-width:340px');
  if (text) {
    const message = encodeURIComponent(text);
    actions.append(
      button('WhatsApp', '#059669', '#fff', () => {
        // The app hands whatsapp:// to the installed app; browsers use the site.
        if (hasNativeShell()) window.location.href = `whatsapp://send?text=${message}`;
        else window.open(`https://wa.me/?text=${message}`, '_blank', 'noopener');
      })
    );
  }
  actions.append(button('Close', '#f1f5f9', '#0f172a', () => sheet.remove()));
  sheet.append(actions);
  document.body.append(sheet);
};

/** Save a Blob, data: URL or http(s) URL to the device. */
export const saveFile = async (source, filename) => {
  try {
    const blob = await toBlob(source);
    if (await appHandlesFiles()) {
      const result = await callNative('saveFile', await toNativePayload(blob, filename));
      if (result?.success) toast('Saved to your device.', 'success');
      else if (!result?.cancelled) toast('Could not save the file. Please try again.', 'error');
      return;
    }
    if (isWebView()) {
      if (blob.type.startsWith('image/')) {
        await showImageSheet(blob, { hint: 'Take a screenshot to save this image to your gallery.' });
      } else {
        toast('Please update the app to save files, or open ZeeBac in your phone browser.', 'info');
      }
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    // Revoking straight away cancels the download on some phones.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    console.error('Saving file failed:', err);
    toast('Could not save the file. Please try again.', 'error');
  }
};

/** Share an image with a message through the phone's share sheet. */
export const shareImage = async (source, { title, text, filename }) => {
  try {
    const blob = await toBlob(source);
    if (await appHandlesFiles()) {
      const result = await callNative('shareFile', await toNativePayload(blob, filename, { title, text }));
      if (!result?.success) toast('Could not open sharing. Please try again.', 'error');
      return;
    }
    if (navigator.share) {
      const file = new File([blob], filename, { type: blob.type });
      try {
        await navigator.share(navigator.canShare?.({ files: [file] }) ? { title, text, files: [file] } : { title, text });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return; // closed by the user
      }
    }
    await showImageSheet(blob, {
      text,
      hint: 'Send the details on WhatsApp, or take a screenshot to share the QR image.',
    });
  } catch (err) {
    console.error('Sharing failed:', err);
    toast('Could not share. Please try again.', 'error');
  }
};
