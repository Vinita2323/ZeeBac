import Referral from '../models/Referral.js';
import User from '../models/User.js';
import RewardConfig from '../models/RewardConfig.js';
import logger from '../utils/logger.js';

// Get current user's referral stats and history
export const getMyReferrals = async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // Auto-generate referral code if missing
    let referralCode = user.referralCode;
    if (!referralCode) {
      const cleanName = (user.name || 'ZEE').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'ZEE';
      const randomSuffix = Math.floor(1000 + Math.random() * 9000);
      referralCode = `${cleanName}${randomSuffix}`;

      // Ensure uniqueness
      const existing = await User.findOne({ referralCode });
      if (existing) {
        referralCode = `${cleanName}${Date.now().toString().slice(-4)}`;
      }

      user.referralCode = referralCode;
      await user.save();
    }

    // Fetch dynamic reward amount from Admin RewardConfig
    const config = await RewardConfig.findOne();
    // ?? not ||: an admin-set ₹0 must stay ₹0.
    const activeRewardAmount = Number(config?.referralReward ?? 150);

    // Fetch all referrals made by this user
    const referrals = await Referral.find({ referrerId: userId })
      .populate('referredUserId', 'name phone profileImage')
      .sort({ createdAt: -1 });

    // Who referred THIS user (the code they applied at signup)
    let referredBy = null;
    if (user.referredBy) {
      const [referrer, myReferral] = await Promise.all([
        User.findById(user.referredBy).select('name zeebacId profileImage'),
        Referral.findOne({ referredUserId: user._id }).select('referrerCode status rewardStatus createdAt'),
      ]);
      if (referrer) {
        referredBy = {
          name: referrer.name || 'Zeebac User',
          zeebacId: referrer.zeebacId,
          profileImage: referrer.profileImage,
          codeApplied: myReferral?.referrerCode || null,
          appliedAt: myReferral?.createdAt || user.createdAt,
          status: myReferral?.status || 'Signed Up',
        };
      }
    }

    // Calculate stats
    const totalInvited = referrals.length;
    const totalEarned = referrals
      .filter((r) => r.rewardStatus === 'Credited')
      .reduce((sum, r) => sum + (r.rewardAmount || activeRewardAmount), 0);

    // Format referral history with masked phone for privacy
    const history = referrals.map((r) => {
      const friendName = r.referredUserId?.name || r.referrerName || 'Friend';
      const rawPhone = r.referredUserId?.phone || r.referredPhone || '';
      const maskedPhone = rawPhone.length >= 10
        ? `${rawPhone.slice(0, 3)}****${rawPhone.slice(-3)}`
        : rawPhone;

      return {
        _id: r._id,
        friendName,
        friendPhone: maskedPhone,
        status: r.status, // 'Signed Up' | 'Converted'
        rewardStatus: r.rewardStatus, // 'Pending' | 'Credited'
        rewardAmount: r.rewardAmount || activeRewardAmount,
        createdAt: r.createdAt,
        rewardCreditedAt: r.rewardCreditedAt,
      };
    });

    res.status(200).json({
      success: true,
      data: {
        referralCode,
        rewardAmount: activeRewardAmount,
        // What the invited friend gets, and the rules, for the share screen.
        refereeReward: Number(config?.refereeReward || 0),
        referralEnabled: config?.referralEnabled !== false,
        minOrderAmount: Number(config?.referralMinOrderAmount || 0),
        referredBy,
        stats: {
          totalInvited,
          totalEarned,
        },
        history,
      },
    });
  } catch (error) {
    logger.error(`Error in getMyReferrals: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to fetch referral data' });
  }
};

// Admin: Get overall referral program statistics
export const getReferralStats = async (req, res) => {
  try {
    // Total Referrals
    const totalReferrals = await Referral.countDocuments();
    
    // Total Payouts
    const payouts = await Referral.aggregate([
      { $match: { rewardStatus: 'Credited' } },
      { $group: { _id: null, total: { $sum: '$rewardAmount' } } }
    ]);
    const totalPayouts = payouts.length > 0 ? payouts[0].total : 0;
    
    // Conversion Rate
    const convertedReferrals = await Referral.countDocuments({ status: 'Converted' });
    const conversionRate = totalReferrals > 0 
      ? ((convertedReferrals / totalReferrals) * 100).toFixed(1)
      : 0;

    // Referrers — every referrer (not only converted), with invites / converted / earned
    const topReferrersRaw = await Referral.aggregate([
      {
        $group: {
          _id: '$referrerId',
          invites: { $sum: 1 },
          converted: { $sum: { $cond: [{ $eq: ['$status', 'Converted'] }, 1, 0] } },
          pending: { $sum: { $cond: [{ $eq: ['$status', 'Signed Up'] }, 1, 0] } },
          earned: { $sum: { $cond: [{ $eq: ['$rewardStatus', 'Credited'] }, '$rewardAmount', 0] } },
          name: { $first: '$referrerName' },
          code: { $first: '$referrerCode' },
        },
      },
      { $sort: { converted: -1, invites: -1 } },
      { $limit: 50 },
    ]);

    const topReferrers = topReferrersRaw.map((r) => ({
      id: r._id,
      name: r.name || 'Unknown User',
      code: r.code,
      invites: r.invites,
      converted: r.converted,
      pending: r.pending,
      earned: `₹${r.earned}`,
      status: r.converted > 0 ? 'Active' : 'Pending',
    }));

    // Every individual referral: who referred whom, and where it stands
    const recent = await Referral.find()
      .sort({ createdAt: -1 })
      .limit(100)
      .populate('referredUserId', 'name phone zeebacId')
      .lean();
    const recentReferrals = recent.map((r) => ({
      id: r._id,
      referrerName: r.referrerName || 'Unknown',
      referrerCode: r.referrerCode,
      referredName: r.referredUserId?.name || 'Customer',
      referredZeebacId: r.referredUserId?.zeebacId || '',
      status: r.status, // 'Signed Up' (waiting for first purchase) | 'Converted'
      rewardStatus: r.rewardStatus,
      rewardAmount: r.rewardAmount,
      joinedAt: r.createdAt,
      rewardCreditedAt: r.rewardCreditedAt || null,
    }));

    res.status(200).json({
      success: true,
      data: {
        totalReferrals,
        totalPayouts: `₹${totalPayouts.toLocaleString('en-IN')}`,
        conversionRate: `${conversionRate}%`,
        topReferrers,
        recentReferrals,
      }
    });
  } catch (error) {
    logger.error(`Error in getReferralStats: ${error.message}`);
    res.status(500).json({ success: false, message: 'Failed to fetch referral stats' });
  }
};

// Public: check a referral code before signup (no OTP consumed). Returns only the referrer's first name.
/**
 * Public: is refer & earn on, and what does it pay? The app reads this to show
 * or hide every referral screen (also before login), so admin's switch takes
 * effect everywhere at once.
 */
export const getReferralProgramStatus = async (req, res) => {
  try {
    const config = await RewardConfig.findOne().lean();
    const enabled = config?.referralEnabled !== false;
    res.status(200).json({
      success: true,
      data: {
        enabled,
        referrerReward: enabled ? Number(config?.referralReward ?? 150) : 0,
        refereeReward: enabled ? Number(config?.refereeReward || 0) : 0,
        minOrderAmount: Number(config?.referralMinOrderAmount || 0),
      },
    });
  } catch (error) {
    logger.error(`Error in getReferralProgramStatus: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const validateReferralCode = async (req, res) => {
  try {
    const config = await RewardConfig.findOne().select('referralEnabled').lean();
    if (config?.referralEnabled === false) {
      return res.status(410).json({
        success: false,
        code: 'REFERRAL_DISABLED',
        message: 'The referral programme is currently paused. You can continue without a code.',
      });
    }
    const code = String(req.query.code || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ success: false, code: 'INVALID_REFERRAL_CODE', message: 'Please enter a referral code.' });
    }
    const referrer = await User.findOne({ referralCode: code }).select('name');
    if (!referrer) {
      return res.status(404).json({
        success: false,
        code: 'INVALID_REFERRAL_CODE',
        message: `Referral code "${code}" is invalid. Please check the code or continue without one.`,
      });
    }
    const firstName = (referrer.name || 'a Zeebac user').split(' ')[0];
    return res.status(200).json({ success: true, data: { code, referrerName: firstName } });
  } catch (error) {
    logger.error(`Error in validateReferralCode: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Could not verify referral code. Please try again.' });
  }
};
