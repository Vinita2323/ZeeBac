import { useState } from 'react';
import { getMediaUrl, VendorAPI } from '../../../../../services/api';
import useUIStore from '../../../../../store/useUIStore';
import { validateUpi } from '../../../../../utils/documentValidators';
import UploadCard from '../components/UploadCard';
import WorkingHoursPicker from '../components/WorkingHoursPicker';
import { isFoodSector, isManufacturerOrWholesaler } from '../../../../../utils/vendorSectorUtils';

function ImagePicker({ label, value, onChange, round }) {
  const isFile = value instanceof File;
  const previewUrl = isFile ? URL.createObjectURL(value) : (value ? getMediaUrl(value) : null);
  const inputId = `img-${label.replace(/\s+/g, '-').toLowerCase()}`;

  return (
    <div className="space-y-1.5">
      <label className="block text-[12px] font-bold text-gray-500 uppercase tracking-wider">{label}</label>
      <input type="file" id={inputId} className="hidden" accept="image/*" onChange={(e) => e.target.files?.[0] && onChange(e.target.files[0])} />
      <label
        htmlFor={inputId}
        className={`relative flex items-center justify-center bg-gray-50 border-2 border-dashed border-gray-200 hover:border-[#7c3aed]/40 cursor-pointer overflow-hidden transition-colors ${
          round ? 'w-24 h-24 rounded-full' : 'w-full h-28 rounded-xl'
        }`}
      >
        {previewUrl ? (
          <img src={previewUrl} alt={label} className="w-full h-full object-cover" />
        ) : (
          <span className="material-symbols-outlined text-gray-400 text-[28px]">add_a_photo</span>
        )}
      </label>
    </div>
  );
}

function NumberField({ label, required, value, onChange, placeholder, maxLength, inputMode, error, hint }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-[12px] font-bold text-gray-500 uppercase tracking-wider">
        {label} {required && <span className="text-rose-500">*</span>}
      </label>
      <input
        type="text"
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        maxLength={maxLength}
        inputMode={inputMode}
        autoComplete="off"
        className={`w-full px-3.5 py-3 rounded-xl bg-gray-50 border text-[14px] font-semibold tracking-wider text-gray-900 focus:outline-none transition-colors ${
          error ? 'border-rose-400 bg-rose-50/40' : 'border-gray-200 focus:border-[#7c3aed]'
        }`}
      />
      {error ? (
        <p className="text-[11.5px] font-semibold text-rose-600 flex items-center gap-1">
          <span className="material-symbols-outlined text-[14px]">error</span>{error}
        </p>
      ) : hint ? (
        <p className="text-[11px] text-gray-400">{hint}</p>
      ) : null}
    </div>
  );
}


/**
 * UPI ID field with a "Verify" button that asks the UPI network who the ID
 * belongs to, so the seller can see the account is really theirs before any
 * customer pays into it. The result always comes from the server's live
 * lookup — when the lookup is unavailable it says so instead of showing a
 * name that was never returned.
 */
function UpiField({ value, onChange, error }) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState(null); // { status, customerName, message, upiId }

  const upi = (value || '').trim();
  const formatError = upi ? validateUpi(upi) : null;
  const staleResult = result && result.upiId !== upi.toLowerCase();

  const handleChange = (v) => {
    onChange(v);
    if (result) setResult(null);
  };

  const handleVerify = async () => {
    if (checking) return;
    if (!upi) {
      useUIStore.getState().showSnackbar('Enter your UPI ID first.', 'error');
      return;
    }
    if (formatError) {
      useUIStore.getState().showSnackbar(formatError, 'error');
      return;
    }

    setChecking(true);
    setResult(null);
    try {
      const res = await VendorAPI.lookupUpiId(upi);
      const data = res?.data;
      if (!data) throw new Error('Empty response');
      setResult(data);
      useUIStore.getState().showSnackbar(
        data.message,
        data.status === 'FOUND' ? 'success' : data.status === 'NOT_FOUND' ? 'error' : 'info'
      );
    } catch (err) {
      const message = err.response?.data?.message || 'Could not check this UPI ID right now.';
      useUIStore.getState().showSnackbar(message, 'error');
    } finally {
      setChecking(false);
    }
  };

  const shown = staleResult ? null : result;

  return (
    <div className="space-y-1.5">
      <label className="block text-[12px] font-bold text-gray-500 uppercase tracking-wider">UPI ID</label>
      <div className="flex gap-2">
        <input
          type="text"
          value={value || ''}
          onChange={(e) => handleChange(e.target.value.replace(/\s/g, ''))}
          placeholder="yourstore@okaxis"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className={`flex-1 min-w-0 px-3.5 py-3 rounded-xl bg-gray-50 border text-[14px] font-semibold tracking-wider text-gray-900 focus:outline-none transition-colors ${
            error || formatError ? 'border-rose-400 bg-rose-50/40' : 'border-gray-200 focus:border-[#7c3aed]'
          }`}
        />
        <button
          type="button"
          onClick={handleVerify}
          disabled={checking || !upi}
          className="shrink-0 px-4 rounded-xl bg-[#7c3aed] text-white text-[13px] font-bold disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#6d28d9] transition-colors cursor-pointer inline-flex items-center gap-1.5"
        >
          <span className={`material-symbols-outlined text-[16px] ${checking ? 'animate-spin' : ''}`}>
            {checking ? 'progress_activity' : 'verified_user'}
          </span>
          {checking ? 'Checking' : 'Verify'}
        </button>
      </div>

      {(error || formatError) ? (
        <p className="text-[11.5px] font-semibold text-rose-600 flex items-center gap-1">
          <span className="material-symbols-outlined text-[14px]">error</span>{error || formatError}
        </p>
      ) : null}

      {shown?.status === 'FOUND' && (
        <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2.5">
          <p className="text-[12px] font-bold text-emerald-800 flex items-center gap-1.5">
            <span className="material-symbols-outlined text-[15px]">check_circle</span>
            {shown.customerName ? `Linked to ${shown.customerName}` : 'UPI ID is active'}
          </p>
          <p className="text-[11px] text-emerald-700 mt-0.5">
            Check this is your own account. Customers will pay into it at your counter.
          </p>
        </div>
      )}

      {shown?.status === 'NOT_FOUND' && (
        <p className="text-[11.5px] font-semibold text-rose-600 flex items-start gap-1.5 rounded-xl bg-rose-50 border border-rose-200 px-3 py-2">
          <span className="material-symbols-outlined text-[14px] mt-px">error</span>
          <span>{shown.message}</span>
        </p>
      )}

      {shown?.status === 'UNAVAILABLE' && (
        <p className="text-[11.5px] font-semibold text-amber-700 flex items-start gap-1.5 rounded-xl bg-amber-50 border border-amber-200 px-3 py-2">
          <span className="material-symbols-outlined text-[14px] mt-px">info</span>
          <span>{shown.message}</span>
        </p>
      )}

      {!shown && !formatError && (
        <p className="text-[11px] text-gray-400">
          Used for the pay-at-store QR customers scan at your counter. Tap Verify to confirm whose account it is.
        </p>
      )}
    </div>
  );
}

export default function StepDocuments({ data, update, errors }) {
  const isB2B = isManufacturerOrWholesaler(data.businessType);
  const isFood = isFoodSector(data.category, data.subCategory);
  const updateDoc = (key, file) => update('documents', { ...data.documents, [key]: file });

  const handleGalleryAdd = (e) => {
    const files = Array.from(e.target.files || []).slice(0, 6 - (data.storeImages?.length || 0));
    if (files.length) update('storeImages', [...(data.storeImages || []), ...files]);
    e.target.value = '';
  };
  const removeGalleryImage = (idx) => {
    update('storeImages', data.storeImages.filter((_, i) => i !== idx));
  };

  return (
    <div className="w-full box-border bg-white/85 backdrop-blur-xl border border-white/90 rounded-3xl p-4 sm:p-7 shadow-xl flex flex-col gap-6">
      <div>
        <div className="w-14 h-14 rounded-2xl bg-[#7c3aed]/10 flex items-center justify-center mb-4">
          <span className="material-symbols-outlined text-[#7c3aed] text-[28px]">photo_library</span>
        </div>
        <h1 className="text-[22px] sm:text-[24px] font-black tracking-tight text-gray-900 leading-tight mb-1">
          {isB2B ? 'Enterprise logo & documents' : 'Store info & documents'}
        </h1>
        <p className="text-[13px] sm:text-[13.5px] text-gray-500">
          {isB2B
            ? 'Add your company logo and the official documents to verify your enterprise.'
            : 'Add your store visuals and the documents we need to verify your business.'}
        </p>
      </div>

      {/* Store visuals */}
      {isB2B ? (
        <div className="flex items-center gap-4 p-3.5 bg-purple-50/50 rounded-2xl border border-purple-100">
          <div className="shrink-0">
            <ImagePicker label="Company Logo (Optional)" round value={data.storeLogo} onChange={(f) => update('storeLogo', f)} />
          </div>
          <div className="text-[12.5px] text-gray-600">
            <p className="font-bold text-gray-900 mb-0.5">{data.businessType} Enterprise Logo</p>
            <p className="text-[11.5px] text-gray-500">Displayed on B2B invoices, merchant catalogues, and retail purchase orders.</p>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col sm:flex-row items-start gap-4">
            <div className="w-full sm:w-auto flex justify-center sm:block">
              <ImagePicker label="Store Logo" round value={data.storeLogo} onChange={(f) => update('storeLogo', f)} />
            </div>
            <div className="flex-1 w-full">
              <ImagePicker label="Store Cover Image" value={data.storeCoverImage} onChange={(f) => update('storeCoverImage', f)} />
            </div>
          </div>

          {/* Gallery */}
          <div className="space-y-1.5">
            <label className="block text-[12px] font-bold text-gray-500 uppercase tracking-wider">Store Gallery (Optional, up to 6)</label>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
              {(data.storeImages || []).map((img, idx) => {
                const url = img instanceof File ? URL.createObjectURL(img) : getMediaUrl(img);
                return (
                  <div key={idx} className="relative aspect-square rounded-lg overflow-hidden group">
                    <img src={url} alt="" className="w-full h-full object-cover" />
                    <button type="button" onClick={() => removeGalleryImage(idx)} className="absolute top-1 right-1 w-5 h-5 bg-black/60 rounded-full flex items-center justify-center text-white opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer">
                      <span className="material-symbols-outlined text-[13px]">close</span>
                    </button>
                  </div>
                );
              })}
              {(data.storeImages?.length || 0) < 6 && (
                <label className="aspect-square rounded-lg bg-gray-50 border-2 border-dashed border-gray-200 hover:border-[#7c3aed]/40 flex items-center justify-center cursor-pointer transition-colors">
                  <input type="file" accept="image/*" multiple className="hidden" onChange={handleGalleryAdd} />
                  <span className="material-symbols-outlined text-gray-400">add</span>
                </label>
              )}
            </div>
          </div>

          <WorkingHoursPicker value={data.businessHours} onChange={(v) => update('businessHours', v)} />
        </>
      )}

      {/* Documents */}
      <div className="pt-2 border-t border-gray-100 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-black text-gray-700 uppercase tracking-wider">
            {isB2B ? `${data.businessType} Verification Documents` : 'Verification Documents'}
          </h3>
          {isB2B && (
            <span className="text-[11px] font-bold text-purple-700 bg-purple-50 px-2.5 py-0.5 rounded-full border border-purple-200">
              {data.businessType} Simplified KYC
            </span>
          )}
        </div>

        {isB2B ? (
          <>
            <p className="text-[12px] text-gray-500">
              Only the following official verification documents are required for {data.businessType || 'B2B'} enterprise onboarding:
            </p>

            <NumberField
              label="Company / Proprietor PAN Number (Optional)"
              value={data.panNumber}
              onChange={(v) => update('panNumber', v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))}
              placeholder="ABCDE1234F"
              maxLength={10}
              error={errors.panNumber}
            />

            {/* 1. Trademark / Udyam Certificate */}
            <UploadCard
              label="Trademark Certificate / Udyami Certificate"
              required
              value={data.documents.udyamCertificate}
              onUpload={(f) => updateDoc('udyamCertificate', f)}
              onRemove={() => updateDoc('udyamCertificate', null)}
              error={errors['documents.udyamCertificate']}
            />
            <NumberField
              label="Udyam (MSME) Registration Number"
              value={data.udyamNumber}
              onChange={(v) => update('udyamNumber', v.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 19))}
              placeholder="UDYAM-UP-00-1234567"
              maxLength={19}
              error={errors.udyamNumber}
              hint="Fill this if you uploaded a Udyam certificate. Leave blank for a trademark certificate."
            />

            {/* 2. GST Certificate */}
            <UploadCard
              label="GST Certificate"
              required
              value={data.documents.gstCertificate}
              onUpload={(f) => updateDoc('gstCertificate', f)}
              onRemove={() => updateDoc('gstCertificate', null)}
              error={errors['documents.gstCertificate']}
            />

            {/* 3. FSSAI License (for food sector) */}
            <UploadCard
              label={`FSSAI License Certificate${isFood ? ' (Required for Food Sector)' : ' (Food Sector Only - Optional)'}`}
              required={isFood}
              value={data.documents.fssaiCertificate}
              onUpload={(f) => updateDoc('fssaiCertificate', f)}
              onRemove={() => updateDoc('fssaiCertificate', null)}
              error={errors['documents.fssaiCertificate']}
            />
          </>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <NumberField
                label="Owner Aadhaar Number"
                required
                value={data.aadhaarNumber}
                onChange={(v) => update('aadhaarNumber', v.replace(/\D/g, '').slice(0, 12))}
                placeholder="12-digit Aadhaar"
                maxLength={12}
                inputMode="numeric"
                error={errors.aadhaarNumber}
                hint="12 digits, as printed on the card (checksum verified)."
              />
              <NumberField
                label="PAN Number (Optional)"
                value={data.panNumber}
                onChange={(v) => update('panNumber', v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))}
                placeholder="ABCDE1234F"
                maxLength={10}
                error={errors.panNumber}
              />
            </div>
            <UploadCard label="Owner ID / KYC Document (Aadhaar / PAN)" required value={data.documents.aadhaarPan} onUpload={(f) => updateDoc('aadhaarPan', f)} onRemove={() => updateDoc('aadhaarPan', null)} error={errors['documents.aadhaarPan']} />
            <UploadCard label="Business / Shop Registration Document" required value={data.documents.shopLicense} onUpload={(f) => updateDoc('shopLicense', f)} onRemove={() => updateDoc('shopLicense', null)} error={errors['documents.shopLicense']} />
            <UploadCard
              label="GST Certificate"
              required={data.shopType === 'Chain & Brand'}
              value={data.documents.gstCertificate}
              onUpload={(f) => updateDoc('gstCertificate', f)}
              onRemove={() => updateDoc('gstCertificate', null)}
              error={errors['documents.gstCertificate']}
            />
            <UploadCard label="PAN Card" value={data.documents.panCard} onUpload={(f) => updateDoc('panCard', f)} onRemove={() => updateDoc('panCard', null)} />
            <UploadCard label="Cancelled Cheque" value={data.documents.cancelledCheque} onUpload={(f) => updateDoc('cancelledCheque', f)} onRemove={() => updateDoc('cancelledCheque', null)} />
            <UploadCard label="Additional Document" value={data.documents.additionalDoc} onUpload={(f) => updateDoc('additionalDoc', f)} onRemove={() => updateDoc('additionalDoc', null)} />
          </>
        )}

        <p className="text-[11px] text-gray-400 flex items-center gap-1.5 pt-1">
          <span className="material-symbols-outlined text-[13px]">lock</span>
          Documents are stored securely and are only visible to Zeebac's verification team.
        </p>
      </div>

      {/* How you get paid — UPI ID or bank details, at least one */}
      <div className="space-y-4 pt-1 border-t border-gray-100">
        <div className="pt-4">
          <h2 className="text-[16px] font-black text-gray-900 flex items-center gap-2">
            <span className="material-symbols-outlined text-[#7c3aed] text-[20px]">account_balance_wallet</span>
            How you get paid <span className="text-rose-500">*</span>
          </h2>
          <p className="text-[12.5px] text-gray-500 mt-1">
            Customers pay your store directly when they collect an order, so we need your UPI ID to show
            them a pay-to-store QR. Give your UPI ID or your full bank details — at least one is required.
          </p>
        </div>

        {errors.payoutDetails && (
          <p className="text-[12px] font-semibold text-rose-600 flex items-center gap-1.5 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
            <span className="material-symbols-outlined text-[16px]">error</span>
            {errors.payoutDetails}
          </p>
        )}

        <UpiField
          value={data.upiId}
          onChange={(v) => update('upiId', v)}
          error={errors.upiId}
        />

        <div className="text-[11.5px] font-bold text-gray-400 uppercase tracking-wider text-center">or bank details</div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <NumberField
            label="Account Holder Name"
            value={data.bankDetails?.accountHolderName}
            onChange={(v) => update('bankDetails', { ...data.bankDetails, accountHolderName: v.replace(/[^A-Za-z\s.'-]/g, '').replace(/^\s+/, '') })}
            placeholder="As printed on the passbook"
            error={errors['bankDetails.accountHolderName']}
          />
          <NumberField
            label="Bank Name"
            value={data.bankDetails?.bankName}
            onChange={(v) => update('bankDetails', { ...data.bankDetails, bankName: v.replace(/[^A-Za-z\s.'&()-]/g, '').replace(/^\s+/, '') })}
            placeholder="State Bank of India"
            error={errors['bankDetails.bankName']}
          />
          <NumberField
            label="Account Number"
            value={data.bankDetails?.accountNumber}
            onChange={(v) => update('bankDetails', { ...data.bankDetails, accountNumber: v.replace(/\D/g, '').slice(0, 18) })}
            placeholder="123456789012"
            inputMode="numeric"
            maxLength={18}
            error={errors['bankDetails.accountNumber']}
          />
          <NumberField
            label="IFSC Code"
            value={data.bankDetails?.ifscCode}
            onChange={(v) => update('bankDetails', { ...data.bankDetails, ifscCode: v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 11) })}
            placeholder="SBIN0001234"
            maxLength={11}
            error={errors['bankDetails.ifscCode']}
          />
        </div>
      </div>
    </div>
  );
}
