import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import OtpVerification from '../models/OtpVerification.js';
import FraudAlert from '../models/FraudAlert.js';
import Story from '../models/Story.js';

vi.mock('../services/notification.service.js', () => ({
  sendNotification: vi.fn(async () => ({})),
}));
vi.mock('../socket/socket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import { suspendVendor, reactivateVendor, getAllVendors } from './admin.controller.js';
import { vendorLogin, refreshAccessToken } from './auth.controller.js';
import { vendorRegister } from './signup.controller.js';
import { getProductDetail, getVendorProducts } from './user.controller.js';
import { createOrder } from './order.controller.js';
import { getVendorMedia } from './storefront.controller.js';
import { getActiveStories } from './story.controller.js';
import { requireApprovedVendor } from '../middlewares/auth.middleware.js';
import { getStoreVisibilityQuery } from '../utils/subscription.util.js';
import { takeFraudAlertAction } from './fraud.controller.js';

const REASON = 'Repeated fake bills and customer complaints';

beforeAll(async () => {
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
  await connectTestDb();
}, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  await clearCollections();
  vi.restoreAllMocks();
});

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  res.cookie = vi.fn().mockReturnValue(res);
  return res;
};

const adminId = new mongoose.Types.ObjectId();
const adminReq = (over = {}) => ({
  user: { id: String(adminId), role: 'admin', name: 'Test Admin' },
  params: {},
  body: {},
  query: {},
  ip: '127.0.0.1',
  ...over,
});

const seedOtp = async (phone, purpose = 'login', otp = '1234') => {
  await OtpVerification.deleteMany({ phone });
  await OtpVerification.create({
    phone,
    otpHash: await bcrypt.hash(otp, 10),
    purpose,
    role: 'vendor',
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
};

const setupVendor = async (over = {}) => {
  const vendor = await Vendor.create({
    zeebacId: `ZV${Math.floor(1000 + Math.random() * 9000)}`,
    storeName: 'Fresh Mart',
    ownerName: 'Ravi Kumar',
    phone: '9876543210',
    businessType: 'Retailer',
    retailerSubtype: 'independent_store',
    shopType: 'Independent Store',
    status: 'Verified',
    applicationStatus: 'APPROVED',
    refreshToken: 'active-refresh-token',
    storeImages: ['https://example.com/store.jpg'],
    subscription: {
      status: 'ACTIVE',
      planType: '1 Month',
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
    ...over,
  });

  const product = await Product.create({
    vendorId: vendor._id,
    vendorZeebacId: vendor.zeebacId,
    name: 'Organic Apples',
    price: 120,
    mrp: 150,
    category: 'Grocery',
    stock: 20,
    isActive: true,
  });

  const customer = await User.create({
    zeebacId: `ZB${Math.floor(1000 + Math.random() * 9000)}`,
    name: 'Asha',
    phone: '9123456789',
    status: 'Active',
  });

  return { vendor, product, customer };
};

describe('Vendor suspend & reactivate', () => {
  it('requires a reason of at least 5 characters when suspending', async () => {
    const { vendor } = await setupVendor();
    const res = makeRes();
    await suspendVendor(adminReq({ params: { id: String(vendor._id) }, body: { reason: 'bad' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect((await Vendor.findById(vendor._id)).status).toBe('Verified');
  });

  it('suspends vendor, hides store/products/stories/media, blocks orders, and returns exact reason everywhere', async () => {
    const { vendor, product, customer } = await setupVendor();
    await Story.create({
      vendorId: vendor._id,
      mediaUrl: 'https://example.com/story.jpg',
      mediaType: 'image',
      isActive: true,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    // Suspend vendor
    const suspendRes = makeRes();
    await suspendVendor(adminReq({ params: { id: String(vendor._id) }, body: { reason: REASON } }), suspendRes);
    expect(suspendRes.status).toHaveBeenCalledWith(200);

    const suspended = await Vendor.findById(vendor._id);
    expect(suspended.status).toBe('Suspended');
    expect(suspended.preSuspensionStatus).toBe('Verified');
    expect(suspended.suspensionReason).toBe(REASON);
    expect(suspended.suspendedAt).toBeInstanceOf(Date);
    expect(suspended.refreshToken).toBeNull();
    expect(await AdminAuditLog.countDocuments({ action: 'VENDOR_SUSPENDED', vendorId: vendor._id })).toBe(1);

    // Admin list filtering: SUSPENDED includes it, APPROVED excludes it
    const suspList = makeRes();
    await getAllVendors(adminReq({ query: { applicationStatus: 'SUSPENDED' } }), suspList);
    expect(suspList.json.mock.calls[0][0].data).toHaveLength(1);

    const apprList = makeRes();
    await getAllVendors(adminReq({ query: { applicationStatus: 'APPROVED' } }), apprList);
    expect(apprList.json.mock.calls[0][0].data).toHaveLength(0);

    // Store discovery hides it
    expect(await Vendor.countDocuments(getStoreVisibilityQuery({ _id: vendor._id }))).toBe(0);

    // Product detail hides product
    const pdRes = makeRes();
    await getProductDetail({ params: { productId: String(product._id) } }, pdRes);
    expect(pdRes.status).toHaveBeenCalledWith(404);

    // Vendor products list returns empty (by _id and by zeebacId)
    const vpRes1 = makeRes();
    await getVendorProducts({ params: { vendorId: String(vendor._id) } }, vpRes1);
    expect(vpRes1.json.mock.calls[0][0].data).toEqual([]);

    const vpRes2 = makeRes();
    await getVendorProducts({ params: { vendorId: vendor.zeebacId } }, vpRes2);
    expect(vpRes2.json.mock.calls[0][0].data).toEqual([]);

    // Storefront media returns empty
    const mediaRes = makeRes();
    await getVendorMedia({ params: { vendorId: String(vendor._id) } }, mediaRes);
    expect(mediaRes.json.mock.calls[0][0].data).toEqual([]);

    // Stories feed excludes suspended vendor even without lat/lng
    const storiesRes = makeRes();
    await getActiveStories({ query: {}, user: null }, storiesRes);
    expect(storiesRes.json.mock.calls[0][0].data).toEqual([]);

    // Order creation is blocked
    const orderRes = makeRes();
    await createOrder({
      user: { id: String(customer._id), role: 'customer' },
      body: {
        vendorId: String(vendor._id),
        vendorZeebacId: vendor.zeebacId,
        items: [{ productId: String(product._id), name: product.name, price: 120, quantity: 1 }],
        paymentMethod: 'CASH',
      },
    }, orderRes);
    expect(orderRes.status).toHaveBeenCalledWith(403);
    expect(orderRes.json.mock.calls[0][0].code).toBe('VENDOR_SUSPENDED');

    // Login returns exact suspension reason
    await seedOtp(vendor.phone, 'login');
    const loginRes = makeRes();
    await vendorLogin({ body: { phone: vendor.phone, otp: '1234' } }, loginRes);
    expect(loginRes.status).toHaveBeenCalledWith(403);
    const loginPayload = loginRes.json.mock.calls[0][0];
    expect(loginPayload.code).toBe('VENDOR_SUSPENDED');
    expect(loginPayload.suspensionReason).toBe(REASON);
    expect(loginPayload.message).toContain(REASON);

    // Token refresh returns exact suspension reason
    const refreshToken = jwt.sign({ id: String(vendor._id), role: 'vendor' }, process.env.JWT_REFRESH_SECRET);
    const refreshRes = makeRes();
    await refreshAccessToken({ body: { refreshToken } }, refreshRes);
    expect(refreshRes.status).toHaveBeenCalledWith(403);
    expect(refreshRes.json.mock.calls[0][0].message).toContain(REASON);

    // Re-registration returns exact suspension reason
    await seedOtp(vendor.phone, 'signup');
    const regRes = makeRes();
    await vendorRegister({
      body: {
        phone: vendor.phone,
        otp: '1234',
        name: 'Ravi Kumar',
        businessType: 'Retailer',
        retailerSubtype: 'independent_store',
      },
    }, regRes);
    expect(regRes.status).toHaveBeenCalledWith(403);
    expect(regRes.json.mock.calls[0][0].code).toBe('VENDOR_SUSPENDED');
    expect(regRes.json.mock.calls[0][0].message).toContain(REASON);

    // Protected vendor middleware returns exact suspension reason
    const mwRes = makeRes();
    const next = vi.fn();
    await requireApprovedVendor({ user: { id: String(vendor._id), role: 'vendor' } }, mwRes, next);
    expect(next).not.toHaveBeenCalled();
    expect(mwRes.status).toHaveBeenCalledWith(403);
    expect(mwRes.json.mock.calls[0][0].code).toBe('VENDOR_SUSPENDED');
    expect(mwRes.json.mock.calls[0][0].message).toContain(REASON);

    // Reactivate restores full visibility and clears suspension fields
    const reactRes = makeRes();
    await reactivateVendor(adminReq({ params: { id: String(vendor._id) }, body: { reason: 'Resolved' } }), reactRes);
    expect(reactRes.status).toHaveBeenCalledWith(200);

    const restored = await Vendor.findById(vendor._id);
    expect(restored.status).toBe('Verified');
    expect(restored.suspensionReason).toBeNull();
    expect(restored.suspendedAt).toBeNull();
    expect(await Vendor.countDocuments(getStoreVisibilityQuery({ _id: vendor._id }))).toBe(1);

    const vpAfter = makeRes();
    await getVendorProducts({ params: { vendorId: String(vendor._id) } }, vpAfter);
    expect(vpAfter.json.mock.calls[0][0].data).toHaveLength(1);
  });

  it('saves suspensionReason and clears refreshToken when suspended from Fraud Alerts', async () => {
    const { vendor } = await setupVendor();
    const alert = await FraudAlert.create({
      alertKey: `vendor-test-${vendor._id}`,
      rule: 'vendor_txns_per_hour',
      title: 'Spike in vendor txns',
      category: 'vendor',
      severity: 'High',
      status: 'Under Review',
      reason: 'High hourly spike',
      vendorId: vendor._id,
      subjectType: 'Vendor',
      subjectId: vendor._id,
    });

    const res = makeRes();
    await takeFraudAlertAction(
      adminReq({
        params: { id: String(alert._id) },
        body: { action: 'suspend_account', accountType: 'Vendor', accountId: String(vendor._id), reason: 'Fraud spike confirmed' },
      }),
      res
    );
    expect(res.json.mock.calls[0][0].success).toBe(true);

    const updated = await Vendor.findById(vendor._id);
    expect(updated.status).toBe('Suspended');
    expect(updated.suspensionReason).toBe('Fraud spike confirmed');
    expect(updated.preSuspensionStatus).toBe('Verified');
    expect(updated.refreshToken).toBeNull();
  });
});
