import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'react-hot-toast';
import { AuthAPI } from '../../services/api';
import useOtpTimers from '../../hooks/useOtpTimers';
import OtpTimerBar from './OtpTimerBar';

/**
 * Self-service account deletion, shared by the customer and rider apps.
 *
 * Steps: eligibility check → choose mode (immediate / after 30 days) → OTP → done.
 * Props:
 *   role            'customer' | 'delivery_partner' (OTP role)
 *   phone           account phone, the OTP is sent here
 *   getEligibility  () => Promise<{ success, data }>
 *   deleteAccount   (body) => Promise<{ success, message }>
 *   onDeleted       () => void — log out and leave the app
 */
export default function DeleteAccountModal({ isOpen, onClose, role, phone, getEligibility, deleteAccount, onDeleted }) {
  const [step, setStep] = useState('loading'); // loading | blocked | choose | otp
  const [eligibility, setEligibility] = useState(null);
  const [mode, setMode] = useState('GRACE');
  const [reason, setReason] = useState('');
  const [ackForfeit, setAckForfeit] = useState(false);
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState(false);
  const otpTimers = useOtpTimers({ active: isOpen && step === 'otp' });

  useEffect(() => {
    if (!isOpen) return;
    setStep('loading');
    setMode('GRACE');
    setReason('');
    setAckForfeit(false);
    setOtp('');
    getEligibility()
      .then((res) => {
        setEligibility(res.data);
        setStep(res.data?.canDelete ? 'choose' : 'blocked');
      })
      .catch((err) => {
        toast.error(err?.response?.data?.message || 'Could not check your account. Try again.');
        onClose();
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Stop the page behind the modal from scrolling while it's open
  useEffect(() => {
    if (!isOpen) return undefined;
    const { body, documentElement: html } = document;
    const prev = { body: body.style.overflow, html: html.style.overflow };
    body.style.overflow = 'hidden';
    html.style.overflow = 'hidden';
    return () => {
      body.style.overflow = prev.body;
      html.style.overflow = prev.html;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const graceDays = eligibility?.gracePeriodDays || 30;
  const forfeit = Number(eligibility?.forfeitAmount || 0);

  const sendOtp = async () => {
    setBusy(true);
    try {
      const res = await AuthAPI.sendOtp({ phone, purpose: 'delete_account', role });
      otpTimers.startTimers(res);
      setOtp('');
      toast.success(`OTP sent to +91 ${phone}`);
      setStep('otp');
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not send OTP');
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (otpTimers.isExpired) {
      toast.error('OTP expired — please resend a new OTP');
      return;
    }
    setBusy(true);
    try {
      const res = await deleteAccount({ mode, otp, reason: reason.trim(), acknowledgeForfeit: ackForfeit });
      toast.success(res.message || 'Account deleted');
      onDeleted();
    } catch (err) {
      const data = err?.response?.data;
      if (data?.code === 'DELETION_BLOCKED' && data.data) {
        setEligibility(data.data);
        setStep('blocked');
      } else {
        toast.error(data?.message || 'Could not delete account');
      }
    } finally {
      setBusy(false);
    }
  };

  const ModeCard = ({ value, title, body }) => (
    <button
      type="button"
      onClick={() => setMode(value)}
      className={`w-full text-left p-3.5 rounded-2xl border-2 transition-colors cursor-pointer ${
        mode === value ? 'border-red-500 bg-red-50' : 'border-slate-200 bg-white hover:border-slate-300'
      }`}
    >
      <div className="flex items-center gap-2">
        <span className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${mode === value ? 'border-red-500' : 'border-slate-300'}`}>
          {mode === value && <span className="w-2 h-2 rounded-full bg-red-500" />}
        </span>
        <span className="font-bold text-[14px] text-slate-800">{title}</span>
      </div>
      <p className="text-[12px] text-slate-500 mt-1 ml-6 leading-relaxed">{body}</p>
    </button>
  );

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-4 bg-black/45 backdrop-blur-xs" onClick={() => !busy && onClose()}>
      <div
        className="bg-white rounded-3xl shadow-2xl p-6 w-full max-w-[400px] max-h-[90vh] overflow-y-auto overscroll-contain space-y-4 border border-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 shrink-0 rounded-full bg-red-500/10 flex items-center justify-center text-red-500 border border-red-500/20">
            <span className="material-symbols-outlined text-[22px]">person_remove</span>
          </div>
          <h3 className="font-display text-[18px] font-black text-slate-800">Delete account</h3>
        </div>

        {step === 'loading' && <p className="text-[13px] text-slate-500 py-6 text-center">Checking your account…</p>}

        {step === 'blocked' && (
          <>
            <p className="text-[13px] text-slate-600">Sort these out first, then come back to delete your account:</p>
            <ul className="space-y-2">
              {(eligibility?.blockers || []).map((b) => (
                <li key={b.code} className="flex gap-2 text-[13px] text-slate-700 bg-amber-50 border border-amber-200 rounded-xl p-3">
                  <span className="material-symbols-outlined text-[18px] text-amber-600">error</span>
                  <span>{b.message}</span>
                </li>
              ))}
            </ul>
            <button type="button" onClick={onClose} className="w-full py-2.5 rounded-xl font-bold text-[13px] text-slate-700 bg-slate-100 hover:bg-slate-200 cursor-pointer">
              OK
            </button>
          </>
        )}

        {step === 'choose' && (
          <>
            <div className="space-y-2.5">
              <ModeCard
                value="GRACE"
                title={`Delete after ${graceDays} days`}
                body={`Your account is deactivated now. Log in with OTP within ${graceDays} days to restore it. After that it's permanently deleted.`}
              />
              <ModeCard
                value="IMMEDIATE"
                title="Delete immediately"
                body="Your account is permanently deleted and your personal data removed right now. This can't be undone."
              />
            </div>

            {forfeit > 0 && (
              <label className="flex gap-2.5 items-start text-[12.5px] text-slate-700 bg-red-50 border border-red-200 rounded-xl p-3 cursor-pointer">
                <input type="checkbox" checked={ackForfeit} onChange={(e) => setAckForfeit(e.target.checked)} className="mt-0.5 accent-red-600" />
                <span>
                  I understand my remaining balance of <strong>₹{forfeit.toFixed(2)}</strong> is below the minimum withdrawal
                  and will be lost.
                </span>
              </label>
            )}

            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={2}
              placeholder="Why are you leaving? (optional)"
              className="w-full text-[13px] p-3 rounded-xl border border-slate-200 focus:border-slate-400 outline-none resize-none"
            />

            <div className="flex gap-3">
              <button type="button" disabled={busy} onClick={onClose} className="flex-1 py-2.5 rounded-xl font-bold text-[13px] text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 cursor-pointer disabled:opacity-50">
                Cancel
              </button>
              <button
                type="button"
                disabled={busy || (forfeit > 0 && !ackForfeit)}
                onClick={sendOtp}
                className="flex-1 py-2.5 rounded-xl font-bold text-[13px] text-white bg-red-600 hover:bg-red-700 cursor-pointer disabled:opacity-50"
              >
                {busy ? 'Sending…' : 'Continue'}
              </button>
            </div>
          </>
        )}

        {step === 'otp' && (
          <>
            <p className="text-[13px] text-slate-600">
              Enter the OTP sent to <strong>+91 {phone}</strong> to{' '}
              {mode === 'IMMEDIATE' ? <strong className="text-red-600">permanently delete</strong> : `deactivate`} your account.
            </p>
            <input
              type="tel"
              inputMode="numeric"
              autoFocus
              maxLength={6}
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
              placeholder="Enter OTP"
              className="w-full text-center tracking-[0.4em] text-[18px] font-bold p-3 rounded-xl border border-slate-200 focus:border-slate-400 outline-none"
            />
            <OtpTimerBar
              expirySeconds={otpTimers.expirySeconds}
              formattedExpiry={otpTimers.formattedExpiry}
              resendSeconds={otpTimers.resendSeconds}
              isExpired={otpTimers.isExpired}
              canResend={otpTimers.canResend}
              isResending={busy}
              onResend={sendOtp}
              compact
              resendLabel="Resend OTP"
            />
            <div className="flex gap-3">
              <button type="button" disabled={busy} onClick={() => setStep('choose')} className="flex-1 py-2.5 rounded-xl font-bold text-[13px] text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 cursor-pointer disabled:opacity-50">
                Back
              </button>
              <button
                type="button"
                disabled={busy || otp.length < 4 || otpTimers.isExpired}
                onClick={confirmDelete}
                className="flex-1 py-2.5 rounded-xl font-bold text-[13px] text-white bg-red-600 hover:bg-red-700 cursor-pointer disabled:opacity-50"
              >
                {busy ? 'Deleting…' : mode === 'IMMEDIATE' ? 'Delete now' : 'Deactivate'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  );
}
