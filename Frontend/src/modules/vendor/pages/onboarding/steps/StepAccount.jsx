import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { AuthAPI } from '../../../../../services/api';
import useAuthStore from '../../../../../store/useAuthStore';
import useLanguageStore from '../../../../../store/useLanguageStore';
import useUIStore from '../../../../../store/useUIStore';
import FloatingInput from '../components/FloatingInput';
import { validatePersonName, validateIndianMobile, validateEmailAddress } from '../../../../../utils/documentValidators';
import useOtpTimers from '../../../../../hooks/useOtpTimers';
import OtpTimerBar from '../../../../../components/common/OtpTimerBar';

export default function StepAccount({
  onComplete,
  businessType = 'Retailer',
  retailerSubtype = 'independent_store',
  shopType = 'Independent Store',
  accountState = {},
  onUpdateAccountState,
}) {
  const { t } = useLanguageStore();
  const navigate = useNavigate();
  const [phase, setPhase] = useState('form'); // 'form' | 'otp'
  const [name, setName] = useState(accountState?.name || '');
  const [phone, setPhone] = useState(accountState?.phone || '');
  const [email, setEmail] = useState(accountState?.email || '');
  const [otp, setOtp] = useState(['', '', '', '']);
  const [errors, setErrors] = useState({});
  const [isLoading, setIsLoading] = useState(false);
  const [apiError, setApiError] = useState('');
  const [isResending, setIsResending] = useState(false);
  const otpTimers = useOtpTimers({ active: phase === 'otp' });
  // Set when the number already belongs to a submitted/approved merchant.
  // That is not a validation error they can type their way out of, so it gets
  // its own panel with a way through instead of a red line of text.
  const [existingAccount, setExistingAccount] = useState(null);

  // Sync back to parent so back navigation preserves entered inputs
  useEffect(() => {
    if (onUpdateAccountState) {
      onUpdateAccountState({ name, phone, email });
    }
  }, [name, phone, email, onUpdateAccountState]);

  const validateForm = () => {
    const next = {};
    const nameErr = validatePersonName(name, { required: true, label: 'Full name' });
    if (nameErr) next.name = nameErr;
    const phoneErr = validateIndianMobile(phone, { required: true });
    if (phoneErr) next.phone = phoneErr;
    const emailErr = validateEmailAddress(email, { label: 'Email address' });
    if (emailErr) next.email = emailErr;
    setErrors(next);

    const messages = Object.values(next);
    if (messages.length) {
      const extra = messages.length > 1 ? ` (+${messages.length - 1} more)` : '';
      useUIStore.getState().showSnackbar(`${messages[0]}${extra}`, 'error');
    }
    return messages.length === 0;
  };

  const handleSendOtp = async () => {
    if (!validateForm() || isLoading) return;
    setIsLoading(true);
    setApiError('');
    setExistingAccount(null);
    try {
      const res = await AuthAPI.sendOtp({ phone, purpose: 'signup', role: 'vendor' });
      otpTimers.startTimers(res);
      setOtp(['', '', '', '']);
      setPhase('otp');
    } catch (err) {
      const message = err.response?.data?.message || 'Failed to send OTP. Please try again.';
      setApiError(message);
      useUIStore.getState().showSnackbar(message, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (!otpTimers.canResend || isResending) return;
    setIsResending(true);
    setApiError('');
    try {
      const res = await AuthAPI.sendOtp({ phone, purpose: 'signup', role: 'vendor' });
      otpTimers.startTimers(res);
      setOtp(['', '', '', '']);
      document.getElementById('vendor-otp-0')?.focus();
      useUIStore.getState().showSnackbar(t('New OTP sent successfully!'), 'success');
    } catch (err) {
      const message = err.response?.data?.message || 'Failed to resend OTP. Please try again.';
      setApiError(message);
      useUIStore.getState().showSnackbar(message, 'error');
    } finally {
      setIsResending(false);
    }
  };

  const handleVerifyAndCreate = async () => {
    const otpString = otp.join('');
    if (otpString.length !== 4 || isLoading) return;
    if (otpTimers.isExpired) {
      setApiError(t('OTP expired — please request a new code'));
      return;
    }
    setIsLoading(true);
    setApiError('');
    try {
      const res = await AuthAPI.vendorRegister({
        phone,
        otp: otpString,
        name: name.trim(),
        email,
        businessType,
        retailerSubtype,
        shopType,
      });
      useAuthStore.getState().login(res.vendor, res.accessToken, res.refreshToken, 'vendor');
      // `resumed` means the server handed back an unfinished draft rather than
      // creating a new account. The wizard needs to know so it can reload what
      // was already filled in instead of starting from blank fields.
      onComplete(res.vendor, { resumed: Boolean(res.resumed) });
    } catch (err) {
      const data = err.response?.data;
      if (data?.code === 'VENDOR_EXISTS' || data?.code === 'VENDOR_SUSPENDED') {
        setExistingAccount({ code: data.code, message: data.message, applicationStatus: data.applicationStatus });
        setApiError('');
        return;
      }
      const message = data?.message || 'Failed to create account. Please try again.';
      setApiError(message);
      // A field the server rejected (e.g. name format) belongs on that field.
      const field = data?.field;
      if (field) setErrors((prev) => ({ ...prev, [field]: message }));
      if (field) setPhase('form');
      useUIStore.getState().showSnackbar(message, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleOtpChange = (index, value) => {
    const numValue = value.replace(/[^0-9]/g, '');
    if (numValue.length > 1) return;
    const newOtp = [...otp];
    newOtp[index] = numValue;
    setOtp(newOtp);
    if (numValue && index < 3) document.getElementById(`vendor-otp-${index + 1}`)?.focus();
  };

  // Badge details for header banner
  const getBadgeInfo = () => {
    if (businessType === 'Manufacturer') {
      return { emoji: '🏭', title: 'Manufacturer Registration', desc: 'Direct supply chain & production' };
    }
    if (businessType === 'Wholesaler') {
      return { emoji: '📦', title: 'Wholesaler Registration', desc: 'Bulk trade & distributor' };
    }
    if (retailerSubtype === 'chain_brand' || shopType === 'Chain & Brand') {
      return { emoji: '🏢', title: 'Retailer — Chain / Brand', desc: 'Brand with more than one shop. Register each shop separately.' };
    }
    return { emoji: '🏪', title: 'Retailer — Independent Store', desc: 'You have only one shop' };
  };

  const badgeInfo = getBadgeInfo();

  return (
    <div className="w-full box-border bg-white/85 backdrop-blur-xl border border-white/90 rounded-3xl p-4 sm:p-7 shadow-xl animate-reveal">
      {/* Selected Business Model Context Banner */}
      <div className="flex items-center gap-3 p-3 sm:p-3.5 bg-purple-50/80 border border-purple-200/80 rounded-2xl mb-5">
        <div className="w-10 h-10 rounded-xl bg-purple-100 flex items-center justify-center text-xl flex-shrink-0">
          <span>{badgeInfo.emoji}</span>
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-[10px] font-extrabold uppercase tracking-wider text-purple-700">
            {t('Selected Business Type')}
          </p>
          <p className="text-[13.5px] font-black text-gray-900 leading-tight">
            {t(badgeInfo.title)}
          </p>
          <p className="text-[11px] text-gray-500 truncate">
            {t(badgeInfo.desc)}
          </p>
        </div>
      </div>

      {phase === 'form' ? (
        <>
          <h1 style={{ fontSize: '24px', fontWeight: '900', color: '#111827', margin: '0 0 6px', letterSpacing: '-0.5px', lineHeight: 1.2 }}>
            {t('Create your vendor account')}
          </h1>
          <p style={{ fontSize: '14px', color: '#6b7280', margin: '0 0 24px', lineHeight: 1.5 }}>
            {t("Let's start with the basics. We'll verify your mobile number with an OTP.")}
          </p>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <FloatingInput
              label="Full Name" icon="person" required
              value={name}
              onChange={(e) => setName(e.target.value.replace(/[^A-Za-z\s.'-]/g, '').replace(/^\s+/, ''))}
              error={errors.name}
            />
            <FloatingInput
              label="Mobile Number" icon="phone_iphone" required type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, '').slice(0, 10))}
              error={errors.phone}
            />
            <FloatingInput
              label="Email Address (Optional)" icon="mail" type="email"
              value={email} onChange={(e) => setEmail(e.target.value.replace(/\s/g, ''))}
              error={errors.email}
            />
          </div>

          {apiError && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '12px' }}>
              <span className="material-symbols-outlined" style={{ fontSize: '16px', color: '#ef4444' }}>error</span>
              <span style={{ fontSize: '13px', fontWeight: '600', color: '#ef4444' }}>{apiError}</span>
            </div>
          )}

          <button
            onClick={handleSendOtp}
            disabled={isLoading}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
              width: '100%', height: '52px', marginTop: '24px',
              borderRadius: '14px', border: 'none',
              background: 'linear-gradient(135deg, #16082f 0%, #3b0764 50%, #6000da 100%)',
              color: '#fff', fontWeight: '700', fontSize: '15px',
              cursor: isLoading ? 'not-allowed' : 'pointer',
              opacity: isLoading ? 0.6 : 1,
              boxShadow: '0 8px 24px rgba(96,0,218,0.28)',
              fontFamily: 'inherit',
              transition: 'opacity 0.2s',
            }}
          >
            {isLoading
              ? <span style={{ width: '18px', height: '18px', borderRadius: '50%', border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', display: 'inline-block', animation: 'spin 0.7s linear infinite' }} />
              : <><span>{t('Send OTP')}</span><span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_forward</span></>
            }
          </button>
        </>
      ) : (
        <>
          <h1 style={{ fontSize: '24px', fontWeight: '900', color: '#111827', margin: '0 0 6px', letterSpacing: '-0.5px', lineHeight: 1.2 }}>
            {t('Verify your number')}
          </h1>
          <p style={{ fontSize: '14px', color: '#6b7280', margin: '0 0 24px', lineHeight: 1.5 }}>
            {t('Enter the 4-digit code sent to')} <strong style={{ color: '#111827' }}>+91 {phone}</strong>
          </p>

          {/* OTP inputs */}
          <div style={{ display: 'flex', justifyContent: 'center', gap: '12px', marginBottom: '8px' }}>
            {otp.map((digit, index) => (
              <input
                key={index}
                id={`vendor-otp-${index}`}
                style={{
                  width: '58px', height: '64px',
                  background: '#fff',
                  border: `2px solid ${digit ? '#7c3aed' : '#e2e8f0'}`,
                  borderRadius: '14px',
                  textAlign: 'center',
                  fontSize: '24px', fontWeight: '900', color: '#111827',
                  outline: 'none',
                  fontFamily: 'inherit',
                  boxSizing: 'border-box',
                  transition: 'border-color 0.2s',
                }}
                value={digit}
                maxLength="1"
                type="tel"
                inputMode="numeric"
                autoFocus={index === 0}
                onChange={(e) => handleOtpChange(index, e.target.value)}
                onFocus={(e) => (e.target.style.borderColor = '#7c3aed')}
                onKeyDown={(e) => {
                  if (e.key === 'Backspace' && !otp[index] && index > 0) {
                    document.getElementById(`vendor-otp-${index - 1}`)?.focus();
                  }
                }}
              />
            ))}
          </div>

          {apiError && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '12px' }}>
              <span className="material-symbols-outlined" style={{ fontSize: '16px', color: '#ef4444' }}>error</span>
              <span style={{ fontSize: '13px', fontWeight: '600', color: '#ef4444' }}>{apiError}</span>
            </div>
          )}

          {existingAccount && (
            <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <div className="flex items-start gap-2">
                <span className="material-symbols-outlined text-[18px] text-amber-600">info</span>
                <div className="flex-1">
                  <p className="text-[13px] font-bold text-amber-900">{t('This number is already registered')}</p>
                  <p className="mt-1 text-[12.5px] font-medium leading-snug text-amber-800">
                    {existingAccount.message}
                  </p>
                </div>
              </div>
              {existingAccount.code === 'VENDOR_EXISTS' && (
                <button
                  type="button"
                  onClick={() => navigate('/vendor-app/login', { state: { phone } })}
                  className="mt-3 h-11 w-full cursor-pointer rounded-xl btn-primary-gradient text-[13px] font-bold text-white active:scale-[0.98]"
                >
                  {t('Log In to Continue')}
                </button>
              )}
            </div>
          )}

          <div style={{ marginTop: '14px' }}>
            <OtpTimerBar
              expirySeconds={otpTimers.expirySeconds}
              formattedExpiry={otpTimers.formattedExpiry}
              resendSeconds={otpTimers.resendSeconds}
              isExpired={otpTimers.isExpired}
              canResend={otpTimers.canResend}
              isResending={isResending}
              onResend={handleResendOtp}
              resendLabel="Resend OTP"
              t={t}
            />
          </div>

          <button
            onClick={handleVerifyAndCreate}
            disabled={otp.join('').length !== 4 || isLoading || otpTimers.isExpired}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
              width: '100%', height: '52px', marginTop: '18px',
              borderRadius: '14px', border: 'none',
              background: otp.join('').length === 4 && !isLoading && !otpTimers.isExpired
                ? 'linear-gradient(135deg, #16082f 0%, #3b0764 50%, #6000da 100%)'
                : '#e5e7eb',
              color: otp.join('').length === 4 && !isLoading && !otpTimers.isExpired ? '#fff' : '#9ca3af',
              fontWeight: '700', fontSize: '15px',
              cursor: otp.join('').length !== 4 || isLoading || otpTimers.isExpired ? 'not-allowed' : 'pointer',
              boxShadow: otp.join('').length === 4 && !otpTimers.isExpired ? '0 8px 24px rgba(96,0,218,0.28)' : 'none',
              fontFamily: 'inherit',
              transition: 'all 0.2s',
            }}
          >
            {isLoading
              ? <span style={{ width: '18px', height: '18px', borderRadius: '50%', border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', display: 'inline-block', animation: 'spin 0.7s linear infinite' }} />
              : <><span>{t('Verify & Create Account')}</span><span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_forward</span></>
            }
          </button>

          <button
            onClick={() => setPhase('form')}
            style={{
              display: 'block', width: '100%', marginTop: '12px',
              background: 'none', border: 'none',
              fontSize: '13px', fontWeight: '700', color: '#6b7280',
              cursor: 'pointer', textAlign: 'center', fontFamily: 'inherit',
            }}
          >
            ← {t('Change mobile number')}
          </button>
        </>
      )}
    </div>
  );
}
