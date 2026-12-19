export const buildVendorSuspendedPayload = (vendor, { forRegister = false } = {}) => {
  const reason = String(vendor?.suspensionReason || '').trim();
  const baseMessage = forRegister
    ? 'This mobile number belongs to a suspended merchant account.'
    : 'Your vendor account has been suspended.';
  const message = reason
    ? `${baseMessage} Reason: ${reason}`
    : `${baseMessage} Please contact support.`;

  return {
    success: false,
    code: 'VENDOR_SUSPENDED',
    message,
    suspensionReason: reason || null,
    suspendedAt: vendor?.suspendedAt || null,
    status: 'Suspended',
  };
};

export const resolveReactivatedVendorStatus = (vendor) => {
  if (vendor?.preSuspensionStatus && vendor.preSuspensionStatus !== 'Suspended') {
    return vendor.preSuspensionStatus;
  }
  if (vendor?.applicationStatus === 'APPROVED') return 'Verified';
  if (vendor?.applicationStatus === 'REJECTED') return 'Rejected';
  return 'Pending';
};
