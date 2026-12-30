import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import { submitApplication, updateProfile, applyApplicationFields, getVendorDocNumberErrors } from './vendor.controller.js';
import {
  validatePersonName, validateBusinessName, validateCategoryName,
  validateCity, validateState, validatePincode, validateBankName,
  validateAccountHolderName, validateIndianMobile, validateEmailAddress,
  validateAadhaar, aadhaarChecksumValid, validatePan, validateFssai, validateFssaiExpiry, validateUdyam, normalizeUdyam,
  validateDrivingLicence, validateDateOfBirth, maxDateOfBirthFor,
} from '../utils/documentValidators.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

describe('Names must not contain numbers or symbols', () => {
  it('rejects a person name with digits', () => {
    expect(validatePersonName('Ramesh 123')).toMatch(/cannot contain numbers/);
    expect(validateAccountHolderName('Ramesh1 Sharma')).toMatch(/cannot contain numbers/);
  });

  it('rejects a person name with special characters', () => {
    expect(validatePersonName('Ramesh@Sharma')).toMatch(/special characters/);
  });

  it('accepts the punctuation real names carry', () => {
    expect(validatePersonName("O'Brien")).toBeNull();
    expect(validatePersonName('A. K. Sharma')).toBeNull();
    expect(validatePersonName('Priya-Anne')).toBeNull();
  });

  it('still allows digits in a business name, which legitimately has them', () => {
    expect(validateBusinessName('24x7 Super Mart')).toBeNull();
    expect(validateBusinessName('Sharma & Sons (Pvt) Ltd.')).toBeNull();
  });

  it('refuses a business name that is only digits', () => {
    expect(validateBusinessName('12345')).toMatch(/must contain letters/);
  });

  it('rejects numbers in a sub-category name', () => {
    expect(validateCategoryName('Grocery 2')).toMatch(/cannot contain numbers/);
    expect(validateCategoryName('Fruits & Vegetables')).toBeNull();
  });

  it('rejects numbers in a bank name', () => {
    expect(validateBankName('HDFC Bank 1')).toMatch(/cannot contain numbers/);
    expect(validateBankName('State Bank of India')).toBeNull();
  });
});

describe('City, state and pincode', () => {
  it('rejects digits and symbols in city and state', () => {
    expect(validateCity('Indore1')).toMatch(/cannot contain numbers/);
    expect(validateCity('Indore#')).toMatch(/special characters/);
    expect(validateState('Madhya Pradesh 2')).toMatch(/cannot contain numbers/);
  });

  it('accepts real Indian place names', () => {
    expect(validateCity('Navi Mumbai')).toBeNull();
    expect(validateCity('Thiruvananthapuram')).toBeNull();
    expect(validateState('Dadra & Nagar Haveli')).toBeNull();
  });

  it('requires a real 6-digit Indian pincode', () => {
    expect(validatePincode('45200')).toMatch(/exactly 6 digits/);
    expect(validatePincode('012345')).toMatch(/do not start with 0 or 9/);
    expect(validatePincode('912345')).toMatch(/do not start with 0 or 9/);
    expect(validatePincode('452001')).toBeNull();
  });
});

describe('Contact details', () => {
  it('requires a 10-digit mobile starting 6-9', () => {
    expect(validateIndianMobile('12345')).toMatch(/exactly 10 digits/);
    expect(validateIndianMobile('5123456789')).toMatch(/must start with 6, 7, 8 or 9/);
    expect(validateIndianMobile('9876543210')).toBeNull();
    // A +91 prefix is tolerated rather than counted as two extra digits.
    expect(validateIndianMobile('919876543210')).toBeNull();
  });

  it('checks email shape', () => {
    expect(validateEmailAddress('not-an-email')).toMatch(/valid/);
    expect(validateEmailAddress('store@zeebac.com')).toBeNull();
  });
});

describe('The server applies the same rules as the wizard', () => {
  it('reports bad text fields from an application body', () => {
    const errors = getVendorDocNumberErrors({
      storeName: '!!!',
      subCategory: 'Grocery 2',
      address: JSON.stringify({ fullAddress: 'Main Road', city: 'Indore9', state: 'MP#', pincode: '12345' }),
      bankDetails: JSON.stringify({ accountHolderName: 'Ramesh 1', bankName: 'SBI 2' }),
    });

    expect(errors.storeName).toBeTruthy();
    expect(errors.subCategory).toMatch(/cannot contain numbers/);
    expect(errors['address.city']).toMatch(/cannot contain numbers/);
    expect(errors['address.state']).toMatch(/special characters/);
    expect(errors['address.pincode']).toMatch(/exactly 6 digits/);
    expect(errors['bankDetails.accountHolderName']).toMatch(/cannot contain numbers/);
    expect(errors['bankDetails.bankName']).toMatch(/cannot contain numbers/);
  });

  it('leaves fields that were not sent alone, so a partial draft still saves', () => {
    expect(getVendorDocNumberErrors({ storeName: 'Sharma General Store' })).toEqual({});
  });

  const draft = () =>
    Vendor.create({
      zeebacId: `ZBV-${Math.floor(10000 + Math.random() * 90000)}`,
      ownerName: 'Ramesh Sharma',
      phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
      businessType: 'Retailer',
      shopType: 'Independent Store',
      applicationStatus: 'DRAFT',
    });

  const files = {
    aadhaarPan: [{ originalname: 'aadhaar.pdf', mimetype: 'application/pdf', filename: 'https://cdn.zeebac.com/aadhaar.pdf' }],
    shopLicense: [{ originalname: 'shop.pdf', mimetype: 'application/pdf', filename: 'https://cdn.zeebac.com/shop.pdf' }],
  };

  const body = (extra) => ({
    storeName: 'Sharma General Store',
    businessType: 'Retailer',
    retailerSubtype: 'independent_store',
    category: 'Grocery',
    aadhaarNumber: '234123412346',
    upiId: 'sharma@okaxis',
    address: JSON.stringify({ fullAddress: 'Main Road', city: 'Indore', state: 'Madhya Pradesh', pincode: '452001' }),
    lat: 22.7196,
    lng: 75.8577,
    ...extra,
  });

  it('refuses a submitted application whose city contains a number', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication(
      {
        user: { id: vendor._id.toString() },
        body: body({ address: JSON.stringify({ fullAddress: 'Main Road', city: 'Indore 2', state: 'Madhya Pradesh', pincode: '452001' }) }),
        files,
      },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    const payload = res.json.mock.calls[0][0];
    expect(payload.code).toBe('INVALID_DOCUMENT_NUMBER');
    expect(payload.errors['address.city']).toMatch(/cannot contain numbers/);
    // Nothing was written — the application is still a draft.
    expect((await Vendor.findById(vendor._id)).applicationStatus).toBe('DRAFT');
  });

  it('refuses an account holder name containing digits', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication(
      {
        user: { id: vendor._id.toString() },
        body: body({ bankDetails: JSON.stringify({ accountHolderName: 'Ramesh 2 Sharma', accountNumber: '123456789012', ifscCode: 'SBIN0001234' }) }),
        files,
      },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].errors['bankDetails.accountHolderName']).toMatch(/cannot contain numbers/);
  });

  it('accepts a clean application', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication({ user: { id: vendor._id.toString() }, body: body({}), files }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect((await Vendor.findById(vendor._id)).applicationStatus).toBe('PENDING_REVIEW');
  });
});

describe('Driving licence numbers across Indian states', () => {
  it('accepts the common year-in-the-middle format', () => {
    expect(validateDrivingLicence('UP3220190012345')).toBeNull();
    expect(validateDrivingLicence('DL0120110012345')).toBeNull();
    expect(validateDrivingLicence('MH1420110062821')).toBeNull();
  });

  it('accepts Andhra Pradesh / Telangana licences, which put the year last', () => {
    // Regression: the old rule only allowed the year at positions 5-8, so
    // these genuine licences were reported invalid.
    expect(validateDrivingLicence('AP0299999902020')).toBeNull();
    expect(validateDrivingLicence('TS0212345672019')).toBeNull();
  });

  it('ignores the spaces and hyphens printed on the card', () => {
    expect(validateDrivingLicence('HR-06 1985 0034761')).toBeNull();
    expect(validateDrivingLicence('UP32 2019 0012345')).toBeNull();
  });

  it('still rejects junk', () => {
    expect(validateDrivingLicence('UP32', { required: true })).toBeTruthy();
    expect(validateDrivingLicence('ABCDEFGHIJKL')).toBeTruthy();
    expect(validateDrivingLicence('1234567890123')).toBeTruthy();
    // No plausible issue year anywhere in the number.
    expect(validateDrivingLicence('UP3218000012345')).toMatch(/4-digit year/);
    expect(validateDrivingLicence('UP3230990012345')).toMatch(/4-digit year/);
  });

  it('is optional when not required', () => {
    expect(validateDrivingLicence('')).toBeNull();
    expect(validateDrivingLicence('', { required: true })).toMatch(/required/);
  });
});

// Registration checks length, first digit and the UIDAI (Verhoeff) checksum, so
// typos and invented numbers are refused. It is not proof of identity.
describe('Aadhaar format', () => {
  it("accepts UIDAI's own published test numbers", () => {
    for (const n of ['999941057058', '999971658847', '999933119666']) {
      expect(validateAadhaar(n)).toBeNull();
    }
  });

  it('rejects 12-digit numbers that fail the checksum', () => {
    for (const n of ['999941057059', '234567890123', '987654321098']) {
      expect(validateAadhaar(n)).toMatch(/Invalid Aadhaar number/);
    }
  });

  it('accepts spaced input as printed on the card', () => {
    expect(validateAadhaar('9999 4105 7058')).toBeNull();
  });

  it('rejects wrong lengths and reserved leading digits', () => {
    expect(validateAadhaar('99994105705')).toMatch(/exactly 12 digits/);
    expect(validateAadhaar('9999410570581')).toMatch(/exactly 12 digits/);
    expect(validateAadhaar('199994105705')).toMatch(/cannot start with 0 or 1/);
    expect(validateAadhaar('099994105705')).toMatch(/cannot start with 0 or 1/);
  });

  it('is required only when asked for', () => {
    expect(validateAadhaar('')).toBeNull();
    expect(validateAadhaar('', { required: true })).toMatch(/required/);
  });

  it('aadhaarChecksumValid reports the UIDAI checksum', () => {
    expect(aadhaarChecksumValid('999941057058')).toBe(true);
    expect(aadhaarChecksumValid('999941057059')).toBe(false);
  });
});

// The partner (vendor) path and the rider path both call the same shared
// validators, so this pins the partner-side entry point too: a valid
// Aadhaar/PAN must be accepted, and a bad checksum refused.
describe('Partner (vendor) Aadhaar / PAN reach the server', () => {
  it('accepts a valid Aadhaar and PAN through getVendorDocNumberErrors', () => {
    const errors = getVendorDocNumberErrors({
      storeName: 'Sharma General Store',
      aadhaarNumber: '999941057058', // UIDAI test number
      panNumber: 'ABCDE1234F',       // the 4th char the old whitelist rejected
    });

    expect(errors.aadhaarNumber).toBeUndefined();
    expect(errors.panNumber).toBeUndefined();
  });

  it('reports a partner Aadhaar that fails the checksum', () => {
    const errors = getVendorDocNumberErrors({ aadhaarNumber: '234567890123' });
    expect(errors.aadhaarNumber).toMatch(/Invalid Aadhaar number/);
  });

  it('still reports a malformed partner Aadhaar and PAN', () => {
    const errors = getVendorDocNumberErrors({
      storeName: 'Sharma General Store',
      aadhaarNumber: '123456789012', // leading 1 is reserved
      panNumber: 'ABCD1234F',        // only 4 letters
    });

    expect(errors.aadhaarNumber).toMatch(/cannot start with 0 or 1/);
    expect(errors.panNumber).toMatch(/Invalid PAN/);
  });
});

describe('FSSAI and Udyam (MSME)', () => {
  it('refuses placeholder FSSAI numbers but not real-looking ones', () => {
    for (const n of ['10000000000000', '11111111111111', '22222222222222', '12345678901234']) {
      expect(validateFssai(n)).toMatch(/Invalid FSSAI/);
    }
    expect(validateFssai('10019011000123')).toBeNull();
  });

  it('refuses expired and impossible FSSAI expiry dates', () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(validateFssaiExpiry('')).toBeNull();
    expect(validateFssaiExpiry(today)).toBeNull();
    expect(validateFssaiExpiry('2099-12-31')).toBeNull();
    expect(validateFssaiExpiry('2020-01-01')).toMatch(/expired/);
    expect(validateFssaiExpiry('2099-02-31')).toMatch(/valid date/);
    expect(validateFssaiExpiry('2099-13-01')).toMatch(/valid date/);
  });

  it('checks the Udyam format, with or without dashes', () => {
    expect(validateUdyam('')).toBeNull();
    expect(validateUdyam('udyam-up-00-1234567')).toBeNull();
    expect(normalizeUdyam('udyam up 00 1234567')).toBe('UDYAM-UP-00-1234567');
    for (const n of ['UDYAM-UP-00-123456', 'UP-00-1234567', 'UDYAM-UP-00-0000000']) {
      expect(validateUdyam(n)).toMatch(/Invalid Udyam/);
    }
  });

  it('the server reports bad values and saves good ones', () => {
    const errors = getVendorDocNumberErrors({ fssaiExpiry: '2020-01-01', udyamNumber: 'ABC' });
    expect(Object.keys(errors).sort()).toEqual(['fssaiExpiry', 'udyamNumber']);
    const vendor = new Vendor({});
    applyApplicationFields(vendor, { fssaiExpiry: '2099-12-31', udyamNumber: 'udyamup001234567' });
    expect(vendor.fssaiExpiry).toBe('2099-12-31');
    expect(vendor.udyamNumber).toBe('UDYAM-UP-00-1234567');
  });

  it('changing the FSSAI number in the profile clears the old expiry', async () => {
    const v = await Vendor.create({
      zeebacId: 'ZBV-FSSAI1', phone: '9876500011', ownerName: 'Ramesh Sharma', storeName: 'Sharma Foods',
      fssaiNumber: '10019011000123', fssaiExpiry: '2099-12-31',
    });
    const save = (fssaiNumber) => updateProfile({ user: { id: v._id.toString() }, body: { fssaiNumber } }, makeRes());
    await save('10019011000123');
    expect((await Vendor.findById(v._id)).fssaiExpiry).toBe('2099-12-31');
    await save('10019011000456');
    const after = await Vendor.findById(v._id);
    expect(after.fssaiNumber).toBe('10019011000456');
    expect(after.fssaiExpiry).toBe('');
  });
});

describe('PAN format', () => {
  it('accepts any 5 letters + 4 digits + 1 letter, whatever the 4th character', () => {
    // ABCDE1234F is the example the app's own placeholders show; the old
    // holder-type whitelist rejected it, so nobody could enter a PAN.
    for (const n of ['ABCDE1234F', 'ABCPE1234F', 'AAAAA0000A', 'ZZZZZ9999Z']) {
      expect(validatePan(n)).toBeNull();
    }
  });

  it('normalises case and spacing', () => {
    expect(validatePan(' abcde1234f ')).toBeNull();
  });

  it('rejects anything that is not that shape', () => {
    expect(validatePan('ABCD1234F')).toMatch(/Invalid PAN/);      // 4 letters
    expect(validatePan('ABCDE1234')).toMatch(/Invalid PAN/);      // no trailing letter
    expect(validatePan('ABCDE12345')).toMatch(/Invalid PAN/);     // 5 digits
    expect(validatePan('ABCDEF234F')).toMatch(/Invalid PAN/);     // letter among the digits
    expect(validatePan('ABCDE1234FG')).toMatch(/Invalid PAN/);    // too long
  });

  it('is required only when asked for', () => {
    expect(validatePan('')).toBeNull();
    expect(validatePan('', { required: true })).toMatch(/required/);
  });
});

describe('Riders must be at least 18', () => {
  const isoDaysFromToday = (years, days = 0) => {
    const now = new Date();
    const d = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate() + days));
    return d.toISOString().slice(0, 10);
  };

  it('rejects an under-18 date of birth', () => {
    expect(validateDateOfBirth(isoDaysFromToday(17), { required: true })).toMatch(/at least 18 years old/);
    // One day short of the 18th birthday.
    expect(validateDateOfBirth(isoDaysFromToday(18, 1), { required: true })).toMatch(/at least 18 years old/);
  });

  it('accepts someone turning 18 today', () => {
    expect(validateDateOfBirth(isoDaysFromToday(18), { required: true })).toBeNull();
  });

  it('requires a date of birth and refuses impossible ones', () => {
    expect(validateDateOfBirth('', { required: true })).toMatch(/required/);
    expect(validateDateOfBirth('2000-02-31', { required: true })).toMatch(/valid date/);
    expect(validateDateOfBirth('not-a-date', { required: true })).toMatch(/valid date/);
    expect(validateDateOfBirth(isoDaysFromToday(-1), { required: true })).toMatch(/cannot be in the future/);
  });

  it('exposes the latest acceptable date of birth for an input max', () => {
    expect(maxDateOfBirthFor(18)).toBe(isoDaysFromToday(18));
  });
});
