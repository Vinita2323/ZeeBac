import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/**
 * Scan-to-pay QR for a upi:// payment link (payee, amount and reference are
 * already inside it). Rendered locally — the payment link never leaves the
 * browser. Any UPI app (GPay, PhonePe, Paytm, BHIM) can scan it.
 */
export default function UpiQrCode({ upiUri, size = 200, className = '' }) {
  const [src, setSrc] = useState(null);

  useEffect(() => {
    let alive = true;
    if (!upiUri) {
      setSrc(null);
      return undefined;
    }
    QRCode.toDataURL(upiUri, { width: size * 2, margin: 1, color: { dark: '#1e1b4b', light: '#ffffff' } })
      .then((url) => alive && setSrc(url))
      .catch(() => alive && setSrc(null));
    return () => {
      alive = false;
    };
  }, [upiUri, size]);

  if (!src) return null;
  return (
    <img
      src={src}
      alt="Scan with any UPI app to pay"
      width={size}
      height={size}
      className={`mx-auto rounded-xl border border-slate-200 bg-white p-2 ${className}`}
    />
  );
}
