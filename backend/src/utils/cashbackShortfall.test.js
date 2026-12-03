import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Wallet from '../models/Wallet.js';
import Transaction from '../models/Transaction.js';
import '../models/Vendor.js';
import '../models/User.js';
import { sendNotification } from '../services/notification.service.js';
import { debitVendorCashbackCoins } from './wallet.util.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock('../socket/socket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => { await clearCollections(); sendNotification.mockClear(); });

const oid = () => new mongoose.Types.ObjectId();
const flush = () => new Promise((r) => setTimeout(r, 150));
let seq = 0;

const setup = async (coins) => {
  seq += 1;
  const vendorId = oid();
  const customerId = oid();
  await mongoose.connection.collection('vendors').insertOne({ _id: vendorId, zeebacId: `ZBV-S${seq}`, phone: `97000${seq}`, storeName: `Shortfall Store ${seq}`, fcmTokens: [] });
  await mongoose.connection.collection('users').insertOne({ _id: customerId, zeebacId: `ZBC-S${seq}`, phone: `98000${seq}`, name: 'Cust', fcmTokens: [] });
  await Wallet.create({ ownerId: vendorId, ownerType: 'Vendor', ownerZeebacId: `ZBV-S${seq}`, balance: coins, earnedCoins: coins, purchasedPoints: 0, cashEarnings: 0, bucketsVersion: 1 });
  const tx = await Transaction.create({
    transactionId: `TX-S-${seq}-${Date.now()}`, vendorId, customerId, amount: 1000, cashbackAmount: 100, status: 'Approved', type: 'purchase',
  }).catch(async () => ({ _id: (await mongoose.connection.collection('transactions').insertOne({ vendorId, customerId, amount: 1000 })).insertedId }));
  return { vendorId, customerId, txId: tx._id };
};

describe('Cashback shortfall alerts', () => {
  it('notifies vendor and customer after commit when cashback is only partly funded', async () => {
    const { vendorId, customerId, txId } = await setup(40);
    const session = await mongoose.startSession();
    let funded;
    await session.withTransaction(async () => {
      funded = await debitVendorCashbackCoins({ session, vendorId, amount: 100, description: 'Cashback', referenceId: txId, referenceType: 'Transaction' });
    });
    expect(sendNotification).not.toHaveBeenCalled(); // nothing before the session ends
    await session.endSession();
    await flush();

    expect(funded.amount).toBe(40);
    const calls = sendNotification.mock.calls.map(([a]) => a);
    const vendorMsg = calls.find((c) => c.recipientType === 'vendor');
    const customerMsg = calls.find((c) => c.recipientType === 'customer');
    expect(String(vendorMsg.recipientId)).toBe(String(vendorId));
    expect(vendorMsg.message).toContain('₹40');
    expect(String(customerMsg.recipientId)).toBe(String(customerId));
    expect(customerMsg.message).toContain('₹40 of your ₹100');
  });

  it('sends nothing when the transaction is aborted', async () => {
    const { vendorId, txId } = await setup(0);
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await debitVendorCashbackCoins({ session, vendorId, amount: 50, description: 'Cashback', referenceId: txId, referenceType: 'Transaction' });
      throw new Error('boom');
    }).catch(() => {});
    await session.endSession();
    await flush();
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('sends nothing when cashback is fully funded', async () => {
    const { vendorId, txId } = await setup(500);
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await debitVendorCashbackCoins({ session, vendorId, amount: 100, description: 'Cashback', referenceId: txId, referenceType: 'Transaction' });
    });
    await session.endSession();
    await flush();
    expect(sendNotification).not.toHaveBeenCalled();
  });
});
