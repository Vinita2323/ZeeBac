/**
 * Products sold in options should take their price, MRP and stock from those
 * options. Products saved before that rule still hold whatever was typed in the
 * product-level boxes (or the old default stock of 50). This lists them and,
 * with --apply, corrects them.
 *
 *   node scripts/syncVariantProducts.js            (report only)
 *   node scripts/syncVariantProducts.js --apply    (write the changes)
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { deriveFromVariants } from '../src/utils/productVariant.util.js';

const APPLY = process.argv.includes('--apply');
const FIELDS = ['price', 'mrp', 'stock'];

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
  const products = mongoose.connection.db.collection('products');

  let total = 0;
  let wrong = 0;
  let applied = 0;
  for await (const p of products.find({ 'variants.0': { $exists: true } })) {
    total += 1;
    const next = deriveFromVariants(p.variants);
    const changed = FIELDS.filter((f) => Number(p[f]) !== next[f]);
    if (!changed.length) continue;
    wrong += 1;
    console.log(`${p._id}  ${p.name}`);
    changed.forEach((f) => console.log(`    ${f}: ${p[f] ?? '-'} -> ${next[f]}`));

    if (APPLY) {
      // Matching on the options as read skips a product sold in the meantime.
      const res = await products.updateOne({ _id: p._id, variants: p.variants }, { $set: next });
      if (res.matchedCount) applied += 1;
      else console.log('    ! changed while running - skipped, run again');
    }
  }

  console.log(`\n${total} product(s) with options, ${wrong} out of step.`);
  console.log(APPLY ? `Corrected ${applied}.` : 'Report only - nothing written. Re-run with --apply to correct them.');
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(`Failed: ${err.message}`);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
