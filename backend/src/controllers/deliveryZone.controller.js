import mongoose from 'mongoose';
import DeliveryZone, { DEFAULT_SLOTS } from '../models/DeliveryZone.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import logger from '../utils/logger.js';

/*
 * Admin management of delivery zones. Zones are the areas riders work in:
 * a centre point and a radius, grouped by city. Nothing here is seeded —
 * every zone is one an admin created.
 */

const DEMAND_LEVELS = ['LOW', 'NORMAL', 'HIGH_DEMAND', 'SURGE'];

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));

const slugPart = (s) => str(s).toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20);

/**
 * Checks and normalises the editable fields. `partial` allows a PATCH that
 * only carries some of them. Returns { error } or { data }.
 */
const readZoneInput = (body = {}, { partial = false } = {}) => {
  const data = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  if (!partial || has('name')) {
    const name = str(body.name);
    if (!name) return { error: 'Zone name is required' };
    data.name = name;
  }
  if (!partial || has('city')) {
    const city = str(body.city);
    if (!city) return { error: 'City is required' };
    data.city = city;
  }
  if (has('state') || !partial) data.state = str(body.state);

  if (!partial || has('latitude') || has('longitude')) {
    const lat = num(body.latitude);
    const lng = num(body.longitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) return { error: 'Enter a valid latitude for the zone centre' };
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) return { error: 'Enter a valid longitude for the zone centre' };
    data.centerCoordinates = { latitude: lat, longitude: lng };
  }
  if (!partial || has('radiusKm')) {
    const r = num(body.radiusKm);
    if (!Number.isFinite(r) || r < 1 || r > 50) return { error: 'Radius must be between 1 and 50 km' };
    data.radiusKm = r;
  }
  if (has('localities')) {
    const list = Array.isArray(body.localities) ? body.localities : String(body.localities || '').split(',');
    data.localities = [...new Set(list.map(str).filter(Boolean))].slice(0, 50);
  }
  if (has('demandLevel')) {
    if (!DEMAND_LEVELS.includes(body.demandLevel)) return { error: 'Invalid demand level' };
    data.demandLevel = body.demandLevel;
  }
  if (has('demandBadge')) data.demandBadge = str(body.demandBadge).slice(0, 60);
  if (has('surgeBonus')) {
    const b = num(body.surgeBonus);
    if (!Number.isFinite(b) || b < 0 || b > 1000) return { error: 'Surge bonus must be between 0 and 1000' };
    data.surgeBonus = b;
  }
  if (has('isActive')) data.isActive = Boolean(body.isActive);
  return { data };
};

const ridersByZone = async () => {
  const rows = await DeliveryPartner.aggregate([
    { $match: { workingZoneId: { $ne: null } } },
    { $group: { _id: '$workingZoneId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
};

// GET /admin/delivery/zones
export const adminListZones = async (req, res) => {
  try {
    const [zones, counts] = await Promise.all([
      DeliveryZone.find({}).sort({ city: 1, name: 1 }).lean(),
      ridersByZone(),
    ]);
    res.json({
      success: true,
      data: zones.map((z) => ({ ...z, ridersCount: counts.get(String(z._id)) || 0 })),
    });
  } catch (err) {
    logger.error(`adminListZones: ${err.message}`);
    res.status(500).json({ success: false, message: 'Failed to load zones' });
  }
};

// POST /admin/delivery/zones
export const adminCreateZone = async (req, res) => {
  try {
    const { error, data } = readZoneInput(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const clash = await DeliveryZone.findOne({
      city: new RegExp(`^${data.city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
      name: new RegExp(`^${data.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
    }).lean();
    if (clash) return res.status(409).json({ success: false, message: `${data.city} already has a zone called "${data.name}"` });

    const zoneId = `ZONE-${slugPart(data.city)}-${slugPart(data.name)}-${Date.now().toString(36).toUpperCase()}`;
    const zone = await DeliveryZone.create({
      ...data,
      zoneId,
      availableSlots: DEFAULT_SLOTS,
    });
    res.status(201).json({ success: true, data: { ...zone.toObject(), ridersCount: 0 } });
  } catch (err) {
    logger.error(`adminCreateZone: ${err.message}`);
    res.status(500).json({ success: false, message: 'Failed to create zone' });
  }
};

// PATCH /admin/delivery/zones/:id
export const adminUpdateZone = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid zone id' });
    const { error, data } = readZoneInput(req.body, { partial: true });
    if (error) return res.status(400).json({ success: false, message: error });

    const zone = await DeliveryZone.findByIdAndUpdate(req.params.id, { $set: data }, { new: true, runValidators: true }).lean();
    if (!zone) return res.status(404).json({ success: false, message: 'Zone not found' });

    // Riders working in it see the new name/city straight away.
    if (data.name || data.city) {
      await DeliveryPartner.updateMany(
        { workingZoneId: zone._id },
        { $set: { workingZone: zone.name, workingCity: zone.city } }
      );
    }
    const counts = await ridersByZone();
    res.json({ success: true, data: { ...zone, ridersCount: counts.get(String(zone._id)) || 0 } });
  } catch (err) {
    logger.error(`adminUpdateZone: ${err.message}`);
    res.status(500).json({ success: false, message: 'Failed to update zone' });
  }
};

// DELETE /admin/delivery/zones/:id — only a zone no rider works in.
export const adminDeleteZone = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid zone id' });
    const riders = await DeliveryPartner.countDocuments({ workingZoneId: req.params.id });
    if (riders > 0) {
      return res.status(409).json({
        success: false,
        code: 'ZONE_IN_USE',
        message: `${riders} rider${riders === 1 ? ' works' : 's work'} in this zone. Turn it off instead, or move them first.`,
      });
    }
    const zone = await DeliveryZone.findByIdAndDelete(req.params.id).lean();
    if (!zone) return res.status(404).json({ success: false, message: 'Zone not found' });
    res.json({ success: true, data: { _id: zone._id } });
  } catch (err) {
    logger.error(`adminDeleteZone: ${err.message}`);
    res.status(500).json({ success: false, message: 'Failed to delete zone' });
  }
};
