import RewardConfig from '../models/RewardConfig.js';

export const UPI_ID_PATTERN = /^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/;

/** Zeebac's receiving UPI ID: admin setting first, then the server env. '' if none is valid. */
export const getAdminUpiId = async () => {
  const config = await RewardConfig.findOne().select('adminUpiId').lean().catch(() => null);
  const candidates = [config?.adminUpiId, process.env.ADMIN_UPI_ID, process.env.MERCHANT_UPI_ID];
  return candidates.map((v) => String(v || '').trim()).find((v) => UPI_ID_PATTERN.test(v)) || '';
};
