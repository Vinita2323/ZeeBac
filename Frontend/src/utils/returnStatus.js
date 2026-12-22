/**
 * Shared display metadata and step-progress helpers for customer returns.
 * Mirrors the ReturnRequest lifecycle in backend/src/models/ReturnRequest.js.
 */

export const TERMINAL_RETURN_STATUSES = ['COMPLETED', 'REJECTED', 'CANCELLED', 'PICKUP_FAILED'];

export const isActiveReturnStatus = (status) =>
  Boolean(status) && !TERMINAL_RETURN_STATUSES.includes(status);

export const isOrderOnReturn = (order) =>
  Boolean(order?.returnSummary?.activeReturnId) ||
  (Boolean(order?.returnSummary?.hasReturn) && isActiveReturnStatus(order?.returnSummary?.lastStatus));

export const shouldShowReturnStatusOnOrderCard = (returnSummary) => {
  if (!returnSummary) return false;
  if (returnSummary.activeReturnId) return true;
  return Boolean(returnSummary.hasReturn && returnSummary.lastStatus && returnSummary.lastStatus !== 'CANCELLED');
};

const RETURN_STATUS_META = {
  REQUESTED: {
    label: 'Return Requested',
    shortLabel: 'Return Requested',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    icon: 'assignment_return',
    tone: 'amber',
  },
  APPROVED: {
    label: 'Return Approved',
    shortLabel: 'Return Approved',
    badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    icon: 'thumb_up',
    tone: 'indigo',
  },
  RIDER_ASSIGNED: {
    label: 'Return Rider Assigned',
    shortLabel: 'Return Rider Assigned',
    badgeClass: 'bg-blue-50 text-blue-800 border-blue-200',
    icon: 'two_wheeler',
    tone: 'blue',
  },
  PICKED_UP: {
    label: 'Return Picked Up',
    shortLabel: 'Return Picked Up',
    badgeClass: 'bg-cyan-50 text-cyan-800 border-cyan-200',
    icon: 'local_shipping',
    tone: 'cyan',
  },
  HANDED_TO_SELLER: {
    label: 'Returned to Store',
    shortLabel: 'Returned to Store',
    badgeClass: 'bg-purple-50 text-purple-800 border-purple-200',
    icon: 'storefront',
    tone: 'purple',
  },
  QUALITY_CHECKED: {
    label: 'Item Checked In at Store',
    shortLabel: 'Checked In at Store',
    badgeClass: 'bg-teal-50 text-teal-800 border-teal-200',
    icon: 'fact_check',
    tone: 'teal',
  },
  REFUND_INITIATED: {
    label: 'Refund Initiated',
    shortLabel: 'Refund Initiated',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    icon: 'currency_rupee',
    tone: 'sky',
  },
  COMPLETED: {
    label: 'Return Completed',
    shortLabel: 'Return Completed',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    icon: 'task_alt',
    tone: 'emerald',
  },
  REJECTED: {
    label: 'Return Rejected',
    shortLabel: 'Return Rejected',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
    icon: 'cancel',
    tone: 'rose',
  },
  CANCELLED: {
    label: 'Return Cancelled',
    shortLabel: 'Return Cancelled',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    icon: 'block',
    tone: 'slate',
  },
  // The rider compared the item with the customer's photos and judged it a
  // different item, so nothing was collected and nothing was charged.
  PICKUP_FAILED: {
    label: 'Return Pickup Failed — Item Did Not Match',
    shortLabel: 'Pickup Failed',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
    icon: 'report',
    tone: 'rose',
  },
};

export function getReturnStatusMeta(status, { pickupMode, pickupFeeStatus, refundStatus } = {}) {
  if (status === 'COMPLETED' && refundStatus === 'REFUNDED_BY_SELLER') {
    return {
      label: 'Refunded by the Store',
      shortLabel: 'Refunded by Store',
      badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      icon: 'storefront',
      tone: 'emerald',
    };
  }
  if (status === 'APPROVED' && pickupMode === 'RIDER' && pickupFeeStatus !== 'PAID') {
    return {
      label: 'Return Approved • Pay Pickup Fee',
      shortLabel: 'Return Approved',
      badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
      icon: 'payments',
      tone: 'amber',
    };
  }
  if (status === 'APPROVED' && pickupMode === 'IN_STORE') {
    return {
      label: 'Return Approved • Drop at Store',
      shortLabel: 'Return Approved',
      badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
      icon: 'storefront',
      tone: 'indigo',
    };
  }
  return (
    RETURN_STATUS_META[status] || {
      label: status ? `Return: ${String(status).replace(/_/g, ' ')}` : 'Return in Progress',
      shortLabel: 'Return in Progress',
      badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
      icon: 'assignment_return',
      tone: 'amber',
    }
  );
}

// The rider's SAME verdict at the door is the acceptance, so the refund follows
// it directly: there is no "wait for the store to check it" step any more.
const RIDER_STEPS = [
  { key: 'REQUESTED', label: 'Requested', icon: 'assignment_return' },
  { key: 'APPROVED', label: 'Approved', icon: 'thumb_up' },
  { key: 'RIDER_ASSIGNED', label: 'Rider', icon: 'two_wheeler' },
  { key: 'PICKED_UP', label: 'Verified & Collected', icon: 'verified' },
  { key: 'REFUND', label: 'Refunded', icon: 'currency_rupee' },
];

const IN_STORE_STEPS = [
  { key: 'REQUESTED', label: 'Requested', icon: 'assignment_return' },
  { key: 'APPROVED', label: 'Approved', icon: 'thumb_up' },
  { key: 'HANDED_TO_SELLER', label: 'At Store', icon: 'storefront' },
  { key: 'QUALITY_CHECKED', label: 'QC Check', icon: 'fact_check' },
  { key: 'REFUND', label: 'Refunded', icon: 'currency_rupee' },
];

const RIDER_STATUS_INDEX = {
  REQUESTED: 0,
  APPROVED: 1,
  RIDER_ASSIGNED: 2,
  PICKED_UP: 3,
  HANDED_TO_SELLER: 3,
  QUALITY_CHECKED: 3,
  REFUND_INITIATED: 4,
  COMPLETED: 4,
  // Stops at the rider's visit: that is where it ended.
  PICKUP_FAILED: 2,
};

const IN_STORE_STATUS_INDEX = {
  REQUESTED: 0,
  APPROVED: 1,
  HANDED_TO_SELLER: 2,
  QUALITY_CHECKED: 3,
  REFUND_INITIATED: 4,
  COMPLETED: 4,
  PICKUP_FAILED: 1,
};

const formatRupees = (val) => {
  const num = Math.round((Number(val) || 0) * 100) / 100;
  return Number.isInteger(num) ? String(num) : num.toFixed(2);
};

export function getReturnProcessModel(returnRequest, order) {
  const status = returnRequest?.status || order?.returnSummary?.lastStatus || 'REQUESTED';
  const pickupMode = returnRequest?.pickupMode === 'IN_STORE' ? 'IN_STORE' : 'RIDER';
  const pickupFeeStatus = returnRequest?.pickupFee?.status;
  const pickupFeeAmount = Number(returnRequest?.pickupFee?.amount || 0);
  const storeName = returnRequest?.returnLocation?.storeName || returnRequest?.storeName || order?.storeName || 'the store';
  const refundAmount = formatRupees(returnRequest?.refund?.totalAmount ?? order?.returnSummary?.returnedAmount ?? 0);
  // Where the money goes. Before admin pays, this is what the customer asked
  // for; admin may still choose the ZeeBac Wallet instead.
  const refundDestination =
    {
      ORIGINAL: 'original payment method',
      WALLET: 'ZeeBac Wallet',
      UPI: 'UPI ID',
      BANK: 'bank account',
    }[returnRequest?.refund?.method] || 'ZeeBac Wallet';
  const refundBearer = returnRequest?.refund?.method === 'SELLER_DIRECT' ? 'Store' : 'Admin';
  const customerOtp = returnRequest?.pickup?.customerOtp;
  const riderName = returnRequest?.pickup?.riderName || 'Delivery partner';

  const steps = pickupMode === 'IN_STORE' ? IN_STORE_STEPS : RIDER_STEPS;
  const indexMap = pickupMode === 'IN_STORE' ? IN_STORE_STATUS_INDEX : RIDER_STATUS_INDEX;
  const isRejected = status === 'REJECTED';
  const isCancelled = status === 'CANCELLED';
  const isCompleted = status === 'COMPLETED';
  const isPickupFailed = status === 'PICKUP_FAILED';
  const refundedBySeller = returnRequest?.refund?.status === 'REFUNDED_BY_SELLER';
  const isTerminal = TERMINAL_RETURN_STATUSES.includes(status);

  let currentStepIndex = indexMap[status] ?? 0;
  // A rejection can now only happen on review, before anything moves.
  if (isRejected) currentStepIndex = 0;

  const maxIndex = Math.max(1, steps.length - 1);
  const progressPercent = isCompleted ? 100 : Math.round((currentStepIndex / maxIndex) * 100);

  let headline = 'Return in Progress';
  let nextStep = {
    label: 'Store review',
    description: `${storeName} is processing your return request.`,
    icon: 'hourglass_top',
  };

  if (status === 'REQUESTED') {
    headline = 'Return Request Submitted';
    nextStep = {
      label: 'Store or Admin Approval',
      description:
        pickupMode === 'RIDER' && pickupFeeAmount > 0
          ? `Waiting for ${storeName} or Admin to approve your return. Once approved, you can pay the ₹${formatRupees(pickupFeeAmount)} pickup charge.`
          : `Waiting for ${storeName} or Admin to review and approve your return request.`,
      icon: 'hourglass_top',
    };
  } else if (status === 'APPROVED') {
    if (pickupMode === 'IN_STORE') {
      headline = 'Return Approved — Drop Item at Store';
      nextStep = {
        label: customerOtp
          ? `Visit ${storeName} & share OTP ${customerOtp}`
          : `Drop item off at ${storeName}`,
        description: customerOtp
          ? `Take the item to ${storeName} and share counter code ${customerOtp} to complete handover.`
          : `Take the item to ${storeName} counter to complete handover.`,
        icon: 'storefront',
      };
    } else if (pickupFeeStatus !== 'PAID' && pickupFeeAmount > 0) {
      headline = 'Return Approved — Pay Pickup Charge';
      nextStep = {
        label: `Pay ₹${formatRupees(pickupFeeAmount)} pickup fee (or switch to store drop-off)`,
        description:
          'Your return is approved! Pay the home pickup charge so a delivery rider can be assigned, or switch to a free store drop-off.',
        icon: 'payments',
      };
    } else {
      headline = 'Return Approved — Assigning Pickup Rider';
      nextStep = {
        label: 'Rider Assignment',
        description: `${storeName} or Admin will assign a delivery rider to pick up your item.`,
        icon: 'two_wheeler',
      };
    }
  } else if (status === 'RIDER_ASSIGNED') {
    headline = 'Return Rider Assigned';
    nextStep = {
      label: customerOtp
        ? `Hand over item & share OTP ${customerOtp}`
        : `Hand over item to ${riderName}`,
      description: customerOtp
        ? `${riderName} is on the way to pick up your return. Share OTP ${customerOtp} at pickup.`
        : `${riderName} is on the way to collect your return item.`,
      icon: 'two_wheeler',
    };
  } else if (status === 'PICKED_UP') {
    headline = 'Item Verified & Collected';
    nextStep = {
      label: `Refund of ₹${refundAmount}`,
      description: `${riderName} checked your item against your photos, accepted it and collected it. Admin will send your ₹${refundAmount} refund to your ${refundDestination} — the store cannot reject it now.`,
      icon: 'verified',
    };
  } else if (status === 'HANDED_TO_SELLER') {
    headline = 'Item Received by Store';
    nextStep = {
      label: 'Quality Check',
      description:
        pickupMode === 'RIDER'
          ? `Your item is back at ${storeName}. Admin will send your ₹${refundAmount} refund to your ${refundDestination}.`
          : `${storeName} is inspecting the returned item(s). Admin sends your refund once that is done.`,
      icon: 'fact_check',
    };
  } else if (status === 'QUALITY_CHECKED') {
    headline = 'Item Checked In at Store';
    nextStep = {
      label: `Refund Initiation (₹${refundAmount})`,
      description: `${refundBearer} will initiate your ₹${refundAmount} refund to your ${refundDestination}.`,
      icon: 'currency_rupee',
    };
  } else if (status === 'REFUND_INITIATED') {
    headline = 'Refund Initiated';
    nextStep = {
      label: `Completing ₹${refundAmount} Refund`,
      description: `Your ₹${refundAmount} refund to ${refundDestination} is being processed and will settle shortly.`,
      icon: 'currency_rupee',
    };
  } else if (status === 'COMPLETED') {
    headline = 'Return & Refund Completed';
    nextStep = refundedBySeller
      ? {
          label: `₹${refundAmount} Refunded by ${storeName}`,
          description: `You paid ${storeName} directly for this order, so they refunded you ₹${refundAmount} at the counter by ${
            returnRequest?.sellerRefund?.method === 'CASH' ? 'cash' : 'UPI'
          }${
            returnRequest?.sellerRefund?.transactionReference
              ? ` (ref ${returnRequest.sellerRefund.transactionReference})`
              : ''
          }. Nothing was added to your ZeeBac Wallet.`,
          icon: 'storefront',
        }
      : {
          label: `₹${refundAmount} Refunded`,
          description: `₹${refundAmount} has been refunded to your ${refundDestination}.`,
          icon: 'task_alt',
        };
  } else if (status === 'REJECTED') {
    headline = 'Return Request Rejected';
    nextStep = {
      label: 'Request Closed',
      description:
        returnRequest?.review?.rejectionReason ||
        returnRequest?.qualityCheck?.note ||
        'This return request could not be approved.',
      icon: 'cancel',
    };
  } else if (status === 'CANCELLED') {
    headline = 'Return Request Cancelled';
    nextStep = {
      label: 'Withdrawn',
      description: 'You cancelled this return request.',
      icon: 'block',
    };
  } else if (status === 'PICKUP_FAILED') {
    headline = 'Pickup Failed — Item Did Not Match';
    nextStep = {
      label: 'Nothing Collected, Nothing Charged',
      description: `${riderName} compared the item with the photos you uploaded and could not confirm it was the same item, so it was not collected.${
        returnRequest?.pickupVerification?.reason
          ? ` Reason: ${returnRequest.pickupVerification.reason}`
          : ''
      } You have not been charged any pickup fee and no refund was issued.${
        pickupFeeStatus === 'REFUNDED' && pickupFeeAmount > 0
          ? ` The ₹${formatRupees(pickupFeeAmount)} you paid has been returned to your ZeeBac Wallet.`
          : ''
      }`,
      icon: 'report',
    };
  }

  return {
    status,
    pickupMode,
    steps,
    currentStepIndex,
    progressPercent,
    isCompleted,
    isRejected,
    isCancelled,
    isPickupFailed,
    refundedBySeller,
    isTerminal,
    headline,
    nextStep,
    meta: getReturnStatusMeta(status, {
      pickupMode,
      pickupFeeStatus,
      refundStatus: returnRequest?.refund?.status,
    }),
  };
}
