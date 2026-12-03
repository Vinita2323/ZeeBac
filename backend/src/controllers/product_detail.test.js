import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { connectTestDb, disconnectTestDb, clearCollections } from '../test/dbSetup.js';
import Vendor from '../models/Vendor.js';
import Product from '../models/Product.js';
import RewardConfig from '../models/RewardConfig.js';
import { getProductDetail } from './user.controller.js';

beforeAll(connectTestDb, 60000);
afterAll(disconnectTestDb, 60000);
afterEach(clearCollections);

const makeRes = () => {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};

let seq = 0;
const setup = async ({ gst = 18, isActive = true, taxEnabled = true, adminRate = 5 } = {}) => {
  seq += 1;
  await RewardConfig.create({ orderGstTaxPercent: adminRate, enableOrderTax: taxEnabled });
  const vendor = await Vendor.create({
    zeebacId: `ZBV-P${seq}`,
    ownerName: 'Owner',
    storeName: 'Detail Test Store',
    phone: `94${Math.floor(10000000 + Math.random() * 89999999)}`,
    status: 'Verified',
    address: { city: 'Indore', state: 'Madhya Pradesh' },
  });
  const product = await Product.create({
    vendorId: vendor._id,
    productId: `ZBP-${100000 + seq}`,
    name: 'Shampoo 200ml',
    description: 'Gentle daily shampoo.',
    price: 200,
    mrp: 250,
    unit: 'Bottle',
    stock: 7,
    gst,
    sku: `SKU-${seq}`,
    barcode: '8901234567890',
    batchNumber: 'B-77',
    expiryDate: '2027-03-31',
    isActive,
    cashbackPercentage: 10,
  });
  return { vendor, product };
};

const fetchDetail = async (id) => {
  const res = makeRes();
  await getProductDetail({ params: { productId: String(id) } }, res);
  return res;
};

describe('Customer product detail', () => {
  it('returns everything the detail screen shows, with the store and the GST', async () => {
    const { vendor, product } = await setup();
    const res = await fetchDetail(product._id);

    expect(res.status).toHaveBeenCalledWith(200);
    const data = res.json.mock.calls[0][0].data;
    expect(data).toMatchObject({
      name: 'Shampoo 200ml',
      description: 'Gentle daily shampoo.',
      unit: 'Bottle',
      stock: 7,
      mrp: 250,
      price: 200,
      sku: `SKU-${seq}`,
      barcode: '8901234567890',
      batchNumber: 'B-77',
      expiryDate: '2027-03-31',
    });
    expect(data.vendor.storeName).toBe(vendor.storeName);
    expect(data.tax).toEqual({ gstPercentage: 18, gstAmountPerUnit: 36, priceWithGst: 236, isExclusive: true });
  });

  it('is reachable by the human-readable product id too', async () => {
    const { product } = await setup();
    const res = await fetchDetail(product.productId);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data.name).toBe('Shampoo 200ml');
  });

  it('reports 0% GST for a product the seller marked exempt', async () => {
    const { product } = await setup({ gst: 0 });
    const res = await fetchDetail(product._id);
    expect(res.json.mock.calls[0][0].data.tax).toMatchObject({ gstPercentage: 0, gstAmountPerUnit: 0, priceWithGst: 200 });
  });

  it('charges nothing when admin has order tax switched off', async () => {
    const { product } = await setup({ gst: 18, taxEnabled: false });
    const res = await fetchDetail(product._id);
    expect(res.json.mock.calls[0][0].data.tax.gstPercentage).toBe(0);
  });

  it('hides a delisted product', async () => {
    const { product } = await setup({ isActive: false });
    const res = await fetchDetail(product._id);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('404s on an id that does not exist', async () => {
    await setup();
    const res = await fetchDetail('ZBP-000000');
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
