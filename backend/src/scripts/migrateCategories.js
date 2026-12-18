/**
 * One-off migration that separates business structure from category and
 * collapses duplicate categories.
 *
 *   node src/scripts/migrateCategories.js            # dry run, writes nothing
 *   node src/scripts/migrateCategories.js --apply    # takes a backup, then writes
 *
 * Safe to run more than once: every step is idempotent, and a second --apply
 * finds nothing left to do.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import Vendor from '../models/Vendor.js';
import Category, { toCategorySlug, cleanCategoryName } from '../models/Category.js';

const APPLY = process.argv.includes('--apply');

/** The only two values `shopType` may hold. Anything else is a category that
 *  was written into the wrong field. */
const VALID_SHOP_TYPES = ['Independent Store', 'Chain & Brand'];

/**
 * Duplicate categories to collapse, as slug -> surviving category name.
 *
 * Edit this before running. Each key is retired and every vendor under it is
 * moved to the value; nothing is deleted until its vendors have moved.
 */
const MERGE_INTO = {
  'supermarket': 'Groceries & Supermarkets',
  'food-and-dining': 'Restaurants & Cafes',
  'dining-and-cafe': 'Restaurants & Cafes',
  'bakery-and-cafe': 'Restaurants & Cafes',
  'beauty-and-wellness': 'Beauty & Personal Care',
  'test-category': 'Other',
};

const log = (...a) => console.log(...a);

const backup = async () => {
  const dir = path.resolve('backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `pre-category-migration-${stamp}.json`);
  const payload = {
    takenAt: new Date().toISOString(),
    db: mongoose.connection.name,
    note: 'Contains vendor PII. Never commit or share.',
    collections: {
      vendors: await mongoose.connection.collection('vendors').find({}).toArray(),
      categories: await mongoose.connection.collection('categories').find({}).toArray(),
    },
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 1));
  log(`  Backup written: ${file}`);
  log(`  vendors=${payload.collections.vendors.length} categories=${payload.collections.categories.length}`);
  return file;
};

/** Step 1 — a category sitting in shopType moves out of shopType. */
const fixShopTypes = async () => {
  log('\n[1] shopType must be business structure only');
  const strays = await Vendor.find({
    shopType: { $nin: [...VALID_SHOP_TYPES, null, ''] },
  }).select('zeebacId storeName shopType category').lean();

  if (!strays.length) return log('  Nothing to fix.');

  for (const v of strays) {
    // Chain & Brand is never inferred: a store is only a chain if it was
    // recorded as one. Guessing that from a category would silently change a
    // vendor's commercial tier, which drives their minimum cashback rate.
    const target = 'Independent Store';
    const adoptCategory = !v.category ? v.shopType : null;

    log(`  ${v.zeebacId} ${v.storeName || '(no name)'}: shopType "${v.shopType}" -> "${target}"`
      + (adoptCategory ? `, category <empty> -> "${adoptCategory}"` : `, category "${v.category}" kept`));

    if (APPLY) {
      const set = { shopType: target };
      if (adoptCategory) set.category = adoptCategory;
      await Vendor.updateOne({ _id: v._id }, { $set: set });
    }
  }
  log(`  ${strays.length} vendor(s)${APPLY ? ' updated' : ' would be updated'}.`);
};

/** Step 2 — collapse duplicate categories, moving their vendors first. */
const mergeDuplicates = async () => {
  log('\n[2] Merge duplicate categories');
  let moved = 0;
  let retired = 0;

  for (const [fromSlug, intoName] of Object.entries(MERGE_INTO)) {
    const from = await Category.findOne({ slug: fromSlug }).lean();
    const into = await Category.findOne({ slug: toCategorySlug(intoName) }).lean();

    if (!into) {
      log(`  SKIP "${fromSlug}": target "${intoName}" does not exist. Create it first.`);
      continue;
    }
    // Vendors may carry the old label even when the Category row is already
    // gone -- a previous partial run, or a name typed straight into a vendor.
    // Match on every stored category whose slug is the one being merged, so a
    // casing or spacing variant is not left behind.
    const allUsed = await Vendor.distinct('category', { category: { $nin: [null, ''] } });
    const vendorNames = allUsed.filter((n) => toCategorySlug(n) === fromSlug);
    const count = vendorNames.length
      ? await Vendor.countDocuments({ category: { $in: vendorNames } })
      : 0;

    if (count) {
      log(`  ${vendorNames.map((n) => `"${n}"`).join(', ')} -> "${into.name}": ${count} vendor(s)`);
      if (APPLY) {
        await Vendor.updateMany({ category: { $in: vendorNames } }, { $set: { category: into.name } });
      }
      moved += count;
    }

    if (from) {
      log(`  retire category "${from.name}"`);
      if (APPLY) await Category.deleteOne({ _id: from._id });
      retired += 1;
    }
  }
  log(`  ${moved} vendor(s) moved, ${retired} categor(ies) retired${APPLY ? '' : ' (dry run)'}.`);
};

/** Step 3 — every category a vendor uses must exist as a Category row, or it
 *  cannot appear in the customer strip at all now that the strip is admin-led. */
const backfillMissingCategories = async () => {
  log('\n[3] Back-fill Category rows for anything vendors still use');
  const used = await Vendor.distinct('category', { category: { $nin: [null, ''] } });
  const existing = new Set((await Category.find().select('slug').lean()).map((c) => c.slug));

  const maxOrder = (await Category.find().sort({ displayOrder: -1 }).limit(1).select('displayOrder').lean())[0]?.displayOrder || 0;
  let order = maxOrder;
  let created = 0;

  for (const raw of used) {
    const name = cleanCategoryName(raw);
    const slug = toCategorySlug(name);
    if (!slug || existing.has(slug)) continue;
    existing.add(slug);
    order += 10;
    log(`  create "${name}" (inactive, so an admin reviews it before customers see it)`);
    if (APPLY) await Category.create({ name, slug, displayOrder: order, isActive: false });
    created += 1;
  }
  if (!created) log('  Nothing missing.');
};

/**
 * Product sub-categories, lifted out of `getDefaultCategoriesForVendor()` in
 * vendor.controller.js and attached to the categories they belong to.
 *
 * That function matched a store's category string against keywords, which got
 * three of these wrong: "Health & Fitness" (a gym-gear shop) matched 'health'
 * and was served the pharmacy list, while "Home & Furniture" and
 * "Jewellery & Watches" matched nothing and fell through to a generic
 * "Bestsellers / Daily Essentials" list. The 'automobile' branch was dead code
 * outright -- 'automobile'.includes('mobile') is true, so it always matched
 * electronics first. Those are fixed here.
 *
 * Only added where a category has none yet, so an admin's own edits are never
 * overwritten by a re-run.
 */
const SUBCATEGORY_SEED = {
  'groceries-and-supermarkets': ['Vegetables & Fruits', 'Atta, Rice & Dal', 'Oil, Ghee & Masala', 'Dairy, Bread & Eggs', 'Snacks & Namkeen', 'Drinks & Juices', 'Personal & Home Care'],
  'restaurants-and-cafes': ['Starters & Snacks', 'Main Course', 'Breads & Rice', 'Beverages & Shakes', 'Pizzas & Burgers', 'Desserts & Sweets', 'Combos & Thalis'],
  'fashion-and-apparel': ["Men's Wear", "Women's Wear", 'Kids Wear', 'Footwear', 'Bags & Accessories', 'Watches & Eyewear', 'Ethnic Wear'],
  'electronics': ['Mobile Accessories', 'Audio & Headphones', 'Cables & Chargers', 'Smart Wearables', 'Computer & Gaming', 'Storage & Memory', 'Home Appliances'],
  'health-and-pharmacy': ['Medicines & First Aid', 'Health Supplements', 'Personal Hygiene', 'Baby & Mother Care', 'Medical Equipment', 'Ayurvedic & Herbal', 'Wellness'],
  'beauty-and-personal-care': ['Skin Care', 'Hair Care', 'Makeup & Cosmetics', 'Fragrances & Perfumes', 'Bath & Body', 'Tools & Accessories'],
  // Was falling through to the generic list.
  'home-and-furniture': ['Living Room', 'Bedroom', 'Kitchen & Dining', 'Storage & Wardrobes', 'Home Decor', 'Lighting & Fixtures', 'Hand & Power Tools', 'Electrical & Wiring'],
  // Was falling through to the generic list.
  'jewellery-and-watches': ['Gold Jewellery', 'Silver Jewellery', 'Diamond & Gemstones', 'Artificial Jewellery', 'Watches', 'Gifting & Coins'],
  // Was being served the pharmacy list.
  'health-and-fitness': ['Gym Equipment', 'Sports Nutrition', 'Activewear', 'Fitness Accessories', 'Yoga & Recovery', 'Supplements'],
  'other': ['Bestsellers', 'Daily Essentials', 'Featured Items', 'New Arrivals', 'Special Offers'],
};

/** Step 4 -- give each category the product sub-categories sellers pick from. */
const seedSubcategories = async () => {
  log('\n[4] Seed product sub-categories onto categories');
  let touched = 0;

  for (const [slug, names] of Object.entries(SUBCATEGORY_SEED)) {
    const cat = await Category.findOne({ slug });
    if (!cat) {
      log(`  SKIP "${slug}": no such category`);
      continue;
    }
    if (cat.subcategories?.length) {
      log(`  "${cat.name}" already has ${cat.subcategories.length} sub-categor(ies), left alone`);
      continue;
    }
    log(`  "${cat.name}": + ${names.length} sub-categor(ies) -> ${names.join(', ')}`);
    if (APPLY) {
      cat.subcategories = names.map((name, i) => ({ name, slug: toCategorySlug(name), displayOrder: i * 10, isActive: true }));
      await cat.save();
    }
    touched += 1;
  }
  log(`  ${touched} categor(ies)${APPLY ? ' seeded' : ' would be seeded'}.`);
};

/** How many categories get a chip in the customer's top strip. The rest are
 *  one tap away behind "All Categories". An admin can move any category
 *  either way afterwards with one click. */
const STRIP_SIZE = 6;

/** Step 5 -- decide the initial top strip, by the admin's display order. */
const setInitialStrip = async () => {
  log(`\n[5] Top strip: first ${STRIP_SIZE} active categories by display order`);
  const active = await Category.find({ isActive: true }).sort({ displayOrder: 1, name: 1 });

  let changed = 0;
  for (let i = 0; i < active.length; i += 1) {
    const cat = active[i];
    const shouldShow = i < STRIP_SIZE;
    if (cat.showInStrip === shouldShow) continue;
    log(`  "${cat.name}" -> ${shouldShow ? 'top strip' : 'All Categories'}`);
    if (APPLY) {
      cat.showInStrip = shouldShow;
      await cat.save();
    }
    changed += 1;
  }
  if (!changed) log('  Already as intended.');
};

/** Step 6 — what the customer strip will look like afterwards. */
const report = async () => {
  log('\n[6] Resulting state');
  const shopTypes = await Vendor.distinct('shopType');
  log(`  shopType values now: ${JSON.stringify(shopTypes.filter(Boolean))}`);

  const cats = await Category.find().sort({ displayOrder: 1, name: 1 }).lean();
  for (const c of cats) {
    const n = await Vendor.countDocuments({ category: c.name });
    const subs = (c.subcategories || []).length;
    const place = c.isActive ? (c.showInStrip === false ? 'in-all' : 'TOP   ') : 'hidden';
    log(`  ${place} ${String(c.displayOrder).padStart(4)} ${c.name.padEnd(28)} ${String(n).padStart(2)} vendor(s)  ${String(subs).padStart(2)} sub  [${c.icon || 'category'}]`);
  }
};

const main = async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  log(`Connected to "${mongoose.connection.name}"`);
  log(APPLY ? '\n*** APPLY MODE — the database will be written to ***' : '\n--- DRY RUN — nothing will be written (pass --apply to commit) ---');

  if (APPLY) {
    log('\n[0] Backup');
    await backup();
  }

  await fixShopTypes();
  await mergeDuplicates();
  await backfillMissingCategories();
  await seedSubcategories();
  await setInitialStrip();
  await report();

  log(APPLY ? '\nDone. Changes committed.' : '\nDry run complete. No changes were made.');
  await mongoose.disconnect();
};

main().catch(async (e) => {
  console.error('MIGRATION FAILED:', e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
