/**
 * Welcome-coins bucket migration (bucketsVersion 1 → 2).
 *
 * Splits the one-time promotional grant out of `earnedCoins` into its own
 * `welcomeCoins` bucket, so the vendor wallet screen can show it separately.
 *
 * What it does NOT do, on purpose:
 *   • It never changes a wallet's `balance`. Coins only move sideways between
 *     two buckets that already have identical rules (cashback-only, never
 *     withdrawable), so no seller gains or loses a single coin.
 *   • It never writes a WalletTransaction. No money moved, so inventing ledger
 *     rows would corrupt the history this migration exists to respect.
 *   • It skips any wallet whose balance does not equal the sum of its buckets.
 *     Those are unmigrated or corrupted (see scripts/migrateCoinBuckets.js) and
 *     must be fixed there first — guessing a split here would manufacture coins
 *     that no transaction history explains.
 *
 * How much is "still welcome coins"?
 *   Welcome and earned coins were indistinguishable once credited, so the
 *   remaining grant cannot be recovered exactly. We take:
 *
 *       welcomeCoins = min(vendor.welcomeCoinsAmount, wallet.earnedCoins)
 *
 *   which can never show more promotional coins than were granted, nor more
 *   than the wallet actually holds. Where a store has already spent part of the
 *   grant, this attributes the remainder to the grant first — generous to the
 *   seller's "free coins" figure, and conservative about `earnedCoins`, which is
 *   the bucket that matters for settlement reporting.
 *
 * DEFAULT IS A DRY RUN — nothing is written.
 *   node scripts/migrateWelcomeCoinsBucket.js              → print the plan
 *   node scripts/migrateWelcomeCoinsBucket.js --out <dir>  → also write plan JSON
 *   node scripts/migrateWelcomeCoinsBucket.js --apply      → apply it
 */
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => `₹${r2(n).toLocaleString('en-IN')}`;

const run = async () => {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const wallets = await db
    .collection('wallets')
    .find({ ownerType: { $in: ['Vendor', 'vendor', 'VENDOR'] } })
    .toArray();

  const vendorIds = wallets.map((w) => w.ownerId);
  const vendors = await db
    .collection('vendors')
    .find({ _id: { $in: vendorIds } })
    .project({ storeName: 1, zeebacId: 1, welcomeCoinsGranted: 1, welcomeCoinsAmount: 1 })
    .toArray();
  const vendorById = new Map(vendors.map((v) => [String(v._id), v]));

  const plan = [];
  const skipped = [];
  const untouched = [];

  for (const w of wallets) {
    const vendor = vendorById.get(String(w.ownerId));
    const label = vendor ? `${vendor.storeName} (${vendor.zeebacId})` : String(w.ownerId);
    const version = Number(w.bucketsVersion || 0);

    if (version === 0) {
      skipped.push({ label, reason: 'legacy wallet, not bucketed — run migrateCoinBuckets.js first' });
      continue;
    }
    if (version >= 2) {
      untouched.push({ label, reason: 'already at bucketsVersion 2' });
      continue;
    }

    const welcome = r2(w.welcomeCoins || 0);
    const purchased = r2(w.purchasedPoints || 0);
    const earned = r2(w.earnedCoins || 0);
    const cash = r2(w.cashEarnings || 0);
    const balance = r2(w.balance || 0);
    const sum = r2(welcome + purchased + earned + cash);

    // Refuse to touch a wallet whose numbers do not already add up.
    if (Math.abs(sum - balance) >= 0.01) {
      skipped.push({
        label,
        reason: `balance ${money(balance)} does not match buckets ${money(sum)} — fix in migrateCoinBuckets.js first`,
        balance,
        buckets: { welcome, purchased, earned, cash },
      });
      continue;
    }

    const granted = vendor?.welcomeCoinsGranted ? r2(vendor.welcomeCoinsAmount || 0) : 0;
    const move = r2(Math.min(granted, earned));

    plan.push({
      walletId: String(w._id),
      vendorId: String(w.ownerId),
      label,
      granted,
      move,
      before: { welcomeCoins: welcome, earnedCoins: earned },
      after: { welcomeCoins: r2(welcome + move), earnedCoins: r2(earned - move) },
      balance,
    });
  }

  // ── Report ──
  console.log(`\nWelcome-coins bucket migration — ${APPLY ? 'APPLY' : 'DRY RUN'}`);
  console.log(`Vendor wallets scanned : ${wallets.length}`);
  console.log(`To migrate             : ${plan.length}`);
  console.log(`Already at version 2   : ${untouched.length}`);
  console.log(`Skipped                : ${skipped.length}`);

  if (plan.length) {
    console.log('\n── Planned moves (earnedCoins → welcomeCoins) ──');
    for (const p of plan) {
      console.log(
        `  ${p.label}\n    granted ${money(p.granted)} | moving ${money(p.move)} | ` +
          `earned ${money(p.before.earnedCoins)} → ${money(p.after.earnedCoins)} | balance ${money(p.balance)} (unchanged)`
      );
    }
  }
  if (skipped.length) {
    console.log('\n── Skipped (need attention) ──');
    for (const s of skipped) console.log(`  ${s.label}: ${s.reason}`);
  }

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `welcome-coins-plan-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ generatedAt: new Date(), plan, skipped, untouched }, null, 2));
    console.log(`\nPlan written to ${file}`);
  }

  if (!APPLY) {
    console.log('\nDry run — nothing was written. Re-run with --apply to commit.\n');
    await mongoose.disconnect();
    return;
  }

  let applied = 0;
  for (const p of plan) {
    // Guard on the exact values seen during planning: if the wallet moved in the
    // meantime, skip it rather than overwrite a concurrent change.
    const res = await db.collection('wallets').updateOne(
      {
        _id: new mongoose.Types.ObjectId(p.walletId),
        bucketsVersion: 1,
        earnedCoins: p.before.earnedCoins,
      },
      {
        $set: {
          welcomeCoins: p.after.welcomeCoins,
          earnedCoins: p.after.earnedCoins,
          bucketsVersion: 2,
        },
      }
    );
    if (res.modifiedCount) applied += 1;
    else console.log(`  ! ${p.label} changed since planning — skipped`);
  }

  console.log(`\nApplied to ${applied} of ${plan.length} wallets. Balances unchanged.\n`);
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(`\nMigration failed: ${err.message}\n`);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
