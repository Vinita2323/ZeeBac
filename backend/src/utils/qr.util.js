import jwt from 'jsonwebtoken';

// Separate secret from the auth tokens on purpose — rotating/revoking QR
// tokens shouldn't force every logged-in session to re-authenticate, and
// vice versa. Falls back to the access-token secret only so a fresh clone
// of the repo doesn't hard-crash before QR_TOKEN_SECRET is set.
const DEV_FALLBACK_QR_SECRET = 'zeebac_default_qr_secret_key_fallback_2026';

const QR_TOKEN_SECRET = process.env.QR_TOKEN_SECRET || process.env.JWT_ACCESS_SECRET || DEV_FALLBACK_QR_SECRET;

/**
 * Refuse to run in production on the public fallback secret.
 *
 * QR tokens carry a `zeebacId` and are trusted by the vendor scanner to
 * identify a customer. The fallback secret is committed to this repo, so
 * anyone holding a copy could mint a valid QR for any customer and transact
 * as them. In development that trade is worth it — a fresh clone boots
 * without configuration — but in production it is a full account-impersonation
 * hole, so we fail at startup rather than serve forgeable QRs.
 *
 * Called once from the server entrypoint; throwing here stops the boot.
 */
export const assertQrSecretConfigured = ({ env = process.env, log = console } = {}) => {
  if (env.NODE_ENV !== 'production') return { ok: true, usingFallback: QR_TOKEN_SECRET === DEV_FALLBACK_QR_SECRET };

  if (!env.QR_TOKEN_SECRET && !env.JWT_ACCESS_SECRET) {
    throw new Error(
      'QR_TOKEN_SECRET is not set. Refusing to start in production on the built-in fallback secret, ' +
        'which is public in the repository and would let anyone forge a customer QR code. ' +
        'Set QR_TOKEN_SECRET to a long random value.'
    );
  }

  if (!env.QR_TOKEN_SECRET) {
    log.warn?.(
      '[qr] QR_TOKEN_SECRET is not set; falling back to JWT_ACCESS_SECRET. ' +
        'Set a dedicated QR_TOKEN_SECRET so QR tokens can be rotated without invalidating every login session.'
    );
    return { ok: true, usingFallback: false, sharingAuthSecret: true };
  }

  return { ok: true, usingFallback: false };
};

// A vendor's QR is meant to be displayed on a counter/screen for many
// customers to scan over a business day, so it gets a long TTL.
export const VENDOR_QR_TTL_SECONDS = 24 * 60 * 60; // 24h

// A customer's QR is shown live, once, at checkout for a vendor to scan —
// short-lived so a screenshot of it can't be reused later or by someone else.
export const CUSTOMER_QR_TTL_SECONDS = 15 * 60; // 15m

export const signQrToken = ({ type, id, zeebacId }, ttlSeconds) =>
  jwt.sign({ type, id, zeebacId }, QR_TOKEN_SECRET, { expiresIn: ttlSeconds });

// Throws (jwt.verify's own errors: TokenExpiredError / JsonWebTokenError) if
// the token is invalid, tampered with, or expired.
export const verifyQrToken = (token) => jwt.verify(token, QR_TOKEN_SECRET);

// A signed token is always three dot-separated base64url segments — no
// legitimate Zeebac ID (ZBV-1234 / ZBC-1234) or phone number ever contains a
// dot, so this reliably tells "this came from a scanned QR" apart from
// "this was typed in manually" without changing the manual-entry UX at all.
export const looksLikeQrToken = (value) => typeof value === 'string' && value.split('.').length === 3;
