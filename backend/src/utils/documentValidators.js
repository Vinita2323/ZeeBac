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
// Accepts the number with or without its dashes and stores it as printed.
export const normalizeUdyam = (v) => {
  const raw = str(v).replace(/\s/g, '').toUpperCase();
  const m = /^UDYAM([A-Z]{2})([0-9]{2})([0-9]{7})$/.exec(raw.replace(/-/g, ''));
  return m ? `UDYAM-${m[1]}-${m[2]}-${m[3]}` : raw;
};
export const normalizeIfsc = (v) => str(v).replace(/\s/g, '').toUpperCase();
export const normalizeAccountNumber = (v) => str(v).replace(/\s/g, '');
export const normalizeUpi = (v) => str(v).trim();

// ── Validators ──
// The UIDAI checksum: digit 12 is a Verhoeff check digit over the first 11.
export const aadhaarChecksumValid = (v) => {
  const n = normalizeAadhaar(v);
  return /^[2-9][0-9]{11}$/.test(n) && verhoeffValid(n);
};

// Length, first digit (0 and 1 are never issued) and checksum. Every genuine
// Aadhaar passes the checksum, so this blocks typos and most invented numbers.
// It does NOT prove the number was issued or belongs to this person; that needs
// a real KYC check (DigiLocker / UIDAI). For local testing use UIDAI's published
// test numbers, e.g. 9999 4105 7058.
export const validateAadhaar = (v, { required = false } = {}) => {
  const n = normalizeAadhaar(v);
  if (!n) return required ? 'Aadhaar number is required' : null;
  if (!/^[0-9]{12}$/.test(n)) return 'Aadhaar number must be exactly 12 digits';
  if (!/^[2-9]/.test(n)) return 'Aadhaar number cannot start with 0 or 1';
  if (!aadhaarChecksumValid(n)) return 'Invalid Aadhaar number. Please check the digits and try again';
  return null;
};

// Format only: 5 letters, 4 digits, 1 letter.
// The 4th character does encode a holder type, but the previous rule pinned it
// to one hand-written set of codes (PCHFATBLJG) and so rejected valid PANs
// outright -- including ABCDE1234F, the very example shown in the app's own
// placeholders. The holder-type character is not a format rule worth failing a
// registration on, and the GSTIN validator above already embeds a PAN as plain
// [A-Z]{5}[0-9]{4}[A-Z]; the two now agree.
export const validatePan = (v, { required = false } = {}) => {
  const n = normalizePan(v);
  if (!n) return required ? 'PAN number is required' : null;
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(n)) {
    return 'Invalid PAN. Format: ABCDE1234F (5 letters, 4 digits, 1 letter)';
  }
  return null;
};

export const validateDrivingLicence = (v, { required = false } = {}) => {
  const n = normalizeDrivingLicence(v);
  if (!n) return required ? 'Driving licence number is required' : null;

  // Indian DL numbers are NOT one single format. Every state issues
  // 2 letters (state) + 2 digits (RTO) + a serial that embeds a 4-digit
  // issue year, but the year's position differs:
  //   UP3220190012345  → SS RR YYYY NNNNNNN   (most states, year 5th-8th)
  //   AP0299999902020  → SS RR NNNNNNN YYYY   (Andhra Pradesh / Telangana, year last)
  // Serial length also varies between states, so the total runs 13-16
  // characters. The earlier rule only accepted year-in-the-middle at exactly
  // 15 characters, which rejected genuine AP/TS licences outright.
  if (!/^[A-Z]{2}[0-9]{11,14}$/.test(n)) {
    return 'Invalid driving licence number. Format: UP32 2019 0012345 (state code, RTO code, then digits)';
  }

  const rest = n.slice(4); // after state + 2-digit RTO
  const maxYear = new Date().getFullYear();
  const isPlausibleYear = (y) => {
    const year = Number(y);
    return year >= 1950 && year <= maxYear;
  };

  // The year must sit either immediately after the RTO code or at the very end.
  if (!isPlausibleYear(rest.slice(0, 4)) && !isPlausibleYear(rest.slice(-4))) {
    return 'Invalid driving licence number. It must contain the 4-digit year it was issued';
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

// FSSAI licence / registration numbers are exactly 14 digits. Only the first
// digit carries meaning that can be checked offline:
//   digit 1      1 or 2. Nothing else is issued.
//   digits 2-3   state code
//   digits 4-5   year of issue
//   digits 6-14  issuing-authority and sequence digits -- nothing to validate against
// The old rule enforced the same 14-digit + leading-1-or-2 shape but reported
// every failure as "must be exactly 14 digits", so a number of the right length
// that failed for any other reason was rejected with a message that did not say
// why. Each rule now reports itself, and a licence written with the usual
// spaces/dashes is normalised rather than refused.
export const validateFssai = (v, { required = false } = {}) => {
  const raw = str(v).trim();
  if (!raw) return required ? 'FSSAI licence number is required' : null;

  // Anything other than digits and the separators people actually type is a typo,
  // not something to silently strip -- stripping it used to turn "ABC123" into a
  // short number and then blame the length.
  if (/[^0-9\s-]/.test(raw)) {
    return 'FSSAI licence number must contain digits only (no letters or symbols)';
  }

  const n = normalizeFssai(raw);
  if (n.length !== 14) {
    return `FSSAI licence number must be exactly 14 digits (you entered ${n.length})`;
  }
  if (!/^[12]/.test(n)) {
    return 'FSSAI licence number must start with 1 or 2';
  }
  // No check digit exists, so only obvious placeholders can be refused:
  // one digit repeated after the first (10000000000000), or 1234...
  if (/^[0-9]([0-9])\1{12}$/.test(n) || n === '12345678901234') {
    return 'Invalid FSSAI licence number. Enter the number printed on your licence';
  }
  return null;
};

// Expiry date printed on the FSSAI licence, as YYYY-MM-DD. Optional by default.
export const validateFssaiExpiry = (v, { required = false } = {}) => {
  const n = str(v).trim();
  if (!n) return required ? 'FSSAI expiry date is required' : null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(n) ? new Date(`${n}T00:00:00Z`) : null;
  // The round trip rejects impossible dates such as 2027-02-31.
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== n) {
    return 'Enter the FSSAI expiry date as a valid date';
  }
  if (n < new Date().toISOString().slice(0, 10)) {
    return 'This FSSAI licence has expired. Please renew it and enter the new expiry date';
  }
  return null;
};

// Udyam (MSME) number, e.g. UDYAM-UP-00-1234567. Format only: there is no
// published check digit, so a match does not prove the registration exists.
export const validateUdyam = (v, { required = false } = {}) => {
  const n = normalizeUdyam(v);
  if (!n) return required ? 'Udyam registration number is required' : null;
  if (!/^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$/.test(n) || n.endsWith('-0000000')) {
    return 'Invalid Udyam number. Format: UDYAM-UP-00-1234567';
  }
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

// ─────────────────────────────────────────────────────────────
// Generic field validators (names, addresses, pincode, bank fields).
// Same contract as the document validators above: a message, or null.
// ─────────────────────────────────────────────────────────────

const collapseSpaces = (v) => str(v).replace(/\s+/g, ' ').trim();

export const normalizeName = (v) => collapseSpaces(v);
export const normalizeCity = (v) => collapseSpaces(v);
export const normalizeState = (v) => collapseSpaces(v);
export const normalizePincode = (v) => str(v).replace(/\D/g, '');

// Letters, spaces, and the punctuation that genuinely occurs in Indian
// personal names (O'Brien, Priya-Anne, A. K. Sharma). No digits, no symbols.
const PERSON_NAME_RE = /^[A-Za-z][A-Za-z\s.'-]*$/;
// Place names: letters plus spaces, hyphen, apostrophe, dot and parentheses
// (e.g. Navi Mumbai, Thiruvananthapuram, Dadra & Nagar Haveli).
const PLACE_NAME_RE = /^[A-Za-z][A-Za-z\s.'&()-]*$/;

/** A person's name: owner, account holder. No digits or special characters. */
export const validatePersonName = (v, { required = false, label = 'Name' } = {}) => {
  const n = normalizeName(v);
  if (!n) return required ? `${label} is required` : null;
  if (n.length < 2) return `${label} must be at least 2 characters`;
  if (n.length > 60) return `${label} cannot be longer than 60 characters`;
  if (/\d/.test(n)) return `${label} cannot contain numbers`;
  if (!PERSON_NAME_RE.test(n)) return `${label} cannot contain special characters`;
  return null;
};

/**
 * A business / store / brand name. Digits ARE legitimate here ("24x7 Mart",
 * "Shop No 5 Traders"), so only truly invalid symbols are rejected.
 */
export const validateBusinessName = (v, { required = false, label = 'Business name' } = {}) => {
  const n = collapseSpaces(v);
  if (!n) return required ? `${label} is required` : null;
  if (n.length < 2) return `${label} must be at least 2 characters`;
  if (n.length > 100) return `${label} cannot be longer than 100 characters`;
  if (!/[A-Za-z]/.test(n)) return `${label} must contain letters, not only numbers`;
  if (!/^[A-Za-z0-9][A-Za-z0-9\s.,'&()/-]*$/.test(n)) {
    return `${label} contains characters that are not allowed`;
  }
  return null;
};

/** Category / sub-category: a descriptive label, so no digits at all. */
export const validateCategoryName = (v, { required = false, label = 'Sub-category' } = {}) => {
  const n = collapseSpaces(v);
  if (!n) return required ? `${label} is required` : null;
  if (n.length < 2) return `${label} must be at least 2 characters`;
  if (n.length > 50) return `${label} cannot be longer than 50 characters`;
  if (/\d/.test(n)) return `${label} cannot contain numbers`;
  if (!/^[A-Za-z][A-Za-z\s&/-]*$/.test(n)) return `${label} cannot contain special characters`;
  return null;
};

export const validateCity = (v, { required = false } = {}) => {
  const n = normalizeCity(v);
  if (!n) return required ? 'City is required' : null;
  if (n.length < 2) return 'City must be at least 2 characters';
  if (n.length > 50) return 'City cannot be longer than 50 characters';
  if (/\d/.test(n)) return 'City cannot contain numbers';
  if (!PLACE_NAME_RE.test(n)) return 'City cannot contain special characters';
  return null;
};

export const validateState = (v, { required = false } = {}) => {
  const n = normalizeState(v);
  if (!n) return required ? 'State is required' : null;
  if (n.length < 2) return 'State must be at least 2 characters';
  if (n.length > 50) return 'State cannot be longer than 50 characters';
  if (/\d/.test(n)) return 'State cannot contain numbers';
  if (!PLACE_NAME_RE.test(n)) return 'State cannot contain special characters';
  return null;
};

/** Indian PIN: exactly 6 digits, first digit 1-8 (0 and 9 are unassigned). */
export const validatePincode = (v, { required = false } = {}) => {
  const n = normalizePincode(v);
  if (!n) return required ? 'Pincode is required' : null;
  if (n.length !== 6) return 'Pincode must be exactly 6 digits';
  if (!/^[1-8]/.test(n)) return 'Invalid pincode. Indian pincodes do not start with 0 or 9';
  return null;
};

export const validateLandmark = (v, { required = false } = {}) => {
  const n = collapseSpaces(v);
  if (!n) return required ? 'Landmark is required' : null;
  if (n.length > 100) return 'Landmark cannot be longer than 100 characters';
  if (!/^[A-Za-z0-9][A-Za-z0-9\s.,'&()/#-]*$/.test(n)) return 'Landmark contains characters that are not allowed';
  return null;
};

export const validateAddressLine = (v, { required = false, label = 'Address' } = {}) => {
  const n = collapseSpaces(v);
  if (!n) return required ? `${label} is required` : null;
  if (n.length < 5) return `${label} is too short — include the building or street`;
  if (n.length > 250) return `${label} cannot be longer than 250 characters`;
  if (!/[A-Za-z]/.test(n)) return `${label} must contain letters, not only numbers`;
  if (!/^[A-Za-z0-9][A-Za-z0-9\s.,'&()/#:\n-]*$/.test(n)) return `${label} contains characters that are not allowed`;
  return null;
};

/** Bank name: letters and the few symbols banks use ("HDFC Bank Ltd."). */
export const validateBankName = (v, { required = false } = {}) => {
  const n = collapseSpaces(v);
  if (!n) return required ? 'Bank name is required' : null;
  if (n.length < 3) return 'Bank name must be at least 3 characters';
  if (n.length > 80) return 'Bank name cannot be longer than 80 characters';
  if (/\d/.test(n)) return 'Bank name cannot contain numbers';
  if (!/^[A-Za-z][A-Za-z\s.'&()-]*$/.test(n)) return 'Bank name cannot contain special characters';
  return null;
};

/** Account holder name — a person's or firm's name, never digits. */
export const validateAccountHolderName = (v, { required = false } = {}) =>
  validatePersonName(v, { required, label: 'Account holder name' });

export const validateIndianMobile = (v, { required = false, label = 'Mobile number' } = {}) => {
  const n = str(v).replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  if (!n) return required ? `${label} is required` : null;
  if (n.length !== 10) return `${label} must be exactly 10 digits`;
  if (!/^[6-9]/.test(n)) return `${label} must start with 6, 7, 8 or 9`;
  return null;
};

export const validateEmailAddress = (v, { required = false, label = 'Email address' } = {}) => {
  const n = str(v).trim();
  if (!n) return required ? `${label} is required` : null;
  if (n.length > 254) return `${label} is too long`;
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(n)) {
    return `Enter a valid ${label.toLowerCase()}`;
  }
  return null;
};

/**
 * Date of birth, as an ISO `YYYY-MM-DD` string (what <input type="date"> gives).
 * Enforces a minimum age — riders must be adults to be issued work.
 * Age is counted in whole years on the calendar, so a birthday today counts.
 */
export const validateDateOfBirth = (v, { required = false, minAge = 18, maxAge = 70, label = 'Date of birth' } = {}) => {
  const n = str(v).trim();
  if (!n) return required ? `${label} is required` : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(n)) return `Enter ${label.toLowerCase()} as a valid date`;

  const [y, m, d] = n.split('-').map(Number);
  const dob = new Date(Date.UTC(y, m - 1, d));
  // Rejects impossible dates like 2000-02-31, which Date would roll over.
  if (dob.getUTCFullYear() !== y || dob.getUTCMonth() !== m - 1 || dob.getUTCDate() !== d) {
    return `Enter ${label.toLowerCase()} as a valid date`;
  }

  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (dob > today) return `${label} cannot be in the future`;

  let age = today.getUTCFullYear() - y;
  const hadBirthday =
    today.getUTCMonth() > m - 1 || (today.getUTCMonth() === m - 1 && today.getUTCDate() >= d);
  if (!hadBirthday) age -= 1;

  if (age < minAge) return `You must be at least ${minAge} years old to register`;
  if (age > maxAge) return `Please check your date of birth — the age it gives is over ${maxAge}`;
  return null;
};

/** The latest DOB that still satisfies `minAge`, for an input's `max` attribute. */
export const maxDateOfBirthFor = (minAge = 18) => {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear() - minAge, now.getUTCMonth(), now.getUTCDate()));
  return d.toISOString().slice(0, 10);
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
