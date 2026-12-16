/**
 * Repairs trip distance (and the rider payout derived from it) on orders that
 * were written before the checkout stored its own coordinates.
 *
 * The bug: `createOrder` never wrote `pickupCoordinates` / `deliveryCoordinates`,
 * so the trip was measured from the customer's *profile* GPS — their last login
 * fix, often another city. One order recorded 1098.3 km between a shop and a
 * customer standing in it, and the per-km payout turned that into ₹87,744.
 *
 * What it does:
 *   1. Backfills `pickupCoordinates` from the vendor's stored location.
 *   2. Backfills `deliveryCoordinates` ONLY from a saved address that both
 *      carries real coordinates and matches the order's delivery address text.
 *   3. Recomputes `deliveryDistanceKm`, `deliveryPayout` and the breakdown
 *      wherever the stored distance is beyond the plausible service radius.
 *
 * What it does NOT do, on purpose:
 *   • It never invents a drop point. An order whose address cannot be matched
 *     to a coordinate keeps no `deliveryCoordinates` at all — the live map now
 *     says "unavailable" for those, which is honest. Guessing one would put a
 *     confident wrong pin on a customer's door.
 *   • It never touches a DELIVERED or CANCELLED order. Those are settled
 *     history; rewriting a payout a rider was already paid would desync the
 *     earnings ledger. They are reported, not changed.
 *   • It never raises a payout. A distance correction can only reduce an
 *     inflated figure; if the recomputed payout is higher than what is stored,
 *     the order is reported and skipped so nobody is quietly underpaid or
 *     overpaid by a script.
 *   • It never writes a distance it cannot measure. Where no coordinate pair
 *     is recoverable, an implausible stored distance is replaced by the same
 *     2 km fallback the live code uses, and that is logged as an estimate.
 *
 * DEFAULT IS A DRY RUN — nothing is written.
 *   node scripts/backfillOrderGeo.js              → print the plan
 *   node scripts/backfillOrderGeo.js --out <dir>  → also write plan JSON
 *   node scripts/backfillOrderGeo.js --apply      → apply it
 */
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import dotenv from 'dotenv';

import { normalizeCoordinates, distanceKmBetween } from '../src/utils/geo.util.js';
import { calculateDeliveryPayout } from '../src/utils/deliveryPayout.util.js';

dotenv.config();

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;

// Orders already finished are history; their payouts have been settled.
const SETTLED_STATUSES = ['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'];
const FALLBACK_KM = 2.0;

const money = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;

/** Loose text match: does this saved address look like the order's address? */
const addressMatches = (saved, orderAddressText) => {
  if (!saved || !orderAddressText) return false;
  const haystack = String(orderAddressText).toLowerCase();
  const needle = String(saved.houseNo || '').trim().toLowerCase();
  // Require a reasonably distinctive fragment — "a" or "1" would match anything.
  if (needle.length < 6) return false;
  return haystack.includes(needle);
};

const run = async () => {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const config = await db.collection('deliverypayoutconfigs').findOne({}, { sort: { updatedAt: -1 } });
  const payoutConfig = config || {};
  const maxPlausibleKm = Number(payoutConfig.maxDeliveryRadiusKm || 20) * 2;
  console.log(`\nPlausible trip ceiling: ${maxPlausibleKm} km (2 × service radius)\n`);

  const orders = await db.collection('orders').find({ fulfillmentType: 'delivery' }).toArray();
  console.log(`Scanning ${orders.length} delivery orders…\n`);

  const vendorIds = [...new Set(orders.map((o) => String(o.vendorId)).filter(Boolean))];
  const vendors = await db
    .collection('vendors')
    .find({ _id: { $in: vendorIds.map((id) => new mongoose.Types.ObjectId(id)) } })
    .project({ storeName: 1, location: 1 })
    .toArray();
  const vendorById = new Map(vendors.map((v) => [String(v._id), v]));

  const customerIds = [...new Set(orders.map((o) => String(o.customerId)).filter(Boolean))];
  const customers = await db
    .collection('users')
    .find({ _id: { $in: customerIds.map((id) => new mongoose.Types.ObjectId(id)) } })
    .project({ savedAddresses: 1 })
    .toArray();
  const customerById = new Map(customers.map((c) => [String(c._id), c]));

  const plan = [];
  const settledButWrong = [];
  const unmeasurable = [];
  const wouldRaisePayout = [];
  let alreadyFine = 0;

  for (const ord of orders) {
    const label = `#${ord.orderId}`;
    const storedKm = Number(ord.deliveryDistanceKm);
    const storedPayout = Number(ord.deliveryPayout) || 0;

    const vendor = vendorById.get(String(ord.vendorId));
    const pickup = normalizeCoordinates(ord.pickupCoordinates) || normalizeCoordinates(vendor?.location);

    let drop = normalizeCoordinates(ord.deliveryCoordinates);
    if (!drop) {
      // Only from a saved address that both has coordinates and matches this order.
      const saved = customerById.get(String(ord.customerId))?.savedAddresses || [];
      const match = saved.find(
        (a) => normalizeCoordinates(a) && addressMatches(a, ord.deliveryAddress)
      );
      if (match) drop = normalizeCoordinates(match);
    }

    const measured = distanceKmBetween(pickup, drop);
    const storedIsImplausible = Number.isFinite(storedKm) && storedKm > maxPlausibleKm;

    // Nothing wrong and nothing to add.
    const hasCoordsAlready = Boolean(ord.pickupCoordinates && ord.deliveryCoordinates);
    if (!storedIsImplausible && hasCoordsAlready) {
      alreadyFine += 1;
      continue;
    }

    let newKm = null;
    let basis = '';
    if (measured !== null && measured <= maxPlausibleKm) {
      newKm = Math.max(0.5, measured);
      basis = 'measured from recovered coordinates';
    } else if (storedIsImplausible) {
      newKm = FALLBACK_KM;
      basis = 'ESTIMATE — no coordinates recoverable, using default';
    }

    if (SETTLED_STATUSES.includes(ord.orderStatus)) {
      if (storedIsImplausible) {
        settledButWrong.push({ label, status: ord.orderStatus, storedKm, storedPayout });
      }
      continue;
    }

    if (newKm === null) {
      // Distance is fine; we may still be able to add the missing coordinates.
      if (pickup || drop) {
        plan.push({
          orderId: ord.orderId, _id: ord._id, label,
          setPickup: !ord.pickupCoordinates && pickup ? pickup : null,
          setDrop: !ord.deliveryCoordinates && drop ? drop : null,
          km: null, payout: null, basis: 'coordinates backfill only',
        });
      }
      continue;
    }

    if (basis.startsWith('ESTIMATE')) unmeasurable.push(label);

    const corrected = calculateDeliveryPayout(newKm, payoutConfig);
    if (storedPayout > 0 && corrected.totalPayout > storedPayout) {
      wouldRaisePayout.push({ label, storedKm, storedPayout, newKm, newPayout: corrected.totalPayout });
      continue;
    }

    plan.push({
      orderId: ord.orderId, _id: ord._id, label,
      setPickup: !ord.pickupCoordinates && pickup ? pickup : null,
      setDrop: !ord.deliveryCoordinates && drop ? drop : null,
      before: { km: storedKm, payout: storedPayout },
      km: newKm,
      payout: corrected.totalPayout,
      breakdown: corrected,
      basis,
    });
  }

  console.log(`Already correct ........... ${alreadyFine}`);
  console.log(`To change ................. ${plan.length}`);
  console.log(`Settled, left alone ....... ${settledButWrong.length}`);
  console.log(`Skipped (payout would rise) ${wouldRaisePayout.length}`);
  console.log(`Distance is an estimate ... ${unmeasurable.length}\n`);

  for (const p of plan.slice(0, 40)) {
    if (p.km === null) {
      const bits = [];
      if (p.setPickup) bits.push(`pickup ${p.setPickup.lat},${p.setPickup.lng}`);
      if (p.setDrop) bits.push(`drop ${p.setDrop.lat},${p.setDrop.lng}`);
      else bits.push('drop NOT recoverable — map stays unavailable for this order');
      console.log(`  ${p.label}  ${bits.join('  |  ')}`);
    } else {
      console.log(
        `  ${p.label}  ${p.before.km} km ${money(p.before.payout)}  ->  ${p.km} km ${money(p.payout)}   (${p.basis})`
      );
    }
  }
  if (plan.length > 40) console.log(`  … and ${plan.length - 40} more`);

  if (settledButWrong.length) {
    // An inflated payout on a settled order may already sit in a rider's
    // balance. That is real money in their system, so it is surfaced here and
    // never corrected automatically — adjusting a paid ledger is a decision
    // for whoever owns the payroll, not for a backfill script.
    const riders = await db
      .collection('deliverypartners')
      .find({})
      .project({ name: 1, phone: 1, totalEarnings: 1, earningsLedger: 1 })
      .toArray();

    const creditFor = (orderId) => {
      for (const r of riders) {
        const hit = (r.earningsLedger || []).find(
          (e) => e.orderId === orderId && String(e.type || '').includes('DELIVERY_PAYOUT')
        );
        if (hit) return { rider: r.name, phone: r.phone, amount: Number(hit.amount) || 0, totalEarnings: Number(r.totalEarnings) || 0 };
      }
      return null;
    };

    console.log(`\nSettled orders with a bad distance — reported only, NOT changed:`);
    let creditedTotal = 0;
    for (const s of settledButWrong) {
      const credit = creditFor(s.label.replace(/^#/, ''));
      console.log(`  ${s.label}  ${s.status}  ${s.storedKm} km  ${money(s.storedPayout)}`);
      if (credit) {
        creditedTotal += credit.amount;
        console.log(
          `      !! ${money(credit.amount)} was CREDITED to rider ${credit.rider} (${credit.phone}); their balance is ${money(credit.totalEarnings)}`
        );
      } else {
        console.log(`      (no rider payout ledger entry found — nothing was paid out)`);
      }
    }
    if (creditedTotal > 0) {
      console.log(
        `\n  ${money(creditedTotal)} of inflated payout is sitting in rider balances.`
      );
      console.log(`  This script will not touch it. Decide and correct that by hand.`);
    }
  }

  if (wouldRaisePayout.length) {
    console.log(`\nSkipped because the correction would RAISE the payout (review by hand):`);
    for (const w of wouldRaisePayout.slice(0, 20)) {
      console.log(`  ${w.label}  ${w.storedKm} km ${money(w.storedPayout)} -> ${w.newKm} km ${money(w.newPayout)}`);
    }
  }

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `order-geo-plan-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ plan, settledButWrong, wouldRaisePayout }, null, 2));
    console.log(`\nPlan written to ${file}`);
  }

  if (!APPLY) {
    console.log(`\nDRY RUN — nothing written. Re-run with --apply to commit.\n`);
    await mongoose.disconnect();
    return;
  }

  let applied = 0;
  for (const p of plan) {
    const $set = {};
    if (p.setPickup) $set.pickupCoordinates = { latitude: p.setPickup.lat, longitude: p.setPickup.lng };
    if (p.setDrop) $set.deliveryCoordinates = { latitude: p.setDrop.lat, longitude: p.setDrop.lng };
    if (p.km !== null) {
      $set.deliveryDistanceKm = p.km;
      $set.deliveryPayout = p.payout;
      $set.deliveryPayoutBreakdown = p.breakdown;
    }
    if (!Object.keys($set).length) continue;

    // Guard on the value we planned against, so an order that changed in the
    // meantime is skipped rather than overwritten.
    const guard = { _id: p._id };
    if (p.km !== null) guard.deliveryDistanceKm = p.before.km;

    const res = await db.collection('orders').updateOne(guard, { $set });
    if (res.modifiedCount) applied += 1;
    else console.log(`  ! ${p.label} changed since planning — skipped`);
  }

  console.log(`\nApplied to ${applied} of ${plan.length} orders.\n`);
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(`\nBackfill failed: ${err.message}\n`);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
