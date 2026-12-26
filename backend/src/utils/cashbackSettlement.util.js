import Vendor from '../models/Vendor.js';
import CashbackSettlement from '../models/CashbackSettlement.js';
import logger from './logger.js';

/**
 * Calculates current cashback issuance capacity for a merchant.
 * 
 * Formula:
 * Initial Issuance Limit = 1000 Points (Advance Zeebac issuance credit given to merchant)
 * Total Issuance Capacity = Initial Issuance Limit (1,000) + Total Cashback Redeemed
 * Remaining Issuance Capacity = Total Issuance Capacity - Total Cashback Issued
 */
export const getVendorIssuanceCapacity = (vendor) => {
  if (!vendor) {
    return {
      totalCapacity: 1000,
      remainingCapacity: 1000,
      canIssueCashback: true,
      initialLimit: 1000,
      initialIssuanceLimit: 1000,
      cashbackIssued: 0,
      cashbackRedeemed: 0,
    };
  }

  const initialIssuanceLimit = vendor.initialIssuanceLimit !== undefined && vendor.initialIssuanceLimit !== null
    ? Math.max(0, Number(vendor.initialIssuanceLimit))
    : 1000;
  const cashbackRedeemed = Math.round((Number(vendor.cashbackRedeemed) || 0) * 100) / 100;
  const cashbackIssued = Math.round((Number(vendor.cashbackIssued) || 0) * 100) / 100;

  // Coins model: a store can issue as much cashback as it has Zeebac coins (free welcome coins +
  // purchased + earned). Vendor.cashbackCoins mirrors the wallet; fall back to the legacy
  // credit-style limit only for stores whose coin balance has not been synced yet.
  const hasCoinBalance = vendor.cashbackCoins !== undefined && vendor.cashbackCoins !== null;
  const remainingCapacity = hasCoinBalance
    ? Math.max(0, Math.round(Number(vendor.cashbackCoins) * 100) / 100)
    : Math.max(0, Math.round((initialIssuanceLimit + cashbackRedeemed - cashbackIssued) * 100) / 100);
  const totalCapacity = hasCoinBalance
    ? Math.round((cashbackIssued + remainingCapacity) * 100) / 100
    : Math.round((initialIssuanceLimit + cashbackRedeemed) * 100) / 100;

  return {
    totalCapacity,
    remainingCapacity,
    canIssueCashback: remainingCapacity > 0,
    initialLimit: initialIssuanceLimit,
    initialIssuanceLimit,
    cashbackIssued,
    cashbackRedeemed,
  };
};

/**
 * Calculates current redemption capacity, issuance capacity & settlement balance for a merchant.
 * 
 * Formulas:
 * Total Redemption Capacity = Total Cashback Issued + Additional Limit (default 1000)
 * Remaining Redemption Capacity = Total Redemption Capacity - Total Cashback Redeemed
 * 
 * Total Issuance Capacity = Initial Issuance Limit (1000) + Total Cashback Redeemed
 * Remaining Issuance Capacity = Total Issuance Capacity - Total Cashback Issued
 * 
 * Net Balance = Total Cashback Issued - Total Cashback Redeemed
 * 
 * Net Balance interpretation:
 * - Positive (> 0): Merchant owes Zeebac
 * - Negative (< 0): Zeebac owes Merchant
 * - Zero (0): Settled / No settlement due
 */
export const getVendorRedemptionCapacity = (vendor) => {
  if (!vendor) {
    return {
      totalCapacity: 1000,
      remainingCapacity: 1000,
      totalRedemptionCapacity: 1000,
      remainingRedemptionCapacity: 1000,
      canRedeemPoints: true,
      additionalLimit: 1000,
      additionalRedemptionLimit: 1000,
      cashbackIssued: 0,
      cashbackRedeemed: 0,
      netSettlementBalance: 0,
      settlementStatus: 'SETTLED',
      initialIssuanceLimit: 1000,
      totalIssuanceCapacity: 1000,
      remainingIssuanceCapacity: 1000,
      canIssueCashback: true,
      issuance: {
        totalCapacity: 1000,
        remainingCapacity: 1000,
        canIssueCashback: true,
        initialLimit: 1000,
        initialIssuanceLimit: 1000,
        cashbackIssued: 0,
        cashbackRedeemed: 0,
      },
      redemption: {
        totalCapacity: 1000,
        remainingCapacity: 1000,
        canRedeemPoints: true,
        additionalLimit: 1000,
        cashbackRedeemed: 0,
      },
    };
  }

  const cashbackIssued = Math.round((Number(vendor.cashbackIssued) || 0) * 100) / 100;
  const additionalLimit = vendor.additionalRedemptionLimit !== undefined && vendor.additionalRedemptionLimit !== null
    ? Math.max(0, Number(vendor.additionalRedemptionLimit))
    : 1000;
  const cashbackRedeemed = Math.round((Number(vendor.cashbackRedeemed) || 0) * 100) / 100;

  const totalCapacity = Math.round((cashbackIssued + additionalLimit) * 100) / 100;
  const remainingCapacity = Math.max(0, Math.round((totalCapacity - cashbackRedeemed) * 100) / 100);
  const netSettlementBalance = Math.round((cashbackIssued - cashbackRedeemed) * 100) / 100;

  // A store on the coins model has nothing left to settle either way: its cashback
  // was already paid out of its own coins, and coins customers spent there were
  // credited to it on the spot. Only a store without a synced coin balance still
  // runs on credit and can owe, or be owed, the difference.
  const paysFromCoins = vendor.cashbackCoins !== undefined && vendor.cashbackCoins !== null;
  let settlementStatus = 'SETTLED';
  if (!paysFromCoins && netSettlementBalance > 0) {
    settlementStatus = 'MERCHANT_OWES_ZEEBAC';
  } else if (!paysFromCoins && netSettlementBalance < 0) {
    settlementStatus = 'ZEEBAC_OWES_MERCHANT';
  }

  const issuance = getVendorIssuanceCapacity(vendor);

  return {
    totalCapacity,
    remainingCapacity,
    canRedeemPoints: remainingCapacity > 0,
    additionalLimit,
    additionalRedemptionLimit: additionalLimit,
    cashbackIssued,
    cashbackRedeemed,
    netSettlementBalance,
    settlementStatus,

    // Dual limit fields
    initialIssuanceLimit: issuance.initialIssuanceLimit,
    totalIssuanceCapacity: issuance.totalCapacity,
    remainingIssuanceCapacity: issuance.remainingCapacity,
    canIssueCashback: issuance.canIssueCashback,

    totalRedemptionCapacity: totalCapacity,
    remainingRedemptionCapacity: remainingCapacity,

    // Nested summaries
    issuance,
    redemption: {
      totalCapacity,
      remainingCapacity,
      canRedeemPoints: remainingCapacity > 0,
      additionalLimit,
      cashbackRedeemed,
    },
  };
};

export const getVendorSettlementSummary = getVendorRedemptionCapacity;

/** The settlement status of a capacity summary, in words. */
export const describeSettlement = ({ settlementStatus, netSettlementBalance }) => {
  if (settlementStatus === 'MERCHANT_OWES_ZEEBAC') return `Merchant owes ₹${netSettlementBalance} to Zeebac`;
  if (settlementStatus === 'ZEEBAC_OWES_MERCHANT') return `Zeebac owes ₹${Math.abs(netSettlementBalance)} to Merchant`;
  return 'All settlements cleared. Zero balance due.';
};

/**
 * Atomically records cashback issued by a vendor.
 * Updates vendor.cashbackIssued and appends an auditable ledger record.
 */
export const recordCashbackIssuance = async ({
  vendorId,
  amount,
  customer,
  orderId,
  billNumber,
  paymentMethod = 'Online',
  eligiblePaidAmount = 0,
  cashbackPercentage = 0,
  referenceId = null,
  referenceType = 'Order',
  notes = '',
  session = null,
}) => {
  const parsedAmount = Math.round((Number(amount) || 0) * 100) / 100;
  if (parsedAmount <= 0) return null;

  const updateOpts = session ? { session, new: true } : { new: true };
  const updatedVendor = await Vendor.findByIdAndUpdate(
    vendorId,
    { $inc: { cashbackIssued: parsedAmount } },
    updateOpts
  );

  if (!updatedVendor) {
    logger.warn(`[recordCashbackIssuance] Vendor ${vendorId} not found`);
    return null;
  }

  const capacity = getVendorRedemptionCapacity(updatedVendor);

  const settlement = new CashbackSettlement({
    vendorId: updatedVendor._id,
    vendorZeebacId: updatedVendor.zeebacId || 'ZBV-MERCHANT',
    storeName: updatedVendor.storeName || 'Partner Store',
    type: 'ISSUED',
    amount: parsedAmount,
    customerId: customer?._id || customer?.id || null,
    customerZeebacId: customer?.zeebacId || null,
    customerName: customer?.name || null,
    orderId: orderId || null,
    billNumber: billNumber || null,
    paymentMethod,
    eligiblePaidAmount,
    cashbackPercentage,
    referenceId,
    referenceType,
    notes: notes || `Cashback points issued for ${referenceType} ${orderId || billNumber || ''}`,
    cashbackIssuedAfter: capacity.cashbackIssued,
    cashbackRedeemedAfter: capacity.cashbackRedeemed,
    netBalanceAfter: capacity.netSettlementBalance,
    remainingCapacityAfter: capacity.remainingCapacity,
  });

  if (session) {
    await settlement.save({ session });
  } else {
    await settlement.save();
  }

  return { settlement, capacity };
};

/**
 * Atomically records customer points redeemed at a vendor's shop.
 * Updates vendor.cashbackRedeemed and appends an auditable ledger record.
 */
export const recordCashbackRedemption = async ({
  vendorId,
  amount,
  customer,
  orderId,
  billNumber,
  paymentMethod = 'Points',
  referenceId = null,
  referenceType = 'Order',
  notes = '',
  session = null,
}) => {
  const parsedAmount = Math.round((Number(amount) || 0) * 100) / 100;
  if (parsedAmount <= 0) return null;

  const updateOpts = session ? { session, new: true } : { new: true };
  const updatedVendor = await Vendor.findByIdAndUpdate(
    vendorId,
    { $inc: { cashbackRedeemed: parsedAmount } },
    updateOpts
  );

  if (!updatedVendor) {
    logger.warn(`[recordCashbackRedemption] Vendor ${vendorId} not found`);
    return null;
  }

  const capacity = getVendorRedemptionCapacity(updatedVendor);

  const settlement = new CashbackSettlement({
    vendorId: updatedVendor._id,
    vendorZeebacId: updatedVendor.zeebacId || 'ZBV-MERCHANT',
    storeName: updatedVendor.storeName || 'Partner Store',
    type: 'REDEEMED',
    amount: parsedAmount,
    customerId: customer?._id || customer?.id || null,
    customerZeebacId: customer?.zeebacId || null,
    customerName: customer?.name || null,
    orderId: orderId || null,
    billNumber: billNumber || null,
    paymentMethod,
    referenceId,
    referenceType,
    notes: notes || `Customer redeemed ${parsedAmount} points for ${referenceType} ${orderId || billNumber || ''}`,
    cashbackIssuedAfter: capacity.cashbackIssued,
    cashbackRedeemedAfter: capacity.cashbackRedeemed,
    netBalanceAfter: capacity.netSettlementBalance,
    remainingCapacityAfter: capacity.remainingCapacity,
  });

  if (session) {
    await settlement.save({ session });
  } else {
    await settlement.save();
  }

  return { settlement, capacity };
};
