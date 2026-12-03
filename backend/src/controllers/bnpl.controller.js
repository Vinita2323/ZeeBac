import BnplInterest from '../models/BnplInterest.js';
import User from '../models/User.js';
import logger from '../utils/logger.js';

// GET /user/bnpl/interest — has this customer asked to be notified?
export const getMyBnplInterest = async (req, res) => {
  try {
    const entry = await BnplInterest.findOne({ userId: req.user.id }).select('createdAt').lean();
    res.status(200).json({ success: true, data: { registered: Boolean(entry), registeredAt: entry?.createdAt || null } });
  } catch (error) {
    logger.error(`getMyBnplInterest error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// POST /user/bnpl/interest — "Notify me when BNPL launches" (idempotent)
export const registerBnplInterest = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('name phone').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    const entry = await BnplInterest.findOneAndUpdate(
      { userId: user._id },
      { $setOnInsert: { userId: user._id, name: user.name, phone: user.phone } },
      { upsert: true, new: true }
    ).lean();
    res.status(200).json({
      success: true,
      message: "You're on the list! We'll notify you as soon as Shop & Pay Later launches.",
      data: { registered: true, registeredAt: entry.createdAt },
    });
  } catch (error) {
    logger.error(`registerBnplInterest error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// GET /admin/bnpl/interest — list of customers waiting for BNPL
export const getBnplInterestList = async (req, res) => {
  try {
    const list = await BnplInterest.find().sort({ createdAt: -1 }).limit(1000).lean();
    res.status(200).json({ success: true, data: list, total: await BnplInterest.countDocuments() });
  } catch (error) {
    logger.error(`getBnplInterestList error: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};
