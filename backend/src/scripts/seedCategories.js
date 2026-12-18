// Fills the Category collection: the bootstrap list plus every category
// existing vendors are already listed under.
//
//   node src/scripts/seedCategories.js
//
// Idempotent — running it twice adds nothing the second time. The server also
// runs this on boot; this script is for seeding a database by hand.
import dns from 'dns';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { seedCategories } from '../utils/category.util.js';
import Category from '../models/Category.js';

dotenv.config();
dns.setServers(['8.8.8.8', '1.1.1.1']);

const run = async () => {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error('MONGODB_URI is not defined in environment variables.');

  console.log('Connecting to MongoDB...');
  await mongoose.connect(mongoUri);

  const { created, fromVendors } = await seedCategories();
  console.log(`Created ${created} categor(ies) (${fromVendors} picked up from existing vendors).`);

  const all = await Category.find().sort({ displayOrder: 1, name: 1 }).lean();
  console.log('\nCategories now on the platform:');
  all.forEach((c) => console.log(`  ${c.isActive ? '●' : '○'} ${c.name}  (${c.icon})`));

  await mongoose.disconnect();
};

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Seeding failed:', err.message);
    process.exit(1);
  });
