import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import Transaction from '../models/Transaction.js';
import FraudAlert from '../models/FraudAlert.js';
import FraudConfig from '../models/FraudConfig.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import { runFraudScan } from '../utils/fraudDetection.util.js';
import { updateFraudAlertStatus, takeFraudAlertAction, updateFraudConfig, listFraudAlerts } from './fraud.controller.js';

vi.mock('../services/notification.service.js', () => ({ sendNotification: vi.fn() }));
vi.mock('../utils/adminNotification.js', () => ({ notifyAdmins: vi.fn().mockResolvedValue(undefined), checkAndNotifyFraud: vi.fn() }));

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const adminReq = (extra = {}) => ({ user: { id: '64b000000000000000000001', role: 'admin', name: 'Test Admin' }, params: {}, body: {}, query: {}, ...extra });

const setup = async () => {
  const vendor = await Vendor.create({
    zeebacId: `ZBV-${Math.floor(10000 + Math.random() * 90000)}`,
    ownerName: 'Fraud Vendor', storeName: 'Fraud Store',
    phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`, status: 'Verified', cashbackRate: 10,
  });
  const customer = await User.create({
    zeebacId: `ZBC-${Math.floor(10000 + Math.random() * 90000)}`,
    name: 'Fraud Customer', phone: `8${Math.floor(100000000 + Math.random() * 899999999)}`, status: 'Active',
  });
  await Wallet.create({ ownerId: vendor._id, ownerType: 'Vendor', ownerZeebacId: vendor.zeebacId, balance: 100000 });
  await Wallet.create({ ownerId: customer._id, ownerType: 'User', ownerZeebacId: customer.zeebacId, balance: 100000 });
  return { vendor, customer };
};

let seq = 0;
const makeTxn = (vendor, customer, over = {}) =>
  Transaction.create({
    transactionId: `TX-F-${Date.now()}-${seq++}`,
    customerId: customer._id, customerZeebacId: customer.zeebacId, customerPhone: customer.phone, customerName: customer.name,
    vendorId: vendor._id, vendorZeebacId: vendor.zeebacId, vendorName: vendor.storeName,
    type: 'manual', initiatedBy: 'vendor', amount: 500, cashbackPercent: 10, cashbackAmount: 50, totalPaid: 500,
    paymentMethod: 'UPI', status: 'Approved', source: 'vendor_manual',
    ...over,
  });

describe('fraud detection', () => {
  it('flags a high value transaction using the configured threshold, without suspending anyone', async () => {
    const { vendor, customer } = await setup();
    const cfg = await FraudConfig.getConfig();
    cfg.highValueTxnAmount = 10000;
    await cfg.save();
    await makeTxn(vendor, customer, { amount: 12000, cashbackAmount: 100, cashbackPercent: 1 });

    await runFraudScan({ notify: false });

    const alert = await FraudAlert.findOne({ rule: 'high_value_txn' });
    expect(alert).toBeTruthy();
    expect(alert.status).toBe('Pending');
    expect(alert.amount).toBe(12000);
    expect(alert.customerName).toBe('Fraud Customer');
    expect((await User.findById(customer._id)).status).toBe('Active');
    expect((await Vendor.findById(vendor._id)).status).toBe('Verified');
  });

  it('detects repeated refunds, identical amounts and unusual cashback', async () => {
    const { vendor, customer } = await setup();
    for (let i = 0; i < 3; i++) await makeTxn(vendor, customer, { status: 'Refunded', refundedAt: new Date() });
    for (let i = 0; i < 4; i++) await makeTxn(vendor, customer, { amount: 999, cashbackPercent: 40, cashbackAmount: 600 });

    await runFraudScan({ notify: false });
    const rules = (await FraudAlert.find().lean()).map((a) => a.rule);
    expect(rules).toContain('repeated_refunds');
    expect(rules).toContain('identical_amount');
    expect(rules).toContain('high_cashback_percent');
    expect(rules).toContain('unusual_cashback');
  });

  it('keeps alert history after the account is banned, and does not reopen a closed alert', async () => {
    const { vendor, customer } = await setup();
    await makeTxn(vendor, customer, { amount: 60000 });
    await runFraudScan({ notify: false });
    const alert = await FraudAlert.findOne({ rule: 'high_value_txn' });

    await User.updateOne({ _id: customer._id }, { status: 'Banned' });
    const res = makeRes();
    await listFraudAlerts(adminReq(), res);
    expect(res.json.mock.calls[0][0].data.alerts.some((a) => String(a._id) === String(alert._id))).toBe(true);

    const r2 = makeRes();
    await updateFraudAlertStatus(adminReq({ params: { id: alert._id }, body: { status: 'False Positive', note: 'Verified wholesale bill' } }), r2);
    expect(r2.json.mock.calls[0][0].success).toBe(true);

    await runFraudScan({ notify: false });
    expect((await FraudAlert.findById(alert._id)).status).toBe('False Positive');
    expect(await FraudAlert.countDocuments({ rule: 'high_value_txn' })).toBe(1);
  });

  it('requires a note to resolve and requires Under Review before taking action', async () => {
    const { vendor, customer } = await setup();
    await makeTxn(vendor, customer, { amount: 60000 });
    await runFraudScan({ notify: false });
    const alert = await FraudAlert.findOne({ rule: 'high_value_txn' });

    const noNote = makeRes();
    await updateFraudAlertStatus(adminReq({ params: { id: alert._id }, body: { status: 'Resolved' } }), noNote);
    expect(noNote.status).toHaveBeenCalledWith(400);

    const early = makeRes();
    await takeFraudAlertAction(adminReq({ params: { id: alert._id }, body: { action: 'suspend_account', accountType: 'User', accountId: String(customer._id), reason: 'Suspicious activity' } }), early);
    expect(early.status).toHaveBeenCalledWith(400);
    expect((await User.findById(customer._id)).status).toBe('Active');
  });

  it('lets an admin suspend and refund after review, and writes audit logs', async () => {
    const { vendor, customer } = await setup();
    const tx = await makeTxn(vendor, customer, { amount: 60000 });
    await runFraudScan({ notify: false });
    const alert = await FraudAlert.findOne({ rule: 'high_value_txn' });

    await updateFraudAlertStatus(adminReq({ params: { id: alert._id }, body: { status: 'Under Review' } }), makeRes());

    const s = makeRes();
    await takeFraudAlertAction(adminReq({ params: { id: alert._id }, body: { action: 'suspend_account', accountType: 'User', accountId: String(customer._id), reason: 'Confirmed fake bill' } }), s);
    expect(s.json.mock.calls[0][0].success).toBe(true);
    expect((await User.findById(customer._id)).status).toBe('Suspended');

    const r = makeRes();
    await takeFraudAlertAction(adminReq({ params: { id: alert._id }, body: { action: 'refund_transaction', reason: 'Fake bill reversed' } }), r);
    expect(r.json.mock.calls[0][0].success).toBe(true);
    expect((await Transaction.findById(tx._id)).status).toBe('Refunded');

    const actions = (await AdminAuditLog.find({ 'meta.alertId': String(alert._id) }).lean()).map((l) => l.action);
    expect(actions).toEqual(expect.arrayContaining(['FRAUD_ALERT_STATUS_CHANGED', 'USER_SUSPENDED', 'TRANSACTION_REFUNDED']));
    expect((await FraudAlert.findById(alert._id)).actionsTaken).toHaveLength(2);
  });

  it('saves thresholds and audits the change', async () => {
    const res = makeRes();
    await updateFraudConfig(adminReq({ body: { highValueTxnAmount: 75000, enabled: true } }), res);
    expect(res.json.mock.calls[0][0].data.highValueTxnAmount).toBe(75000);
    expect(await AdminAuditLog.countDocuments({ action: 'FRAUD_CONFIG_UPDATED' })).toBe(1);

    const bad = makeRes();
    await updateFraudConfig(adminReq({ body: { lookbackHours: 0 } }), bad);
    expect(bad.status).toHaveBeenCalledWith(400);
  });
});
