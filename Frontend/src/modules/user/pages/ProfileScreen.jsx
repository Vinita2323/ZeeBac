import { useState, useEffect, useRef, useCallback } from 'react';
import useReferralStatus from '../../../hooks/useReferralStatus';
import { useNavigate, useLocation, useParams } from 'react-router-dom';
import { UserAPI, SupportAPI } from '../../../services/api';
import BottomNavBar from '../components/common/BottomNavBar';
import useAuthStore from '../../../store/useAuthStore';
import { saveFile, shareImage } from '../../../utils/fileActions';
import useQrCode from '../../../hooks/useQrCode';
import useSupportConfig, { toWhatsAppHref } from '../../../hooks/useSupportConfig';
import { getBiometricSupportStatus, describeBiometricUnsupportedReason, registerBiometricCredential } from '../../../utils/biometric.util';
import LoanComingSoonModal from '../components/LoanComingSoonModal';
import LogoutConfirmModal from '../../../components/common/LogoutConfirmModal';
import DeleteAccountModal from '../../../components/common/DeleteAccountModal';
import useLanguageStore from '../../../store/useLanguageStore';
import StoreBillsSubView from '../components/StoreBillsSubView';
import OnlineOrdersSubView from '../components/OnlineOrdersSubView';
import { toast } from 'react-hot-toast';
import useOtpTimers from '../../../hooks/useOtpTimers';
import OtpTimerBar from '../../../components/common/OtpTimerBar';

const PROFILE_SECTIONS = ['edit-profile', 'linked-accounts', 'support', 'qr-code', 'refer-earn', 'audits', 'bills'];
const PROFILE_SECTION_ALIASES = { invoices: 'bills', edit: 'edit-profile', qr: 'qr-code', refer: 'refer-earn' };
// Sections that live at their own top-level URL instead of /profile/<section>
const TOP_LEVEL_SECTION_PATHS = { 'refer-earn': '/refer-earn' };
const sectionPath = (s) => TOP_LEVEL_SECTION_PATHS[s] || `/profile/${s}`;

// Email is optional. Older app versions saved the "guest@zeebac.com"
// placeholder as if the customer had typed it; that counts as no email.
const realEmail = (email) => {
  const e = String(email || '').trim();
  return e.toLowerCase() === 'guest@zeebac.com' ? '' : e;
};

export default function ProfileScreen({ forcedSection = null }) {
  // Admin's refer & earn switch: off hides the entry and the page.
  const referral = useReferralStatus();
  const navigate = useNavigate();
  const location = useLocation();
  const logout = useAuthStore((state) => state.logout);
  const updateProfileStore = useAuthStore((state) => state.updateProfile);
  const currentUser = useAuthStore((state) => state.currentUser) || {};
  const { t } = useLanguageStore();
  // Each profile section has its own URL: /profile/<section>. The URL is the single source of truth,
  // so refresh, share links and the browser/hardware back button all work naturally.
  const { section: routeSection } = useParams();
  const section = forcedSection || routeSection;
  const subView = PROFILE_SECTION_ALIASES[section] || (PROFILE_SECTIONS.includes(section) ? section : null);

  const setSubView = useCallback(
    (next) => {
      if (next) {
        navigate(sectionPath(PROFILE_SECTION_ALIASES[next] || next), { state: { fromProfile: true } });
      } else if (location.state?.fromProfile) {
        navigate(-1); // opened from the profile menu → step back to it (no duplicate history entry)
      } else {
        navigate('/profile', { replace: true }); // opened from elsewhere / deep link → go to the profile menu
      }
    },
    [navigate, location.state]
  );

  // Legacy links (state / query based) → redirect to the section URL
  useEffect(() => {
    const legacy =
      (location.state?.openLinkedAccounts && 'linked-accounts') ||
      ((location.state?.openBills || /[?&](tab|subView)=bills/.test(location.search)) && 'bills') ||
      location.state?.subView;
    if (legacy && !section) navigate(sectionPath(PROFILE_SECTION_ALIASES[legacy] || legacy), { replace: true });
    else if (!forcedSection && subView && TOP_LEVEL_SECTION_PATHS[subView]) navigate(TOP_LEVEL_SECTION_PATHS[subView], { replace: true, state: location.state }); // /profile/refer-earn → /refer-earn
    else if (section && !subView) navigate('/profile', { replace: true }); // unknown section
    else if (section === 'orders' || section === 'my-orders') navigate('/orders', { replace: true });
  }, [location.key, section]);

  const [showLoanModal, setShowLoanModal] = useState(false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showDeleteAccount, setShowDeleteAccount] = useState(false);

  const handleConfirmLogout = () => {
    setShowLogoutConfirm(false);
    logout('customer');
    window.location.replace('/login');
  };
  
  // Profile state
  const [profile, setProfile] = useState({
    name: currentUser.name || 'Guest User',
    phone: currentUser.phone || '+91 9999999999',
    email: realEmail(currentUser.email),
    profileImage: currentUser.profileImage || null,
    zeebacId: currentUser.zeebacId || ''
  });

  const customerZeebacId = currentUser?.zeebacId || profile?.zeebacId || (currentUser?.phone === '9335825081' || profile?.phone === '9335825081' ? 'ZBC-5266' : (currentUser?.phone ? `ZBC-${currentUser.phone.slice(-4)}` : 'ZBC-5266'));

  const handleCopyZeebacId = (e) => {
    e?.stopPropagation?.();
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(customerZeebacId).catch(() => {});
    }
    toast.success(`Zeebac ID ${customerZeebacId} copied!`, { id: 'copy-zeebac-id' });
  };

  // Sync profile from backend on mount to ensure fresh zeebacId
  useEffect(() => {
    let isMounted = true;
    UserAPI.getProfile().then((res) => {
      if (isMounted && res?.data) {
        updateProfileStore(res.data);
      }
    }).catch(() => {});
    return () => { isMounted = false; };
  }, []);

  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const [showImageOptions, setShowImageOptions] = useState(false);

  const [photoBusy, setPhotoBusy] = useState(false);

  const handleImageUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow picking the same file again
    if (!file) return;
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error(t('Please choose a JPG, PNG or WEBP image'));
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error(t('Photo is too large. Please choose an image under 5 MB.'));
      return;
    }
    const previous = profile.profileImage;
    const preview = URL.createObjectURL(file);
    setProfile((p) => ({ ...p, profileImage: preview })); // instant preview
    setShowImageOptions(false);
    setPhotoBusy(true);
    try {
      const res = await UserAPI.uploadProfilePhoto(file);
      const url = res?.data?.profileImage;
      if (!res?.success || !url) throw new Error(res?.message || 'Upload failed');
      setProfile((p) => ({ ...p, profileImage: url }));
      updateProfileStore({ profileImage: url });
      toast.success(t('Profile photo updated'));
    } catch (error) {
      setProfile((p) => ({ ...p, profileImage: previous }));
      toast.error(error.response?.data?.message || t('Could not upload photo. Please try again.'));
    } finally {
      URL.revokeObjectURL(preview);
      setPhotoBusy(false);
    }
  };

  const handleRemovePhoto = async () => {
    const previous = profile.profileImage;
    setProfile((p) => ({ ...p, profileImage: null }));
    setShowImageOptions(false);
    try {
      await UserAPI.removeProfilePhoto();
      updateProfileStore({ profileImage: null });
      toast.success(t('Profile photo removed'));
    } catch (error) {
      setProfile((p) => ({ ...p, profileImage: previous }));
      toast.error(t('Could not remove photo. Please try again.'));
    }
  };

  // Linked Accounts State
  const [paymentDetails, setPaymentDetails] = useState({
    accountHolderName: currentUser?.bankDetails?.accountHolderName || currentUser?.name || '',
    upiId: currentUser?.bankDetails?.upiId || '',
    bankName: currentUser?.bankDetails?.bankName || '',
    accNo: currentUser?.bankDetails?.accountNumber || '',
    ifscCode: currentUser?.bankDetails?.ifscCode || '',
    isVerified: !!currentUser?.bankDetails?.isVerified,
  });

  // Local Storage integration for persistence
  useEffect(() => {
    if (currentUser) {
      setProfile({
        name: currentUser.name || 'Guest User',
        phone: currentUser.phone || '+91 9999999999',
        email: realEmail(currentUser.email),
        profileImage: currentUser.profileImage || null,
        zeebacId: currentUser.zeebacId || ''
      });
      if (currentUser.bankDetails) {
        setPaymentDetails({
          accountHolderName: currentUser.bankDetails.accountHolderName || currentUser.name || '',
          upiId: currentUser.bankDetails.upiId || '',
          bankName: currentUser.bankDetails.bankName || '',
          accNo: currentUser.bankDetails.accountNumber || '',
          ifscCode: currentUser.bankDetails.ifscCode || '',
          isVerified: !!currentUser.bankDetails.isVerified,
        });
      }
    }
  }, [currentUser]);

  // Settings Toggles
  const [notifications, setNotifications] = useState(currentUser?.preferences?.pushNotifications ?? true);
  const [biometrics, setBiometrics] = useState(currentUser?.security?.biometricEnabled || false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [pinMode, setPinMode] = useState('setup'); // 'setup' | 'change'
  const [securityToast, setSecurityToast] = useState('');
  // Checked once on mount so an unsupported device (e.g. Play Services FIDO
  // module missing/outdated — common on older/budget Android phones) shows a
  // disabled toggle with the real reason upfront, instead of letting the user
  // go through PIN setup only to have biometric enrollment fail afterwards.
  const [biometricSupport, setBiometricSupport] = useState({ checked: false, supported: true, reason: null, detail: null });

  useEffect(() => {
    if (currentUser?.security) {
      setBiometrics(!!currentUser.security.biometricEnabled);
    }
    if (currentUser?.preferences) {
      setNotifications(currentUser.preferences.pushNotifications ?? true);
    }
  }, [currentUser]);

  useEffect(() => {
    let cancelled = false;
    getBiometricSupportStatus().then((status) => {
      if (!cancelled) setBiometricSupport({ checked: true, ...status });
    });
    return () => { cancelled = true; };
  }, []);

  const handleToggleNotifications = async (e) => {
    const next = e.target.checked;
    setNotifications(next); // optimistic
    try {
      const res = await UserAPI.updateProfile({ preferences: { pushNotifications: next } });
      if (res.success) {
        updateProfileStore({ preferences: { ...currentUser?.preferences, pushNotifications: next } });
      } else {
        setNotifications(!next);
      }
    } catch (err) {
      console.error('Failed to update notification preference', err);
      setNotifications(!next);
    }
  };

  const enrollBiometrics = async () => {
    try {
      const status = await getBiometricSupportStatus();
      if (!status.supported) {
        setBiometrics(false);
        setSecurityToast(`${describeBiometricUnsupportedReason(status.reason, status.detail)}`);
        setTimeout(() => setSecurityToast(''), 7000);
        return;
      }

      const bioRes = await registerBiometricCredential(currentUser);
      if (bioRes.success) {
        await UserAPI.toggleBiometricSecurity(true, bioRes.credentialId);
        updateProfileStore({
          security: {
            // Read fresh from the store, not the closured `currentUser` prop —
            // this can run right after handleSubmitPin's own hasPin:true
            // update in the same PIN-setup flow, before this component
            // re-renders, and spreading the stale prop here would silently
            // revert hasPin back to false.
            ...useAuthStore.getState().currentUser?.security,
            biometricEnabled: true,
            biometricCredentialId: bioRes.credentialId,
          }
        });
        setBiometrics(true);
        setSecurityToast('Biometric security enabled! Cashouts are now protected with your fingerprint / Face ID.');
        setTimeout(() => setSecurityToast(''), 4000);
      } else {
        setSecurityToast(bioRes.error || 'Biometric registration cancelled.');
        setBiometrics(false);
        setTimeout(() => setSecurityToast(''), 4000);
      }
    } catch (err) {
      console.error(err);
      setSecurityToast('Failed to setup biometrics.');
      setBiometrics(false);
      setTimeout(() => setSecurityToast(''), 4000);
    }
  };

  const handleToggleBiometrics = async (e) => {
    const shouldEnable = e.target.checked;
    setSecurityToast('');

    if (shouldEnable) {
      // If user hasn't configured a backup PIN yet, prompt PIN setup first
      if (!currentUser?.security?.hasPin) {
        setPinMode('setup');
        setShowPinModal(true);
        return;
      }
      await enrollBiometrics();
    } else {
      try {
        const res = await UserAPI.toggleBiometricSecurity(false);
        if (res.success) {
          updateProfileStore({ security: { ...useAuthStore.getState().currentUser?.security, biometricEnabled: false } });
          setBiometrics(false);
          setSecurityToast('Biometric security disabled.');
          setTimeout(() => setSecurityToast(''), 3500);
        }
      } catch (err) {
        console.error('Failed to disable biometrics', err);
      }
    }
  };

  const handlePinSubmit = async (pin, currentPin) => {
    const res = await UserAPI.setupSecurityPin(pin, currentPin || null);
    if (res.success) {
      updateProfileStore({
        security: {
          ...useAuthStore.getState().currentUser?.security,
          hasPin: true,
        },
      });
      if (pinMode === 'setup') {
        await enrollBiometrics();
      } else {
        setSecurityToast('4-Digit Security PIN updated successfully.');
        setTimeout(() => setSecurityToast(''), 3500);
      }
    }
  };

  // Stats summary (dynamically read from localStorage)
  const [stats, setStats] = useState({
    totalEarned: '1,284.50',
    pendingRequests: 0
  });

  useEffect(() => {
    const fetchStats = async () => {
      try {
        const [walletRes, requestsRes] = await Promise.all([
          UserAPI.getMyWallet(),
          UserAPI.getMyCashbackRequests()
        ]);
        
        let pendingCount = 0;
        let totalEarned = 0;

        if (requestsRes.success) {
          pendingCount = requestsRes.data.filter(r => r.status === 'Pending').length;
        }
        if (walletRes.success) {
          totalEarned = walletRes.data.wallet?.totalEarned || 0;
        }

        setStats({
          totalEarned: totalEarned.toFixed(2),
          pendingRequests: pendingCount
        });
      } catch (err) {
        console.error('Failed to fetch stats', err);
      }
    };
    fetchStats();
  }, [subView]);

  const handleProfileSave = async (updatedProfile) => {
    try {
      await UserAPI.updateProfile({ name: updatedProfile.name, email: updatedProfile.email });
      setProfile(updatedProfile);
      updateProfileStore({ name: updatedProfile.name, email: updatedProfile.email });
      setSubView(null);
    } catch (err) {
      console.error('Failed to update profile', err);
    }
  };

  const handleSavePaymentDetails = async (newDetails) => {
    try {
      const res = await UserAPI.updateLinkedAccount(newDetails);
      if (res.success) {
        const updated = {
          accountHolderName: res.data?.accountHolderName || newDetails.accountHolderName,
          bankName: res.data?.bankName || newDetails.bankName,
          accNo: res.data?.accountNumber || newDetails.accNo,
          upiId: res.data?.upiId || newDetails.upiId,
          ifscCode: res.data?.ifscCode || newDetails.ifscCode,
          isVerified: true,
        };
        setPaymentDetails(updated);
        updateProfileStore({
          bankDetails: res.data || updated,
        });
        return { success: true, message: res.message || 'Bank account verified and linked successfully!' };
      }
      return { success: false, message: res.message || 'Verification failed' };
    } catch (error) {
      console.error("Failed to update linked account", error);
      const msg = error.response?.data?.message || error.message || "Failed to update account. Please try again.";
      return { success: false, message: msg };
    }
  };

  // SUBVIEW 1: EDIT PROFILE
  if (subView === 'edit-profile') {
    return (
      <EditProfileSubView 
        initialProfile={{ ...profile, zeebacId: customerZeebacId }} 
        onSave={handleProfileSave}
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // SUBVIEW 2: LINKED ACCOUNTS
  if (subView === 'linked-accounts') {
    return (
      <LinkedAccountsSubView 
        initialPayments={paymentDetails} 
        userPhone={currentUser?.phone || profile.phone}
        userName={currentUser?.name || profile.name}
        onSave={handleSavePaymentDetails}
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // SUBVIEW 3: HELP & SUPPORT
  if (subView === 'support') {
    return (
      <SupportSubView
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // SUBVIEW 4: MY QR CODE
  if (subView === 'qr-code') {
    return (
      <QRCodeSubView
        profile={profile}
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // SUBVIEW 5: REFER & EARN (only while the programme is on)
  if (subView === 'refer-earn' && !referral.loading && !referral.enabled) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3 px-6 text-center">
        <span className="material-symbols-outlined text-[40px] text-outline">card_giftcard</span>
        <p className="font-bold text-on-surface">{t('Refer & Earn is not available right now')}</p>
        <button
          type="button"
          onClick={() => (forcedSection ? navigate('/profile') : setSubView(null))}
          className="px-5 h-10 rounded-xl bg-primary text-white text-[13px] font-bold cursor-pointer"
        >
          {t('Back to Profile')}
        </button>
      </div>
    );
  }
  if (subView === 'refer-earn') {
    return (
      <ReferEarnSubView
        profile={profile}
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // SUBVIEW 6: PENDING AUDITS & CASHBACK REQUESTS
  if (subView === 'audits') {
    return (
      <PendingAuditsSubView
        onBack={() => setSubView(null)}
        onSelectRequest={(reqId) => navigate(`/request/${reqId}`)}
        t={t}
      />
    );
  }

  // SUBVIEW 7: STORE INVOICES & BILLS
  if (subView === 'bills' || subView === 'invoices') {
    return (
      <StoreBillsSubView
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // SUBVIEW 8: ONLINE ORDERS & DELIVERIES
  if (subView === 'orders' || subView === 'my-orders') {
    return (
      <OnlineOrdersSubView
        onBack={() => setSubView(null)}
        t={t}
      />
    );
  }

  // MAIN PROFILE SCREEN VIEW
  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg pb-32">
      {/* Header */}
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-5 py-3 border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <span className="font-display text-title-md text-primary font-black">{t('My Profile')}</span>
        </div>
      </header>

      {/* Main Body */}
      <main className="flex-grow app-container px-container-margin py-lg md:py-8 space-y-lg text-left lg:space-y-0 lg:grid lg:grid-cols-[380px_minmax(0,1fr)] lg:gap-8 lg:items-start">

        {/* Left column (desktop): identity, KYC, points & logout */}
        <div className="space-y-lg lg:sticky lg:top-24">
        {/* User Card */}
        <div className="glass-card rounded-[2rem] border border-outline-variant/30 p-md md:p-6 flex items-center gap-md lg:gap-4 shadow-sm relative bg-white">
          <div 
            className="relative cursor-pointer group"
            onClick={() => setShowImageOptions(true)}
          >
            <input 
              type="file" 
              ref={fileInputRef} 
              className="hidden" 
              accept="image/jpeg,image/png,image/webp"
              onChange={handleImageUpload}
            />
            <input 
              type="file" 
              ref={cameraInputRef} 
              className="hidden" 
              accept="image/jpeg,image/png,image/webp"
              capture="user"
              onChange={handleImageUpload}
            />
            <div className="w-18 h-18 md:w-20 md:h-20 rounded-full bg-[#7c3aed]/10 flex items-center justify-center text-[#7c3aed] border border-[#7c3aed]/20 overflow-hidden relative">
              {profile.profileImage ? (
                <img src={profile.profileImage} alt="Profile" className="w-full h-full object-cover" />
              ) : (
                <span className="font-display font-black text-[32px]">{profile.name.charAt(0).toUpperCase()}</span>
              )}
              {/* Overlay on hover (desktop) */}
              <div className="absolute inset-0 bg-black/30 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                <span className="material-symbols-outlined text-white text-[20px]">photo_camera</span>
              </div>
              {photoBusy && (
                <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                  <div className="w-6 h-6 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                </div>
              )}
            </div>
            {/* Always-visible "change photo" badge (works on touch screens too) */}
            <span
              aria-label={t('Change profile photo')}
              className="absolute -bottom-1 -right-1 w-7 h-7 bg-[#7c3aed] rounded-full border-2 border-white flex items-center justify-center z-10 shadow-sm"
            >
              <span className="material-symbols-outlined text-white text-[15px]">photo_camera</span>
            </span>
          </div>
          <div className="flex-grow min-w-0">
            <h2 className="text-body-lg md:text-[20px] font-extrabold text-on-surface leading-tight truncate">{profile.name}</h2>
            
            {/* Customer Zeebac Unique ID Pill */}
            <div className="mt-1 flex items-center">
              <button
                type="button"
                onClick={handleCopyZeebacId}
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-purple-50 hover:bg-purple-100 active:bg-purple-200 border border-purple-200/90 text-purple-700 text-[11px] font-mono font-bold tracking-wider cursor-pointer active:scale-95 transition-all shadow-2xs group"
                title="Click to copy Zeebac Customer ID"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-purple-600 animate-pulse"></span>
                <span className="text-[9px] font-sans font-extrabold text-purple-500 uppercase tracking-normal">ID:</span>
                <span>{customerZeebacId}</span>
                <span className="material-symbols-outlined text-[12px] text-purple-500 group-hover:text-purple-700 transition-colors">content_copy</span>
              </button>
            </div>

            <p className="text-[12px] text-on-surface-variant font-medium mt-1">{profile.phone}</p>
            {profile.email && (
              <p className="text-[11px] text-on-surface-variant/75 truncate max-w-[200px] md:max-w-full">{profile.email}</p>
            )}
          </div>
          <button 
            onClick={() => setSubView('edit-profile')}
            className="w-9 h-9 rounded-full bg-[#7c3aed]/10 hover:bg-[#7c3aed]/20 flex items-center justify-center text-[#7c3aed] cursor-pointer transition-colors"
          >
            <span className="material-symbols-outlined text-[18px]">edit</span>
          </button>
        </div>

        {/* KYC Identity Info */}
        {(() => {
          if (!currentUser?.aadhaar) return null;
          const maskedAadhaar = `•••• •••• ${currentUser.aadhaar.slice(-4)}`;
          const maskedPan = currentUser.pan ? `${currentUser.pan.slice(0, 2)}••••••${currentUser.pan.slice(-2)}` : '';
          return (
            <div className="bg-white border border-outline-variant/20 rounded-2xl overflow-hidden shadow-sm">
              <div className="px-4 py-3 border-b border-outline-variant/10 flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-[18px]" style={{ fontVariationSettings: "'FILL' 1" }}>verified_user</span>
                <span className="text-[12px] font-bold text-on-surface uppercase tracking-wider">{t('Identity Verified')}</span>
                <span className="ml-auto text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{t('KYC Done')}</span>
              </div>
              <div className="p-4 grid grid-cols-2 gap-4">
                <div>
                  <p className="text-[9px] font-bold text-on-surface-variant uppercase tracking-wider mb-0.5">{t('Aadhaar')}</p>
                  <p className="text-[13px] font-bold text-on-surface font-label-mono tracking-wider">{maskedAadhaar}</p>
                </div>
                <div>
                  <p className="text-[9px] font-bold text-on-surface-variant uppercase tracking-wider mb-0.5">{t('PAN Card')}</p>
                  <p className="text-[13px] font-bold text-on-surface font-label-mono tracking-wider uppercase">{maskedPan}</p>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Zeebac Points Card */}
        <div 
          onClick={() => navigate('/wallet')}
          className="bg-gradient-to-r from-[#D4E9FC]/60 to-[#E9F3FC]/50 hover:from-[#D4E9FC]/80 hover:to-[#E9F3FC]/70 border border-[#D4E9FC] rounded-2xl p-3.5 flex items-center justify-between text-left cursor-pointer active:scale-98 transition-all shadow-xs group"
          title="View Zeebac Points"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#0F4C81]/10 flex items-center justify-center text-[#0F4C81] text-lg font-black shrink-0">
              <span className="material-symbols-outlined text-[22px]" style={{ fontVariationSettings: "'FILL' 1" }}>stars</span>
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="font-caption text-[10px] text-[#0F4C81] uppercase tracking-wider font-bold">Zeebac Points</span>
                <span className="text-[10px] text-[#0F4C81]/70 font-semibold">(1 Pt = ₹1)</span>
              </div>
              <h3 className="font-display text-lg font-black text-[#0f4c81] leading-tight">
                {Math.round(Number(stats.totalEarned) || 0)} Pts
              </h3>
              <p className="text-[11px] text-[#0F4C81]/80 font-medium">Worth ₹{(Math.round((Number(stats.totalEarned) || 0) * 100) / 100).toFixed(2)}</p>
            </div>
          </div>
          <span className="material-symbols-outlined text-[20px] text-[#0F4C81] opacity-70 group-hover:translate-x-0.5 transition-transform">arrow_forward</span>
        </div>

        {/* Logout (desktop: lives in the left column) */}
        <button
          onClick={() => setShowLogoutConfirm(true)}
          className="hidden lg:flex w-full h-13 rounded-xl bg-red-50 hover:bg-red-100/60 text-red-600 font-bold active:scale-[0.98] transition-all cursor-pointer items-center justify-center gap-sm shadow-sm"
        >
          <span className="material-symbols-outlined text-[18px]">logout</span>
          {t('Logout Account')}
        </button>
        <button
          onClick={() => setShowDeleteAccount(true)}
          className="hidden lg:flex w-full mt-2 py-2 text-[12.5px] text-red-500 hover:text-red-700 font-semibold cursor-pointer items-center justify-center gap-1"
        >
          <span className="material-symbols-outlined text-[16px]">person_remove</span>
          {t('Delete Account')}
        </button>
        </div>

        {/* Right column (desktop): settings groups */}
        <div className="space-y-lg md:grid md:grid-cols-2 md:gap-5 md:space-y-0 lg:grid-cols-1 lg:space-y-6 lg:gap-0">
        {/* Settings Group 1: General Options */}
        <div className="space-y-sm">
          <h3 className="font-display text-body-sm font-extrabold text-on-surface-variant uppercase tracking-wider pl-1">{t('Accounts & History')}</h3>
          <div className="bg-white border border-outline-variant/20 rounded-2xl overflow-hidden shadow-sm">

            <div 
              onClick={() => navigate('/orders')}
              className="p-md hover:bg-[#7c3aed]/5 cursor-pointer flex items-center justify-between transition-colors border-b border-outline-variant/10"
            >
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">local_shipping</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">My Online Orders & Deliveries</p>
                  <p className="font-caption text-[11px] text-on-surface-variant">Track rider deliveries & order history</p>
                </div>
              </div>
              <span className="material-symbols-outlined text-outline text-[18px]">chevron_right</span>
            </div>

            <div 
              onClick={() => navigate('/wishlist')}
              className="p-md hover:bg-[#7c3aed]/5 cursor-pointer flex items-center justify-between transition-colors border-b border-outline-variant/10"
            >
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">favorite</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">{t('My Wishlist', 'My Wishlist')}</p>
                  <p className="font-caption text-[11px] text-on-surface-variant">{t('Products and stores you saved with the heart icon', 'Products and stores you saved with the heart icon')}</p>
                </div>
              </div>
              <span className="material-symbols-outlined text-outline text-[18px]">chevron_right</span>
            </div>

            <div 
              onClick={() => setSubView('bills')}
              className="p-md hover:bg-[#7c3aed]/5 cursor-pointer flex items-center justify-between transition-colors border-b border-outline-variant/10"
            >
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">receipt_long</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">{t('My Store Invoices & Bills', 'My Store Invoices & Bills')}</p>
                  <p className="font-caption text-[11px] text-on-surface-variant">{t('View POS store bills, receipts & cashback history', 'View POS store bills, receipts & cashback history')}</p>
                </div>
              </div>
              <span className="material-symbols-outlined text-outline text-[18px]">chevron_right</span>
            </div>

            

            <div 
              onClick={() => navigate('/wallet')}
              className="p-md hover:bg-[#7c3aed]/5 cursor-pointer flex items-center justify-between transition-colors"
            >
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">stars</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">Zeebac Points (1 Pt = ₹1)</p>
                  <p className="font-caption text-[11px] text-on-surface-variant">Check balance status & redeem for purchases</p>
                </div>
              </div>
              <span className="material-symbols-outlined text-outline text-[18px]">chevron_right</span>
            </div>
          </div>
        </div>

        {/* Settings Group 1.5: Rewards & Invites */}
        <div className="space-y-sm">
          <h3 className="font-display text-body-sm font-extrabold text-on-surface-variant uppercase tracking-wider pl-1">{t('Rewards & Invites', 'Rewards & Invites')}</h3>
          <div className="bg-white border border-outline-variant/20 rounded-2xl overflow-hidden shadow-sm">
            <div 
              onClick={() => setSubView('qr-code')}
              className="p-md hover:bg-[#7c3aed]/5 cursor-pointer flex items-center justify-between transition-colors border-b border-outline-variant/10"
            >
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">qr_code_2</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">{t('My QR Code')}</p>
                  <p className="font-caption text-[11px] text-on-surface-variant">{t('Receive cashback or payments instantly')}</p>
                </div>
              </div>
              <span className="material-symbols-outlined text-outline text-[18px]">chevron_right</span>
            </div>

            {referral.enabled && (
            <div 
              onClick={() => setSubView('refer-earn')}
              className="p-md hover:bg-[#7c3aed]/5 cursor-pointer flex items-center justify-between transition-colors"
            >
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">card_giftcard</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">{t('Refer & Earn')}</p>
                  <p className="font-caption text-[11px] text-on-surface-variant">
                    {`${t('Get')} ₹${referral.referrerReward} ${t('reward for each friend you invite')}`}
                  </p>
                </div>
              </div>
              <span className="material-symbols-outlined text-outline text-[18px]">chevron_right</span>
            </div>
            )}
          </div>
        </div>

        {/* Settings Group 2: Preferences & Support */}
        <div className="space-y-sm">
          <h3 className="font-display text-body-sm font-extrabold text-on-surface-variant uppercase tracking-wider pl-1">{t('Preferences')}</h3>
          <div className="bg-white border border-outline-variant/20 rounded-2xl overflow-hidden shadow-sm p-sm space-y-md">

            {/* Toggle 1: Notifications */}
            <div className="flex items-center justify-between py-1">
              <div className="flex items-center gap-sm">
                <span className="material-symbols-outlined text-[#7c3aed]">notifications_active</span>
                <div>
                  <p className="font-title-md text-on-surface font-bold text-body-sm">{t('Push Notifications')}</p>
                  <p className="font-caption text-[10px] text-on-surface-variant">{t('Alerts on cashback audits and rewards')}</p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input 
                  type="checkbox" 
                  checked={notifications} 
                  onChange={handleToggleNotifications} 
                  className="sr-only peer" 
                />
                <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#7c3aed]"></div>
              </label>
            </div>

            {/* Direct Support link */}
            <div 
              onClick={() => setSubView('support')}
              className="flex items-center justify-between p-3.5 mt-2 bg-gradient-to-r from-emerald-500/10 via-teal-500/5 to-purple-500/10 border border-emerald-500/30 rounded-2xl cursor-pointer hover:bg-emerald-500/15 active:scale-[0.99] transition-all shadow-xs"
            >
              <div className="flex items-center gap-sm">
                <div className="w-9 h-9 rounded-xl bg-[#25D366] text-white flex items-center justify-center shrink-0 shadow-sm">
                  <span className="material-symbols-outlined text-[20px]">support_agent</span>
                </div>
                <div>
                  <div className="flex items-center gap-1.5">
                    <p className="font-title-md text-on-surface font-extrabold text-body-sm">{t('Help & FAQ Support')}</p>
                    <span className="px-1.5 py-0.2 rounded-full bg-emerald-600 text-white text-[9px] font-black uppercase">24x7</span>
                  </div>
                  <p className="font-caption text-[11px] text-emerald-800 font-semibold">{t('WhatsApp Chat & Customer Care Helpline')}</p>
                </div>
              </div>
              <div className="flex items-center gap-1 text-emerald-700 font-bold text-[12px]">
                <span className="material-symbols-outlined text-[18px]">chevron_right</span>
              </div>
            </div>

            {/* Legal: customer Privacy Policy & Terms (managed by admin) */}
            <div className="mt-2 grid grid-cols-2 gap-2">
              {[
                { label: t('Privacy Policy'), icon: 'shield_person', to: '/privacy' },
                { label: t('Terms & Conditions'), icon: 'gavel', to: '/terms' },
              ].map((item) => (
                <button
                  key={item.to}
                  type="button"
                  onClick={() => navigate(item.to)}
                  className="flex items-center gap-2 p-3 rounded-2xl bg-white border border-outline-variant/20 hover:bg-surface-container-low active:scale-[0.98] transition-all cursor-pointer text-left"
                >
                  <span className="material-symbols-outlined text-[18px] text-primary shrink-0">{item.icon}</span>
                  <span className="text-[12.5px] font-bold text-on-surface leading-tight">{item.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        </div>

        {/* Logout (mobile / tablet) */}
        <button 
          onClick={() => setShowLogoutConfirm(true)}
          className="lg:hidden w-full h-13 rounded-xl bg-red-50 hover:bg-red-100/60 text-red-600 font-bold active:scale-[0.98] transition-all cursor-pointer flex items-center justify-center gap-sm shadow-sm"
        >
          <span className="material-symbols-outlined text-[18px]">logout</span>
          {t('Logout Account')}
        </button>
        <button
          onClick={() => setShowDeleteAccount(true)}
          className="lg:hidden w-full py-2 text-[12.5px] text-red-500 hover:text-red-700 font-semibold cursor-pointer flex items-center justify-center gap-1"
        >
          <span className="material-symbols-outlined text-[16px]">person_remove</span>
          {t('Delete Account')}
        </button>

      </main>

      {/* Profile Picture Source Modal */}
      {showImageOptions && (
        <div className="fixed inset-0 bg-black/50 z-[100] flex items-end md:items-center justify-center md:p-4 animate-reveal">
          <div className="bg-white w-full max-w-[440px] rounded-t-3xl md:rounded-3xl p-6 shadow-2xl relative">
            <button 
              onClick={() => setShowImageOptions(false)}
              className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full bg-surface-container hover:bg-outline-variant/20 transition-colors"
            >
              <span className="material-symbols-outlined text-[20px] text-on-surface-variant">close</span>
            </button>
            <h3 className="font-display text-title-md font-bold mb-6 text-on-surface">{t('Change Profile Photo')}</h3>
            
            <div className="flex justify-around gap-4 mb-6">
              <button 
                onClick={() => cameraInputRef.current?.click()}
                className="flex-1 flex flex-col items-center justify-center gap-3 p-4 rounded-2xl bg-[#7c3aed]/5 hover:bg-[#7c3aed]/10 border border-[#7c3aed]/10 transition-colors cursor-pointer active:scale-95"
              >
                <div className="w-14 h-14 rounded-full bg-white shadow-sm flex items-center justify-center text-[#7c3aed]">
                  <span className="material-symbols-outlined text-[28px]" style={{ fontVariationSettings: "'FILL' 1" }}>photo_camera</span>
                </div>
                <span className="text-[12px] font-bold text-[#7c3aed]">{t('Take Photo')}</span>
              </button>

              <button 
                onClick={() => fileInputRef.current?.click()}
                className="flex-1 flex flex-col items-center justify-center gap-3 p-4 rounded-2xl bg-secondary/5 hover:bg-secondary/10 border border-secondary/10 transition-colors cursor-pointer active:scale-95"
              >
                <div className="w-14 h-14 rounded-full bg-white shadow-sm flex items-center justify-center text-secondary">
                  <span className="material-symbols-outlined text-[28px]" style={{ fontVariationSettings: "'FILL' 1" }}>photo_library</span>
                </div>
                <span className="text-[12px] font-bold text-secondary">{t('Choose Gallery')}</span>
              </button>
            </div>
            {profile.profileImage && (
              <button 
                onClick={handleRemovePhoto}
                className="w-full py-3 rounded-xl flex items-center justify-center gap-2 text-red-500 font-bold bg-red-50 hover:bg-red-100 transition-colors active:scale-95"
              >
                <span className="material-symbols-outlined text-[20px]">delete</span>
                {t('Remove Photo')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Loan Coming Soon Modal */}
      <LoanComingSoonModal
        isOpen={showLoanModal}
        onClose={() => setShowLoanModal(false)}
      />

      <LogoutConfirmModal
        isOpen={showLogoutConfirm}
        onClose={() => setShowLogoutConfirm(false)}
        onConfirm={handleConfirmLogout}
        title={t('Confirm Logout')}
        message="Are you sure you want to log out of your ZeeBac account?"
        confirmLabel={t('Log Out')}
        cancelLabel={t('Cancel')}
      />

      <DeleteAccountModal
        isOpen={showDeleteAccount}
        onClose={() => setShowDeleteAccount(false)}
        role="customer"
        phone={currentUser?.phone || profile?.phone}
        getEligibility={UserAPI.getDeletionEligibility}
        deleteAccount={UserAPI.deleteAccount}
        onDeleted={() => { setShowDeleteAccount(false); logout('customer'); window.location.replace('/login'); }}
      />

      <BottomNavBar />
    </div>
  );
}

// SUBPAGE 1: EDIT PROFILE COMPONENT
function EditProfileSubView({ initialProfile, onSave, onBack, t }) {
  const [name, setName] = useState(initialProfile.name);
  const [email, setEmail] = useState(initialProfile.email || '');
  const [phone, setPhone] = useState(initialProfile.phone);

  // Email is optional: empty is fine, anything typed must look like an email.
  const emailOk = email.trim() === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const isValid = name.trim().length >= 3 && emailOk;

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!isValid) return;
    onSave({ ...initialProfile, name, email: email.trim(), phone });
  };

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <div className="flex items-center gap-xs">
            <button 
              onClick={onBack}
              className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-primary">arrow_back</span>
            </button>
            <span className="font-display text-title-md text-primary ml-2">{t ? t('Edit Profile') : 'Edit Profile'}</span>
          </div>
        </div>
      </header>

      <main className="flex-grow app-container px-container-margin py-xl flex flex-col justify-between text-left">
        <form onSubmit={handleSubmit} className="space-y-md flex-grow">
          <div>
            <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-xs">{t ? t('Full Name') : 'Full Name'}</label>
            <input 
              autoFocus
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full h-[52px] px-md bg-white border border-outline-variant/40 rounded-xl focus:ring-2 focus:ring-[#7c3aed] focus:border-[#7c3aed] outline-none text-body-lg transition-all"
            />
          </div>

          <div>
            <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-xs">{t ? t('Zeebac Unique ID') : 'Zeebac Unique ID'}</label>
            <div className="flex items-center gap-2">
              <input 
                disabled
                type="text"
                value={initialProfile.zeebacId || 'ZBC-5266'}
                className="w-full h-[52px] px-md bg-purple-50/50 border border-purple-200/80 rounded-xl text-purple-900 font-mono font-bold outline-none text-body-lg cursor-not-allowed"
              />
              <button
                type="button"
                onClick={() => {
                  if (navigator?.clipboard?.writeText) {
                    navigator.clipboard.writeText(initialProfile.zeebacId || 'ZBC-5266').catch(() => {});
                  }
                  toast.success(`Zeebac ID ${initialProfile.zeebacId || 'ZBC-5266'} copied!`);
                }}
                className="h-[52px] px-4 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs flex items-center gap-1.5 shrink-0 cursor-pointer active:scale-95 transition-all"
                title="Copy ID"
              >
                <span className="material-symbols-outlined text-[16px]">content_copy</span>
                <span>Copy</span>
              </button>
            </div>
            <p className="text-[10px] text-purple-600/80 mt-1 pl-1">{t ? t('Your permanent Zeebac identifier across all stores.') : 'Your permanent Zeebac identifier across all stores.'}</p>
          </div>

          <div>
            <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-xs">{t ? t('Phone Number') : 'Phone Number'}</label>
            <input 
              disabled
              type="text"
              value={phone}
              className="w-full h-[52px] px-md bg-gray-100 border border-outline-variant/20 rounded-xl text-on-surface-variant/80 outline-none text-body-lg cursor-not-allowed"
            />
            <p className="text-[10px] text-on-surface-variant/60 mt-1 pl-1">{t ? t('Phone number cannot be modified.') : 'Phone number cannot be modified.'}</p>
          </div>

          <div>
            <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-xs">{t ? t('Email Address') : 'Email Address'} <span className="normal-case font-medium text-on-surface-variant/60">({t ? t('optional') : 'optional'})</span></label>
            <input 
              type="email"
              value={email}
              placeholder="you@example.com"
              onChange={(e) => setEmail(e.target.value)}
              className="w-full h-[52px] px-md bg-white border border-outline-variant/40 rounded-xl focus:ring-2 focus:ring-[#7c3aed] focus:border-[#7c3aed] outline-none text-body-lg transition-all"
            />
            {!emailOk && (
              <p className="text-[10.5px] text-rose-600 mt-1 pl-1">{t ? t('Enter a valid email, or leave it empty.') : 'Enter a valid email, or leave it empty.'}</p>
            )}
          </div>
        </form>

        <button 
          onClick={handleSubmit}
          disabled={!isValid}
          className={`w-full h-14 rounded-xl font-title-md flex items-center justify-center gap-sm shadow-lg transition-transform duration-100 ${
            isValid
              ? 'btn-primary-gradient text-white active:scale-95 cursor-pointer'
              : 'bg-outline-variant/60 text-on-surface/40 cursor-not-allowed opacity-50'
          }`}
        >
          {t ? t('Save Changes') : 'Save Changes'}
        </button>
      </main>
    </div>
  );
}

// SUBPAGE 2: LINKED ACCOUNTS COMPONENT WITH REGISTERED MOBILE OTP VERIFICATION
function LinkedAccountsSubView({ initialPayments, userPhone, userName, onSave, onBack, t }) {
  const [accountHolderName, setAccountHolderName] = useState(initialPayments.accountHolderName || userName || '');
  const [bankName, setBankName] = useState(initialPayments.bankName || '');
  const [accNo, setAccNo] = useState(initialPayments.accNo || '');
  const [ifscCode, setIfscCode] = useState(initialPayments.ifscCode || '');
  const [upiId, setUpiId] = useState(initialPayments.upiId || '');
  const [isVerified, setIsVerified] = useState(!!initialPayments.isVerified);

  // OTP Modal & Verification States
  const [showOtpModal, setShowOtpModal] = useState(false);
  const [isSendingOtp, setIsSendingOtp] = useState(false);
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);
  const [maskedPhone, setMaskedPhone] = useState('');
  const [otpDigits, setOtpDigits] = useState(['', '', '', '']);
  const [otpError, setOtpError] = useState('');
  const [toastMessage, setToastMessage] = useState('');

  const otpInputRefs = [useRef(null), useRef(null), useRef(null), useRef(null)];
  const otpTimers = useOtpTimers({ active: showOtpModal });

  const isValid = bankName.trim().length >= 3 && accNo.trim().length >= 4;

  // Step 1: Initiate OTP send to registered mobile
  const handleInitiateOtp = async (e) => {
    if (e) e.preventDefault();
    if (!isValid) return;

    setOtpError('');
    setIsSendingOtp(true);
    try {
      const res = await UserAPI.sendBankOtp();
      if (res.success) {
        setMaskedPhone(res.maskedPhone || userPhone || 'registered mobile number');
        setOtpDigits(['', '', '', '']);
        otpTimers.startTimers(res);
        setShowOtpModal(true);
        setTimeout(() => {
          otpInputRefs[0]?.current?.focus();
        }, 150);
      } else {
        alert(res.message || 'Failed to send OTP. Please try again.');
      }
    } catch (err) {
      console.error('Failed to send bank OTP:', err);
      const msg = err.response?.data?.message || err.message || 'Failed to send OTP';
      alert(msg);
    } finally {
      setIsSendingOtp(false);
    }
  };

  // Resend OTP handler
  const handleResendOtp = async () => {
    if (!otpTimers.canResend || isSendingOtp) return;
    setOtpError('');
    setIsSendingOtp(true);
    try {
      const res = await UserAPI.sendBankOtp();
      if (res.success) {
        otpTimers.startTimers(res);
        setOtpDigits(['', '', '', '']);
        setToastMessage('New OTP sent successfully!');
        setTimeout(() => setToastMessage(''), 3000);
        otpInputRefs[0]?.current?.focus();
      }
    } catch (err) {
      setOtpError(err.response?.data?.message || 'Failed to resend OTP');
    } finally {
      setIsSendingOtp(false);
    }
  };

  // Handle single-digit OTP input with auto-advance & paste support
  const handleOtpChange = (index, value) => {
    // Check if pasted multiple digits
    if (value.length > 1) {
      const digits = value.replace(/\D/g, '').slice(0, 4).split('');
      const newOtp = ['', '', '', ''];
      digits.forEach((d, i) => {
        newOtp[i] = d;
      });
      setOtpDigits(newOtp);
      const nextIndex = Math.min(digits.length, 3);
      otpInputRefs[nextIndex]?.current?.focus();
      return;
    }

    const clean = value.replace(/\D/g, '');
    const newDigits = [...otpDigits];
    newDigits[index] = clean;
    setOtpDigits(newDigits);
    setOtpError('');

    if (clean && index < 3) {
      otpInputRefs[index + 1]?.current?.focus();
    }
  };

  const handleOtpKeyDown = (index, e) => {
    if (e.key === 'Backspace' && !otpDigits[index] && index > 0) {
      otpInputRefs[index - 1]?.current?.focus();
    }
  };

  // Step 2: Confirm OTP & Link Account
  const handleConfirmOtp = async () => {
    const otp = otpDigits.join('');
    if (otp.length < 4) {
      setOtpError('Please enter all 4 digits of the OTP');
      return;
    }

    setIsVerifyingOtp(true);
    setOtpError('');

    try {
      const payload = {
        accountHolderName: accountHolderName.trim() || userName,
        bankName: bankName.trim(),
        accNo: accNo.trim(),
        ifscCode: ifscCode.trim().toUpperCase(),
        upiId: upiId.trim(),
        otp,
      };

      const result = await onSave(payload);
      if (result?.success) {
        setIsVerified(true);
        setShowOtpModal(false);
        setToastMessage('Bank account verified and linked successfully!');
        setTimeout(() => setToastMessage(''), 4500);
      } else {
        setOtpError(result?.message || 'Invalid OTP. Please try again.');
      }
    } catch (err) {
      setOtpError(err.message || 'Verification failed. Please try again.');
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg relative">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-5 left-1/2 -translate-x-1/2 z-[100] max-w-sm w-[90%] bg-emerald-700 text-white px-4 py-3 rounded-2xl shadow-xl flex items-center gap-2.5 text-sm font-semibold animate-in fade-in slide-in-from-top-4">
          <span className="material-symbols-outlined text-emerald-200">verified</span>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Top Header */}
      <header className="sticky top-0 z-50 bg-white/85 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <div className="flex items-center gap-xs">
            <button 
              onClick={onBack}
              className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-primary">arrow_back</span>
            </button>
            <span className="font-display text-title-md text-primary ml-2">{t ? t('Linked Accounts') : 'Linked Accounts'}</span>
          </div>
          {isVerified && (
            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800">
              <span className="material-symbols-outlined text-xs">verified_user</span>
              {t ? t('Verified') : 'Verified'}
            </span>
          )}
        </div>
      </header>

      <main className="flex-grow app-container px-container-margin py-xl flex flex-col justify-between text-left pb-8">
        <form onSubmit={handleInitiateOtp} className="space-y-4 flex-grow">
          {/* Card Preview */}
          <div className="bg-gradient-to-br from-[#6000da] via-[#7c3aed] to-[#a855f7] text-white p-5 rounded-3xl shadow-xl shadow-primary/20 relative overflow-hidden mb-5">
            <span className="material-symbols-outlined absolute right-4 -bottom-4 text-white/10 text-[110px] pointer-events-none select-none">
              account_balance
            </span>
            <div className="space-y-2 relative z-10">
              <div className="flex justify-between items-center">
                <span className="text-[10px] text-white/70 tracking-widest uppercase font-semibold">
                  {t ? t('PRIMARY RECEIVING BANK', 'PRIMARY RECEIVING BANK') : 'PRIMARY RECEIVING BANK'}
                </span>
                {isVerified ? (
                  <span className="bg-emerald-400/90 text-emerald-950 font-black text-[10px] px-2.5 py-0.5 rounded-full uppercase tracking-wider flex items-center gap-1 shadow-sm">
                    <span className="material-symbols-outlined text-[12px]">check_circle</span>
                    {t ? t('Verified') : 'Verified'}
                  </span>
                ) : (
                  <span className="bg-amber-400 text-amber-950 font-bold text-[10px] px-2 py-0.5 rounded-full uppercase tracking-wider flex items-center gap-0.5">
                    <span className="material-symbols-outlined text-[12px]">schedule</span>
                    {t ? t('Unverified', 'Unverified') : 'Unverified'}
                  </span>
                )}
              </div>

              <div>
                <h3 className="text-title-md font-black tracking-tight">{bankName || 'Your Bank Name'}</h3>
                <p className="text-caption text-white/80 font-medium">{accountHolderName || userName || 'Account Holder'}</p>
              </div>

              <div className="pt-2 border-t border-white/15 flex justify-between items-end text-body-sm">
                <div>
                  <span className="text-[9px] text-white/60 uppercase block tracking-wider">{t ? t('Account Number') : 'Account Number'}</span>
                  <p className="font-label-mono tracking-widest font-bold">
                    {accNo ? (accNo.length > 4 ? `•••• •••• ${accNo.slice(-4)}` : accNo) : '•••• •••• ••••'}
                  </p>
                </div>
                {ifscCode && (
                  <div className="text-right">
                    <span className="text-[9px] text-white/60 uppercase block tracking-wider">{t ? t('IFSC Code') : 'IFSC'}</span>
                    <p className="font-label-mono text-xs font-semibold">{ifscCode}</p>
                  </div>
                )}
              </div>

              {upiId && (
                <div className="pt-1.5 border-t border-white/10 text-[11px] text-white/90 flex items-center gap-1">
                  <span className="text-white/60">UPI:</span>
                  <span className="font-mono font-medium">{upiId}</span>
                </div>
              )}
            </div>
          </div>

          {/* Form Fields */}
          <div className="space-y-3.5 bg-white p-5 rounded-2xl border border-outline-variant/30 shadow-sm">
            <h4 className="text-body-sm font-bold text-on-surface flex items-center gap-1.5 mb-1">
              <span className="material-symbols-outlined text-primary text-base">lock</span>
              {t ? t('Bank Details') : 'Bank Account Details'}
            </h4>

            <div>
              <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-1">
                {t ? t('Account Holder Name') : 'Account Holder Name'}
              </label>
              <input 
                type="text"
                value={accountHolderName}
                onChange={(e) => setAccountHolderName(e.target.value)}
                placeholder="Name as registered with bank"
                className="w-full h-[48px] px-3.5 bg-slate-50 border border-outline-variant/40 rounded-xl focus:bg-white focus:ring-2 focus:ring-primary focus:border-primary outline-none text-body-sm transition-all"
              />
            </div>

            <div>
              <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-1">
                {t ? t('Bank Name') : 'Receiving Bank Name *'}
              </label>
              <input 
                type="text"
                value={bankName}
                onChange={(e) => setBankName(e.target.value)}
                placeholder="e.g. State Bank of India, HDFC, ICICI"
                className="w-full h-[48px] px-3.5 bg-slate-50 border border-outline-variant/40 rounded-xl focus:bg-white focus:ring-2 focus:ring-primary focus:border-primary outline-none text-body-sm transition-all"
              />
            </div>

            <div>
              <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-1">
                {t ? t('Bank Account Number') : 'Bank Account Number *'}
              </label>
              <input 
                type="text"
                value={accNo}
                onChange={(e) => setAccNo(e.target.value.replace(/\s+/g, ''))}
                placeholder="Enter complete bank account number"
                className="w-full h-[48px] px-3.5 bg-slate-50 border border-outline-variant/40 rounded-xl focus:bg-white focus:ring-2 focus:ring-primary focus:border-primary outline-none text-body-sm font-mono transition-all"
              />
            </div>

            <div>
              <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-1">
                {t ? t('IFSC Code') : 'Bank IFSC Code'}
              </label>
              <input 
                type="text"
                value={ifscCode}
                onChange={(e) => setIfscCode(e.target.value.toUpperCase().replace(/\s+/g, ''))}
                placeholder="e.g. SBIN0001234 / HDFC0000123"
                maxLength={11}
                className="w-full h-[48px] px-3.5 bg-slate-50 border border-outline-variant/40 rounded-xl focus:bg-white focus:ring-2 focus:ring-primary focus:border-primary outline-none text-body-sm font-mono uppercase transition-all"
              />
            </div>

            <div>
              <label className="block text-caption text-on-surface-variant font-bold tracking-wider uppercase mb-1">
                {t ? t('UPI ID') : 'UPI ID / VPA (Optional)'}
              </label>
              <input 
                type="text"
                value={upiId}
                onChange={(e) => setUpiId(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                placeholder="e.g. yourname@okhdfcbank"
                className="w-full h-[48px] px-3.5 bg-slate-50 border border-outline-variant/40 rounded-xl focus:bg-white focus:ring-2 focus:ring-primary focus:border-primary outline-none text-body-sm transition-all"
              />
            </div>
          </div>

          {/* OTP Security Notice */}
          <div className="bg-purple-50/80 border border-purple-100 rounded-xl p-3 flex items-start gap-2.5 text-[11px] text-purple-900">
            <span className="material-symbols-outlined text-purple-600 text-lg flex-shrink-0 mt-0.5">security</span>
            <div>
              <p className="font-bold">Registered Mobile Verification Required</p>
              <p className="text-purple-700/90 mt-0.5">
                To protect your cashout withdrawals, linking or modifying your bank account requires a one-time OTP sent to your registered number ({userPhone || 'account number'}).
              </p>
            </div>
          </div>
        </form>

        {/* Submit Button */}
        <div className="mt-6">
          <button 
            type="button"
            onClick={handleInitiateOtp}
            disabled={!isValid || isSendingOtp}
            className={`w-full h-14 rounded-2xl font-title-md flex items-center justify-center gap-2 shadow-lg transition-all duration-200 ${
              isValid && !isSendingOtp
                ? 'btn-primary-gradient text-white active:scale-98 cursor-pointer shadow-primary/30'
                : 'bg-outline-variant/60 text-on-surface/40 cursor-not-allowed opacity-50'
            }`}
          >
            {isSendingOtp ? (
              <>
                <span className="inline-block w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></span>
                <span>{t ? t('Sending OTP...') : 'Sending OTP...'}</span>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-xl">phonelink_lock</span>
                <span>{t ? t('Verify with Mobile OTP') : 'Verify with Mobile OTP'}</span>
              </>
            )}
          </button>
        </div>
      </main>

      {/* ─── OTP VERIFICATION MODAL ─── */}
      {showOtpModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-white w-full max-w-sm rounded-3xl p-6 shadow-2xl border border-slate-100 relative text-center animate-in zoom-in-95 duration-200">
            {/* Close Button */}
            <button 
              onClick={() => {
                setShowOtpModal(false);
                setOtpError('');
              }}
              className="absolute top-4 right-4 w-8 h-8 rounded-full bg-slate-100 text-slate-500 hover:bg-slate-200 flex items-center justify-center transition-colors"
            >
              <span className="material-symbols-outlined text-sm">close</span>
            </button>

            {/* Icon */}
            <div className="w-14 h-14 rounded-2xl bg-purple-100 text-primary flex items-center justify-center mx-auto mb-3.5 shadow-inner">
              <span className="material-symbols-outlined text-2xl">verified_user</span>
            </div>

            <h3 className="font-display font-black text-lg text-on-surface">
              {t ? t('Verify Bank Linking') : 'Verify Bank Linking'}
            </h3>
            <p className="text-caption text-on-surface-variant mt-1 px-2">
              {t ? t('Enter the 4-digit code sent to your registered mobile number:') : 'Enter the 4-digit code sent to your registered mobile number:'}
            </p>
            <p className="font-mono font-bold text-sm text-primary mt-0.5">
              {maskedPhone}
            </p>

            {/* 4 Digit OTP Input */}
            <div className="flex justify-center gap-3 my-5">
              {otpDigits.map((digit, idx) => (
                <input 
                  key={idx}
                  ref={otpInputRefs[idx]}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handleOtpChange(idx, e.target.value)}
                  onKeyDown={(e) => handleOtpKeyDown(idx, e)}
                  className="w-12 h-14 text-center font-mono font-black text-2xl bg-slate-50 border-2 border-outline-variant/40 rounded-xl focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition-all"
                />
              ))}
            </div>

            {/* Error Message */}
            {otpError && (
              <div className="text-rose-600 text-xs font-semibold bg-rose-50 border border-rose-100 py-1.5 px-3 rounded-lg mb-3">
                {otpError}
              </div>
            )}

            {/* OTP Expiry & Resend */}
            <div className="mb-5">
              <OtpTimerBar
                expirySeconds={otpTimers.expirySeconds}
                formattedExpiry={otpTimers.formattedExpiry}
                resendSeconds={otpTimers.resendSeconds}
                isExpired={otpTimers.isExpired}
                canResend={otpTimers.canResend}
                isResending={isSendingOtp}
                onResend={handleResendOtp}
                compact
                resendLabel="Resend OTP via SMS"
                t={t || ((s) => s)}
              />
            </div>

            {/* Confirm Button */}
            <button
              type="button"
              onClick={handleConfirmOtp}
              disabled={otpDigits.join('').length < 4 || isVerifyingOtp || otpTimers.isExpired}
              className={`w-full h-12 rounded-xl font-bold text-sm flex items-center justify-center gap-2 shadow-lg transition-all ${
                otpDigits.join('').length === 4 && !isVerifyingOtp && !otpTimers.isExpired
                  ? 'btn-primary-gradient text-white active:scale-95 cursor-pointer shadow-primary/25'
                  : 'bg-slate-200 text-slate-400 cursor-not-allowed'
              }`}
            >
              {isVerifyingOtp ? (
                <>
                  <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></span>
                  <span>{t ? t('Verifying...') : 'Verifying...'}</span>
                </>
              ) : (
                t ? t('Confirm & Link Account') : 'Confirm & Link Account'
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// SUBPAGE 3: HELP & SUPPORT COMPONENT
function SupportSubView({ onBack, t }) {
  const [tickets, setTickets] = useState([]);
  const [isLoadingTickets, setIsLoadingTickets] = useState(true);
  const [showForm, setShowForm] = useState(false);
  
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    fetchTickets();
  }, []);

  const fetchTickets = async () => {
    try {
      setIsLoadingTickets(true);
      const res = await UserAPI.getMySupportTickets();
      if (res.success) {
        setTickets(res.data);
      }
    } catch (error) {
      console.error("Failed to load tickets", error);
    } finally {
      setIsLoadingTickets(false);
    }
  };

  const handleSubmitTicket = async (e) => {
    e.preventDefault();
    if (!subject || !message) return;
    try {
      setIsSubmitting(true);
      const res = await UserAPI.createSupportTicket(subject, message);
      if (res.success) {
        setSubject('');
        setMessage('');
        setShowForm(false);
        fetchTickets(); // Refresh list
      }
    } catch (error) {
      alert("Failed to submit ticket");
    } finally {
      setIsSubmitting(false);
    }
  };
  const [faqs, setFaqs] = useState([]);
  const [isLoadingFaqs, setIsLoadingFaqs] = useState(true);
  const [faqCategory, setFaqCategory] = useState('All');
  const [faqSearch, setFaqSearch] = useState('');
  const [activeFaq, setActiveFaq] = useState(null);
  const { supportWhatsapp, supportEmail } = useSupportConfig();
  const waUrl = toWhatsAppHref(supportWhatsapp, 'Hello Zeebac Support, I need help with my account.');

  const fetchFaqs = useCallback(async (cat = faqCategory, search = faqSearch) => {
    try {
      setIsLoadingFaqs(true);
      const res = await SupportAPI.getFaqs('customer', cat, search);
      if (res.success) {
        setFaqs(res.data || []);
      }
    } catch (error) {
      console.warn("Failed to load FAQs", error);
    } finally {
      setIsLoadingFaqs(false);
    }
  }, [faqCategory, faqSearch]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchFaqs(faqCategory, faqSearch);
    }, 200);
    return () => clearTimeout(timer);
  }, [faqCategory, faqSearch, fetchFaqs]);

  const categories = ['All', 'Cashback', 'Wallet', 'Security', 'General'];

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md flex items-center border-b border-outline-variant/10 shadow-sm">
        <button 
          onClick={onBack}
          className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
        >
          <span className="material-symbols-outlined text-primary">arrow_back</span>
        </button>
        <span className="font-display text-title-md text-primary ml-4">{t ? t('Help & FAQ Support') : 'Help & FAQ Support'}</span>
      </header>

      <main className="flex-grow max-w-[440px] md:max-w-[720px] lg:max-w-[1120px] mx-auto w-full px-container-margin py-xl flex flex-col justify-between text-left lg:grid lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-8 lg:items-start">
        <div className="space-y-lg flex-grow">
          <div className="text-center space-y-xs pb-2 border-b border-outline-variant/10">
            <span className="material-symbols-outlined text-[#7c3aed] text-[48px] animate-bounce">contact_support</span>
            <h2 className="text-headline-sm font-extrabold text-on-surface">{t ? t('Frequently Asked Questions', 'Frequently Asked Questions') : 'Frequently Asked Questions'}</h2>
            <p className="text-body-sm text-on-surface-variant">{t ? t('Quick answers to common questions about Zeebac rewards.', 'Quick answers to common questions about Zeebac rewards.') : 'Quick answers to common questions about Zeebac rewards.'}</p>
          </div>

          {/* Direct WhatsApp Support Card */}
          <a
            href={waUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="lg:hidden w-full p-4 bg-gradient-to-r from-emerald-600 via-emerald-500 to-[#25D366] text-white rounded-2xl flex items-center justify-between shadow-md shadow-emerald-500/20 hover:shadow-lg hover:shadow-emerald-500/30 active:scale-[0.98] transition-all cursor-pointer group"
          >
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-xl bg-white/20 backdrop-blur-md flex items-center justify-center shrink-0 shadow-inner">
                <svg className="w-7 h-7 fill-white" viewBox="0 0 24 24">
                  <path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.711 2.598 2.664-.698c.971.53 1.761.815 2.796.815 3.183 0 5.769-2.587 5.77-5.767 0-3.181-2.587-5.767-5.77-5.767zm7.391 5.766c-.001 4.075-3.316 7.39-7.391 7.39-1.287 0-2.496-.334-3.555-.92L4.01 19.5l1.093-3.992c-.675-1.127-1.072-2.428-1.072-3.818 0-4.075 3.316-7.39 7.391-7.39 4.075 0 7.39 3.315 7.391 7.39z"/>
                </svg>
              </div>
              <div className="text-left">
                <div className="flex items-center gap-1.5">
                  <span className="font-extrabold text-[15px] leading-tight text-white">Chat on WhatsApp</span>
                  <span className="w-2 h-2 rounded-full bg-white animate-pulse"></span>
                </div>
                <p className="text-[12px] text-white/95 font-medium mt-0.5">{supportWhatsapp} · Direct Support</p>
              </div>
            </div>
            <div className="w-9 h-9 rounded-full bg-white/20 flex items-center justify-center group-hover:translate-x-1 transition-transform shrink-0">
              <span className="material-symbols-outlined text-[20px]">arrow_forward</span>
            </div>
          </a>

          {/* Search Bar */}
          <div className="relative">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-outline text-[18px]">search</span>
            <input 
              type="text"
              value={faqSearch}
              onChange={(e) => setFaqSearch(e.target.value)}
              placeholder="Search help topics or keywords..."
              className="w-full pl-9 pr-9 py-2.5 bg-white border border-outline-variant/30 rounded-xl text-body-sm text-on-surface placeholder:text-outline focus:outline-none focus:border-primary shadow-sm"
            />
            {faqSearch && (
              <button 
                onClick={() => setFaqSearch('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-outline hover:text-on-surface text-[18px]"
              >
                close
              </button>
            )}
          </div>

          {/* Category Chips */}
          <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar">
            {categories.map((cat) => (
              <button
                key={cat}
                onClick={() => setFaqCategory(cat)}
                className={`px-3 py-1 rounded-full text-[12px] font-bold whitespace-nowrap transition-colors cursor-pointer ${
                  faqCategory === cat 
                    ? 'bg-primary text-white shadow-sm' 
                    : 'bg-white border border-outline-variant/30 text-on-surface-variant hover:bg-surface-container-low'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>

          {/* FAQ Accordions */}
          <div className="space-y-sm">
            {isLoadingFaqs ? (
              <div className="space-y-2 py-4">
                {[1, 2, 3].map((n) => (
                  <div key={n} className="h-14 bg-white/60 animate-pulse rounded-2xl border border-outline-variant/20" />
                ))}
              </div>
            ) : faqs.length === 0 ? (
              <div className="text-center py-8 bg-white/50 rounded-2xl border border-dashed border-outline-variant/40">
                <span className="material-symbols-outlined text-outline text-[36px]">help_outline</span>
                <p className="text-body-sm font-bold text-on-surface mt-2">No matching questions found</p>
                <p className="text-[12px] text-on-surface-variant mt-0.5">Try a different search term or select another category.</p>
              </div>
            ) : (
              faqs.map((faq, index) => {
                const isOpen = activeFaq === index;
                const questionText = faq.question || faq.q;
                const answerText = faq.answer || faq.a;
                return (
                  <div 
                    key={faq._id || index} 
                    className="bg-white border border-outline-variant/30 rounded-2xl overflow-hidden shadow-sm transition-all"
                  >
                    <button
                      onClick={() => setActiveFaq(isOpen ? null : index)}
                      className="w-full p-md flex justify-between items-center text-left font-bold text-body-sm text-on-surface hover:bg-surface-container-low transition-colors"
                    >
                      <div className="flex items-center gap-2 pr-2">
                        {faq.category && (
                          <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-md bg-purple-50 text-purple-700 border border-purple-100 shrink-0">
                            {faq.category}
                          </span>
                        )}
                        <span>{questionText}</span>
                      </div>
                      <span className="material-symbols-outlined text-outline transition-transform duration-200 shrink-0" style={{ transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}>
                        keyboard_arrow_down
                      </span>
                    </button>
                    {isOpen && (
                      <div className="px-md pb-md text-[13px] text-on-surface-variant leading-relaxed animate-reveal border-t border-outline-variant/10 pt-2.5">
                        {answerText}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          </div>

        {/* Right column (desktop): WhatsApp, tickets & contact */}
        <div className="space-y-lg lg:sticky lg:top-24">
          {/* Direct WhatsApp Support Card (desktop) */}
          <a
            href={waUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden lg:flex w-full p-4 bg-gradient-to-r from-emerald-600 via-emerald-500 to-[#25D366] text-white rounded-2xl flex items-center justify-between shadow-md shadow-emerald-500/20 hover:shadow-lg hover:shadow-emerald-500/30 active:scale-[0.98] transition-all cursor-pointer group"
          >
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-xl bg-white/20 backdrop-blur-md flex items-center justify-center shrink-0 shadow-inner">
                <svg className="w-7 h-7 fill-white" viewBox="0 0 24 24">
                  <path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.711 2.598 2.664-.698c.971.53 1.761.815 2.796.815 3.183 0 5.769-2.587 5.77-5.767 0-3.181-2.587-5.767-5.77-5.767zm7.391 5.766c-.001 4.075-3.316 7.39-7.391 7.39-1.287 0-2.496-.334-3.555-.92L4.01 19.5l1.093-3.992c-.675-1.127-1.072-2.428-1.072-3.818 0-4.075 3.316-7.39 7.391-7.39 4.075 0 7.39 3.315 7.391 7.39z"/>
                </svg>
              </div>
              <div className="text-left">
                <div className="flex items-center gap-1.5">
                  <span className="font-extrabold text-[15px] leading-tight text-white">Chat on WhatsApp</span>
                  <span className="w-2 h-2 rounded-full bg-white animate-pulse"></span>
                </div>
                <p className="text-[12px] text-white/95 font-medium mt-0.5">{supportWhatsapp} · Direct Support</p>
              </div>
            </div>
            <div className="w-9 h-9 rounded-full bg-white/20 flex items-center justify-center group-hover:translate-x-1 transition-transform shrink-0">
              <span className="material-symbols-outlined text-[20px]">arrow_forward</span>
            </div>
          </a>

          <div className="pt-xl lg:pt-0">
            <div className="flex justify-between items-center mb-4">
              <h3 className="font-title-md font-bold text-on-surface">My Support Tickets</h3>
              <button 
                onClick={() => setShowForm(!showForm)}
                className="text-primary font-bold text-body-sm bg-primary/10 px-3 py-1 rounded-full cursor-pointer hover:bg-primary/20"
              >
                {showForm ? 'Cancel' : '+ New Ticket'}
              </button>
            </div>

            {showForm && (
              <form onSubmit={handleSubmitTicket} className="bg-white p-4 rounded-2xl border border-outline-variant/30 mb-6 space-y-4 animate-reveal">
                <div>
                  <label className="block text-[12px] font-bold text-on-surface-variant mb-1">Subject</label>
                  <input
                    type="text"
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    required
                    className="w-full mesh-gradient border border-outline-variant/30 rounded-xl px-4 py-3 text-body-sm focus:border-primary focus:outline-none"
                    placeholder="E.g., Cashback not received"
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-bold text-on-surface-variant mb-1">Message</label>
                  <textarea
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    required
                    rows="3"
                    className="w-full mesh-gradient border border-outline-variant/30 rounded-xl px-4 py-3 text-body-sm focus:border-primary focus:outline-none resize-none"
                    placeholder="Describe your issue..."
                  ></textarea>
                </div>
                <button
                  type="submit"
                  disabled={isSubmitting || !subject || !message}
                  className={`w-full h-12 rounded-xl font-bold flex items-center justify-center transition-all ${
                    isSubmitting || !subject || !message ? 'bg-outline-variant/40 text-on-surface/40' : 'btn-primary-gradient text-white cursor-pointer'
                  }`}
                >
                  {isSubmitting ? 'Submitting...' : 'Submit Ticket'}
                </button>
              </form>
            )}

            {isLoadingTickets ? (
              <div className="text-center py-4 text-outline">Loading tickets...</div>
            ) : tickets.length === 0 ? (
              <div className="text-center py-6 text-outline bg-white rounded-2xl border border-outline-variant/30">
                No tickets yet.
              </div>
            ) : (
              <div className="space-y-3">
                {tickets.map(ticket => (
                  <div key={ticket._id} className="bg-white p-4 rounded-2xl border border-outline-variant/30 text-[13px]">
                    <div className="flex justify-between items-start mb-2">
                      <span className="font-bold text-on-surface">{ticket.subject}</span>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        ticket.status === 'Resolved' ? 'bg-green-100 text-green-700' :
                        ticket.status === 'Open' ? 'bg-blue-100 text-blue-700' :
                        'bg-gray-100 text-gray-700'
                      }`}>
                        {ticket.status}
                      </span>
                    </div>
                    <p className="text-on-surface-variant mb-2">{ticket.message}</p>
                    {ticket.adminReply && (
                      <div className="bg-primary/5 p-3 rounded-xl border border-primary/10 mt-3">
                        <span className="text-[11px] font-bold text-primary block mb-1">Zeebac Support Reply:</span>
                        <p className="text-on-surface-variant italic">{ticket.adminReply}</p>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

        <div className="pt-8 lg:pt-0 space-y-3">
          <a 
            href={waUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full h-12 bg-[#25D366] hover:bg-emerald-600 text-white rounded-xl font-bold flex items-center justify-center gap-2 active:scale-95 transition-all shadow-md shadow-emerald-500/20 cursor-pointer"
          >
            <svg className="w-5 h-5 fill-white" viewBox="0 0 24 24">
              <path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.711 2.598 2.664-.698c.971.53 1.761.815 2.796.815 3.183 0 5.769-2.587 5.77-5.767 0-3.181-2.587-5.767-5.77-5.767zm7.391 5.766c-.001 4.075-3.316 7.39-7.391 7.39-1.287 0-2.496-.334-3.555-.92L4.01 19.5l1.093-3.992c-.675-1.127-1.072-2.428-1.072-3.818 0-4.075 3.316-7.39 7.391-7.39 4.075 0 7.39 3.315 7.391 7.39z"/>
            </svg>
            <span>WhatsApp Support ({supportWhatsapp})</span>
          </a>

          <a 
            href={`mailto:${supportEmail}`}
            className="w-full h-12 border border-outline-variant/40 bg-white text-secondary hover:bg-surface-container-low rounded-xl font-title-md flex items-center justify-center gap-sm active:scale-95 transition-transform cursor-pointer"
          >
            <span className="material-symbols-outlined">mail</span>
            Email Support (24/7)
          </a>
        </div>
        </div>
      </main>
    </div>
  );
}

// SUBPAGE 4: MY QR CODE COMPONENT
function QRCodeSubView({ profile, onBack, t }) {
  const [copied, setCopied] = useState(false);
  const currentUser = useAuthStore(state => state.currentUser) || {};
  const zeebacId = currentUser.zeebacId || profile?.zeebacId || (currentUser?.phone === '9335825081' || profile?.phone === '9335825081' ? 'ZBC-5266' : (currentUser?.phone ? `ZBC-${currentUser.phone.slice(-4)}` : 'ZBC-5266'));

  // Signed + short-lived (15 min) — refreshes itself automatically while
  // this screen stays open. Rendered locally, never sent to a third party.
  const fetchToken = useCallback(() => UserAPI.getQrToken(), []);
  const { qrImageUrl, isLoading, error, refresh } = useQrCode(fetchToken);

  const handleCopy = () => {
    navigator.clipboard.writeText(zeebacId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShare = async () => {
    const text = `My Zeebac ID: ${zeebacId} — Scan my QR or enter this ID in the Zeebac app to transact with me!`;
    if (qrImageUrl) await shareImage(qrImageUrl, { title: 'My Zeebac QR', text, filename: `Zeebac_QR_${zeebacId}.png` });
  };

  const handleDownload = () => {
    if (qrImageUrl) saveFile(qrImageUrl, `Zeebac_QR_${zeebacId}.png`);
  };

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-2 flex items-center border-b border-outline-variant/10 shadow-sm">
        <button 
          onClick={onBack}
          className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
        >
          <span className="material-symbols-outlined text-primary">arrow_back</span>
        </button>
        <span className="font-display text-title-md text-primary ml-4">{t ? t('My Zeebac QR') : 'My Zeebac QR'}</span>
      </header>

      <main className="flex-grow max-w-[440px] mx-auto w-full px-container-margin py-3 flex flex-col justify-between items-center text-center">
        <div className="w-full space-y-3 flex-grow flex flex-col justify-center items-center">
          {/* QR Container Card */}
          <div className="bg-white border border-outline-variant/30 rounded-2xl p-4 shadow-md w-full max-w-[280px] flex flex-col items-center relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-1.5 bg-[#7c3aed]"></div>

            {/* Profile Info Header */}
            <div className="flex flex-col items-center mt-1 mb-2">
              <div className="w-10 h-10 rounded-full bg-[#7c3aed]/10 flex items-center justify-center text-[#7c3aed] font-bold border border-[#7c3aed]/20 mb-1 overflow-hidden">
                {profile.profileImage ? (
                  <img src={profile.profileImage} alt="" className="w-full h-full object-cover" />
                ) : (
                  <span className="text-sm">{profile.name.charAt(0)}</span>
                )}
              </div>
              <h3 className="font-display text-sm font-extrabold text-on-surface">{profile.name}</h3>
              <p className="text-[10px] text-on-surface-variant font-medium">{profile.phone}</p>
            </div>

            {/* Actual QR Image */}
            <div className="bg-[#fcfcff] border border-outline-variant/20 rounded-xl p-3 w-40 h-40 flex items-center justify-center shadow-inner">
              {qrImageUrl ? (
                <img src={qrImageUrl} alt="Zeebac QR Code" className="w-full h-full object-contain" />
              ) : isLoading ? (
                <div className="w-6 h-6 border-2 border-[#7c3aed]/30 border-t-[#7c3aed] rounded-full animate-spin" />
              ) : (
                <button onClick={refresh} className="text-[11px] text-red-500 font-bold underline cursor-pointer">
                  {error ? 'Failed to load — tap to retry' : 'Tap to load QR'}
                </button>
              )}
            </div>

            <div className="mt-2.5 flex items-center gap-1">
              <span className="text-[9px] text-on-surface-variant font-bold tracking-widest uppercase">POWERED BY</span>
              <span className="text-[11px] font-black text-[#7c3aed] tracking-tight">zeebac</span>
            </div>
          </div>

          {/* Zeebac ID Box */}
          <div className="w-full max-w-[280px] bg-white border border-outline-variant/20 rounded-xl p-2.5 flex items-center justify-between shadow-sm">
            <div className="text-left">
              <p className="text-[8px] text-on-surface-variant uppercase tracking-wider font-bold">{t ? t('Zeebac ID') : 'Zeebac ID'}</p>
              <p className="text-xs font-mono font-bold text-on-surface select-all mt-0.5">{zeebacId}</p>
            </div>
            <button 
              onClick={handleCopy}
              className="px-2.5 py-1 rounded-lg bg-[#7c3aed]/10 hover:bg-[#7c3aed]/20 text-[#7c3aed] text-xs font-bold transition-all flex items-center gap-1 active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-sm">{copied ? 'done' : 'content_copy'}</span>
              <span>{copied ? (t ? t('Copied') : 'Copied') : (t ? t('Copy') : 'Copy')}</span>
            </button>
          </div>

          <p className="text-[9px] text-on-surface-variant/85 max-w-[260px] leading-snug mt-1">
            {t ? t('Show this QR to vendors for instant wallet cashback transactions. No receipt needed!') : 'Show this QR to vendors for instant wallet cashback transactions. No receipt needed!'}
          </p>
        </div>

        <div className="w-full pt-3 flex gap-2">
          <button 
            onClick={handleDownload}
            className="flex-1 h-11 bg-white text-primary border border-primary/30 rounded-xl font-title-md flex items-center justify-center gap-xs shadow-sm active:scale-95 transition-transform cursor-pointer text-sm"
          >
            <span className="material-symbols-outlined text-base">download</span>
            {t ? t('Download') : 'Download'}
          </button>
          <button 
            onClick={handleShare}
            className="flex-1 h-11 btn-primary-gradient text-white rounded-xl font-title-md flex items-center justify-center gap-xs shadow-md active:scale-95 transition-transform cursor-pointer text-sm"
          >
            <span className="material-symbols-outlined text-base">share</span>
            {t ? t('Share') : 'Share'}
          </button>
        </div>
      </main>
    </div>
  );
}



// SUBPAGE 5: REFER & EARN COMPONENT
function ReferEarnSubView({ profile, onBack, t }) {
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [stats, setStats] = useState({
    invited: 0,
    earned: 0,
    code: profile?.referralCode || '',
    rewardAmount: 150,
    history: [],
    referredBy: null
  });
  const [loading, setLoading] = useState(true);
  
  useEffect(() => {
    const fetchReferralStats = async () => {
      try {
        setLoading(true);
        const res = await UserAPI.getMyReferrals();
        if (res.success && res.data) {
          setStats({
            invited: res.data.stats?.totalInvited || 0,
            earned: res.data.stats?.totalEarned || 0,
            code: res.data.referralCode || profile?.referralCode || 'ZEEBAC',
            rewardAmount: res.data.rewardAmount ?? 150,
            refereeReward: Number(res.data.refereeReward || 0),
            minOrderAmount: Number(res.data.minOrderAmount || 0),
            history: res.data.history || [],
            referredBy: res.data.referredBy || null
          });
        }
      } catch (err) {
        console.error("Failed to fetch referral stats:", err);
      } finally {
        setLoading(false);
      }
    };
    fetchReferralStats();
  }, [profile?.referralCode]);

  const inviteLink = `${window.location.origin}/signup?ref=${stats.code}`;

  const handleCopyCode = () => {
    navigator.clipboard.writeText(stats.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCopyLink = () => {
    navigator.clipboard.writeText(inviteLink);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleShare = async () => {
    const text = `Join me on Zeebac and earn cashback on all your shopping! Sign up using my referral link: ${inviteLink} (Code: ${stats.code}) to unlock rewards!`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'Zeebac Referral Invite',
          text: text,
          url: inviteLink,
        });
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.log('Error sharing:', err);
        }
      }
    } else {
      navigator.clipboard.writeText(text);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
      alert('Referral link copied to clipboard!');
    }
  };

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md flex items-center border-b border-outline-variant/10 shadow-sm">
        <button 
          onClick={onBack}
          className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
        >
          <span className="material-symbols-outlined text-primary">arrow_back</span>
        </button>
        <span className="font-display text-title-md text-primary ml-4">{t ? t('Refer & Earn') : 'Refer & Earn'}</span>
      </header>

      <main className="flex-grow max-w-[460px] md:max-w-[720px] lg:max-w-[1120px] mx-auto w-full px-container-margin py-lg md:py-8 flex flex-col justify-between text-left space-y-6">
        <div className="space-y-5 flex-grow lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-6 lg:items-start">
          {/* Left column: offer, stats & referral code */}
          <div className="space-y-5">
          {/* Promotional Banner Card */}
          <div className="bg-gradient-to-br from-[#7c3aed] via-[#9333ea] to-[#c026d3] text-white p-5 md:p-7 rounded-3xl shadow-lg shadow-purple-600/20 relative overflow-hidden flex items-center gap-md">
            <span className="material-symbols-outlined absolute right-[-12px] bottom-[-14px] text-white/10 text-[115px] pointer-events-none select-none">card_giftcard</span>
            <div className="flex-grow z-10">
              <span className="text-[10px] text-amber-300 font-extrabold tracking-wider uppercase bg-amber-400/20 border border-amber-300/30 px-2.5 py-1 rounded-full">
                {t ? t('INSTANT CASH REWARD', 'INSTANT CASH REWARD') : 'INSTANT CASH REWARD'}
              </span>
              <h2 className="text-title-md md:text-[24px] font-black mt-2 leading-tight">
                {t ? t('Invite Friends & Earn', 'Invite Friends & Earn') : 'Invite Friends & Earn'} ₹{stats.rewardAmount}!
              </h2>
              <p className="text-[11px] text-white/90 mt-1 leading-relaxed">
                {t ? t('When your friend’s order is delivered and its return period ends without a return, the reward is credited to your wallet. Their first store bill counts too.', 'When your friend’s order is delivered and its return period ends without a return, the reward is credited to your wallet. Their first store bill counts too.') : `When your friend signs up and completes their first bill cashback or QR payment, ₹${stats.rewardAmount} is directly deposited into your rewards wallet.`}
              </p>
              {(stats.refereeReward > 0 || stats.minOrderAmount > 0) && (
                <p className="text-[11px] text-amber-200 font-bold mt-1">
                  {stats.refereeReward > 0 && `${t ? t('Your friend also gets') : 'Your friend also gets'} ₹${stats.refereeReward}. `}
                  {stats.minOrderAmount > 0 && `${t ? t('Their order must be at least') : 'Their order must be at least'} ₹${stats.minOrderAmount}.`}
                </p>
              )}
            </div>
          </div>

          {/* Referral Stats Summary */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-white border border-outline-variant/20 rounded-2xl p-4 flex flex-col text-left shadow-xs">
              <span className="text-[10px] text-slate-400 uppercase tracking-wider font-bold">{t ? t('Friends Invited') : 'Friends Invited'}</span>
              <h3 className="font-display text-title-md font-black text-[#7c3aed] mt-1">{stats.invited}</h3>
              <span className="text-[10px] text-slate-400 mt-0.5">{t ? t('Total successful joins', 'Total successful joins') : 'Total successful joins'}</span>
            </div>
            <div className="bg-white border border-outline-variant/20 rounded-2xl p-4 flex flex-col text-left shadow-xs">
              <span className="text-[10px] text-slate-400 uppercase tracking-wider font-bold">{t ? t('Total Bonus Earned') : 'Total Bonus Earned'}</span>
              <h3 className="font-display text-title-md font-black text-emerald-600 mt-1">₹{stats.earned}</h3>
              <span className="text-[10px] text-emerald-600 font-semibold mt-0.5 flex items-center gap-0.5">
                <span className="material-symbols-outlined text-[12px]">verified</span> {t ? t('Credited to wallet', 'Credited to wallet') : 'Credited to wallet'}
              </span>
            </div>
          </div>

          {/* Referred By (code this user applied at signup) */}
          {stats.referredBy && (
            <div className="bg-white border border-outline-variant/25 rounded-2xl p-4 shadow-xs flex items-center gap-3">
              {stats.referredBy.profileImage ? (
                <img src={stats.referredBy.profileImage} alt="" className="w-10 h-10 rounded-full object-cover" />
              ) : (
                <div className="w-10 h-10 rounded-full bg-purple-50 text-[#7c3aed] flex items-center justify-center font-black">
                  {(stats.referredBy.name || 'Z').charAt(0).toUpperCase()}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <span className="text-[10px] text-slate-400 uppercase tracking-wider font-bold block">
                  {t ? t('You Were Referred By', 'You Were Referred By') : 'You Were Referred By'}
                </span>
                <span className="text-sm font-bold text-slate-800 truncate block">{stats.referredBy.name}</span>
                {stats.referredBy.codeApplied && (
                  <span className="text-[11px] text-slate-500">
                    {t ? t('Code applied', 'Code applied') : 'Code applied'}: <span className="font-mono font-semibold text-[#7c3aed]">{stats.referredBy.codeApplied}</span>
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Referral Code & Invite Link Box */}
          <div className="bg-white border border-outline-variant/25 rounded-2xl p-4 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <span className="text-[10px] text-slate-400 uppercase tracking-wider font-bold block">
                  {t ? t('Your Unique Referral Code') : 'Your Unique Referral Code'}
                </span>
                <span className="font-display text-lg font-black tracking-widest text-[#7c3aed] uppercase select-all">
                  {stats.code || 'GENERATING...'}
                </span>
              </div>
              <button 
                onClick={handleCopyCode}
                className="px-3.5 py-2 rounded-xl bg-purple-50 hover:bg-purple-100 border border-purple-200/60 text-[#7c3aed] text-xs font-bold transition-all flex items-center gap-1.5 active:scale-95 cursor-pointer shadow-2xs"
              >
                <span className="material-symbols-outlined text-[16px]">{copied ? 'done' : 'content_copy'}</span>
                <span>{copied ? (t ? t('Copied') : 'Copied') : (t ? t('Copy Code') : 'Copy Code')}</span>
              </button>
            </div>

            {/* Direct Link */}
            <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <span className="text-[9px] text-slate-400 font-bold uppercase tracking-wider block">{t ? t('Invite Link (Auto-Applies Code)') : 'Invite Link (Auto-Applies Code)'}</span>
                <p className="text-[11px] text-slate-600 truncate font-mono bg-slate-50 px-2 py-1 rounded-lg border border-slate-200/60 mt-0.5 select-all">
                  {inviteLink}
                </p>
              </div>
              <button
                onClick={handleCopyLink}
                className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold transition-all flex items-center gap-1 cursor-pointer flex-shrink-0"
              >
                <span className="material-symbols-outlined text-[14px]">{copiedLink ? 'check' : 'link'}</span>
                <span>{copiedLink ? (t ? t('Copied') : 'Copied') : (t ? t('Copy Link') : 'Copy Link')}</span>
              </button>
            </div>
          </div>
          </div>

          {/* Right column: friends list & how it works */}
          <div className="space-y-5">
          {/* Invited Friends List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="font-display text-xs font-black text-slate-800 uppercase tracking-wider">
                {t ? t('Invited Friends') : 'Invited Friends'} ({stats.history.length})
              </h3>
              <span className="text-[10px] text-purple-600 font-bold">{t ? t('Auto-updates', 'Auto-updates') : 'Auto-updates'}</span>
            </div>

            {loading ? (
              <div className="py-6 text-center text-xs text-slate-400 bg-white rounded-2xl border border-slate-200/60">
                {t ? t('Loading...') : 'Loading referral status...'}
              </div>
            ) : stats.history.length === 0 ? (
              <div className="bg-white border border-dashed border-slate-200 rounded-2xl p-5 text-center text-slate-400 space-y-1">
                <span className="material-symbols-outlined text-[32px] text-purple-300">group_add</span>
                <p className="text-xs font-bold text-slate-700">{t ? t('No friends invited yet', 'No friends invited yet') : 'No friends invited yet'}</p>
                <p className="text-[10px] text-slate-400 max-w-[240px] mx-auto">
                  {t ? t('Share your invite link below. When friends join and complete a purchase, you get rewards!', 'Share your invite link below. When friends join and complete a purchase, you get rewards!') : `Share your invite link below. When friends join and do their first transaction, you get ₹${stats.rewardAmount} each!`}
                </p>
              </div>
            ) : (
              <div className="bg-white rounded-2xl border border-slate-200/80 divide-y divide-slate-100 overflow-hidden shadow-2xs max-h-[220px] lg:max-h-[320px] overflow-y-auto">
                {stats.history.map((item, idx) => (
                  <div key={item._id || idx} className="p-3 flex items-center justify-between gap-3 hover:bg-slate-50/80 transition-colors">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-purple-600 to-pink-500 text-white font-black text-xs flex items-center justify-center flex-shrink-0 shadow-2xs">
                        {(item.friendName || 'F').charAt(0).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-900 truncate">
                          {item.friendName || 'Friend'}
                        </p>
                        <p className="text-[10px] text-slate-400 font-mono">
                          {item.friendPhone || 'Customer'}
                        </p>
                      </div>
                    </div>

                    <div className="text-right flex-shrink-0">
                      {item.rewardStatus === 'Credited' ? (
                        <span className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-[10px]">
                          <span className="material-symbols-outlined text-[12px]">check_circle</span>
                          +₹{item.rewardAmount} {t ? t('Credited') : 'Credited'}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200 font-bold text-[10px]">
                          <span className="material-symbols-outlined text-[12px]">schedule</span>
                          {t ? t('Pending 1st Bill', 'Pending 1st Bill') : 'Pending 1st Bill'}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* How It Works Timeline */}
          <div className="space-y-2">
            <h3 className="font-display text-xs font-black text-slate-800 uppercase tracking-wider pl-1">
              {t ? t('How Referral Payout Works') : 'How Referral Payout Works'}
            </h3>
            <div className="bg-white border border-outline-variant/20 rounded-2xl p-4 space-y-3.5 shadow-2xs">
              <div className="flex gap-3">
                <div className="w-6 h-6 rounded-full bg-purple-100 text-[#7c3aed] flex items-center justify-center font-bold text-xs flex-shrink-0">1</div>
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{t ? t('Share your invite link') : 'Share your invite link'}</h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">{t ? t('Send your link to friends. The code auto-fills when they tap it.', 'Send your link to friends. The code auto-fills when they tap it.') : 'Send your link to friends. The code auto-fills when they tap it.'}</p>
                </div>
              </div>

              <div className="flex gap-3 border-t border-slate-100 pt-3">
                <div className="w-6 h-6 rounded-full bg-purple-100 text-[#7c3aed] flex items-center justify-center font-bold text-xs flex-shrink-0">2</div>
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{t ? t('Friend completes a purchase') : 'Friend completes a purchase'}</h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">{t ? t('Their order is delivered and not returned, or they pay their first store bill.', 'Their order is delivered and not returned, or they pay their first store bill.') : 'Their order is delivered and not returned, or they pay their first store bill.'}</p>
                </div>
              </div>

              <div className="flex gap-3 border-t border-slate-100 pt-3">
                <div className="w-6 h-6 rounded-full bg-purple-100 text-[#7c3aed] flex items-center justify-center font-bold text-xs flex-shrink-0">3</div>
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{t ? t('Reward added to your wallet') : 'Reward added to your wallet'}</h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">{t ? t('Reward is debited from Zeebac Admin pool and credited to your Rewards Wallet.', 'Reward is debited from Zeebac Admin pool and credited to your Rewards Wallet.') : `₹${stats.rewardAmount} is debited from Zeebac Admin pool and credited to your Rewards Wallet.`}</p>
                </div>
              </div>
            </div>
          </div>
          </div>
        </div>

        <div className="pt-3 md:max-w-md md:mx-auto md:w-full">
          <button 
            onClick={handleShare}
            className="w-full h-13 bg-gradient-to-r from-purple-600 via-purple-700 to-pink-600 hover:from-purple-700 hover:to-pink-700 text-white rounded-2xl font-bold text-xs flex items-center justify-center gap-2 shadow-lg shadow-purple-600/20 active:scale-98 transition-all cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]">share</span>
            {t ? t('Share Invite Link & Earn') : 'Share Invite Link & Earn'} ₹{stats.rewardAmount}
          </button>
        </div>
      </main>
    </div>
  );
}

// SUBPAGE 6: PENDING AUDITS & CASHBACK REQUESTS COMPONENT
function PendingAuditsSubView({ onBack, onSelectRequest, t }) {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('pending'); // 'pending' | 'all' | 'approved' | 'rejected'

  useEffect(() => {
    const fetchRequests = async () => {
      try {
        setLoading(true);
        const res = await UserAPI.getMyCashbackRequests();
        if (res.success && Array.isArray(res.data)) {
          setRequests(res.data);
        }
      } catch (err) {
        console.error('Failed to fetch cashback requests', err);
      } finally {
        setLoading(false);
      }
    };
    fetchRequests();
  }, []);

  const filteredRequests = requests.filter((r) => {
    if (filter === 'pending') return r.status === 'Pending' || r.status === 'Held';
    if (filter === 'approved') return r.status === 'Approved';
    if (filter === 'rejected') return r.status === 'Rejected';
    return true;
  });

  const pendingCount = requests.filter((r) => r.status === 'Pending' || r.status === 'Held').length;
  const approvedCount = requests.filter((r) => r.status === 'Approved').length;

  return (
    <div className="mesh-gradient text-on-surface min-h-screen flex flex-col font-body-lg">
      <header className="sticky top-0 z-50 bg-white/80 backdrop-blur-md px-container-margin py-md border-b border-outline-variant/10 shadow-sm">
        <div className="app-container flex items-center justify-between">
          <div className="flex items-center gap-xs">
            <button 
              onClick={onBack}
              className="w-10 h-10 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-transform active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-primary">arrow_back</span>
            </button>
            <span className="font-display text-title-md text-primary font-black ml-2">{t ? t('Cashback Audits & Requests') : 'Cashback Audits & Requests'}</span>
          </div>
        </div>
      </header>

      <main className="flex-grow app-container px-container-margin py-4 space-y-4 text-left">
        {/* Sleek Segmented App Tabs */}
        <div className="bg-slate-100/90 p-1 rounded-2xl border border-slate-200/70 grid grid-cols-3 gap-1">
          {[
            { id: 'pending', label: t ? t('Pending') : 'Pending', count: pendingCount, badgeActive: 'bg-emerald-50 text-emerald-700', dot: 'text-emerald-700' },
            { id: 'all', label: t ? t('All') : 'All', count: requests.length, badgeActive: 'bg-purple-50 text-primary', dot: 'text-primary' },
            { id: 'approved', label: t ? t('Approved') : 'Approved', count: approvedCount, badgeActive: 'bg-emerald-50 text-emerald-700', dot: 'text-emerald-700' },
          ].map((tab) => {
            const isActive = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`h-9 px-2 rounded-xl text-[12px] font-semibold whitespace-nowrap transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                  isActive
                    ? `bg-white ${tab.dot} shadow-xs`
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full leading-none ${
                    isActive ? tab.badgeActive : 'bg-slate-200/70 text-slate-600'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Requests List */}
        {loading ? (
          <div className="py-20 text-center space-y-3">
            <div className="w-8 h-8 border-3 border-primary/30 border-t-primary rounded-full animate-spin mx-auto" />
            <p className="text-xs text-on-surface-variant font-medium">{t ? t('Loading...') : 'Loading your cashback requests...'}</p>
          </div>
        ) : filteredRequests.length === 0 ? (
          <div className="py-14 text-center bg-white rounded-2xl border border-dashed border-outline-variant/30 p-6 space-y-2.5">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center mx-auto">
              <span className="material-symbols-outlined text-[26px]">fact_check</span>
            </div>
            <h3 className="font-semibold text-sm text-on-surface">{filter === 'pending' ? (t ? t('No Pending Requests Found') : 'No Pending Requests Found') : (t ? t('No Requests Found') : 'No Requests Found')}</h3>
            <p className="text-xs text-on-surface-variant max-w-xs mx-auto leading-relaxed">
              {t ? t('Your earlier cashback requests appear here. Cashback is now earned on orders and store bills.', 'Your earlier cashback requests appear here. Cashback is now earned on orders and store bills.') : 'Your earlier cashback requests appear here. Cashback is now earned on orders and store bills.'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredRequests.map((req) => {
              const vendor = req.vendorId || {};
              const isApproved = req.status === 'Approved';
              const isHeld = req.status === 'Held';
              const isRejected = req.status === 'Rejected';

              return (
                <div
                  key={req._id}
                  onClick={() => onSelectRequest(req._id)}
                  className="bg-white rounded-2xl border border-slate-200/70 hover:border-primary/40 shadow-[0_1px_6px_rgba(15,23,42,0.04)] hover:shadow-md transition-all p-3.5 cursor-pointer active:scale-[0.99] space-y-3"
                >
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-10 h-10 rounded-xl bg-purple-50 text-primary flex items-center justify-center font-bold text-sm shrink-0">
                        {vendor.storeName?.charAt(0) || 'S'}
                      </div>
                      <div className="min-w-0 flex-1">
                        <h4 className="font-semibold text-[13.5px] text-slate-900 truncate">
                          {vendor.storeName || 'Partner Store'}
                        </h4>
                        <p className="text-[11px] text-slate-500 flex items-center gap-1.5 mt-0.5 whitespace-nowrap">
                          <span className="font-medium text-slate-600">
                            {req.requestType === 'cash_claim' ? (t ? t('Cash Claim') : 'Cash Claim') : (t ? t('Bill Receipt') : 'Bill Receipt')}
                          </span>
                          <span className="text-slate-300">•</span>
                          <span>{new Date(req.createdAt).toLocaleDateString()}</span>
                        </p>
                      </div>
                    </div>

                    {/* Status Badge */}
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap flex items-center gap-1 shrink-0 ${
                      isApproved
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/70'
                        : isHeld
                        ? 'bg-blue-50 text-blue-700 border border-blue-200/70'
                        : isRejected
                        ? 'bg-rose-50 text-rose-700 border border-rose-200/70'
                        : 'bg-amber-50 text-amber-700 border border-amber-200/70'
                    }`}>
                      <span className="w-1.5 h-1.5 rounded-full bg-current" />
                      {isApproved ? (t ? t('Approved') : 'Approved') : isHeld ? (t ? t('Held') : 'Held') : isRejected ? (t ? t('Declined') : 'Declined') : (t ? t('Pending Audit') : 'Pending Audit')}
                    </span>
                  </div>

                  {/* Amounts Row */}
                  <div className="flex items-center justify-between px-3 py-2 bg-slate-50/90 rounded-xl border border-slate-100 text-xs">
                    <div>
                      <span className="text-[10px] text-slate-400 block font-medium">{t ? t('Bill Amount') : 'Bill Amount'}</span>
                      <span className="font-bold text-slate-900 text-[13px] font-mono">₹{req.amount}</span>
                    </div>
                    {req.cashbackAmount && (
                      <div className="text-right">
                        <span className="text-[10px] text-emerald-600 block font-medium">{t ? t('Cashback') : 'Cashback'}</span>
                        <span className="font-bold text-emerald-600 text-[13px] font-mono">+₹{req.cashbackAmount}</span>
                      </div>
                    )}
                  </div>

                  {/* Footer link to timeline */}
                  <div className="flex items-center justify-between pt-0.5 text-primary text-[12px] font-semibold">
                    <span className="flex items-center gap-1.5">
                      <span className="material-symbols-outlined text-[16px]">timeline</span>
                      {t ? t('Track Verification Timeline') : 'Track Verification Timeline'}
                    </span>
                    <span className="material-symbols-outlined text-[18px]">chevron_right</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
