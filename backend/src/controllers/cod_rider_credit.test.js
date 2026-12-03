import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import Order from '../models/Order.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import {
  checkDeliveryPhone,
  deliveryRegister,
  deliveryLogin,
  getDeliveryStatus,
  resubmitApplication,
  toggleAvailability,
  getDeliveryOrders,
  acceptDeliveryOrder,
  updateDeliveryOrderStatus,
  getDeliveryHistory,
  getDeliveryEarnings,
  adminApproveDeliveryPartner,
  adminRejectDeliveryPartner,
  adminSuspendDeliveryPartner,
  adminReactivateDeliveryPartner,
  adminAssignDeliveryOrder,
} from './delivery.controller.js';

vi.mock('../socket/index.js', () => ({
  getIO: vi.fn().mockReturnValue({
    to: vi.fn().mockReturnValue({
      emit: vi.fn(),
    }),
  }),
}));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

const setupDeliveryEnvironment = async (orderOverrides = {}) => {
  const vendor = await Vendor.create({
    zeebacId: `ZBV-${Math.floor(10000 + Math.random() * 90000)}`,
    ownerName: 'Vendor Owner',
    storeName: 'Zeebac Gourmet Store',
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    status: 'Verified',
  });

  const vendorWallet = await Wallet.create({
    ownerId: vendor._id,
    ownerType: 'Vendor',
    ownerZeebacId: vendor.zeebacId,
    balance: 2000, // Prepaid Cashback Reserve Pool
    totalEarned: 2000,
  });

  const customer = await User.create({
    zeebacId: `ZBC-${Math.floor(10000 + Math.random() * 90000)}`,
    name: 'Aman Customer',
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
  });

  const custWallet = await Wallet.create({
    ownerId: customer._id,
    ownerType: 'User',
    ownerZeebacId: customer.zeebacId,
    balance: 50,
    totalEarned: 50,
  });

  const order = await Order.create({
    orderId: `ZBC-ORD-${Date.now()}`,
    customerId: customer._id,
    customerName: customer.name,
    customerPhone: customer.phone,
    vendorId: vendor._id,
    vendorZeebacId: vendor.zeebacId,
    storeName: vendor.storeName,
    customerDetails: {
      name: customer.name,
      phone: customer.phone,
      deliveryAddress: 'Flat 402, Royal Palms, Hazratganj, Lucknow',
    },
    items: [
      {
        productId: new Vendor()._id,
        name: 'Organic Wheat Flour 5kg',
        price: 300,
        quantity: 1,
        cashbackPercentage: 10,
        cashbackPoints: 30,
      },
    ],
    totalAmount: 300,
    pointsRedeemed: 0,
    finalPayableAmount: 300,
    totalCashbackPoints: 30, // 30 Zeebac Points awarded on delivery
    fulfillmentType: 'delivery',
    paymentMethod: 'UPI_INTENT',
    paymentStatus: 'PAID',
    orderStatus: 'PREPARING',
    ...orderOverrides,
  });

  return { vendor, vendorWallet, customer, custWallet, order };
};

describe('COD delivery credits rider cash & earnings (regression)', () => {
  it('rider delivering a CASH order gets cash-in-hand and payout', async () => {
    const { order } = await setupDeliveryEnvironment({
      paymentMethod: 'CASH', paymentStatus: 'PENDING', totalAmount: 200, finalPayableAmount: 260, deliveryPayout: 40, orderStatus: 'READY_FOR_PICKUP',
    });
    const rider = await DeliveryPartner.create({ riderId: 'DLV-COD1', name: 'Cod Rider', phone: '9444433333', vehicleNo: 'MP09 AB 1234', applicationStatus: 'APPROVED', isOnline: true, status: 'AVAILABLE' });
    const u = { id: rider._id.toString() };
    const p = { id: order._id.toString() };
    const acc = makeRes(); await acceptDeliveryOrder({ user: u, params: p }, acc);
    for (const status of ['ARRIVED_AT_PICKUP', 'PICKED_UP']) {
      const r = makeRes(); await updateDeliveryOrderStatus({ user: u, params: p, body: { status } }, r);
      expect(r.status).toHaveBeenCalledWith(200);
    }
    const otp = (await Order.findById(order._id)).riderDetails.deliveryOtp;
    const d = makeRes(); await updateDeliveryOrderStatus({ user: u, params: p, body: { status: 'DELIVERED', deliveryOtp: otp } }, d);
    expect(d.status).toHaveBeenCalledWith(200);
    const fr = await DeliveryPartner.findById(rider._id).lean();
    expect(fr.cashInHand).toBe(260);
    expect(fr.totalEarnings).toBe(40);
    expect(fr.completedDeliveries).toBe(1);
    expect(fr.earningsLedger.map((e) => e.type)).toEqual(['DELIVERY_PAYOUT', 'COD_CASH_COLLECTED']);

    // Opening the earnings screen must NOT credit the same order again
    await getDeliveryEarnings({ user: u }, makeRes());
    const again = await DeliveryPartner.findById(rider._id).lean();
    expect(again.cashInHand).toBe(260);
    expect(again.totalEarnings).toBe(40);
    expect(again.completedDeliveries).toBe(1);
  });

  it('repairs a delivered COD order whose rider credit was lost (exactly once)', async () => {
    const rider = await DeliveryPartner.create({ riderId: 'DLV-COD2', name: 'Lost Credit Rider', phone: '9444422222', vehicleNo: 'MP09 AB 4321', applicationStatus: 'APPROVED', isOnline: true, status: 'AVAILABLE' });
    await setupDeliveryEnvironment({
      paymentMethod: 'CASH', paymentStatus: 'PAID', totalAmount: 200, finalPayableAmount: 260, deliveryPayout: 40, orderStatus: 'DELIVERED',
      riderDetails: { riderId: rider._id, name: rider.name, phone: rider.phone, deliveredAt: new Date() },
    });

    const res1 = makeRes();
    await getDeliveryEarnings({ user: { id: rider._id.toString() } }, res1);
    expect(res1.status).toHaveBeenCalledWith(200);
    const body = res1.json.mock.calls[0][0].data;
    expect(body.cashInHand).toBe(260);

    await getDeliveryEarnings({ user: { id: rider._id.toString() } }, makeRes());
    const fr = await DeliveryPartner.findById(rider._id).lean();
    expect(fr.cashInHand).toBe(260);
    expect(fr.totalEarnings).toBe(40);
    expect(fr.completedDeliveries).toBe(1);
  });
});
