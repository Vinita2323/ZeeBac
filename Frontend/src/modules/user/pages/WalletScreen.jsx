import { useEffect, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { safeNavigateBack, useBackableSubview } from '../../../utils/navigationUtils';
import { UserAPI } from '../../../services/api';
import BottomNavBar from '../components/common/BottomNavBar';
import useAuthStore from '../../../store/useAuthStore';
import { verifyBiometricCredential } from '../../../utils/biometric.util';
import LoanComingSoonModal from '../components/LoanComingSoonModal';
import useLanguageStore from '../../../store/useLanguageStore';
import QRCode from 'qrcode';
import { withRazorpayRedirect, consumeRazorpayReturn } from '../../../utils/razorpayRedirect';

export default function WalletScreen() {
  const navigate = useNavigate();
  const { t } = useLanguageStore();
  const location = useLocation();
  const authBalance = useAuthStore((state) => state.walletBalance);
  const currentUser = useAuthStore((state) => state.currentUser) || {};
  
  const [balance, setBalance] = useState(0);
  const [lockedBalance, setLockedBalance] = useState(0);
  const [withdrawableBalance, setWithdrawableBalance] = useState(0);
  const [activities, setActivities] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [subView, setSubView] = useState(location.state?.subView || null); // 'cashout' | 'perks' | 'recharge' | 'addFunds'
  const [withdrawals, setWithdrawals] = useState([]);
  const [showLoanModal, setShowLoanModal] = useState(false);

  useEffect(() => {
    if (location.state?.subView) {
      setSubView(location.state.subView);
    }
  }, [location.state]);

  // Make the browser/hardware back button close an open subview one step at
  // a time instead of jumping straight past Wallet to the previous route.
  useBackableSubview(subView, setSubView);

  // Back from the bank page (Razorpay redirect mode): confirm the top-up.
  useEffect(() => {
    const ret = consumeRazorpayReturn('wallet_topup');
    if (!ret) return;
    if (ret.status !== 'success') {
      alert(`Payment cancelled or failed: ${ret.reason || 'Gateway error'}`);
      return;
    }
    UserAPI.verifyWalletPayment(ret.response)
      .then((res) => {
        if (!res.success) throw new Error(res.message || 'Payment verification failed');
        const newBal = res.data.balance;
        setBalance(newBal);
        useAuthStore.getState().updateBalance(newBal);
        alert(`Payment successful: ₹${ret.context.amount || ''} added to your wallet.`);
      })
      .catch((err) =>
        alert(err.response?.data?.message || err.message || 'We could not confirm the payment yet. If money was deducted it will be added automatically.')
      );
  }, []);


  // Fetch real wallet and activities
  useEffect(() => {
    const fetchWallet = async () => {
      try {
        const res = await UserAPI.getMyWallet();
        if (res.success) {
          const realBalance = res.data.wallet?.balance || 0;
          const realLocked = res.data.lockedBalance || 0;
          const realWithdrawable = res.data.withdrawableBalance !== undefined ? res.data.withdrawableBalance : Math.max(0, realBalance - realLocked);
          useAuthStore.getState().updateBalance(realBalance);
          setBalance(realBalance);
          setLockedBalance(realLocked);
          setWithdrawableBalance(realWithdrawable);

          // Animate balance
          let start = Math.max(0, realBalance - 100);
          const duration = 1200;
          const stepTime = 30;
          const steps = duration / stepTime;
          const increment = (realBalance - start) / steps;
          
          let currentStep = 0;
          const timer = setInterval(() => {
            currentStep++;
            start += increment;
            if (currentStep >= steps) {
              clearInterval(timer);
              setBalance(realBalance);
            } else {
              setBalance(start);
            }
          }, stepTime);

          const formatted = (res.data.ledger || []).slice(0, 5).map(entry => ({
            id: entry._id,
            name: entry.description,
            time: new Date(entry.createdAt).toLocaleString(),
            amount: entry.type === 'credit' ? `+₹${entry.amount.toFixed(2)}` : `-₹${entry.amount.toFixed(2)}`,
            status: entry.type === 'credit' ? 'Credited' : 'Debited',
            icon: entry.type === 'credit' ? 'redeem' : 'payments',
            utr: entry.adminTransactionId || null,
          }));
          setActivities(formatted);
        }
      } catch (err) {
        console.error('Failed to load wallet', err);
      } finally {
        setIsLoading(false);
      }
    };
    fetchWallet();

    if (subView === 'cashout') {
      UserAPI.getUserWithdrawals().then(res => {
        if(res.success) setWithdrawals(res.data);
      }).catch(console.error);
    }
  }, [subView]);

  if (subView === 'addFunds') {
    return (
      <AddFundsSubView
        balance={balance}
        currentUser={currentUser}
        onBack={() => window.history.back()}
        setBalance={setBalance}
        onSuccess={(newBal, newTx) => {
          setBalance(newBal);
          useAuthStore.getState().updateBalance(newBal);
          if (newTx) {
            setActivities(prev => [newTx, ...prev]);
          }
        }}
      />
    );
  }

  if (subView === 'recharge') {
    return (
      <RechargeSubView
        balance={balance}
        currentUser={currentUser}
        onBack={() => window.history.back()}
        setBalance={setBalance}
        onRechargeSuccess={(newBal, newTx) => {
          setBalance(newBal);
          useAuthStore.getState().updateBalance(newBal);
          if (newTx) {
            setActivities(prev => [newTx, ...prev]);
          }
        }}
      />
    );
  }

  if (subView === 'cashout') {
    return (
      <CashoutSubView 
        balance={balance} 
        lockedBalance={lockedBalance}
        withdrawableBalance={withdrawableBalance}
        currentUser={currentUser} 
        withdrawals={withdrawals}
        onBack={() => window.history.back()}
        setBalance={setBalance}
        setWithdrawableBalance={setWithdrawableBalance}
      />
    );
  }

  if (subView === 'perks') {
    return (
      <PerksSubView
        onBack={() => window.history.back()}
        onBalanceChange={(newBal) => {
          setBalance(newBal);
          useAuthStore.getState().updateBalance(newBal);
        }}
      />
    );
  }
  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-32">
      
      {/* Header */}
      <header className="sticky top-0 z-50 bg-white/70 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <div className="flex items-center gap-xs">
            <button 
              onClick={() => safeNavigateBack(navigate, '/home')}
              className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-primary">arrow_back</span>
            </button>
            <span className="font-display text-title-md text-primary font-bold ml-1">Zeebac Points</span>
          </div>
        </div>
      </header>

      {/* Main body content */}
      <main className="flex-grow app-container px-container-margin py-lg md:py-8 space-y-lg text-left lg:space-y-0 lg:grid lg:grid-cols-[420px_minmax(0,1fr)] lg:gap-8 lg:items-start">

        {/* Left column (desktop): balance card & cashback requests */}
        <div className="space-y-lg lg:sticky lg:top-24">
        {/* Available rewards banner card */}
        <div className="bg-white border border-outline-variant/30 rounded-[2rem] p-lg shadow-md text-center space-y-md relative overflow-hidden">
          <div className="space-y-sm">
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-50 border border-amber-200/80 text-amber-800 text-[11px] font-black uppercase tracking-wider">
              <span className="material-symbols-outlined text-[15px] text-amber-500">stars</span>
              <span>1 Zeebac Point = ₹1 Rupee</span>
            </div>
            <div className="flex items-center justify-center gap-2 pt-1">
              <h2 className="text-[44px] md:text-[52px] font-display font-black text-primary leading-none">{balance.toFixed(0)}</h2>
              <span className="text-[20px] font-extrabold text-on-surface-variant">Pts</span>
            </div>
            <p className="text-[13px] font-bold text-emerald-600">Total Purchase Value: ₹{balance.toFixed(2)}</p>
            <p className="text-[11.5px] text-on-surface-variant max-w-[280px] mx-auto leading-relaxed">
              Use your points directly at checkout on any Zeebac registered merchant shop!
            </p>
            {lockedBalance > 0 && (
              <div className="mt-2 inline-flex items-center gap-1.5 px-3 py-1 bg-amber-50 border border-amber-200 text-amber-800 rounded-full text-[11px] font-bold">
                <span className="material-symbols-outlined text-[14px]">lock_clock</span>
                <span>{lockedBalance.toFixed(0)} Pts locked (24-hr)</span>
              </div>
            )}
          </div>

          {/* Quick buttons (Add Money, Redeem/Shop, Perks, History) */}
          <div className="grid grid-cols-4 gap-2 pt-3 border-t border-outline-variant/10">
            <button 
              onClick={() => setSubView('addFunds')}
              className="flex flex-col items-center gap-1 cursor-pointer hover:opacity-85 active:scale-95 group"
            >
              <div className="w-11 h-11 bg-primary/10 rounded-full flex items-center justify-center text-primary group-hover:scale-105 transition-transform shadow-sm">
                <span className="material-symbols-outlined text-[20px]">add_card</span>
              </div>
              <span className="font-label-mono text-[10px] text-primary font-bold">{t('Add Fund')}</span>
            </button>
            <button 
              onClick={() => navigate('/explore')}
              className="flex flex-col items-center gap-1 cursor-pointer hover:opacity-85 active:scale-95 group"
            >
              <div className="w-11 h-11 bg-emerald-500/10 rounded-full flex items-center justify-center text-emerald-600 group-hover:scale-105 transition-transform shadow-sm">
                <span className="material-symbols-outlined text-[20px]">shopping_bag</span>
              </div>
              <span className="font-label-mono text-[10px] text-emerald-700 font-bold">Redeem Pts</span>
            </button>
            <button 
              onClick={() => setSubView('perks')}
              className="flex flex-col items-center gap-1 cursor-pointer hover:opacity-85 active:scale-95 group"
            >
              <div className="w-11 h-11 bg-green-500/10 rounded-full flex items-center justify-center text-green-600 group-hover:scale-105 transition-transform shadow-sm">
                <span className="material-symbols-outlined text-[20px]">stars</span>
              </div>
              <span className="font-label-mono text-[10px] text-on-surface-variant font-bold">{t('Rewards')}</span>
            </button>
            <button 
              onClick={() => navigate('/passbook')}
              className="flex flex-col items-center gap-1 cursor-pointer hover:opacity-85 active:scale-95 group"
            >
              <div className="w-11 h-11 bg-purple-500/10 rounded-full flex items-center justify-center text-purple-600 group-hover:scale-105 transition-transform shadow-sm">
                <span className="material-symbols-outlined text-[20px]">history</span>
              </div>
              <span className="font-label-mono text-[10px] text-on-surface-variant font-medium">{t('History')}</span>
            </button>
          </div>
        </div>

        {/* Cashback Requests History Link Banner */}
        <div 
          onClick={() => navigate('/profile/audits')}
          className="bg-white border border-outline-variant/30 rounded-2xl p-4 flex items-center justify-between cursor-pointer hover:bg-surface-container-low transition-colors shadow-sm"
        >
          <div className="flex items-center gap-4">
            <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
              <span className="material-symbols-outlined text-[20px]">history_edu</span>
            </div>
            <div className="text-left">
              <p className="font-title-md text-on-surface font-extrabold text-body-sm leading-none">{t('Cashback Requests')}</p>
              <p className="font-caption text-[11px] text-on-surface-variant mt-1.5">{t('View status of submitted bills & receipts')}</p>
            </div>
          </div>
          <span className="material-symbols-outlined text-outline text-body-lg">chevron_right</span>
        </div>
        </div>

        {/* Recent rewards transaction list */}
        <div className="space-y-md">
          <h3 className="font-display text-title-md text-on-surface font-extrabold">{t('Recent Wallet Activity')}</h3>
          
          {activities.length === 0 ? (
            <div className="glass-card rounded-2xl py-8 lg:py-16 px-4 flex flex-col items-center text-center gap-1.5">
              <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center mb-1">
                <span className="material-symbols-outlined text-primary text-[24px]">receipt_long</span>
              </div>
              <p className="font-bold text-on-surface text-[13.5px]">{t('No activity yet')}</p>
              <p className="text-on-surface-variant text-[12px] max-w-[220px]">{t('Your cashback credits and cashouts will show up here')}</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-md">
              {activities.map((act) => (
                <div
                  key={act.id}
                  className="glass-card rounded-2xl p-sm border border-outline-variant/30 flex items-center gap-md"
                >
                  <div className={`w-11 h-11 rounded-xl flex items-center justify-center ${
                    act.status === 'Credited' ? 'bg-green-500/10 text-green-600' : 'bg-red-500/10 text-red-600'
                  }`}>
                    <span className="material-symbols-outlined">{act.icon}</span>
                  </div>
                  <div className="flex-grow text-left space-y-0.5">
                    <h4 className="font-title-md text-on-surface font-bold text-body-lg">{t(act.name)}</h4>
                    <p className="text-caption text-on-surface-variant text-[12px]">{act.time}</p>
                    {act.utr && (
                      <p className="text-[11px] font-bold text-primary/70 bg-primary/5 px-2 py-0.5 rounded-md inline-block mt-0.5">
                        UTR: {act.utr}
                      </p>
                    )}
                  </div>
                  <div className="text-right">
                    <p className={`font-display font-black text-body-lg ${
                      act.status === 'Credited' ? 'text-green-600' : 'text-red-600'
                    }`}>{act.amount}</p>
                    <span className="text-[10px] uppercase font-semibold text-outline tracking-wider">{t(act.status)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

      </main>

      {/* Loan Coming Soon Modal */}
      <LoanComingSoonModal
        isOpen={showLoanModal}
        onClose={() => setShowLoanModal(false)}
      />

      {/* Shared Bottom NavBar */}
      <BottomNavBar />
    </div>
  );
}

// ─── Phase A: Cashout SubView ───
function CashoutSubView({ 
  balance, 
  lockedBalance = 0, 
  withdrawableBalance = balance, 
  currentUser, 
  withdrawals, 
  onBack, 
  setBalance,
  setWithdrawableBalance
}) {
  const navigate = useNavigate();
  const [amount, setAmount] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [result, setResult] = useState(null); // { success, isAuto, amount, message }
  const [errorMsg, setErrorMsg] = useState('');
  
  // Biometric & PIN Security States
  const isSecurityProtected = false;
  const [showSecurityModal, setShowSecurityModal] = useState(false);
  const [authMode, setAuthMode] = useState('biometric'); // 'biometric' | 'pin'
  const [authPin, setAuthPin] = useState('');
  const [authError, setAuthError] = useState('');
  const [isVerifyingSecurity, setIsVerifyingSecurity] = useState(false);

  const bankDetails = currentUser?.bankDetails || {};
  const hasBank = !!bankDetails.accountNumber || !!bankDetails.upiId;
  const AUTO_LIMIT = 5000;

  const validateInput = () => {
    setErrorMsg('');
    const numAmount = parseFloat(amount);
    if (!amount || isNaN(numAmount) || numAmount < 50) {
      setErrorMsg('Minimum withdrawal amount is ₹50');
      return false;
    }
    if (numAmount > withdrawableBalance) {
      if (lockedBalance > 0) {
        setErrorMsg(`₹${lockedBalance.toFixed(2)} is locked under 24-hour verification or vendor hold. Max available to withdraw is ₹${withdrawableBalance.toFixed(2)}`);
      } else {
        setErrorMsg('Insufficient withdrawable balance');
      }
      return false;
    }
    if (!hasBank) {
      setErrorMsg('Please link a bank account in Profile first');
      return false;
    }
    return true;
  };

  const executeWithdrawal = async () => {
    const numAmount = parseFloat(amount);
    setIsProcessing(true);
    try {
      const res = await UserAPI.requestWithdrawal(numAmount);
      if (res.success) {
        const isAuto = numAmount <= AUTO_LIMIT;
        setBalance(prev => Math.max(0, prev - numAmount));
        if (setWithdrawableBalance) {
          setWithdrawableBalance(prev => Math.max(0, prev - numAmount));
        }
        const grossAmount = numAmount;
        const withdrawalFixedFee = 5;
        const platformFeePercent = 2;
        const platformFeeAmount = Math.round(((grossAmount * platformFeePercent) / 100) * 100) / 100;
        const totalFee = res.data?.feeAmount ?? Math.round((withdrawalFixedFee + platformFeeAmount) * 100) / 100;
        const baseFee = Math.round((totalFee / 1.18) * 100) / 100;
        const gstAmount = res.data?.gstAmount ?? Math.round((totalFee - baseFee) * 100) / 100;
        const netPayout = res.data?.netPayout ?? Math.max(0, Math.round((grossAmount - totalFee) * 100) / 100);

        setResult({ 
          success: true, 
          isAuto, 
          amount: numAmount,
          grossAmount,
          withdrawalFee: res.data?.withdrawalFee ?? withdrawalFixedFee,
          platformFee: res.data?.platformFee ?? platformFeeAmount,
          feeAmount: totalFee,
          baseFee,
          gstAmount,
          netPayout,
          bankName: bankDetails?.bankName,
          accountNumber: bankDetails?.accountNumber,
          upiId: bankDetails?.upiId,
          referenceId: res.data?._id || `WTH-${Date.now()}`
        });
      } else {
        setErrorMsg(res.message || 'Something went wrong, please try again');
      }
    } catch (err) {
      setErrorMsg(err.response?.data?.message || 'Server error, please try again');
    } finally {
      setIsProcessing(false);
    }
  };

  const triggerBiometricPrompt = async () => {
    setIsVerifyingSecurity(true);
    setAuthError('');
    try {
      const bioRes = await verifyBiometricCredential(currentUser?.security?.biometricCredentialId);
      if (bioRes.success) {
        setShowSecurityModal(false);
        await executeWithdrawal();
      } else {
        setAuthError(bioRes.error || 'Biometric validation failed. Use your PIN.');
        setAuthMode('pin');
      }
    } catch (err) {
      setAuthError('Biometric verification failed. Please enter your PIN.');
      setAuthMode('pin');
    } finally {
      setIsVerifyingSecurity(false);
    }
  };

  const handleWithdrawClick = async () => {
    if (!validateInput()) return;
    await executeWithdrawal();
  };

  const handleVerifyPinAndWithdraw = async (e) => {
    e.preventDefault();
    if (!authPin.trim()) return;

    setIsVerifyingSecurity(true);
    setAuthError('');
    try {
      const res = await UserAPI.verifySecurityPin(authPin.trim());
      if (res.success) {
        setShowSecurityModal(false);
        await executeWithdrawal();
      } else {
        setAuthError(res.message || 'Incorrect PIN. Try again.');
      }
    } catch (err) {
      setAuthError(err.response?.data?.message || err.message || 'Incorrect Security PIN / Password.');
    } finally {
      setIsVerifyingSecurity(false);
    }
  };

  // ─── Success State ───
  if (result?.success) {
    return (
      <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
        <header className="sticky top-0 z-50 bg-white/70 backdrop-blur-md px-container-margin py-md flex items-center border-b border-outline-variant/10 shadow-sm">
          <button onClick={onBack} className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer">
            <span className="material-symbols-outlined text-primary">arrow_back</span>
          </button>
          <span className="font-display text-title-md text-primary font-bold ml-1">Cashout to Bank</span>
        </header>

        <main className="flex-grow flex items-center justify-center px-container-margin py-xl">
          <div className="w-full max-w-[360px] text-center space-y-6">
            {/* Success Icon */}
            <div className={`w-24 h-24 rounded-full mx-auto flex items-center justify-center shadow-lg ${result.isAuto ? 'bg-green-500' : 'bg-orange-400'}`}>
              <span className="material-symbols-outlined text-white text-[52px]">
                {result.isAuto ? 'check_circle' : 'schedule'}
              </span>
            </div>

            {/* Title */}
            <div>
              <h2 className="font-display text-[22px] font-black text-on-surface">
                {result.isAuto ? 'Withdrawal Successful!' : 'Request Submitted!'}
              </h2>
              <p className="text-on-surface-variant text-[13px] mt-1.5 leading-relaxed">
                {result.isAuto
                  ? `₹${(result.netPayout ?? result.amount).toFixed(2)} will be transferred to your bank account within 1-2 hours.`
                  : `Your request has been received. Withdrawals are verified by Admin and processed within 24-48 hours.`
                }
              </p>
            </div>

            {/* Itemized Receipt Card */}
            <div className="bg-white border border-outline-variant/30 rounded-2xl p-4 text-left space-y-2.5 shadow-sm">
              <div className="flex items-center justify-between pb-2 border-b border-gray-100 text-[11px] font-bold text-gray-400 uppercase tracking-wider">
                <span>Receipt Summary</span>
                <span className="font-mono text-purple-700">{result.referenceId ? String(result.referenceId).slice(-8) : 'PROCESSED'}</span>
              </div>

              <div className="space-y-1.5 text-[12.5px]">
                <div className="flex justify-between text-gray-600">
                  <span>Gross Cashout:</span>
                  <span className="font-bold text-gray-900 font-mono">₹{(result.grossAmount ?? result.amount).toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-gray-600">
                  <span>Withdrawal Fee:</span>
                  <span className="font-mono text-gray-800 font-semibold">₹{(result.withdrawalFee ?? 5).toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-gray-600">
                  <span>Platform Fee (2%):</span>
                  <span className="font-mono text-gray-800 font-semibold">₹{(result.platformFee ?? 0).toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-rose-600 font-semibold pt-1 border-t border-gray-100">
                  <span>Total Fee Deduction:</span>
                  <span className="font-mono">-₹{(result.feeAmount ?? 0).toFixed(2)}</span>
                </div>

                <div className="flex justify-between items-center pt-2 border-t border-purple-200">
                  <span className="font-black text-gray-900 text-[13.5px]">Net Bank Transfer:</span>
                  <span className="font-black font-mono text-[19px] text-emerald-600">
                    ₹{(result.netPayout ?? result.amount).toFixed(2)}
                  </span>
                </div>
              </div>

              {/* Destination Account */}
              <div className="bg-purple-50/60 rounded-xl p-2.5 border border-purple-100/70 text-[11.5px] space-y-1 mt-2">
                <div className="flex items-center gap-1.5 text-purple-900 font-bold">
                  <span className="material-symbols-outlined text-[15px] text-purple-600">account_balance</span>
                  <span>Destination Account</span>
                </div>
                <div className="text-gray-600 pl-5">
                  <p className="font-semibold text-gray-800">{result.bankName || 'Verified Bank'}</p>
                  <p className="font-mono text-[11px] text-gray-500">
                    {result.accountNumber ? `A/C: •••• ${result.accountNumber.slice(-4)}` : result.upiId || 'Direct Bank Transfer'}
                  </p>
                </div>
              </div>
            </div>

            <button
              onClick={onBack}
              className="w-full h-14 btn-primary-gradient text-white rounded-xl font-title-md font-bold shadow-lg shadow-primary/20 flex items-center justify-center gap-2 active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined">arrow_back</span>
              Back to Wallet
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      <header className="sticky top-0 z-50 bg-white/70 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <div className="flex items-center gap-xs">
            <button onClick={onBack} className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer">
              <span className="material-symbols-outlined text-primary">arrow_back</span>
            </button>
            <span className="font-display text-title-md text-primary font-bold ml-1">Cashout to Bank</span>
          </div>
        </div>
      </header>

      <main className="flex-grow app-container px-container-margin py-xl space-y-lg text-left">
        {/* Balance Card */}
        <div className="bg-white border border-outline-variant/30 rounded-3xl p-lg shadow-sm text-center">
          <p className="font-label-mono text-[12px] text-on-surface-variant tracking-wider">AVAILABLE FOR CASHOUT</p>
          <h2 className="text-[40px] font-display font-black text-primary mt-2">₹{withdrawableBalance.toFixed(2)}</h2>
          {lockedBalance > 0 && (
            <p className="text-[12px] text-on-surface-variant font-medium pt-1">
              Total Wallet Balance: ₹{balance.toFixed(2)}
            </p>
          )}
        </div>

        {/* 24-hr Security Lock Banner */}
        {lockedBalance > 0 && (
          <div className="bg-amber-50 border border-amber-200/80 rounded-2xl p-3.5 flex items-start gap-3 text-left">
            <span className="material-symbols-outlined text-amber-700 text-[20px] mt-0.5 flex-shrink-0">lock_clock</span>
            <div>
              <p className="text-[12px] font-bold text-amber-900">
                ₹{lockedBalance.toFixed(2)} Under 24-Hour Security Lock
              </p>
              <p className="text-[11px] text-amber-800/90 mt-0.5 leading-snug">
                Cashback earned from cash requests is locked for 24 hours to prevent fraud or abuse. Once 24 hours elapse, it automatically becomes withdrawable.
              </p>
            </div>
          </div>
        )}

        {/* Zeebac Points Reward Policy Banner */}
        <div className="bg-gradient-to-r from-purple-50 to-indigo-50 border border-purple-200/80 rounded-2xl p-4 flex items-start gap-3">
          <span className="material-symbols-outlined text-purple-700 text-[22px] mt-0.5 flex-shrink-0">stars</span>
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-purple-900">Zeebac Points Reward Policy (1 Pt = ₹1)</p>
            <p className="text-[11.5px] text-purple-800/90 leading-relaxed">
              Zeebac points are earned on purchases and are 100% redeemable as purchase value at all registered merchant shops and checkout. Points are not real cash for bank transfer.
            </p>
            <button
              onClick={() => navigate('/explore')}
              className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-purple-700 text-white font-bold text-[11px] shadow-sm active:scale-95 transition-all cursor-pointer"
            >
              <span className="material-symbols-outlined text-[14px]">shopping_bag</span>
              <span>Shop & Redeem Points (1 Pt = ₹1)</span>
            </button>
          </div>
        </div>

        {/* Amount Input */}
        <div className="space-y-sm">
          <label className="font-label-mono text-body-sm tracking-wider text-on-surface-variant">CASHOUT AMOUNT</label>
          <div className="relative">
            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-title-lg text-on-surface-variant font-bold">₹</span>
            <input 
              type="number"
              step="0.01"
              value={amount}
              onChange={(e) => {
                const val = e.target.value;
                if (val.includes('.') && val.split('.')[1].length > 2) return;
                setAmount(val);
                setErrorMsg('');
              }}
              placeholder="0.00"
              className="w-full h-16 pl-10 pr-24 bg-white border border-outline-variant/30 rounded-2xl text-title-lg font-bold text-on-surface focus:outline-none focus:border-primary/50 shadow-inner"
            />
            <button 
              onClick={() => setAmount((Math.round(withdrawableBalance * 100) / 100).toFixed(2))}
              className="absolute right-3 top-1/2 -translate-y-1/2 px-3 py-1.5 bg-primary/10 text-primary text-label-sm font-bold rounded-lg active:scale-95 cursor-pointer"
            >
              MAX
            </button>
          </div>

          {/* Live Status Pill */}
          {amount && parseFloat(amount) >= 50 && (
            <div className="flex items-center gap-1.5 text-[12px] font-bold px-3 py-1.5 rounded-full w-fit bg-orange-100 text-orange-700">
              <span className="material-symbols-outlined text-[14px]">
                pending
              </span>
              Zeebac Review Required
            </div>
          )}

          {/* Error Message */}
          {errorMsg && (
            <div className="flex items-center gap-2 bg-red-50 border border-red-100 rounded-xl px-3 py-2">
              <span className="material-symbols-outlined text-red-500 text-[16px]">error</span>
              <p className="text-[12px] font-bold text-red-600">{errorMsg}</p>
            </div>
          )}

          <p className="text-[11px] text-on-surface-variant/80 ml-2">Min ₹50 · Auto-approve up to ₹5,000</p>

          {/* Live Fee & GST Breakdown Card */}
          {parseFloat(amount) > 0 && (() => {
            const numVal = parseFloat(amount);
            const withdrawalFixedFee = 5;
            const platformFeeAmount = Math.round(((numVal * 0.02)) * 100) / 100;
            const totalFee = Math.round((withdrawalFixedFee + platformFeeAmount) * 100) / 100;
            const netPayout = Math.max(0, Math.round((numVal - totalFee) * 100) / 100);

            return (
              <div className="bg-gradient-to-br from-purple-50/80 via-white to-indigo-50/80 border border-purple-200/80 rounded-2xl p-4 text-left space-y-2.5 shadow-sm mt-3">
                <div className="flex items-center justify-between text-[11px] font-bold text-gray-500 uppercase tracking-wider pb-1.5 border-b border-purple-100">
                  <span className="flex items-center gap-1 text-purple-900">
                    <span className="material-symbols-outlined text-[15px] text-purple-600">receipt_long</span>
                    Cashout Breakdown
                  </span>
                </div>

                <div className="flex justify-between text-[13px] text-gray-700">
                  <span>Requested Amount:</span>
                  <span className="font-bold text-gray-900 font-mono">₹{numVal.toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-[13px] text-gray-700">
                  <span>Withdrawal Fee:</span>
                  <span className="font-bold text-rose-600 font-mono">-₹{withdrawalFixedFee.toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-[13px] text-gray-700">
                  <span>Platform Fee (2%):</span>
                  <span className="font-bold text-rose-600 font-mono">-₹{platformFeeAmount.toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-[13px] text-rose-600 font-bold pt-1 border-t border-purple-100">
                  <span>Total Fee Deduction:</span>
                  <span className="font-mono font-bold">-₹{totalFee.toFixed(2)}</span>
                </div>

                <div className="pt-2 border-t border-purple-200 flex justify-between items-center">
                  <div>
                    <span className="text-[13px] font-black text-gray-900 block leading-tight">Net Bank Payout:</span>
                    <span className="text-[10.5px] text-emerald-600 font-bold">Credited to linked bank account</span>
                  </div>
                  <span className="font-display font-black text-[22px] text-emerald-600 font-mono">
                    ₹{netPayout.toFixed(2)}
                  </span>
                </div>
              </div>
            );
          })()}
        </div>

        {/* Destination Account */}
        <div className="space-y-sm">
          <label className="font-label-mono text-body-sm tracking-wider text-on-surface-variant">DESTINATION ACCOUNT</label>
          {hasBank ? (
            <div className="bg-white border border-outline-variant/30 rounded-2xl p-4 flex items-center justify-between shadow-sm">
              <div className="flex items-center gap-4">
                <div className="w-10 h-10 rounded-full bg-[#7c3aed]/10 flex items-center justify-center text-[#7c3aed]">
                  <span className="material-symbols-outlined text-[20px]">account_balance</span>
                </div>
                <div>
                  <p className="font-bold text-body-md leading-tight">{bankDetails.bankName || 'Linked Bank'}</p>
                  <p className="font-label-mono text-[11px] text-on-surface-variant mt-1">
                    {bankDetails.accountNumber ? `•••• ${bankDetails.accountNumber.slice(-4)}` : bankDetails.upiId}
                  </p>
                </div>
              </div>
              <span className="material-symbols-outlined text-green-500">check_circle</span>
            </div>
          ) : (
            <div className="bg-red-50 border border-red-100 rounded-2xl p-4 text-center space-y-2.5">
              <div>
                <p className="text-red-600 text-body-sm font-bold">No Bank Account Linked</p>
                <p className="text-[11px] text-red-500/80 mt-1">Link a bank account to receive your cashout.</p>
              </div>
              <button
                type="button"
                onClick={() => navigate('/profile/linked-accounts')}
                className="w-full py-2.5 px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-[13px] transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
              >
                <span className="material-symbols-outlined text-[18px]">add_circle</span>
                Add Bank Account
              </button>
            </div>
          )}
        </div>

        {/* Submit Button */}
        <button 
          onClick={handleWithdrawClick}
          disabled={!hasBank || isProcessing || !amount || parseFloat(amount) < 50 || parseFloat(amount) > withdrawableBalance}
          className="w-full h-14 btn-primary-gradient text-white rounded-xl font-title-md font-bold shadow-lg shadow-primary/20 flex items-center justify-center gap-2 active:scale-95 disabled:opacity-50 disabled:active:scale-100 cursor-pointer"
        >
          {isProcessing ? (
            <>
              <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
              Processing...
            </>
          ) : (
            <>
              Confirm Cashout
              <span className="material-symbols-outlined">arrow_forward</span>
            </>
          )}
        </button>

        {/* History */}
        {withdrawals.length > 0 && (
          <div className="pt-6 space-y-4">
            <h3 className="font-display text-title-md font-extrabold text-on-surface">Recent Cashouts</h3>
            <div className="space-y-3">
              {withdrawals.slice(0, 5).map(tx => (
                <div key={tx._id} className="bg-white p-3 rounded-xl border border-outline-variant/20 flex justify-between items-center shadow-sm">
                  <div className="flex items-center gap-3">
                    <div className={`w-8 h-8 rounded-full flex items-center justify-center ${tx.status === 'Success' ? 'bg-green-100 text-green-600' : tx.status === 'Pending' ? 'bg-orange-100 text-orange-600' : 'bg-red-100 text-red-600'}`}>
                      <span className="material-symbols-outlined text-[16px]">
                        {tx.status === 'Success' ? 'done' : tx.status === 'Pending' ? 'schedule' : 'close'}
                      </span>
                    </div>
                    <div>
                      <p className="font-bold text-body-sm">Bank Transfer</p>
                      <p className="text-[10px] text-on-surface-variant">{new Date(tx.createdAt).toLocaleDateString()}</p>
                    </div>
                  </div>
                  <div className="text-right">
                    <p className="font-bold text-body-sm">₹{tx.amount.toFixed(2)}</p>
                    <p className={`text-[10px] font-bold ${tx.status === 'Success' ? 'text-green-600' : tx.status === 'Pending' ? 'text-orange-600' : 'text-red-600'}`}>
                      <span className="inline-flex items-center gap-1"><span className="material-symbols-outlined text-[13px]">{tx.status === 'Success' ? 'check_circle' : tx.status === 'Pending' ? 'schedule' : 'cancel'}</span>{tx.status === 'Success' ? 'Processed' : tx.status === 'Pending' ? 'Pending' : 'Failed'}</span>
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        
      </main>
    </div>
  );
}

// ─── Phase B: Perks SubView ───
function PerksSubView({ onBack, onBalanceChange }) {
  const { t } = useLanguageStore();
  const [data, setData] = useState(null); // { config, progress, streak, scratchHistory }
  const [loadError, setLoadError] = useState('');
  const [isScratching, setIsScratching] = useState(false);
  const [reveal, setReveal] = useState(null); // { amount } | { error }

  // Everything on this screen comes from the server: the admin's reward rules,
  // the customer's counted payments, their streak and past card wins.
  const load = async () => {
    try {
      const res = await UserAPI.getRewardsData();
      if (res.success && res.data) {
        setData(res.data);
        setLoadError('');
      }
    } catch (err) {
      setLoadError(err.response?.data?.message || 'Could not load your rewards. Pull down to retry.');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const config = data?.config;
  const p = data?.progress;
  const streakDays = data?.streak?.days || 0;
  const paidToday = Boolean(data?.streak?.paidToday);
  const history = data?.scratchHistory || [];
  const interval = p?.milestoneInterval || config?.milestoneInterval || 1;
  const inCycle = p?.paymentsInCurrentCycle || 0;
  const available = p?.availableCards || 0;
  const progressPct = Math.min(100, (inCycle / interval) * 100);

  const handleScratch = async () => {
    if (isScratching || available < 1) return;
    setIsScratching(true);
    try {
      const res = await UserAPI.claimScratchCard();
      if (res.success) {
        setReveal({ amount: res.data.rewardAmount });
        if (typeof res.data.newBalance === 'number') onBalanceChange?.(res.data.newBalance);
        load();
      } else {
        setReveal({ error: res.message || 'Could not open this card' });
      }
    } catch (err) {
      setReveal({ error: err.response?.data?.message || 'Could not open this card. Please try again.' });
      load();
    } finally {
      setIsScratching(false);
    }
  };

  const streakLabel = streakDays >= 1
    ? `${streakDays}-${t('Day Streak')}`
    : t('Pay at a store today to start a streak');

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-10">
      {/* Hero */}
      <div className="bg-gradient-to-br from-[#7c3aed] via-[#9333ea] to-[#a855f7] text-white pt-12 pb-8 px-6 rounded-b-[3rem] shadow-lg shadow-primary/20">
        <div className="app-container">
          <div className="flex items-center gap-xs mb-4">
            <button type="button" onClick={onBack} aria-label="Back" className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center">
              <span className="material-symbols-outlined text-[20px]">arrow_back</span>
            </button>
            <span className="font-display text-title-md font-bold ml-1">{t('Your Rewards')}</span>
          </div>
          <div className="text-center space-y-1 mt-2">
            {data && (
              <div className="inline-flex items-center gap-1 px-3 py-1 bg-white/10 rounded-full border border-white/20 mb-2">
                <span className="material-symbols-outlined text-[14px]">local_fire_department</span>
                <span className="text-[11px] font-bold tracking-wide uppercase">{streakLabel}</span>
                {streakDays >= 1 && !paidToday && (
                  <span className="text-[10px] font-semibold normal-case text-white/80">· {t('pay today to keep it')}</span>
                )}
              </div>
            )}
            <h2 className="text-[32px] font-display font-black leading-tight">{t('Reward Hub')}</h2>
            {config && (
              <p className="text-white/85 text-body-sm">
                {t('Every')} {interval} {interval === 1 ? t('payment') : t('payments')} {t('at ZeeBac stores unlocks a scratch card worth')} ₹{config.minScratchReward}–₹{config.maxScratchReward}
              </p>
            )}
          </div>
        </div>
      </div>

      <main className="flex-grow app-container px-container-margin py-lg space-y-6 -mt-4 relative z-20">
        {!data && !loadError && (
          <div className="bg-white rounded-3xl p-8 shadow-md flex justify-center">
            <span className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
          </div>
        )}

        {loadError && (
          <div className="bg-white rounded-3xl p-6 shadow-md text-center space-y-3">
            <p className="text-sm text-rose-600 font-semibold">{loadError}</p>
            <button type="button" onClick={load} className="px-4 py-2 rounded-xl bg-primary text-white text-xs font-bold">{t('Retry')}</button>
          </div>
        )}

        {data && config?.isActive === false && (
          <div className="bg-white rounded-3xl p-8 border border-outline-variant/20 shadow-md text-center">
            <span className="material-symbols-outlined text-[48px] text-on-surface-variant/50 mb-4">stars</span>
            <h3 className="font-bold text-lg text-on-surface mb-2">{t('Rewards Unavailable')}</h3>
            <p className="text-sm text-on-surface-variant">{t('The rewards program is currently paused. Please check back later!')}</p>
          </div>
        )}

        {data && config?.isActive !== false && p && (
          <>
            {/* Progress to next card */}
            <section className="bg-white rounded-3xl p-5 border border-outline-variant/20 shadow-md">
              <div className="flex justify-between items-start gap-3 mb-3">
                <div>
                  <h3 className="font-bold text-body-lg text-on-surface">{t('Next Scratch Card')}</h3>
                  <p className="text-[12px] text-on-surface-variant">
                    {p.paymentsToNextCard === 1
                      ? t('1 more payment at a ZeeBac store to unlock it')
                      : `${p.paymentsToNextCard} ${t('more payments at ZeeBac stores to unlock it')}`}
                  </p>
                </div>
                <div className="w-10 h-10 bg-orange-100 rounded-full flex items-center justify-center text-orange-500 shrink-0">
                  <span className="material-symbols-outlined">redeem</span>
                </div>
              </div>
              <div className="h-2.5 bg-surface-container-low rounded-full overflow-hidden">
                <div className="h-full bg-gradient-to-r from-orange-400 to-red-500 transition-all duration-700" style={{ width: `${progressPct}%` }} />
              </div>
              <div className="mt-2 flex justify-between text-[11px] font-bold text-on-surface-variant">
                <span>{inCycle} / {interval} {t('payments')}</span>
                <span>{p.paymentsCount} {t('total')}</span>
              </div>
            </section>

            {/* Cards */}
            <section className="space-y-3">
              <h3 className="font-display text-title-md font-extrabold text-on-surface px-1">
                {t('Scratch Cards')}
                {available > 0 && (
                  <span className="ml-2 align-middle px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-black">
                    {available} {t('ready')}
                  </span>
                )}
              </h3>
              <div className="grid grid-cols-2 gap-4">
                {Array.from({ length: available }).map((_, i) => (
                  <button
                    key={`ready-${i}`}
                    type="button"
                    disabled={isScratching}
                    onClick={handleScratch}
                    className="aspect-square rounded-3xl p-4 flex flex-col items-center justify-center text-center bg-gradient-to-br from-green-400 to-emerald-600 text-white shadow-lg shadow-green-500/20 cursor-pointer active:scale-95 transition-transform disabled:opacity-70"
                  >
                    {isScratching && i === 0 ? (
                      <span className="w-8 h-8 border-4 border-white border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <>
                        <span className="material-symbols-outlined text-[32px] mb-2">star</span>
                        <span className="font-bold text-body-sm">{t('Tap to Scratch')}</span>
                      </>
                    )}
                  </button>
                ))}

                {/* The next card being worked towards */}
                <div className="aspect-square rounded-3xl p-4 flex flex-col items-center justify-center text-center bg-surface-container-low border-2 border-dashed border-outline-variant/30 text-on-surface-variant">
                  <span className="material-symbols-outlined text-[32px] mb-2 opacity-50">lock</span>
                  <span className="font-bold text-[11px] px-2">
                    {p.paymentsToNextCard === 1 ? t('Unlocks after 1 more payment') : `${t('Unlocks after')} ${p.paymentsToNextCard} ${t('more payments')}`}
                  </span>
                </div>

                {history.slice(0, 6).map((h, i) => (
                  <div key={`won-${i}`} className="aspect-square rounded-3xl p-4 flex flex-col items-center justify-center text-center bg-white border border-outline-variant/30">
                    <span className="material-symbols-outlined text-[28px] mb-1 text-emerald-600">check_circle</span>
                    <span className="font-black text-xl text-gray-900">₹{h.amount}</span>
                    <span className="text-[10px] text-on-surface-variant mt-1">
                      {t('Won on')} {new Date(h.at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          </>
        )}
      </main>

      {/* Result */}
      {reveal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-6" onClick={() => setReveal(null)}>
          <div role="dialog" aria-modal="true" className="bg-white rounded-3xl p-6 w-full max-w-xs text-center space-y-3 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            {reveal.error ? (
              <>
                <span className="material-symbols-outlined text-[44px] text-rose-500">error</span>
                <p className="text-sm font-semibold text-gray-800">{reveal.error}</p>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-[48px] text-amber-500">celebration</span>
                <p className="text-xs font-bold uppercase tracking-wider text-gray-500">{t('You won')}</p>
                <p className="text-4xl font-black text-primary">₹{reveal.amount}</p>
                <p className="text-xs text-gray-500">{t('Added to your ZeeBac wallet')}</p>
              </>
            )}
            <button type="button" onClick={() => setReveal(null)} className="w-full py-3 rounded-xl bg-primary text-white font-bold text-sm">
              {t('OK')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── SUBVIEW 3: MOBILE RECHARGE (WALLET BALANCE) ───
function RechargeSubView({ balance, currentUser, onBack, setBalance, onRechargeSuccess }) {
  const [mobileNumber, setMobileNumber] = useState('');
  const [operator, setOperator] = useState('Jio');
  const [circle, setCircle] = useState('Delhi NCR');
  const [plans, setPlans] = useState([]);
  const [selectedPlan, setSelectedPlan] = useState(null);
  const [customAmount, setCustomAmount] = useState('');
  const [activeTab, setActiveTab] = useState('All');
  const [isLoadingPlans, setIsLoadingPlans] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [receipt, setReceipt] = useState(null);

  // Security Auth Modal State
  const [showSecurityModal, setShowSecurityModal] = useState(false);
  const [authMode, setAuthMode] = useState('biometric');
  const [authPin, setAuthPin] = useState('');
  const [authError, setAuthError] = useState('');
  const [isVerifyingSecurity, setIsVerifyingSecurity] = useState(false);

  const isSecurityProtected = false;

  const OPERATORS = [
    { name: 'Jio', bg: 'bg-blue-600', text: 'text-blue-600', border: 'border-blue-500', badge: 'True 5G' },
    { name: 'Airtel', bg: 'bg-red-600', text: 'text-red-600', border: 'border-red-500', badge: 'Airtel 5G Plus' },
    { name: 'Vi', bg: 'bg-amber-600', text: 'text-amber-600', border: 'border-amber-500', badge: 'Hero Unlimited' },
    { name: 'BSNL', bg: 'bg-sky-600', text: 'text-sky-600', border: 'border-sky-500', badge: 'Best Value' },
  ];

  const CIRCLES = [
    'Delhi NCR', 'Mumbai', 'Maharashtra & Goa', 'UP East', 'UP West',
    'Karnataka', 'Tamil Nadu', 'Punjab', 'Rajasthan', 'Kolkata', 'Gujarat'
  ];

  // Fetch plans when operator or circle changes
  useEffect(() => {
    const fetchPlans = async () => {
      setIsLoadingPlans(true);
      try {
        const res = await UserAPI.getRechargePlans(operator, circle);
        if (res.success) {
          setPlans(res.data);
          if (!selectedPlan && res.data.length > 0) {
            setSelectedPlan(res.data.find(p => p.amount === 239) || res.data[0]);
          }
        }
      } catch (err) {
        console.error('Failed to load recharge plans', err);
      } finally {
        setIsLoadingPlans(false);
      }
    };
    fetchPlans();
  }, [operator, circle]);

  // Current amount to pay (either selected plan or custom amount)
  const currentAmount = customAmount ? parseFloat(customAmount) : (selectedPlan ? selectedPlan.amount : 0);
  const isBalanceSufficient = balance >= currentAmount && currentAmount > 0;
  const isNumberValid = mobileNumber.length === 10 && /^[6-9]\d{9}$/.test(mobileNumber);

  // Filter plans by category tab
  const filteredPlans = activeTab === 'All' 
    ? plans 
    : plans.filter(p => p.category.toLowerCase().includes(activeTab.toLowerCase()));

  // Quick fill user's registered phone
  const handleUseMyNumber = () => {
    if (currentUser?.phone) {
      const clean = currentUser.phone.replace(/\D/g, '').slice(-10);
      if (clean.length === 10) {
        setMobileNumber(clean);
        setErrorMsg('');
      }
    }
  };

  const executeRecharge = async () => {
    setIsProcessing(true);
    setErrorMsg('');
    try {
      const payload = {
        mobileNumber,
        operator,
        circle,
        amount: currentAmount,
        planDetails: selectedPlan ? {
          planName: `${operator} ₹${selectedPlan.amount}`,
          validity: selectedPlan.validity,
          data: selectedPlan.data,
          talktime: selectedPlan.talktime,
          description: selectedPlan.description,
        } : {
          planName: `${operator} ₹${currentAmount}`,
          description: `Custom Top-up recharge of ₹${currentAmount}`,
        },
      };

      const res = await UserAPI.processMobileRecharge(payload);
      if (res.success) {
        const newBal = res.data.newBalance;
        setBalance(newBal);
        
        const newTx = {
          id: res.data.recharge._id,
          name: `Mobile Recharge - ${operator} (${mobileNumber})`,
          time: new Date().toLocaleString(),
          amount: `-₹${currentAmount.toFixed(2)}`,
          status: 'Debited',
          icon: 'phone_android',
          utr: res.data.recharge.operatorRefNumber,
        };

        if (onRechargeSuccess) {
          onRechargeSuccess(newBal, newTx);
        }

        setReceipt(res.data.recharge);
      } else {
        setErrorMsg(res.message || 'Recharge failed. Please try again.');
      }
    } catch (err) {
      console.error('Recharge error:', err);
      setErrorMsg(err.response?.data?.message || err.message || 'Failed to complete recharge.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRechargeClick = async () => {
    if (!isNumberValid) {
      setErrorMsg('Please enter a valid 10-digit Indian mobile number (starts with 6, 7, 8, or 9)');
      return;
    }
    if (!currentAmount || currentAmount < 1) {
      setErrorMsg('Please select a valid recharge plan or enter an amount');
      return;
    }
    if (!isBalanceSufficient) {
      setErrorMsg(`Insufficient wallet balance. You have ₹${balance.toFixed(2)}, need ₹${currentAmount.toFixed(2)}.`);
      return;
    }

    await executeRecharge();
  };

  const handleVerifyPinAndRecharge = async (e) => {
    e.preventDefault();
    if (!authPin.trim()) return;

    setIsVerifyingSecurity(true);
    setAuthError('');
    try {
      const res = await UserAPI.verifySecurityPin(authPin.trim());
      if (res.success) {
        setShowSecurityModal(false);
        await executeRecharge();
      } else {
        setAuthError(res.message || 'Incorrect PIN. Try again.');
      }
    } catch (err) {
      setAuthError(err.response?.data?.message || err.message || 'Incorrect Security PIN.');
    } finally {
      setIsVerifyingSecurity(false);
    }
  };

  // ─── Success Receipt View ───
  if (receipt) {
    return (
      <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
        <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md flex items-center justify-between border-b border-outline-variant/10 shadow-sm">
          <button onClick={onBack} className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer">
            <span className="material-symbols-outlined text-primary">arrow_back</span>
          </button>
          <span className="font-display text-title-md text-primary font-bold">Recharge Receipt</span>
          <div className="w-10"></div>
        </header>

        <main className="flex-grow flex items-center justify-center px-container-margin py-xl">
          <div className="w-full max-w-sm bg-white rounded-3xl p-6 shadow-xl border border-outline-variant/20 text-center space-y-5 animate-in zoom-in-95 duration-200">
            {/* Animated Success Icon */}
            <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto shadow-inner">
              <span className="material-symbols-outlined text-3xl">check_circle</span>
            </div>

            <div>
              <span className="text-[10px] font-extrabold uppercase tracking-widest text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200">
                Payment Completed
              </span>
              <h2 className="text-2xl font-black text-on-surface mt-1.5">Recharge Successful!</h2>
              <p className="text-xs text-on-surface-variant mt-0.5">Paid directly from your cashback wallet</p>
            </div>

            {/* Receipt Summary Card */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-4 text-left space-y-2.5 text-xs">
              <div className="flex justify-between items-center pb-2 border-b border-slate-200">
                <span className="text-slate-500">Recharge Amount</span>
                <span className="text-lg font-black text-primary font-display">₹{receipt.amount.toFixed(2)}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-slate-500">Mobile Number</span>
                <span className="font-mono font-bold text-slate-800">+91 {receipt.mobileNumber}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-slate-500">Operator & Circle</span>
                <span className="font-semibold text-slate-800">{receipt.operator} • {receipt.circle}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-slate-500">Reference ID</span>
                <span className="font-mono font-semibold text-primary text-[11px]">{receipt.operatorRefNumber}</span>
              </div>
              <div className="flex justify-between items-center pt-2 border-t border-slate-200">
                <span className="text-slate-500">New Wallet Balance</span>
                <span className="font-bold text-emerald-700 font-mono">₹{balance.toFixed(2)}</span>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="space-y-2 pt-2">
              <button
                onClick={() => {
                  setReceipt(null);
                  setSelectedPlan(null);
                  setCustomAmount('');
                }}
                className="w-full h-12 rounded-xl btn-primary-gradient text-white font-bold text-sm shadow-md active:scale-98 transition-transform cursor-pointer"
              >
                Recharge Another Number
              </button>
              <button
                onClick={onBack}
                className="w-full h-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-colors cursor-pointer"
              >
                Back to Wallet
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-10">
      {/* Header */}
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <div className="flex items-center gap-xs">
            <button 
              onClick={onBack}
              className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-primary">arrow_back</span>
            </button>
            <span className="font-display text-title-md text-primary font-bold ml-1">Mobile Recharge</span>
          </div>
          <div className="flex items-center gap-1.5 bg-purple-50 border border-purple-200 text-primary px-3 py-1 rounded-full text-xs font-bold shadow-sm">
            <span className="material-symbols-outlined text-sm">account_balance_wallet</span>
            <span>₹{balance.toFixed(2)}</span>
          </div>
        </div>
      </header>

      <main className="flex-grow app-container px-container-margin py-lg space-y-5 text-left">
        {/* Error banner */}
        {errorMsg && (
          <div className="bg-rose-50 border border-rose-200 text-rose-700 px-4 py-3 rounded-2xl text-xs font-semibold flex items-center gap-2 animate-in fade-in">
            <span className="material-symbols-outlined text-base shrink-0">error</span>
            <span>{errorMsg}</span>
          </div>
        )}

        {/* 1. Mobile Number Input Card */}
        <div className="bg-white rounded-2xl p-4 border border-outline-variant/30 shadow-sm space-y-2.5">
          <div className="flex justify-between items-center">
            <label className="text-caption font-bold uppercase tracking-wider text-on-surface-variant">
              Mobile Number
            </label>
            {currentUser?.phone && (
              <button 
                type="button"
                onClick={handleUseMyNumber}
                className="text-[11px] text-primary font-bold hover:underline cursor-pointer flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-xs">person</span>
                Use My Number
              </button>
            )}
          </div>

          <div className="flex items-center bg-slate-50 border border-outline-variant/40 rounded-xl px-3 h-12 focus-within:bg-white focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 transition-all">
            <span className="text-sm font-bold text-slate-500 mr-2 border-r border-slate-300 pr-2">+91</span>
            <input 
              type="tel"
              maxLength={10}
              value={mobileNumber}
              onChange={(e) => {
                const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                setMobileNumber(val);
                setErrorMsg('');
              }}
              placeholder="Enter 10-digit mobile number"
              className="w-full bg-transparent outline-none font-mono font-bold text-base text-on-surface tracking-wider placeholder:font-normal placeholder:tracking-normal placeholder:text-slate-400"
            />
            {mobileNumber.length === 10 && (
              <span className="material-symbols-outlined text-emerald-600 text-lg">check_circle</span>
            )}
          </div>
        </div>

        {/* 2. Operator & Circle Selector */}
        <div className="bg-white rounded-2xl p-4 border border-outline-variant/30 shadow-sm space-y-3">
          <label className="text-caption font-bold uppercase tracking-wider text-on-surface-variant block">
            Select Telecom Operator
          </label>

          <div className="grid grid-cols-4 gap-2">
            {OPERATORS.map((op) => {
              const isSelected = operator === op.name;
              return (
                <button
                  key={op.name}
                  type="button"
                  onClick={() => {
                    setOperator(op.name);
                    setSelectedPlan(null);
                    setCustomAmount('');
                  }}
                  className={`py-2.5 px-2 rounded-xl flex flex-col items-center justify-center gap-1 transition-all border cursor-pointer ${
                    isSelected 
                      ? `${op.border} bg-purple-50/70 ring-2 ring-primary/25 shadow-sm` 
                      : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700'
                  }`}
                >
                  <span className={`w-8 h-8 rounded-full ${op.bg} text-white flex items-center justify-center font-black text-xs shadow-sm`}>
                    {op.name.charAt(0)}
                  </span>
                  <span className={`text-xs font-bold ${isSelected ? 'text-primary' : 'text-slate-800'}`}>
                    {op.name}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Circle Selector */}
          <div className="pt-2 border-t border-slate-100 flex items-center justify-between">
            <span className="text-xs text-slate-500 font-medium">Telecom Circle</span>
            <select
              value={circle}
              onChange={(e) => setCircle(e.target.value)}
              className="text-xs font-bold text-primary bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 outline-none cursor-pointer"
            >
              {CIRCLES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
        </div>

        {/* 3. Plans Selector Tabs */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-caption font-bold uppercase tracking-wider text-on-surface-variant">
              Select Recharge Plan
            </label>
            <span className="text-[11px] text-slate-500 font-medium">{filteredPlans.length} plans available</span>
          </div>

          {/* Category Tabs */}
          <div className="flex gap-1.5 overflow-x-auto no-scrollbar py-0.5">
            {['All', 'Popular', 'Unlimited', 'Data Add-on', 'Top-up'].map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setActiveTab(tab)}
                className={`px-3 py-1.5 rounded-full text-xs font-bold shrink-0 transition-all cursor-pointer ${
                  activeTab === tab
                    ? 'bg-primary text-white shadow-sm'
                    : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>

          {/* Custom Amount Field */}
          <div className="bg-white rounded-xl p-3 border border-outline-variant/30 flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-700 shrink-0">Custom Amount (₹)</span>
            <div className="relative flex-grow max-w-[140px]">
              <span className="absolute left-2.5 top-2 text-xs font-bold text-slate-400">₹</span>
              <input 
                type="number"
                min="1"
                value={customAmount}
                onChange={(e) => {
                  setCustomAmount(e.target.value);
                  if (e.target.value) setSelectedPlan(null);
                  setErrorMsg('');
                }}
                placeholder="Enter amount"
                className="w-full bg-slate-50 border border-slate-200 rounded-lg pl-6 pr-2 py-1.5 text-xs font-bold outline-none focus:border-primary"
              />
            </div>
          </div>

          {/* Plans Grid */}
          {isLoadingPlans ? (
            <div className="space-y-2 py-4 text-center">
              <span className="inline-block w-6 h-6 border-2 border-primary/30 border-t-primary rounded-full animate-spin"></span>
              <p className="text-xs text-slate-500">Fetching {operator} plans...</p>
            </div>
          ) : (
            <div className="space-y-2.5 max-h-[280px] overflow-y-auto pr-1">
              {filteredPlans.map((plan) => {
                const isSelected = selectedPlan?.id === plan.id && !customAmount;
                const canAfford = balance >= plan.amount;
                return (
                  <div
                    key={plan.id}
                    onClick={() => {
                      setSelectedPlan(plan);
                      setCustomAmount('');
                      setErrorMsg('');
                    }}
                    className={`p-3.5 rounded-2xl border transition-all cursor-pointer text-left relative ${
                      isSelected
                        ? 'bg-purple-50/80 border-primary ring-2 ring-primary/20 shadow-sm'
                        : 'bg-white border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="flex justify-between items-start">
                      <div className="flex items-center gap-2">
                        <span className="font-display font-black text-xl text-primary">₹{plan.amount}</span>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                          {plan.validity}
                        </span>
                        {plan.data !== 'NA' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-800">
                            {plan.data}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        {!canAfford && (
                          <span className="text-[10px] font-bold text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded">
                            Low Balance
                          </span>
                        )}
                        <span className={`material-symbols-outlined text-lg ${isSelected ? 'text-primary' : 'text-slate-300'}`}>
                          {isSelected ? 'check_circle' : 'radio_button_unchecked'}
                        </span>
                      </div>
                    </div>

                    <p className="text-xs text-slate-600 font-medium mt-1.5 line-clamp-2">
                      {plan.description}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 4. Payment Breakdown & Confirmation */}
        <div className="bg-white rounded-2xl p-4 border border-outline-variant/30 shadow-sm space-y-3">
          <h4 className="text-caption font-bold uppercase tracking-wider text-on-surface-variant">
            Payment Summary
          </h4>

          <div className="space-y-1.5 text-xs">
            <div className="flex justify-between items-center text-slate-600">
              <span>Recharge Pack</span>
              <span className="font-bold text-slate-900">₹{currentAmount.toFixed(2)}</span>
            </div>
            <div className="flex justify-between items-center text-slate-600">
              <span>Current Rewards Balance</span>
              <span className="font-mono font-semibold text-primary">₹{balance.toFixed(2)}</span>
            </div>
            <div className="flex justify-between items-center pt-2 border-t border-slate-100 font-bold">
              <span>Remaining Balance After Recharge</span>
              <span className={`font-mono ${isBalanceSufficient ? 'text-emerald-700' : 'text-rose-600'}`}>
                {isBalanceSufficient 
                  ? `₹${(balance - currentAmount).toFixed(2)}`
                  : 'Insufficient Funds'}
              </span>
            </div>
          </div>

          {!isBalanceSufficient && currentAmount > 0 && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 p-2.5 rounded-xl text-[11px] font-medium flex items-center gap-2">
              <span className="material-symbols-outlined text-base text-amber-600 shrink-0">warning</span>
              <span>
                Your reward balance is short by ₹{(currentAmount - balance).toFixed(2)}. Earn more cashback by shopping at partner stores!
              </span>
            </div>
          )}

          {/* Submit Action Button */}
          <button
            type="button"
            onClick={handleRechargeClick}
            disabled={!isNumberValid || !currentAmount || !isBalanceSufficient || isProcessing}
            className={`w-full h-13 rounded-xl font-title-md flex items-center justify-center gap-2 shadow-lg transition-all ${
              isNumberValid && currentAmount > 0 && isBalanceSufficient && !isProcessing
                ? 'btn-primary-gradient text-white active:scale-98 cursor-pointer shadow-primary/25'
                : 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
            }`}
          >
            {isProcessing ? (
              <>
                <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></span>
                <span>Processing Recharge...</span>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-xl">bolt</span>
                <span>Pay ₹{currentAmount > 0 ? currentAmount.toFixed(0) : '0'} with Rewards</span>
              </>
            )}
          </button>
        </div>
      </main>

      
    </div>
  );
}

// ─── SUBVIEW 4: ADD FUNDS TO WALLET (DYNAMIC QR & RAZORPAY) ───
function AddFundsSubView({ balance, currentUser, onBack, setBalance, onSuccess }) {
  const navigate = useNavigate();
  const { t } = useLanguageStore();

  const [amount, setAmount] = useState('500');
  const [paymentMethod, setPaymentMethod] = useState('DYNAMIC_QR'); // 'DYNAMIC_QR' | 'RAZORPAY'
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Dynamic QR Modal State
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrData, setQrData] = useState(null);
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [utrInput, setUtrInput] = useState('');
  const [utrError, setUtrError] = useState('');
  const [isClaimingUtr, setIsClaimingUtr] = useState(false);

  // Success Receipt State
  const [successReceipt, setSuccessReceipt] = useState(null);

  const amountNum = parseFloat(amount) || 0;
  const isValidAmount = amountNum >= 1;

  // Razorpay Script Loader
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

  // Razorpay Checkout Flow
  const handlePayViaRazorpay = async () => {
    if (!isValidAmount) {
      setErrorMsg('Please enter a valid amount (minimum ₹1).');
      return;
    }
    setIsProcessing(true);
    setErrorMsg('');

    try {
      const isLoaded = await loadRazorpayScript();
      if (!isLoaded) {
        setErrorMsg('Razorpay payment gateway failed to load. Please check your internet connection.');
        setIsProcessing(false);
        return;
      }

      const orderRes = await UserAPI.createWalletOrder(amountNum);
      if (!orderRes.success) {
        throw new Error(orderRes.message || 'Could not create recharge order');
      }

      const { order } = orderRes;
      const options = {
        key: order.key || import.meta.env.VITE_RAZORPAY_KEY_ID,
        amount: order.amount,
        currency: order.currency || 'INR',
        name: 'ZeeBac Wallet Top-up',
        description: 'Recharge ZeeBac Wallet Balance',
        order_id: order.id,
        notes: {
          type: 'customer_wallet_recharge',
          purpose: 'Wallet Add Fund',
        },
        handler: async function (response) {
          try {
            setIsProcessing(true);
            const verifyRes = await UserAPI.verifyWalletPayment({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            });

            if (verifyRes.success) {
              const newBal = verifyRes.data.balance;
              const newTx = {
                id: `TX-${Date.now()}`,
                name: 'Wallet Top-up via Razorpay',
                time: new Date().toLocaleString(),
                amount: `+₹${amountNum.toFixed(2)}`,
                status: 'Credited',
                icon: 'add_card',
                utr: response.razorpay_payment_id,
              };
              onSuccess(newBal, newTx);
              setSuccessReceipt({
                amount: amountNum,
                newBalance: newBal,
                method: 'Razorpay Online Gateway',
                refId: response.razorpay_payment_id,
                date: new Date().toLocaleString(),
              });
            } else {
              setErrorMsg(verifyRes.message || 'Payment verification failed');
            }
          } catch (err) {
            setErrorMsg(err.response?.data?.message || err.message || 'Error verifying Razorpay payment');
          } finally {
            setIsProcessing(false);
          }
        },
        prefill: {
          name: currentUser.name || 'ZeeBac User',
          contact: currentUser.phone ? String(currentUser.phone).replace(/\D/g, '').slice(-10) : '',
          email: currentUser.email || '',
        },
        theme: {
          color: '#7c3aed',
        },
      };

      // Same tab, not a popup: netbanking pages go blank in popup windows.
      const rzp = new window.Razorpay(withRazorpayRedirect(options, 'wallet_topup', { amount: amountNum }));
      rzp.on('payment.failed', function (res) {
        setErrorMsg(`Payment cancelled or failed: ${res.error?.description || 'Gateway error'}`);
        setIsProcessing(false);
      });
      rzp.open();
    } catch (err) {
      setErrorMsg(err.response?.data?.message || err.message || 'Failed to initiate Razorpay payment');
      setIsProcessing(false);
    }
  };

  // Dynamic QR Generation Flow
  const handleGenerateDynamicQr = async () => {
    if (!isValidAmount) {
      setErrorMsg('Please enter a valid amount (minimum ₹1).');
      return;
    }
    setIsProcessing(true);
    setErrorMsg('');

    try {
      const res = await UserAPI.getWalletDynamicQr(amountNum);
      if (!res.success) {
        throw new Error(res.message || 'Failed to generate dynamic UPI QR');
      }

      const upiUri = res.data.upiUri;
      const dataUrl = await QRCode.toDataURL(upiUri, {
        width: 320,
        margin: 1,
        color: { dark: '#3b0764', light: '#ffffff' },
      });

      setQrData({
        ...res.data,
        qrImageUrl: dataUrl,
      });
      setUtrInput('');
      setUtrError('');
      // The UPI app opens from the "Open UPI app" button in the sheet. It used to
      // be launched here by script, after an await and outside any tap: browsers
      // and older app builds then left the page blank instead of opening the app.
      setShowQrModal(true);
    } catch (err) {
      setErrorMsg(err.response?.data?.message || err.message || 'Failed to generate Dynamic UPI QR');
    } finally {
      setIsProcessing(false);
    }
  };

  // Claim Dynamic QR Payment via 12-digit UTR
  const handleClaimUtrPayment = async () => {
    const clean = utrInput.trim();
    if (!clean || clean.length !== 12 || !/^\d{12}$/.test(clean)) {
      setUtrError('Please enter a valid 12-digit UPI UTR / Reference ID.');
      return;
    }

    setIsClaimingUtr(true);
    setUtrError('');

    try {
      const res = await UserAPI.claimWalletUpiUtr(clean, amountNum);
      if (res.success && res.pending) {
        // UPI top-ups are added only after Zeebac verifies the UTR — balance unchanged for now.
        setShowQrModal(false);
        setSuccessReceipt({
          amount: amountNum,
          newBalance: null,
          pending: true,
          method: 'UPI — verification pending',
          refId: clean,
          date: new Date().toLocaleString(),
        });
      } else if (res.success) {
        const newBal = res.data.balance;
        const newTx = {
          id: `TX-${Date.now()}`,
          name: 'Wallet Top-up via Dynamic UPI QR',
          time: new Date().toLocaleString(),
          amount: `+₹${amountNum.toFixed(2)}`,
          status: 'Credited',
          icon: 'qr_code_2',
          utr: clean,
        };
        onSuccess(newBal, newTx);
        setShowQrModal(false);
        setSuccessReceipt({
          amount: amountNum,
          newBalance: newBal,
          method: 'Dynamic UPI QR (0% Extra Charge)',
          refId: clean,
          date: new Date().toLocaleString(),
        });
      } else {
        setUtrError(res.message || 'Could not verify UPI payment.');
      }
    } catch (err) {
      setUtrError(err.response?.data?.message || err.message || 'Payment verification failed. Ensure payment is completed.');
    } finally {
      setIsClaimingUtr(false);
    }
  };

  // Copy UPI ID helper
  const handleCopyUpi = () => {
    if (qrData?.payeeVpa) {
      navigator.clipboard.writeText(qrData.payeeVpa);
      setCopiedUpi(true);
      setTimeout(() => setCopiedUpi(false), 2000);
    }
  };

  // Success Receipt Overlay
  if (successReceipt) {
    return (
      <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-16">
        <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-xs">
          <div className="app-container flex items-center justify-between">
            <h2 className="font-display text-title-md text-primary font-bold">{t('Recharge Receipt')}</h2>
          </div>
        </header>

        <main className="flex-grow app-container px-container-margin py-xl space-y-6 flex flex-col items-center justify-center text-center">
          <div className="w-20 h-20 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center shadow-lg animate-bounce">
            <span className="material-symbols-outlined text-[48px]">check_circle</span>
          </div>

          <div className="space-y-1">
            <span className="inline-block px-3 py-1 bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold rounded-full uppercase tracking-wider">
              {successReceipt.pending ? t('Payment Submitted') : t('Funds Added Successfully')}
            </span>
            <h1 className="text-4xl font-black text-gray-900 pt-2">₹{successReceipt.amount.toFixed(2)}</h1>
            <p className="text-sm text-gray-500">
              {successReceipt.pending
                ? t('Will be added to your wallet after Zeebac verifies your UPI payment')
                : t('Credited to your ZeeBac Wallet')}
            </p>
          </div>

          <div className="w-full max-w-sm bg-white rounded-2xl border border-gray-100 p-5 shadow-sm text-left space-y-3">
            <div className="flex justify-between items-center text-xs">
              <span className="text-gray-500">{successReceipt.pending ? t('Status') : t('Updated Balance')}</span>
              <span className="font-bold text-emerald-600 text-sm">
                {successReceipt.pending ? t('Verification pending') : `₹${successReceipt.newBalance.toFixed(2)}`}
              </span>
            </div>
            <div className="flex justify-between items-center text-xs">
              <span className="text-gray-500">{t('Payment Method')}</span>
              <span className="font-medium text-gray-900">{successReceipt.method}</span>
            </div>
            {successReceipt.refId && (
              <div className="flex justify-between items-center text-xs">
                <span className="text-gray-500">{t('Reference / UTR')}</span>
                <span className="font-mono text-gray-700 font-bold">{successReceipt.refId}</span>
              </div>
            )}
            <div className="flex justify-between items-center text-xs">
              <span className="text-gray-500">{t('Merchant Transfer Fee')}</span>
              <span className="font-bold text-emerald-600">₹0.00 (Zero Extra Charge)</span>
            </div>
            <div className="flex justify-between items-center text-xs pt-1 border-t border-gray-100">
              <span className="text-gray-500">{t('Date & Time')}</span>
              <span className="text-gray-600">{successReceipt.date}</span>
            </div>
          </div>

          <div className="w-full max-w-sm bg-purple-50 border border-purple-200/60 rounded-xl p-3.5 text-left flex items-start gap-3">
            <span className="material-symbols-outlined text-purple-600 text-[20px] mt-0.5">verified</span>
            <p className="text-xs text-purple-900 leading-relaxed font-medium">
              You can now transfer or pay merchants with your wallet balance with <strong>0% extra fee</strong>!
            </p>
          </div>

          <button
            onClick={onBack}
            className="w-full max-w-sm py-3.5 rounded-xl bg-gradient-to-r from-primary to-purple-600 text-white font-bold text-sm shadow-md active:scale-95 transition-all cursor-pointer"
          >
            {t('Back to Wallet')}
          </button>
        </main>
      </div>
    );
  }

  const quickAmounts = [100, 200, 500, 1000, 2000];
  const isUpi = paymentMethod === 'DYNAMIC_QR';
  const isMobileDevice = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      {/* Header */}
      <header className="sticky top-0 z-40 bg-white/90 backdrop-blur-md px-container-margin py-3 border-b border-outline-variant/10 shadow-xs">
        <div className="app-container max-w-lg mx-auto flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back"
            className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center transition-transform active:scale-95 cursor-pointer"
          >
            <span className="material-symbols-outlined text-primary">arrow_back</span>
          </button>
          <h1 className="font-display text-title-md text-gray-900 font-bold flex-1">{t('Add Money')}</h1>
          <div className="text-right">
            <span className="block text-[10px] text-gray-500 uppercase font-bold tracking-wider">{t('Balance')}</span>
            <span className="text-sm font-black text-primary">₹{Number(balance || 0).toFixed(2)}</span>
          </div>
        </div>
      </header>

      <main className="flex-grow app-container max-w-lg mx-auto w-full px-container-margin pt-5 pb-36 space-y-5 text-left">
        {/* 1. Amount */}
        <section className="bg-white rounded-3xl border border-gray-100 shadow-sm p-5 space-y-4">
          <label htmlFor="add-amount" className="block text-xs font-bold text-gray-500 uppercase tracking-wider">
            {t('Enter Amount')}
          </label>
          <div className="flex items-center gap-2 border-b-2 border-gray-100 focus-within:border-primary pb-2 transition-colors">
            <span className="text-3xl font-black text-gray-400">₹</span>
            <input
              id="add-amount"
              type="number"
              inputMode="numeric"
              min="1"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setErrorMsg('');
              }}
              placeholder="0"
              className="flex-1 min-w-0 text-4xl font-black text-gray-900 bg-transparent outline-none placeholder:text-gray-300 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            {quickAmounts.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => {
                  setAmount(String(v));
                  setErrorMsg('');
                }}
                className={`px-4 py-2 rounded-full text-xs font-bold border transition-all active:scale-95 cursor-pointer ${
                  amount === String(v)
                    ? 'bg-primary text-white border-primary'
                    : 'bg-white text-gray-700 border-gray-200 hover:border-primary/40'
                }`}
              >
                ₹{v}
              </button>
            ))}
          </div>
        </section>

        {/* 2. Payment method */}
        <section className="space-y-2.5">
          <h2 className="text-xs font-bold text-gray-500 uppercase tracking-wider px-1">{t('Pay Using')}</h2>

          {[
            {
              id: 'DYNAMIC_QR',
              icon: 'qr_code_2',
              title: t('UPI'),
              sub: t('GPay, PhonePe, Paytm, BHIM or scan QR'),
              badge: t('No fee'),
              badgeCls: 'bg-emerald-100 text-emerald-800',
            },
            {
              id: 'RAZORPAY',
              icon: 'credit_card',
              title: t('Card / Netbanking'),
              sub: t('Debit card, credit card, netbanking via Razorpay'),
              badge: t('Bank charges may apply'),
              badgeCls: 'bg-amber-100 text-amber-800',
            },
          ].map((m) => {
            const active = paymentMethod === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  setPaymentMethod(m.id);
                  setErrorMsg('');
                }}
                aria-pressed={active}
                className={`w-full bg-white rounded-2xl p-4 border-2 flex items-center gap-3 text-left transition-all cursor-pointer ${
                  active ? 'border-primary shadow-md' : 'border-gray-100 hover:border-gray-200'
                }`}
              >
                <span
                  className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                    active ? 'bg-primary text-white' : 'bg-gray-100 text-gray-600'
                  }`}
                >
                  <span className="material-symbols-outlined text-[24px]">{m.icon}</span>
                </span>
                <span className="flex-1 min-w-0">
                  <span className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-[15px] text-gray-900">{m.title}</span>
                    <span className={`px-2 py-0.5 text-[10px] font-black rounded-full ${m.badgeCls}`}>{m.badge}</span>
                  </span>
                  <span className="block text-xs text-gray-500 mt-0.5">{m.sub}</span>
                </span>
                <span
                  className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                    active ? 'border-primary' : 'border-gray-300'
                  }`}
                >
                  {active && <span className="w-2.5 h-2.5 rounded-full bg-primary" />}
                </span>
              </button>
            );
          })}

          {isUpi && (
            <p className="text-[11px] text-gray-500 px-1 leading-relaxed">
              {t('After paying, enter the 12-digit UPI reference (UTR). Money is added once ZeeBac confirms the payment.')}
            </p>
          )}
        </section>

        {/* 3. At a store */}
        <button
          type="button"
          onClick={() => navigate('/scan')}
          className="w-full bg-white rounded-2xl border border-dashed border-primary/40 p-4 flex items-center gap-3 text-left hover:bg-purple-50/40 transition-colors cursor-pointer"
        >
          <span className="w-11 h-11 rounded-xl bg-purple-50 text-primary flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-[24px]">qr_code_scanner</span>
          </span>
          <span className="flex-1 min-w-0">
            <span className="block font-extrabold text-[14px] text-gray-900">{t('At a ZeeBac partner store?')}</span>
            <span className="block text-xs text-gray-500 mt-0.5">{t("Scan the store's QR to pay there directly")}</span>
          </span>
          <span className="material-symbols-outlined text-gray-400">chevron_right</span>
        </button>

        {errorMsg && (
          <div role="alert" className="bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl p-3 flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">error</span>
            <span>{errorMsg}</span>
          </div>
        )}
      </main>

      {/* Sticky pay bar */}
      <div className="fixed bottom-0 inset-x-0 z-40 bg-white/95 backdrop-blur-md border-t border-gray-100 shadow-[0_-4px_20px_rgba(0,0,0,0.05)] pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="app-container max-w-lg mx-auto px-container-margin pt-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-gray-500">{t('You pay')}</span>
            <span className="font-black text-gray-900 text-base">₹{amountNum.toFixed(2)}</span>
          </div>
          <button
            type="button"
            disabled={!isValidAmount || isProcessing}
            onClick={isUpi ? handleGenerateDynamicQr : handlePayViaRazorpay}
            className="w-full py-4 rounded-2xl bg-gradient-to-r from-primary to-purple-600 text-white font-extrabold text-sm shadow-md active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isProcessing ? (
              <>
                <span className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>{t('Please wait...')}</span>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-[20px]">{isUpi ? 'qr_code_2' : 'lock'}</span>
                <span>{isUpi ? `${t('Pay')} ₹${amountNum.toFixed(2)} ${t('with UPI')}` : `${t('Pay')} ₹${amountNum.toFixed(2)} ${t('securely')}`}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* UPI payment sheet */}
      {showQrModal && qrData && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center"
          onClick={() => setShowQrModal(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="bg-white w-full sm:max-w-sm rounded-t-[2rem] sm:rounded-[2rem] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl max-h-[92vh] overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="font-extrabold text-lg text-gray-900">{t('Pay with UPI')}</h3>
                <p className="text-xs text-gray-500">
                  {t('Amount')}: <strong className="text-gray-900">₹{Number(qrData.amount || 0).toFixed(2)}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowQrModal(false)}
                aria-label="Close"
                className="w-9 h-9 rounded-full bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-gray-500 cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {/* Step 1 */}
            <div className="space-y-3">
              <p className="text-xs font-bold text-gray-800 flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-primary text-white text-[11px] flex items-center justify-center">1</span>
                {isMobileDevice ? t('Pay in your UPI app') : t('Scan with any UPI app')}
              </p>

              {isMobileDevice && (
                <a
                  href={qrData.upiUri}
                  className="w-full py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm flex items-center justify-center gap-2 active:scale-95 transition-transform"
                >
                  <span className="material-symbols-outlined text-[18px]">open_in_new</span>
                  <span>{t('Open UPI app')}</span>
                </a>
              )}

              <div className="flex flex-col items-center gap-1">
                {isMobileDevice && <span className="text-[11px] text-gray-400">{t('or scan this QR from another phone')}</span>}
                <img
                  src={qrData.qrImageUrl}
                  alt="UPI QR code"
                  className={`${isMobileDevice ? 'w-40 h-40' : 'w-56 h-56'} object-contain rounded-xl border border-gray-100 p-2`}
                />
              </div>

              <div className="bg-gray-50 border border-gray-200 rounded-xl p-2.5 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">{t('UPI ID')}</span>
                  <span className="font-mono font-bold text-gray-800 break-all">{qrData.payeeVpa}</span>
                </div>
                <button
                  type="button"
                  onClick={handleCopyUpi}
                  className="px-3 py-1.5 bg-white border border-gray-200 text-gray-700 text-[11px] font-bold rounded-lg hover:bg-gray-100 active:scale-95 cursor-pointer shrink-0"
                >
                  {copiedUpi ? t('Copied!') : t('Copy')}
                </button>
              </div>
            </div>

            {/* Step 2 */}
            <div className="border-t border-gray-100 pt-4 space-y-2">
              <label htmlFor="utr-input" className="text-xs font-bold text-gray-800 flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-primary text-white text-[11px] flex items-center justify-center">2</span>
                {t('Enter the 12-digit UPI reference (UTR)')}
              </label>
              <div className="flex gap-2">
                <input
                  id="utr-input"
                  type="text"
                  inputMode="numeric"
                  maxLength={12}
                  value={utrInput}
                  onChange={(e) => {
                    setUtrInput(e.target.value.replace(/\D/g, ''));
                    setUtrError('');
                  }}
                  placeholder="e.g. 423456789012"
                  className="flex-1 min-w-0 bg-gray-50 border border-gray-300 rounded-xl px-3 py-2.5 text-sm font-mono font-bold outline-none focus:border-primary"
                />
                <button
                  type="button"
                  disabled={utrInput.length !== 12 || isClaimingUtr}
                  onClick={handleClaimUtrPayment}
                  className="px-4 py-2.5 bg-primary text-white rounded-xl text-xs font-extrabold active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer flex items-center gap-1 shrink-0"
                >
                  {isClaimingUtr ? (
                    <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <span>{t('Submit')}</span>
                  )}
                </button>
              </div>
              {utrError && <p className="text-[11px] text-rose-600 font-semibold">{utrError}</p>}
              <p className="text-[11px] text-gray-500">
                {t('Find it in your UPI app under payment details, or in the bank SMS.')}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
