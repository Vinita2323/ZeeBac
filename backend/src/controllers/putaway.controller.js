import crypto from 'crypto';
import mongoose from 'mongoose';
import PutawayTask from '../models/PutawayTask.js';
import Product from '../models/Product.js';
import StockMovement from '../models/StockMovement.js';
import Vendor from '../models/Vendor.js';
import logger from '../utils/logger.js';

// Helper to resolve effective vendorId from request
const resolveVendorId = async (req) => {
  if (req.user?.vendorId) return req.user.vendorId;
  if (req.user?.id) {
    const vendor = await Vendor.findOne({
      $or: [{ _id: req.user.id }, { userId: req.user.id }],
    }).select('_id');
    if (vendor) return vendor._id;
  }
  return req.user?.id || req.user?._id;
};

const OPEN_STATUSES = ['PENDING', 'IN_PROGRESS'];
// Upper bound for one receipt — stops typos (e.g. 24000 for 24) inflating stock.
export const MAX_PUTAWAY_QUANTITY = 10000;
// Every Product has this as its schema default, so it means "no bin assigned yet".
const DEFAULT_BIN_CODE = 'A01-S01-B01';

const normalizeBinCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Positive whole number within [1, max], or null. Accepts numeric strings. */
const parseQuantity = (value, max = MAX_PUTAWAY_QUANTITY) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) return null;
  return n;
};

class PutawayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Standard dark store zones & rack presets
const DARK_STORE_ZONES = [
  { zone: 'Zone A - FMCG & Staples', rackPrefix: 'A', racksCount: 4, shelvesCount: 4, binsPerShelf: 6 },
  { zone: 'Zone B - Snacks & Beverages', rackPrefix: 'B', racksCount: 3, shelvesCount: 4, binsPerShelf: 6 },
  { zone: 'Zone C - Dairy & Chilled', rackPrefix: 'C', racksCount: 2, shelvesCount: 3, binsPerShelf: 4 },
  { zone: 'Zone D - Personal Care & Home', rackPrefix: 'D', racksCount: 3, shelvesCount: 4, binsPerShelf: 6 },
];

const pad2 = (n) => String(n).padStart(2, '0');
const makeLocation = (z, r, s, b) => ({
  zone: z.zone,
  rack: `R-${pad2(r)}`,
  shelf: `S-${pad2(s)}`,
  bin: `B-${pad2(b)}`,
  binCode: `${z.rackPrefix}${pad2(r)}-S${pad2(s)}-B${pad2(b)}`,
});

// Every bin in a zone, in rack → shelf → bin order
const binsInZone = (z) => {
  const out = [];
  for (let r = 1; r <= z.racksCount; r++)
    for (let s = 1; s <= z.shelvesCount; s++)
      for (let b = 1; b <= z.binsPerShelf; b++) out.push(makeLocation(z, r, s, b));
  return out;
};

const zoneForCategory = (category = '') => {
  const cat = String(category).toLowerCase();
  if (cat.includes('beverage') || cat.includes('drink') || cat.includes('snack') || cat.includes('biscuit') || cat.includes('chips')) {
    return DARK_STORE_ZONES[1];
  }
  if (cat.includes('dairy') || cat.includes('milk') || cat.includes('cold') || cat.includes('frozen') || cat.includes('curd')) {
    return DARK_STORE_ZONES[2];
  }
  if (cat.includes('soap') || cat.includes('shampoo') || cat.includes('clean') || cat.includes('personal') || cat.includes('care')) {
    return DARK_STORE_ZONES[3];
  }
  return DARK_STORE_ZONES[0];
};

const findBinByCode = (code) => {
  const wanted = normalizeBinCode(code);
  for (const z of DARK_STORE_ZONES) {
    const hit = binsInZone(z).find((b) => normalizeBinCode(b.binCode) === wanted);
    if (hit) return hit;
  }
  return null;
};

// Helper to compute the preferred (hash-based) bin for an item. Pure; does not check occupancy.
export const calculateOptimalBinLocation = (category = '', productName = '', existingIndex = 0) => {
  const zoneConfig = zoneForCategory(category);

  let hash = 0;
  const name = productName || 'item';
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  hash = (hash + existingIndex) >>> 0;

  const r = (hash % zoneConfig.racksCount) + 1;
  const s = (Math.floor(hash / 7) % zoneConfig.shelvesCount) + 1;
  const b = (Math.floor(hash / 13) % zoneConfig.binsPerShelf) + 1;
  return makeLocation(zoneConfig, r, s, b);
};

/**
 * Picks a bin for this product that no other product of the vendor is using
 * (stored location or an open task's target). Starts at the hash-preferred bin
 * in the category's zone, walks the rest of that zone, then the other zones.
 * If every bin is taken, falls back to the preferred bin (shared).
 */
export const allocateBinLocation = async (vendorId, product) => {
  const preferred = calculateOptimalBinLocation(product.category, product.name);

  const [stored, openTasks] = await Promise.all([
    Product.find({ vendorId, _id: { $ne: product._id }, 'warehouseLocation.binCode': { $exists: true } })
      .select('warehouseLocation.binCode')
      .lean(),
    PutawayTask.find({ vendorId, productId: { $ne: product._id }, status: { $in: OPEN_STATUSES } })
      .select('targetLocation.binCode')
      .lean(),
  ]);
  const occupied = new Set(
    [...stored.map((p) => p.warehouseLocation?.binCode), ...openTasks.map((t) => t.targetLocation?.binCode)]
      .filter((c) => c && c !== DEFAULT_BIN_CODE)
  );
  occupied.add(DEFAULT_BIN_CODE); // reserved: indistinguishable from "unassigned"

  const homeZone = zoneForCategory(product.category);
  const zones = [homeZone, ...DARK_STORE_ZONES.filter((z) => z !== homeZone)];
  for (const z of zones) {
    const bins = binsInZone(z);
    const startIdx = z === homeZone ? Math.max(0, bins.findIndex((b) => b.binCode === preferred.binCode)) : 0;
    for (let i = 0; i < bins.length; i++) {
      const candidate = bins[(startIdx + i) % bins.length];
      if (!occupied.has(candidate.binCode)) return candidate;
    }
  }
  return preferred;
};

/** Bin for a new task: keep the product's existing real bin, else allocate a free one. */
const resolveTargetLocation = async (vendorId, product) => {
  const current = product.warehouseLocation;
  if (current?.binCode && current.binCode !== DEFAULT_BIN_CODE && findBinByCode(current.binCode)) {
    const { zone, rack, shelf, bin, binCode } = current;
    return { zone, rack, shelf, bin, binCode };
  }
  return allocateBinLocation(vendorId, product);
};

// PUT-YYMMDD-XXXXXXXX (32 random bits per day), retried on the rare unique-index collision
const generateTaskNumber = () => {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  return `PUT-${ymd}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
};

const createTaskWithUniqueNumber = async (doc, attempts = 5) => {
  for (let i = 0; i < attempts; i++) {
    try {
      return await PutawayTask.create({ ...doc, taskNumber: generateTaskNumber() });
    } catch (err) {
      const isTaskNumberClash = err?.code === 11000 && (err.keyPattern?.taskNumber || /taskNumber/.test(err.message));
      if (!isTaskNumberClash || i === attempts - 1) throw err;
    }
  }
  return null;
};

// Product stays "pending putaway" while it has any other open task
const syncProductPutawayStatus = async (vendorId, productId, session) => {
  const open = await PutawayTask.countDocuments({ vendorId, productId, status: { $in: OPEN_STATUSES } }).session(session || null);
  await Product.updateOne(
    { _id: productId, vendorId },
    { $set: { putawayStatus: open > 0 ? 'PENDING' : 'COMPLETED' } },
    session ? { session } : {}
  );
};

// ─────────────────────────────────────────────────────────────
// 1. GET PUTAWAY TASKS & STATS
// ─────────────────────────────────────────────────────────────
export const getPutawayTasks = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);
    const { status = 'ALL', search } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const query = { vendorId };

    if (status === 'OPEN') {
      // Everything still waiting to be shelved. A scan at the station creates
      // its task as IN_PROGRESS straight away, so a PENDING-only list lost every
      // task a worker scanned and walked away from.
      query.status = { $in: OPEN_STATUSES };
    } else if (status && status !== 'ALL') {
      query.status = status;
    }

    const term = typeof search === 'string' ? search.trim().slice(0, 100) : '';
    if (term) {
      // Escaped: user text is matched literally, never as a regex pattern
      const regex = new RegExp(escapeRegex(term), 'i');
      query.$or = [
        { productName: regex },
        { barcode: regex },
        { sku: regex },
        { taskNumber: regex },
        { 'targetLocation.binCode': regex },
      ];
    }

    const skip = (page - 1) * limit;

    const [tasks, total, pendingCount, completedCount, inProgressCount, cancelledCount] = await Promise.all([
      // Open work first (started, then waiting), then completed, then cancelled;
      // newest first within each. A plain sort on `status` is alphabetical and
      // put CANCELLED and COMPLETED ahead of everything still to do.
      PutawayTask.aggregate([
        { $match: { ...query, vendorId: mongoose.Types.ObjectId.isValid(vendorId) ? new mongoose.Types.ObjectId(String(vendorId)) : vendorId } },
        {
          $addFields: {
            _statusRank: {
              $switch: {
                branches: [
                  { case: { $eq: ['$status', 'IN_PROGRESS'] }, then: 0 },
                  { case: { $eq: ['$status', 'PENDING'] }, then: 1 },
                  { case: { $eq: ['$status', 'COMPLETED'] }, then: 2 },
                ],
                default: 3,
              },
            },
          },
        },
        { $sort: { _statusRank: 1, createdAt: -1, _id: -1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: { _statusRank: 0 } },
      ]),
      PutawayTask.countDocuments(query),
      PutawayTask.countDocuments({ vendorId, status: 'PENDING' }),
      PutawayTask.countDocuments({ vendorId, status: 'COMPLETED' }),
      PutawayTask.countDocuments({ vendorId, status: 'IN_PROGRESS' }),
      PutawayTask.countDocuments({ vendorId, status: 'CANCELLED' }),
    ]);

    // Units still to be shelved: every open task, including ones already started
    const pendingUnitsAgg = mongoose.Types.ObjectId.isValid(vendorId)
      ? await PutawayTask.aggregate([
          { $match: { vendorId: new mongoose.Types.ObjectId(String(vendorId)), status: { $in: OPEN_STATUSES } } },
          { $group: { _id: null, total: { $sum: '$inwardQuantity' } } },
        ])
      : [];
    const totalUnitsPending = pendingUnitsAgg[0]?.total || 0;

    return res.status(200).json({
      success: true,
      data: tasks,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
      stats: {
        pendingTasksCount: pendingCount,
        completedTasksCount: completedCount,
        inProgressTasksCount: inProgressCount,
        cancelledTasksCount: cancelledCount,
        openTasksCount: pendingCount + inProgressCount,
        totalTasksCount: pendingCount + completedCount + inProgressCount,
        totalUnitsPending,
      },
    });
  } catch (error) {
    logger.error(`[getPutawayTasks] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to fetch putaway tasks' });
  }
};

// ─────────────────────────────────────────────────────────────
// 2. SCAN PRODUCT / LPN BARCODE (START PUTAWAY WORKFLOW)
// ─────────────────────────────────────────────────────────────
export const scanPutawayItem = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);
    const { barcode, productId } = req.body;

    const trimmedBarcode = String(barcode || '').trim();

    if (!trimmedBarcode && !productId) {
      return res.status(400).json({
        success: false,
        message: 'Please provide product barcode or product ID to scan',
      });
    }

    const inwardQuantity = parseQuantity(req.body.inwardQuantity);
    if (inwardQuantity === null) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_QUANTITY',
        message: `Inward quantity must be a whole number between 1 and ${MAX_PUTAWAY_QUANTITY}`,
      });
    }

    // 1. Check if there is already a PENDING or IN_PROGRESS task for this item
    const taskQuery = { vendorId, status: { $in: OPEN_STATUSES } };
    if (productId && mongoose.Types.ObjectId.isValid(productId)) {
      taskQuery.productId = productId;
    } else {
      taskQuery.$or = [
        { barcode: trimmedBarcode },
        { sku: trimmedBarcode },
        { taskNumber: trimmedBarcode },
      ];
    }

    let task = await PutawayTask.findOneAndUpdate(
      taskQuery,
      // A fresh scan means a fresh walk to the shelf: the bin must be scanned again
      { $set: { status: 'IN_PROGRESS' }, $unset: { binVerifiedAt: '' } },
      { new: true, sort: { createdAt: 1 } }
    );

    if (task) {
      return res.status(200).json({
        success: true,
        isExistingTask: true,
        message: `Task found for "${task.productName}". Proceed to target Bin ${task.targetLocation.binCode}.`,
        data: task,
      });
    }

    // 2. If no pending task exists, find the product in vendor's catalog
    const productQuery = { vendorId };
    if (productId && mongoose.Types.ObjectId.isValid(productId)) {
      productQuery._id = productId;
    } else {
      productQuery.$or = [
        { barcode: trimmedBarcode },
        { productId: trimmedBarcode },
        { sku: trimmedBarcode },
      ];
    }

    const product = await Product.findOne(productQuery);

    if (!product) {
      return res.status(404).json({
        success: false,
        code: 'PRODUCT_NOT_FOUND',
        message: `No product found in your store catalog matching barcode "${trimmedBarcode}". Please add product or check the barcode.`,
      });
    }

    // 3. Allocate a bin no other product is using
    const targetLocation = await resolveTargetLocation(vendorId, product);

    // 4. Create active PutawayTask. Without a declared quantity the worker
    //    enters the received quantity at confirm time (no silent default).
    task = await createTaskWithUniqueNumber({
      vendorId,
      productId: product._id,
      productName: product.name,
      barcode: product.barcode || trimmedBarcode,
      sku: product.sku || product.productId || '',
      image: product.image || (product.images?.[0] || ''),
      category: product.category || 'General',
      batchNumber: product.batchNumber || `BAT-${new Date().toISOString().slice(2, 7).replace('-', '')}`,
      expiryDate: product.expiryDate || '',
      inwardQuantity: inwardQuantity || 1,
      quantityDeclared: Boolean(inwardQuantity),
      putawayQuantity: 0,
      targetLocation,
      status: 'IN_PROGRESS',
      putawayBy: req.user?.name || req.user?.phone || 'Dark Store Operator',
      putawayUserId: req.user?.id,
    });

    // Mark product as pending putaway until confirmed. Its stored bin only
    // changes on confirm, so an abandoned scan doesn't move the product.
    await Product.updateOne({ _id: product._id, vendorId }, { $set: { putawayStatus: 'PENDING' } });

    logger.info(`[Putaway] New task created: ${task.taskNumber} for ${product.name} -> Target: ${targetLocation.binCode}`);

    return res.status(200).json({
      success: true,
      isExistingTask: false,
      message: `Product identified: "${product.name}". Proceed to target Bin ${targetLocation.binCode}.`,
      data: task,
    });
  } catch (error) {
    logger.error(`[scanPutawayItem] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error processing barcode scan' });
  }
};

// ─────────────────────────────────────────────────────────────
// 3. VERIFY BIN / SHELF BARCODE (RACK SCAN VALIDATION)
// ─────────────────────────────────────────────────────────────
export const verifyPutawayBin = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);
    const { taskId, binCode } = req.body;

    if (!taskId || !binCode) {
      return res.status(400).json({
        success: false,
        message: 'Task ID and scanned bin barcode are required',
      });
    }
    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(404).json({ success: false, message: 'Putaway task not found' });
    }

    const task = await PutawayTask.findOne({ _id: taskId, vendorId });
    if (!task) {
      return res.status(404).json({ success: false, message: 'Putaway task not found' });
    }
    if (!OPEN_STATUSES.includes(task.status)) {
      return res.status(409).json({
        success: false,
        code: task.status === 'COMPLETED' ? 'ALREADY_COMPLETED' : 'TASK_CANCELLED',
        message: `This task is already ${task.status.toLowerCase()}`,
      });
    }

    const scanned = normalizeBinCode(binCode);
    if (!scanned) {
      return res.status(400).json({ success: false, code: 'INVALID_BIN', message: 'Scan a valid shelf / bin barcode' });
    }

    // Exact match only (ignoring case, spaces and dashes): "A01" must not pass for "A01-S01-B01"
    if (scanned !== normalizeBinCode(task.targetLocation.binCode)) {
      logger.warn(
        `[Putaway Bin Mismatch] Task: ${task.taskNumber}. Expected: ${task.targetLocation.binCode}, Scanned: ${binCode}`
      );
      return res.status(400).json({
        success: false,
        code: 'BIN_MISMATCH',
        message: `⚠️ Wrong Bin Scanned! You scanned "${String(binCode).toUpperCase()}", but this item belongs in "${task.targetLocation.binCode}" (${task.targetLocation.rack}, ${task.targetLocation.shelf}, ${task.targetLocation.bin}). Please scan the correct shelf.`,
        targetLocation: task.targetLocation,
        scannedCode: binCode,
      });
    }

    task.scannedBinBarcode = String(binCode).trim().toUpperCase();
    task.binVerifiedAt = new Date();
    task.status = 'IN_PROGRESS';
    await task.save();

    return res.status(200).json({
      success: true,
      verified: true,
      message: `✅ Bin Location Verified (${task.targetLocation.binCode})! Place the items on the shelf and confirm quantity.`,
      data: task,
    });
  } catch (error) {
    logger.error(`[verifyPutawayBin] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Error verifying bin barcode' });
  }
};

// ─────────────────────────────────────────────────────────────
// 4. CONFIRM PUTAWAY (UPDATE INVENTORY & MAKE STOCK LIVE)
//    Task completion, the stock increment and the StockMovement row are
//    written in one transaction: all three happen, or none do.
// ─────────────────────────────────────────────────────────────
export const confirmPutaway = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);
    const { taskId, quantity, binCode, notes } = req.body;

    if (!taskId) {
      return res.status(400).json({ success: false, message: 'Task ID is required' });
    }
    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(404).json({ success: false, message: 'Putaway task not found' });
    }

    // Pre-checks give clear errors; the transaction below re-checks atomically.
    const task = await PutawayTask.findOne({ _id: taskId, vendorId }).lean();
    if (!task) {
      return res.status(404).json({ success: false, message: 'Putaway task not found' });
    }
    if (task.status === 'COMPLETED') {
      return res.status(409).json({ success: false, code: 'ALREADY_COMPLETED', message: 'This putaway has already been confirmed' });
    }
    if (task.status === 'CANCELLED') {
      return res.status(409).json({ success: false, code: 'TASK_CANCELLED', message: 'This putaway task was cancelled' });
    }
    if (!task.binVerifiedAt) {
      return res.status(400).json({
        success: false,
        code: 'BIN_NOT_VERIFIED',
        message: `Scan shelf ${task.targetLocation.binCode} before confirming the putaway`,
      });
    }
    if (binCode && normalizeBinCode(binCode) !== normalizeBinCode(task.targetLocation.binCode)) {
      return res.status(400).json({
        success: false,
        code: 'BIN_MISMATCH',
        message: `This item belongs in "${task.targetLocation.binCode}", not "${String(binCode).toUpperCase()}"`,
      });
    }

    const declared = task.quantityDeclared !== false;
    let putawayQty = parseQuantity(quantity);
    if (putawayQty === undefined && declared) putawayQty = task.inwardQuantity;
    if (!putawayQty) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_QUANTITY',
        message: `Please provide a whole-number quantity between 1 and ${declared ? task.inwardQuantity : MAX_PUTAWAY_QUANTITY}`,
      });
    }
    if (declared && putawayQty > task.inwardQuantity) {
      return res.status(400).json({
        success: false,
        code: 'QUANTITY_EXCEEDS_TASK',
        message: `You can put away at most ${task.inwardQuantity} units for this task`,
      });
    }

    const putawayBy = req.user?.name || req.user?.phone || 'Dark Store Operator';
    const now = new Date();
    let completedTask;
    let product;
    let previousStock;
    let newStock;

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        // Claim: only one confirm can move an open, bin-verified task to COMPLETED.
        completedTask = await PutawayTask.findOneAndUpdate(
          { _id: task._id, vendorId, status: { $in: OPEN_STATUSES }, binVerifiedAt: { $ne: null } },
          {
            $set: {
              status: 'COMPLETED',
              putawayQuantity: putawayQty,
              scannedBinBarcode: task.targetLocation.binCode,
              completedAt: now,
              putawayBy,
              putawayUserId: req.user?.id,
              ...(notes ? { notes: String(notes).trim() } : {}),
              ...(!declared ? { inwardQuantity: putawayQty, quantityDeclared: true } : {}),
            },
          },
          { new: true, session }
        );
        if (!completedTask) {
          throw new PutawayError(409, 'ALREADY_COMPLETED', 'This putaway has already been confirmed');
        }

        // Atomic increment: concurrent order stock deductions are never overwritten.
        product = await Product.findOneAndUpdate(
          { _id: task.productId, vendorId },
          {
            $inc: { stock: putawayQty },
            $set: {
              // isActive is left alone: receiving stock must not republish a
              // product the seller switched off on purpose.
              warehouseLocation: task.targetLocation,
              lastPutawayAt: now,
              lastPutawayBy: putawayBy,
              ...(task.batchNumber ? { batchNumber: task.batchNumber } : {}),
              ...(task.expiryDate ? { expiryDate: task.expiryDate } : {}),
            },
          },
          { new: true, session }
        );
        if (!product) {
          throw new PutawayError(409, 'PRODUCT_NOT_FOUND', 'This product no longer exists in your catalog. Cancel the task instead.');
        }

        newStock = Number(product.stock) || 0;
        previousStock = newStock - putawayQty;

        await syncProductPutawayStatus(vendorId, task.productId, session);

        await StockMovement.create(
          [{
            movementId: `MOV-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
            productIdString: product.productId || String(task.productId),
            vendorId,
            productId: task.productId,
            barcode: task.barcode || '',
            productName: task.productName,
            movementType: 'IN',
            quantity: putawayQty,
            previousStock,
            newStock,
            reason: 'PUTAWAY_CONFIRMED',
            referenceId: task._id,
            referenceType: 'PutawayTask',
            notes: `Putaway verified into dark store Bin ${task.targetLocation.binCode} (${task.targetLocation.rack}, ${task.targetLocation.shelf}) by ${putawayBy}`,
          }],
          { session }
        );
      });
    } finally {
      await session.endSession();
    }

    // Re-read so the response carries the final putawayStatus
    product = await Product.findById(task.productId);

    logger.info(
      `[Putaway Confirmed] Task: ${completedTask.taskNumber}. Product: ${completedTask.productName} (+${putawayQty} units). New stock: ${newStock}. Location: ${task.targetLocation.binCode}`
    );

    return res.status(200).json({
      success: true,
      message: `🎉 Putaway Confirmed! ${putawayQty} units placed in Bin ${task.targetLocation.binCode}. Stock is now LIVE for pickers!`,
      data: {
        task: completedTask,
        product,
        newStock,
        putawayQuantity: putawayQty,
        binLocation: task.targetLocation,
      },
    });
  } catch (error) {
    if (error instanceof PutawayError) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    }
    logger.error(`[confirmPutaway] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error completing putaway' });
  }
};

// ─────────────────────────────────────────────────────────────
// 5. CREATE NEW INBOUND PUTAWAY TASK (MANUAL OR INWARDING)
// ─────────────────────────────────────────────────────────────
export const createPutawayTask = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);
    const { productId, batchNumber, expiryDate, notes, targetLocation: customLoc } = req.body;

    if (!productId) {
      return res.status(400).json({ success: false, message: 'Product ID is required' });
    }
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).json({ success: false, message: 'Product not found in vendor catalog' });
    }

    const inwardQuantity = parseQuantity(req.body.inwardQuantity ?? 1);
    if (!inwardQuantity) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_QUANTITY',
        message: `Inward quantity must be a whole number between 1 and ${MAX_PUTAWAY_QUANTITY}`,
      });
    }

    const product = await Product.findOne({ _id: productId, vendorId });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found in vendor catalog' });
    }

    let targetLocation;
    if (customLoc?.binCode) {
      // A manually chosen bin must be a real bin in the store layout
      targetLocation = findBinByCode(customLoc.binCode);
      if (!targetLocation) {
        return res.status(400).json({ success: false, code: 'INVALID_BIN', message: `Bin "${customLoc.binCode}" does not exist in the store layout` });
      }
    } else {
      targetLocation = await resolveTargetLocation(vendorId, product);
    }

    const task = await createTaskWithUniqueNumber({
      vendorId,
      productId: product._id,
      productName: product.name,
      barcode: product.barcode || '',
      sku: product.sku || product.productId || '',
      image: product.image || (product.images?.[0] || ''),
      category: product.category || 'General',
      batchNumber: batchNumber || product.batchNumber || `BAT-${Date.now().toString().slice(-4)}`,
      expiryDate: expiryDate || product.expiryDate || '',
      inwardQuantity,
      quantityDeclared: true,
      putawayQuantity: 0,
      targetLocation,
      status: 'PENDING',
      putawayBy: req.user?.name || req.user?.phone || 'Dark Store Operator',
      putawayUserId: req.user?.id,
      notes: notes || '',
    });

    await Product.updateOne({ _id: product._id, vendorId }, { $set: { putawayStatus: 'PENDING' } });

    return res.status(201).json({
      success: true,
      message: `Inbound Putaway task ${task.taskNumber} created successfully!`,
      data: task,
    });
  } catch (error) {
    logger.error(`[createPutawayTask] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to create putaway task' });
  }
};

// ─────────────────────────────────────────────────────────────
// 5b. CANCEL AN OPEN PUTAWAY TASK
// ─────────────────────────────────────────────────────────────
export const cancelPutawayTask = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);
    const taskId = req.params.taskId || req.body?.taskId;
    if (!taskId || !mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(404).json({ success: false, message: 'Putaway task not found' });
    }

    const task = await PutawayTask.findOneAndUpdate(
      { _id: taskId, vendorId, status: { $in: OPEN_STATUSES } },
      {
        $set: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelReason: String(req.body?.reason || '').trim().slice(0, 300),
        },
      },
      { new: true }
    );

    if (!task) {
      const existing = await PutawayTask.findOne({ _id: taskId, vendorId }).select('status').lean();
      if (!existing) return res.status(404).json({ success: false, message: 'Putaway task not found' });
      return res.status(409).json({
        success: false,
        code: existing.status === 'COMPLETED' ? 'ALREADY_COMPLETED' : 'TASK_CANCELLED',
        message: `This task is already ${existing.status.toLowerCase()} and can't be cancelled`,
      });
    }

    await syncProductPutawayStatus(vendorId, task.productId);
    logger.info(`[Putaway] Task ${task.taskNumber} cancelled`);

    return res.status(200).json({ success: true, message: `Task ${task.taskNumber} cancelled`, data: task });
  } catch (error) {
    logger.error(`[cancelPutawayTask] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to cancel putaway task' });
  }
};

// ─────────────────────────────────────────────────────────────
// 6. GET DARK STORE BIN LAYOUT & LABELS (PRINTABLE SHELF TAGS)
// ─────────────────────────────────────────────────────────────
export const getDarkStoreBins = async (req, res) => {
  try {
    const vendorId = await resolveVendorId(req);

    // Fetch existing mapped products grouped by binCode
    const mappedProducts = await Product.find({
      vendorId,
      'warehouseLocation.binCode': { $exists: true, $ne: null },
    })
      .select('name barcode image stock category warehouseLocation')
      .lean();

    const binOccupancyMap = {};
    for (const p of mappedProducts) {
      const code = p.warehouseLocation?.binCode;
      if (code) {
        if (!binOccupancyMap[code]) {
          binOccupancyMap[code] = [];
        }
        binOccupancyMap[code].push({
          id: p._id,
          name: p.name,
          stock: p.stock,
          barcode: p.barcode,
        });
      }
    }

    // Generate comprehensive rack/shelf/bin grid
    const allBins = [];
    for (const z of DARK_STORE_ZONES) {
      for (let r = 1; r <= z.racksCount; r++) {
        const rackCode = `R-${String(r).padStart(2, '0')}`;
        for (let s = 1; s <= z.shelvesCount; s++) {
          const shelfCode = `S-${String(s).padStart(2, '0')}`;
          for (let b = 1; b <= z.binsPerShelf; b++) {
            const binCodeShort = `B-${String(b).padStart(2, '0')}`;
            const fullBinCode = `${z.rackPrefix}${String(r).padStart(2, '0')}-S${String(s).padStart(2, '0')}-B${String(b).padStart(2, '0')}`;
            const storedProducts = binOccupancyMap[fullBinCode] || [];

            allBins.push({
              zone: z.zone,
              rack: rackCode,
              shelf: shelfCode,
              bin: binCodeShort,
              binCode: fullBinCode,
              itemsCount: storedProducts.length,
              totalStock: storedProducts.reduce((sum, item) => sum + (item.stock || 0), 0),
              products: storedProducts,
              isOccupied: storedProducts.length > 0,
            });
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        zones: DARK_STORE_ZONES,
        bins: allBins,
        totalBins: allBins.length,
        occupiedBinsCount: allBins.filter((b) => b.isOccupied).length,
      },
    });
  } catch (error) {
    logger.error(`[getDarkStoreBins] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to fetch bin layout' });
  }
};

// ─────────────────────────────────────────────────────────────
// 7. ADMIN: GET ALL PUTAWAYS TELEMETRY ACROSS STORES
// ─────────────────────────────────────────────────────────────
export const getAdminPutawayTelemetry = async (req, res) => {
  try {
    const { status, vendorId, page = 1, limit = 20 } = req.query;
    const query = {};

    if (status && status !== 'ALL') query.status = status;
    if (vendorId && mongoose.Types.ObjectId.isValid(vendorId)) query.vendorId = vendorId;

    const skip = (Number(page) - 1) * Number(limit);

    const [tasks, total, totalCompleted, totalPending] = await Promise.all([
      PutawayTask.find(query)
        .populate('vendorId', 'storeName ownerName phone city')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      PutawayTask.countDocuments(query),
      PutawayTask.countDocuments({ status: 'COMPLETED' }),
      PutawayTask.countDocuments({ status: 'PENDING' }),
    ]);

    return res.status(200).json({
      success: true,
      data: tasks,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)) || 1,
      },
      stats: {
        totalTasks: totalCompleted + totalPending,
        totalCompleted,
        totalPending,
      },
    });
  } catch (error) {
    logger.error(`[getAdminPutawayTelemetry] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error loading putaway telemetry' });
  }
};
