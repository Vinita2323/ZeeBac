import React, { useState, useEffect } from 'react';
import useLanguageStore from '../../../store/useLanguageStore';
import useAuthStore from '../../../store/useAuthStore';
import { validatePan, normalizePan } from '../../../utils/documentValidators';

const STORAGE_PREFIX = 'zeebac_vendor_paylater_';

export default function VendorPayLaterModal({ isOpen, onClose, vendor: vendorProp = null }) {
  const { t } = useLanguageStore();
  const vendorUser = useAuthStore((s) => s.vendorUser || s.currentUser) || {};
  const vendor = vendorProp || vendorUser;
  const vendorId = vendor?._id || vendor?.id || 'default';
  const storageKey = `${STORAGE_PREFIX}${vendorId}`;

  const [storePan, setStorePan] = useState('');
  const [storeName, setStoreName] = useState('');
  const [panError, setPanError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const activeStreakDays = 0;

  useEffect(() => {
    if (!isOpen) return;
    let saved = null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) saved = JSON.parse(raw);
    } catch {
      saved = null;
    }

    const existingPan = normalizePan(
      saved?.storePan || vendor?.panNumber || vendor?.pan || ''
    );
    setStoreName(saved?.storeName || vendor?.storeName || '');
    setStorePan(existingPan);
    setPanError(existingPan ? validatePan(existingPan) || '' : '');
    setSubmitted(Boolean(saved?.submitted));
  }, [isOpen, storageKey, vendor?.panNumber, vendor?.pan, vendor?.storeName]);

  if (!isOpen) return null;

  const handlePanChange = (value) => {
    const cleaned = value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    setStorePan(cleaned);
    if (panError) {
      setPanError(cleaned ? validatePan(cleaned) || '' : '');
    }
  };

  const handleClearPan = () => {
    setStorePan('');
    setPanError('');
  };

  const handleRemoveSubmission = () => {
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // ignore storage errors
    }
    setSubmitted(false);
    setStorePan('');
    setPanError('');
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    const normalizedPan = normalizePan(storePan);
    const err = validatePan(normalizedPan, { required: true });
    if (err) {
      setPanError(err);
      return;
    }
    setPanError('');
    setStorePan(normalizedPan);
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          storeName: storeName.trim(),
          storePan: normalizedPan,
          submitted: true,
        })
      );
    } catch {
      // ignore storage errors
    }
    setSubmitted(true);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs animate-fade-in text-left">
      <div
        className="bg-white rounded-3xl max-w-sm sm:max-w-md w-full max-h-[90dvh] overflow-y-auto shadow-2xl border border-outline-variant/20 relative animate-scale-up"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Subtle Dark Indigo Header */}
        <div className="bg-gradient-to-br from-[#0f172a] via-[#1e1b4b] to-[#312e81] text-white p-5 relative overflow-hidden">
          <button
            onClick={onClose}
            className="absolute top-3.5 right-3.5 w-7 h-7 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>

          <div className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400/20 border border-amber-300/30 text-amber-300 text-[10px] font-black uppercase tracking-wider mb-2">
            <span className="material-symbols-outlined text-[12px]">schedule</span>
            {t('Coming Soon • Vendor Credit')}
          </div>

          <h3 className="text-[19px] sm:text-[20px] font-black tracking-tight leading-snug">
            {t('Vendor Shop & Pay Later')}
          </h3>

          {/* Subdued Feature Callout */}
          <div className="mt-2 p-2.5 rounded-xl bg-white/10 backdrop-blur-xs border border-white/15">
            <p className="text-[12px] font-extrabold text-amber-300 leading-snug">
              {t('Maintain 30 days transactions & get credit limit upto ₹25,000')}
            </p>
            <p className="text-[10.5px] text-indigo-200/90 mt-0.5 leading-relaxed">
              {t('Maintain 30 days store transactions to unlock limit based on PAN & CIBIL score')}
            </p>
          </div>

          <div className="mt-3 pt-2.5 border-t border-white/15 flex items-center justify-between text-[11px]">
            <div>
              <p className="text-[9.5px] text-indigo-200 uppercase font-bold tracking-wider">{t('Credit Limit')}</p>
              <p className="text-[16px] font-black text-amber-300 leading-tight">{t('Upto ₹25,000')}</p>
            </div>
            <div className="text-right">
              <p className="text-[9.5px] text-indigo-200 uppercase font-bold tracking-wider">{t('Collateral')}</p>
              <p className="text-[14px] font-bold text-emerald-400 leading-tight">{t('0% (Collateral-Free)')}</p>
            </div>
          </div>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 space-y-3.5">
          {/* 30-Day Activity Progress */}
          <div className="p-3 rounded-2xl bg-indigo-50/70 border border-indigo-100">
            <div className="flex items-center justify-between text-[11px] mb-1">
              <span className="font-bold text-slate-800 flex items-center gap-1">
                <span className="material-symbols-outlined text-[15px] text-indigo-600">storefront</span>
                {t('30-Day Store Streak')}
              </span>
              <span className="font-black text-indigo-700">{activeStreakDays}/30 {t('Days')}</span>
            </div>
            <div className="w-full bg-slate-200 h-2 rounded-full overflow-hidden">
              <div
                className="bg-indigo-600 h-full rounded-full transition-all duration-500"
                style={{ width: `${Math.max(5, (activeStreakDays / 30) * 100)}%` }}
              />
            </div>
            <p className="text-[9.5px] text-slate-500 mt-1">
              {t('Log regular customer payments at your store or issue cashback.')}
            </p>
          </div>

          {/* Highlights */}
          <div className="grid grid-cols-2 gap-2 text-left">
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70">
              <div className="flex items-center gap-1.5 text-indigo-600 mb-0.5">
                <span className="material-symbols-outlined text-[16px]">inventory_2</span>
                <span className="text-[11px] font-bold text-slate-900">{t('Inventory Stock')}</span>
              </div>
              <p className="text-[9.5px] text-slate-500 leading-tight">{t('Purchase stock on credit')}</p>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70">
              <div className="flex items-center gap-1.5 text-emerald-600 mb-0.5">
                <span className="material-symbols-outlined text-[16px]">verified</span>
                <span className="text-[11px] font-bold text-slate-900">{t('PAN & CIBIL')}</span>
              </div>
              <p className="text-[9.5px] text-slate-500 leading-tight">{t('Instant paperless approval')}</p>
            </div>
          </div>

          {/* Form or Submitted State */}
          {submitted ? (
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-center space-y-2">
              <span className="material-symbols-outlined text-[24px] text-emerald-600">check_circle</span>
              <h4 className="text-[13px] font-bold text-emerald-900">{t('Store Registered for Early Access!')}</h4>
              <p className="text-[10.5px] text-emerald-700 leading-relaxed">
                {t('We have received your details. Once the feature goes live and you complete a 30-day streak, your ₹25,000 credit limit will be unlocked.')}
              </p>
              {storePan && (
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white border border-emerald-200 text-[11px] font-mono font-bold text-emerald-900">
                  <span>{storePan}</span>
                  <button
                    type="button"
                    onClick={handleRemoveSubmission}
                    className="text-rose-600 hover:underline font-sans text-[10.5px] font-bold cursor-pointer"
                  >
                    {t('Remove')}
                  </button>
                </div>
              )}
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSubmitted(false)}
                  className="flex-1 py-2 bg-white hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-xl font-bold text-[11px] transition-colors cursor-pointer"
                >
                  {t('Edit Details')}
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-[11px] transition-colors cursor-pointer"
                >
                  {t('Close')}
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-2.5 pt-1" noValidate>
              <div>
                <label className="text-[9.5px] font-bold uppercase tracking-wider text-slate-500 block mb-1">
                  {t('Store / Business Name')}
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Sharma General Store"
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  className="w-full h-9 px-3 bg-slate-50 rounded-xl border border-slate-200 text-[12px] font-medium text-slate-800 outline-none focus:border-indigo-600 focus:bg-white transition-all"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[9.5px] font-bold uppercase tracking-wider text-slate-500">
                    {t('Proprietor / Business PAN Card')}
                  </label>
                  {storePan && (
                    <button
                      type="button"
                      onClick={handleClearPan}
                      className="text-[10px] font-bold text-rose-600 hover:underline cursor-pointer"
                    >
                      {t('Remove')}
                    </button>
                  )}
                </div>
                <input
                  type="text"
                  required
                  maxLength={10}
                  placeholder="ABCDE1234F"
                  value={storePan}
                  onChange={(e) => handlePanChange(e.target.value)}
                  onBlur={() => setPanError(storePan ? validatePan(storePan) || '' : '')}
                  className={`w-full h-9 px-3 bg-slate-50 rounded-xl border text-[12px] font-bold font-mono tracking-wider text-slate-800 outline-none focus:bg-white transition-all uppercase ${
                    panError
                      ? 'border-red-400 focus:border-red-500'
                      : 'border-slate-200 focus:border-indigo-600'
                  }`}
                />
                {panError && (
                  <p className="text-[10.5px] font-semibold text-red-600 mt-1 flex items-center gap-1">
                    <span className="material-symbols-outlined text-[13px]">error</span>
                    <span>{panError}</span>
                  </p>
                )}
              </div>

              <button
                type="submit"
                className="w-full py-2.5 bg-indigo-900 hover:bg-indigo-950 text-white font-bold text-[12px] rounded-xl shadow-xs active:scale-95 transition-all cursor-pointer flex items-center justify-center gap-1"
              >
                <span className="material-symbols-outlined text-[15px]">notifications</span>
                <span>{t('Pre-Apply & Notify Me')}</span>
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
