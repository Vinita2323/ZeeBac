import { useState, useEffect, useCallback } from 'react';

export const DEFAULT_OTP_EXPIRY_SECONDS = 300; // 5 minutes
export const DEFAULT_OTP_RESEND_SECONDS = 45;

export function formatOtpCountdown(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Shared resend cooldown + OTP expiry countdown hook used across every panel
 * (Customer, Vendor/Partner, Delivery Partner, Bank/UPI verification, Delete Account).
 */
export default function useOtpTimers({
  active = true,
  initialExpirySeconds = DEFAULT_OTP_EXPIRY_SECONDS,
  initialResendSeconds = DEFAULT_OTP_RESEND_SECONDS,
} = {}) {
  const [expirySeconds, setExpirySeconds] = useState(initialExpirySeconds);
  const [resendSeconds, setResendSeconds] = useState(initialResendSeconds);

  useEffect(() => {
    if (!active) return undefined;
    if (expirySeconds <= 0 && resendSeconds <= 0) return undefined;

    const timer = setInterval(() => {
      setExpirySeconds((prev) => (prev > 0 ? prev - 1 : 0));
      setResendSeconds((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);

    return () => clearInterval(timer);
  }, [active, expirySeconds, resendSeconds]);

  const startTimers = useCallback((payload = {}) => {
    const nextExpiry = Number(payload?.expiresInSeconds);
    const nextResend = Number(payload?.resendAfterSeconds);
    setExpirySeconds(
      Number.isFinite(nextExpiry) && nextExpiry > 0 ? Math.floor(nextExpiry) : DEFAULT_OTP_EXPIRY_SECONDS
    );
    setResendSeconds(
      Number.isFinite(nextResend) && nextResend >= 0 ? Math.floor(nextResend) : DEFAULT_OTP_RESEND_SECONDS
    );
  }, []);

  const clearTimers = useCallback(() => {
    setExpirySeconds(0);
    setResendSeconds(0);
  }, []);

  return {
    expirySeconds,
    resendSeconds,
    isExpired: expirySeconds <= 0,
    canResend: resendSeconds <= 0,
    formattedExpiry: formatOtpCountdown(expirySeconds),
    startTimers,
    clearTimers,
  };
}
