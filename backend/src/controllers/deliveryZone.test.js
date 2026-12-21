import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import DeliveryZone from '../models/DeliveryZone.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { adminListZones, adminCreateZone, adminUpdateZone, adminDeleteZone } from './deliveryZone.controller.js';
import { getDeliveryZones } from './delivery.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const call = (fn, { body = {}, params = {}, query = {}, user = { id: 'admin', role: 'admin' } } = {}) =>
  new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); return this; } };
    fn({ user, body, params, query }, res);
  });

const zoneBody = (over = {}) => ({ name: 'Vijay Nagar', city: 'Indore', state: 'Madhya Pradesh', latitude: 22.75, longitude: 75.89, radiusKm: 5, ...over });

describe('admin delivery zones', () => {
  it('nothing is built in: an empty database has no zones', async () => {
    await DeliveryZone.seedDefaultZonesIfEmpty();
    expect(await DeliveryZone.countDocuments()).toBe(0);
    const r = await call(adminListZones);
    expect(r.body.data).toEqual([]);
  });

  it('creates a zone with slots and refuses a duplicate name in the same city', async () => {
    const r = await call(adminCreateZone, { body: zoneBody({ localities: 'Scheme 54, MR 10' }) });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ name: 'Vijay Nagar', city: 'Indore', radiusKm: 5, localities: ['Scheme 54', 'MR 10'] });
    expect(r.body.data.availableSlots.length).toBeGreaterThan(0);
    const dup = await call(adminCreateZone, { body: zoneBody({ name: 'vijay nagar' }) });
    expect(dup.status).toBe(409);
  });

  it('requires a real centre point, city and radius', async () => {
    expect((await call(adminCreateZone, { body: zoneBody({ latitude: '' }) })).status).toBe(400);
    expect((await call(adminCreateZone, { body: zoneBody({ city: ' ' }) })).status).toBe(400);
    expect((await call(adminCreateZone, { body: zoneBody({ radiusKm: 0 }) })).status).toBe(400);
  });

  it('renaming moves riders with it; a zone in use cannot be deleted', async () => {
    const z = (await call(adminCreateZone, { body: zoneBody() })).body.data;
    const riderId = new mongoose.Types.ObjectId();
    await DeliveryPartner.collection.insertOne({ _id: riderId, phone: '9000000001', workingZoneId: z._id, workingZone: z.name, workingCity: 'Indore' });

    const up = await call(adminUpdateZone, { params: { id: String(z._id) }, body: { name: 'Vijay Nagar East' } });
    expect(up.body.data).toMatchObject({ name: 'Vijay Nagar East', ridersCount: 1 });
    expect((await DeliveryPartner.collection.findOne({ _id: riderId })).workingZone).toBe('Vijay Nagar East');

    const del = await call(adminDeleteZone, { params: { id: String(z._id) } });
    expect(del.status).toBe(409);

    await DeliveryPartner.collection.updateOne({ _id: riderId }, { $set: { workingZoneId: null } });
    expect((await call(adminDeleteZone, { params: { id: String(z._id) } })).status).toBe(200);
    expect(await DeliveryZone.countDocuments()).toBe(0);
  });

  it('riders see only active zones and the cities that have them', async () => {
    await call(adminCreateZone, { body: zoneBody() });
    const off = (await call(adminCreateZone, { body: zoneBody({ name: 'Hazratganj', city: 'Lucknow', latitude: 26.85, longitude: 80.94 }) })).body.data;
    await call(adminUpdateZone, { params: { id: String(off._id) }, body: { isActive: false } });

    const riderId = new mongoose.Types.ObjectId();
    await DeliveryPartner.collection.insertOne({ _id: riderId, phone: '9000000002' });
    const r = await call(getDeliveryZones, { user: { id: String(riderId), role: 'delivery' } });
    expect(r.body.data.cities).toEqual(['Indore']);
    expect(r.body.data.zones.map((z) => z.name)).toEqual(['Vijay Nagar']);
  });
});
