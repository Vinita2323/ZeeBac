import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../app.js';
const post = (q, body) => request(app).post(`/api/payments/razorpay/return?${q}`).type('form').send(body);
describe('razorpay return', () => {
  it('sends success fields back to the same page', async () => {
    const r = await post('r=https://zeebac.com&p=%2Fvendor%2Fsubscription', { razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: 'sig' });
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe('https://zeebac.com/vendor/subscription?rzp=success&razorpay_order_id=order_1&razorpay_payment_id=pay_1&razorpay_signature=sig');
  });
  it('reports a failure with the order id', async () => {
    const r = await post('r=https://zeebac.com&p=%2Fwallet', { 'error[description]': 'Bank declined', 'error[metadata]': JSON.stringify({ order_id: 'order_2' }) });
    expect(r.headers.location).toContain('/wallet?rzp=failed&razorpay_order_id=order_2&reason=Bank+declined');
  });
  it('never redirects off-site', async () => {
    const r = await post('r=https://evil.com&p=%2F%2Fevil.com', { razorpay_order_id: 'o', razorpay_payment_id: 'p', razorpay_signature: 's' });
    expect(r.headers.location).not.toContain('evil');
  });
});
