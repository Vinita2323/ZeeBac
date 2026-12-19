import { describe, it, expect } from 'vitest';
import router from './user.routes.js';
import vendorRouter from './vendor.routes.js';

const finalHandler = (path) => {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.post);
  return layer.route.stack.at(-1).handle;
};

describe('Cashback outside orders and store bills is removed', () => {
  it.each(['/transactions', '/transactions/razorpay/order', '/transactions/razorpay/verify', '/pay-via-wallet', '/transactions/claim-upi-utr', '/cashback-requests', '/cashback-requests/:id/verify-code'])(
    'POST %s answers 410 and does nothing else',
    (path) => {
      const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
      finalHandler(path)({}, res);
      expect(res.code).toBe(410);
      expect(res.body.success).toBe(false);
    }
  );

  it('lets a vendor reject an old cashback request but not approve it', () => {
    const layer = vendorRouter.stack.find((l) => l.route?.path === '/requests/:id/respond');
    const guard = layer.route.stack.at(-2).handle;
    const run = (action) => {
      const res = { status(code) { this.code = code; return this; }, json() { return this; } };
      let passed = false;
      guard({ body: { action } }, res, () => { passed = true; });
      return { code: res.code, passed };
    };
    expect(run('Approve')).toEqual({ code: 410, passed: false });
    expect(run('Reject')).toEqual({ code: undefined, passed: true });
  });
});
