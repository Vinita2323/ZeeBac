import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import { submitApplication } from '../controllers/vendor.controller.js';
import { validateApplicationComplete, hasPayoutDetails, getPayoutDetails } from './vendorApplication.util.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

// A store that is otherwise complete, so only the payout rule is under test.
const baseRetailer = () => ({
  storeName: 'Sharma General Store',
  businessType: 'Retailer',
  shopType: 'Independent Store',
  category: 'Grocery',
  aadhaarNumber: '234123412346',
  address: { fullAddress: 'Main Road', city: 'Indore', state: 'Madhya Pradesh', pincode: '452001' },
  location: { coordinates: [75.8577, 22.7196] },
  documents: {
    aadhaarPan: { fileUrl: 'https://cdn.zeebac.com/docs/aadhaar.pdf' },
    shopLicense: { fileUrl: 'https://cdn.zeebac.com/docs/shop.pdf' },
  },
});

const UPI_MISSING = 'UPI ID or bank details (needed to collect payment from customers)';
const BANK_INCOMPLETE = 'Complete bank details (account holder name, account number and IFSC) — or a UPI ID instead';

describe('A store must say how it gets paid', () => {
  it('refuses an application with neither a UPI ID nor bank details', () => {
    expect(validateApplicationComplete(baseRetailer())).toContain(UPI_MISSING);
  });

  it('accepts a UPI ID on its own', () => {
    expect(validateApplicationComplete({ ...baseRetailer(), upiId: 'sharma@okaxis' })).toEqual([]);
  });

  it('accepts a UPI ID stored under bankDetails', () => {
    const vendor = { ...baseRetailer(), bankDetails: { upiId: 'sharma@okhdfcbank' } };
    expect(validateApplicationComplete(vendor)).toEqual([]);
  });

  it('accepts full bank details on their own', () => {
    const vendor = {
      ...baseRetailer(),
      bankDetails: { accountHolderName: 'Ramesh Sharma', accountNumber: '123456789012', ifscCode: 'SBIN0001234' },
    };
    expect(validateApplicationComplete(vendor)).toEqual([]);
  });

  it('refuses half-filled bank details and says what is missing', () => {
    const vendor = { ...baseRetailer(), bankDetails: { accountNumber: '123456789012' } };
    expect(validateApplicationComplete(vendor)).toContain(BANK_INCOMPLETE);
  });

  it('treats blank strings as not given', () => {
    const vendor = { ...baseRetailer(), upiId: '   ', bankDetails: { accountHolderName: '', accountNumber: '', ifscCode: '' } };
    expect(hasPayoutDetails(vendor)).toBe(false);
    expect(validateApplicationComplete(vendor)).toContain(UPI_MISSING);
  });

  it('reads the UPI ID from either field', () => {
    expect(getPayoutDetails({ upiId: 'a@okaxis' }).upiId).toBe('a@okaxis');
    expect(getPayoutDetails({ bankDetails: { upiId: 'b@okaxis' } }).upiId).toBe('b@okaxis');
    expect(getPayoutDetails({}).hasUpi).toBe(false);
  });
});

describe('Onboarding stores the payout details it collects', () => {
  const draft = () =>
    Vendor.create({
      zeebacId: `ZBV-${Math.floor(10000 + Math.random() * 90000)}`,
      ownerName: 'Ramesh Sharma',
      phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
      businessType: 'Retailer',
      shopType: 'Independent Store',
      applicationStatus: 'DRAFT',
    });

  const applicationBody = (extra) => ({
    storeName: 'Sharma General Store',
    businessType: 'Retailer',
    retailerSubtype: 'independent_store',
    category: 'Grocery',
    aadhaarNumber: '234123412346',
    address: JSON.stringify({ fullAddress: 'Main Road', city: 'Indore', state: 'Madhya Pradesh', pincode: '452001' }),
    lat: 22.7196,
    lng: 75.8577,
    ...extra,
  });

  const files = {
    aadhaarPan: [{ originalname: 'aadhaar.pdf', mimetype: 'application/pdf', filename: 'https://cdn.zeebac.com/aadhaar.pdf' }],
    shopLicense: [{ originalname: 'shop.pdf', mimetype: 'application/pdf', filename: 'https://cdn.zeebac.com/shop.pdf' }],
  };

  it('keeps a UPI ID given at onboarding in both places the apps read it from', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication({ user: { id: vendor._id.toString() }, body: applicationBody({ upiId: 'sharma@okaxis' }), files }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const saved = await Vendor.findById(vendor._id);
    expect(saved.applicationStatus).toBe('PENDING_REVIEW');
    expect(saved.upiId).toBe('sharma@okaxis');
    expect(saved.bankDetails.upiId).toBe('sharma@okaxis');
  });

  it('stores bank details sent as JSON and accepts them instead of a UPI ID', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication(
      {
        user: { id: vendor._id.toString() },
        body: applicationBody({
          bankDetails: JSON.stringify({ accountHolderName: 'Ramesh Sharma', bankName: 'SBI', accountNumber: '123456789012', ifscCode: 'sbin0001234' }),
        }),
        files,
      },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const saved = await Vendor.findById(vendor._id);
    expect(saved.bankDetails.accountNumber).toBe('123456789012');
    expect(saved.bankDetails.ifscCode).toBe('SBIN0001234');
  });

  it('refuses to submit an application with no way to take payment', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication({ user: { id: vendor._id.toString() }, body: applicationBody({}), files }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    const body = res.json.mock.calls[0][0];
    expect(body.missingFields).toContain(UPI_MISSING);
    expect((await Vendor.findById(vendor._id)).applicationStatus).toBe('DRAFT');
  });

  it('rejects a malformed UPI ID before anything is saved', async () => {
    const vendor = await draft();
    const res = makeRes();
    await submitApplication({ user: { id: vendor._id.toString() }, body: applicationBody({ upiId: 'not-a-upi-id' }), files }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('INVALID_DOCUMENT_NUMBER');
    expect((await Vendor.findById(vendor._id)).applicationStatus).toBe('DRAFT');
  });
});
