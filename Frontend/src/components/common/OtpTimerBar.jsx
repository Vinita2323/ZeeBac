export default function OtpTimerBar({
  expirySeconds,
  formattedExpiry,
  resendSeconds,
  isExpired,
  canResend,
  isResending = false,
  onResend,
  compact = false,
  resendLabel = 'Resend OTP',
  t = (s) => s,
}) {
  const isExpiringSoon = !isExpired && expirySeconds <= 60;

  return (
    <div className={`flex flex-col items-center gap-1.5 ${compact ? 'text-[11.5px]' : 'text-[12.5px]'}`}>
      {/* OTP Expiry Badge */}
      <div
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold border ${
          isExpired
            ? 'bg-red-50 border-red-200 text-red-700'
            : isExpiringSoon
            ? 'bg-amber-50 border-amber-200 text-amber-800'
            : 'bg-slate-50 border-slate-200 text-slate-600'
        }`}
      >
        <span className="material-symbols-outlined text-[14px]">
          {isExpired ? 'timer_off' : 'schedule'}
        </span>
        {isExpired ? (
          <span>{t('OTP expired — please request a new code')}</span>
        ) : (
          <span>
            {t('OTP expires in')}{' '}
            <strong className="font-mono">{formattedExpiry}</strong>
          </span>
        )}
      </div>

      {/* Resend Option / Countdown */}
      <div>
        {!canResend ? (
          <p className="text-slate-500">
            {t('Resend code in')}{' '}
            <span className="text-primary font-bold font-mono">{resendSeconds}s</span>
          </p>
        ) : (
          <button
            type="button"
            onClick={onResend}
            disabled={isResending}
            className="text-primary font-bold hover:underline cursor-pointer disabled:opacity-50 inline-flex items-center gap-1"
          >
            <span className="material-symbols-outlined text-[15px]">
              {isResending ? 'progress_activity' : 'refresh'}
            </span>
            <span>{isResending ? t('Sending OTP...') : t(resendLabel)}</span>
          </button>
        )}
      </div>
    </div>
  );
}
