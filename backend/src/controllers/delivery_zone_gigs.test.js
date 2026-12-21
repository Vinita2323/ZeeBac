import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import DeliveryPartner from '../models/DeliveryPartner.js';
import DeliveryZone, { DEFAULT_SLOTS } from '../models/DeliveryZone.js';
import DeliveryPayoutConfig from '../models/DeliveryPayoutConfig.js';
import {
  getDeliveryZones,
  updateRiderWorkingZone,
  detectRiderWorkingZone,
  getRiderGigs,
  bookRiderGig,
  cancelRiderGig,
  checkInRiderGig,
} from './delivery.controller.js';

let mongod;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  await mongoose.connect(uri);

  await DeliveryPayoutConfig.create({
    baseFare: 30,
    perKmRate: 10,
    minPayout: 30,
    maxCashInHandLimit: 1500,
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe('Rider Working Area Selection & Gig Booking Lifecycle Suite', () => {
  let rider;

  beforeEach(async () => {
    await DeliveryPartner.deleteMany({});
    await DeliveryZone.deleteMany({});
    // Zones are no longer built in; these stand in for zones an admin created.
    await DeliveryZone.insertMany([
      { zoneId: 'T-GOMTI', name: 'Gomti Nagar', city: 'Lucknow', state: 'Uttar Pradesh', centerCoordinates: { latitude: 26.8532, longitude: 80.9992 }, radiusKm: 6, demandLevel: 'SURGE', surgeBonus: 20, availableSlots: DEFAULT_SLOTS },
      { zoneId: 'T-HAZRAT', name: 'Hazratganj & Central', city: 'Lucknow', state: 'Uttar Pradesh', centerCoordinates: { latitude: 26.85, longitude: 80.949 }, radiusKm: 5, demandLevel: 'HIGH_DEMAND', surgeBonus: 15, availableSlots: DEFAULT_SLOTS },
      { zoneId: 'T-VIJAY', name: 'Vijay Nagar & Scheme 54', city: 'Indore', state: 'Madhya Pradesh', centerCoordinates: { latitude: 22.7533, longitude: 75.8937 }, radiusKm: 6, availableSlots: DEFAULT_SLOTS },
      { zoneId: 'T-REGAL', name: 'Regal Square & Central', city: 'Indore', state: 'Madhya Pradesh', centerCoordinates: { latitude: 22.7196, longitude: 75.8577 }, radiusKm: 5, availableSlots: DEFAULT_SLOTS },
    ]);

    rider = await DeliveryPartner.create({
      riderId: 'RDR-TEST-001',
      name: 'Vikas Rider',
      phone: '9876543210',
      applicationStatus: 'APPROVED',
      isOnline: false,
      status: 'OFFLINE',
      cashInHand: 0,
      workingZone: 'Gomti Nagar',
      workingCity: 'Lucknow',
    });
  });

  const mockRes = () => {
    const res = {};
    res.statusCode = 200;
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (data) => {
      res.data = data;
      return res;
    };
    return res;
  };

  it('1. fetches zones for rider city', async () => {
    const req = {
      user: { id: rider._id.toString() },
      query: { city: 'Lucknow' },
    };
    const res = mockRes();

    await getDeliveryZones(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.data.success).toBe(true);
    expect(Array.isArray(res.data.data.zones)).toBe(true);
    expect(res.data.data.zones.length).toBeGreaterThan(0);

    const gomti = res.data.data.zones.find((z) => z.name === 'Gomti Nagar');
    expect(gomti).toBeDefined();
    expect(gomti.city).toBe('Lucknow');
    expect(gomti.surgeBonus).toBe(20);
    expect(gomti.demandLevel).toBe('SURGE');
  });

  it('2. updates rider working zone and city correctly', async () => {
    const req = {
      user: { id: rider._id.toString() },
      body: {
        zoneName: 'Hazratganj & Central',
        city: 'Lucknow',
      },
    };
    const res = mockRes();

    await updateRiderWorkingZone(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.data.success).toBe(true);
    expect(res.data.data.workingZone).toBe('Hazratganj & Central');
    expect(res.data.data.workingCity).toBe('Lucknow');

    const updatedRider = await DeliveryPartner.findById(rider._id);
    expect(updatedRider.workingZone).toBe('Hazratganj & Central');
  });

  describe('working zone from the current location', () => {
    const detect = async (body) => {
      const res = mockRes();
      await detectRiderWorkingZone({ user: { id: rider._id.toString() }, body }, res);
      return res;
    };
    const currentZone = async () => {
      const res = mockRes();
      await getDeliveryZones({ user: { id: rider._id.toString() }, query: {} }, res);
      return res.data.data.currentZone;
    };

    it('does not report the old pre-filled default as the rider zone', async () => {
      expect(await currentZone()).toBe(null);
      const fresh = await DeliveryPartner.create({ riderId: 'RDR-2', name: 'New', phone: '9876543211' });
      expect(fresh.workingZone).toBe(null);
      expect(fresh.workingCity).toBe(null);
    });

    it('saves the zone the rider is standing in', async () => {
      const res = await detect({ lat: 22.7533, lng: 75.8937 });
      expect(res.data.data).toMatchObject({ inZone: true, workingZone: 'Vijay Nagar & Scheme 54', workingCity: 'Indore' });
      expect(await currentZone()).toBe('Vijay Nagar & Scheme 54');
    });

    it('picks the nearest centre where zones overlap', async () => {
      // Inside both Gomti Nagar (6 km) and Hazratganj (5 km), closer to Hazratganj.
      const res = await detect({ lat: 26.851, lng: 80.965 });
      expect(res.data.data.workingZone).toBe('Hazratganj & Central');
    });

    it('outside every zone it reports none and keeps an earlier choice', async () => {
      await detect({ lat: 26.8532, lng: 80.9992 });
      const res = await detect({ lat: 28.6139, lng: 77.209 });
      expect(res.data.data).toMatchObject({ inZone: false, workingZone: null });
      expect(await currentZone()).toBe('Gomti Nagar');
    });

    it('rejects an unusable location', async () => {
      expect((await detect({ lat: 0, lng: 0 })).statusCode).toBe(400);
      expect((await detect({})).statusCode).toBe(400);
    });
  });

  it('3. returns 7-day gig schedule and slots for working zone', async () => {
    const req = {
      user: { id: rider._id.toString() },
      query: { zoneName: 'Gomti Nagar' },
    };
    const res = mockRes();

    await getRiderGigs(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.data.success).toBe(true);
    expect(res.data.data.days.length).toBe(7);
    expect(res.data.data.days[0].isToday).toBe(true);
    expect(res.data.data.slots.length).toBeGreaterThan(0);
  });

  it('4. books a gig slot and prevents duplicate booking on the same date', async () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const bookReq = {
      user: { id: rider._id.toString() },
      body: {
        date: todayStr,
        slotId: 'slot_3', // Evening Peak Surge
        zoneName: 'Gomti Nagar',
      },
    };
    const res1 = mockRes();

    await bookRiderGig(bookReq, res1);

    expect(res1.statusCode).toBe(201);
    expect(res1.data.success).toBe(true);
    expect(res1.data.data.slotId).toBe('slot_3');
    expect(res1.data.data.status).toBe('BOOKED');
    expect(res1.data.data.surgeBonus).toBe(20);

    // Duplicate booking check
    const res2 = mockRes();
    await bookRiderGig(bookReq, res2);

    expect(res2.statusCode).toBe(400);
    expect(res2.data.success).toBe(false);
    expect(res2.data.message).toContain('already booked');
  });

  it('5. checks in to booked gig and automatically turns rider ONLINE', async () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const bookReq = {
      user: { id: rider._id.toString() },
      body: {
        date: todayStr,
        slotId: 'slot_1',
        zoneName: 'Gomti Nagar',
      },
    };
    const bookRes = mockRes();
    await bookRiderGig(bookReq, bookRes);
    const gigId = bookRes.data.data.gigId;

    // Verify initial rider status is offline
    const riderBefore = await DeliveryPartner.findById(rider._id);
    expect(riderBefore.isOnline).toBe(false);

    // Check-in
    const checkInReq = {
      user: { id: rider._id.toString() },
      params: { gigId },
    };
    const checkInRes = mockRes();
    await checkInRiderGig(checkInReq, checkInRes);

    expect(checkInRes.statusCode).toBe(200);
    expect(checkInRes.data.success).toBe(true);
    expect(checkInRes.data.isOnline).toBe(true);
    expect(checkInRes.data.status).toBe('AVAILABLE');
    expect(checkInRes.data.data.gig.status).toBe('CHECKED_IN');

    // DB verify
    const riderAfter = await DeliveryPartner.findById(rider._id);
    expect(riderAfter.isOnline).toBe(true);
    expect(riderAfter.status).toBe('AVAILABLE');
  });

  it('6. cancels booked gig slot successfully', async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowStr = tomorrow.toISOString().slice(0, 10);

    const bookReq = {
      user: { id: rider._id.toString() },
      body: {
        date: tomorrowStr,
        slotId: 'slot_2',
        zoneName: 'Gomti Nagar',
      },
    };
    const bookRes = mockRes();
    await bookRiderGig(bookReq, bookRes);
    const gigId = bookRes.data.data.gigId;

    const cancelReq = {
      user: { id: rider._id.toString() },
      params: { gigId },
    };
    const cancelRes = mockRes();
    await cancelRiderGig(cancelReq, cancelRes);

    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.data.success).toBe(true);
    expect(cancelRes.data.data.status).toBe('CANCELLED');

    const updatedRider = await DeliveryPartner.findById(rider._id);
    const gig = updatedRider.bookedGigs.find((g) => g.gigId === gigId);
    expect(gig.status).toBe('CANCELLED');
  });

  it('7. blocks gig check-in if cash in hand exceeds pocket limit', async () => {
    // Set rider cash in hand to ₹1,600 (exceeding ₹1,500 limit)
    await DeliveryPartner.findByIdAndUpdate(rider._id, { cashInHand: 1600 });

    const todayStr = new Date().toISOString().slice(0, 10);
    const bookReq = {
      user: { id: rider._id.toString() },
      body: {
        date: todayStr,
        slotId: 'slot_4',
        zoneName: 'Gomti Nagar',
      },
    };
    const bookRes = mockRes();
    await bookRiderGig(bookReq, bookRes);
    const gigId = bookRes.data.data.gigId;

    const checkInReq = {
      user: { id: rider._id.toString() },
      params: { gigId },
    };
    const checkInRes = mockRes();
    await checkInRiderGig(checkInReq, checkInRes);

    expect(checkInRes.statusCode).toBe(403);
    expect(checkInRes.data.code).toBe('CASH_LIMIT_EXCEEDED');
    expect(checkInRes.data.cashInHand).toBe(1600);

    // Rider should remain offline
    const updatedRider = await DeliveryPartner.findById(rider._id);
    expect(updatedRider.isOnline).toBe(false);
  });
});
