import { useState, useEffect } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { DeliveryAPI, AuthAPI } from '../../../services/api';
import useDeliveryStore from '../../../store/useDeliveryStore';
import { toast } from 'react-hot-toast';
import useOtpTimers from '../../../hooks/useOtpTimers';
import OtpTimerBar from '../../../components/common/OtpTimerBar';

export default function DeliveryLoginScreen() {
  const navigate = useNavigate();
  const location = useLocation();
  const setAuth = useDeliveryStore((state) => state.setAuth);

  const [phone, setPhone] = useState(location.state?.phone || '');

  useEffect(() => {
    if (location.state?.phone) {
      setPhone(location.state.phone);
    }
  }, [location.state?.phone]);
  const [isLoading, setIsLoading] = useState(false);
  const [showOtpStep, setShowOtpStep] = useState(false);
  // Blank, not a pre-filled '1234': the OTP step is only reached when restoring
  // a deleted account, and that OTP is verified by the server.
  const [otp, setOtp] = useState('');
  const [notRegisteredError, setNotRegisteredError] = useState(false);
  // Inline validation shown under the number field, on this same screen.
  const [phoneError, setPhoneError] = useState('');
  // Account in its 30-day deletion grace period: { scheduledFor, otpSent }
  const [restoreState, setRestoreState] = useState(null);
  const otpTimers = useOtpTimers({ active: Boolean(showOtpStep && restoreState?.otpSent) });

  const sendRestoreOtp = async () => {
    setIsLoading(true);
    try {
      const res = await AuthAPI.sendOtp({ phone: phone.replace(/\D/g, '').slice(-10), purpose: 'login', role: 'delivery_partner' });
      setOtp('');
      otpTimers.startTimers(res);
      setRestoreState((s) => ({ ...s, otpSent: true }));
      toast.success(`OTP sent to +91 ${phone}`);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not send OTP');
    } finally {
      setIsLoading(false);
    }
  };

  // One login attempt, shared by the phone step and the restore step. Whatever
  // goes wrong is reported on whichever step the rider is looking at, rather
  // than moving them forward first and failing there.
  const attemptLogin = async ({ withRestore = false } = {}) => {
    setIsLoading(true);
    setNotRegisteredError(false);
    setPhoneError('');

    try {
      const cleanPhone = phone.replace(/\D/g, '').slice(-10);
      const res = await DeliveryAPI.login(
        withRestore ? { phone: cleanPhone, otp, restoreAccount: true } : { phone: cleanPhone }
      );

      if (res.success && res.data) {
        const { rider, token, applicationStatus } = res.data;
        setAuth(rider, token);

        if (applicationStatus === 'APPROVED') {
          toast.success(`Welcome back, ${rider.name}!`);
          navigate('/delivery/dashboard');
        } else {
          toast.success('Login successful. Checking application status...');
          navigate('/delivery/status');
        }
      } else {
        setPhoneError(res.message || 'Login failed');
      }
    } catch (err) {
      console.error('Rider login failed', err);
      if (err.response?.data?.code === 'ACCOUNT_PENDING_DELETION') {
        // The only path that needs an OTP: restoring takes a server-verified one.
        setRestoreState({ scheduledFor: err.response.data.data?.scheduledFor, otpSent: false });
        setShowOtpStep(true);
      } else if (err.response?.status === 404) {
        setNotRegisteredError(true);
      } else {
        setPhoneError(err.response?.data?.message || 'Login failed, please try again');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handlePhoneSubmit = async (e) => {
    e.preventDefault();
    const clean = phone.replace(/\D/g, '');
    if (clean.length !== 10) {
      setPhoneError('Please enter a valid 10-digit mobile number');
      return;
    }
    if (!/^[6-9]\d{9}$/.test(clean)) {
      setPhoneError('Indian mobile numbers start with 6, 7, 8 or 9');
      return;
    }
    // Checked here, on this screen. Previously the step advanced unconditionally
    // and an unregistered number only failed on the next screen.
    await attemptLogin();
  };

  const handleVerifyAndLogin = async (e) => {
    e.preventDefault();
    if (restoreState?.otpSent && otpTimers.isExpired) {
      setPhoneError('OTP has expired. Please resend a new OTP.');
      return;
    }
    await attemptLogin({ withRestore: Boolean(restoreState?.otpSent) });
  };

  return (
    <div className="mesh-gradient min-h-screen flex flex-col justify-center gap-6 p-4 sm:p-6 text-on-surface">
      {/* Top Brand Header */}
      <div className="text-center space-y-2">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-primary via-purple-700 to-indigo-800 text-white flex items-center justify-center mx-auto shadow-lg shadow-primary/25">
          <span className="material-symbols-outlined text-[32px]">two_wheeler</span>
        </div>
        <h1 className="font-display font-black text-[24px] text-slate-900 tracking-tight">
          Zeebac Delivery Partner
        </h1>
        <p className="text-[13px] text-slate-500 font-medium">
          Deliver orders, earn per trip, and track routes
        </p>
      </div>

      {/* What the partner gets. The page is a flex column with
          justify-between, so with only a header and a card it left a tall
          empty band down the middle of the screen. */}
      <div className="max-w-[420px] w-full mx-auto grid grid-cols-3 gap-2 py-4">
        {[
          { icon: 'payments', title: 'Earn per trip', sub: 'Paid for every delivery' },
          { icon: 'schedule', title: 'Flexible slots', sub: 'Book the hours you want' },
          { icon: 'account_balance_wallet', title: 'Fast payouts', sub: 'Straight to your account' },
        ].map((f) => (
          <div
            key={f.title}
            className="bg-white/70 backdrop-blur-sm border border-white/60 rounded-2xl px-2 py-3 text-center shadow-sm"
          >
            <span className="material-symbols-outlined text-[22px] text-primary">{f.icon}</span>
            <p className="text-[11.5px] font-black text-slate-800 mt-1 leading-tight">{f.title}</p>
            <p className="text-[10px] text-slate-500 leading-snug mt-0.5">{f.sub}</p>
          </div>
        ))}
      </div>

      {/* Main Card */}
      <div className="bg-white rounded-3xl p-6 sm:p-8 border border-slate-100 shadow-xl max-w-[420px] w-full mx-auto space-y-5">
        {!showOtpStep ? (
          <form onSubmit={handlePhoneSubmit} className="space-y-4 text-left">
            <div>
              <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1.5">
                Registered Mobile Number *
              </label>
              <div className="flex items-center gap-2">
                <span className="px-3.5 py-3 rounded-2xl bg-slate-100 text-[13px] font-bold text-slate-700 select-none">
                  +91
                </span>
                <input
                  type="tel"
                  maxLength={10}
                  value={phone}
                  onChange={(e) => {
                    setPhone(e.target.value.replace(/\D/g, ''));
                    setNotRegisteredError(false);
                    setPhoneError('');
                  }}
                  placeholder="98765 43210"
                  className="flex-1 py-3 px-4 rounded-2xl bg-slate-50 border border-slate-200 text-[15px] font-bold text-slate-900 focus:outline-none focus:border-primary transition-all font-mono"
                  autoFocus
                />
              </div>
            </div>

            {phoneError && (
              <p className="text-[11.5px] font-bold text-red-600 flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px]">error</span>
                {phoneError}
              </p>
            )}

            {notRegisteredError && (
              <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-left space-y-2">
                <p className="text-[12px] text-amber-800 font-medium">
                  No delivery partner account found for <strong>+91 {phone}</strong>. Register to become a partner.
                </p>
                <Link
                  to="/delivery/onboarding"
                  className="w-full py-2.5 rounded-xl btn-primary-gradient text-white text-center font-bold text-[12px] shadow-sm flex items-center justify-center gap-1"
                >
                  <span className="material-symbols-outlined text-[16px]">app_registration</span>
                  <span>Register Now</span>
                </Link>
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading || phone.length < 10}
              className="w-full py-3.5 rounded-2xl btn-primary-gradient text-white font-bold text-[14px] shadow-lg shadow-primary/25 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <span>Login</span>
                  <span className="material-symbols-outlined text-[18px]">arrow_forward</span>
                </>
              )}
            </button>

            {/* Registration Banner */}
            <div className="pt-2 border-t border-slate-100 text-center space-y-2">
              <p className="text-[12px] text-slate-500">Want to earn as a ZeeBac Delivery Partner?</p>
              <Link
                to="/delivery/onboarding"
                className="w-full py-3 px-4 rounded-2xl bg-purple-50 text-primary border border-purple-200 font-bold text-[13px] hover:bg-purple-100 transition-colors flex items-center justify-center gap-1.5"
              >
                <span className="material-symbols-outlined text-[18px]">person_add</span>
                <span>Register as Delivery Partner</span>
              </Link>
            </div>
          </form>
        ) : (
          <form onSubmit={handleVerifyAndLogin} className="space-y-4 text-left">
            <div className="text-center space-y-1">
              <p className="text-[13px] font-bold text-slate-800">Restore account for +91 {phone}</p>
              <p className="text-[11.5px] text-slate-500">Confirm with the OTP sent to this number</p>
            </div>

            <div>
              <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1.5 text-center">
                Enter 4-Digit OTP
              </label>
              <input
                type="text"
                maxLength={4}
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                placeholder="----"
                className="w-full py-3 text-center text-[22px] tracking-[1em] font-black rounded-2xl bg-slate-50 border-2 border-primary/40 focus:border-primary outline-none font-mono"
                autoFocus
              />
            </div>

            {restoreState && (
              <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-left space-y-2">
                <p className="text-[12px] text-amber-800 font-medium">
                  {restoreState.otpSent
                    ? 'Enter the OTP we just sent, then tap Verify & Login to restore your account.'
                    : `This account is scheduled for deletion${restoreState.scheduledFor ? ` on ${new Date(restoreState.scheduledFor).toLocaleDateString()}` : ''}. Restore it to keep delivering?`}
                </p>
                {!restoreState.otpSent && (
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={sendRestoreOtp}
                    className="w-full py-2.5 rounded-xl btn-primary-gradient text-white font-bold text-[12px] shadow-sm cursor-pointer disabled:opacity-50"
                  >
                    Send OTP to restore account
                  </button>
                )}
              </div>
            )}

            {phoneError && (
              <p className="text-[11.5px] font-bold text-red-600 flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px]">error</span>
                {phoneError}
              </p>
            )}

            {restoreState?.otpSent && (
              <OtpTimerBar
                expirySeconds={otpTimers.expirySeconds}
                formattedExpiry={otpTimers.formattedExpiry}
                resendSeconds={otpTimers.resendSeconds}
                isExpired={otpTimers.isExpired}
                canResend={otpTimers.canResend}
                isResending={isLoading}
                onResend={sendRestoreOtp}
                compact
                resendLabel="Resend OTP"
              />
            )}

            <button
              type="submit"
              disabled={isLoading || otp.length < 4 || (restoreState?.otpSent && otpTimers.isExpired)}
              className="w-full py-3.5 rounded-2xl btn-primary-gradient text-white font-bold text-[14px] shadow-lg shadow-primary/25 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <span className="material-symbols-outlined text-[18px]">check_circle</span>
                  <span>Verify &amp; Restore</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setShowOtpStep(false);
                setNotRegisteredError(false);
                setPhoneError('');
                setRestoreState(null);
              }}
              className="w-full py-2 text-center text-xs font-bold text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Change Mobile Number
            </button>
          </form>
        )}

        {/* Delivery partner legal documents (managed by admin) */}
        <p className="text-center text-[11px] text-slate-400 pt-3">
          By continuing, you agree to our{' '}
          <Link to="/terms/delivery" className="underline hover:text-slate-600">Terms</Link> &{' '}
          <Link to="/privacy/delivery" className="underline hover:text-slate-600">Privacy Policy</Link>
        </p>
      </div>

    </div>
  );
}
