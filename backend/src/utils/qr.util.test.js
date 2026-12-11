import { describe, it, expect, vi } from 'vitest';
import { assertQrSecretConfigured } from './qr.util.js';

describe('assertQrSecretConfigured', () => {
  it('allows a non-production boot with no secrets set', () => {
    expect(assertQrSecretConfigured({ env: { NODE_ENV: 'development' } }).ok).toBe(true);
  });

  it('refuses to boot in production with neither secret set', () => {
    expect(() => assertQrSecretConfigured({ env: { NODE_ENV: 'production' } })).toThrow(
      /QR_TOKEN_SECRET is not set/
    );
  });

  it('allows production with a dedicated QR secret', () => {
    const res = assertQrSecretConfigured({
      env: { NODE_ENV: 'production', QR_TOKEN_SECRET: 'a-long-random-value' },
    });
    expect(res).toEqual({ ok: true, usingFallback: false });
  });

  it('allows production on JWT_ACCESS_SECRET but warns about it', () => {
    const log = { warn: vi.fn() };
    const res = assertQrSecretConfigured({
      env: { NODE_ENV: 'production', JWT_ACCESS_SECRET: 'auth-secret' },
      log,
    });
    expect(res.sharingAuthSecret).toBe(true);
    expect(log.warn).toHaveBeenCalledOnce();
  });
});
