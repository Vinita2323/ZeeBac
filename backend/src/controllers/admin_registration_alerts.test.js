import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';

// Firebase/socket are stubbed: these tests are about what gets recorded for the
// admins, not about push delivery.
vi.mock('../config/firebase.admin.js', () => ({ firebaseInitialized: false, default: {} }));
vi.mock('../socket/socket.js', () => ({ getIO: () => null }));

const { default: Vendor } = await import('../models/Vendor.js');
const { default: DeliveryPartner } = await import('../models/DeliveryPartner.js');
const { default: AdminUser } = await import('../models/AdminUser.js');
const { default: User } = await import('../models/User.js');
const { default: Notification } = await import('../models/Notification.js');
// getDashboardStats resolves this model lazily via mongoose.model(), so it has
// to be registered before the controller runs.
await import('../models/WithdrawalRequest.js');
const { getDashboardStats } = await import('./admin.controller.js');
const { notifyAdmins, notifyAdminsOfNewUser } = await import('../utils/adminNotification.js');
const { customerLogin } = await import('./auth.controller.js');

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const mockRes = () => {
  const res = {};
  res.statusCode = 200;
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
};

const makeVendor = (applicationStatus, n) => Vendor.create({
  zeebacId: `ZBV-${applicationStatus}-${n}`,
  ownerName: 'Owner Name',
  storeName: `Store ${applicationStatus} ${n}`,
  phone: `90000000${n}`,
  applicationStatus,
});

const makeRider = (applicationStatus, n) => DeliveryPartner.create({
  riderId: `ZBR-${applicationStatus}-${n}`,
  name: 'Rider Name',
  phone: `80000000${n}`,
  applicationStatus,
});

describe('Admin sees new vendor / rider registrations', () => {
  it('counts only applications actually waiting on an admin decision', async () => {
    await makeVendor('PENDING_REVIEW', 1);
    await makeVendor('RESUBMITTED', 2);
    await makeVendor('APPROVED', 3);
    await makeVendor('DRAFT', 4);      // signed up, never submitted
    await makeVendor('REJECTED', 5);

    await makeRider('PENDING_REVIEW', 1);
    await makeRider('UNDER_REVIEW', 2);
    await makeRider('RESUBMITTED', 3);
    await makeRider('APPROVED', 4);
    await makeRider('REJECTED', 5);

    const res = mockRes();
    await getDashboardStats({ query: {} }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.pendingVendorApplications).toBe(2);
    expect(res.body.data.pendingRiderApplications).toBe(3);
  });

  it('reports zero queues on an empty platform rather than omitting them', async () => {
    const res = mockRes();
    await getDashboardStats({ query: {} }, res);

    expect(res.body.data.pendingVendorApplications).toBe(0);
    expect(res.body.data.pendingRiderApplications).toBe(0);
  });

  it('raises a NEW_USER alert when a customer registers, deep-linked to that user', async () => {
    const admin = await AdminUser.create({
      name: 'A One', email: 'a1@zeebac.com', passwordHash: 'hashed-for-test', isActive: true,
    });

    const res = mockRes();
    await customerLogin({ body: { phone: '9876500011', otp: '1234', flow: 'register', name: 'Asha Verma' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.isNewUser).toBe(true);

    const user = await User.findOne({ phone: '9876500011' });

    // notifyAdmins is deliberately not awaited by the controller, so give the
    // floating promise a turn to settle before asserting.
    await new Promise((r) => setTimeout(r, 300));

    const note = await Notification.findOne({ recipientType: 'admin', type: 'NEW_USER' }).lean();
    expect(note).toBeTruthy();
    expect(String(note.recipientId)).toBe(String(admin._id));
    expect(String(note.referenceId)).toBe(String(user._id));
    expect(note.message).toContain('Asha Verma');
    expect(note.message).toContain('9876500011');
  });

  it('does not raise a NEW_USER alert when an existing customer signs in', async () => {
    await AdminUser.create({
      name: 'A One', email: 'a1@zeebac.com', passwordHash: 'hashed-for-test', isActive: true,
    });
    await User.create({ zeebacId: 'ZBC-OLD01', name: 'Old Hand', phone: '9876500022', referralCode: 'ZEEBACOLD150' });

    const res = mockRes();
    await customerLogin({ body: { phone: '9876500022', otp: '1234', flow: 'login' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.isNewUser).toBe(false);

    await new Promise((r) => setTimeout(r, 300));
    expect(await Notification.countDocuments({ type: 'NEW_USER' })).toBe(0);
  });

  it('notifyAdminsOfNewUser says when the signup came through a referral', async () => {
    await AdminUser.create({
      name: 'A One', email: 'a1@zeebac.com', passwordHash: 'hashed-for-test', isActive: true,
    });
    const referrer = await User.create({ zeebacId: 'ZBC-REF9', name: 'Ref One', phone: '9876500033', referralCode: 'ZEEBACREF150' });
    const invitee = await User.create({
      zeebacId: 'ZBC-NEW9', name: 'Invitee', phone: '9876500044', referralCode: 'ZEEBACNEW150', referredBy: referrer._id,
    });

    await notifyAdminsOfNewUser(invitee);

    const note = await Notification.findOne({ type: 'NEW_USER' }).lean();
    expect(note.message).toContain('via a referral');
  });

  it('stores the rider and vendor KYC alerts, whose referenceType used to be rejected', async () => {
    const admin = await AdminUser.create({
      name: 'A One', email: 'a1@zeebac.com', passwordHash: 'hashed-for-test', isActive: true,
    });
    const rider = await makeRider('PENDING_REVIEW', 7);
    const vendor = await makeVendor('PENDING_REVIEW', 7);

    // These are the exact referenceType values the register paths send. The old
    // enum listed neither, so every new-rider alert was dropped on validation
    // while notifyAdmins logged a success.
    await notifyAdmins('RIDER_KYC', 'New Delivery Partner Application', 'Rider Name applied.', {
      referenceId: rider._id, referenceType: 'DeliveryPartner', url: `/admin/delivery-partners?id=${rider._id}`,
    });
    await notifyAdmins('VENDOR_KYC', 'New Vendor Registered', 'Owner created a merchant account.', {
      referenceId: vendor._id, referenceType: 'vendor', url: `/admin/vendors/${vendor._id}`,
    });

    const notes = await Notification.find({ recipientId: admin._id }).lean();
    expect(notes.map((n) => n.type).sort()).toEqual(['RIDER_KYC', 'VENDOR_KYC']);

    const riderNote = notes.find((n) => n.type === 'RIDER_KYC');
    expect(String(riderNote.referenceId)).toBe(String(rider._id));
    expect(riderNote.referenceType).toBe('DeliveryPartner');
    expect(riderNote.data.url).toContain(String(rider._id));
  });

  it('stores a notification for every active admin, and none for inactive ones', async () => {
    const a1 = await AdminUser.create({ name: 'A One', email: 'a1@zeebac.com', passwordHash: 'hashed-for-test', isActive: true });
    const a2 = await AdminUser.create({ name: 'A Two', email: 'a2@zeebac.com', passwordHash: 'hashed-for-test', isActive: true });
    await AdminUser.create({ name: 'Gone', email: 'gone@zeebac.com', passwordHash: 'hashed-for-test', isActive: false });

    await notifyAdmins('VENDOR_KYC', 'New Vendor Registered', 'Owner (9000000001) created a merchant account.');

    const notes = await Notification.find({ recipientType: 'admin' }).lean();
    expect(notes).toHaveLength(2);
    expect(notes.map((n) => String(n.recipientId)).sort()).toEqual(
      [String(a1._id), String(a2._id)].sort()
    );
    expect(notes[0].title).toBe('New Vendor Registered');
  });
});
