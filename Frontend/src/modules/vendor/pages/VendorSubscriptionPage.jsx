import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { VendorAPI } from '../../../services/api';
import useAuthStore from '../../../store/useAuthStore';
import useLanguageStore from '../../../store/useLanguageStore';
import OrderUsageCard from '../components/OrderUsageCard';
import OrderDuesBanner from '../components/OrderDuesBanner';
import useScrollLock from '../../../hooks/useScrollLock';

// Mirrors the backend's extraChargeLabel(): a flat charge is rupees, a
// percentage one is a share of the order's item subtotal.
const extraChargeLabel = (amount, type, t = (s) => s) =>
  String(type || '').toUpperCase() === 'PERCENT'
    ? `${Number(amount || 0)}% ${t('of order value')}`
    : `₹${Number(amount || 0)}`;

import { withRazorpayRedirect, consumeRazorpayReturn } from '../../../utils/razorpayRedirect';

const loadRazorpayScript = () => {
  return new Promise((resolve) => {
    if (window.Razorpay) {
      resolve(true);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
};

export default function VendorSubscriptionPage({ standalone = false } = {}) {
  const navigate = useNavigate();
  const { t } = useLanguageStore();
  const updateProfile = useAuthStore((state) => state.updateProfile);
  const currentUser = useAuthStore((state) => state.currentUser) || {};
  const [loading, setLoading] = useState(true);
  const [plans, setPlans] = useState([]);
  const [bonusDays, setBonusDays] = useState(0);
  const [subStatus, setSubStatus] = useState(null);
  const [successMessage, setSuccessMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  // Payment Modal State
  const [paymentModalPlan, setPaymentModalPlan] = useState(null);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [paymentStepMessage, setPaymentStepMessage] = useState('');
  const [modalError, setModalError] = useState('');

  // Keep the page behind the payment modal from scrolling
  useScrollLock(Boolean(paymentModalPlan));

  // Back from the bank page (Razorpay redirect mode): finish the plan purchase.
  useEffect(() => {
    const ret = consumeRazorpayReturn('vendor_subscription');
    if (!ret) return;
    const { planId, planType, planName } = ret.context;
    if (ret.status !== 'success') {
      setErrorMessage(ret.reason || 'Razorpay payment failed or was declined.');
      if (ret.response.razorpay_order_id) {
        VendorAPI.cancelSubscriptionRazorpayOrder({
          razorpay_order_id: ret.response.razorpay_order_id,
          reason: ret.reason || 'Payment failed',
        }).catch(() => {});
      }
      return;
    }
    VendorAPI.verifySubscriptionRazorpayPayment({ ...ret.response, planId, planType })
      .then(async (verifyRes) => {
        if (!verifyRes.success) throw new Error(verifyRes.message || 'Payment verification failed.');
        setSuccessMessage(verifyRes.message || `Your ${planName || planType} plan was purchased.`);
        updateProfile({ subscription: verifyRes.data });
        await loadData();
      })
      .catch((err) => setErrorMessage(err.response?.data?.message || err.message || 'Payment verification failed. Please contact support.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadData = async () => {
    setLoading(true);
    setErrorMessage('');
    try {
      const [plansRes, statusRes] = await Promise.all([
        VendorAPI.getSubscriptionPlans(),
        VendorAPI.getSubscriptionStatus(),
      ]);

      if (plansRes.success) {
        setPlans(plansRes.data);
        setBonusDays(Number(plansRes.newVendorBonusDays) || 0);
      }
      if (statusRes.success) {
        setSubStatus(statusRes.data);
      }
    } catch (error) {
      console.error('Failed to fetch subscription details:', error);
      setErrorMessage(error.response?.data?.message || 'Failed to load subscription details.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const openPaymentModal = (plan) => {
    setPaymentModalPlan(plan);
    setModalError('');
    setPaymentStepMessage('');
  };

  const closePaymentModal = () => {
    if (isProcessingPayment) return;
    setPaymentModalPlan(null);
    setModalError('');
    setPaymentStepMessage('');
  };

  // ─── 1. Pay via Razorpay ───
  const handlePayViaRazorpay = async () => {
    if (!paymentModalPlan || isProcessingPayment) return;
    setIsProcessingPayment(true);
    setModalError('');
    setPaymentStepMessage('Creating Razorpay order...');

    let createdOrderId = null;

    try {
      const scriptLoaded = await loadRazorpayScript();
      if (!scriptLoaded) {
        throw new Error('Failed to load Razorpay SDK. Please check your internet connection.');
      }

      const orderRes = await VendorAPI.createSubscriptionRazorpayOrder({
        planId: paymentModalPlan._id,
        planType: paymentModalPlan.planType,
      });

      if (!orderRes.success || !orderRes.data?.orderId) {
        throw new Error(orderRes.message || 'Failed to create subscription order.');
      }

      const { orderId, amount, key, planType } = orderRes.data;
      createdOrderId = orderId;

      setPaymentStepMessage('Opening Razorpay checkout...');

      const options = {
        key: key || import.meta.env.VITE_RAZORPAY_KEY_ID || 'rzp_test_Tk8Eo3bZcaGXrc',
        amount: Math.round(amount * 100),
        currency: 'INR',
        name: 'ZeeBac',
        description: `${planType} Plan Subscription`,
        order_id: orderId,
        handler: async function (response) {
          setPaymentStepMessage('Payment is verifying...');
          try {
            const verifyRes = await VendorAPI.verifySubscriptionRazorpayPayment({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              planId: paymentModalPlan._id,
              planType,
            });

            if (verifyRes.success) {
              // Server says whether the plan is active now or scheduled after the current one
              setSuccessMessage(verifyRes.message || `Your ${paymentModalPlan.name || planType} plan was purchased.`);
              updateProfile({ subscription: verifyRes.data });
              closePaymentModal();
              await loadData();
            } else {
              setModalError(verifyRes.message || 'Payment verification failed.');
            }
          } catch (err) {
            console.error('Razorpay verification error:', err);
            setModalError(err.response?.data?.message || 'Payment verification failed. Please contact support.');
          } finally {
            setIsProcessingPayment(false);
            setPaymentStepMessage('');
          }
        },
        modal: {
          ondismiss: async function () {
            setIsProcessingPayment(false);
            setPaymentStepMessage('');
            if (createdOrderId) {
              await VendorAPI.cancelSubscriptionRazorpayOrder({
                razorpay_order_id: createdOrderId,
                reason: 'Checkout modal dismissed by user',
              }).catch(() => {});
            }
          },
        },
        prefill: {
          name: currentUser.storeName || currentUser.ownerName || 'Vendor',
          contact: currentUser.phone || '',
          email: currentUser.email || '',
        },
        theme: {
          color: '#7E3AF2',
        },
      };

      // Same tab, not a popup: netbanking pages go blank in popup windows.
      const rzp = new window.Razorpay(
        withRazorpayRedirect(options, 'vendor_subscription', {
          planId: paymentModalPlan._id,
          planType,
          planName: paymentModalPlan.name,
        })
      );
      rzp.on('payment.failed', async function (response) {
        setIsProcessingPayment(false);
        setModalError(response.error?.description || 'Razorpay payment failed or was declined.');
        if (createdOrderId) {
          await VendorAPI.cancelSubscriptionRazorpayOrder({
            razorpay_order_id: createdOrderId,
            reason: response.error?.description || 'Payment failed',
          }).catch(() => {});
        }
      });

      rzp.open();
    } catch (err) {
      console.error('Razorpay payment error:', err);
      setModalError(err.response?.data?.message || err.message || 'Payment initiation failed.');
      setIsProcessingPayment(false);
      setPaymentStepMessage('');
    }
  };

  // ─── 2. Pay From Vendor Wallet ───
  const handlePayFromWallet = async () => {
    if (!paymentModalPlan || isProcessingPayment) return;
    setIsProcessingPayment(true);
    setModalError('');
    setPaymentStepMessage('Validating balance and deducting from wallet...');

    try {
      const res = await VendorAPI.paySubscriptionFromWallet({
        planId: paymentModalPlan._id,
        planType: paymentModalPlan.planType,
      });

      if (res.success) {
        setSuccessMessage(res.message || `Your ${paymentModalPlan.name || paymentModalPlan.planType} plan was purchased from your wallet.`);
        updateProfile({ subscription: res.data?.subscription });
        closePaymentModal();
        await loadData();
      } else {
        setModalError(res.message || 'Failed to pay from wallet.');
      }
    } catch (err) {
      console.error('Wallet payment error:', err);
      const msg = err.response?.data?.message || 'Wallet payment failed. Please check your balance.';
      setModalError(msg);
    } finally {
      setIsProcessingPayment(false);
      setPaymentStepMessage('');
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] space-y-3">
        <div className="w-10 h-10 border-3 border-primary/20 border-t-primary rounded-full animate-spin" />
        <p className="text-body-sm text-gray-500 font-medium">Loading subscription plans...</p>
      </div>
    );
  }

  const isBrand = subStatus?.shopType === 'Chain & Brand';
  const effectiveStatus = subStatus?.effectiveStatus || 'NONE';
  const inGrace = Boolean(subStatus?.inGracePeriod);
  const hoursLeft = subStatus?.hoursRemainingInGrace || 0;
  const isSubActive = Boolean(subStatus?.isSubActive);
  const isStoreVisible = Boolean(subStatus?.isStoreVisible);
  const walletBalance = subStatus?.walletBalance ?? 0;
  // Two different numbers were both being read off `walletBalance`:
  //   - the cashback fund (welcome + earned + purchased coins), which is what
  //     the "cashback paused" notice is about; and
  //   - the payable balance (cash earnings + purchased coins), which is the
  //     only money a subscription can actually be charged to.
  // Gating "Pay from Wallet" on the total let the button light up on coins the
  // server will not spend, so the payment failed with "insufficient wallet
  // balance" on a balance the screen had just shown as sufficient.
  const cashbackBalance = subStatus?.cashbackCoinsAvailable ?? walletBalance;
  const spendableBalance = subStatus?.spendableBalance ?? walletBalance;
  const nonSpendableCoins = subStatus?.nonSpendableCoins ?? 0;

  // Bonus length is set by the admin; 0 means the offer is switched off.
  const isBonusEligible = Boolean(subStatus?.isNewUserBonusEligible) && bonusDays > 0;

  // Order-based tiers (sorted by the server). Legacy duration plans only show if no tier exists.
  const tierPlans = plans.filter((p) => p.tierCode);
  const visiblePlans = tierPlans.length ? tierPlans : plans;
  const scheduledPlans = subStatus?.scheduledPlans || [];
  const fmtDate = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  // A new purchase starts after everything already running or queued
  const nextStartDate = scheduledPlans.length
    ? scheduledPlans[scheduledPlans.length - 1].expiresAt
    : isSubActive
    ? subStatus?.expiresAt
    : null;
  const isCurrentPlan = (p) => isSubActive && Boolean(p.tierCode) && p.tierCode === subStatus?.tierCode;

  return (
    <div className={`w-full text-left ${standalone ? 'min-h-screen bg-[#f8f9fc]' : 'animate-reveal'}`}>
      {/* Fixed/Sticky Header */}
      <header
        className={`sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-outline-variant/15 shadow-xs ${
          standalone
            ? 'px-3 sm:px-6 py-3'
            : '-mx-3 sm:-mx-4 md:-mx-6 lg:-mx-8 -mt-3 sm:-mt-4 md:-mt-6 lg:-mt-8 px-3 sm:px-4 md:px-6 lg:px-8 py-2.5 sm:py-3.5'
        }`}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => navigate('/vendor')}
              className="md:hidden w-9 h-9 shrink-0 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant active:scale-95 cursor-pointer"
              aria-label={t('Back to Dashboard')}
            >
              <span className="material-symbols-outlined text-primary text-[22px]">arrow_back</span>
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="font-display text-[17px] sm:text-[22px] font-black text-gray-900 tracking-tight truncate">
                  {t('Store Subscription')}
                </h1>
                <span className="px-2 py-0.5 rounded-full text-[10px] sm:text-[10.5px] font-bold uppercase tracking-wider bg-purple-100 text-purple-700 border border-purple-200 shrink-0">
                  {isBrand ? t('Chain & Brand') : t('Independent Store')}
                </span>
              </div>
              <p className="hidden md:block text-[12.5px] text-gray-500 mt-0.5 truncate">
                {t('Choose a plan to keep your store active, visible on map/search listings, and eligible for customer cashbacks.')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => navigate('/vendor')}
            className="hidden md:flex shrink-0 px-4 py-2 rounded-xl border border-gray-200 bg-white text-gray-700 font-bold text-[13px] hover:bg-gray-50 transition-colors items-center gap-1.5 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]">arrow_back</span>
            {t('Dashboard')}
          </button>
        </div>
      </header>

      <div className={`space-y-6 pb-12 ${standalone ? 'px-3 sm:px-6 pt-4 max-w-7xl mx-auto' : 'pt-4 sm:pt-5'}`}>
      {/* Mobile intro line (kept below sticky bar so the header stays compact) */}
      <p className="md:hidden text-[13px] text-gray-500 leading-snug">
        {t('Choose a plan to keep your store active, visible on map/search listings, and eligible for customer cashbacks.')}
      </p>

      {/* Notifications / Feedback */}
      {successMessage && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-2xl flex items-center gap-3 animate-reveal">
          <span className="material-symbols-outlined text-emerald-600 text-[24px]">verified</span>
          <div className="flex-1 text-[13.5px] font-semibold">{successMessage}</div>
        </div>
      )}

      {errorMessage && (
        <div className="p-4 bg-red-50 border border-red-200 text-red-800 rounded-2xl flex items-center gap-3 animate-reveal">
          <span className="material-symbols-outlined text-red-600 text-[24px]">error</span>
          <div className="flex-1 text-[13.5px] font-semibold">{errorMessage}</div>
        </div>
      )}

      {/* Welcome Bonus for New Merchants Banner */}
      {isBonusEligible && (
        <div className="bg-gradient-to-r from-emerald-500/15 via-teal-500/10 to-indigo-500/10 border-2 border-emerald-500/40 rounded-3xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm animate-reveal">
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center font-bold text-2xl shadow-md shrink-0">
              🎁
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-display text-[17px] font-black text-gray-900">
                  {t('Welcome Offer')}: +{bonusDays} {t('Days Extra Validity Free!')}
                </h3>
                <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-300">
                  {t('New Merchant Special')}
                </span>
              </div>
              <p className="text-[13px] text-gray-600 mt-1 leading-relaxed">
                {t('Purchase your first subscription today and automatically receive')} +{bonusDays} {t('bonus days added to your plan validity upon checkout!')}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Current Status Banner */}
      <div className="bg-white rounded-3xl p-6 border border-outline-variant/15 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-gray-100">
          <div>
            <p className="text-[11px] font-bold text-gray-400 uppercase tracking-widest">
              {t('Current Subscription Status')}
            </p>
            <div className="flex items-center gap-2 mt-1">
              {isSubActive ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  {t('Active')} · {subStatus?.planName || t(`${subStatus?.planType} Plan`)}
                </span>
              ) : inGrace ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-bold bg-amber-100 text-amber-800 border border-amber-200">
                  <span className="w-2 h-2 rounded-full bg-amber-500 animate-ping" />
                  {t('Expired · 24-Hour Grace Period Active')} ({hoursLeft}h left)
                </span>
              ) : effectiveStatus === 'EXPIRED' ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-bold bg-red-100 text-red-800 border border-red-200">
                  <span className="w-2 h-2 rounded-full bg-red-500" />
                  {t('Subscription Expired · Store Hidden')}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-bold bg-gray-100 text-gray-700 border border-gray-200">
                  <span className="w-2 h-2 rounded-full bg-gray-400" />
                  {t('No Active Subscription · Store Hidden')}
                </span>
              )}

              <span className={`px-2.5 py-0.5 rounded-md text-[11px] font-bold ${isStoreVisible ? 'bg-blue-50 text-blue-700' : 'bg-gray-100 text-gray-600'}`}>
                {isStoreVisible ? t('Visible on Map & Search') : t('Hidden from Discovery')}
              </span>
            </div>
          </div>

          <div className="text-left sm:text-right">
            <p className="text-[11px] font-bold text-gray-400 uppercase tracking-widest">
              {t('Cashback Wallet Balance')}
            </p>
            <p className={`text-[18px] font-black mt-0.5 ${cashbackBalance <= 0 ? 'text-red-600' : 'text-purple-700'}`}>
              ₹{cashbackBalance.toLocaleString('en-IN')}
            </p>
          </div>
        </div>

        {/* Status explanation messages */}
        {isSubActive && subStatus?.expiresAt && (
          <div className="rounded-xl border border-gray-200 divide-y divide-gray-100 text-[13px]">
            <div className="p-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[11px] text-gray-500">{t('Current plan')}</p>
                <p className="font-bold text-gray-900">{subStatus?.planName || subStatus?.planType}</p>
              </div>
              <div className="text-right text-gray-600">
                {subStatus?.startDate && <span>{fmtDate(subStatus.startDate)} – </span>}
                <strong className="text-gray-900">{fmtDate(subStatus.expiresAt)}</strong>
              </div>
            </div>
            {scheduledPlans.map((sp, i) => (
              <div key={sp.id || i} className="p-3 flex flex-wrap items-center justify-between gap-2 bg-gray-50/60">
                <div>
                  <p className="text-[11px] text-gray-500">{i === 0 ? t('Scheduled next') : t('Scheduled')}</p>
                  <p className="font-bold text-gray-900">{sp.planName}</p>
                  {sp.freeOrdersPerMonth != null && (
                    <p className="text-[11px] text-gray-500">
                      {sp.freeOrdersPerMonth} {t('free orders/month')} · {extraChargeLabel(sp.extraChargePerOrder, sp.extraChargeType, t)} {t('per extra order')}
                    </p>
                  )}
                </div>
                <div className="text-right text-gray-600">
                  <p>
                    {t('Starts')} <strong className="text-gray-900">{fmtDate(sp.startsAt)}</strong>
                  </p>
                  <p className="text-[12px]">
                    {t('Expires')} {fmtDate(sp.expiresAt)}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}

        {inGrace && (
          <div className="p-3.5 bg-amber-50 rounded-xl border border-amber-200 text-[13px] text-amber-900 space-y-1">
            <p className="font-bold flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[18px] text-amber-700">warning</span>
              {t('24-Hour Renewal Grace Period Active')} ({hoursLeft} {t('hours remaining')})
            </p>
            <p className="text-[12.5px] text-amber-800">
              {t('Your subscription has expired. Your store is temporarily still visible on map/search, but cashback is blocked until renewed. If not renewed within 24 hours, your store will be hidden.')}
            </p>
          </div>
        )}

        {!isSubActive && !inGrace && (
          <div className="p-3.5 bg-rose-50 rounded-xl border border-rose-200 text-[13px] text-rose-900 space-y-1">
            <p className="font-bold flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[18px] text-rose-700">visibility_off</span>
              {t('Store is Currently Inactive / Hidden')}
            </p>
            <p className="text-[12.5px] text-rose-800">
              {t('Your store does not appear in customer searches or map listings. Choose a payment method below to activate your store instantly.')}
            </p>
          </div>
        )}

        {cashbackBalance <= 0 && (
          <div className="p-3.5 bg-amber-50/80 rounded-xl border border-amber-200/80 text-[12.5px] text-amber-900 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-amber-700 text-[18px]">account_balance_wallet</span>
              <span><strong>{t('Notice:')}</strong> {t('Notice: Cashback wallet balance is ₹0. Cashback requests are paused until you recharge.')}</span>
            </div>
            <button
              onClick={() => navigate('/vendor/wallet')}
              className="px-3 py-1 bg-white text-amber-800 font-bold rounded-lg border border-amber-300 text-[11px] hover:bg-amber-100 shrink-0 cursor-pointer"
            >
              {t('Recharge Wallet')}
            </button>
          </div>
        )}
      </div>

      {/* Unpaid extra-order charges (hidden when nothing is owed) */}
      <OrderDuesBanner />

      {/* Current cycle order usage */}
      {isSubActive && <OrderUsageCard />}

      {/* Plan Cards Grid */}
      <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-5 pt-2">
        {visiblePlans.map((plan) => {
          const current = isCurrentPlan(plan);
          return (
            <div
              key={plan._id || plan.planType}
              className={`bg-white rounded-3xl p-6 border-2 transition-all flex flex-col justify-between shadow-sm relative ${
                current ? 'border-emerald-400 ring-2 ring-emerald-500/15' : 'border-gray-200/80 hover:border-gray-300'
              }`}
            >
              {current && (
                <div className="absolute -top-3 right-6 bg-emerald-600 text-white text-[10.5px] font-black tracking-wider uppercase px-3 py-0.5 rounded-full shadow-md">
                  {t('Your Plan')}
                </div>
              )}
              <div className="space-y-4">
                <div>
                  <h3 className="text-[18px] font-black text-gray-900">{t(plan.name)}</h3>
                  <div className="mt-1">
                    <span className="text-[26px] font-black text-gray-900">₹{Number(plan.price).toLocaleString('en-IN')}</span>
                    <span className="text-[11.5px] text-gray-400 font-bold">
                      {' / '}
                      {plan.durationDays === 30 ? t('month') : `${plan.durationDays} ${t('Days')}`}
                    </span>
                  </div>
                </div>

                {plan.tierCode && (
                  <div className="p-3 rounded-2xl bg-purple-50 border border-purple-100 space-y-1">
                    <div className="flex justify-between text-[12.5px]">
                      <span className="text-gray-600">{t('Free orders / month')}</span>
                      <strong className="text-gray-900">{plan.freeOrdersPerMonth ?? t('Unlimited')}</strong>
                    </div>
                    {plan.freeOrdersPerMonth != null && (
                      <div className="flex justify-between text-[12.5px]">
                        <span className="text-gray-600">{t('After limit, per order')}</span>
                        <strong className="text-purple-700">{extraChargeLabel(plan.extraChargePerOrder, plan.extraChargeType, t)}</strong>
                      </div>
                    )}
                  </div>
                )}

                {isBonusEligible && (
                  <div className="p-2.5 bg-emerald-50 rounded-xl border border-emerald-200 flex items-center gap-2">
                    <span className="material-symbols-outlined text-emerald-600 text-[18px]">card_giftcard</span>
                    <span className="text-[11.5px] font-bold text-emerald-800">
                      +{bonusDays} {t('Days Bonus')} = {(plan.durationDays || 30) + bonusDays} {t('Days Total')}
                    </span>
                  </div>
                )}

                <hr className="border-gray-100" />

                <div className="space-y-2.5">
                  <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">{t('Plan Highlights')}</p>
                  {(plan.displayFeatures || plan.features || []).map((feat, i) => (
                    <div key={i} className="flex items-start gap-2.5 text-[13px] text-gray-700">
                      <span className="material-symbols-outlined text-emerald-600 text-[18px]">check_circle</span>
                      <span>{t(feat)}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="pt-6">
                <button
                  onClick={() => openPaymentModal(plan)}
                  className="w-full py-3 rounded-2xl bg-gray-900 text-white font-bold text-[14px] hover:bg-black active:scale-[0.98] transition-all cursor-pointer shadow-md flex items-center justify-center gap-2"
                >
                  <span className="material-symbols-outlined text-[18px]">payment</span>
                  <span>
                    {current ? t('Renew') : t('Choose')} (₹{Number(plan.price).toLocaleString('en-IN')})
                  </span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <p className="text-[12px] text-gray-500">
        {t(
          'Only successfully completed (delivered) orders count toward your limit. Placed, pending, rejected, cancelled and failed orders are never counted. Your billing cycle runs monthly from your activation date and the free limit resets automatically each cycle.'
        )}
      </p>

      {/* ─── PAYMENT SELECTION MODAL ─── */}
      {paymentModalPlan &&
        createPortal(
          <div
            className="fixed inset-0 z-[9999] bg-black/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
            onClick={() => !isProcessingPayment && closePaymentModal()}
          >
            <div
              className="bg-white rounded-3xl max-w-md w-full shadow-2xl border border-gray-100 flex flex-col max-h-[calc(100dvh-2rem)] overflow-hidden animate-reveal"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div className="p-4 sm:p-5 bg-gradient-to-br from-[#16082f] via-[#2a0845] to-[#6000da] text-white relative shrink-0 text-left">
                <button
                  onClick={closePaymentModal}
                  disabled={isProcessingPayment}
                  className="absolute top-4 right-4 w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition-colors disabled:opacity-40 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]">close</span>
                </button>

                <div className="flex items-center gap-2 mb-1">
                  <span className="material-symbols-outlined text-[20px] text-purple-300">verified</span>
                  <span className="text-[12px] font-bold tracking-wider uppercase text-purple-200">
                    {t('Select Payment Method')}
                  </span>
                </div>
                <h3 className="text-[21px] font-black tracking-tight text-white pr-8">
                  {paymentModalPlan.name ? t(paymentModalPlan.name) : t(`${paymentModalPlan.planType} Plan`)}
                </h3>
                <div className="text-[13px] text-purple-200/90 mt-1 space-y-0.5">
                  <div>
                    {t('Amount payable:')} <strong className="text-white text-[16px]">₹{paymentModalPlan.price.toLocaleString('en-IN')}</strong>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span>{t('Validity:')} <strong>{paymentModalPlan.durationDays || 30} {t('Days')}</strong></span>
                    {isBonusEligible && (
                      <span className="px-2 py-0.2 rounded-md bg-emerald-500/30 text-emerald-200 border border-emerald-400/40 text-[11px] font-black">
                        +{bonusDays} {t('Days')} {t('New Merchant Special')} = {(paymentModalPlan.durationDays || 30) + bonusDays} {t('Days')}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Modal Body */}
              <div className="p-4 sm:p-5 space-y-4 text-left overflow-y-auto overscroll-contain flex-1">
              {nextStartDate && (
                <div className="p-3.5 bg-blue-50 border border-blue-200 text-blue-900 rounded-xl text-[12.5px]">
                  <p className="font-bold">{t('This plan will start on')} {fmtDate(nextStartDate)}</p>
                  <p className="mt-0.5">
                    {t('Your current plan and its benefits continue unchanged until then. The new plan gets its full validity from its start date.')}
                  </p>
                </div>
              )}
              {modalError && (
                <div className="p-3.5 bg-red-50 border border-red-200 text-red-700 rounded-xl text-[12.5px] font-semibold flex items-start gap-2">
                  <span className="material-symbols-outlined text-[18px] text-red-500 shrink-0">error</span>
                  <span>{modalError}</span>
                </div>
              )}

              {paymentStepMessage && (
                <div className="p-3 bg-purple-50 border border-purple-200 text-purple-800 rounded-xl text-[12.5px] flex items-center gap-2">
                  <div className="w-4 h-4 border-2 border-purple-600 border-t-transparent rounded-full animate-spin shrink-0" />
                  <span>{paymentStepMessage}</span>
                </div>
              )}

              {paymentModalPlan.tierCode && (
                <div className="p-3.5 bg-purple-50 border border-purple-200 text-purple-900 rounded-xl text-[12.5px] space-y-1">
                  <p className="font-bold">{t('Before you pay')}</p>
                  <p>
                    {t('This plan includes')} <strong>{paymentModalPlan.freeOrdersPerMonth} {t('free completed orders')}</strong>{' '}
                    {t('per monthly billing cycle. After that,')} <strong>{extraChargeLabel(paymentModalPlan.extraChargePerOrder, paymentModalPlan.extraChargeType, t)} {t('per completed order')}</strong>{' '}
                    {t('is deducted from your wallet automatically. Refunded or returned orders are credited back.')}
                  </p>
                </div>
              )}

              {/* Option 1: Pay via Razorpay */}
              <div className="border border-gray-200 rounded-2xl p-4 hover:border-purple-300 transition-colors space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <div className="w-9 h-9 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center">
                      <span className="material-symbols-outlined text-[20px]">credit_card</span>
                    </div>
                    <div>
                      <h4 className="text-[14px] font-bold text-gray-900">{t('Pay via Razorpay')}</h4>
                      <p className="text-[11.5px] text-gray-500">{t('UPI, Cards, NetBanking & Wallets')}</p>
                    </div>
                  </div>
                  <span className="text-[15px] font-black text-gray-900">₹{paymentModalPlan.price.toLocaleString('en-IN')}</span>
                </div>

                <button
                  type="button"
                  onClick={handlePayViaRazorpay}
                  disabled={isProcessingPayment}
                  className="w-full py-2.5 px-4 rounded-xl bg-purple-700 hover:bg-purple-800 active:scale-[0.98] text-white text-[13px] font-bold transition-all shadow-md shadow-purple-500/20 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[17px]">lock</span>
                  <span>{t('Pay via Razorpay')} (₹{paymentModalPlan.price.toLocaleString('en-IN')})</span>
                </button>
              </div>

              {/* Option 2: Pay From Vendor Wallet */}
              <div className="border border-gray-200 rounded-2xl p-4 hover:border-purple-300 transition-colors space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center">
                      <span className="material-symbols-outlined text-[20px]">account_balance_wallet</span>
                    </div>
                    <div>
                      <h4 className="text-[14px] font-bold text-gray-900">{t('Pay from Wallet')}</h4>
                      <p className="text-[11.5px] text-gray-500">{t('Instant activation using in-app balance')}</p>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[11px] text-gray-400 font-bold block uppercase tracking-wider">{t('Payable')}</span>
                    <span className="text-[14px] font-black text-gray-800">₹{spendableBalance.toLocaleString('en-IN')}</span>
                  </div>
                </div>

                {/* Balance calculation preview */}
                <div className="p-3 bg-gray-50 rounded-xl space-y-1.5 border border-gray-100 text-[12px]">
                  <div className="flex justify-between text-gray-600">
                    <span>{t('Payable Wallet Balance:')}</span>
                    <span className="font-semibold text-gray-800">₹{spendableBalance.toLocaleString('en-IN')}</span>
                  </div>
                  {nonSpendableCoins > 0 && (
                    <div className="flex justify-between text-gray-400 text-[11px]">
                      <span>{t('Cashback coins (cannot pay a plan):')}</span>
                      <span>₹{nonSpendableCoins.toLocaleString('en-IN')}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-gray-600">
                    <span>{t('Subscription Price:')}</span>
                    <span className="font-semibold text-gray-800">- ₹{paymentModalPlan.price.toLocaleString('en-IN')}</span>
                  </div>
                  <hr className="border-gray-200" />
                  <div className="flex justify-between font-bold">
                    <span>{t('Remaining Balance After Payment:')}</span>
                    <span className={spendableBalance >= paymentModalPlan.price ? 'text-emerald-700' : 'text-red-600'}>
                      ₹{(spendableBalance - paymentModalPlan.price).toLocaleString('en-IN')}
                    </span>
                  </div>
                </div>

                {/* Wallet Action Button or Insufficient Alert */}
                {spendableBalance >= paymentModalPlan.price ? (
                  <button
                    type="button"
                    onClick={handlePayFromWallet}
                    disabled={isProcessingPayment}
                    className="w-full py-2.5 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:scale-[0.98] text-white text-[13px] font-bold transition-all shadow-md shadow-emerald-500/20 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[17px]">account_balance_wallet</span>
                    <span>{t('Pay from Wallet')} (₹{paymentModalPlan.price.toLocaleString('en-IN')})</span>
                  </button>
                ) : (
                  <div className="space-y-2 pt-1">
                    <div className="p-2.5 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl text-[12px] font-medium flex items-center gap-2">
                      <span className="material-symbols-outlined text-[17px] text-amber-600 shrink-0">info</span>
                      <span>
                        {nonSpendableCoins > 0
                          ? t('Your payable balance is short. Cashback coins cannot pay for a plan — recharge your wallet or pay using Razorpay.')
                          : t('Insufficient wallet balance. Please recharge your wallet or pay using Razorpay.')}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => navigate('/vendor/wallet')}
                      className="w-full py-2 px-3 rounded-xl border border-amber-300 text-amber-800 bg-amber-50 hover:bg-amber-100 text-[12px] font-bold transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]">add_circle</span>
                      <span>{t('Recharge Wallet')}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="p-4 bg-gray-50 border-t border-gray-100 flex items-center justify-between text-[11.5px] text-gray-500 shrink-0">
              <span className="flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px] text-emerald-600">verified_user</span>
                {t('256-bit Encrypted & Verified')}
              </span>
              <button
                onClick={closePaymentModal}
                disabled={isProcessingPayment}
                className="text-gray-600 hover:text-gray-900 font-bold cursor-pointer disabled:opacity-50"
              >
                {t('Cancel')}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
      </div>
    </div>
  );
}
