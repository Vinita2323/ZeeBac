import { describe, it, expect, vi, beforeEach } from 'vitest';

const sent = [];
vi.mock('../services/notification.service.js', () => ({
  sendNotification: vi.fn(async (p) => { sent.push(p); }),
}));
vi.mock('../models/User.js', () => ({
  default: { findById: () => ({ select: () => ({ lean: () => ({ catch: async () => ({ fcmTokens: ['cust-tok'] }) }) }) }) },
}));
vi.mock('../models/Vendor.js', () => ({
  default: { findById: () => ({ select: () => ({ lean: () => ({ catch: async () => ({ fcmTokens: ['vend-tok'] }) }) }) }) },
}));
vi.mock('./logger.js', () => ({ default: { warn: () => {} } }));

const { notifyOrderStatusChange } = await import('./orderStatusNotify.util.js');

const order = {
  _id: 'oid', orderId: 'ZBC-2167', storeName: 'Himanshu',
  customerId: 'cid', vendorId: 'vid', estimatedPrepTime: 20,
  fulfillmentType: 'delivery', totalCashbackPoints: 50,
  riderDetails: { name: 'Demo Partner' },
};
const flush = () => new Promise((r) => setTimeout(r, 30));

describe('notifyOrderStatusChange', () => {
  beforeEach(() => { sent.length = 0; });

  it('pushes every mid-flow status to BOTH customer and vendor', async () => {
    for (const st of ['CONFIRMED','PREPARING','READY_FOR_PICKUP','RIDER_ASSIGNED','ARRIVED_AT_PICKUP','OUT_FOR_DELIVERY','ARRIVED_AT_CUSTOMER','DELIVERED','CANCELLED']) {
      sent.length = 0;
      notifyOrderStatusChange({ order, status: st });
      await flush();
      const roles = sent.map((s) => s.recipientType).sort();
      expect(roles, st).toEqual(['customer', 'vendor']);
      for (const s of sent) {
        expect(s.title, st).toBeTruthy();
        expect(s.message, st).toContain('ZBC-2167');
        expect(s.fcmTokens.length, st).toBe(1);
        expect(s.data.orderStatus, st).toBe(st);
        // deep-link lands in the recipient's own panel
        if (s.recipientType === 'vendor') expect(s.url).toBe('/vendor/orders/ZBC-2167');
        else expect(s.url).toBe('/orders/ZBC-2167');
      }
    }
  });

  it('uses wording written for each reader, not one shared string', async () => {
    notifyOrderStatusChange({ order, status: 'RIDER_ASSIGNED' });
    await flush();
    const cust = sent.find((s) => s.recipientType === 'customer');
    const vend = sent.find((s) => s.recipientType === 'vendor');
    expect(cust.title).not.toBe(vend.title);
    expect(vend.title).toMatch(/your store/i);
    expect(cust.message).toMatch(/Himanshu/);
  });

  it('skips the role that performed the action', async () => {
    notifyOrderStatusChange({ order, status: 'CONFIRMED', skipRole: 'vendor' });
    await flush();
    expect(sent.map((s) => s.recipientType)).toEqual(['customer']);
  });

  it('bypasses push preferences only for must-land alerts', async () => {
    notifyOrderStatusChange({ order, status: 'ARRIVED_AT_CUSTOMER' });
    await flush();
    expect(sent.every((s) => s.bypassPreferences)).toBe(true);
    sent.length = 0;
    notifyOrderStatusChange({ order, status: 'PREPARING' });
    await flush();
    expect(sent.every((s) => s.bypassPreferences)).toBe(false);
  });

  it('sends nothing for a status with no copy', async () => {
    notifyOrderStatusChange({ order, status: 'PLACED' });
    await flush();
    expect(sent).toHaveLength(0);
  });
});
