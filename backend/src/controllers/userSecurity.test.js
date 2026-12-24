import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import bcrypt from 'bcryptjs';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import { getUserProfile } from './user.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const mockRes = () => {
  const res = {};
  res.statusCode = 200;
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    return res;
  };
  return res;
};

describe('User profile — stored PIN hash is never exposed', () => {
  it('getUserProfile does not expose plaintext or hashed PIN, but returns hasPin boolean', async () => {
    const user = await User.create({
      zeebacId: 'ZBC-SEC05',
      name: 'Sunita Mehra',
      phone: '9855555555',
      security: {
        securityPin: await bcrypt.hash('7788', 10),
        biometricEnabled: true,
      },
    });

    const req = {
      user: { id: user._id.toString() },
    };
    const res = mockRes();

    await getUserProfile(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.security.hasPin).toBe(true);
    expect(res.body.data.security.securityPin).toBeUndefined();
  });
});
