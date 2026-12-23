import React from 'react';

// Time Ago Helper
export function timeAgo(dateStr) {
  if (!dateStr) return 'Just now';
  const diff = Math.max(0, (Date.now() - new Date(dateStr)) / 1000);
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Formats message and highlights OTP code & currency amounts
function renderFormattedMessage(message, rawCode) {
  if (!message) return null;

  const codeStr = rawCode ? (String(rawCode).toUpperCase().startsWith('Z') ? String(rawCode) : `Z${rawCode}`) : null;
  const parts = message.split(/(Z\d{3}|\b\d{3}\b|₹[\d,.]+(?:\.\d+)?)/g);

  return parts.map((part, idx) => {
    if (codeStr && (part === codeStr || part === String(rawCode) || part === codeStr.slice(1))) {
      const prefix = part.toUpperCase().startsWith('Z') ? 'Z' : '';
      const digits = part.toUpperCase().startsWith('Z') ? part.slice(1) : part;
      return (
        <span key={idx} className="font-black text-[#15803d]">
          {prefix && <span className="text-[#6b21a8]">{prefix}</span>}
          {digits}
        </span>
      );
    }
    if (part.startsWith('₹')) {
      return (
        <span key={idx} className="font-bold text-slate-900">
          {part}
        </span>
      );
    }
    return part;
  });
}

// Admin-facing notification types get a dedicated icon + accent color
// (cashback/OTP-style branches below never fire for these types)
const ADMIN_TYPE_STYLES = {
  FRAUD_ALERT: { icon: 'gavel', color: '#dc2626' },
  HIGH_VALUE_REQUEST: { icon: 'priority_high', color: '#dc2626' },
  SUPPORT_TICKET: { icon: 'support_agent', color: '#2563eb' },
  VENDOR_KYC: { icon: 'storefront', color: '#059669' },
  RIDER_KYC: { icon: 'two_wheeler', color: '#7c3aed' },
  NEW_USER: { icon: 'person_add', color: '#0891b2' },
  PAYOUT_REQUEST: { icon: 'payments', color: '#d97706' },
  RIDER_CASH_DEPOSIT: { icon: 'account_balance_wallet', color: '#059669' },
  COIN_TOPUP_REQUEST: { icon: 'toll', color: '#d97706' },
};

export default function NotificationItemCard({ notif, onMarkAsRead, onCardClick, to }) {
  if (!notif) return null;

  // Cards 1 and 2 used to only mark-as-read and swallow the tap, so an order
  // alert that happened to render as a "success" card was a dead end. Every
  // card now runs the same handler; the parent decides if there is a target.
  const hasLink = Boolean(
    to ||
    notif.data?.url ||
    notif.data?.isChat === 'true' ||
    notif.data?.isChat === true ||
    String(notif.referenceType || '').toLowerCase() === 'conversation' ||
    notif.icon === 'chat'
  );

  const handleCardActivate = () => {
    if (!notif.isRead) onMarkAsRead?.(notif._id);
    onCardClick?.(notif);
  };

  const handleKeyDown = (e) => {
    if (!hasLink) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleCardActivate();
    }
  };

  // Extract amount
  const amountMatch = notif.title?.match(/₹([0-9,.]+)/) || notif.message?.match(/₹([0-9,.]+)/);
  const extractedAmount = notif.data?.amount || (amountMatch ? amountMatch[1] : null);

  // Extract cashback amount
  const cashbackMatch =
    notif.title?.match(/Cashback.*?₹([0-9,.]+)/i) ||
    notif.message?.match(/₹([0-9,.]+)\s*cashback/i) ||
    notif.message?.match(/Cashback:\s*₹([0-9,.]+)/i);
  const extractedCashback = notif.data?.cashbackAmount || (cashbackMatch ? cashbackMatch[1] : null);

  // Extract OTP code
  const codeMatch =
    notif.title?.match(/OTP:\s*([A-Za-z0-9]+)/i) ||
    notif.message?.match(/code:\s*([A-Za-z0-9]+)/i) ||
    notif.message?.match(/OTP\s*(?:code)?\s*([A-Za-z0-9]+)/i);
  const rawCode = notif.data?.verificationCode || (codeMatch ? codeMatch[1] : null);

  const { prefix, code } = (() => {
    if (!rawCode) return { prefix: 'Z', code: '157' };
    const clean = String(rawCode).trim();
    if (clean.toUpperCase().startsWith('Z')) {
      return { prefix: 'Z', code: clean.slice(1) };
    }
    return { prefix: 'Z', code: clean };
  })();

  // Identify notification classification: Only vendor sees the "Tell Customer OTP" card
  const isVendorNotification = notif.recipientType === 'vendor';
  // Messages written by admin always use the plain card (never guessed as cashback / OTP receipts)
  const isAdminMessage = notif.type === 'admin_message';
  const isCashOtpNotif = !isAdminMessage && Boolean(
    isVendorNotification && (
      notif.title?.includes('OTP') ||
      notif.message?.includes('OTP') ||
      notif.message?.includes('Code:') ||
      notif.data?.isCashMode === 'true' ||
      rawCode
    )
  );

  const isSuccessNotif = !isAdminMessage && Boolean(
    notif.title?.includes('Successful') ||
    notif.title?.includes('Approved') ||
    notif.title?.includes('Credited') ||
    notif.data?.status === 'Approved' ||
    (notif.type === 'credit' && !notif.title?.includes('OTP'))
  );

  // 1. CARD 1: CASHBACK SUCCESSFUL NOTIFICATION
  if (isSuccessNotif) {
    const displayAmount = extractedCashback || extractedAmount || '50';

    // Detailed transaction type detection:
    const isScratchReward = Boolean(
      notif.title?.toLowerCase().includes('scratch card') ||
      notif.message?.toLowerCase().includes('scratch') ||
      notif.type === 'reward'
    );
    const isPosBill = Boolean(
      notif.title?.toLowerCase().includes('pos bill') ||
      notif.message?.toLowerCase().includes('pos bill')
    );
    const isReferralReward = Boolean(
      notif.title?.toLowerCase().includes('referral') ||
      notif.type === 'referral' ||
      notif.message?.toLowerCase().includes('referral')
    );
    const isRealCashOtp = Boolean(
      notif.data?.isCashMode === 'true' ||
      notif.message?.toLowerCase().includes('otp code') ||
      (notif.title?.toLowerCase().includes('otp') && !notif.title?.toLowerCase().includes('pos'))
    );
    const isReceiptClaim = Boolean(
      notif.referenceType === 'cashback_request' ||
      notif.title?.toLowerCase().includes('receipt') ||
      notif.message?.toLowerCase().includes('receipt') ||
      notif.message?.toLowerCase().includes('bill')
    );

    let successBadgeText = 'CASHBACK';
    let successBadgeBg = 'bg-[#059669]';
    let cardBorderColor = 'border-emerald-200';
    let iconContent = null;

    if (isScratchReward) {
      successBadgeText = 'SCRATCH CARD';
      successBadgeBg = 'bg-[#7c3aed]';
      cardBorderColor = 'border-purple-200';
      iconContent = (
        <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#7c3aed] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
          <span className="material-symbols-outlined text-[24px]">card_giftcard</span>
        </div>
      );
    } else if (isPosBill) {
      successBadgeText = 'POS BILL';
      successBadgeBg = 'bg-[#2563eb]';
      cardBorderColor = 'border-blue-200';
      iconContent = (
        <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#2563eb] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
          <span className="material-symbols-outlined text-[24px]">point_of_sale</span>
        </div>
      );
    } else if (isReferralReward) {
      successBadgeText = 'REFERRAL';
      successBadgeBg = 'bg-[#0d9488]';
      cardBorderColor = 'border-teal-200';
      iconContent = (
        <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#0d9488] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
          <span className="material-symbols-outlined text-[24px]">group_add</span>
        </div>
      );
    } else if (isRealCashOtp) {
      successBadgeText = 'CASH OTP';
      successBadgeBg = 'bg-[#dc2626]';
      cardBorderColor = 'border-red-200';
      iconContent = (
        <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#ef4444] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
          <div className="border-[1.5px] border-white/90 rounded px-1 py-0.5 flex items-center justify-center bg-white/10">
            <span className="text-[10px] font-black tracking-tighter leading-none text-white font-mono">123</span>
          </div>
        </div>
      );
    } else if (isReceiptClaim) {
      successBadgeText = 'RECEIPT CLAIM';
      successBadgeBg = 'bg-[#0284c7]';
      cardBorderColor = 'border-sky-200';
      iconContent = (
        <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#0284c7] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
          <span className="material-symbols-outlined text-[24px]">receipt_long</span>
        </div>
      );
    } else {
      successBadgeText = 'CASHBACK';
      successBadgeBg = 'bg-[#059669]';
      cardBorderColor = 'border-emerald-200';
      iconContent = (
        <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#059669] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
          <span className="material-symbols-outlined text-[24px]">savings</span>
        </div>
      );
    }

    return (
      <div
        onClick={handleCardActivate}
        className={`bg-white rounded-2xl border-[1.5px] ${cardBorderColor} p-3.5 sm:p-4 shadow-[0_2px_12px_rgba(0,0,0,0.03)] transition-all text-left relative overflow-hidden ${hasLink ? 'cursor-pointer hover:shadow-md' : ''}`}
      >
        <div className="flex items-start gap-3 sm:gap-3.5">
          {/* Left Thematic Badge Icon */}
          {iconContent}

          {/* Right Content */}
          <div className="flex-1 min-w-0">
            {/* Top row: Title + Time */}
            <div className="flex items-start justify-between gap-1.5">
              <h4 className="font-extrabold text-[14px] sm:text-[15px] text-slate-900 tracking-tight leading-snug">
                {notif.title?.startsWith('✅') ? notif.title.replace(/:?\s*₹.*$/, ':') : `✅ ${notif.title || 'Cashback Successful:'}`}
              </h4>
              <div className="flex items-center gap-1.5 flex-shrink-0 mt-0.5 text-[11px] text-slate-500 font-medium">
                {!notif.isRead && <span className="w-2 h-2 rounded-full bg-[#059669]" />}
                <span>{timeAgo(notif.createdAt)}</span>
              </div>
            </div>

            {/* Big Blue Amount */}
            <div className="text-[26px] sm:text-[28px] font-black text-[#0045B4] font-display tracking-tight leading-none mt-1 mb-2">
              ₹{displayAmount}
            </div>

            {/* Badges Row */}
            <div className="flex items-center gap-1.5 flex-wrap mb-2">
              <span className={`${successBadgeBg} text-white text-[9.5px] font-black px-2 py-0.5 rounded uppercase tracking-wider shadow-2xs`}>
                {successBadgeText}
              </span>
              <span className="bg-[#059669] text-white text-[9.5px] font-black px-2 py-0.5 rounded uppercase tracking-wider shadow-2xs">
                SUCCESS
              </span>
            </div>

            {/* Message Text */}
            <p className="text-[13px] text-slate-800 font-medium leading-snug">
              {renderFormattedMessage(notif.message, rawCode)}
            </p>

            {/* Bottom Mint Green Banner */}
            <div className="bg-[#ecfdf5] border border-[#a7f3d0] rounded-xl px-3 py-2 flex items-center justify-between mt-3">
              <div className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[19px] text-[#059669]">verified</span>
                <span className="text-[12px] sm:text-[12.5px] font-bold text-[#065f46]">
                  Cashback Processed Successfully
                </span>
              </div>
              <span className="bg-white border border-[#a7f3d0] px-2.5 py-0.5 rounded-lg text-[#047857] font-black text-[13px] shadow-2xs font-display">
                ₹{displayAmount}
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 2. CARD 2: CASH OTP / CUSTOMER OTP CODE (ACTIVE CLAIM)
  if (isCashOtpNotif) {
    const billTotal = extractedAmount || '1000';
    return (
      <div
        onClick={handleCardActivate}
        className={`bg-white rounded-2xl border-[1.5px] border-[#ef4444] p-3.5 sm:p-4 shadow-[0_2px_12px_rgba(0,0,0,0.03)] transition-all text-left relative overflow-hidden ${hasLink ? 'cursor-pointer hover:shadow-md' : ''}`}
      >
        <div className="flex items-start gap-3 sm:gap-3.5">
          {/* Left Red Badge Icon */}
          <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-[#ef4444] text-white flex items-center justify-center flex-shrink-0 shadow-sm mt-0.5">
            <div className="border-[1.5px] border-white/90 rounded px-1 py-0.5 flex items-center justify-center bg-white/10">
              <span className="text-[10px] font-black tracking-tighter leading-none text-white font-mono">123</span>
            </div>
          </div>

          {/* Right Content */}
          <div className="flex-1 min-w-0">
            {/* Top row: Title + Time */}
            <div className="flex items-start justify-between gap-1.5">
              <h4 className="font-extrabold text-[13.5px] sm:text-[14.5px] text-slate-900 tracking-tight leading-snug">
                🔑 Amount: ₹{billTotal} | OTP:{' '}
                <span className="font-black">
                  <span className="text-[#6b21a8]">{prefix}</span>
                  <span className="text-[#15803d]">{code}</span>
                </span>
              </h4>
              <div className="flex items-center gap-1.5 flex-shrink-0 mt-0.5 text-[11px] text-slate-500 font-medium">
                {!notif.isRead && <span className="w-2 h-2 rounded-full bg-[#ef4444]" />}
                <span>{timeAgo(notif.createdAt)}</span>
              </div>
            </div>

            {/* Big Blue Amount */}
            <div className="text-[26px] sm:text-[28px] font-black text-[#0045B4] font-display tracking-tight leading-none mt-1 mb-2">
              ₹{billTotal}
            </div>

            {/* Badges Row */}
            <div className="flex items-center gap-1.5 mb-2">
              <span className="bg-[#DC2626] text-white text-[9.5px] font-black px-2 py-0.5 rounded uppercase tracking-wider shadow-2xs">
                CASH OTP
              </span>
            </div>

            {/* Message Text */}
            <p className="text-[13px] text-slate-800 font-medium leading-snug">
              {renderFormattedMessage(notif.message, rawCode)}
            </p>

            {/* Bottom Special OTP Box */}
            <div className="border-2 border-[#f87171] bg-[#fef2f2]/60 rounded-2xl p-2.5 sm:p-3 mt-3 relative">
              <div className="inline-block bg-[#dc2626] text-white text-[9px] font-black px-2 py-0.5 rounded-md uppercase tracking-wider mb-2 shadow-2xs">
                CUSTOMER OTP CODE
              </div>
              <div className="flex items-center gap-2">
                {/* Amount Pill */}
                <div className="bg-white border border-[#fecaca] rounded-xl py-1.5 px-3 text-center flex-1 shadow-2xs">
                  <div className="text-[11.5px] font-black text-slate-800 leading-tight">Amount:</div>
                  <div className="text-[20px] sm:text-[22px] font-black text-[#0045B4] tracking-tight font-display mt-0.5">
                    ₹{billTotal}
                  </div>
                </div>

                {/* OTP Code Pill */}
                <div className="bg-white border border-[#fecaca] rounded-xl py-1.5 px-3 text-center flex-1 shadow-2xs">
                  <div className="text-[10.5px] font-bold text-slate-700 leading-tight">Tell Customer OTP:</div>
                  <div className="text-[20px] sm:text-[22px] font-black tracking-wider font-mono mt-0.5">
                    <span className="text-[#6b21a8]">{prefix}</span>
                    <span className="text-[#15803d]">{code}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 3. CARD 3: SUBSCRIPTION ACTIVE / SYSTEM / ADMIN ALERT / REGULAR NOTIFICATION
  const adminStyle = ADMIN_TYPE_STYLES[notif.type];
  const accentColor = adminStyle?.color || '#7c3aed';
  // The per-type icon wins over the stored one: notifyAdmins stamps every admin
  // notification with the same generic 'admin_panel_settings', which meant this
  // map never actually applied and KYC, fraud and signup alerts all looked
  // identical. Types not in the map still fall back to whatever was stored.
  const iconName = adminStyle?.icon || notif.icon || 'info';
  const isAdminType = Boolean(adminStyle);

  return (
    <div
      role={hasLink ? 'button' : undefined}
      tabIndex={hasLink ? 0 : undefined}
      onClick={handleCardActivate}
      onKeyDown={handleKeyDown}
      className={`bg-white rounded-2xl border border-slate-100 shadow-[0_2px_10px_rgba(0,0,0,0.03)] p-3.5 sm:p-4 transition-all text-left relative ${hasLink ? 'cursor-pointer hover:shadow-md active:scale-[0.99]' : ''}`}
      style={{ borderLeft: `4px solid ${accentColor}` }}
    >
      <div className="flex items-start gap-3 sm:gap-3.5">
        {/* Left Icon Circle (tinted with accent color) */}
        <div
          className="w-11 h-11 sm:w-12 sm:h-12 rounded-full flex items-center justify-center flex-shrink-0 shadow-2xs mt-0.5"
          style={{ backgroundColor: `${accentColor}1A`, color: accentColor }}
        >
          <span className="material-symbols-outlined text-[22px] sm:text-[24px]">
            {iconName}
          </span>
        </div>

        {/* Right Content */}
        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-1.5">
            <h4 className="font-extrabold text-[14px] sm:text-[15px] text-slate-900 tracking-tight leading-snug">
              {isAdminType || notif.title?.startsWith('🎉') || notif.title?.startsWith('📝') || notif.title?.startsWith('⚡')
                ? notif.title
                : `${notif.type === 'system' ? '🎉' : '🔔'} ${notif.title}`}
            </h4>
            <div className="flex items-center gap-1.5 flex-shrink-0 mt-0.5 text-[11px] text-slate-500 font-medium">
              {!notif.isRead && <span className="w-2 h-2 rounded-full" style={{ backgroundColor: accentColor }} />}
              <span>{timeAgo(notif.createdAt)}</span>
            </div>
          </div>

          <div className="flex items-end justify-between gap-2 mt-1">
            <p className="text-[13px] text-slate-600 font-normal leading-relaxed flex-1 min-w-0">
              {renderFormattedMessage(notif.message)}
            </p>
            {hasLink && (
              <span className="material-symbols-outlined text-[18px] text-slate-400 shrink-0">chevron_right</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
