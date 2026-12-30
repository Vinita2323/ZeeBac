import { validateFssai } from './documentValidators.js';

// Tracked fields for application snapshots/diffing — captures onboarding fields
// including store details, location, media, documents, and chosen cashback rate.
export const TRACKED_FIELD_PATHS = [
  'storeName',
  'shopType',
  'businessType',
  'retailerSubtype',
  'category',
  'subCategory',
  'description',
  'cashbackRate',
  'businessContactNumber',
  'businessEmail',
  'gstNumber',
  'registrationNumber',
  'udyamNumber',
  'fssaiNumber',
  'fssaiExpiry',
  'aadhaarNumber',
  'panNumber',
  'address.fullAddress',
  'address.landmark',
  'address.city',
  'address.state',
  'address.pincode',
  'location.coordinates',
  'businessHours.openingTime',
  'businessHours.closingTime',
  'businessHours.workingDays',
  'storeLogo',
  'storeCoverImage',
  'storeImages',
  'documents.aadhaarPan.fileUrl',
  'documents.gstCertificate.fileUrl',
  'documents.shopLicense.fileUrl',
  'documents.cancelledCheque.fileUrl',
  'upiId',
  'bankDetails.upiId',
  'bankDetails.accountHolderName',
  'bankDetails.accountNumber',
  'bankDetails.ifscCode',
  'documents.panCard.fileUrl',
  'documents.additionalDoc.fileUrl',
  'fssaiNumber',
  'documents.udyamCertificate.fileUrl',
  'documents.trademarkCertificate.fileUrl',
  'documents.fssaiCertificate.fileUrl',
];

const getPath = (obj, path) => path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);

const isEqualValue = (a, b) => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return JSON.stringify(a || []) === JSON.stringify(b || []);
  }
  return (a ?? null) === (b ?? null);
};

export function buildSnapshot(vendorDoc) {
  const plain = typeof vendorDoc.toObject === 'function' ? vendorDoc.toObject() : vendorDoc;
  const snapshot = {};
  for (const path of TRACKED_FIELD_PATHS) {
    snapshot[path] = getPath(plain, path) ?? null;
  }
  return snapshot;
}

export function diffSnapshots(oldSnapshot, newSnapshot) {
  const changes = [];
  for (const path of TRACKED_FIELD_PATHS) {
    const oldValue = oldSnapshot ? oldSnapshot[path] ?? null : null;
    const newValue = newSnapshot ? newSnapshot[path] ?? null : null;
    if (!isEqualValue(oldValue, newValue)) {
      changes.push({ field: path, oldValue, newValue });
    }
  }
  return changes;
}

export const isFoodSector = (category, subCategory = '') => {
  if (!category && !subCategory) return false;
  const foodKeywords = [
    'food', 'grocery', 'fmcg', 'dairy', 'restaurant', 'cafe', 'bakery',
    'sweet', 'snack', 'beverage', 'drink', 'spice', 'meat', 'fish',
    'agriculture', 'grain', 'edible', 'confectionery', 'tea', 'coffee'
  ];
  const text = `${category || ''} ${subCategory || ''}`.toLowerCase();
  return foodKeywords.some(kw => text.includes(kw));
};

export const isManufacturerOrWholesaler = (businessType) => {
  if (!businessType) return false;
  const t = String(businessType).trim().toLowerCase();
  return t === 'manufacturer' || t === 'wholesaler' || t === 'distributor';
};

/**
 * How the store gets paid. Every store must give at least ONE of:
 *   - a UPI ID  → the customer's app can show a pay-to-store QR / UPI intent
 *   - full bank details (account holder, account number, IFSC) → payouts by transfer
 * Without one of these a store pickup cannot be collected at the counter.
 */
export const getPayoutDetails = (vendorDoc = {}) => {
  const bank = vendorDoc.bankDetails?.toObject ? vendorDoc.bankDetails.toObject() : vendorDoc.bankDetails || {};
  const trim = (v) => String(v ?? '').trim();
  const upiId = trim(vendorDoc.upiId) || trim(bank.upiId);
  const accountHolderName = trim(bank.accountHolderName);
  const accountNumber = trim(bank.accountNumber);
  const ifscCode = trim(bank.ifscCode);
  const hasBank = Boolean(accountHolderName && accountNumber && ifscCode);
  return { upiId, accountHolderName, accountNumber, ifscCode, hasUpi: Boolean(upiId), hasBank };
};

export const hasPayoutDetails = (vendorDoc) => {
  const { hasUpi, hasBank } = getPayoutDetails(vendorDoc);
  return hasUpi || hasBank;
};

export const PAYOUT_DETAILS_REQUIRED_MESSAGE =
  'Add your UPI ID, or your full bank details (account holder name, account number and IFSC). Customers pay the store directly at pickup, so at least one of these is required.';

export function validateApplicationComplete(vendorDoc) {
  const missing = [];

  const isB2B = isManufacturerOrWholesaler(vendorDoc.businessType);

  if (!vendorDoc.storeName?.trim()) {
    missing.push(isB2B ? 'Company / Enterprise Name' : 'Business/Shop Name');
  }
  if (!vendorDoc.businessType) {
    missing.push('Merchant Business Type (Manufacturer / Wholesaler / Retailer)');
  }
  if (!isB2B && (vendorDoc.businessType === 'Retailer' || (!vendorDoc.businessType && !vendorDoc.shopType))) {
    if (!vendorDoc.shopType && !vendorDoc.retailerSubtype) {
      missing.push('Business Type (Independent Store / Chain & Brand)');
    }
  }
  if (!vendorDoc.category) missing.push('Business Category');
  if (!vendorDoc.address?.fullAddress?.trim()) missing.push('Business Address');
  if (!vendorDoc.address?.city?.trim()) missing.push('City');
  if (!vendorDoc.address?.state?.trim()) missing.push('State');
  if (!vendorDoc.address?.pincode?.trim()) missing.push('Pincode');
  if (!vendorDoc.location?.coordinates || vendorDoc.location.coordinates.length !== 2) {
    missing.push('Business Location (map pin)');
  }

  if (isB2B) {
    // Manufacturer and Wholesaler requirements:
    // 1. Trademark Certificate / Udyam Certificate
    const hasUdyam = !!(vendorDoc.documents?.udyamCertificate?.fileUrl || vendorDoc.documents?.trademarkCertificate?.fileUrl);
    if (!hasUdyam) {
      missing.push('Trademark certificate / Udyam certificate');
    }
    // 2. GST Number & GST Certificate
    if (!vendorDoc.gstNumber?.trim()) {
      missing.push('GST Number (required for Manufacturer and Wholesaler)');
    }
    if (!vendorDoc.documents?.gstCertificate?.fileUrl) {
      missing.push('GST Certificate');
    }
    // 3. FSSAI License (for food sector). The certificate alone was checked, but
    // the admin review screen and the order detail both read fssaiNumber, so a
    // food manufacturer could be approved with no number on record at all.
    if (isFoodSector(vendorDoc.category, vendorDoc.subCategory)) {
      if (!vendorDoc.documents?.fssaiCertificate?.fileUrl) {
        missing.push('FSSAI License / Certificate (required for Food Sector)');
      }
      const fssaiErr = validateFssai(vendorDoc.fssaiNumber, { required: true });
      if (fssaiErr) missing.push(`FSSAI License Number — ${fssaiErr}`);
    }
  } else {
    // Retailer requirements:
    if (!vendorDoc.documents?.aadhaarPan?.fileUrl) missing.push('Owner ID / KYC document');
    if (!vendorDoc.aadhaarNumber?.trim()) missing.push('Owner Aadhaar Number');
    if (!vendorDoc.documents?.shopLicense?.fileUrl) missing.push('Business/Shop Registration document');
    if (vendorDoc.shopType === 'Chain & Brand') {
      if (!vendorDoc.gstNumber?.trim()) missing.push('GST Number (required for Chain & Brand)');
      if (!vendorDoc.documents?.gstCertificate?.fileUrl) {
        missing.push('GST Certificate (required for Chain & Brand)');
      }
    }
  }

  // Payment collection: UPI ID or full bank details — at least one.
  if (!hasPayoutDetails(vendorDoc)) {
    const { accountNumber, ifscCode, accountHolderName } = getPayoutDetails(vendorDoc);
    missing.push(
      accountNumber || ifscCode || accountHolderName
        ? 'Complete bank details (account holder name, account number and IFSC) — or a UPI ID instead'
        : 'UPI ID or bank details (needed to collect payment from customers)'
    );
  }

  return missing;
}
