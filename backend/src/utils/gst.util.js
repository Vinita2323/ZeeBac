// GST building blocks: GSTIN validation, state codes, rates, tax splitting.
// Pure functions — no database access — so they can be unit-tested directly.

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Rates accepted on a line. 0/5/12/18/28 are the long-standing slabs; 40 was
// added when rates were restructured on 22 Sep 2025. Anything else (3% gold,
// 0.25% rough diamonds, typos) is reported instead of being snapped or guessed.
export const GST_RATES = [0, 5, 12, 18, 28, 40];
export const isValidGstRate = (rate) => typeof rate === 'number' && GST_RATES.includes(rate);

// GST state codes (first two digits of a GSTIN; also the "pos" value in GSTR-1)
export const STATE_CODES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
  '97': 'Other Territory',
};

const normaliseStateName = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
const STATE_NAME_TO_CODE = Object.fromEntries(
  Object.entries(STATE_CODES).map(([code, name]) => [normaliseStateName(name), code])
);
// Common alternative spellings
Object.assign(STATE_NAME_TO_CODE, {
  orissa: '21', pondicherry: '34', jammuandkashmirut: '01', jk: '01', up: '09', mp: '23',
  dadraandnagarhaveli: '26', damananddiu: '26', andamanandnicobar: '35', nctofdelhi: '07', newdelhi: '07',
});

export const stateCodeFromName = (name) => STATE_NAME_TO_CODE[normaliseStateName(name)] || null;

// ── GSTIN ───────────────────────────────────────────────────
// 2-digit state code, 10-char PAN, entity number, 'Z', checksum character
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const gstinCheckChar = (first14) => {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GSTIN_CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
};

/**
 * Validates a GSTIN's format, state code and checksum.
 * Returns { status: 'VALID' | 'MISSING' | 'INVALID', gstin, stateCode, reason }.
 */
export const validateGstin = (raw) => {
  const gstin = String(raw || '').trim().toUpperCase();
  if (!gstin) return { status: 'MISSING', gstin: null, stateCode: null, reason: 'GSTIN not provided' };
  if (!GSTIN_PATTERN.test(gstin)) return { status: 'INVALID', gstin, stateCode: null, reason: 'GSTIN format is invalid' };
  const stateCode = gstin.slice(0, 2);
  if (!STATE_CODES[stateCode]) return { status: 'INVALID', gstin, stateCode: null, reason: `Unknown state code ${stateCode}` };
  if (gstinCheckChar(gstin.slice(0, 14)) !== gstin[14]) {
    return { status: 'INVALID', gstin, stateCode: null, reason: 'GSTIN checksum does not match (likely a typo)' };
  }
  return { status: 'VALID', gstin, stateCode, reason: null };
};

/** Builds a checksum-correct GSTIN from its first 14 characters (used by tests / fixtures). */
export const completeGstin = (first14) => `${first14}${gstinCheckChar(first14)}`;

/**
 * A party's state for place-of-supply purposes: a valid GSTIN's state code wins,
 * else the state name on their address. Null when neither is usable.
 */
export const resolvePartyState = (party) => {
  const g = validateGstin(party?.gstNumber);
  if (g.status === 'VALID') return g.stateCode;
  return stateCodeFromName(party?.address?.state) || null;
};

// ARN for a filed return: "AA" + state code + MMYY + 7 alphanumerics (15 chars)
const ARN_PATTERN = /^AA([0-9]{2})(0[1-9]|1[0-2])[0-9]{2}[0-9A-Z]{7}$/;
export const validateArn = (raw, expectedStateCode = null) => {
  const arn = String(raw || '').trim().toUpperCase();
  if (!arn) return { ok: false, reason: 'ARN is required' };
  const m = ARN_PATTERN.exec(arn);
  if (!m) return { ok: false, reason: 'ARN must be 15 characters in the form AA + state code + MMYY + 7 characters, as shown on the GST portal' };
  if (expectedStateCode && m[1] !== expectedStateCode) {
    return { ok: false, reason: `ARN state code ${m[1]} does not match your GSTIN state code ${expectedStateCode}` };
  }
  return { ok: true, arn };
};

// ── Tax arithmetic ──────────────────────────────────────────

/** Taxable value and tax contained in a GST-inclusive amount. */
export const splitInclusive = (gross, rate) => {
  const taxable = r2(Number(gross) / (1 + rate / 100));
  return { taxable, tax: r2(Number(gross) - taxable) };
};

/** Splits a tax amount into IGST (inter-state) or CGST + SGST halves (intra-state). */
export const splitTaxHeads = (tax, interState) => {
  if (interState) return { igst: r2(tax), cgst: 0, sgst: 0 };
  const cgst = r2(tax / 2);
  return { igst: 0, cgst, sgst: r2(tax - cgst) };
};

/**
 * Rate implied by a recorded taxable value and tax amount, if it matches a
 * valid rate within ₹1 rounding tolerance. Returns null when it doesn't.
 */
export const rateFromRecordedTax = (taxable, tax) => {
  if (!(taxable > 0) || !(tax >= 0)) return null;
  for (const rate of GST_RATES) {
    if (Math.abs((taxable * rate) / 100 - tax) <= 1) return rate;
  }
  return null;
};
