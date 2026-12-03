import { useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import useAuthStore from '../../../store/useAuthStore';
import useLanguageStore from '../../../store/useLanguageStore';
import { VendorAPI } from '../../../services/api';
import useQrCode from '../../../hooks/useQrCode';
import useScrollLock from '../../../hooks/useScrollLock';
import { downloadImage, shareContent } from '../../../utils/exportUtils';
import { getCounterQrView } from '../utils/counterQrView';

/**
 * Counter QR standee. The QR is only ever built from the server's response,
 * which contains the vendor's OTP-verified UPI ID. If the server refuses (no
 * verified UPI ID) or the request fails, no QR is shown — there is no local
 * fallback, so a guessed or stale UPI ID can never end up on a printed standee.
 */
export default function VendorQRModal({ isOpen, onClose }) {
  const { t } = useLanguageStore();
  const navigate = useNavigate();
  const currentUser = useAuthStore((state) => state.currentUser) || {};
  const zeebacId = currentUser.zeebacId || '';

  useScrollLock(isOpen);

  const fetchQrToken = useCallback(async () => {
    const res = await VendorAPI.getQrToken();
    // A payable QR needs the server-issued UPI link; anything else is an error, never a fallback
    if (!res?.success || !res?.data?.upiUri) throw new Error('No Counter QR received');
    return res;
  }, []);

  const { qrImageUrl, isLoading: qrLoading, error: qrError, data: qrData, refresh: refreshQr } = useQrCode(fetchQrToken, isOpen);

  if (!isOpen) return null;

  const view = getCounterQrView({ qrImageUrl, isLoading: qrLoading, error: qrError });
  const needsUpi = view.state === 'NEEDS_UPI';
  const errorMessage = view.message ? t(view.message) : null;
  const canUseQr = view.canUseQr;
  const displayId = qrError?.response?.data?.data?.zeebacId || zeebacId;

  return createPortal(
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-3 sm:p-6 bg-black/60 backdrop-blur-sm animate-reveal m-0">
      <div className="bg-white w-full max-w-[340px] rounded-3xl p-4 sm:p-6 shadow-2xl relative mx-auto text-left max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain">
        <button
          type="button"
          onClick={onClose}
          className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full bg-slate-100 hover:bg-slate-200 transition-colors text-slate-600 cursor-pointer"
        >
          <span className="material-symbols-outlined text-[20px]">close</span>
        </button>

        <div className="flex flex-col items-center pt-1 text-center">
          <div className="w-11 h-11 rounded-2xl bg-purple-50 text-purple-700 flex items-center justify-center mb-3 border border-purple-100">
            <span className="material-symbols-outlined text-[24px]" style={{ fontVariationSettings: "'FILL' 1" }}>
              qr_code_2
            </span>
          </div>
          <h3 className="font-display font-bold text-[18px] text-slate-900 leading-tight">{t('Counter QR Standee')}</h3>
          <p className="text-[12px] text-slate-500 mt-1 mb-4 px-2">{t('Scan & Pay via PhonePe, Paytm, GPay or ZeeBac')}</p>

          <div className="bg-slate-50 border border-slate-200/90 rounded-2xl p-4 w-56 h-56 flex flex-col items-center justify-center shadow-inner mb-3 relative overflow-hidden">
            {canUseQr ? (
              <img src={qrImageUrl} alt="Store payment QR" className="w-full h-full object-contain" />
            ) : view.state === 'LOADING' ? (
              <div className="flex flex-col items-center gap-2">
                <div className="w-7 h-7 border-2 border-purple-300 border-t-purple-800 rounded-full animate-spin" />
                <span className="text-[11px] font-medium text-slate-500">{t('Generating QR...')}</span>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2.5 text-center p-1">
                <span className={`material-symbols-outlined text-[26px] ${needsUpi ? 'text-amber-500' : 'text-rose-500'}`}>
                  {needsUpi ? 'account_balance' : 'error'}
                </span>
                <span className={`text-[12px] font-medium leading-snug ${needsUpi ? 'text-slate-700' : 'text-rose-600'}`}>
                  {errorMessage || t('Could not generate your Counter QR.')}
                </span>
                {needsUpi ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      navigate('/vendor/profile?tab=bank');
                    }}
                    className="px-3 py-1.5 bg-slate-900 text-white text-[11.5px] font-semibold rounded-lg hover:bg-slate-800 cursor-pointer"
                  >
                    {t('Go to Bank Details')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={refreshQr}
                    className="px-3 py-1.5 bg-slate-900 text-white text-[11.5px] font-semibold rounded-lg hover:bg-slate-800 cursor-pointer"
                  >
                    {t('Retry')}
                  </button>
                )}
              </div>
            )}
          </div>

          {canUseQr && qrData?.payeeVpa && (
            <p className="text-[11px] text-slate-500 mb-2">
              {t('Payments go to')} <span className="font-mono text-slate-800">{qrData.payeeVpa}</span>
            </p>
          )}

          {canUseQr && qrData?.reprintRecommended && (
            <div className="w-full mb-3 p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11.5px] text-amber-900 text-left">
              {t('Your UPI ID has changed. Replace any standee printed earlier — it still pays')}{' '}
              <span className="font-mono">{qrData.previousVpa}</span>.
            </div>
          )}

          {displayId && (
            <div className="bg-slate-100 py-1 px-3 rounded-full flex items-center gap-2 mb-4">
              <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wider">{t('Store ID:')}</span>
              <span className="text-[11.5px] font-mono font-bold text-slate-900">{displayId}</span>
            </div>
          )}

          <div className="flex gap-2 w-full">
            <button
              type="button"
              onClick={() => canUseQr && downloadImage(qrImageUrl, `Zeebac_Counter_QR_${zeebacId}.png`)}
              disabled={!canUseQr}
              className="flex-1 py-2.5 px-3 bg-gradient-to-r from-[#16082f] to-[#6000da] hover:opacity-95 text-white rounded-xl font-bold text-[12px] flex items-center justify-center gap-1.5 shadow-xs active:scale-95 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-[15px]">download</span>
              <span>{t('Download')}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                canUseQr &&
                shareContent(
                  qrImageUrl,
                  `${currentUser?.storeName || 'ZeeBac Store'} QR`,
                  `Pay at ${currentUser?.storeName || 'my store'} (${zeebacId}) to earn instant cashback!`
                )
              }
              disabled={!canUseQr}
              className="flex-1 py-2.5 px-3 bg-white hover:bg-purple-50 text-purple-700 border border-purple-200 rounded-xl font-bold text-[12px] flex items-center justify-center gap-1.5 shadow-xs active:scale-95 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-[15px]">share</span>
              <span>{t('Share')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
