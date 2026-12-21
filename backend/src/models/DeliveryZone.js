import mongoose from 'mongoose';

const deliveryZoneSchema = new mongoose.Schema(
  {
    zoneId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    city: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    state: {
      type: String,
      default: '',
      trim: true,
    },
    localities: [
      {
        type: String,
        trim: true,
      },
    ],
    centerCoordinates: {
      latitude: { type: Number, required: true },
      longitude: { type: Number, required: true },
    },
    radiusKm: {
      type: Number,
      default: 6,
      min: 1,
    },
    surgeMultiplier: {
      type: Number,
      default: 1.0,
      min: 1.0,
    },
    surgeBonus: {
      type: Number,
      default: 0,
      min: 0,
    },
    demandLevel: {
      type: String,
      enum: ['LOW', 'NORMAL', 'HIGH_DEMAND', 'SURGE'],
      default: 'HIGH_DEMAND',
    },
    demandBadge: {
      type: String,
      default: 'High Demand 🔥',
    },
    activeRidersCount: {
      type: Number,
      default: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    availableSlots: [
      {
        slotId: { type: String, required: true },
        timeRange: { type: String, required: true },
        label: { type: String, required: true },
        surgeBonus: { type: Number, default: 0 },
        incentiveBadge: { type: String, default: '' },
        isHot: { type: Boolean, default: false },
        maxCapacity: { type: Number, default: 30 },
      },
    ],
  },
  {
    timestamps: true,
  }
);

export const DEFAULT_SLOTS = [
  {
    slotId: 'slot_1',
    timeRange: '06:00 AM - 11:00 AM',
    label: 'Morning Breakfast Rush',
    surgeBonus: 40,
    incentiveBadge: '+₹40/hr guarantee',
    isHot: false,
    maxCapacity: 50,
  },
  {
    slotId: 'slot_2',
    timeRange: '11:00 AM - 04:00 PM',
    label: 'Lunch & Groceries Peak',
    surgeBonus: 0,
    incentiveBadge: 'High Demand',
    isHot: false,
    maxCapacity: 60,
  },
  {
    slotId: 'slot_3',
    timeRange: '04:00 PM - 09:00 PM',
    label: 'Evening Peak Surge',
    surgeBonus: 20,
    incentiveBadge: '+₹20 extra per order',
    isHot: true,
    maxCapacity: 80,
  },
  {
    slotId: 'slot_4',
    timeRange: '09:00 PM - 12:00 AM',
    label: 'Late Night Express',
    surgeBonus: 30,
    incentiveBadge: '+₹30 extra per order',
    isHot: true,
    maxCapacity: 40,
  },
];

// No zones are built in: an admin creates every zone (Admin → Delivery Zones).
// Kept so existing callers that still call it do nothing.
deliveryZoneSchema.statics.seedDefaultZonesIfEmpty = async function () {};

const DeliveryZone = mongoose.model('DeliveryZone', deliveryZoneSchema);
export default DeliveryZone;
