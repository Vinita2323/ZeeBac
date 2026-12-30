import { useState, useEffect } from 'react';
import useShopTypeMinRates from '../../../hooks/useShopTypeMinRates';
import { useParams, useNavigate } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { AdminAPI, API_BASE_URL, getMediaUrl } from '../../../services/api';
import { getStoreTimingStatus } from '../../../utils/storeTiming';
import ApproveDialog from '../components/vendors/ApproveDialog';
import RejectDialog from '../components/vendors/RejectDialog';
import SuspendVendorDialog from '../components/vendors/SuspendVendorDialog';

const STATUS_BADGE = {
  DRAFT: 'bg-gray-100 text-gray-600',
  PENDING_REVIEW: 'bg-amber-100 text-amber-700',
  RESUBMITTED: 'bg-blue-100 text-blue-700',
  APPROVED: 'bg-green-100 text-green-700',
  SUSPENDED: 'bg-rose-100 text-rose-700',
  REJECTED: 'bg-red-100 text-red-700',
};

const HISTORY_META = {
  SUBMITTED: { icon: 'send', color: 'text-primary bg-primary/10' },
  APPROVED: { icon: 'check_circle', color: 'text-green-600 bg-green-100' },
  REJECTED: { icon: 'cancel', color: 'text-red-600 bg-red-100' },
  RESUBMITTED: { icon: 'restart_alt', color: 'text-blue-600 bg-blue-100' },
};

function Section({ title, icon, children }) {
  return (
    <div className="bg-white rounded-2xl border border-outline-variant/10 shadow-sm p-4 sm:p-5 overflow-hidden">
      <h3 className="font-title-md font-bold text-on-surface mb-4 flex items-center gap-2">
        <span className="material-symbols-outlined text-primary text-[20px] shrink-0">{icon}</span>
        <span className="truncate">{title}</span>
      </h3>
      {children}
    </div>
  );
}

function Row({ label, value, className = '' }) {
  return (
    <div className={`min-w-0 ${className}`}>
      <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider truncate">{label}</p>
      <p className="text-[13.5px] font-bold text-on-surface mt-0.5 break-all sm:break-words">
        {value || <span className="text-gray-300 font-normal">—</span>}
      </p>
    </div>
  );
}

function DocPreview({ label, doc }) {
  const [fullscreen, setFullscreen] = useState(false);
  if (!doc?.fileUrl) {
    return (
      <div className="flex items-center gap-3 p-3 rounded-xl border border-outline-variant/10 bg-surface-container-low opacity-60 min-w-0">
        <span className="material-symbols-outlined text-outline text-[22px] shrink-0">description</span>
        <div className="min-w-0">
          <p className="text-[13px] font-bold text-on-surface-variant break-words leading-snug">{label}</p>
          <p className="text-[11px] text-outline mt-0.5">Not provided</p>
        </div>
      </div>
    );
  }
  const url = getMediaUrl(doc.fileUrl);
  const isPdf = doc.fileType === 'application/pdf' || (typeof doc.fileUrl === 'string' && doc.fileUrl.toLowerCase().endsWith('.pdf'));

  return (
    <>
      <div onClick={() => !isPdf && setFullscreen(true)} className={`flex items-center gap-3 p-3 rounded-xl border border-outline-variant/20 hover:border-primary/40 transition-colors min-w-0 ${!isPdf ? 'cursor-pointer' : ''}`}>
        <div className="w-12 h-12 rounded-lg bg-surface-container overflow-hidden flex items-center justify-center shrink-0">
          {isPdf ? <span className="material-symbols-outlined text-red-500">picture_as_pdf</span> : <img src={url} alt={label} className="w-full h-full object-cover" />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-bold text-on-surface break-words leading-snug">{label}</p>
          {isPdf
            ? <a href={url} target="_blank" rel="noreferrer" className="text-[11px] text-primary font-bold hover:underline inline-block mt-0.5">Open PDF</a>
            : <p className="text-[11px] text-outline truncate mt-0.5">Tap to view full size</p>}
        </div>
      </div>
      {fullscreen && createPortal(
        <div className="fixed inset-0 bg-black/80 z-[80] flex items-center justify-center p-4 cursor-zoom-out" onClick={() => setFullscreen(false)}>
          <img src={url} alt={label} className="max-w-full max-h-[90vh] object-contain rounded-lg shadow-2xl" />
        </div>, document.body
      )}
    </>
  );
}

export default function VendorApplicationDetailPage() {
  const { label: minLabel } = useShopTypeMinRates();
  const { id } = useParams();
  const navigate = useNavigate();
  const [vendor, setVendor] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [showApprove, setShowApprove] = useState(false);
  const [showReject, setShowReject] = useState(false);
  const [suspendMode, setSuspendMode] = useState(null);
  const [showActivateModal, setShowActivateModal] = useState(false);
  const [selectedPlanType, setSelectedPlanType] = useState('1 Month');
  const [includeBonusDays, setIncludeBonusDays] = useState(true);
  const [isActivating, setIsActivating] = useState(false);
  const [requestLimitInput, setRequestLimitInput] = useState('');
  const [isSavingRequestLimit, setIsSavingRequestLimit] = useState(false);
  const [requestLimitSaved, setRequestLimitSaved] = useState(false);

  const fetchVendor = async () => {
    setIsLoading(true);
    try {
      const res = await AdminAPI.getVendorById(id);
      if (res.success) {
        setVendor(res.data);
        setRequestLimitInput(res.data.dailyRequestLimitOverride ?? '');
      }
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => { fetchVendor(); }, [id]);

  const handleSaveRequestLimit = async () => {
    setIsSavingRequestLimit(true);
    setRequestLimitSaved(false);
    try {
      await AdminAPI.updateVendorRequestLimit(id, requestLimitInput === '' ? null : Number(requestLimitInput));
      setRequestLimitSaved(true);
      setTimeout(() => setRequestLimitSaved(false), 2500);
      fetchVendor();
    } finally {
      setIsSavingRequestLimit(false);
    }
  };

  const handleApprove = async (cashbackRate) => {
    await AdminAPI.approveVendor(id, cashbackRate);
    setShowApprove(false);
    fetchVendor();
  };

  const handleReject = async (reasonCategory, comment) => {
    await AdminAPI.rejectVendor(id, reasonCategory, comment);
    setShowReject(false);
    fetchVendor();
  };

  const handleSuspendAction = async (reason) => {
    if (suspendMode === 'reactivate') {
      await AdminAPI.reactivateVendor(id, reason);
    } else {
      await AdminAPI.suspendVendor(id, reason);
    }
    setSuspendMode(null);
    fetchVendor();
  };

  const handleAdminActivate = async () => {
    setIsActivating(true);
    try {
      let days = 30;
      if (selectedPlanType === '3 Months') days = 90;
      else if (selectedPlanType === 'Yearly') days = 365;

      const res = await AdminAPI.activateVendorSubscription(vendor._id, {
        planType: selectedPlanType,
        days,
        includeNewUserBonus: includeBonusDays,
      });
      if (res.success) {
        setShowActivateModal(false);
        fetchVendor();
      }
    } catch (err) {
      alert(err.response?.data?.message || 'Failed to activate subscription');
    } finally {
      setIsActivating(false);
    }
  };

  if (isLoading) {
    return <div className="flex justify-center py-20"><div className="w-8 h-8 border-2 border-primary/20 border-t-primary rounded-full animate-spin" /></div>;
  }
  if (!vendor) {
    return <div className="text-center py-20 text-on-surface-variant">Vendor not found.</div>;
  }

  const latestResubmit = [...(vendor.applicationHistory || [])].reverse().find(h => h.action === 'RESUBMITTED');
  const isB2B = vendor.businessType === 'Manufacturer' || vendor.businessType === 'Wholesaler';

  return (
    <div className="space-y-6 animate-reveal text-left pb-10">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button onClick={() => navigate('/admin/vendors')} className="w-9 h-9 shrink-0 rounded-full hover:bg-surface-container-low flex items-center justify-center cursor-pointer">
            <span className="material-symbols-outlined">arrow_back</span>
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="font-display text-[20px] sm:text-[22px] font-black tracking-tight text-on-surface truncate">{vendor.storeName || vendor.ownerName}</h1>
              {vendor.status === 'Suspended' ? (
                <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide shrink-0 ${STATUS_BADGE.SUSPENDED}`}>
                  Suspended
                </span>
              ) : (
                <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide shrink-0 ${STATUS_BADGE[vendor.applicationStatus] || 'bg-gray-100 text-gray-600'}`}>
                  {vendor.applicationStatus === 'RESUBMITTED' ? '🔵 Resubmitted' : vendor.applicationStatus?.replace('_', ' ')}
                </span>
              )}
            </div>
            <p className="text-[12px] font-mono text-on-surface-variant break-all">{vendor.zeebacId} · {vendor.phone}</p>
          </div>
        </div>

        <div className="flex gap-2 w-full sm:w-auto shrink-0">
          {(vendor.applicationStatus === 'PENDING_REVIEW' || vendor.applicationStatus === 'RESUBMITTED') && vendor.status !== 'Suspended' && (
            <>
              <button onClick={() => setShowReject(true)} className="flex-1 sm:flex-initial px-4 h-10 rounded-xl bg-red-500/10 text-red-600 font-bold text-[13px] hover:bg-red-500 hover:text-white transition-colors cursor-pointer">
                Reject
              </button>
              <button onClick={() => setShowApprove(true)} className="flex-1 sm:flex-initial px-4 h-10 rounded-xl bg-green-500/10 text-green-600 font-bold text-[13px] hover:bg-green-500 hover:text-white transition-colors cursor-pointer">
                Approve
              </button>
            </>
          )}
          {vendor.status === 'Suspended' ? (
            <button onClick={() => setSuspendMode('reactivate')} className="flex-1 sm:flex-initial px-4 h-10 rounded-xl bg-emerald-500/10 text-emerald-700 font-bold text-[13px] hover:bg-emerald-600 hover:text-white transition-colors cursor-pointer">
              Reactivate Store
            </button>
          ) : vendor.status === 'Verified' && (
            <button onClick={() => setSuspendMode('suspend')} className="flex-1 sm:flex-initial px-4 h-10 rounded-xl bg-rose-500/10 text-rose-700 font-bold text-[13px] hover:bg-rose-600 hover:text-white transition-colors cursor-pointer">
              Suspend Store
            </button>
          )}
        </div>
      </div>

      {vendor.status === 'Suspended' && (
        <div className="bg-rose-50 border border-rose-200 rounded-2xl p-4">
          <p className="text-[11px] font-bold text-rose-600 uppercase tracking-wider mb-1">
            Store Suspended{vendor.suspendedAt ? ` · ${new Date(vendor.suspendedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}
          </p>
          <p className="text-[14px] text-rose-950 font-medium break-words">
            {vendor.suspensionReason || 'No reason recorded.'}
          </p>
        </div>
      )}

      {vendor.applicationStatus === 'REJECTED' && (
        <div className="bg-red-50 border border-red-100 rounded-2xl p-4">
          <p className="text-[11px] font-bold text-red-500 uppercase tracking-wider mb-1">Rejection Reason</p>
          <p className="text-[14px] text-on-surface font-medium break-words">{vendor.rejectionReason}</p>
        </div>
      )}

      {vendor.applicationStatus === 'RESUBMITTED' && latestResubmit && (
        <div className="bg-blue-50 border border-blue-100 rounded-2xl p-4">
          <p className="text-[11px] font-bold text-blue-600 uppercase tracking-wider mb-1">Previous Rejection Reason</p>
          <p className="text-[13.5px] text-on-surface font-medium mb-3 break-words">{vendor.rejectionReason}</p>
          <p className="text-[11px] font-bold text-blue-600 uppercase tracking-wider mb-2">Changes Since Previous Submission</p>
          {latestResubmit.changedFields?.length > 0 ? (
            <div className="space-y-2">
              {latestResubmit.changedFields.map((c, idx) => (
                <div key={idx} className="text-[13px] bg-white rounded-lg p-2.5">
                  <p className="font-bold text-on-surface mb-1">{c.field}</p>
                  <div className="flex items-center gap-2 flex-wrap min-w-0">
                    <span className="text-red-500 line-through decoration-red-300 break-all">{JSON.stringify(c.oldValue) || '—'}</span>
                    <span className="material-symbols-outlined text-outline text-[14px] shrink-0">arrow_forward</span>
                    <span className="text-green-600 font-bold break-all">{JSON.stringify(c.newValue) || '—'}</span>
                  </div>
                </div>
              ))}
            </div>
          ) : <p className="text-[13px] text-on-surface-variant">No tracked field changes.</p>}
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-5">
        <Section title="Vendor Account Details" icon="person">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <Row label="Owner Name" value={vendor.ownerName} />
            <Row label="Mobile" value={vendor.phone} />
            <div className="col-span-2 sm:col-span-1 min-w-0">
              <Row label="Account Email" value={vendor.email} />
            </div>
            <div className="col-span-2 sm:col-span-1 min-w-0">
              <Row label="Zeebac ID" value={vendor.zeebacId} />
            </div>
          </div>
        </Section>

        <Section title="Business Details" icon="storefront">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <Row label={isB2B ? 'Company / Enterprise Name' : 'Shop Name'} value={vendor.storeName} />
            <Row label="Merchant Business Type" value={vendor.businessType || 'Retailer'} />
            {(vendor.businessType === 'Retailer' || !vendor.businessType) && (
              <Row
                label="Retailer Subtype"
                value={(vendor.retailerSubtype === 'chain_brand' || vendor.shopType === 'Chain & Brand') ? 'Chain Brand' : 'Independent Store'}
              />
            )}
            <Row label="Store Scale" value={vendor.shopType || ((vendor.retailerSubtype === 'chain_brand' || vendor.shopType === 'Chain & Brand') ? 'Chain & Brand' : 'Independent Store')} />
            <Row label="Category" value={vendor.category} />
            <Row label="Sub-category" value={vendor.subCategory} />
            <Row label="GST Number" value={vendor.gstNumber || 'Not provided'} />
            <Row label="FSSAI License Number" value={vendor.fssaiNumber || 'Not provided'} />
            {vendor.fssaiNumber && (
              <Row
                label="FSSAI License Expiry"
                value={vendor.fssaiExpiry && vendor.fssaiExpiry < new Date().toISOString().slice(0, 10)
                  ? <span className="text-red-600">{vendor.fssaiExpiry} (Expired)</span>
                  : vendor.fssaiExpiry || 'Not provided'}
              />
            )}
            {isB2B && <Row label="Udyam (MSME) Number" value={vendor.udyamNumber || 'Not provided'} />}
            <Row label="Owner Aadhaar Number" value={vendor.aadhaarNumber ? vendor.aadhaarNumber.replace(/(\d{4})(?=\d)/g, '$1 ') : 'Not provided'} />
            <Row label="PAN Number" value={vendor.panNumber || 'Not provided'} />
            {vendor.registrationNumber && <Row label="Registration Number" value={vendor.registrationNumber} />}
            {(vendor.bankDetails?.accountNumber || vendor.bankDetails?.upiId) && (
              <>
                <Row label="Bank Account Number" value={vendor.bankDetails?.accountNumber || 'Not provided'} />
                <Row label="IFSC Code" value={vendor.bankDetails?.ifscCode || 'Not provided'} />
                <Row label="UPI ID" value={vendor.bankDetails?.upiId || 'Not provided'} />
              </>
            )}
            <Row label="Account Status" value={vendor.status} />
            <div className="col-span-2 p-3 sm:p-3.5 bg-purple-50/80 border border-purple-200/80 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div>
                <p className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">Proposed Customer Cashback</p>
                <div className="flex items-center gap-2 mt-0.5">
                  <span className="text-[20px] font-black text-purple-700">{vendor.cashbackRate != null ? `${vendor.cashbackRate}%` : (minLabel(vendor.shopType || 'Independent Store') || '—')}</span>
                  <span className="text-[12px] font-semibold text-gray-600">offered on purchases</span>
                </div>
              </div>
              <span className="self-start sm:self-auto px-3 py-1 bg-white rounded-full text-[11px] font-black text-purple-700 border border-purple-200 shadow-sm">
                Min Required: {minLabel(vendor.shopType || 'Independent Store') || '—'}
              </span>
            </div>
            <div className="col-span-2 min-w-0"><Row label="Description" value={vendor.description} /></div>
          </div>
        </Section>

        <Section title="Cashback Request Limit" icon="rule">
          <p className="text-[12px] text-gray-500 mb-3">
            How many cashback requests one customer can file at this shop per day. Leave blank to use the platform default.
          </p>
          <div className="flex flex-col sm:flex-row sm:items-end gap-3">
            <div className="flex-1 min-w-0">
              <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Override (blank = platform default)</label>
              <input
                type="number"
                min="1"
                placeholder="Platform default"
                value={requestLimitInput}
                onChange={(e) => setRequestLimitInput(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-outline-variant/30 rounded-lg focus:outline-none focus:border-primary/50 text-sm"
              />
            </div>
            <button
              onClick={handleSaveRequestLimit}
              disabled={isSavingRequestLimit}
              className="h-10.5 px-5 bg-primary text-white rounded-lg font-bold text-[13px] disabled:opacity-50 cursor-pointer w-full sm:w-auto shrink-0"
            >
              {isSavingRequestLimit ? 'Saving...' : requestLimitSaved ? 'Saved ✓' : 'Save'}
            </button>
          </div>
        </Section>

        <Section title="Contact Details" icon="call">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <Row label="Business Contact" value={vendor.businessContactNumber} />
            <Row label="Business Email" value={vendor.businessEmail} />
          </div>
        </Section>

        <Section title="Subscription & Store Live Status" icon="verified_user">
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
              <Row label="Current Plan" value={vendor.subscription?.planType || 'None'} />
              <div className="min-w-0">
                <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider truncate">Subscription Status</p>
                <div className="mt-1">
                  {vendor.subscriptionState?.effectiveStatus === 'ACTIVE' ? (
                    <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-green-100 text-green-700 inline-block">
                      ● Active
                    </span>
                  ) : vendor.subscriptionState?.effectiveStatus === 'EXPIRED' ? (
                    <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-100 text-amber-700 inline-block">
                      ● Expired {vendor.subscriptionState?.inGracePeriod ? `(${vendor.subscriptionState.hoursRemainingInGrace}h grace)` : ''}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-gray-100 text-gray-700 inline-block">
                      ● None
                    </span>
                  )}
                </div>
              </div>
              <Row label="Expires On" value={vendor.subscription?.expiresAt ? new Date(vendor.subscription.expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'} />
              <Row label="Wallet Balance" value={`₹${(vendor.walletBalance ?? 0).toLocaleString()}`} />
            </div>

            <div className="p-3 bg-surface-container-low rounded-xl space-y-2 border border-outline-variant/10 text-[12px]">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <span className="font-medium text-on-surface-variant">Store Visibility:</span>
                <span className={`font-bold px-2 py-0.5 rounded self-start sm:self-auto ${vendor.subscriptionState?.isStoreVisible ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                  {vendor.subscriptionState?.isStoreVisible ? 'Visible on Map & Search' : 'Hidden from Discovery'}
                </span>
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <span className="font-medium text-on-surface-variant">Cashback Allowed:</span>
                <span className={`font-bold px-2 py-0.5 rounded self-start sm:self-auto ${!vendor.subscriptionState?.cashbackBlocked ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                  {!vendor.subscriptionState?.cashbackBlocked ? 'Allowed' : (vendor.subscriptionState?.cashbackBlockedReason || 'Blocked')}
                </span>
              </div>
            </div>

            <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <span className="text-[11px] text-gray-500">Explicit admin override only:</span>
              <button
                type="button"
                onClick={() => setShowActivateModal(true)}
                className="w-full sm:w-auto justify-center px-3 py-1.5 rounded-lg bg-purple-100 text-purple-700 hover:bg-purple-700 hover:text-white font-bold text-[12px] transition-all cursor-pointer border border-purple-200 flex items-center gap-1.5"
              >
                <span className="material-symbols-outlined text-[16px]">verified</span>
                Manual Admin Activation
              </button>
            </div>
          </div>
        </Section>

        <Section title="Location" icon="location_on">
          <div className="space-y-3">
            <Row label="Address" value={vendor.address?.fullAddress} />
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Row label="City" value={vendor.address?.city} />
              <Row label="State" value={vendor.address?.state} />
              <div className="col-span-2 sm:col-span-1 min-w-0">
                <Row label="Pincode" value={vendor.address?.pincode} />
              </div>
            </div>
            {vendor.location?.coordinates && (
              <a
                href={`https://www.openstreetmap.org/?mlat=${vendor.location.coordinates[1]}&mlon=${vendor.location.coordinates[0]}#map=17/${vendor.location.coordinates[1]}/${vendor.location.coordinates[0]}`}
                target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-[12px] font-bold text-primary hover:underline break-all"
              >
                <span className="material-symbols-outlined text-[15px] shrink-0">map</span>
                View on map ({vendor.location.coordinates[1].toFixed(5)}, {vendor.location.coordinates[0].toFixed(5)})
              </a>
            )}
          </div>
        </Section>

        <Section title="Store Images" icon="photo_library">
          <div className="flex gap-3 sm:gap-4 flex-wrap items-center">
            {vendor.storeLogo && (
              <div className="text-center">
                <a href={getMediaUrl(vendor.storeLogo)} target="_blank" rel="noreferrer" title="Click to view full logo">
                  <img src={getMediaUrl(vendor.storeLogo)} alt="Logo" className="w-16 h-16 rounded-full object-cover border-2 border-purple-200 shadow-sm hover:scale-105 transition-transform" />
                </a>
                <p className="text-[10.5px] font-bold text-gray-500 mt-1">Logo</p>
              </div>
            )}
            {vendor.storeCoverImage && (
              <div className="text-center">
                <a href={getMediaUrl(vendor.storeCoverImage)} target="_blank" rel="noreferrer" title="Click to view full cover">
                  <img src={getMediaUrl(vendor.storeCoverImage)} alt="Cover" className="w-28 h-16 rounded-xl object-cover border-2 border-purple-200 shadow-sm hover:scale-105 transition-transform" />
                </a>
                <p className="text-[10.5px] font-bold text-gray-500 mt-1">Cover</p>
              </div>
            )}
            {(vendor.storeImages || []).map((img, i) => (
              <div key={i} className="text-center">
                <a href={getMediaUrl(img)} target="_blank" rel="noreferrer" title={`Click to view photo ${i + 1}`}>
                  <img src={getMediaUrl(img)} alt={`Gallery ${i}`} className="w-16 h-16 rounded-xl object-cover border-2 border-outline-variant/30 shadow-sm hover:scale-105 transition-transform" />
                </a>
                <p className="text-[10.5px] font-bold text-gray-500 mt-1">Photo {i + 1}</p>
              </div>
            ))}
            {!vendor.storeLogo && !vendor.storeCoverImage && !(vendor.storeImages || []).length && (
              <p className="text-[13px] text-outline">No images uploaded</p>
            )}
          </div>
        </Section>

        <Section title="Business Hours & Timings" icon="schedule">
          {(() => {
            const timing = getStoreTimingStatus(vendor);
            return (
              <div className="space-y-2">
                <Row label="Timing (12h)" value={timing.timingDisplay} />
                <Row label="Working Days" value={timing.workingDaysText} />
                <div className="flex items-center justify-between text-body-sm pt-1 border-t border-slate-100">
                  <span className="text-on-surface-variant font-medium">Current Status</span>
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                    timing.isOpen
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-rose-50 text-rose-700 border border-rose-200'
                  }`}>
                    {timing.statusText}
                  </span>
                </div>
                {vendor.operatingHours && (
                  <p className="text-[11px] text-gray-400 font-mono pt-1">
                    Raw: {vendor.operatingHours}
                  </p>
                )}
              </div>
            );
          })()}
        </Section>
      </div>

      <Section title="Documents" icon="folder">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {isB2B ? (
            <>
              <DocPreview label="Trademark / Udyam Certificate" doc={vendor.documents?.udyamCertificate || vendor.documents?.trademarkCertificate} />
              <DocPreview label="GST Certificate" doc={vendor.documents?.gstCertificate} />
              <DocPreview label="FSSAI License / Certificate" doc={vendor.documents?.fssaiCertificate} />
            </>
          ) : (
            <>
              <DocPreview label="Owner ID / KYC (Aadhaar/PAN)" doc={vendor.documents?.aadhaarPan} />
              <DocPreview label="Shop Registration Document" doc={vendor.documents?.shopLicense} />
              <DocPreview label="GST Certificate" doc={vendor.documents?.gstCertificate} />
              <DocPreview label="PAN Card" doc={vendor.documents?.panCard} />
              <DocPreview label="Cancelled Cheque" doc={vendor.documents?.cancelledCheque} />
              <DocPreview label="Additional Document" doc={vendor.documents?.additionalDoc} />
            </>
          )}
        </div>
      </Section>

      <Section title="Application History" icon="history">
        {(!vendor.applicationHistory || vendor.applicationHistory.length === 0) ? (
          <p className="text-[13px] text-outline">No history yet — application still in draft.</p>
        ) : (
          <div className="space-y-0">
            {vendor.applicationHistory.map((h, idx) => {
              const meta = HISTORY_META[h.action] || { icon: 'circle', color: 'text-gray-500 bg-gray-100' };
              return (
                <div key={h._id || idx} className="flex gap-3 pb-5 last:pb-0 relative">
                  {idx < vendor.applicationHistory.length - 1 && <div className="absolute left-[15px] top-8 bottom-0 w-px bg-outline-variant/20" />}
                  <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 z-10 ${meta.color}`}>
                    <span className="material-symbols-outlined text-[16px]">{meta.icon}</span>
                  </div>
                  <div className="pt-0.5 min-w-0 flex-1">
                    <p className="font-bold text-[13.5px] text-on-surface break-words">
                      {h.action.charAt(0) + h.action.slice(1).toLowerCase()}
                      <span className="font-normal text-on-surface-variant"> · v{h.version} · by {h.actionByRole}</span>
                    </p>
                    <p className="text-[11px] text-outline">{new Date(h.actionAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>
                    {h.rejectionCategory && <p className="text-[12.5px] text-red-600 mt-1 break-words">Reason: {h.rejectionCategory}{h.rejectionComment ? ` — ${h.rejectionComment}` : ''}</p>}
                    {h.changedFields?.length > 0 && <p className="text-[12px] text-on-surface-variant mt-1">{h.changedFields.length} field(s) changed</p>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      {showApprove && (
        <ApproveDialog 
          vendorName={vendor.storeName || vendor.ownerName} 
          initialCashbackRate={vendor.cashbackRate}
          onConfirm={handleApprove} 
          onClose={() => setShowApprove(false)} 
        />
      )}
      {showReject && <RejectDialog vendorName={vendor.storeName || vendor.ownerName} onConfirm={handleReject} onClose={() => setShowReject(false)} />}
      {suspendMode && (
        <SuspendVendorDialog
          vendorName={vendor.storeName || vendor.ownerName}
          mode={suspendMode}
          onConfirm={handleSuspendAction}
          onClose={() => setSuspendMode(null)}
        />
      )}

      {/* Manual Subscription Activation Modal */}
      {showActivateModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="max-h-[90dvh] overflow-y-auto overscroll-contain bg-white w-full max-w-md rounded-3xl p-6 shadow-2xl border border-gray-100 space-y-5 animate-reveal text-left">
            <div className="flex items-center justify-between border-b pb-3">
              <div>
                <h3 className="text-[17px] font-black text-gray-900">
                  Manual Subscription Activation
                </h3>
                <p className="text-[12px] text-gray-500">
                  {vendor.storeName || vendor.ownerName} ({vendor.shopType || 'Independent Store'})
                </p>
              </div>
              <button
                onClick={() => setShowActivateModal(false)}
                className="w-8 h-8 rounded-full hover:bg-gray-100 flex items-center justify-center text-gray-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-2">
                  Select Subscription Plan
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { type: '1 Month', days: 30, label: '1 Month (30d)' },
                    { type: '3 Months', days: 90, label: '3 Months (90d)' },
                    { type: 'Yearly', days: 365, label: 'Yearly (365d)' },
                  ].map((p) => (
                    <button
                      key={p.type}
                      type="button"
                      onClick={() => setSelectedPlanType(p.type)}
                      className={`p-3 rounded-2xl border text-center transition-all cursor-pointer ${
                        selectedPlanType === p.type
                          ? 'border-purple-600 bg-purple-50 text-purple-900 font-bold ring-2 ring-purple-200'
                          : 'border-gray-200 text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      <div className="text-[13px] font-black">{p.type}</div>
                      <div className="text-[11px] text-gray-500 mt-0.5">{p.days} Days</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Bonus Days Checkbox */}
              <div className="p-3.5 bg-emerald-50 rounded-2xl border border-emerald-200/80 space-y-2">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeBonusDays}
                    onChange={(e) => setIncludeBonusDays(e.target.checked)}
                    className="mt-0.5 w-4 h-4 text-emerald-600 rounded cursor-pointer"
                  />
                  <div>
                    <span className="text-[13px] font-bold text-emerald-950 block">
                      Include +10 Days New User Bonus
                    </span>
                    <span className="text-[11.5px] text-emerald-800 leading-tight block">
                      Grant +10 extra days validity for new vendor onboarding.
                    </span>
                  </div>
                </label>
                <div className="text-[12px] font-black text-emerald-900 pl-6">
                  Total Duration:{' '}
                  {selectedPlanType === 'Yearly' ? 365 : selectedPlanType === '3 Months' ? 90 : 30}
                  {includeBonusDays ? ' + 10 = ' + ((selectedPlanType === 'Yearly' ? 365 : selectedPlanType === '3 Months' ? 90 : 30) + 10) : ''} Days
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t">
              <button
                type="button"
                onClick={() => setShowActivateModal(false)}
                className="px-4 py-2 rounded-xl border border-gray-200 text-gray-600 text-[13px] font-bold hover:bg-gray-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isActivating}
                onClick={handleAdminActivate}
                className="px-5 py-2 rounded-xl bg-purple-600 text-white text-[13px] font-bold hover:bg-purple-700 shadow-md transition-all cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                {isActivating ? 'Activating...' : 'Confirm Activation'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
