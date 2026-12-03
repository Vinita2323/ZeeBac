import mongoose from 'mongoose';

const subscriptionPlanSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    // Display label derived from durationDays (e.g. "1 Month", "45 Days"). Free text so admins can create any duration.
    planType: {
      type: String,
      required: true,
      trim: true,
    },
    // Order-based tier (Independent Seller / Established Retailers / Business
    // Enterprise / Brand-Manufacturer). Legacy duration plans have no tierCode.
    // Built-in tiers use INDEPENDENT / ESTABLISHED / ENTERPRISE / BRAND; admin-created plans get a generated code.
    tierCode: {
      type: String,
      default: null,
    },
    // Free completed online orders per monthly billing cycle (null = unlimited / legacy plan)
    freeOrdersPerMonth: {
      type: Number,
      min: 0,
      default: null,
    },
    // Charge (INR) deducted from the vendor wallet for every completed order beyond the free limit
    extraChargePerOrder: {
      type: Number,
      min: 0,
      default: 0,
    },
    sortOrder: {
      type: Number,
      default: 0,
    },
    durationDays: {
      type: Number,
      required: true,
      default: 30,
    },
    pricing: {
      independentStore: {
        type: Number,
        required: true,
        default: 499,
      },
      chainBrand: {
        type: Number,
        required: true,
        default: 999,
      },
    },
    features: [
      {
        type: String,
      },
    ],
    description: {
      type: String,
      default: '',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

subscriptionPlanSchema.index({ tierCode: 1 }, { unique: true, partialFilterExpression: { tierCode: { $type: 'string' } } });

/**
 * The four order-based monthly tiers. Price is the same for every shop type,
 * so both pricing fields carry the monthly fee (keeps resolvePlanPrice simple).
 */
export const DEFAULT_TIER_PLANS = [
  { tierCode: 'INDEPENDENT', name: 'Independent Seller', price: 499, freeOrdersPerMonth: 150, extraChargePerOrder: 6, sortOrder: 1 },
  { tierCode: 'ESTABLISHED', name: 'Established Retailers', price: 799, freeOrdersPerMonth: 200, extraChargePerOrder: 5, sortOrder: 2 },
  { tierCode: 'ENTERPRISE', name: 'Business Enterprise', price: 999, freeOrdersPerMonth: 300, extraChargePerOrder: 4, sortOrder: 3 },
  { tierCode: 'BRAND', name: 'Brand/Manufacturer', price: 1499, freeOrdersPerMonth: 500, extraChargePerOrder: 4, sortOrder: 4 },
];

let legacyIndexChecked = false;

/**
 * Seeds the four monthly order-based tiers if missing.
 * The first time tiers are created, the old duration-based plans (1 Month /
 * 3 Months / Yearly) are deactivated so vendors only see the new tiers.
 * Admin can re-activate them from the plans page.
 */
subscriptionPlanSchema.statics.seedDefaultsIfEmpty = async function () {
  // planType used to be unique; four tiers share planType "1 Month", so drop the old index once.
  if (!legacyIndexChecked) {
    legacyIndexChecked = true;
    try {
      const indexes = await this.collection.indexes();
      const legacy = indexes.find((i) => i.key && i.key.planType === 1 && i.unique);
      if (legacy) await this.collection.dropIndex(legacy.name);
    } catch (_) {
      // collection may not exist yet
    }
  }

  // Seed only once per database. After that the admin fully owns the plan list,
  // so a plan the admin deleted is never re-created here.
  const RewardConfig = mongoose.models.RewardConfig;
  const cfg = RewardConfig ? await RewardConfig.findOne().select('subscriptionPlansSeeded').lean() : null;
  if (cfg?.subscriptionPlansSeeded) return;
  const markSeeded = () =>
    RewardConfig ? RewardConfig.updateOne({}, { $set: { subscriptionPlansSeeded: true } }, { upsert: true }) : null;

  const existingTiers = await this.countDocuments({ tierCode: { $type: 'string' } });
  if (existingTiers > 0) {
    await markSeeded();
    return;
  }

  {
    await this.updateMany({ $or: [{ tierCode: null }, { tierCode: { $exists: false } }] }, { $set: { isActive: false } });
  }

  for (const t of DEFAULT_TIER_PLANS) {
    const found = await this.findOne({ tierCode: t.tierCode });
    if (found) continue;
    try {
      await this.create({
        name: t.name,
        planType: '1 Month',
        tierCode: t.tierCode,
        durationDays: 30,
        pricing: { independentStore: t.price, chainBrand: t.price },
        freeOrdersPerMonth: t.freeOrdersPerMonth,
        extraChargePerOrder: t.extraChargePerOrder,
        sortOrder: t.sortOrder,
        // Order-limit lines are generated live from freeOrdersPerMonth / extraChargePerOrder (see toPlanView)
        features: [
          'Listed on Customer Map & Search',
          'Offer Cashbacks to ZeeBac users',
          'QR Code & In-Store Payments',
        ],
        description: '',
        isActive: true,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err; // created concurrently
    }
  }
  await markSeeded();
};

/** "1 Month", "3 Months", "Yearly" for the classic durations, otherwise "<n> Days". */
export const durationLabel = (days) => {
  const d = Number(days);
  if (d === 30) return '1 Month';
  if (d === 90) return '3 Months';
  if (d === 180) return '6 Months';
  if (d === 365) return 'Yearly';
  return `${d} Days`;
};

const SubscriptionPlan = mongoose.model('SubscriptionPlan', subscriptionPlanSchema);
export default SubscriptionPlan;

// ─── Plan benefits shown to vendors/admins ────────────────────────────────────
// The order-limit lines are generated from the plan's real settings, so they can never
// go stale when an admin changes free orders or the extra-order charge. Admin-typed
// features are shown after them (old auto-written copies of those lines are dropped).
const AUTO_FEATURE_PATTERNS = [
  /free completed online orders/i,
  /per completed order after the free limit/i,
  /unlimited completed online orders/i,
  /no charge for orders after the free limit/i,
];
const AUTO_DESCRIPTION_PATTERN = /free orders\s*·|\/extra order/i;

export const stripAutoFeatures = (features = []) =>
  (features || []).filter((f) => f && !AUTO_FEATURE_PATTERNS.some((re) => re.test(String(f))));

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Order-limit benefit lines for a plan (or a vendor's subscription snapshot). */
export const buildPlanBenefits = ({ tierCode, freeOrdersPerMonth, extraChargePerOrder }) => {
  if (!tierCode) return [];
  if (freeOrdersPerMonth == null) return ['Unlimited completed online orders every billing cycle'];
  const lines = [`${Number(freeOrdersPerMonth).toLocaleString('en-IN')} free completed online orders every billing cycle`];
  lines.push(
    Number(extraChargePerOrder) > 0
      ? `${money(extraChargePerOrder)} per completed order after the free limit (deducted from wallet)`
      : 'No charge for orders after the free limit'
  );
  return lines;
};

/** API view of a plan: adds displayFeatures / customFeatures / summary built from live settings. */
export const toPlanView = (plan) => {
  const obj = plan?.toObject ? plan.toObject() : { ...plan };
  const customFeatures = stripAutoFeatures(obj.features);
  const benefits = buildPlanBenefits(obj);
  const summary = obj.tierCode
    ? [
        `${money(obj.pricing?.independentStore)}${obj.pricing?.chainBrand !== obj.pricing?.independentStore ? ` / ${money(obj.pricing?.chainBrand)}` : ''} for ${obj.durationDays} days`,
        obj.freeOrdersPerMonth == null ? 'unlimited orders' : `${obj.freeOrdersPerMonth} free orders`,
        obj.freeOrdersPerMonth != null && Number(obj.extraChargePerOrder) > 0 ? `${money(obj.extraChargePerOrder)}/extra order` : null,
      ].filter(Boolean).join(' · ')
    : null;
  return {
    ...obj,
    customFeatures,
    displayFeatures: [...benefits, ...customFeatures],
    summary,
    // Old seeded descriptions repeated the numbers; replace those with the live summary.
    description: obj.description && !AUTO_DESCRIPTION_PATTERN.test(obj.description) ? obj.description : summary || obj.description || '',
  };
};
