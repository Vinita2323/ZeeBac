/**
 * Parsing and validation for product variants supplied by a seller.
 *
 * Variants arrive either as JSON (application/json) or as a JSON string inside
 * a multipart form (the product form sends multipart whenever a photo is
 * attached), so both shapes are accepted here rather than at each call site.
 */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export class VariantError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VariantError';
    this.status = 400;
  }
}

/** Accepts an array, a JSON string, or nothing. */
const coerceList = (raw) => {
  if (raw === undefined || raw === null || raw === '') return null;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      throw new VariantError('Variants could not be read. Please re-enter them and save again.');
    }
  }
  return null;
};

/**
 * Normalise and validate the seller's variant rows.
 *
 * @param {*} raw  req.body.variants — array, JSON string, or absent.
 * @param {object} [opts]
 * @param {Array}  [opts.existing]  Current variants, so an edit keeps the _id
 *        (and therefore stays resolvable from orders already placed).
 * @returns {Array|null} null when the field was not sent at all, meaning
 *          "leave variants untouched" — distinct from [] meaning "remove them".
 */
export const parseVariantsInput = (raw, { existing = [] } = {}) => {
  const list = coerceList(raw);
  if (list === null) return null;

  const byId = new Map((existing || []).map((v) => [String(v._id), v]));
  const seenLabels = new Set();
  const out = [];

  for (const [idx, row] of list.entries()) {
    if (!row || typeof row !== 'object') continue;

    const label = String(row.label ?? row.name ?? '').trim();
    // A blank row is the seller adding a line and not filling it in. Skipping
    // beats rejecting the whole save over an empty row they can't see.
    if (!label && row.price === undefined && row.stock === undefined) continue;

    if (!label) {
      throw new VariantError(`Variant ${idx + 1} needs a name (for example "500 g" or "Red / XL").`);
    }
    if (label.length > 60) {
      throw new VariantError(`Variant name "${label.slice(0, 20)}…" is too long (max 60 characters).`);
    }

    const key = label.toLowerCase();
    if (seenLabels.has(key)) {
      throw new VariantError(`You have two variants named "${label}". Each variant needs a different name.`);
    }
    seenLabels.add(key);

    const price = Number(row.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new VariantError(`Variant "${label}" needs a selling price greater than ₹0.`);
    }

    // An unset MRP means "same as the selling price", matching the parent product.
    const hasMrp = row.mrp !== undefined && row.mrp !== null && row.mrp !== '';
    const mrp = hasMrp ? Number(row.mrp) : price;
    if (!Number.isFinite(mrp) || mrp < 0) {
      throw new VariantError(`Variant "${label}" has an invalid MRP.`);
    }
    // The same rule the Product model enforces, checked here so the seller gets
    // a message naming the variant rather than a raw validation error.
    if (Math.round(mrp * 100) < Math.round(price * 100)) {
      throw new VariantError(
        `Variant "${label}": MRP ₹${r2(mrp)} cannot be less than the selling price ₹${r2(price)}.`
      );
    }

    const stock = row.stock === undefined || row.stock === null || row.stock === ''
      ? 0
      : Math.max(0, Math.floor(Number(row.stock) || 0));

    const prior = row._id ? byId.get(String(row._id)) : null;

    out.push({
      // Reuse the id on edit so orders already placed against this variant
      // still resolve to it.
      ...(prior ? { _id: prior._id } : {}),
      label,
      sku: String(row.sku ?? '').trim(),
      barcode: String(row.barcode ?? '').trim(),
      price: r2(price),
      mrp: r2(mrp),
      stock,
      unit: String(row.unit ?? '').trim(),
      image: row.image || undefined,
      isActive: row.isActive === undefined ? true : !(row.isActive === false || row.isActive === 'false'),
    });
  }

  if (out.length > 50) {
    throw new VariantError('A product can have at most 50 variants.');
  }

  return out;
};

/**
 * MRP check for the parent product, raised as a seller-readable message.
 * The model enforces this too; this is so the API answers with a sentence the
 * seller can act on rather than a Mongoose validation dump.
 */
export const assertProductMrp = (price, mrp) => {
  const p = Number(price);
  const m = Number(mrp);
  if (!Number.isFinite(p) || !Number.isFinite(m) || m <= 0) return;
  if (Math.round(m * 100) < Math.round(p * 100)) {
    throw new VariantError(
      `MRP ₹${r2(m)} cannot be less than the selling price ₹${r2(p)}. ` +
        'Selling above the printed MRP is not allowed.'
    );
  }
};

/**
 * What the product itself should say when it is sold in options: the cheapest
 * option on sale sets the price (with that option's own MRP), and the stock is
 * the total of every option on sale. Null when the product has no options.
 *
 * With every option hidden the price is kept for display but stock is 0, so
 * the product cannot be bought as if it were a single item.
 */
export const deriveFromVariants = (variants) => {
  const all = (variants || []).filter(Boolean);
  if (!all.length) return null;
  const onSale = all.filter((v) => v.isActive !== false);
  const cheapest = (onSale.length ? onSale : all).reduce((a, b) =>
    (Number(b.price) < Number(a.price) ? b : a));
  const price = r2(cheapest.price);
  return {
    price,
    mrp: Math.max(price, r2(cheapest.mrp)),
    stock: onSale.reduce((sum, v) => sum + Math.max(0, Number(v.stock) || 0), 0),
  };
};

/** Copy the figures above onto a product document. No-op without options. */
export const syncProductFromVariants = (product) => {
  const derived = deriveFromVariants(product?.variants);
  if (derived) Object.assign(product, derived);
  return derived;
};

export default {
  parseVariantsInput, assertProductMrp, deriveFromVariants, syncProductFromVariants, VariantError,
};
