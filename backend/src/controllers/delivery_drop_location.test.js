import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import Order from '../models/Order.js';
import DeliveryPartner from '../models/DeliveryPartner.js';

vi.mock('../services/notification.service.js', () => ({
  sendNotification: vi.fn(async () => ({})),
}));
vi.mock('../socket/index.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import { addSavedAddress, updateSavedAddress } from './user.controller.js';
import { getDeliveryOrders } from './delivery.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  await clearCollections();
  vi.restoreAllMocks();
});

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

describe('Customer map pin & rider drop address', () => {
  it('saves, updates, and clears pinned latitude/longitude on saved addresses', async () => {
    const user = await User.create({
      zeebacId: 'ZB9001',
      name: 'Meera',
      phone: '9988776655',
    });

    const addRes = makeRes();
    await addSavedAddress({
      user: { id: String(user._id) },
      body: {
        label: 'Home',
        houseNo: 'Flat 402, Royal Heights',
        street: 'Park Road, Hazratganj',
        landmark: 'City Mall',
        city: 'Lucknow',
        state: 'Uttar Pradesh',
        pincode: '226001',
        latitude: 26.8467,
        longitude: 80.9462,
      },
    }, addRes);

    expect(addRes.status).toHaveBeenCalledWith(201);
    const added = addRes.json.mock.calls[0][0].data;
    expect(added.latitude).toBeCloseTo(26.8467, 4);
    expect(added.longitude).toBeCloseTo(80.9462, 4);

    // Update coordinates via updateSavedAddress
    const updRes = makeRes();
    await updateSavedAddress({
      user: { id: String(user._id) },
      params: { id: String(added._id) },
      body: { latitude: 26.8501, longitude: 80.9502 },
    }, updRes);
    expect(updRes.status).toHaveBeenCalledWith(200);
    const updated = updRes.json.mock.calls[0][0].data;
    expect(updated.latitude).toBeCloseTo(26.8501, 4);
    expect(updated.longitude).toBeCloseTo(80.9502, 4);

    // Reject Null Island (0, 0) on add
    const nullRes = makeRes();
    await addSavedAddress({
      user: { id: String(user._id) },
      body: {
        label: 'Work',
        houseNo: 'Office 10',
        latitude: 0,
        longitude: 0,
      },
    }, nullRes);
    expect(nullRes.status).toHaveBeenCalledWith(201);
    const nullAddr = nullRes.json.mock.calls[0][0].data;
    expect(nullAddr.latitude).toBeUndefined();
    expect(nullAddr.longitude).toBeUndefined();
  });

  it('returns masked locality for string deliveryAddress on available orders and exact address + coords on active order', async () => {
    const customer = await User.create({
      zeebacId: 'ZB9002',
      name: 'Arjun',
      phone: '9876500001',
    });
    const vendor = await Vendor.create({
      zeebacId: 'ZV9002',
      storeName: 'City Mart',
      ownerName: 'Vikram',
      phone: '9876500002',
      status: 'Verified',
      applicationStatus: 'APPROVED',
      address: { fullAddress: '12 MG Road', city: 'Indore', state: 'MP', pincode: '452001' },
      location: { type: 'Point', coordinates: [75.8577, 22.7196] },
    });
    const rider = await DeliveryPartner.create({
      riderId: 'RD9002',
      name: 'Kabir',
      phone: '9876500003',
      applicationStatus: 'APPROVED',
      isOnline: true,
      status: 'BUSY',
      currentLocation: { latitude: 22.72, longitude: 75.86 },
    });

    const activeOrder = await Order.create({
      orderId: 'ZBC-DROP1',
      customerId: customer._id,
      customerName: customer.name,
      customerPhone: customer.phone,
      vendorId: vendor._id,
      vendorZeebacId: vendor.zeebacId,
      storeName: vendor.storeName,
      itemTotal: 200,
      totalAmount: 240,
      finalPayableAmount: 240,
      totalCashbackPoints: 10,
      fulfillmentType: 'delivery',
      orderStatus: 'OUT_FOR_DELIVERY',
      paymentMethod: 'CASH',
      paymentStatus: 'PENDING',
      deliveryAddress: 'Flat 301, Sapphire Towers, Vijay Nagar, Near Orbit Mall, Indore - 452010 (Arjun, 9876500001)',
      deliveryCoordinates: { latitude: 22.7533, longitude: 75.8937 },
      pickupCoordinates: { latitude: 22.7196, longitude: 75.8577 },
      riderDetails: { riderId: rider._id, name: rider.name, phone: rider.phone },
      items: [{ name: 'Milk', price: 200, quantity: 1 }],
    });
    rider.activeOrderId = activeOrder._id;
    await rider.save();

    const activeDash = makeRes();
    await getDeliveryOrders({ user: { id: String(rider._id) }, query: { lat: '22.72', lng: '75.86' } }, activeDash);
    expect(activeDash.status).toHaveBeenCalledWith(200);
    const activePayload = activeDash.json.mock.calls[0][0].data.activeOrder;
    expect(activePayload.deliveryAddress).toContain('Sapphire Towers');
    expect(activePayload.deliveryCoordinates.latitude).toBeCloseTo(22.7533, 4);
    expect(activePayload.deliveryCoordinates.longitude).toBeCloseTo(75.8937, 4);

    // Check masked preview for available order when rider is free
    await Order.create({
      orderId: 'ZBC-AVAIL1',
      customerId: customer._id,
      customerName: customer.name,
      customerPhone: customer.phone,
      vendorId: vendor._id,
      vendorZeebacId: vendor.zeebacId,
      storeName: vendor.storeName,
      itemTotal: 100,
      totalAmount: 140,
      finalPayableAmount: 140,
      totalCashbackPoints: 5,
      fulfillmentType: 'delivery',
      orderStatus: 'READY_FOR_PICKUP',
      paymentMethod: 'CASH',
      paymentStatus: 'PENDING',
      deliveryAddress: 'House 77, Saket Nagar, Near Apollo Hospital, Indore - 452018 (Arjun, 9876500001)',
      deliveryCoordinates: { latitude: 22.73, longitude: 75.88 },
      items: [{ name: 'Bread', price: 100, quantity: 1 }],
    });
    rider.activeOrderId = null;
    rider.status = 'AVAILABLE';
    await rider.save();

    const availDash = makeRes();
    await getDeliveryOrders({ user: { id: String(rider._id) }, query: { lat: '22.72', lng: '75.86' } }, availDash);
    const available = availDash.json.mock.calls[0][0].data.availableOrders;
    expect(available).toHaveLength(1);
    expect(available[0].deliveryAddress.area).toBe('Apollo Hospital');
    expect(available[0].deliveryAddress.city).toBe('Indore');
    expect(available[0].deliveryAddress.formattedAddress).not.toContain('House 77');
    expect(available[0].deliveryAddress.formattedAddress).not.toContain('9876500001');
  });
});
