import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import User from '../models/User.js';
import { updateUserProfile } from './user.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const makeUser = async (extra = {}) => {
  const _id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id, phone: `96${String(_id).slice(-8)}`, zeebacId: String(_id), name: 'Asha', ...extra });
  return _id;
};
const save = async (id, body) => {
  const res = makeRes();
  await updateUserProfile({ user: { id: String(id) }, body }, res);
  return res;
};
const emailOf = async (id) => (await User.collection.findOne({ _id: id })).email;

describe('Customer profile email is optional', () => {
  it('saving a name with an empty email leaves no email at all', async () => {
    const id = await makeUser();
    const res = await save(id, { name: 'Asha Rao', email: '' });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(await emailOf(id)).toBeUndefined();
    expect((await User.collection.findOne({ _id: id })).name).toBe('Asha Rao');
  });

  it('the old guest placeholder is never stored, and clears one saved earlier', async () => {
    const id = await makeUser({ email: 'guest@zeebac.com' });
    await save(id, { name: 'Asha', email: 'Guest@Zeebac.com' });
    expect(await emailOf(id)).toBeUndefined();
  });

  it('a real email is saved (trimmed, lower-case) and can be cleared again', async () => {
    const id = await makeUser();
    await save(id, { email: '  Asha@Example.com ' });
    expect(await emailOf(id)).toBe('asha@example.com');
    await save(id, { email: '' });
    expect(await emailOf(id)).toBeUndefined();
  });

  it('rejects something that is not an email', async () => {
    const id = await makeUser({ email: 'asha@example.com' });
    const res = await save(id, { email: 'asha' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(await emailOf(id)).toBe('asha@example.com');
  });

  it('leaves the email alone when it is not sent', async () => {
    const id = await makeUser({ email: 'asha@example.com' });
    await save(id, { name: 'Asha R' });
    expect(await emailOf(id)).toBe('asha@example.com');
  });
});
