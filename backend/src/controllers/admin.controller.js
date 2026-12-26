import mongoose from 'mongoose';
import { getMinRateFor } from '../utils/cashbackRules.util.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import CashbackRule from '../models/CashbackRule.js';
import Transaction from '../models/Transaction.js';
import Wallet from '../models/Wallet.js';
import WalletTransaction from '../models/WalletTransaction.js';
import RewardConfig from '../models/RewardConfig.js';
import PartnerOffer from '../models/PartnerOffer.js';
import SubscriptionPlan, { durationLabel, toPlanView, stripAutoFeatures, buildPlanBenefits, EXTRA_CHARGE_TYPES, normalizeExtraChargeType } from '../models/SubscriptionPlan.js';
import { getMaxUnpaidDues, refreshVendorDuesState } from '../utils/orderDues.util.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import SupportTicket from '../models/SupportTicket.js';
import Order from '../models/Order.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import ReturnRequest, { ADMIN_ACTION_RETURN_QUERY } from '../models/ReturnRequest.js';
import Review from '../models/Review.js';
import ProductReview from '../models/ProductReview.js';
import { refreshProductRating } from '../utils/productRating.util.js';
import PointsTopupRequest from '../models/PointsTopupRequest.js';
import logger from '../utils/logger.js';
import { enrichOrderItems } from '../utils/orderItemEnricher.util.js';
import { sendNotification } from '../services/notification.service.js';
import { debitWallet, creditWallet, InsufficientBalanceError } from '../utils/wallet.util.js';
import { getVendorSubscriptionState, resolvePlanPrice, getNewVendorBonusDays } from '../utils/subscription.util.js';
import { grantVendorWelcomeCoins } from '../utils/vendorWelcomeCoins.util.js';
import { setZeroCoinGate, syncVendorCoinBalance } from '../utils/vendorCoinSync.util.js';
import { buildPlanSnapshot, syncOpenCycleWithPlan } from '../utils/orderUsage.util.js';
import { rechainScheduledSubscriptions } from '../utils/subscriptionQueue.util.js';
import { writeAudit } from '../utils/sellerSettlement.util.js';
import { platformSalesPipeline } from '../utils/vendorSales.util.js';
import { resolveReactivatedVendorStatus } from '../utils/vendorSuspension.util.js';

// ─── Dashboard Stats ───
// Money rounded to paise. The dashboard sums several sources; rounding each
// the same way keeps the totals from drifting by a paisa.
const r2money = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const getDashboardStats = async (req, res) => {
  try {
    const totalUsers = await User.countDocuments();
    const totalVendors = await Vendor.countDocuments();
    const pendingVendors = await Vendor.countDocuments({ status: 'Pending' });
    const openSupportTickets = await SupportTicket.countDocuments({ status: { $in: ['Open', 'In Progress'] } });

    // KYC queues, for the sidebar badges. These count applications actually
    // waiting on an admin decision -- not Vendor.status, which starts at
    // 'Pending' for every signup including ones that never submitted anything.
    const pendingVendorApplications = await Vendor.countDocuments({
      applicationStatus: { $in: ['PENDING_REVIEW', 'RESUBMITTED'] },
    });
    const pendingRiderApplications = await DeliveryPartner.countDocuments({
      applicationStatus: { $in: ['PENDING_REVIEW', 'UNDER_REVIEW', 'RESUBMITTED'] },
    });
    // Returns waiting on an admin, for the "Returns & Refunds" sidebar badge.
    const pendingReturns = await ReturnRequest.countDocuments(ADMIN_ACTION_RETURN_QUERY);
    // UPI coin purchases / wallet top-ups waiting on UTR verification, for the "Zeebac Coins" badge.
    const pendingCoinTopups = await PointsTopupRequest.countDocuments({ status: 'PENDING' });

    // Platform fee collected from User Cashouts
    const userFeeAgg = await WalletTransaction.aggregate([
      { $match: { category: 'cashout', status: { $in: ['Pending', 'Success'] } } },
      { $group: { _id: null, totalFee: { $sum: '$feeAmount' } } }
    ]);
    const userFees = userFeeAgg[0]?.totalFee || 0;

    // Platform fee from Vendor Withdrawals
    const vendorFeeAgg = await mongoose.model('WithdrawalRequest').aggregate([
      { $match: { status: { $in: ['Pending', 'Approved'] } } },
      { $group: { _id: null, totalFee: { $sum: '$feeAmount' }, totalAmount: { $sum: '$amount' } } }
    ]);
    const vendorFees = vendorFeeAgg[0]?.totalFee || Math.round(((vendorFeeAgg[0]?.totalAmount || 0) * 0.02) * 100) / 100;

    const totalPlatformFees = Math.round((userFees + vendorFees) * 100) / 100;
    const totalPlatformBaseFee = Math.round((totalPlatformFees / 1.18) * 100) / 100;
    const totalWithdrawalGST = Math.round((totalPlatformFees - totalPlatformBaseFee) * 100) / 100;

    // Extra-order fees: charged to vendors for every completed order past their
    // plan's free limit, debited straight from the vendor wallet. These were
    // taken but counted nowhere -- absent from totalPlatformFees (withdrawal
    // fees only) and from totalGrossPlatformIncome -- so overage income was
    // invisible on this dashboard. Reversals (refunded/returned orders) are
    // netted off, otherwise the figure would overstate what the platform kept.
    const extraOrderFeeAgg = await WalletTransaction.aggregate([
      { $match: { category: { $in: ['extra_order_fee', 'extra_order_fee_reversal'] }, status: { $in: ['Success', 'Pending'] } } },
      {
        $group: {
          _id: '$category',
          total: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]);
    const extraOrderFeeRow = extraOrderFeeAgg.find((r) => r._id === 'extra_order_fee');
    const extraOrderReversalRow = extraOrderFeeAgg.find((r) => r._id === 'extra_order_fee_reversal');
    const extraOrderFeesCharged = r2money(extraOrderFeeRow?.total || 0);
    const extraOrderFeesReversed = r2money(extraOrderReversalRow?.total || 0);
    const totalExtraOrderFees = r2money(extraOrderFeesCharged - extraOrderFeesReversed);
    const totalExtraOrderFeeCount = (extraOrderFeeRow?.count || 0) - (extraOrderReversalRow?.count || 0);
    // Same GST treatment as withdrawal fees and subscriptions: the charge the
    // vendor pays is GST-inclusive.
    const extraOrderFeeBase = r2money(totalExtraOrderFees / 1.18);
    const extraOrderFeeGST = r2money(totalExtraOrderFees - extraOrderFeeBase);

    // Vendor Subscription Payments
    const subAgg = await SubscriptionPayment.aggregate([
      { $match: { paymentStatus: 'SUCCESS' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);
    const totalSubscriptionRevenue = subAgg[0]?.total || 0;
    const totalSubscriptionCount = subAgg[0]?.count || 0;
    const totalSubscriptionBase = Math.round((totalSubscriptionRevenue / 1.18) * 100) / 100;
    const totalSubscriptionGST = Math.round((totalSubscriptionRevenue - totalSubscriptionBase) * 100) / 100;

    // Pending Payouts
    const pendingUsers = await WalletTransaction.countDocuments({ category: 'cashout', status: 'Pending', ownerType: 'User' });
    const pendingVendorsPayouts = await mongoose.model('WithdrawalRequest').countDocuments({ status: 'Pending' });
    const totalPendingPayouts = pendingUsers + pendingVendorsPayouts;

    // Total GST across platform (Withdrawal fees + Subscriptions + Extra-order fees)
    const totalGSTCollected = r2money(totalWithdrawalGST + totalSubscriptionGST + extraOrderFeeGST);
    // Total Net Platform Earnings (Excluding GST)
    const totalNetPlatformRevenue = r2money(totalPlatformBaseFee + totalSubscriptionBase + extraOrderFeeBase);
    // Total Gross Inflow to Platform (Withdrawal fees + Subscriptions + Extra-order fees)
    const totalGrossPlatformIncome = r2money(totalPlatformFees + totalSubscriptionRevenue + totalExtraOrderFees);

    // Multi-period Sales & Collections with Cash vs Digital breakdown (IST based)
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);

    const startOfTodayUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - istOffset);
    const startOfWeekUtc = new Date(startOfTodayUtc.getTime() - 6 * 24 * 60 * 60 * 1000);
    const startOfMonthUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), 1) - istOffset);
    const startOfYearUtc = new Date(Date.UTC(istNow.getUTCFullYear(), 0, 1) - istOffset);

    // Counter sales + delivered online orders, across every store
    const salesStats = await Transaction.aggregate([
      ...platformSalesPipeline(),
      {
        $facet: {
          allTime: [
            { $group: { _id: null, totalRevenue: { $sum: "$amount" }, totalTransactions: { $sum: 1 } } }
          ],
          today: [
            { $match: { txDate: { $gte: startOfTodayUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          weekly: [
            { $match: { txDate: { $gte: startOfWeekUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          monthly: [
            { $match: { txDate: { $gte: startOfMonthUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ],
          yearly: [
            { $match: { txDate: { $gte: startOfYearUtc } } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: "$amount" },
                totalCashbackGiven: { $sum: "$cashbackAmount" },
                totalTransactions: { $sum: 1 },
                cashRevenue: {
                  $sum: { $cond: ["$isCash", "$amount", 0] }
                },
                digitalRevenue: {
                  $sum: { $cond: ["$isCash", 0, "$amount"] }
                }
              }
            }
          ]
        }
      }
    ]);

    const extractPeriod = (facetArr) => {
      const row = facetArr?.[0] || {};
      const total = r2money(row.totalRevenue);
      const cash = r2money(row.cashRevenue);
      const digital = r2money(row.digitalRevenue);
      const transactions = row.totalTransactions || 0;
      const cashbackGiven = r2money(row.totalCashbackGiven);
      const cashPercentage = total > 0 ? Math.round((cash / total) * 100) : 0;
      const digitalPercentage = total > 0 ? 100 - cashPercentage : 0;
      return {
        total,
        cash,
        digital,
        transactions,
        cashbackGiven,
        cashPercentage,
        digitalPercentage
      };
    };

    const facetRes = salesStats[0] || {};
    const totalRevenue = r2money(facetRes.allTime?.[0]?.totalRevenue);
    const totalTransactions = facetRes.allTime?.[0]?.totalTransactions || 0;
    const todaySales = extractPeriod(facetRes.today);
    const weeklySales = extractPeriod(facetRes.weekly);
    const monthlySales = extractPeriod(facetRes.monthly);
    const yearlySales = extractPeriod(facetRes.yearly);

    res.status(200).json({
      success: true,
      data: {
        totalUsers,
        totalVendors,
        pendingVendors,
        pendingVendorApplications,
        pendingRiderApplications,
        pendingReturns,
        pendingCoinTopups,
        openSupportTickets,
        totalTransactions,
        totalRevenue,
        totalPlatformFees,
        totalPlatformBaseFee,
        totalWithdrawalGST,
        totalSubscriptionRevenue,
        totalSubscriptionCount,
        totalSubscriptionBase,
        totalSubscriptionGST,
        totalExtraOrderFees,
        totalExtraOrderFeeCount,
        extraOrderFeesCharged,
        extraOrderFeesReversed,
        extraOrderFeeBase,
        extraOrderFeeGST,
        totalGSTCollected,
        totalNetPlatformRevenue,
        totalGrossPlatformIncome,
        totalPendingPayouts,
        pendingUsersPayouts: pendingUsers,
        pendingVendorsPayouts,
        todaySales,
        salesBreakdown: {
          today: todaySales,
          weekly: weeklySales,
          monthly: monthlySales,
          yearly: yearlySales
        }
      },
    });
  } catch (error) {
    logger.error(`Error in getDashboardStats: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Get Admin Sales Analytics (Platform-wide Today / Weekly / Monthly / Yearly) ───
export const getAdminSalesAnalytics = async (req, res) => {
  try {
    const { period = 'today', startDate, endDate } = req.query;

    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffset);

    const startOfTodayUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - istOffset);
    let startDateUtc;
    let endDateUtc = null;

    if (period === 'custom' && startDate) {
      const [sYear, sMonth, sDay] = startDate.split('-').map(Number);
      startDateUtc = new Date(Date.UTC(sYear, sMonth - 1, sDay) - istOffset);

      if (endDate) {
        const [eYear, eMonth, eDay] = endDate.split('-').map(Number);
        endDateUtc = new Date(Date.UTC(eYear, eMonth - 1, eDay, 23, 59, 59, 999) - istOffset);
      } else {
        endDateUtc = new Date(Date.UTC(sYear, sMonth - 1, sDay, 23, 59, 59, 999) - istOffset);
      }
    } else if (period === 'all' || period === 'alltime') {
      startDateUtc = new Date(0);
    } else if (period === 'weekly') {
      startDateUtc = new Date(startOfTodayUtc.getTime() - 6 * 24 * 60 * 60 * 1000);
    } else if (period === 'monthly') {
      startDateUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), 1) - istOffset);
    } else if (period === 'yearly') {
      startDateUtc = new Date(Date.UTC(istNow.getUTCFullYear(), 0, 1) - istOffset);
    } else {
      startDateUtc = startOfTodayUtc;
    }

    const dateFilter = { $gte: startDateUtc };
    if (endDateUtc) {
      dateFilter.$lte = endDateUtc;
    }

    // Totals cover every sale in the period; only the list below them is capped.
    const [result = {}] = await Transaction.aggregate([
      ...platformSalesPipeline(),
      { $match: { txDate: dateFilter } },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                total: { $sum: '$amount' },
                cash: { $sum: { $cond: ['$isCash', '$amount', 0] } },
                digital: { $sum: { $cond: ['$isCash', 0, '$amount'] } },
                cashbackGiven: { $sum: '$cashbackAmount' },
                transactions: { $sum: 1 },
              },
            },
          ],
          list: [{ $sort: { txDate: -1 } }, { $limit: period === 'custom' || period === 'yearly' ? 500 : 150 }],
        },
      },
    ]);

    const summary = result.summary?.[0] || {};
    const totalAmount = r2money(summary.total);
    const cashAmount = r2money(summary.cash);
    const digitalAmount = r2money(summary.digital);
    const totalCashback = r2money(summary.cashbackGiven);
    const totalTxns = summary.transactions || 0;

    const formattedList = (result.list || []).map((t) => ({
      id: t.saleId,
      _id: t._id,
      customer: t.customerName || t.customerPhone || 'Customer',
      vendor: t.vendorName || 'Vendor Shop',
      phone: t.customerPhone,
      amount: Number(t.amount) || 0,
      cashbackAmount: Number(t.cashbackAmount) || 0,
      paymentMethod: t.paymentMethod,
      isCash: t.isCash,
      time: t.txDate,
      status: 'Approved',
      isOnlineOrder: t.isOnlineOrder,
    }));

    const cashPercentage = totalAmount > 0 ? Math.round((cashAmount / totalAmount) * 100) : 0;
    const digitalPercentage = totalAmount > 0 ? 100 - cashPercentage : 0;

    res.status(200).json({
      success: true,
      data: {
        period,
        startDate: startDateUtc,
        summary: {
          total: totalAmount,
          cash: cashAmount,
          digital: digitalAmount,
          transactions: totalTxns,
          cashbackGiven: totalCashback,
          cashPercentage,
          digitalPercentage
        },
        transactions: formattedList
      }
    });
  } catch (error) {
    logger.error(`Error in getAdminSalesAnalytics: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error', error: error.message });
  }
};

// ─── Vendor Management ───
export const getAllVendors = async (req, res) => {
  try {
    const { status, applicationStatus, businessType, retailerSubtype, shopType, search, page = 1, limit = 20 } = req.query;

    let query = {};
    if (status) {
      query.status = status;
    }
    if (applicationStatus) {
      if (applicationStatus === 'SUSPENDED') {
        query.status = 'Suspended';
      } else {
        query.applicationStatus = applicationStatus;
        if (applicationStatus === 'APPROVED' && !status) {
          query.status = { $ne: 'Suspended' };
        }
      }
    }
    if (businessType) {
      query.businessType = businessType;
    }
    if (retailerSubtype) {
      query.retailerSubtype = retailerSubtype;
    }
    if (shopType) {
      query.shopType = shopType;
    }
    if (search) {
      query.$or = [
        { storeName: { $regex: search, $options: 'i' } },
        { ownerName: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
        { zeebacId: { $regex: search, $options: 'i' } },
        { businessType: { $regex: search, $options: 'i' } },
        { retailerSubtype: { $regex: search, $options: 'i' } },
        { shopType: { $regex: search, $options: 'i' } },
      ];
    }

    const vendors = await Vendor.find(query)
      .select('-refreshToken') // Don't send sensitive tokens
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await Vendor.countDocuments(query);
    const vendorsWithSub = vendors.map(v => {
      const obj = v.toObject ? v.toObject() : { ...v };
      obj.subscriptionState = getVendorSubscriptionState(v);
      return obj;
    });

    res.status(200).json({
      success: true,
      data: vendorsWithSub,
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    logger.error(`Error in getAllVendors: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getVendorById = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.id).select('-refreshToken');
    
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' });
    const balance = vendorWallet ? (vendorWallet.balance || 0) : 0;
    const subscriptionState = getVendorSubscriptionState(vendor, balance);

    const vendorObj = vendor.toObject ? vendor.toObject() : vendor;
    vendorObj.walletBalance = balance;
    vendorObj.subscriptionState = subscriptionState;

    res.status(200).json({ success: true, data: vendorObj });
  } catch (error) {
    logger.error(`Error in getVendorById: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// Per-vendor override for how many cashback requests one customer may file
// at this specific shop per day — null clears the override, reverting to
// the platform-wide RewardConfig.dailyCashbackRequestsPerShop default.
export const updateVendorRequestLimit = async (req, res) => {
  try {
    const { dailyRequestLimitOverride } = req.body;

    let value = null;
    if (dailyRequestLimitOverride !== null && dailyRequestLimitOverride !== undefined && dailyRequestLimitOverride !== '') {
      value = Number(dailyRequestLimitOverride);
      if (!Number.isFinite(value) || value < 1) {
        return res.status(400).json({ success: false, message: 'Request limit override must be at least 1, or left blank to use the platform default' });
      }
    }

    const vendor = await Vendor.findByIdAndUpdate(
      req.params.id,
      { dailyRequestLimitOverride: value },
      { returnDocument: 'after', runValidators: true }
    );
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    res.status(200).json({ success: true, data: { dailyRequestLimitOverride: vendor.dailyRequestLimitOverride } });
  } catch (error) {
    logger.error(`Error in updateVendorRequestLimit: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

const REJECTION_CATEGORIES = ['Incomplete information', 'Invalid document', 'Document unclear', 'Business details mismatch', 'Location issue', 'Verification failed', 'Other'];

export const approveVendor = async (req, res) => {
  try {
    const { id } = req.params;
    let { cashbackRate } = req.body;

    const vendor = await Vendor.findById(id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }
    if (vendor.applicationStatus === 'DRAFT') {
      return res.status(400).json({ success: false, message: 'Vendor has not submitted an application yet.' });
    }

    if (cashbackRate !== undefined && cashbackRate !== null && cashbackRate !== '') {
      cashbackRate = Number(cashbackRate);
    } else {
      cashbackRate = vendor.cashbackRate ?? (await getMinRateFor(vendor.shopType));
    }

    const now = new Date();
    vendor.status = 'Verified';
    vendor.applicationStatus = 'APPROVED';
    vendor.cashbackRate = cashbackRate;
    vendor.verifiedAt = now;
    vendor.verifiedBy = req.user.id; // JWT payload is { id, role, zeebacId } — no _id

    const lastVersion = vendor.applicationHistory.length > 0
      ? vendor.applicationHistory[vendor.applicationHistory.length - 1].version
      : 0;
    vendor.applicationHistory.push({
      version: lastVersion || 1,
      action: 'APPROVED',
      actionAt: now,
      actionByRole: 'admin',
      actionByAdmin: req.user.id,
    });

    await vendor.save();

    // Free onboarding coins (cashback-only, never withdrawable). Never blocks approval.
    let welcomeCoins = 0;
    try {
      welcomeCoins = await grantVendorWelcomeCoins(vendor._id);
    } catch (coinErr) {
      logger.error(`[approveVendor] welcome coins failed for ${vendor._id}: ${coinErr.message}`);
    }

    // Send notification to vendor
    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'approval',
      title: '✅ Store Verified!',
      message: `Congratulations! Your store "${vendor.storeName}" is now live. Cashback rate: ${cashbackRate}%${welcomeCoins > 0 ? `. ${welcomeCoins} free Zeebac coins added to give customer cashback.` : ''}`,
      icon: 'store',
      referenceId: vendor._id,
      referenceType: 'vendor',
    });

    res.status(200).json({
      success: true,
      message: 'Vendor approved successfully',
      data: vendor,
    });
  } catch (error) {
    logger.error(`Error in approveVendor: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const rejectVendor = async (req, res) => {
  try {
    const { id } = req.params;
    const { reasonCategory, comment } = req.body;

    if (!reasonCategory || !REJECTION_CATEGORIES.includes(reasonCategory)) {
      return res.status(400).json({ success: false, message: `A valid rejection reason is required. Choose one of: ${REJECTION_CATEGORIES.join(', ')}` });
    }

    const vendor = await Vendor.findById(id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    const now = new Date();
    const combinedReason = comment ? `${reasonCategory} — ${comment}` : reasonCategory;

    vendor.status = 'Rejected';
    vendor.applicationStatus = 'REJECTED';
    vendor.rejectionCategory = reasonCategory;
    vendor.rejectionReason = combinedReason;
    vendor.rejectedAt = now;
    vendor.rejectedBy = req.user.id;

    const lastVersion = vendor.applicationHistory.length > 0
      ? vendor.applicationHistory[vendor.applicationHistory.length - 1].version
      : 0;
    vendor.applicationHistory.push({
      version: lastVersion || 1,
      action: 'REJECTED',
      actionAt: now,
      actionByRole: 'admin',
      actionByAdmin: req.user.id,
      rejectionCategory: reasonCategory,
      rejectionComment: comment || '',
    });

    await vendor.save();

    // Send notification to vendor
    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'approval',
      title: '❌ Application Rejected',
      message: `Your application was rejected. Reason: ${combinedReason}`,
      icon: 'cancel',
      referenceId: vendor._id,
      referenceType: 'vendor',
    });

    res.status(200).json({
      success: true,
      message: 'Vendor rejected',
      data: vendor,
    });
  } catch (error) {
    logger.error(`Error in rejectVendor: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const suspendVendor = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim();

    if (reason.length < 5) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a suspension reason (at least 5 characters).',
      });
    }

    const vendor = await Vendor.findById(id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }
    if (vendor.status === 'Suspended') {
      return res.status(400).json({ success: false, message: 'Vendor is already suspended' });
    }

    const before = vendor.status;
    vendor.preSuspensionStatus = before;
    vendor.status = 'Suspended';
    vendor.suspensionReason = reason;
    vendor.suspendedAt = new Date();
    vendor.suspendedBy = req.user.id;
    vendor.refreshToken = null;
    await vendor.save();

    await writeAudit(req, {
      action: 'VENDOR_SUSPENDED',
      entityType: 'Vendor',
      entityId: vendor._id,
      vendorId: vendor._id,
      before: { status: before },
      after: { status: vendor.status },
      meta: { reason, name: vendor.storeName || vendor.ownerName },
    });

    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'system',
      title: 'Store Suspended',
      message: `Your store "${vendor.storeName || vendor.ownerName}" has been suspended. Reason: ${reason}`,
      icon: 'block',
      referenceId: vendor._id,
      referenceType: 'vendor',
    });

    res.status(200).json({
      success: true,
      message: `${vendor.storeName || vendor.ownerName} has been suspended`,
      data: vendor,
    });
  } catch (error) {
    logger.error(`Error in suspendVendor: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const reactivateVendor = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim();

    const vendor = await Vendor.findById(id);
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }
    if (vendor.status !== 'Suspended') {
      return res.status(400).json({ success: false, message: 'Vendor is not suspended' });
    }

    const before = vendor.status;
    const nextStatus = resolveReactivatedVendorStatus(vendor);
    vendor.status = nextStatus;
    vendor.suspensionReason = null;
    vendor.suspendedAt = null;
    vendor.suspendedBy = null;
    vendor.preSuspensionStatus = null;
    await vendor.save();

    await writeAudit(req, {
      action: 'VENDOR_REACTIVATED',
      entityType: 'Vendor',
      entityId: vendor._id,
      vendorId: vendor._id,
      before: { status: before },
      after: { status: vendor.status },
      meta: { reason: reason || 'Account reactivated by admin', name: vendor.storeName || vendor.ownerName },
    });

    sendNotification({
      recipientId: vendor._id,
      recipientType: 'vendor',
      fcmTokens: vendor.fcmTokens || [],
      type: 'approval',
      title: 'Store Reactivated',
      message: `Your store "${vendor.storeName || vendor.ownerName}" has been reactivated. You can log in and resume operations.`,
      icon: 'check_circle',
      referenceId: vendor._id,
      referenceType: 'vendor',
    });

    res.status(200).json({
      success: true,
      message: `${vendor.storeName || vendor.ownerName} has been reactivated`,
      data: vendor,
    });
  } catch (error) {
    logger.error(`Error in reactivateVendor: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── User Management ───
export const getAllUsers = async (req, res) => {
  try {
    const { search, status, page = 1, limit = 20 } = req.query;

    const query = {};
    if (status && ['Active', 'Suspended', 'Banned'].includes(status)) {
      query.status = status;
    }
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { zeebacId: { $regex: search, $options: 'i' } },
      ];
    }

    const users = await User.find(query)
      .select('-refreshToken')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit, 10));

    const usersWithStats = await Promise.all(
      users.map(async (u) => {
        const [wallet, totalTx, orderStatsAgg, totalReviews] = await Promise.all([
          Wallet.findOne({ ownerId: u._id, ownerType: 'User' }).select('balance').lean(),
          WalletTransaction.countDocuments({ ownerId: u._id }),
          Order.aggregate([
            { $match: { customerId: u._id } },
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                deliveredOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'DELIVERED'] }, 1, 0] } },
                cancelledOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'CANCELLED'] }, 1, 0] } },
                totalOrderSpend: {
                  $sum: {
                    $cond: [{ $ne: ['$orderStatus', 'CANCELLED'] }, { $ifNull: ['$finalPayableAmount', 0] }, 0],
                  },
                },
                lastOrderAt: { $max: '$createdAt' },
              },
            },
          ]),
          Review.countDocuments({ customerId: u._id }),
        ]);

        const ordStats = orderStatsAgg[0] || {};
        return {
          ...u.toObject(),
          walletBalance: wallet?.balance || 0,
          totalTransactions: totalTx,
          totalOrders: ordStats.totalOrders || 0,
          deliveredOrders: ordStats.deliveredOrders || 0,
          cancelledOrders: ordStats.cancelledOrders || 0,
          totalOrderSpend: Math.round((ordStats.totalOrderSpend || 0) * 100) / 100,
          lastOrderAt: ordStats.lastOrderAt || null,
          totalReviews: totalReviews || 0,
        };
      })
    );

    const total = await User.countDocuments(query);

    res.status(200).json({
      success: true,
      data: usersWithStats,
      meta: {
        total,
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error(`Error in getAllUsers: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getAdminUserById = async (req, res) => {
  try {
    const { id } = req.params;
    const isObjId = mongoose.Types.ObjectId.isValid(id);
    const user = await User.findOne(isObjId ? { $or: [{ _id: id }, { zeebacId: id }] } : { zeebacId: id })
      .select('-refreshToken')
      .populate('referredBy', 'name phone zeebacId');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const phoneTen = user.phone ? String(user.phone).replace(/\D/g, '').slice(-10) : '';
    const orderOr = [{ customerId: user._id }];
    if (user.phone) orderOr.push({ customerPhone: user.phone });
    if (phoneTen) {
      orderOr.push({ customerPhone: phoneTen });
      orderOr.push({ customerPhone: `+91${phoneTen}` });
    }

    const [wallet, walletTransactions, rawOrders, storeReviews, inStoreTransactions] = await Promise.all([
      Wallet.findOne({ ownerId: user._id, ownerType: 'User' }).lean(),
      WalletTransaction.find({ ownerId: user._id }).sort({ createdAt: -1 }).limit(30).lean(),
      Order.find({ $or: orderOr })
        .populate('vendorId', 'storeName zeebacId city')
        .populate('items.productId', 'image images sku unit')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      Review.find({ customerId: user._id })
        .populate('vendorId', 'storeName zeebacId city')
        .sort({ createdAt: -1 })
        .lean(),
      Transaction.find({ customerId: user._id }).sort({ createdAt: -1 }).limit(30).lean(),
    ]);

    const orders = rawOrders.map((ord) => ({
      ...ord,
      items: Array.isArray(ord.items) ? enrichOrderItems(ord.items) : [],
    }));

    const deliveredOrders = orders.filter((o) => o.orderStatus === 'DELIVERED');
    const cancelledOrders = orders.filter((o) => o.orderStatus === 'CANCELLED');
    const processingOrders = orders.filter((o) => !['DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'].includes(o.orderStatus));
    const nonCancelled = orders.filter((o) => o.orderStatus !== 'CANCELLED');
    const totalOrderSpend = Math.round(nonCancelled.reduce((s, o) => s + Number(o.finalPayableAmount ?? o.totalAmount ?? 0), 0) * 100) / 100;
    const totalCashbackEarned = Math.round(
      deliveredOrders.reduce((s, o) => s + Number(o.cashbackIssued ?? o.totalCashbackPoints ?? 0), 0) * 100
    ) / 100;
    const totalPointsRedeemed = Math.round(
      nonCancelled.reduce((s, o) => s + Number(o.pointsRedeemed || 0), 0) * 100
    ) / 100;
    const latePenalties = orders.filter((o) => o.lateCancellationPenalty?.applied);
    const latePenaltyAmount = Math.round(
      latePenalties.reduce((s, o) => s + Number(o.lateCancellationPenalty?.fromPoints ?? o.lateCancellationPenalty?.amount ?? 0), 0) * 100
    ) / 100;

    // Collect order-level ratings (store + rider) alongside standalone store Reviews
    const orderRatings = [];
    orders.forEach((ord) => {
      if (ord.vendorFeedback?.rating) {
        orderRatings.push({
          _id: `ord_vendor_${ord._id}`,
          source: 'ORDER_VENDOR',
          orderId: ord.orderId,
          targetName: ord.storeName || ord.vendorId?.storeName || 'Store',
          targetSub: ord.vendorZeebacId || ord.vendorId?.zeebacId || '',
          rating: ord.vendorFeedback.rating,
          comment: ord.vendorFeedback.comment || '',
          tags: ord.vendorFeedback.tags || [],
          ratedAt: ord.vendorFeedback.ratedAt || ord.updatedAt,
        });
      }
      if (ord.riderFeedback?.rating) {
        orderRatings.push({
          _id: `ord_rider_${ord._id}`,
          source: 'ORDER_RIDER',
          orderId: ord.orderId,
          targetName: ord.riderDetails?.name || 'Delivery Rider',
          targetSub: ord.riderDetails?.vehicleNo || ord.riderDetails?.phone || '',
          rating: ord.riderFeedback.rating,
          comment: ord.riderFeedback.comment || '',
          tags: ord.riderFeedback.tags || [],
          ratedAt: ord.riderFeedback.ratedAt || ord.updatedAt,
        });
      }
    });

    const allRatings = [
      ...storeReviews.map((r) => Number(r.rating || 0)),
      ...orderRatings.map((r) => Number(r.rating || 0)),
    ].filter((n) => n > 0);
    const avgRatingGiven = allRatings.length
      ? Math.round((allRatings.reduce((a, b) => a + b, 0) / allRatings.length) * 10) / 10
      : null;

    const flaggedTransactionsCount = inStoreTransactions.filter((t) => t.status === 'Flagged').length;

    const behaviorStats = {
      totalOrders: orders.length,
      processingOrders: processingOrders.length,
      deliveredOrders: deliveredOrders.length,
      cancelledOrders: cancelledOrders.length,
      cancellationRate: orders.length > 0 ? Math.round((cancelledOrders.length / orders.length) * 100) : 0,
      totalOrderSpend,
      avgOrderValue: nonCancelled.length > 0 ? Math.round((totalOrderSpend / nonCancelled.length) * 100) / 100 : 0,
      totalCashbackEarned,
      totalPointsRedeemed,
      walletBalance: wallet?.balance || 0,
      latePenaltiesCount: latePenalties.length,
      latePenaltyAmount,
      totalStoreReviews: storeReviews.length,
      totalOrderRatings: orderRatings.length,
      avgRatingGiven,
      totalInStoreTransactions: inStoreTransactions.length,
      flaggedTransactionsCount,
    };

    res.status(200).json({
      success: true,
      data: {
        user,
        wallet: wallet || { balance: 0 },
        behaviorStats,
        orders,
        storeReviews,
        orderRatings,
        walletTransactions,
        inStoreTransactions,
      },
    });
  } catch (error) {
    logger.error(`Error in getAdminUserById: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const suspendUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason = '' } = req.body || {};

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const previousStatus = user.status;
    user.status = 'Suspended';
    user.statusReason = String(reason || '').trim();
    user.statusUpdatedAt = new Date();
    user.refreshToken = null;
    await user.save();
    await writeAudit(req, {
      action: 'USER_SUSPENDED',
      entityType: 'User',
      entityId: user._id,
      before: { status: previousStatus },
      after: { status: user.status },
      meta: { reason: user.statusReason || req.body?.reason || '', name: user.name, ...(req.auditMeta || {}) },
    });

    res.status(200).json({
      success: true,
      message: 'User deactivated (suspended) successfully',
      data: user,
    });
  } catch (error) {
    logger.error(`Error in suspendUser: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const blockUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason = '' } = req.body || {};

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const previousStatus = user.status;
    user.status = 'Banned';
    user.statusReason = String(reason || '').trim();
    user.statusUpdatedAt = new Date();
    user.refreshToken = null;
    await user.save();
    await writeAudit(req, {
      action: 'USER_BANNED',
      entityType: 'User',
      entityId: user._id,
      before: { status: previousStatus },
      after: { status: user.status },
      meta: { reason: user.statusReason || req.body?.reason || '', name: user.name, ...(req.auditMeta || {}) },
    });

    res.status(200).json({
      success: true,
      message: 'User blocked successfully',
      data: user,
    });
  } catch (error) {
    logger.error(`Error in blockUser: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const unsuspendUser = async (req, res) => {
  try {
    const { id } = req.params;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const previousStatus = user.status;
    user.status = 'Active';
    user.statusReason = '';
    user.statusUpdatedAt = new Date();
    await user.save();
    await writeAudit(req, {
      action: 'USER_REACTIVATED',
      entityType: 'User',
      entityId: user._id,
      before: { status: previousStatus },
      after: { status: user.status },
      meta: { reason: user.statusReason || req.body?.reason || '', name: user.name, ...(req.auditMeta || {}) },
    });

    res.status(200).json({
      success: true,
      message: 'User activated successfully',
      data: user,
    });
  } catch (error) {
    logger.error(`Error in unsuspendUser: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const ratedProductIds = await ProductReview.distinct('productId', { customerId: user._id });

    await Promise.all([
      Wallet.deleteMany({ ownerId: user._id, ownerType: 'User' }),
      WalletTransaction.deleteMany({ ownerId: user._id }),
      Review.deleteMany({ customerId: user._id }),
      ProductReview.deleteMany({ customerId: user._id }),
      User.deleteOne({ _id: user._id }),
    ]);
    await Promise.all(ratedProductIds.map(refreshProductRating));

    res.status(200).json({
      success: true,
      message: 'User deleted permanently',
    });
  } catch (error) {
    logger.error(`Error in deleteUser: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Cashback Rules CRUD ───

export const getCashbackRules = async (req, res) => {
  try {
    const rules = await CashbackRule.find().sort({ priority: -1, createdAt: -1 });
    res.status(200).json({ success: true, data: rules });
  } catch (error) {
    logger.error(`Error in getCashbackRules: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const createCashbackRule = async (req, res) => {
  try {
    const { shopType, minCashback, maxCashback, priority } = req.body;
    const rule = await CashbackRule.create({
      shopType,
      minCashback: Number(minCashback),
      maxCashback: maxCashback ? Number(maxCashback) : undefined,
      priority: priority ? Number(priority) : 0,
      createdBy: req.user?._id || req.user?.id,
    });
    res.status(201).json({ success: true, data: rule, message: 'Rule created' });
  } catch (error) {
    logger.error(`Error in createCashbackRule: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const updateCashbackRule = async (req, res) => {
  try {
    const rule = await CashbackRule.findByIdAndUpdate(
      req.params.id, req.body, { returnDocument: 'after', runValidators: true }
    );
    if (!rule) return res.status(404).json({ success: false, message: 'Rule not found' });
    res.status(200).json({ success: true, data: rule, message: 'Rule updated' });
  } catch (error) {
    logger.error(`Error in updateCashbackRule: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const deleteCashbackRule = async (req, res) => {
  try {
    const rule = await CashbackRule.findByIdAndDelete(req.params.id);
    if (!rule) return res.status(404).json({ success: false, message: 'Rule not found' });
    res.status(200).json({ success: true, message: 'Rule deleted' });
  } catch (error) {
    logger.error(`Error in deleteCashbackRule: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Transactions (Phase B) ───
export const getAllTransactions = async (req, res) => {
  try {
    const { page = 1, limit = 20, status = '', search = '', sortBy = 'newest' } = req.query;

    let query = {};

    if (status && status !== 'All') {
      query.status = status;
    }

    if (search) {
      query.$or = [
        { customerName: { $regex: search, $options: 'i' } },
        { vendorName:   { $regex: search, $options: 'i' } },
        { transactionId: { $regex: search, $options: 'i' } },
      ];
    }

    let sortOption = { createdAt: -1 }; // newest by default
    if (sortBy === 'amount_high') {
      sortOption = { amount: -1 };
    } else if (sortBy === 'amount_low') {
      sortOption = { amount: 1 };
    }

    const transactions = await Transaction.find(query)
      .sort(sortOption)
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await Transaction.countDocuments(query);

    res.status(200).json({
      success: true,
      data: transactions,
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error(`Error in getAllTransactions: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Analytics (Phase C) ───

export const getRevenueAnalytics = async (req, res) => {
  try {
    // Last 7 days including today, by India date
    const dayMs = 24 * 60 * 60 * 1000;
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istToday = Math.floor((Date.now() + istOffset) / dayMs) * dayMs;
    const istStart = istToday - 6 * dayMs;

    const sales = await Transaction.aggregate([
      ...platformSalesPipeline(),
      { $match: { txDate: { $gte: new Date(istStart - istOffset) } } },
      { $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$txDate", timezone: "+05:30" } },
        totalAmount: { $sum: "$amount" }
      }},
    ]);

    // Fill missing days with 0
    const labels = [];
    const amounts = [];
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    for (let i = 0; i < 7; i++) {
      const d = new Date(istStart + i * dayMs);
      const dateString = d.toISOString().split('T')[0];
      labels.push(days[d.getUTCDay()]);
      amounts.push(r2money(sales.find((t) => t._id === dateString)?.totalAmount));
    }

    res.status(200).json({ success: true, data: { labels, amounts } });
  } catch (error) {
    logger.error(`Error in getRevenueAnalytics: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getUserAnalytics = async (req, res) => {
  try {
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);
    sixMonthsAgo.setHours(0, 0, 0, 0);

    const users = await User.aggregate([
      { $match: { createdAt: { $gte: sixMonthsAgo } } },
      { $group: {
        _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
        count: { $sum: 1 }
      }},
      { $sort: { _id: 1 } }
    ]);

    // Fill missing months
    const labels = [];
    const counts = [];
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    
    for (let i = 0; i < 6; i++) {
      const d = new Date(sixMonthsAgo);
      d.setMonth(d.getMonth() + i);
      const monthStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const monthName = monthNames[d.getMonth()];
      
      const found = users.find(u => u._id === monthStr);
      labels.push(monthName);
      counts.push(found ? found.count : 0);
    }

    res.status(200).json({ success: true, data: { labels, counts } });
  } catch (error) {
    logger.error(`Error in getUserAnalytics: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getTopVendors = async (req, res) => {
  try {
    const topVendors = await Transaction.aggregate([
      { $group: {
        _id: "$vendorId",
        totalAmount: { $sum: "$amount" },
        txnCount: { $sum: 1 }
      }},
      { $sort: { totalAmount: -1 } },
      { $limit: 5 },
      // Join with Vendor collection to get the real, current storeName
      {
        $lookup: {
          from: 'vendors',
          localField: '_id',
          foreignField: '_id',
          as: 'vendorInfo'
        }
      },
      {
        $addFields: {
          vendorName: {
            $ifNull: [
              { $arrayElemAt: ['$vendorInfo.storeName', 0] },
              'Unknown Vendor'
            ]
          }
        }
      },
      { $project: { vendorInfo: 0 } } // remove the raw lookup array
    ]);

    res.status(200).json({ success: true, data: topVendors });
  } catch (error) {
    logger.error(`Error in getTopVendors: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getVendorCategoryBreakdown = async (req, res) => {
  try {
    const categories = await Vendor.aggregate([
      { $group: {
        _id: "$category",
        count: { $sum: 1 }
      }},
      { $sort: { count: -1 } }
    ]);
    
    const totalVendors = await Vendor.countDocuments();
    
    const formatted = categories.map(cat => ({
      name: cat._id || 'Uncategorized',
      count: cat.count,
      percentage: totalVendors ? Math.round((cat.count / totalVendors) * 100) : 0
    }));

    res.status(200).json({ success: true, data: formatted });
  } catch (error) {
    logger.error(`Error in getVendorCategoryBreakdown: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Wallet Monitor (Phase E) ───

export const getWalletStats = async (req, res) => {
  try {
    // "Float" on its own mixed real money with cashback coins and printed the
    // sum with a rupee sign, so the headline number was not an amount of money.
    // Split the same way the vendor wallet already shows it:
    //   money  = cashEarnings + purchasedPoints  (withdrawable)
    //   coins  = earnedCoins + welcomeCoins      (cashback only, never money)
    // Wallets not yet migrated to buckets (bucketsVersion 0) have no split to
    // report, so they are surfaced separately instead of being guessed at.
    const floatResult = await Wallet.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: '$balance' },
          cashEarnings: { $sum: { $ifNull: ['$cashEarnings', 0] } },
          purchasedPoints: { $sum: { $ifNull: ['$purchasedPoints', 0] } },
          earnedCoins: { $sum: { $ifNull: ['$earnedCoins', 0] } },
          welcomeCoins: { $sum: { $ifNull: ['$welcomeCoins', 0] } },
          unmigratedBalance: {
            $sum: { $cond: [{ $gte: [{ $ifNull: ['$bucketsVersion', 0] }, 1] }, 0, { $ifNull: ['$balance', 0] }] },
          },
          unmigratedWallets: {
            $sum: { $cond: [{ $gte: [{ $ifNull: ['$bucketsVersion', 0] }, 1] }, 0, 1] },
          },
        },
      },
    ]);
    const f = floatResult[0] || {};
    const totalFloat = r2money(f.total || 0);
    const cashEarnings = r2money(f.cashEarnings);
    const purchasedPoints = r2money(f.purchasedPoints);
    const earnedCoins = r2money(f.earnedCoins);
    const welcomeCoins = r2money(f.welcomeCoins);
    const totalRealMoney = r2money(cashEarnings + purchasedPoints);
    const totalCoins = r2money(earnedCoins + welcomeCoins);
    const unmigratedBalance = r2money(f.unmigratedBalance);
    const unmigratedWallets = f.unmigratedWallets || 0;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const creditsResult = await WalletTransaction.aggregate([
      { $match: { type: 'credit', timestamp: { $gte: today } } },
      { $group: { _id: null, total: { $sum: "$amount" } } }
    ]);
    const todaysCredits = creditsResult[0]?.total || 0;

    const debitsResult = await WalletTransaction.aggregate([
      { $match: { type: 'debit', timestamp: { $gte: today } } },
      { $group: { _id: null, total: { $sum: "$amount" } } }
    ]);
    const todaysDebits = debitsResult[0]?.total || 0;

    const pendingUserResult = await WalletTransaction.aggregate([
      { $match: { category: 'cashout', status: 'Pending', ownerType: 'User' } },
      { $group: { _id: null, total: { $sum: "$amount" } } }
    ]);
    const pendingVendorResult = await mongoose.model('WithdrawalRequest').aggregate([
      { $match: { status: 'Pending' } },
      { $group: { _id: null, total: { $sum: "$amount" } } }
    ]);
    const pendingPayouts = (pendingUserResult[0]?.total || 0) + (pendingVendorResult[0]?.total || 0);

    res.status(200).json({
      success: true,
      data: {
        totalFloat,
        todaysCredits,
        todaysDebits,
        pendingPayouts,
        // Real money the platform is holding, and what of it is withdrawable.
        totalRealMoney,
        cashEarnings,
        purchasedPoints,
        // Cashback coins. A liability in coins, not rupees — never shown with ₹.
        totalCoins,
        earnedCoins,
        welcomeCoins,
        // Legacy wallets with no bucket split yet.
        unmigratedBalance,
        unmigratedWallets,
      }
    });
  } catch (error) {
    logger.error(`Error in getWalletStats: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getAllWalletTransactions = async (req, res) => {
  try {
    const { page = 1, limit = 20, type = 'All', search = '', sortBy = 'newest' } = req.query;

    let query = {};
    if (type !== 'All') {
      query.type = type.toLowerCase();
    }

    if (search) {
      query.$or = [
        { description: { $regex: search, $options: 'i' } },
        { vendorName: { $regex: search, $options: 'i' } }
      ];
    }

    let sortOption = { timestamp: -1 };
    if (sortBy === 'amount_high') sortOption = { amount: -1 };
    if (sortBy === 'amount_low') sortOption = { amount: 1 };

    const txns = await WalletTransaction.find(query)
      .populate('ownerId', 'name storeName')
      .sort(sortOption)
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await WalletTransaction.countDocuments(query);

    res.status(200).json({
      success: true,
      data: txns,
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    logger.error(`Error in getAllWalletTransactions: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Fraud Detection: see controllers/fraud.controller.js ───

// ─── Peak Activity Hours Heatmap ───
export const getPeakActivityHours = async (req, res) => {
  try {
    // Aggregate transactions by day of week (1=Sun..7=Sat) and hour
    const results = await Transaction.aggregate([
      {
        $group: {
          _id: {
            dayOfWeek: { $dayOfWeek: '$createdAt' }, // 1=Sun, 2=Mon...7=Sat
            hour: { $hour: '$createdAt' }
          },
          count: { $sum: 1 }
        }
      }
    ]);

    // Build a 4 (slots) x 7 (days) matrix with 0s
    // Slots: Morning(6-12), Afternoon(12-18), Evening(18-24), Night(0-6)
    // Days: Mon(2), Tue(3), Wed(4), Thu(5), Fri(6), Sat(7), Sun(1)
    const dayOrder = [2, 3, 4, 5, 6, 7, 1]; // Mon to Sun
    const matrix = Array.from({ length: 4 }, () => Array(7).fill(0));

    results.forEach(({ _id, count }) => {
      const { dayOfWeek, hour } = _id;
      const dayIndex = dayOrder.indexOf(dayOfWeek);
      if (dayIndex === -1) return;

      let slotIndex;
      if (hour >= 6 && hour < 12) slotIndex = 0;       // Morning
      else if (hour >= 12 && hour < 18) slotIndex = 1; // Afternoon
      else if (hour >= 18 && hour < 24) slotIndex = 2; // Evening
      else slotIndex = 3;                               // Night (0-6)

      matrix[slotIndex][dayIndex] += count;
    });

    // Normalize values from 0-4 for heatmap intensity
    const allValues = matrix.flat();
    const maxVal = Math.max(...allValues, 1); // avoid divide by zero

    const normalizedMatrix = matrix.map(row =>
      row.map(val => Math.round((val / maxVal) * 4))
    );

    res.status(200).json({ success: true, data: normalizedMatrix });
  } catch (error) {
    logger.error(`Error in getPeakActivityHours: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Rewards & Offers Management ───
export const getRewardConfig = async (req, res) => {
  try {
    let config = await RewardConfig.findOne();
    if (!config) {
      config = await RewardConfig.create({});
    }
    res.status(200).json({ success: true, data: config });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const updateRewardConfig = async (req, res) => {
  try {
    let config = await RewardConfig.findOne();
    if (!config) {
      config = new RewardConfig();
    }
    const {
      milestoneInterval, minScratchReward, maxScratchReward, isActive,
      referralReward, userMinWithdrawalAmount, userMaxWithdrawalAmount, userWithdrawalCommissionPercent,
      vendorWithdrawalCommissionPercent, withdrawalFixedFee, withdrawalGstPercent, enableWithdrawalGst,
      independentStoreMonthlyPrice, independentStoreYearlyPrice,
      brandMonthlyPrice, brandYearlyPrice,
      customerWalletPayCommissionPercent, customerWalletPayFixedFee,
      vendorPaymentCommissionPercent,
      dailyCashbackRequestsPerShop,
    } = req.body;

    if (withdrawalFixedFee !== undefined) config.withdrawalFixedFee = Number(withdrawalFixedFee);
    if (req.body.vendorWelcomeCoins !== undefined) config.vendorWelcomeCoins = Math.max(0, Number(req.body.vendorWelcomeCoins) || 0);
    const gateChanged = req.body.deactivateStoreOnZeroCoins !== undefined
      && Boolean(req.body.deactivateStoreOnZeroCoins) !== Boolean(config.deactivateStoreOnZeroCoins);
    if (req.body.deactivateStoreOnZeroCoins !== undefined) config.deactivateStoreOnZeroCoins = Boolean(req.body.deactivateStoreOnZeroCoins);

    // ── Returns ──
    // returnPickupFee is what a customer pays to have a return collected from
    // home; returning it to the store is always free. Charged separately from the
    // order's own delivery charge, and frozen onto each request when it is raised
    // so changing it here never alters a return already in flight.
    if (req.body.enableReturns !== undefined) config.enableReturns = Boolean(req.body.enableReturns);
    if (req.body.returnPickupFee !== undefined) {
      config.returnPickupFee = Math.max(0, Number(req.body.returnPickupFee) || 0);
    }
    if (req.body.defaultReturnWindowDays !== undefined) {
      config.defaultReturnWindowDays = Math.min(90, Math.max(0, Number(req.body.defaultReturnWindowDays) || 0));
    }
    if (req.body.riderReturnEarning !== undefined) {
      config.riderReturnEarning = Math.max(0, Number(req.body.riderReturnEarning) || 0);
    }
    // What admin pays a rider who made the trip and found the item did not match
    // the customer's photos. The customer is charged nothing for such a pickup,
    // but the rider still rode out, so admin covers it. Configurable here rather
    // than hardcoded anywhere in the return flow.
    if (req.body.failedReturnRiderPayment !== undefined) {
      config.failedReturnRiderPayment = Math.max(0, Number(req.body.failedReturnRiderPayment) || 0);
    }
    if (req.body.refundDeliveryChargeOnReturn !== undefined) {
      config.refundDeliveryChargeOnReturn = Boolean(req.body.refundDeliveryChargeOnReturn);
    }

    if (milestoneInterval !== undefined) config.milestoneInterval = Number(milestoneInterval);
    if (minScratchReward !== undefined) config.minScratchReward = Number(minScratchReward);
    if (maxScratchReward !== undefined) config.maxScratchReward = Number(maxScratchReward);
    if (referralReward !== undefined) config.referralReward = Number(referralReward);
    // Refer & earn settings (admin Referrals page). Amounts never below zero.
    if (req.body.referralEnabled !== undefined) config.referralEnabled = Boolean(req.body.referralEnabled);
    if (req.body.refereeReward !== undefined) config.refereeReward = Math.max(0, Number(req.body.refereeReward) || 0);
    if (req.body.referralMinOrderAmount !== undefined) config.referralMinOrderAmount = Math.max(0, Number(req.body.referralMinOrderAmount) || 0);
    if (req.body.referralMaxPerReferrer !== undefined) config.referralMaxPerReferrer = Math.max(0, Math.floor(Number(req.body.referralMaxPerReferrer) || 0));
    if (userMinWithdrawalAmount !== undefined) config.userMinWithdrawalAmount = Number(userMinWithdrawalAmount);
    if (userMaxWithdrawalAmount !== undefined) config.userMaxWithdrawalAmount = Number(userMaxWithdrawalAmount);
    if (userWithdrawalCommissionPercent !== undefined) config.userWithdrawalCommissionPercent = Number(userWithdrawalCommissionPercent);
    if (vendorWithdrawalCommissionPercent !== undefined) config.vendorWithdrawalCommissionPercent = Number(vendorWithdrawalCommissionPercent);
    if (vendorPaymentCommissionPercent !== undefined) config.vendorPaymentCommissionPercent = Number(vendorPaymentCommissionPercent);
    if (withdrawalGstPercent !== undefined) config.withdrawalGstPercent = Number(withdrawalGstPercent);
    if (enableWithdrawalGst !== undefined) config.enableWithdrawalGst = Boolean(enableWithdrawalGst);
    if (req.body.orderGstTaxPercent !== undefined) config.orderGstTaxPercent = Number(req.body.orderGstTaxPercent);
    if (req.body.enableOrderTax !== undefined) config.enableOrderTax = Boolean(req.body.enableOrderTax);
    if (customerWalletPayCommissionPercent !== undefined) config.customerWalletPayCommissionPercent = Number(customerWalletPayCommissionPercent);
    if (customerWalletPayFixedFee !== undefined) config.customerWalletPayFixedFee = Number(customerWalletPayFixedFee);
    if (independentStoreMonthlyPrice !== undefined) config.independentStoreMonthlyPrice = Number(independentStoreMonthlyPrice);
    else if (req.body.vendorMonthlySubPriceIndependent !== undefined) config.independentStoreMonthlyPrice = Number(req.body.vendorMonthlySubPriceIndependent);

    if (independentStoreYearlyPrice !== undefined) config.independentStoreYearlyPrice = Number(independentStoreYearlyPrice);
    else if (req.body.vendorYearlySubPriceIndependent !== undefined) config.independentStoreYearlyPrice = Number(req.body.vendorYearlySubPriceIndependent);

    if (brandMonthlyPrice !== undefined) config.brandMonthlyPrice = Number(brandMonthlyPrice);
    else if (req.body.vendorMonthlySubPriceBrand !== undefined) config.brandMonthlyPrice = Number(req.body.vendorMonthlySubPriceBrand);

    if (brandYearlyPrice !== undefined) config.brandYearlyPrice = Number(brandYearlyPrice);
    else if (req.body.vendorYearlySubPriceBrand !== undefined) config.brandYearlyPrice = Number(req.body.vendorYearlySubPriceBrand);
    if (dailyCashbackRequestsPerShop !== undefined) {
      if (dailyCashbackRequestsPerShop === null || dailyCashbackRequestsPerShop === '' || dailyCashbackRequestsPerShop === 'null') {
        config.dailyCashbackRequestsPerShop = null;
      } else {
        const parsed = Number(dailyCashbackRequestsPerShop);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return res.status(400).json({ success: false, message: 'Daily cashback requests per shop must be at least 1, or left blank for unlimited' });
        }
        config.dailyCashbackRequestsPerShop = parsed;
      }
    }
    if (isActive !== undefined) config.isActive = isActive;
    
    await config.save();
    setZeroCoinGate(config.deactivateStoreOnZeroCoins);
    if (gateChanged && config.deactivateStoreOnZeroCoins) {
      // Make sure every store's coin balance is current before hiding anyone (background, non-blocking)
      (async () => {
        const vendors = await Vendor.find({}).select('_id').lean();
        for (const v of vendors) await syncVendorCoinBalance({ vendorId: v._id });
        logger.info(`[RewardConfig] Zero-coin store deactivation enabled; synced coin balance for ${vendors.length} vendor(s)`);
      })().catch((e) => logger.error(`[RewardConfig] vendor coin sync failed: ${e.message}`));
    }
    res.status(200).json({ success: true, data: config });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getPartnerOffers = async (req, res) => {
  try {
    const offers = await PartnerOffer.find().sort({ createdAt: -1 });
    res.status(200).json({ success: true, data: offers });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const createPartnerOffer = async (req, res) => {
  try {
    const offer = await PartnerOffer.create(req.body);
    res.status(201).json({ success: true, data: offer });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const updatePartnerOffer = async (req, res) => {
  try {
    const offer = await PartnerOffer.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after' });
    if (!offer) return res.status(404).json({ success: false, message: 'Offer not found' });
    res.status(200).json({ success: true, data: offer });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const deletePartnerOffer = async (req, res) => {
  try {
    const offer = await PartnerOffer.findByIdAndDelete(req.params.id);
    if (!offer) return res.status(404).json({ success: false, message: 'Offer not found' });
    res.status(200).json({ success: true, message: 'Offer deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Payouts & Withdrawals Management ───
export const getPendingPayouts = async (req, res) => {
  try {
    // 1. Get User Withdrawals (from WalletTransaction where category='cashout' and status='Pending')
    const userWithdrawals = await WalletTransaction.find({
      category: 'cashout',
      status: 'Pending',
      ownerType: 'User'
    }).populate('ownerId', 'name phone email bankDetails').sort({ createdAt: -1 });

    // 2. Get Vendor Withdrawals (from WithdrawalRequest where status='Pending')
    // and populate the vendor details
    const vendorWithdrawals = await mongoose.model('WithdrawalRequest').find({
      status: 'Pending'
    }).populate('vendorId', 'storeName ownerName phone bankDetails zeebacId').sort({ createdAt: -1 });

    const normalizedUsers = userWithdrawals.map((tx) => {
      const doc = tx.toObject();
      const fixedFee = doc.withdrawalFee !== undefined ? doc.withdrawalFee : 5;
      const platFee = doc.platformFee || Math.round((doc.amount * 0.02) * 100) / 100;
      const fee = doc.feeAmount || Math.round((fixedFee + platFee) * 100) / 100;
      const baseFee = Math.round((fee / 1.18) * 100) / 100;
      const gst = doc.gstAmount || Math.round((fee - baseFee) * 100) / 100;
      const net = doc.netPayout || Math.max(0, Math.round((doc.amount - fee) * 100) / 100);
      return {
        ...doc,
        withdrawalFee: fixedFee,
        feeAmount: fee,
        platformFee: platFee,
        baseFee,
        gstAmount: gst,
        netPayout: net,
      };
    });

    const normalizedVendors = vendorWithdrawals.map((w) => {
      const doc = w.toObject();
      const fixedFee = doc.withdrawalFee !== undefined ? doc.withdrawalFee : 5;
      const platFee = doc.platformFee || Math.round((doc.amount * 0.02) * 100) / 100;
      const fee = doc.feeAmount || Math.round((fixedFee + platFee) * 100) / 100;
      const baseFee = Math.round((fee / 1.18) * 100) / 100;
      const gst = doc.gstAmount || Math.round((fee - baseFee) * 100) / 100;
      const net = doc.netPayout || Math.max(0, Math.round((doc.amount - fee) * 100) / 100);
      return {
        ...doc,
        withdrawalFee: fixedFee,
        feeAmount: fee,
        platformFee: platFee,
        baseFee,
        gstAmount: gst,
        netPayout: net,
      };
    });

    res.status(200).json({
      success: true,
      data: {
        users: normalizedUsers,
        vendors: normalizedVendors
      }
    });
  } catch (error) {
    logger.error(`Error in getPendingPayouts: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const processPayout = async (req, res) => {
  try {
    const { id } = req.params;
    const { type, action, remarks, transactionId } = req.body; // type: 'User' or 'Vendor', action: 'Approve' or 'Reject'

    if (action === 'Approve' && !transactionId) {
      return res.status(400).json({ success: false, message: 'Transaction ID (UTR) is required for approval' });
    }

    if (type === 'User') {
      if (action === 'Approve') {
        // Atomically claim the transition — the status-in-filter guarantees
        // only one concurrent Approve/Reject click can ever win it.
        const tx = await WalletTransaction.findOneAndUpdate(
          { _id: id, status: 'Pending' },
          {
            $set: {
              status: 'Success',
              description: remarks ? `Withdrawal Approved: ${remarks}` : 'Bank Withdrawal Approved',
              adminTransactionId: transactionId,
            },
          },
          { new: true }
        ).populate('ownerId');
        if (!tx) {
          return res.status(400).json({ success: false, message: 'Invalid or already processed request' });
        }

        // Notify user
        sendNotification({
          recipientId: tx.ownerId._id,
          recipientType: 'customer',
          fcmTokens: tx.ownerId.fcmTokens || [],
          type: 'system',
          title: '💸 Withdrawal Approved!',
          message: `₹${tx.amount} has been transferred to your bank account. UTR: ${transactionId}`,
          icon: 'account_balance',
        });
      } else if (action === 'Reject') {
        const session = await mongoose.startSession();
        let tx;
        try {
          await session.withTransaction(async () => {
            tx = await WalletTransaction.findOneAndUpdate(
              { _id: id, status: 'Pending' },
              {
                $set: {
                  status: 'Failed',
                  description: remarks ? `Withdrawal Rejected: ${remarks}` : 'Bank Withdrawal Rejected',
                },
              },
              { new: true, session }
            ).populate('ownerId');
            if (!tx) {
              throw new Error('ALREADY_PROCESSED');
            }

            // Atomic refund + ledger entry (existing wallet service)
            await creditWallet({
              session,
              ownerId: tx.ownerId._id,
              ownerType: 'User',
              ownerZeebacId: tx.ownerId.zeebacId,
              amount: tx.amount,
              category: 'refund',
              description: `Withdrawal request for ₹${tx.amount} rejected and refunded to wallet`,
              referenceId: tx._id,
              referenceType: 'Cashout',
            });
          });
        } catch (txErr) {
          if (txErr.message === 'ALREADY_PROCESSED') {
            return res.status(400).json({ success: false, message: 'Invalid or already processed request' });
          }
          throw txErr;
        } finally {
          await session.endSession();
        }

        // Notify user
        sendNotification({
          recipientId: tx.ownerId._id,
          recipientType: 'customer',
          fcmTokens: tx.ownerId.fcmTokens || [],
          type: 'system',
          title: '❌ Withdrawal Rejected',
          message: remarks ? `Reason: ${remarks}` : `Your withdrawal for ₹${tx.amount} was rejected, the amount has been refunded to your wallet.`,
          icon: 'error',
        });
      }
      return res.status(200).json({ success: true, message: `User withdrawal ${action}ed` });
    }

    if (type === 'Vendor') {
      const WithdrawalRequest = mongoose.model('WithdrawalRequest');

      if (action === 'Approve') {
        // Atomically claim the transition — same reasoning as the User branch.
        const reqDoc = await WithdrawalRequest.findOneAndUpdate(
          { _id: id, status: 'Pending' },
          {
            $set: {
              status: 'Approved',
              adminRemarks: remarks || '',
              adminTransactionId: transactionId,
            },
          },
          { new: true }
        ).populate('vendorId');
        if (!reqDoc) {
          return res.status(400).json({ success: false, message: 'Invalid or already processed request' });
        }

        const destBank = reqDoc.bankDetailsSnapshot?.bankName || reqDoc.vendorId?.bankDetails?.bankName || 'Bank';
        const rawAcc = reqDoc.bankDetailsSnapshot?.accountNumber || reqDoc.vendorId?.bankDetails?.accountNumber || '';
        const maskedAcc = rawAcc ? `•••• ${rawAcc.slice(-4)}` : '';
        const accInfo = maskedAcc ? ` to ${destBank} (${maskedAcc})` : '';

        // Update the corresponding WalletTransaction with UTR
        const tx = await WalletTransaction.findOne({ referenceId: reqDoc._id });
        if (tx) {
          tx.adminTransactionId = transactionId;
          tx.description = remarks ? `Withdrawal Approved: ${remarks}` : `Withdrawal approved${accInfo}`;
          await tx.save();
        }

        // Notify vendor
        sendNotification({
          recipientId: reqDoc.vendorId._id,
          recipientType: 'vendor',
          fcmTokens: reqDoc.vendorId.fcmTokens || [],
          type: 'system',
          title: '💸 Withdrawal Approved!',
          message: `₹${reqDoc.amount} has been transferred to your ${destBank} account${maskedAcc ? ` (${maskedAcc})` : ''}. UTR: ${transactionId}`,
          icon: 'account_balance',
        });
      } else if (action === 'Reject') {
        const session = await mongoose.startSession();
        let reqDoc;
        try {
          await session.withTransaction(async () => {
            // Atomically claim the transition first, same as Approve above,
            // so a double-click can't win the race and double-refund.
            reqDoc = await WithdrawalRequest.findOneAndUpdate(
              { _id: id, status: 'Pending' },
              { $set: { status: 'Rejected', adminRemarks: remarks || '' } },
              { new: true, session }
            ).populate('vendorId');
            if (!reqDoc) {
              throw new Error('ALREADY_PROCESSED');
            }

            // Atomic credit back to vendor wallet + ledger entry
            await creditWallet({
              session,
              ownerId: reqDoc.vendorId._id,
              ownerType: 'Vendor',
              ownerZeebacId: reqDoc.vendorId.zeebacId,
              amount: reqDoc.amount,
              category: 'settlement',
              description: `Withdrawal request for ₹${reqDoc.amount} rejected and refunded to wallet`,
              referenceId: reqDoc._id,
              referenceType: 'WithdrawalRequest',
              // Return the money to exactly the buckets it was taken from (cash earnings / purchased coins).
              // Requests made before the bucket migration have no split → back to purchased coins.
              ...(reqDoc.bucketSplit && Math.round(((reqDoc.bucketSplit.purchasedPoints || 0) + (reqDoc.bucketSplit.cashEarnings || 0)) * 100) / 100 === Math.round(reqDoc.amount * 100) / 100
                ? { split: { purchasedPoints: reqDoc.bucketSplit.purchasedPoints || 0, cashEarnings: reqDoc.bucketSplit.cashEarnings || 0 } }
                : { bucket: 'purchasedPoints' }),
            });
          });
        } catch (txErr) {
          if (txErr.message === 'ALREADY_PROCESSED') {
            return res.status(400).json({ success: false, message: 'Invalid or already processed request' });
          }
          throw txErr;
        } finally {
          await session.endSession();
        }

        // Notify vendor
        sendNotification({
          recipientId: reqDoc.vendorId._id,
          recipientType: 'vendor',
          fcmTokens: reqDoc.vendorId.fcmTokens || [],
          type: 'system',
          title: '❌ Withdrawal Rejected',
          message: remarks ? `Reason: ${remarks}` : `Your withdrawal for ₹${reqDoc.amount} was rejected, the amount has been refunded to your wallet.`,
          icon: 'error',
        });
      }
      return res.status(200).json({ success: true, message: `Vendor withdrawal ${action}ed` });
    }

    return res.status(400).json({ success: false, message: 'Invalid type' });
  } catch (error) {
    logger.error(`Error in processPayout: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// ─── Refund Transaction (Phase 4 Reversal Path) ───
/**
 * Finds a transaction by Mongo _id or by its human-readable transactionId (e.g. "TXN-...").
 */
export const findTransactionByAnyId = async (id) => {
  if (!id) return null;
  if (mongoose.isValidObjectId(id)) {
    const byId = await Transaction.findById(id);
    if (byId) return byId;
  }
  return Transaction.findOne({ transactionId: String(id).trim() });
};

/**
 * Refunds a transaction: reverses the customer's cashback, credits it back to the vendor,
 * marks the transaction Refunded and writes an audit log entry.
 * Throws an Error with `.status` for expected failures.
 */
export const refundTransactionCore = async (req, tx, reason, meta = {}) => {
  if (tx.status !== 'Approved' && tx.status !== 'Success') {
    const err = new Error(`Transaction cannot be refunded (current status: ${tx.status})`);
    err.status = 400;
    throw err;
  }
  const before = { status: tx.status };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // 1. Debit cashback earned from customer wallet
      try {
        await debitWallet({
          session,
          ownerId: tx.customerId,
          ownerType: 'User',
          amount: tx.cashbackAmount,
          category: 'refund',
          description: `Cashback reversed for refunded transaction ${tx.transactionId}`,
          referenceId: tx._id,
          referenceType: 'Transaction',
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          logger.warn(`[Refund] Customer ${tx.customerId} had insufficient balance to reverse full cashback ₹${tx.cashbackAmount}; proceeding with transaction reversal.`);
        } else {
          throw err;
        }
      }

      // 2. Credit cashback amount back to vendor wallet
      await creditWallet({
        session,
        ownerId: tx.vendorId,
        ownerType: 'Vendor',
        ownerZeebacId: tx.vendorZeebacId,
        amount: tx.cashbackAmount,
        category: 'refund',
        description: `Cashback refund credit for transaction ${tx.transactionId}`,
        referenceId: tx._id,
        referenceType: 'Transaction',
      });

      // 3. Update Transaction status to Refunded
      tx.status = 'Refunded';
      tx.refundedAt = new Date();
      tx.refundReason = reason || 'Admin initiated refund';
      tx.reviewedBy = mongoose.isValidObjectId(req?.user?.id) ? req.user.id : tx.reviewedBy;
      tx.reviewedAt = new Date();
      await tx.save({ session });
    });
  } finally {
    session.endSession();
  }

  logger.info(`[Refund] Transaction ${tx.transactionId} refunded successfully by Admin`);
  await writeAudit(req, {
    action: 'TRANSACTION_REFUNDED',
    entityType: 'Transaction',
    entityId: tx.transactionId || tx._id,
    vendorId: tx.vendorId,
    amount: tx.amount,
    before,
    after: { status: 'Refunded', cashbackReversed: tx.cashbackAmount },
    meta: { reason: tx.refundReason, customerId: tx.customerId, ...meta },
  });

  // Notify Customer & Vendor
  sendNotification({
    recipientId: tx.customerId,
    recipientType: 'customer',
    type: 'system',
    title: '🔄 Cashback Refunded',
    message: `Transaction ${tx.transactionId} for ₹${tx.amount} was refunded by admin.`,
    icon: 'replay',
  });

  sendNotification({
    recipientId: tx.vendorId,
    recipientType: 'vendor',
    type: 'system',
    title: '🔄 Transaction Refunded',
    message: `Transaction ${tx.transactionId} was refunded. ₹${tx.cashbackAmount} cashback has been credited back to your wallet.`,
    icon: 'replay',
  });
  return tx;
};

export const refundTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};

    const tx = await findTransactionByAnyId(id);
    if (!tx) {
      return res.status(404).json({ success: false, message: 'Transaction not found' });
    }
    await refundTransactionCore(req, tx, reason);
    res.status(200).json({ success: true, message: 'Transaction refunded successfully', data: tx });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    logger.error(`Error in refundTransaction: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error processing refund', error: error.message });
  }
};

// ─── Subscription Plans Management (Admin) ───

const LEGACY_LABELS = { Monthly: '1 Month', '1 Month': '1 Month', '3 Month': '3 Months', '3 Months': '3 Months', Yearly: 'Yearly' };

/**
 * Which plan is a vendor's subscription on? Older subscriptions were saved without a planId,
 * so fall back to the tier code, then to the duration label of an old (tier-less) plan.
 */
const matchPlanForSubscription = (plans, sub = {}) => {
  if (sub.planId) {
    const byId = plans.find((p) => String(p._id) === String(sub.planId));
    if (byId) return byId;
  }
  if (sub.tierCode) {
    const byTier = plans.find((p) => p.tierCode === sub.tierCode);
    if (byTier) return byTier;
  }
  const label = LEGACY_LABELS[sub.planType];
  if (label) return plans.find((p) => !p.tierCode && (LEGACY_LABELS[p.planType] || p.planType) === label) || null;
  return null;
};

// Features offered as checkboxes: the standard ones (actually provided to every active
// subscriber) plus anything used on an ACTIVE plan. Hidden legacy plans carried marketing
// lines (e.g. "Dedicated Account Manager") that the app doesn't provide, so they're left out.
// Order-limit lines are excluded too — those are generated from the plan's settings.
const STANDARD_FEATURES = ['Listed on Customer Map & Search', 'Offer Cashbacks to ZeeBac users', 'QR Code & In-Store Payments'];
const buildFeatureCatalog = (plans) => {
  const seen = new Map();
  const activePlanFeatures = plans.filter((p) => p.isActive).flatMap((p) => stripAutoFeatures(p.features || []));
  for (const f of [...STANDARD_FEATURES, ...activePlanFeatures]) {
    const key = String(f).trim().toLowerCase();
    if (key && !seen.has(key)) seen.set(key, String(f).trim());
  }
  return [...seen.values()];
};

const countSubscribersByPlan = (plans, vendors) => {
  const counts = Object.fromEntries(plans.map((p) => [String(p._id), 0]));
  for (const v of vendors) {
    const p = matchPlanForSubscription(plans, v.subscription);
    if (p) counts[String(p._id)] += 1;
  }
  return counts;
};
export const getAdminSubscriptionPlans = async (req, res) => {
  try {
    await SubscriptionPlan.seedDefaultsIfEmpty();
    const plans = await SubscriptionPlan.find().sort({ sortOrder: 1, durationDays: 1 });

    const tierAgg = await Vendor.aggregate([
      { $match: { 'subscription.status': 'ACTIVE', 'subscription.tierCode': { $type: 'string' } } },
      { $group: { _id: '$subscription.tierCode', count: { $sum: 1 } } },
    ]);
    const subscribersByTier = Object.fromEntries(tierAgg.map((t) => [t._id, t.count]));

    // "Active" = status ACTIVE and not past its expiry date (some records keep ACTIVE after expiry).
    const now = new Date();
    const liveSubQuery = { 'subscription.status': 'ACTIVE', $or: [{ 'subscription.expiresAt': { $gte: now } }, { 'subscription.expiresAt': null }] };
    const totalSubscribers = await Vendor.countDocuments(liveSubQuery);
    const oneMonthSubscribers = await Vendor.countDocuments({
      'subscription.status': 'ACTIVE',
      'subscription.planType': { $in: ['1 Month', 'Monthly'] },
    });
    const threeMonthSubscribers = await Vendor.countDocuments({
      'subscription.status': 'ACTIVE',
      'subscription.planType': { $in: ['3 Months', '3 Month'] },
    });
    const yearlySubscribers = await Vendor.countDocuments({
      'subscription.status': 'ACTIVE',
      'subscription.planType': 'Yearly',
    });
    const expiredVendors = await Vendor.countDocuments({
      $or: [{ 'subscription.status': 'EXPIRED' }, { 'subscription.status': 'ACTIVE', 'subscription.expiresAt': { $lt: now } }],
    });

    const subRevenueAgg = await SubscriptionPayment.aggregate([
      { $match: { paymentStatus: 'SUCCESS' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);
    const totalSubscriptionRevenue = subRevenueAgg[0]?.total || 0;
    const totalSubscriptionCount = subRevenueAgg[0]?.count || 0;
    const totalSubscriptionBase = Math.round((totalSubscriptionRevenue / 1.18) * 100) / 100;
    const totalSubscriptionGST = Math.round((totalSubscriptionRevenue - totalSubscriptionBase) * 100) / 100;

    const liveSubs = await Vendor.find(liveSubQuery).select('subscription.planId subscription.tierCode subscription.planType').lean();
    const subscribersByPlan = countSubscribersByPlan(plans, liveSubs);

    res.status(200).json({
      success: true,
      data: {
        plans: plans.map(toPlanView),
        featureCatalog: buildFeatureCatalog(plans),
        settings: { newVendorBonusDays: await getNewVendorBonusDays(), maxUnpaidOrderDues: await getMaxUnpaidDues() },
        stats: {
          subscribersByPlan,
          totalSubscribers,
          oneMonthSubscribers,
          threeMonthSubscribers,
          yearlySubscribers,
          monthlySubscribers: oneMonthSubscribers, // backwards compatibility
          subscribersByTier,
          expiredVendors,
          totalSubscriptionRevenue,
          totalSubscriptionCount,
          totalSubscriptionBase,
          totalSubscriptionGST,
        },
      },
    });
  } catch (error) {
    logger.error(`Error in getAdminSubscriptionPlans: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

const MAX_PLAN_DAYS = 3650;

// Validates admin input for a plan. `partial` = only check fields that were sent (edit).
const validatePlanInput = (body, { partial = false } = {}) => {
  const has = (k) => body[k] !== undefined;
  if (!partial || has('name')) {
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 60) return 'Plan name must be 2–60 characters';
  }
  if (!partial || has('durationDays')) {
    const d = Number(body.durationDays);
    if (!Number.isInteger(d) || d < 1 || d > MAX_PLAN_DAYS) return `Duration must be a whole number of days between 1 and ${MAX_PLAN_DAYS}`;
  }
  if (!partial || has('pricing')) {
    for (const [k, label] of [['independentStore', 'Independent store price'], ['chainBrand', 'Chain & brand price']]) {
      const v = body.pricing?.[k];
      if (partial && v === undefined) continue;
      const n = Number(v);
      if (v === '' || v === null || v === undefined || !Number.isFinite(n) || n < 0) return `${label} must be 0 or more`;
    }
  }
  if (has('freeOrdersPerMonth') && body.freeOrdersPerMonth !== null && body.freeOrdersPerMonth !== '') {
    const n = Number(body.freeOrdersPerMonth);
    if (!Number.isInteger(n) || n < 0) return 'Free orders per cycle must be a whole number ≥ 0 (leave empty for unlimited)';
  }
  if (has('extraChargeType') && body.extraChargeType !== null && body.extraChargeType !== '') {
    if (!EXTRA_CHARGE_TYPES.includes(String(body.extraChargeType).toUpperCase())) {
      return 'Extra charge type must be either FLAT or PERCENT';
    }
  }
  if (has('extraChargePerOrder') && body.extraChargePerOrder !== null && body.extraChargePerOrder !== '') {
    const n = Number(body.extraChargePerOrder);
    if (!Number.isFinite(n) || n < 0 || Math.round(n * 100) !== n * 100) return 'Extra charge per order must be ≥ 0 with at most 2 decimals';
    // A percentage over 100 would bill more than the order is worth.
    if (normalizeExtraChargeType(body.extraChargeType) === 'PERCENT' && n > 100) {
      return 'A percentage extra charge cannot be more than 100%';
    }
  }
  if (has('sortOrder') && body.sortOrder !== '' && !Number.isFinite(Number(body.sortOrder))) return 'Display order must be a number';
  return null;
};

const toFreeOrders = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
// Order-limit lines are generated from the plan settings, so they're never stored as text.
const cleanFeatures = (f) =>
  stripAutoFeatures((Array.isArray(f) ? f : String(f || '').split('\n')).map((x) => String(x).trim()).filter(Boolean)).slice(0, 30);

// Unique code so order quotas & usage billing apply to admin-created plans too.
const generateTierCode = async (name) => {
  const slug = String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'PLAN';
  for (let i = 0; i < 5; i++) {
    const code = `${slug}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    if (!(await SubscriptionPlan.exists({ tierCode: code }))) return code;
  }
  return `PLAN_${Date.now()}`;
};

export const createAdminSubscriptionPlan = async (req, res) => {
  try {
    const body = req.body || {};
    const err = validatePlanInput(body);
    if (err) return res.status(400).json({ success: false, message: err });

    const durationDays = Number(body.durationDays);
    const name = String(body.name).trim();
    const lastSort = await SubscriptionPlan.findOne().sort({ sortOrder: -1 }).select('sortOrder').lean();

    const plan = await SubscriptionPlan.create({
      name,
      planType: durationLabel(durationDays),
      durationDays,
      pricing: {
        independentStore: Number(body.pricing.independentStore),
        chainBrand: Number(body.pricing.chainBrand),
      },
      features: cleanFeatures(body.features),
      description: String(body.description || '').trim(),
      isActive: body.isActive !== undefined ? Boolean(body.isActive) : true,
      tierCode: await generateTierCode(name),
      freeOrdersPerMonth: toFreeOrders(body.freeOrdersPerMonth),
      extraChargePerOrder: Number(body.extraChargePerOrder || 0),
      extraChargeType: normalizeExtraChargeType(body.extraChargeType),
      sortOrder: body.sortOrder !== undefined && body.sortOrder !== '' ? Number(body.sortOrder) : (lastSort?.sortOrder || 0) + 1,
    });

    await writeAudit(req, { action: 'SUBSCRIPTION_PLAN_CREATED', entityType: 'SubscriptionPlan', entityId: plan._id, after: plan.toObject(), meta: { name } });
    res.status(201).json({ success: true, message: `Plan "${name}" created`, data: toPlanView(plan) });
  } catch (error) {
    logger.error(`Error in createAdminSubscriptionPlan: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

export const updateAdminSubscriptionPlan = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const { name, durationDays, pricing, features, description, isActive, freeOrdersPerMonth, extraChargePerOrder, extraChargeType, sortOrder } = body;

    const plan = await SubscriptionPlan.findById(id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    const err = validatePlanInput(body, { partial: true });
    if (err) return res.status(400).json({ success: false, message: err });
    const before = plan.toObject();

    // Changes apply to new purchases/renewals only — active vendors keep the limits they bought.
    if (freeOrdersPerMonth !== undefined) plan.freeOrdersPerMonth = toFreeOrders(freeOrdersPerMonth);
    if (extraChargePerOrder !== undefined) plan.extraChargePerOrder = Number(extraChargePerOrder || 0);
    if (extraChargeType !== undefined) plan.extraChargeType = normalizeExtraChargeType(extraChargeType);
    if (sortOrder !== undefined && sortOrder !== '') plan.sortOrder = Number(sortOrder);

    if (name !== undefined) plan.name = String(name).trim();
    if (durationDays !== undefined) {
      plan.durationDays = Number(durationDays);
      plan.planType = durationLabel(plan.durationDays);
    }
    if (pricing) {
      if (pricing.independentStore !== undefined) plan.pricing.independentStore = Number(pricing.independentStore);
      if (pricing.chainBrand !== undefined) plan.pricing.chainBrand = Number(pricing.chainBrand);

      // Keep RewardConfig in sync for legacy duration plans (only used as a fallback price source)
      if (!plan.tierCode) {
        const config = await RewardConfig.findOne();
        if (config) {
          if (plan.planType === 'Monthly' || plan.planType === '1 Month') {
            config.independentStoreMonthlyPrice = plan.pricing.independentStore;
            config.brandMonthlyPrice = plan.pricing.chainBrand;
          } else if (plan.planType === '3 Months' || plan.planType === '3 Month') {
            config.independentStoreThreeMonthPrice = plan.pricing.independentStore;
            config.brandThreeMonthPrice = plan.pricing.chainBrand;
          } else if (plan.planType === 'Yearly') {
            config.independentStoreYearlyPrice = plan.pricing.independentStore;
            config.brandYearlyPrice = plan.pricing.chainBrand;
          }
          await config.save();
        }
      }
    }
    if (features !== undefined) plan.features = cleanFeatures(features);
    if (description !== undefined) plan.description = String(description || '').trim();
    if (isActive !== undefined) plan.isActive = Boolean(isActive);

    // Re-check the amount against the mode that will actually be stored. A partial
    // update can change one without the other (e.g. only the amount is sent for a
    // plan that is already PERCENT), which the body-only validation cannot see.
    if (normalizeExtraChargeType(plan.extraChargeType) === 'PERCENT' && Number(plan.extraChargePerOrder || 0) > 100) {
      return res.status(400).json({ success: false, message: 'A percentage extra charge cannot be more than 100%' });
    }

    await plan.save();

    // Benefits changed -> apply them to every vendor currently on this plan, from now on.
    // Orders already counted/charged are never re-priced (see syncOpenCycleWithPlan).
    const benefitsChanged =
      before.freeOrdersPerMonth !== plan.freeOrdersPerMonth ||
      Number(before.extraChargePerOrder || 0) !== Number(plan.extraChargePerOrder || 0) ||
      normalizeExtraChargeType(before.extraChargeType) !== normalizeExtraChargeType(plan.extraChargeType) ||
      before.name !== plan.name;
    const subscribersUpdated = benefitsChanged ? await applyPlanToSubscribers(plan) : 0;

    await writeAudit(req, {
      action: 'SUBSCRIPTION_PLAN_UPDATED', entityType: 'SubscriptionPlan', entityId: plan._id,
      before, after: plan.toObject(), meta: { name: plan.name, subscribersUpdated },
    });
    res.status(200).json({
      success: true,
      message: subscribersUpdated
        ? `Plan updated. New limits applied to ${subscribersUpdated} active subscriber(s).`
        : 'Plan updated successfully',
      data: toPlanView(plan),
      subscribersUpdated,
    });
  } catch (error) {
    logger.error(`Error in updateAdminSubscriptionPlan: ${error.message}`);
    res.status(500).json({ success: false, message: error.message || 'Server Error' });
  }
};

// Pushes a plan's current order limits / name to all vendors actively subscribed to it.
const applyPlanToSubscribers = async (plan) => {
  if (!plan.tierCode) return 0;
  const vendors = await Vendor.find({
    'subscription.status': 'ACTIVE',
    $or: [{ 'subscription.planId': String(plan._id) }, { 'subscription.tierCode': plan.tierCode }],
  });
  const lines = buildPlanBenefits(plan);
  let updated = 0;
  for (const v of vendors) {
    try {
      v.subscription.planName = plan.name;
      v.subscription.freeOrdersPerMonth = plan.freeOrdersPerMonth;
      v.subscription.extraChargePerOrder = Number(plan.extraChargePerOrder || 0);
      v.subscription.extraChargeType = normalizeExtraChargeType(plan.extraChargeType);
      v.markModified('subscription');
      await v.save();
      await syncOpenCycleWithPlan(v);
      updated += 1;
      sendNotification({
        recipientId: v._id,
        recipientType: 'vendor',
        type: 'system',
        title: `📋 ${plan.name} plan updated`,
        message: `Your plan benefits changed: ${lines.join('; ')}. Orders already completed are not affected.`,
        icon: 'workspace_premium',
      });
    } catch (err) {
      logger.error(`[plans] failed to apply plan ${plan._id} to vendor ${v._id}: ${err.message}`);
    }
  }
  return updated;
};

// PATCH /admin/subscription-plans/:id/toggle — show / hide a plan for vendors
export const toggleAdminSubscriptionPlan = async (req, res) => {
  try {
    const plan = await SubscriptionPlan.findById(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    plan.isActive = !plan.isActive;
    await plan.save();
    await writeAudit(req, {
      action: plan.isActive ? 'SUBSCRIPTION_PLAN_ACTIVATED' : 'SUBSCRIPTION_PLAN_DEACTIVATED',
      entityType: 'SubscriptionPlan', entityId: plan._id, meta: { name: plan.name },
    });
    res.status(200).json({ success: true, message: `Plan ${plan.isActive ? 'activated' : 'deactivated'} successfully`, data: plan });
  } catch (error) {
    logger.error(`Error in toggleAdminSubscriptionPlan: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// DELETE /admin/subscription-plans/:id — permanent delete, only for plans no vendor has ever used.
export const deleteAdminSubscriptionPlan = async (req, res) => {
  try {
    const plan = await SubscriptionPlan.findById(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });

    const idStr = String(plan._id);
    // Old subscriptions have no planId: an old tier-less plan also matches by its duration label.
    const legacyLabel = !plan.tierCode ? LEGACY_LABELS[plan.planType] : null;
    const legacyTypes = legacyLabel ? Object.keys(LEGACY_LABELS).filter((k) => LEGACY_LABELS[k] === legacyLabel) : [];
    const [vendorsOnPlan, payments] = await Promise.all([
      Vendor.countDocuments({
        $or: [
          { 'subscription.planId': idStr },
          ...(plan.tierCode ? [{ 'subscription.tierCode': plan.tierCode }] : []),
          ...(legacyTypes.length ? [{ 'subscription.planId': { $in: [null, ''] }, 'subscription.tierCode': null, 'subscription.planType': { $in: legacyTypes } }] : []),
        ],
      }),
      SubscriptionPayment.countDocuments({ planId: plan._id }),
    ]);
    if (vendorsOnPlan > 0 || payments > 0) {
      return res.status(409).json({
        success: false,
        message: `This plan has been used (${vendorsOnPlan} vendor(s), ${payments} payment(s)), so it can't be deleted without breaking their history. Deactivate it instead — vendors will no longer see it.`,
        data: { vendorsOnPlan, payments },
      });
    }

    await plan.deleteOne();
    await writeAudit(req, { action: 'SUBSCRIPTION_PLAN_DELETED', entityType: 'SubscriptionPlan', entityId: idStr, before: plan.toObject(), meta: { name: plan.name } });
    res.status(200).json({ success: true, message: `Plan "${plan.name}" deleted` });
  } catch (error) {
    logger.error(`Error in deleteAdminSubscriptionPlan: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

// PUT /admin/subscription-settings  { newVendorBonusDays }
export const updateSubscriptionSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const set = {};
    if (body.newVendorBonusDays !== undefined) {
      const n = Number(body.newVendorBonusDays);
      if (!Number.isInteger(n) || n < 0 || n > 365) {
        return res.status(400).json({ success: false, message: 'Bonus days must be a whole number between 0 and 365' });
      }
      set.newVendorBonusDays = n;
    }
    if (body.maxUnpaidOrderDues !== undefined) {
      const n = Number(body.maxUnpaidOrderDues);
      if (body.maxUnpaidOrderDues === '' || !Number.isFinite(n) || n < 0 || n > 1000000) {
        return res.status(400).json({ success: false, message: 'Unpaid dues limit must be ₹0 or more (0 = never pause orders)' });
      }
      set.maxUnpaidOrderDues = Math.round(n * 100) / 100;
    }
    if (!Object.keys(set).length) return res.status(400).json({ success: false, message: 'Nothing to update' });

    const before = { newVendorBonusDays: await getNewVendorBonusDays(), maxUnpaidOrderDues: await getMaxUnpaidDues() };
    await RewardConfig.updateOne({}, { $set: set }, { upsert: true });
    await writeAudit(req, { action: 'SUBSCRIPTION_SETTINGS_UPDATED', entityType: 'RewardConfig', before, after: set });

    // A new dues limit can pause or resume vendors right away.
    if (set.maxUnpaidOrderDues !== undefined && set.maxUnpaidOrderDues !== before.maxUnpaidOrderDues) {
      const ids = await Vendor.find({ $or: [{ 'orderDues.pendingAmount': { $gt: 0 } }, { 'orderDues.ordersPaused': true }] }).distinct('_id');
      for (const id of ids) {
        await refreshVendorDuesState(id).catch((e) => logger.warn(`[settings] dues refresh ${id}: ${e.message}`));
      }
    }

    res.status(200).json({
      success: true,
      message: 'Subscription settings saved',
      data: { newVendorBonusDays: await getNewVendorBonusDays(), maxUnpaidOrderDues: await getMaxUnpaidDues() },
    });
  } catch (error) {
    logger.error(`Error in updateSubscriptionSettings: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const adminActivateVendorSubscription = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { planId, tierCode, days, includeNewUserBonus = false } = req.body;
    let { planType = '1 Month' } = req.body;

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    // Order-based tier (planId or tierCode) → snapshot its free-order limit & extra charge
    let planInfo = null;
    if (planId || tierCode) {
      planInfo = await resolvePlanPrice(planId || tierCode, vendor.shopType);
      if (!planInfo.plan) return res.status(400).json({ success: false, message: 'Subscription plan not found' });
      planType = planInfo.planType;
    }

    let effectiveDays = Number(days);
    if ((!effectiveDays || isNaN(effectiveDays)) && planInfo?.durationDays) effectiveDays = planInfo.durationDays;
    if (!effectiveDays || isNaN(effectiveDays)) {
      if (planType === 'Yearly') effectiveDays = 365;
      else if (planType.includes('3')) effectiveDays = 90;
      else effectiveDays = 30;
    }

    const bonusDays = includeNewUserBonus ? await getNewVendorBonusDays() : 0;
    const totalDays = effectiveDays + bonusDays;

    const now = new Date();
    const expiresAt = new Date(now.getTime() + totalDays * 24 * 60 * 60 * 1000);

    if (includeNewUserBonus) {
      vendor.hasUsedNewUserBonus = true;
    }

    const planSnapshot = planInfo
      ? buildPlanSnapshot(planInfo, vendor.subscription, now)
      : { tierCode: null, freeOrdersPerMonth: null, extraChargePerOrder: 0, extraChargeType: 'FLAT', planName: planType, cycleAnchor: now };
    // Manual activation always restarts the subscription today, so the cycle restarts too.
    planSnapshot.cycleAnchor = now;
    vendor.subscription = {
      planType,
      price: 0,
      status: 'ACTIVE',
      startDate: now,
      expiresAt,
      lastRenewedAt: now,
      bonusDaysApplied: bonusDays,
      ...planSnapshot,
    };
    // Admin activation replaces the running plan directly; plans the vendor already
    // bought stay queued and are re-dated to follow the new plan back-to-back.
    rechainScheduledSubscriptions(vendor, now);
    await vendor.save();
    await syncOpenCycleWithPlan(vendor).catch((e) => logger.warn(`[admin] cycle sync failed: ${e.message}`));

    // Record manual activation in subscription audit log
    const transactionId = `SUB-ADM-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
    await SubscriptionPayment.create({
      vendorId: vendor._id,
      planId: planInfo?.planId || undefined,
      planType,
      shopType: vendor.shopType || 'Independent Store',
      amount: 0,
      paymentMethod: 'ADMIN_MANUAL',
      paymentStatus: 'SUCCESS',
      transactionId,
      bonusDaysApplied: bonusDays,
      paidAt: now,
    });

    logger.info(`[admin.controller] Admin activated ${planType} subscription for vendor ${vendorId} until ${expiresAt.toISOString()} (bonus: ${bonusDays}d)`);
    res.status(200).json({
      success: true,
      message: `Subscription activated until ${expiresAt.toLocaleDateString()}${bonusDays > 0 ? ` (including +${bonusDays} days bonus)` : ''}`,
      data: vendor.subscription,
    });
  } catch (error) {
    logger.error(`Error in adminActivateVendorSubscription: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const getAdminSubscriptionPayments = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const query = {};
    if (req.query.paymentStatus) {
      query.paymentStatus = req.query.paymentStatus;
    }
    if (req.query.paymentMethod) {
      query.paymentMethod = req.query.paymentMethod;
    }

    const [payments, total, totalRevenueAgg] = await Promise.all([
      SubscriptionPayment.find(query)
        .populate('vendorId', 'storeName zeebacId phone ownerName shopType')
        .populate('planId', 'name planType')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      SubscriptionPayment.countDocuments(query),
      SubscriptionPayment.aggregate([
        { $match: { ...query, paymentStatus: 'SUCCESS' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ])
    ]);

    const totalRevenue = totalRevenueAgg[0]?.total || 0;
    const totalBaseRevenue = Math.round((totalRevenue / 1.18) * 100) / 100;
    const totalGST = Math.round((totalRevenue - totalBaseRevenue) * 100) / 100;

    const formattedPayments = payments.map((p) => {
      const doc = p.toObject();
      const gross = doc.amount || 0;
      const base = doc.baseAmount || Math.round((gross / 1.18) * 100) / 100;
      const gst = doc.gstAmount || Math.round((gross - base) * 100) / 100;
      return {
        ...doc,
        baseAmount: base,
        gstAmount: gst,
        gstPercent: doc.gstPercent || 18,
      };
    });

    res.status(200).json({
      success: true,
      data: {
        payments: formattedPayments,
        total,
        page,
        pages: Math.ceil(total / limit) || 1,
        summary: {
          totalRevenue,
          totalBaseRevenue,
          totalGST,
        },
      },
    });
  } catch (error) {
    logger.error(`Error in getAdminSubscriptionPayments: ${error.message}`);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};
