/**
 * Reports vendors whose stored location cannot place them on a map.
 *
 * Read-only: this script never writes. A shop's coordinates are the one thing
 * a script cannot guess — only the seller knows where their counter is — so the
 * output is a worklist for whoever can contact them, not a repair plan.
 *
 * Why it matters: with the location fixes in place, an order from a vendor in
 * this list shows "Live map unavailable" to the customer and falls back to a
 * default trip distance for the rider. Nothing breaks, but neither the map nor
 * the payout reflects reality until the coordinates are corrected.
 *
 * Categories reported:
 *   MISSING       no location object, or no coordinates array
 *   NULL_ISLAND   [0, 0] — an unset default, 8,500 km from India
 *   OUT_OF_RANGE  latitude beyond ±90 or longitude beyond ±180
 *   SWAPPED?      looks like [latitude, longitude] instead of GeoJSON
 *                 [longitude, latitude] — flagged, never auto-corrected
 *   FAR_FROM_CITY the point is a long way from the city named on the address
 *
 *   node scripts/auditVendorLocations.js
 *   node scripts/auditVendorLocations.js --out <dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import dotenv from 'dotenv';

import { normalizeCoordinates, isValidLatLng, distanceKmBetween } from '../src/utils/geo.util.js';

dotenv.config();

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;

// Rough centres, only used to spot a point in the wrong part of the country.
// Being ~50 km off here is fine; the check fires at 150 km.
const CITY_CENTRES = {
  lucknow: { lat: 26.8467, lng: 80.9462 },
  indore: { lat: 22.7196, lng: 75.8577 },
  kanpur: { lat: 26.4499, lng: 80.3319 },
  delhi: { lat: 28.6139, lng: 77.209 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  bangalore: { lat: 12.9716, lng: 77.5946 },
  hyderabad: { lat: 17.385, lng: 78.4867 },
  pune: { lat: 18.5204, lng: 73.8567 },
  bhopal: { lat: 23.2599, lng: 77.4126 },
};
const CITY_TOLERANCE_KM = 150;

// Mainland India plus islands, generously bounded.
const INDIA = { latMin: 6, latMax: 37, lngMin: 68, lngMax: 98 };
const looksIndian = (lat, lng) =>
  lat >= INDIA.latMin && lat <= INDIA.latMax && lng >= INDIA.lngMin && lng <= INDIA.lngMax;

const run = async () => {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const vendors = await db
    .collection('vendors')
    .find({})
    .project({ storeName: 1, zeebacId: 1, status: 1, location: 1, address: 1, phone: 1 })
    .toArray();

  const findings = [];
  let healthy = 0;

  for (const v of vendors) {
    const label = `${v.storeName || 'Unnamed'} (${v.zeebacId || v._id})`;
    const city = String(v.address?.city || '').trim();
    const raw = v.location?.coordinates;

    const add = (category, detail) =>
      findings.push({ category, label, city, status: v.status, phone: v.phone, detail, _id: String(v._id) });

    if (!Array.isArray(raw) || raw.length !== 2) {
      add('MISSING', 'no location.coordinates on the vendor record');
      continue;
    }

    const lng = Number(raw[0]);
    const lat = Number(raw[1]);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      add('MISSING', `coordinates are not numbers: ${JSON.stringify(raw)}`);
      continue;
    }
    if (lat === 0 && lng === 0) {
      add('NULL_ISLAND', 'coordinates are [0, 0] — an unset default');
      continue;
    }
    if (!isValidLatLng(lat, lng)) {
      add('OUT_OF_RANGE', `lat ${lat}, lng ${lng} is not a point on Earth`);
      continue;
    }

    // A GeoJSON pair read the wrong way round usually lands outside India
    // while its mirror lands inside it. Report, never rewrite: a genuine
    // coordinate can satisfy this too, and silently flipping it would move a
    // real shop.
    if (!looksIndian(lat, lng) && looksIndian(lng, lat)) {
      add('SWAPPED?', `stored [lng=${lng}, lat=${lat}] is outside India, but reading it as [lat=${lng}, lng=${lat}] is inside — verify with the seller`);
      continue;
    }

    const centre = CITY_CENTRES[city.toLowerCase()];
    if (centre) {
      const km = distanceKmBetween({ lat, lng }, centre);
      if (km !== null && km > CITY_TOLERANCE_KM) {
        add('FAR_FROM_CITY', `point is ${km} km from ${city}, the city on the address`);
        continue;
      }
    }

    healthy += 1;
  }

  const byCategory = findings.reduce((acc, f) => {
    (acc[f.category] ||= []).push(f);
    return acc;
  }, {});

  console.log(`\nScanned ${vendors.length} vendors — ${healthy} have a usable location.\n`);

  if (!findings.length) {
    console.log('No problems found.\n');
    await mongoose.disconnect();
    return;
  }

  for (const [category, rows] of Object.entries(byCategory)) {
    console.log(`${category} (${rows.length})`);
    for (const r of rows) {
      const where = r.city ? ` [${r.city}]` : '';
      const live = r.status === 'Verified' ? ' ** LIVE **' : '';
      console.log(`  ${r.label}${where}${live}`);
      console.log(`      ${r.detail}`);
    }
    console.log('');
  }

  const liveBroken = findings.filter((f) => f.status === 'Verified').length;
  if (liveBroken) {
    console.log(`${liveBroken} of these are Verified stores taking live orders — fix those first.\n`);
  }
  console.log('Nothing was modified. Coordinates must be corrected with the seller.\n');

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `vendor-location-audit-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(findings, null, 2));
    console.log(`Report written to ${file}\n`);
  }

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(`\nAudit failed: ${err.message}\n`);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
