import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import PutawayTask from '../models/PutawayTask.js';
import StockMovement from '../models/StockMovement.js';
import {
  getPutawayTasks,
  scanPutawayItem,
  verifyPutawayBin,
  confirmPutaway,
  createPutawayTask,
  cancelPutawayTask,
  allocateBinLocation,
  calculateOptimalBinLocation,
  MAX_PUTAWAY_QUANTITY,
} from './putaway.controller.js';

beforeAll(async () => {
  await connectTestDb();
  // Build unique indexes up front (taskNumber collision test relies on them)
  await Promise.all([PutawayTask.init(), StockMovement.init(), Product.init()]);
}, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(async () => {
  vi.restoreAllMocks();
  await clearCollections();
});

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};

let seq = 0;
const makeVendor = () => {
  seq += 1;
  return Vendor.create({
    zeebacId: `ZBV-PI-${seq}`, storeName: `Store ${seq}`, ownerName: 'Owner', phone: `98100${String(seq).padStart(5, '0')}`,
    applicationStatus: 'APPROVED', city: 'Indore',
  });
};
const makeProduct = (vendor, over = {}) => {
  seq += 1;
  return Product.create({
    vendorId: vendor._id, name: `Product ${seq}`, category: 'Dairy', barcode: `89000${seq}`, sku: `SKU-${seq}`,
    price: 50, stock: 0, ...over,
  });
};
const userFor = (vendor) => ({ id: vendor._id.toString(), vendorId: vendor._id.toString(), name: 'Op' });

const call = async (handler, vendor, { body = {}, query = {}, params = {} } = {}) => {
  const r = res();
  await handler({ user: userFor(vendor), body, query, params }, r);
  return r;
};

/** Create a task of `qty` and verify its bin, ready to confirm. */
const readyTask = async (vendor, product, qty = 10) => {
  const created = await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: qty } });
  const task = created.body.data;
  const v = await call(verifyPutawayBin, vendor, { body: { taskId: task._id.toString(), binCode: task.targetLocation.binCode } });
  expect(v.statusCode).toBe(200);
  return task;
};
const confirm = (vendor, task, extra = {}) =>
  call(confirmPutaway, vendor, { body: { taskId: task._id.toString(), quantity: task.inwardQuantity, ...extra } });

// ── 1. Duplicate confirmation ──────────────────────────────
describe('duplicate confirmation', () => {
  it('a second confirm is rejected and stock is added once', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor, { stock: 5 });
    const task = await readyTask(vendor, product, 10);

    expect((await confirm(vendor, task)).statusCode).toBe(200);
    const again = await confirm(vendor, task);
    expect(again.statusCode).toBe(409);
    expect(again.body.code).toBe('ALREADY_COMPLETED');

    expect((await Product.findById(product._id)).stock).toBe(15);
    expect(await StockMovement.countDocuments({ referenceId: task._id })).toBe(1);
  });

  it('concurrent confirms of the same task add stock exactly once', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 10);

    const results = await Promise.all(Array.from({ length: 5 }, () => confirm(vendor, task)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect((await Product.findById(product._id)).stock).toBe(10);
    expect(await StockMovement.countDocuments({ referenceId: task._id })).toBe(1);
  });
});

// ── 2. Atomic stock updates ────────────────────────────────
describe('atomic stock updates', () => {
  it('an order deduction made during confirm is not overwritten', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor, { stock: 100 });
    const task = await readyTask(vendor, product, 10);

    // Simulate an order taking 30 units at the same moment as the confirm
    await Promise.all([
      confirm(vendor, task),
      Product.updateOne({ _id: product._id }, { $inc: { stock: -30 } }),
    ]);
    expect((await Product.findById(product._id)).stock).toBe(80);
  });

  it('two different tasks for the same product confirmed together both count', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const t1 = await readyTask(vendor, product, 10);
    const t2 = await readyTask(vendor, product, 7);

    const [a, b] = await Promise.all([confirm(vendor, t1), confirm(vendor, t2)]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect((await Product.findById(product._id)).stock).toBe(17);

    const moves = await StockMovement.find({ productId: product._id }).sort({ newStock: 1 }).lean();
    expect(moves).toHaveLength(2);
    // Each movement's before/after reflects the real atomic result
    for (const m of moves) expect(m.newStock - m.previousStock).toBe(m.quantity);
  });

  it('stock movement records previous and new stock correctly', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor, { stock: 40 });
    const task = await readyTask(vendor, product, 12);
    await confirm(vendor, task);
    const m = await StockMovement.findOne({ referenceId: task._id }).lean();
    expect(m).toMatchObject({ previousStock: 40, newStock: 52, quantity: 12, movementType: 'IN', reason: 'PUTAWAY_CONFIRMED', referenceType: 'PutawayTask' });
  });
});

// ── 3. Quantity validation ─────────────────────────────────
describe('quantity validation', () => {
  it('rejects more than the task quantity', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 10);
    const r = await confirm(vendor, task, { quantity: 11 });
    expect(r.statusCode).toBe(400);
    expect(r.body.code).toBe('QUANTITY_EXCEEDS_TASK');
    expect((await Product.findById(product._id)).stock).toBe(0);
    expect((await PutawayTask.findById(task._id)).status).toBe('IN_PROGRESS');
  });

  it.each([[2.5], [-3], [0], ['abc'], ['10e9']])('rejects invalid quantity %s', async (qty) => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 10);
    const r = await confirm(vendor, task, { quantity: qty });
    expect(r.statusCode).toBe(400);
    expect((await Product.findById(product._id)).stock).toBe(0);
  });

  it('allows a short (partial) putaway and records the actual quantity', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 10);
    expect((await confirm(vendor, task, { quantity: 6 })).statusCode).toBe(200);
    expect((await PutawayTask.findById(task._id)).putawayQuantity).toBe(6);
    expect((await Product.findById(product._id)).stock).toBe(6);
  });

  it('omitting quantity on a declared task uses the task quantity', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 9);
    const r = await call(confirmPutaway, vendor, { body: { taskId: task._id.toString() } });
    expect(r.statusCode).toBe(200);
    expect((await Product.findById(product._id)).stock).toBe(9);
  });

  it('rejects invalid inward quantities when creating or scanning', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    for (const q of [0, -1, 1.5, MAX_PUTAWAY_QUANTITY + 1]) {
      expect((await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: q } })).statusCode).toBe(400);
      expect((await call(scanPutawayItem, vendor, { body: { barcode: product.barcode, inwardQuantity: q } })).statusCode).toBe(400);
    }
    expect(await PutawayTask.countDocuments()).toBe(0);
  });

  it('a scan without a quantity has no silent default: the worker must enter it', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const scan = await call(scanPutawayItem, vendor, { body: { barcode: product.barcode } });
    const task = scan.body.data;
    expect(task.quantityDeclared).toBe(false);
    await call(verifyPutawayBin, vendor, { body: { taskId: task._id.toString(), binCode: task.targetLocation.binCode } });

    const missing = await call(confirmPutaway, vendor, { body: { taskId: task._id.toString() } });
    expect(missing.statusCode).toBe(400);

    const ok = await call(confirmPutaway, vendor, { body: { taskId: task._id.toString(), quantity: 36 } });
    expect(ok.statusCode).toBe(200);
    const after = await PutawayTask.findById(task._id);
    expect(after).toMatchObject({ inwardQuantity: 36, putawayQuantity: 36, status: 'COMPLETED' });
    expect((await Product.findById(product._id)).stock).toBe(36);
  });

  it('a scan with a quantity caps the confirm at that quantity', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = (await call(scanPutawayItem, vendor, { body: { barcode: product.barcode, inwardQuantity: 8 } })).body.data;
    expect(task).toMatchObject({ inwardQuantity: 8, quantityDeclared: true });
    await call(verifyPutawayBin, vendor, { body: { taskId: task._id.toString(), binCode: task.targetLocation.binCode } });
    expect((await call(confirmPutaway, vendor, { body: { taskId: task._id.toString(), quantity: 9 } })).body.code).toBe('QUANTITY_EXCEEDS_TASK');
  });
});

// ── 4. Transaction consistency ─────────────────────────────
describe('transaction consistency', () => {
  it('if the stock movement write fails, the task and stock are rolled back', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor, { stock: 3 });
    const task = await readyTask(vendor, product, 10);

    vi.spyOn(StockMovement, 'create').mockRejectedValueOnce(new Error('disk full'));
    const r = await confirm(vendor, task);
    expect(r.statusCode).toBe(500);

    expect((await PutawayTask.findById(task._id)).status).toBe('IN_PROGRESS');
    expect((await Product.findById(product._id)).stock).toBe(3);
    expect(await StockMovement.countDocuments()).toBe(0);

    // And it can be confirmed normally afterwards
    expect((await confirm(vendor, task)).statusCode).toBe(200);
    expect((await Product.findById(product._id)).stock).toBe(13);
  });

  it('product putaway status stays PENDING while another task is open', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const t1 = await readyTask(vendor, product, 5);
    await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 5 } });
    await confirm(vendor, t1);
    expect((await Product.findById(product._id)).putawayStatus).toBe('PENDING');
  });
});

// ── 5 & 6. Mandatory, exact shelf verification ─────────────
describe('shelf verification', () => {
  it('confirm without scanning the shelf is rejected', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = (await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 5 } })).body.data;
    const r = await confirm(vendor, task);
    expect(r.statusCode).toBe(400);
    expect(r.body.code).toBe('BIN_NOT_VERIFIED');
    expect((await Product.findById(product._id)).stock).toBe(0);
  });

  it('confirm with a different bin than the verified one is rejected', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 5);
    const r = await confirm(vendor, task, { binCode: 'Z99-S99-B99' });
    expect(r.body.code).toBe('BIN_MISMATCH');
    expect((await Product.findById(product._id)).stock).toBe(0);
  });

  it('partial or symbol-only bin scans no longer pass', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = (await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 5 } })).body.data;
    const code = task.targetLocation.binCode; // e.g. C01-S02-B03
    for (const scan of [code.slice(0, 1), code.slice(0, 3), code.slice(0, 7), `${code}-B01`, `X${code}`, '-', '---']) {
      const r = await call(verifyPutawayBin, vendor, { body: { taskId: task._id.toString(), binCode: scan } });
      expect(r.statusCode, `scan "${scan}"`).toBe(400);
    }
    expect((await PutawayTask.findById(task._id)).binVerifiedAt).toBeFalsy();
  });

  it('exact match passes regardless of case, spaces and dashes', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = (await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 5 } })).body.data;
    const loose = ` ${task.targetLocation.binCode.toLowerCase().replace(/-/g, ' ')} `;
    expect((await call(verifyPutawayBin, vendor, { body: { taskId: task._id.toString(), binCode: loose } })).statusCode).toBe(200);
  });

  it('rescanning the product requires the shelf to be scanned again', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 5);
    await call(scanPutawayItem, vendor, { body: { barcode: product.barcode } });
    expect((await confirm(vendor, task)).body.code).toBe('BIN_NOT_VERIFIED');
  });

  it('cannot verify a completed or cancelled task', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 5);
    await confirm(vendor, task);
    const r = await call(verifyPutawayBin, vendor, { body: { taskId: task._id.toString(), binCode: task.targetLocation.binCode } });
    expect(r.statusCode).toBe(409);
  });
});

// ── 4b. Deleted / invalid products ─────────────────────────
describe('deleted or invalid products', () => {
  it('confirm for a deleted product fails with no task change and no stock movement', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = await readyTask(vendor, product, 5);
    await Product.deleteOne({ _id: product._id });

    const r = await confirm(vendor, task);
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('PRODUCT_NOT_FOUND');
    expect((await PutawayTask.findById(task._id)).status).toBe('IN_PROGRESS');
    expect(await StockMovement.countDocuments()).toBe(0);

    // The orphaned task can then be cancelled
    expect((await call(cancelPutawayTask, vendor, { params: { taskId: task._id.toString() } })).statusCode).toBe(200);
  });

  it("another vendor can't confirm, verify or cancel my task", async () => {
    const owner = await makeVendor();
    const other = await makeVendor();
    const product = await makeProduct(owner);
    const task = await readyTask(owner, product, 5);
    expect((await confirm(other, task)).statusCode).toBe(404);
    expect((await call(verifyPutawayBin, other, { body: { taskId: task._id.toString(), binCode: task.targetLocation.binCode } })).statusCode).toBe(404);
    expect((await call(cancelPutawayTask, other, { params: { taskId: task._id.toString() } })).statusCode).toBe(404);
    expect((await Product.findById(product._id)).stock).toBe(0);
  });

  it('malformed ids return 404 instead of a server error', async () => {
    const vendor = await makeVendor();
    expect((await call(confirmPutaway, vendor, { body: { taskId: 'not-an-id' } })).statusCode).toBe(404);
    expect((await call(verifyPutawayBin, vendor, { body: { taskId: 'nope', binCode: 'A01-S01-B02' } })).statusCode).toBe(404);
    expect((await call(createPutawayTask, vendor, { body: { productId: 'nope' } })).statusCode).toBe(404);
  });
});

// ── 8. Cancellation ────────────────────────────────────────
describe('cancellation', () => {
  it('cancels an open task and clears the product pending flag', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const task = (await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 5 } })).body.data;
    expect((await Product.findById(product._id)).putawayStatus).toBe('PENDING');

    const r = await call(cancelPutawayTask, vendor, { params: { taskId: task._id.toString() }, body: { reason: 'Truck did not arrive' } });
    expect(r.statusCode).toBe(200);
    const after = await PutawayTask.findById(task._id);
    expect(after).toMatchObject({ status: 'CANCELLED', cancelReason: 'Truck did not arrive' });
    expect(after.cancelledAt).toBeInstanceOf(Date);
    expect((await Product.findById(product._id)).putawayStatus).toBe('COMPLETED');
  });

  it('a cancelled task cannot be confirmed, and a completed one cannot be cancelled', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const t1 = await readyTask(vendor, product, 5);
    await call(cancelPutawayTask, vendor, { params: { taskId: t1._id.toString() } });
    expect((await confirm(vendor, t1)).body.code).toBe('TASK_CANCELLED');

    const t2 = await readyTask(vendor, product, 5);
    await confirm(vendor, t2);
    const r = await call(cancelPutawayTask, vendor, { params: { taskId: t2._id.toString() } });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('ALREADY_COMPLETED');
    expect((await Product.findById(product._id)).stock).toBe(5);
  });

  it('scanning after a cancel starts a new task instead of reviving the old one', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const old = (await call(scanPutawayItem, vendor, { body: { barcode: product.barcode, inwardQuantity: 4 } })).body.data;
    await call(cancelPutawayTask, vendor, { params: { taskId: old._id.toString() } });
    const fresh = await call(scanPutawayItem, vendor, { body: { barcode: product.barcode, inwardQuantity: 4 } });
    expect(fresh.body.isExistingTask).toBe(false);
    expect(String(fresh.body.data._id)).not.toBe(String(old._id));
  });

  it('pending units include in-progress tasks and cancelled tasks are counted separately', async () => {
    const vendor = await makeVendor();
    const p1 = await makeProduct(vendor);
    const p2 = await makeProduct(vendor);
    const p3 = await makeProduct(vendor);
    await call(createPutawayTask, vendor, { body: { productId: p1._id.toString(), inwardQuantity: 5 } }); // PENDING
    await call(scanPutawayItem, vendor, { body: { barcode: p2.barcode, inwardQuantity: 7 } }); // IN_PROGRESS
    const c = (await call(createPutawayTask, vendor, { body: { productId: p3._id.toString(), inwardQuantity: 100 } })).body.data;
    await call(cancelPutawayTask, vendor, { params: { taskId: c._id.toString() } });

    const r = await call(getPutawayTasks, vendor);
    expect(r.body.stats).toMatchObject({ totalUnitsPending: 12, cancelledTasksCount: 1, pendingTasksCount: 1, inProgressTasksCount: 1 });
  });
});

// ── 9. Search ──────────────────────────────────────────────
describe('search', () => {
  it('regex special characters are matched literally and never error', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor, { name: 'Tea (500g) [Pack]' });
    await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 5 } });

    for (const term of ['(', '[', '*', '\\', '(a+)+$', '.*']) {
      const r = await call(getPutawayTasks, vendor, { query: { search: term } });
      expect(r.statusCode, `search "${term}"`).toBe(200);
    }
    expect((await call(getPutawayTasks, vendor, { query: { search: '(500g)' } })).body.data).toHaveLength(1);
    expect((await call(getPutawayTasks, vendor, { query: { search: '.*' } })).body.data).toHaveLength(0);
  });

  it('clamps bad paging values', async () => {
    const vendor = await makeVendor();
    const r = await call(getPutawayTasks, vendor, { query: { page: '-4', limit: '100000' } });
    expect(r.statusCode).toBe(200);
    expect(r.body.pagination).toMatchObject({ page: 1, limit: 100 });
  });
});

// ── 10. Bin assignment ─────────────────────────────────────
describe('bin assignment', () => {
  it('products whose names hash to the same bin get different bins', async () => {
    const vendor = await makeVendor();
    // Same name + category ⇒ identical preferred bin
    const a = await makeProduct(vendor, { name: 'Same Name', category: 'Dairy' });
    const b = await makeProduct(vendor, { name: 'Same Name', category: 'Dairy' });
    const ta = (await call(createPutawayTask, vendor, { body: { productId: a._id.toString(), inwardQuantity: 1 } })).body.data;
    const tb = (await call(createPutawayTask, vendor, { body: { productId: b._id.toString(), inwardQuantity: 1 } })).body.data;
    expect(ta.targetLocation.binCode).toBe(calculateOptimalBinLocation('Dairy', 'Same Name').binCode);
    expect(tb.targetLocation.binCode).not.toBe(ta.targetLocation.binCode);
  });

  it('skips bins already holding another product and never assigns the default bin', async () => {
    const vendor = await makeVendor();
    const preferred = calculateOptimalBinLocation('Dairy', 'Curd 400g');
    await makeProduct(vendor, { warehouseLocation: preferred });
    const target = await makeProduct(vendor, { name: 'Curd 400g', category: 'Dairy' });
    const loc = await allocateBinLocation(vendor._id, target);
    expect(loc.binCode).not.toBe(preferred.binCode);
    expect(loc.binCode).not.toBe('A01-S01-B01');
    expect(loc.zone).toBe(preferred.zone); // stays in the category's zone while it has room
  });

  it('keeps a product in its existing real bin', async () => {
    const vendor = await makeVendor();
    const loc = { zone: 'Zone C - Dairy & Chilled', rack: 'R-02', shelf: 'S-03', bin: 'B-04', binCode: 'C02-S03-B04' };
    const product = await makeProduct(vendor, { warehouseLocation: loc });
    const task = (await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 1 } })).body.data;
    expect(task.targetLocation.binCode).toBe('C02-S03-B04');
  });

  it('spills into another zone when the home zone is full', async () => {
    const vendor = await makeVendor();
    // Zone C (dairy) has 2 racks × 3 shelves × 4 bins = 24 bins; fill all of them
    const fills = [];
    for (let r = 1; r <= 2; r++) for (let s = 1; s <= 3; s++) for (let b = 1; b <= 4; b++) {
      const code = `C0${r}-S0${s}-B0${b}`;
      fills.push({ vendorId: vendor._id, name: `Fill ${code}`, price: 1, stock: 1, category: 'Dairy',
        warehouseLocation: { zone: 'Zone C - Dairy & Chilled', rack: `R-0${r}`, shelf: `S-0${s}`, bin: `B-0${b}`, binCode: code } });
    }
    await Product.insertMany(fills);
    const target = await makeProduct(vendor, { name: 'Paneer', category: 'Dairy' });
    const loc = await allocateBinLocation(vendor._id, target);
    expect(loc.binCode.startsWith('C')).toBe(false);
  });

  it('rejects a custom bin that does not exist in the layout', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const r = await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), targetLocation: { binCode: 'Q77-S01-B01' } } });
    expect(r.statusCode).toBe(400);
    expect(r.body.code).toBe('INVALID_BIN');
  });
});

// ── 11. Task numbers ───────────────────────────────────────
describe('task number generation', () => {
  it('generates unique, well-formed task numbers under load', async () => {
    const vendor = await makeVendor();
    const products = await Promise.all(Array.from({ length: 30 }, () => makeProduct(vendor)));
    const results = await Promise.all(products.map((p) =>
      call(createPutawayTask, vendor, { body: { productId: p._id.toString(), inwardQuantity: 1 } })));
    const numbers = results.map((r) => r.body.data.taskNumber);
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(numbers).size).toBe(30);
    for (const n of numbers) expect(n).toMatch(/^PUT-\d{6}-[0-9A-F]{8}$/);
  });

  it('retries when a generated number collides with an existing one', async () => {
    const vendor = await makeVendor();
    const product = await makeProduct(vendor);
    const first = (await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 1 } })).body.data;

    // Force the first random draw to repeat the existing number's suffix
    const crypto = await import('crypto');
    const suffix = first.taskNumber.split('-')[2];
    const realRandomBytes = crypto.default.randomBytes;
    let calls = 0;
    vi.spyOn(crypto.default, 'randomBytes').mockImplementation((n) => {
      calls += 1;
      return calls === 1 ? Buffer.from(suffix, 'hex') : realRandomBytes(n);
    });

    const second = await call(createPutawayTask, vendor, { body: { productId: product._id.toString(), inwardQuantity: 1 } });
    expect(second.statusCode).toBe(201);
    expect(second.body.data.taskNumber).not.toBe(first.taskNumber);
  });
});

describe('putaway task list order and the open filter', () => {
  it('OPEN returns pending and in-progress tasks, open work first in ALL', async () => {
    const PutawayTask = (await import('../models/PutawayTask.js')).default;
    const Vendor = (await import('../models/Vendor.js')).default;
    const Product = (await import('../models/Product.js')).default;
    const { getPutawayTasks } = await import('./putaway.controller.js');
    const v = await Vendor.create({ zeebacId: 'ZBV-PUTORD', ownerName: 'O', storeName: 'S', phone: '9811177001', status: 'Verified', applicationStatus: 'APPROVED' });
    const p = await Product.create({ vendorId: v._id, name: 'Item', category: 'General', price: 10, stock: 0 });
    const loc = { zone: 'Z', rack: 'R', shelf: 'S', bin: 'B', binCode: 'A01-S01-B02' };
    const mk = (status, n) => PutawayTask.create({ taskNumber: `T-${n}`, vendorId: v._id, productId: p._id, productName: 'Item', inwardQuantity: 1, targetLocation: loc, status });
    await mk('CANCELLED', 1); await mk('COMPLETED', 2); await mk('PENDING', 3); await mk('IN_PROGRESS', 4);

    const run = async (status) => {
      let body;
      const res = { status: () => res, json: (b) => { body = b; return res; } };
      await getPutawayTasks({ user: { id: String(v._id), role: 'vendor' }, query: { status } }, res);
      return body;
    };
    const open = await run('OPEN');
    expect(open.data.map((t) => t.status).sort()).toEqual(['IN_PROGRESS', 'PENDING']);
    expect(open.stats.openTasksCount).toBe(2);
    const all = await run('ALL');
    expect(all.data.map((t) => t.status)).toEqual(['IN_PROGRESS', 'PENDING', 'COMPLETED', 'CANCELLED']);
  });
});
