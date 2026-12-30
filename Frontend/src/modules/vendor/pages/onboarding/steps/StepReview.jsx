import { API_BASE_URL } from '../../../../../services/api';
import { isFoodSector, isManufacturerOrWholesaler } from '../../../../../utils/vendorSectorUtils';

function SectionCard({ title, icon, onEdit, children }) {
  return (
    <div className="bg-white/70 rounded-2xl border border-white/60 p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-[13px] font-black text-gray-700 uppercase tracking-wider flex items-center gap-1.5">
          <span className="material-symbols-outlined text-[#7c3aed] text-[16px]">{icon}</span>
          {title}
        </h3>
        <button type="button" onClick={onEdit} className="text-[12px] font-bold text-[#7c3aed] hover:underline cursor-pointer flex items-center gap-0.5">
          <span className="material-symbols-outlined text-[14px]">edit</span> Edit
        </button>
      </div>
      <div className="space-y-1.5 text-[13.5px]">{children}</div>
    </div>
  );
}

function Row({ label, value }) {
  return (
    <div className="flex justify-between gap-3 text-[13px] sm:text-[13.5px]">
      <span className="text-gray-500 shrink-0">{label}</span>
      <span className="font-bold text-gray-900 text-right min-w-0 flex-1 break-words">{value || <span className="text-gray-300">—</span>}</span>
    </div>
  );
}

const docLabel = (v) => {
  if (!v) return null;
  if (v instanceof File) return v.name;
  return v.fileName || 'Uploaded';
};

export default function StepReview({ data, account, onEdit, onSubmit, isSubmitting, confirmChecked, setConfirmChecked }) {
  const docs = data.documents;
  const isB2B = isManufacturerOrWholesaler(data.businessType);
  const isFood = isFoodSector(data.category, data.subCategory);

  return (
    <div className="w-full box-border bg-white/85 backdrop-blur-xl border border-white/90 rounded-3xl p-4 sm:p-7 shadow-xl flex flex-col gap-4">
      <div>
        <div className="w-14 h-14 rounded-2xl bg-[#7c3aed]/10 flex items-center justify-center mb-4">
          <span className="material-symbols-outlined text-[#7c3aed] text-[28px]">fact_check</span>
        </div>
        <h1 className="text-[22px] sm:text-[24px] font-black tracking-tight text-gray-900 leading-tight mb-1">Review & Submit</h1>
        <p className="text-[13px] sm:text-[13.5px] text-gray-500">Check everything carefully before sending it to our team.</p>
      </div>

      <SectionCard title="Account" icon="person" onEdit={() => onEdit(1)}>
        <Row label="Name" value={account?.ownerName} />
        <Row label="Mobile" value={account?.phone} />
        <Row label="Email" value={account?.email} />
      </SectionCard>

      <SectionCard title="Business" icon="storefront" onEdit={() => onEdit(2)}>
        <Row label={isB2B ? 'Company / Enterprise Name' : 'Business Name'} value={data.storeName} />
        <Row label="Trade Type" value={data.businessType} />
        {data.businessType === 'Retailer' && (
          <Row
            label="Retailer Subtype"
            value={(data.retailerSubtype === 'chain_brand' || data.shopType === 'Chain & Brand') ? 'Chain Brand' : 'Independent Store'}
          />
        )}
        <Row label="Category" value={data.category} />
        {data.subCategory && <Row label="Sub-category" value={data.subCategory} />}
        {data.gstNumber && <Row label="GST Number" value={data.gstNumber} />}
        {data.fssaiNumber && <Row label="FSSAI Number" value={data.fssaiNumber} />}
        {data.fssaiNumber && data.fssaiExpiry && <Row label="FSSAI Expiry" value={data.fssaiExpiry} />}
        {isB2B && data.udyamNumber && <Row label="Udyam Number" value={data.udyamNumber} />}
        {data.aadhaarNumber && <Row label="Owner Aadhaar" value={`XXXX XXXX ${String(data.aadhaarNumber).slice(-4)}`} />}
        {data.panNumber && <Row label="PAN Number" value={data.panNumber} />}
        <Row label="Contact Number" value={data.businessContactNumber} />
        <Row label="Business Email" value={data.businessEmail} />
      </SectionCard>

      <SectionCard title="Location" icon="location_on" onEdit={() => onEdit(2)}>
        <Row label="Address" value={data.address.fullAddress} />
        <Row label="City" value={data.address.city} />
        <Row label="State" value={data.address.state} />
        <Row label="Pincode" value={data.address.pincode} />
        <Row label="Map Pin" value={data.lat && data.lng ? `${data.lat.toFixed(5)}, ${data.lng.toFixed(5)}` : null} />
      </SectionCard>

      <SectionCard title="Payment Details" icon="account_balance_wallet" onEdit={() => onEdit(3)}>
        <Row label="UPI ID" value={data.upiId || null} />
        <Row label="Account Holder" value={data.bankDetails?.accountHolderName || null} />
        <Row label="Bank" value={data.bankDetails?.bankName || null} />
        <Row
          label="Account Number"
          value={data.bankDetails?.accountNumber ? `XXXX${String(data.bankDetails.accountNumber).slice(-4)}` : null}
        />
        <Row label="IFSC" value={data.bankDetails?.ifscCode || null} />
      </SectionCard>

      <SectionCard title={isB2B ? "Enterprise Profile" : "Store"} icon="photo_library" onEdit={() => onEdit(3)}>
        <Row label={isB2B ? "Company Logo" : "Logo"} value={data.storeLogo ? '✓ Uploaded' : (isB2B ? 'Optional' : null)} />
        {!isB2B && (
          <>
            <Row label="Cover Image" value={data.storeCoverImage ? '✓ Uploaded' : null} />
            <Row label="Gallery" value={data.storeImages?.length ? `${data.storeImages.length} photo(s)` : null} />
            <Row label="Hours" value={data.businessHours?.openingTime ? `${data.businessHours.openingTime} – ${data.businessHours.closingTime}` : null} />
            <Row label="Working Days" value={data.businessHours?.workingDays?.join(', ')} />
          </>
        )}
      </SectionCard>

      <SectionCard title="Documents" icon="folder" onEdit={() => onEdit(3)}>
        {isB2B ? (
          <>
            <Row label="Trademark / Udyam Certificate" value={(docLabel(docs.udyamCertificate) || docLabel(docs.trademarkCertificate)) ? `✓ ${docLabel(docs.udyamCertificate) || docLabel(docs.trademarkCertificate)}` : null} />
            <Row label="GST Certificate" value={docLabel(docs.gstCertificate) ? `✓ ${docLabel(docs.gstCertificate)}` : null} />
            <Row label="FSSAI License" value={docLabel(docs.fssaiCertificate) ? `✓ ${docLabel(docs.fssaiCertificate)}` : (isFood ? 'Required for Food Sector' : 'Not provided')} />
          </>
        ) : (
          <>
            <Row label="Owner ID / KYC" value={docLabel(docs.aadhaarPan) ? `✓ ${docLabel(docs.aadhaarPan)}` : null} />
            <Row label="Shop Registration" value={docLabel(docs.shopLicense) ? `✓ ${docLabel(docs.shopLicense)}` : null} />
            <Row label="GST Certificate" value={docLabel(docs.gstCertificate) ? `✓ ${docLabel(docs.gstCertificate)}` : (data.shopType === 'Chain & Brand' ? null : 'Not provided')} />
            <Row label="PAN Card" value={docLabel(docs.panCard) ? `✓ ${docLabel(docs.panCard)}` : 'Not provided'} />
            <Row label="Cancelled Cheque" value={docLabel(docs.cancelledCheque) ? `✓ ${docLabel(docs.cancelledCheque)}` : 'Not provided'} />
          </>
        )}
      </SectionCard>

      <label className="flex items-start gap-2.5 p-3 rounded-xl bg-[#7c3aed]/5 cursor-pointer">
        <input type="checkbox" checked={confirmChecked} onChange={(e) => setConfirmChecked(e.target.checked)} className="mt-0.5 w-4 h-4 accent-[#7c3aed] cursor-pointer" />
        <span className="text-[12.5px] text-gray-600 leading-snug">
          Please review your information carefully. Once submitted, your application will be sent to the Zeebac admin team for verification.
        </span>
      </label>

      <button
        onClick={onSubmit}
        disabled={!confirmChecked || isSubmitting}
        className={`w-full h-13 rounded-xl font-bold text-[16px] shadow-lg flex items-center justify-center gap-2 transition-all ${
          confirmChecked && !isSubmitting ? 'btn-primary-gradient text-white active:scale-[0.98] cursor-pointer' : 'bg-gray-200 text-gray-400 cursor-not-allowed'
        }`}
      >
        {isSubmitting ? <span className="w-5 h-5 border-2 border-white/70 border-t-transparent rounded-full animate-spin" /> : <>Submit Application <span className="material-symbols-outlined text-[18px]">send</span></>}
      </button>
    </div>
  );
}
