// ─────────────────────────────────────────────────────────────
// Indian document number validators.
// KEEP IN SYNC with Frontend/src/utils/documentValidators.js
//
// Each validateX(value, { required }) returns an error message string,
// or null when the value is valid (or empty and not required).
// Each normalizeX(value) returns the canonical stored form.
// ─────────────────────────────────────────────────────────────

const str = (v) => (v === undefined || v === null ? '' : String(v));

// ── Verhoeff checksum (used by UIDAI for Aadhaar) ──
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const verhoeffValid = (num) => {
  let c = 0;
  const digits = num.split('').reverse().map(Number);
  for (let i = 0; i < digits.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][digits[i]]];
  }
  return c === 0;
};

// ── Normalizers ──
export const normalizeAadhaar = (v) => str(v).replace(/\D/g, '');
export const normalizePan = (v) => str(v).replace(/\s/g, '').toUpperCase();
export const normalizeDrivingLicence = (v) => str(v).replace(/[\s-]/g, '').toUpperCase();
export const normalizeVehicleNo = (v) => str(v).replace(/[\s-]/g, '').toUpperCase();
export const normalizeGst = (v) => str(v).replace(/\s/g, '').toUpperCase();
export const normalizeFssai = (v) => str(v).replace(/\D/g, '');
export const normalizeIfsc = (v) => str(v).replace(/\s/g, '').toUpperCase();
export const normalizeAccountNumber = (v) => str(v).replace(/\s/g, '');
export const normalizeUpi = (v) => str(v).trim();

// ── Validators ──
export const validateAadhaar = (v, { required = false } = {}) => {
  const n = normalizeAadhaar(v);
  if (!n) return required ? 'Aadhaar number is required' : null;
  if (n.length !== 12) return 'Aadhaar number must be exactly 12 digits';
  if (!/^[2-9]/.test(n)) return 'Aadhaar number cannot start with 0 or 1';
  if (!verhoeffValid(n)) return 'Invalid Aadhaar number. Please check and re-enter';
  return null;
};

export const validatePan = (v, { required = false } = {}) => {
  const n = normalizePan(v);
  if (!n) return required ? 'PAN number is required' : null;
  // 4th char = holder type (P individual, C company, H HUF, F firm, A AOP, T trust, B BOI, L local auth, J juridical, G govt)
  if (!/^[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z]$/.test(n)) {
    return 'Invalid PAN. Format: ABCPE1234F (5 letters, 4 digits, 1 letter)';
  }
  return null;
};

export const validateDrivingLicence = (v, { required = false } = {}) => {
  const n = normalizeDrivingLicence(v);
  if (!n) return required ? 'Driving licence number is required' : null;
  // SS RR YYYY NNNNNNN  → 2 letters (state) + 2 digits (RTO) + 4-digit year + 7 digits = 15 chars
  if (!/^[A-Z]{2}[0-9]{2}(19|20)[0-9]{2}[0-9]{7}$/.test(n)) {
    return 'Invalid driving licence number. Format: UP32 20190012345 (15 characters)';
  }
  return null;
};

export const validateVehicleNo = (v, { required = false } = {}) => {
  const n = normalizeVehicleNo(v);
  if (!n) return required ? 'Vehicle registration number is required' : null;
  const standard = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{1,4}$/; // UP32AB1234, DL3C1234
  const bharat = /^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/; // 22BH1234AB
  if (!standard.test(n) && !bharat.test(n)) {
    return 'Invalid vehicle number. Format: UP32 AB 1234';
  }
  return null;
};

export const validateGst = (v, { required = false } = {}) => {
  const n = normalizeGst(v);
  if (!n) return required ? 'GST number is required' : null;
  if (!/^[0-3][0-9][A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(n)) {
    return 'Invalid GSTIN. Format: 22ABCDE1234F1Z5 (15 characters)';
  }
  return null;
};

export const validateFssai = (v, { required = false } = {}) => {
  const n = normalizeFssai(v);
  if (!n) return required ? 'FSSAI licence number is required' : null;
  if (!/^[1-2][0-9]{13}$/.test(n)) return 'FSSAI licence number must be exactly 14 digits';
  return null;
};

export const validateIfsc = (v, { required = false } = {}) => {
  const n = normalizeIfsc(v);
  if (!n) return required ? 'IFSC code is required' : null;
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(n)) return 'Invalid IFSC code. Format: SBIN0001234 (5th character is 0)';
  return null;
};

export const validateAccountNumber = (v, { required = false } = {}) => {
  const n = normalizeAccountNumber(v);
  if (!n) return required ? 'Bank account number is required' : null;
  if (!/^[0-9]{9,18}$/.test(n)) return 'Bank account number must be 9 to 18 digits';
  return null;
};

export const validateUpi = (v, { required = false } = {}) => {
  const n = normalizeUpi(v);
  if (!n) return required ? 'UPI ID is required' : null;
  if (!/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/.test(n)) return 'Invalid UPI ID. Format: name@bank';
  return null;
};

/**
 * Run several checks; returns { field: message } for failures (empty object = all valid).
 * checks: [[fieldName, validatorFn, value, options], ...]
 */
export const collectDocumentErrors = (checks) => {
  const errors = {};
  for (const [field, fn, value, opts] of checks) {
    const msg = fn(value, opts);
    if (msg) errors[field] = msg;
  }
  return errors;
};
