// Which UPI ID may customer payments be routed to for a vendor?
// Only a well-formed UPI ID that the vendor confirmed with OTP — never a guess,
// never ZeeBac's platform account. The decision is made here on the server from
// the database; any "verified" flag sent by a client is ignored.
import { validateUpi } from './documentValidators.js';

/** UPI IDs are case-insensitive; compare and store them lower-cased. */
export const canonicalUpi = (v) => String(v || '').trim().toLowerCase();

export const UPI_QR_MESSAGES = {
  UPI_MISSING: 'Add and verify your UPI ID in Bank Details to generate your Counter QR.',
  UPI_INVALID: 'Your UPI ID is not valid. Update and verify it in Bank Details to generate your Counter QR.',
  UPI_UNVERIFIED: 'Add and verify your UPI ID in Bank Details to generate your Counter QR.',
};

/**
 * Returns { status, upiId, code, message }:
 *   VERIFIED   — upiId is safe to put in a payment QR
 *   MISSING    — no UPI ID on file
 *   INVALID    — UPI ID on file is malformed
 *   UNVERIFIED — UPI ID was never confirmed, or changed since it was confirmed
 */
export const getVendorPayoutUpi = (vendor) => {
  const raw = vendor?.bankDetails?.upiId || '';
  const upiId = canonicalUpi(raw);
  if (!upiId) return { status: 'MISSING', upiId: null, code: 'UPI_MISSING', message: UPI_QR_MESSAGES.UPI_MISSING };
  if (validateUpi(upiId)) return { status: 'INVALID', upiId, code: 'UPI_INVALID', message: UPI_QR_MESSAGES.UPI_INVALID };
  const verified = canonicalUpi(vendor?.bankDetails?.upiVerifiedValue);
  if (!verified || verified !== upiId) {
    return { status: 'UNVERIFIED', upiId, code: 'UPI_UNVERIFIED', message: UPI_QR_MESSAGES.UPI_UNVERIFIED };
  }
  return { status: 'VERIFIED', upiId, code: null, message: null };
};

/** UPI link for one counter bill, with its amount filled in. */
export const buildPosBillUri = ({ upiId, storeName, billCode, amount }) =>
  `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(storeName || 'Zeebac Store')}&am=${Number(amount).toFixed(2)}&cu=INR&tr=${encodeURIComponent(billCode)}&tn=${encodeURIComponent(`Zeebac POS Bill ${billCode}`)}`;

/** Static Counter QR payload: no amount (customer enters it), store ID as reference. */
export const buildCounterQrUri = ({ upiId, storeName, zeebacId }) =>
  `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(storeName || 'ZeeBac Store')}&tr=${encodeURIComponent(zeebacId)}&tn=Zeebac%20Cashback&cu=INR`;
