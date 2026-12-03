// What the Counter QR modal may show. Pure so it can be tested without a browser.
//
// The QR may only be shown, downloaded or shared when it came from a successful
// server response. Any error — no verified UPI ID, network failure, server error
// — means no QR at all (never a locally generated substitute).

export const UPI_CODES = ['UPI_MISSING', 'UPI_INVALID', 'UPI_UNVERIFIED'];
export const NOT_VERIFIED_MESSAGE = 'Add and verify your UPI ID in Bank Details to generate your Counter QR.';
export const GENERIC_ERROR_MESSAGE = 'Could not generate your Counter QR. Check your connection and try again.';

/**
 * @returns {{ state: 'READY'|'LOADING'|'NEEDS_UPI'|'ERROR', canUseQr: boolean, message: string|null }}
 */
export function getCounterQrView({ qrImageUrl, isLoading, error }) {
  if (error) {
    const body = error?.response?.data || {};
    if (UPI_CODES.includes(body.code)) {
      return { state: 'NEEDS_UPI', canUseQr: false, message: body.message || NOT_VERIFIED_MESSAGE };
    }
    return { state: 'ERROR', canUseQr: false, message: GENERIC_ERROR_MESSAGE };
  }
  if (qrImageUrl) return { state: 'READY', canUseQr: true, message: null };
  if (isLoading) return { state: 'LOADING', canUseQr: false, message: null };
  return { state: 'ERROR', canUseQr: false, message: GENERIC_ERROR_MESSAGE };
}
