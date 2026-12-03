// Run with: node --test src/modules/vendor/utils/counterQrView.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getCounterQrView, NOT_VERIFIED_MESSAGE, GENERIC_ERROR_MESSAGE } from './counterQrView.js';

const apiError = (status, data) => Object.assign(new Error('Request failed'), { response: { status, data } });

test('missing UPI ID → Bank Details message, QR disabled', () => {
  const v = getCounterQrView({ error: apiError(409, { code: 'UPI_MISSING', message: NOT_VERIFIED_MESSAGE }) });
  assert.equal(v.state, 'NEEDS_UPI');
  assert.equal(v.canUseQr, false);
  assert.equal(v.message, NOT_VERIFIED_MESSAGE);
});

test('unverified and invalid UPI IDs → Bank Details state, QR disabled', () => {
  for (const code of ['UPI_UNVERIFIED', 'UPI_INVALID']) {
    const v = getCounterQrView({ error: apiError(409, { code, message: 'x' }) });
    assert.equal(v.state, 'NEEDS_UPI');
    assert.equal(v.canUseQr, false);
  }
});

test('API failure (network / 500) → error, no QR even if an older image exists', () => {
  const network = getCounterQrView({ error: new Error('Network Error'), qrImageUrl: 'data:image/png;base64,OLD' });
  assert.deepEqual(network, { state: 'ERROR', canUseQr: false, message: GENERIC_ERROR_MESSAGE });
  const server = getCounterQrView({ error: apiError(500, { success: false }) });
  assert.equal(server.state, 'ERROR');
  assert.equal(server.canUseQr, false);
});

test('successful server QR → ready and downloadable', () => {
  const v = getCounterQrView({ qrImageUrl: 'data:image/png;base64,QR' });
  assert.deepEqual(v, { state: 'READY', canUseQr: true, message: null });
});

test('loading → not downloadable', () => {
  assert.equal(getCounterQrView({ isLoading: true }).canUseQr, false);
});
