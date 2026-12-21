// A new delivery offer has to reach a rider whose app is CLOSED.
// It previously went out over the socket only, so an online rider with the app
// shut never heard about an offer -- they found it by opening the app, usually
// after somebody else had taken it.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const pushes = [];
vi.mock('../services/notification.service.js', () => ({
  sendPushToTokens: vi.fn(async (p) => { pushes.push(p); return (p.tokens || []).length; }),
}));

let riders = [];
let findThrows = false;
vi.mock('../models/DeliveryPartner.js', () => ({
  default: {
    find: (query) => {
      if (findThrows) throw new Error('db down');
      lastQuery = query;
      return { select: () => ({ lean: async () => riders }) };
    },
  },
}));

let lastQuery = null;
let emitted = [];
let socketThrows = false;
vi.mock('../socket/socket.js', () => ({
  getIO: () => {
    if (socketThrows) throw new Error('Socket.IO not initialised');
    return { to: (rooms) => ({ emit: (event, payload) => emitted.push({ rooms, event, payload }) }) };
  },
}));
vi.mock('./logger.js', () => ({ default: { warn: () => {}, info: () => {} } }));

const { emitNewDeliveryOrderToOnlineRiders } = await import('./riderPresence.util.js');

const flush = () => new Promise((r) => setTimeout(r, 20));

const payload = {
  orderId: 'ZBC-9001',
  storeName: 'Sharma Sweets',
  payout: 55,
  distanceKm: 2.4,
};

beforeEach(() => {
  pushes.length = 0;
  emitted = [];
  lastQuery = null;
  socketThrows = false;
  findThrows = false;
  riders = [
    { _id: 'r1', fcmTokens: ['tok-r1-phone'] },
    { _id: 'r2', fcmTokens: ['tok-r2-phone', 'tok-r2-tablet'] },
  ];
});

describe('new delivery offer reaches riders whose app is closed', () => {
  it('sends a push as well as the socket event', async () => {
    const count = await emitNewDeliveryOrderToOnlineRiders(payload);
    await flush();

    expect(count).toBe(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe('delivery:new_order');

    expect(pushes).toHaveLength(1);
    // One device per rider: the newest token of each.
    expect(pushes[0].tokens).toEqual(['tok-r1-phone', 'tok-r2-tablet']);
  });

  it('only offers to riders who can take it: online, approved, not mid-delivery', async () => {
    await emitNewDeliveryOrderToOnlineRiders(payload);
    expect(lastQuery.isOnline).toBe(true);
    expect(lastQuery.applicationStatus).toBe('APPROVED');
    expect(lastQuery.$or).toEqual([{ activeOrderId: null }, { activeOrderId: { $exists: false } }]);
  });

  it('carries the pay and distance a rider decides on', async () => {
    await emitNewDeliveryOrderToOnlineRiders(payload);
    await flush();
    expect(pushes[0].message).toContain('Sharma Sweets');
    expect(pushes[0].message).toContain('₹55');
    expect(pushes[0].message).toContain('2.4 km');
  });

  it('marks the push so the service worker raises it as a sticky alert', async () => {
    await emitNewDeliveryOrderToOnlineRiders(payload);
    await flush();
    expect(pushes[0].data.kind).toBe('NEW_DELIVERY_ORDER');
    // Routes the tap to the screen that can accept it.
    expect(pushes[0].data.recipientType).toBe('delivery');
    expect(pushes[0].data.type).toBe('rider_order');
    expect(pushes[0].data.url).toBe('/delivery/dashboard');
    // One notification per order, so repeats replace rather than stack.
    expect(pushes[0].data.tag).toBe('zeebac-delivery-order-ZBC-9001');
  });

  it('still pushes when the socket server is unavailable', async () => {
    // The push is the channel that matters for a closed app, so losing the
    // socket must not take it down with it.
    socketThrows = true;
    const count = await emitNewDeliveryOrderToOnlineRiders(payload);
    await flush();
    expect(count).toBe(2);
    expect(emitted).toHaveLength(0);
    expect(pushes).toHaveLength(1);
  });

  it('reads the offer from a nested order payload too', async () => {
    await emitNewDeliveryOrderToOnlineRiders({
      order: { orderId: 'ZBC-9002', storeName: 'Metro Mart', deliveryPayout: 40, deliveryDistanceKm: 1.2 },
    });
    await flush();
    expect(pushes[0].message).toContain('Metro Mart');
    expect(pushes[0].message).toContain('₹40');
    expect(pushes[0].data.orderId).toBe('ZBC-9002');
  });

  it('omits pay and distance rather than printing ₹0 / 0.0 km', async () => {
    await emitNewDeliveryOrderToOnlineRiders({ orderId: 'ZBC-9003', storeName: 'Corner Shop' });
    await flush();
    expect(pushes[0].message).not.toContain('₹0');
    expect(pushes[0].message).not.toContain('0.0 km');
    expect(pushes[0].message).toContain('Corner Shop');
  });

  it('does nothing when no rider is free', async () => {
    riders = [];
    const count = await emitNewDeliveryOrderToOnlineRiders(payload);
    await flush();
    expect(count).toBe(0);
    expect(emitted).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  it('skips riders with no registered device without dropping the rest', async () => {
    riders = [{ _id: 'r1', fcmTokens: [] }, { _id: 'r2' }, { _id: 'r3', fcmTokens: ['tok-r3'] }];
    await emitNewDeliveryOrderToOnlineRiders(payload);
    await flush();
    expect(pushes[0].tokens).toEqual(['tok-r3']);
  });

  it('survives the rider lookup failing', async () => {
    findThrows = true;
    const count = await emitNewDeliveryOrderToOnlineRiders(payload);
    expect(count).toBe(0);
    expect(pushes).toHaveLength(0);
  });
});
