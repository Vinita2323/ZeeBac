import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { VendorAPI } from '../../../services/api';
import useAuthStore from '../../../store/useAuthStore';
import { toast } from 'react-hot-toast';

export default function GSTTaxPage() {
  const navigate = useNavigate();
  const currentVendor = useAuthStore((s) => s.currentUser) || {};

  // Period Selection
  const currentDate = new Date();
  // Financial-year start year (FY 2026-27 → 2026) for both monthly and quarterly
  const [selectedYear, setSelectedYear] = useState(
    currentDate.getMonth() + 1 >= 4 ? currentDate.getFullYear() : currentDate.getFullYear() - 1
  );
  const [selectedMonth, setSelectedMonth] = useState(currentDate.getMonth() + 1); // 1-12
  const [periodType, setPeriodType] = useState('monthly'); // 'monthly' | 'quarterly'
  const [selectedQuarter, setSelectedQuarter] = useState('Q3');

  // Active Tab
  const [activeTab, setActiveTab] = useState('overview'); // 'overview' | 'purchases' | 'sales' | 'history'

  // Data State
  const [isLoading, setIsLoading] = useState(true);
  const [reportData, setReportData] = useState(null);
  const [filingHistory, setFilingHistory] = useState([]);
  const [filterSearch, setFilterSearch] = useState('');

  // Filing Modal State
  const [showFilingModal, setShowFilingModal] = useState(false);
  const [customArn, setCustomArn] = useState('');
  const [filedOn, setFiledOn] = useState('');
  const [filingType, setFilingType] = useState('COMBINED');
  const [filingMode, setFilingMode] = useState('DIRECT_PORTAL');
  const [filingNotes, setFilingNotes] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [showIssues, setShowIssues] = useState(false);
  const [isSubmittingFiling, setIsSubmittingFiling] = useState(false);
  const [filingReceipt, setFilingReceipt] = useState(null);

  // Invoice Details Modal
  const [selectedInvoice, setSelectedInvoice] = useState(null);

  // Month list
  const months = [
    { value: 1, label: 'January' },
    { value: 2, label: 'February' },
    { value: 3, label: 'March' },
    { value: 4, label: 'April' },
    { value: 5, label: 'May' },
    { value: 6, label: 'June' },
    { value: 7, label: 'July' },
    { value: 8, label: 'August' },
    { value: 9, label: 'September' },
    { value: 10, label: 'October' },
    { value: 11, label: 'November' },
    { value: 12, label: 'December' },
  ];

  const quarters = [
    { value: 'Q1', label: 'Q1 (Apr - Jun)' },
    { value: 'Q2', label: 'Q2 (Jul - Sep)' },
    { value: 'Q3', label: 'Q3 (Oct - Dec)' },
    { value: 'Q4', label: 'Q4 (Jan - Mar)' },
  ];

  // Period query: quarters take the FY start year; a month in Jan–Mar belongs to the next calendar year
  const periodParams = () =>
    periodType === 'quarterly'
      ? { quarter: selectedQuarter, year: selectedYear }
      : { month: selectedMonth, year: selectedMonth >= 4 ? selectedYear : selectedYear + 1 };

  // Fetch Report
  const fetchGSTReport = async () => {
    setIsLoading(true);
    try {
      const res = await VendorAPI.getGstReport(periodParams());
      if (res && res.success) {
        setReportData(res.data);
      } else {
        toast.error(res?.message || 'Failed to fetch GST data');
      }
    } catch (err) {
      console.error('GST Report fetch error:', err);
      toast.error(err.response?.data?.message || 'Could not calculate GST report');
    } finally {
      setIsLoading(false);
    }
  };

  // Fetch Filing History
  const fetchFilingHistory = async () => {
    try {
      const res = await VendorAPI.getGstHistory();
      if (res && res.success) {
        setFilingHistory(res.data || res.filings || []);
      }
    } catch (err) {
      console.error('Failed to load filing history:', err);
    }
  };

  useEffect(() => {
    fetchGSTReport();
  }, [selectedYear, selectedMonth, selectedQuarter, periodType]);

  useEffect(() => {
    fetchFilingHistory();
  }, []);

  const summary = reportData?.summary || {
    totalPurchasesTaxable: 0,
    totalInputGst: 0,
    totalCgstInput: 0,
    totalSgstInput: 0,
    purchaseInvoicesCount: 0,
    totalSalesTaxable: 0,
    totalOutputGst: 0,
    totalCgstOutput: 0,
    totalSgstOutput: 0,
    salesInvoicesCount: 0,
    netGstPayable: 0,
    itcCarryForward: 0,
    isTaxPayable: false,
  };

  const filingStatus = reportData?.filingStatus || { status: 'NOT_FILED' };
  const slabs = reportData?.slabs || {};
  const purchaseInvoices = reportData?.purchaseInvoices || [];
  const salesInvoices = reportData?.salesInvoices || [];

  // Filtered Lists for Search
  const filteredPurchases = useMemo(() => {
    if (!filterSearch.trim()) return purchaseInvoices;
    const q = filterSearch.toLowerCase();
    return purchaseInvoices.filter(
      (inv) =>
        (inv.invoiceNumber && inv.invoiceNumber.toLowerCase().includes(q)) ||
        (inv.sellerName && inv.sellerName.toLowerCase().includes(q)) ||
        (inv.sellerGstin && inv.sellerGstin.toLowerCase().includes(q))
    );
  }, [purchaseInvoices, filterSearch]);

  const filteredSales = useMemo(() => {
    if (!filterSearch.trim()) return salesInvoices;
    const q = filterSearch.toLowerCase();
    return salesInvoices.filter(
      (inv) =>
        (inv.invoiceNumber && inv.invoiceNumber.toLowerCase().includes(q)) ||
        (inv.customerName && inv.customerName.toLowerCase().includes(q)) ||
        (inv.source && inv.source.toLowerCase().includes(q))
    );
  }, [salesInvoices, filterSearch]);

  const issues = reportData?.issues || [];
  const errorIssues = issues.filter((i) => i.severity === 'error');
  const warningIssues = issues.filter((i) => i.severity === 'warning');
  const exportReady = reportData?.exportReady || { gstr1: false, csv: false };
  const vendorDetails = reportData?.vendorDetails || {};
  const isFiled = filingStatus.status === 'FILED';
  const fmtInr = (n) => `₹${Number(n || 0).toFixed(2)}`;
  const taxHeads = (inv) =>
    Number(inv.igst) > 0
      ? `IGST: ₹${Number(inv.igst).toFixed(2)}`
      : `CGST: ₹${Number(inv.cgst || 0).toFixed(2)} | SGST: ₹${Number(inv.sgst || 0).toFixed(2)}`;
  const rateLabel = (inv) =>
    inv.taxComplete === false ? 'Missing' : inv.gstRate !== null && inv.gstRate !== undefined
      ? `${inv.gstRate}%`
      : (inv.rates || []).map((r) => `${r.rate}%`).join(' + ') || '—';

  // "Mark as Filed": records a return already filed on the GST portal. Totals are
  // recalculated on the server — none are sent from here.
  const handleFileGST = async (e) => {
    e.preventDefault();
    if (!customArn.trim()) return toast.error('Enter the ARN shown on the GST portal');
    if (!filedOn) return toast.error('Enter the date you filed the return');
    setIsSubmittingFiling(true);
    try {
      const res = await VendorAPI.fileGst({
        ...periodParams(),
        arn: customArn.trim().toUpperCase(),
        filedOn,
        filingType,
        filingMode,
        notes: filingNotes,
      });
      if (res && res.success) {
        toast.success('Filing record saved');
        setFilingReceipt(res.data);
        setShowFilingModal(false);
        setCustomArn('');
        setFiledOn('');
        setFilingNotes('');
        fetchGSTReport();
        fetchFilingHistory();
      } else {
        toast.error(res?.message || 'Could not save filing record');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save filing record');
    } finally {
      setIsSubmittingFiling(false);
    }
  };

  const downloadFile = (content, fileName, mime) => {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  // Exports are built on the server from database records and refused while blocking issues exist
  const runExport = async (format) => {
    setIsExporting(true);
    try {
      const res = await VendorAPI.exportGst({ ...periodParams(), format });
      if (format === 'gstr1') {
        downloadFile(JSON.stringify(res.data.gstr1, null, 2), res.data.fileName, 'application/json');
        toast.success('GSTR-1 JSON downloaded. Check it in the GST offline tool before uploading.');
      } else {
        downloadFile(res.data.csv, res.data.fileName, 'text/csv;charset=utf-8');
        toast.success('GST CSV downloaded');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Export failed');
      if (err.response?.status === 422) setActiveTab('overview');
    } finally {
      setIsExporting(false);
    }
  };
  const exportGstr1Json = () => runExport('gstr1');
  const exportCsv = () => runExport('csv');

  // Print Report Handler
  // Expand the issue list first so it appears on paper, then print after re-render
  const handlePrint = () => {
    setShowIssues(true);
    setTimeout(() => window.print(), 50);
  };

  const fyStartNow = currentDate.getMonth() + 1 >= 4 ? currentDate.getFullYear() : currentDate.getFullYear() - 1;
  const fmtDay = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
  const netPayable = summary.netGstPayable > 0;
  const slabRates = ['0', '5', '12', '18', '28', '40'].filter(
    (r) => r !== '40' || (slabs['40'] && (slabs['40'].outputGst || slabs['40'].inputGst))
  );
  const tabs = [
    { id: 'overview', label: 'Summary' },
    { id: 'sales', label: 'Sales', count: salesInvoices.length },
    { id: 'purchases', label: 'Purchases (ITC)', count: purchaseInvoices.length },
    { id: 'history', label: 'Filing records', count: filingHistory.length },
  ];
  const card = 'bg-white rounded-xl border border-slate-200';
  const th = 'py-2.5 px-4 font-medium';
  const btnSecondary =
    'h-9 px-3 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1.5';

  // Plain function (not a component) so the input keeps focus while typing
  const searchBox = (placeholder) => (
    <div className="relative max-w-sm w-full print:hidden">
      <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">search</span>
      <input
        type="text"
        placeholder={placeholder}
        value={filterSearch}
        onChange={(e) => setFilterSearch(e.target.value)}
        className="w-full h-9 pl-8 pr-3 text-xs rounded-lg bg-white border border-slate-200 outline-none focus:border-slate-400"
      />
    </div>
  );

  const EmptyState = ({ title, text }) => (
    <div className={`${card} py-12 px-6 text-center`}>
      <p className="font-semibold text-slate-700 text-sm">{title}</p>
      <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">{text}</p>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 pb-20 text-slate-800 gst-print-page print:min-h-0 print:bg-white print:pb-0">
      {/* ─── Header ─── */}
      <header className="bg-white border-b border-slate-200">
        <div className="px-4 sm:px-6 py-3 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => navigate('/vendor')}
              className="print:hidden w-9 h-9 shrink-0 rounded-lg hover:bg-slate-100 flex items-center justify-center text-slate-600 cursor-pointer"
              title="Back to dashboard"
            >
              <span className="material-symbols-outlined text-[20px]">arrow_back</span>
            </button>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-slate-900 leading-tight">GST Reports</h1>
              <p className="text-xs text-slate-500 truncate">
                {vendorDetails.storeName || currentVendor?.storeName || 'My Store'}
                <span className="mx-1.5 text-slate-300">·</span>
                GSTIN{' '}
                <span className={`font-mono ${vendorDetails.gstinStatus === 'VALID' ? 'text-slate-700' : 'text-red-600'}`}>
                  {vendorDetails.gstin || 'not set'}
                  {vendorDetails.gstinStatus === 'INVALID' ? ' (invalid)' : ''}
                </span>
                {vendorDetails.state && (
                  <>
                    <span className="mx-1.5 text-slate-300">·</span>
                    {vendorDetails.state}
                  </>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap print:hidden">
            <button onClick={fetchGSTReport} disabled={isLoading} className={btnSecondary} title="Recalculate">
              <span className={`material-symbols-outlined text-[16px] ${isLoading ? 'animate-spin' : ''}`}>refresh</span>
            </button>
            <button onClick={handlePrint} className={`${btnSecondary} hidden sm:inline-flex`} title="Print">
              <span className="material-symbols-outlined text-[16px]">print</span>
            </button>
            <button
              onClick={exportCsv}
              disabled={isExporting || !exportReady.csv}
              className={btnSecondary}
              title={exportReady.csv ? 'Invoice-level CSV for your accountant' : 'Resolve the issues below to export'}
            >
              <span className="material-symbols-outlined text-[16px]">download</span>
              CSV
            </button>
            <button
              onClick={exportGstr1Json}
              disabled={isExporting || !exportReady.gstr1}
              className={btnSecondary}
              title={exportReady.gstr1 ? 'GSTR-1 JSON for the GST offline tool' : 'Resolve the issues below to export'}
            >
              <span className="material-symbols-outlined text-[16px]">download</span>
              GSTR-1
            </button>
            {isFiled ? (
              <button
                onClick={() => setFilingReceipt(filingStatus)}
                className="h-9 px-3.5 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-black cursor-pointer"
              >
                View filing record
              </button>
            ) : (
              <button
                onClick={() => setShowFilingModal(true)}
                className="h-9 px-3.5 rounded-lg bg-purple-700 text-white text-xs font-semibold hover:bg-purple-800 cursor-pointer"
              >
                Mark as filed
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="px-4 sm:px-6 py-5 space-y-5">
        {/* ─── Period & status ─── */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <p className="hidden print:block text-sm font-semibold text-slate-900">
            {reportData?.periodName} · FY {reportData?.financialYear}
          </p>
          <div className="flex items-center gap-2 flex-wrap print:hidden">
            <div className="inline-flex h-9 rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-medium">
              {['monthly', 'quarterly'].map((t) => (
                <button
                  key={t}
                  onClick={() => setPeriodType(t)}
                  className={`px-3 rounded-md capitalize cursor-pointer ${periodType === t ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  {t}
                </button>
              ))}
            </div>
            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(parseInt(e.target.value, 10))}
              className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 outline-none focus:border-slate-400 cursor-pointer"
            >
              {[0, 1, 2, 3].map((back) => (
                <option key={back} value={fyStartNow - back}>
                  FY {fyStartNow - back}-{String(fyStartNow - back + 1).slice(-2)}
                </option>
              ))}
            </select>
            {periodType === 'monthly' ? (
              <select
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(parseInt(e.target.value, 10))}
                className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 outline-none focus:border-slate-400 cursor-pointer"
              >
                {/* Financial-year order: April → March */}
                {[...months.slice(3), ...months.slice(0, 3)].map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            ) : (
              <select
                value={selectedQuarter}
                onChange={(e) => setSelectedQuarter(e.target.value)}
                className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 outline-none focus:border-slate-400 cursor-pointer"
              >
                {quarters.map((q) => (
                  <option key={q.value} value={q.value}>
                    {q.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          <p className="text-xs text-slate-500 flex items-center gap-1.5">
            <span className={`w-1.5 h-1.5 rounded-full ${isFiled ? (filingStatus.isLegacyAutoRecord ? 'bg-amber-500' : 'bg-emerald-500') : 'bg-slate-300'}`} />
            {isFiled
              ? filingStatus.isLegacyAutoRecord
                ? 'Legacy record (unverified ARN)'
                : `Marked as filed · ARN ${filingStatus.arn}`
              : 'Not marked as filed'}
          </p>
        </div>

        {/* ─── Summary figures ─── */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className={`${card} p-4`}>
            <p className="text-xs text-slate-500">Output GST (sales)</p>
            <p className="text-2xl font-semibold text-slate-900 mt-1">{fmtInr(summary.totalOutputGst)}</p>
            <p className="text-[11px] text-slate-500 mt-2">
              On taxable sales of {fmtInr(summary.totalSalesTaxable)} · {summary.salesInvoicesCount} bills
            </p>
          </div>
          <div className={`${card} p-4`}>
            <p className="text-xs text-slate-500">Input Tax Credit (purchases)</p>
            <p className="text-2xl font-semibold text-slate-900 mt-1">{fmtInr(summary.totalInputGst)}</p>
            <p className="text-[11px] text-slate-500 mt-2">
              On taxable purchases of {fmtInr(summary.totalPurchasesTaxable)} · {summary.purchaseInvoicesCount} invoices
            </p>
          </div>
          <div className={`${card} p-4 ${netPayable ? 'border-l-4 border-l-amber-500' : 'border-l-4 border-l-emerald-500'}`}>
            <p className="text-xs text-slate-500">{netPayable ? 'Net GST payable' : 'ITC carried forward'}</p>
            <p className={`text-2xl font-semibold mt-1 ${netPayable ? 'text-amber-700' : 'text-emerald-700'}`}>
              {fmtInr(netPayable ? summary.netGstPayable : summary.itcCarryForward)}
            </p>
            <p className="text-[11px] text-slate-500 mt-2">Output GST − Input Tax Credit</p>
          </div>
        </div>

        {/* ─── Issues ─── */}
        {issues.length > 0 && (
          <div className={`${card} ${errorIssues.length ? 'border-red-200' : 'border-amber-200'}`}>
            <button
              onClick={() => setShowIssues((v) => !v)}
              className="w-full px-4 py-3 flex items-center justify-between text-left cursor-pointer"
            >
              <span className="flex items-center gap-2 text-sm">
                <span className={`material-symbols-outlined text-[18px] ${errorIssues.length ? 'text-red-600' : 'text-amber-600'}`}>
                  {errorIssues.length ? 'error' : 'warning'}
                </span>
                <span className="font-medium text-slate-800">
                  {errorIssues.length > 0 && `${errorIssues.length} ${errorIssues.length > 1 ? 'issues' : 'issue'} to resolve`}
                  {errorIssues.length > 0 && warningIssues.length > 0 && ', '}
                  {warningIssues.length > 0 && `${warningIssues.length} ${warningIssues.length > 1 ? 'warnings' : 'warning'}`}
                </span>
                {errorIssues.length > 0 && (
                  <span className="hidden sm:inline text-xs text-slate-500">· exports are disabled until resolved</span>
                )}
              </span>
              <span className="material-symbols-outlined text-[20px] text-slate-400 print:hidden">{showIssues ? 'expand_less' : 'expand_more'}</span>
            </button>
            {showIssues && (
              <div className="border-t border-slate-100 px-4 py-3 space-y-3 max-h-72 overflow-y-auto print:max-h-none print:overflow-visible">
                {errorIssues.length > 0 && (
                  <p className="text-xs text-slate-500">
                    Bills with missing tax information are left out of the totals — GST rates are never guessed.
                  </p>
                )}
                <ul className="space-y-1.5 text-xs">
                  {[...errorIssues, ...warningIssues].map((i, idx) => (
                    <li key={idx} className="flex gap-2">
                      <span className={`mt-1.5 w-1.5 h-1.5 shrink-0 rounded-full ${i.severity === 'error' ? 'bg-red-500' : 'bg-amber-500'}`} />
                      <span className="text-slate-700">{i.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* ─── Tabs ─── */}
        <div className="border-b border-slate-200 flex gap-6 overflow-x-auto scroll-hide print:hidden">
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setActiveTab(t.id);
                setFilterSearch('');
              }}
              className={`pb-2.5 -mb-px text-sm whitespace-nowrap border-b-2 cursor-pointer ${
                activeTab === t.id ? 'border-slate-900 text-slate-900 font-semibold' : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              {t.label}
              {t.count !== undefined && <span className="ml-1.5 text-slate-400 font-normal">{t.count}</span>}
            </button>
          ))}
        </div>

        {/* ─── Summary tab: rate-wise breakdown ─── */}
        {activeTab === 'overview' && (
          <div className={`${card} overflow-hidden`}>
            <div className="px-4 py-3 border-b border-slate-100">
              <h2 className="text-sm font-semibold text-slate-900">Rate-wise breakdown</h2>
              <p className="text-xs text-slate-500 mt-0.5">Taxable value and GST by rate for {reportData?.periodName || 'this period'}</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-500 border-b border-slate-100 bg-slate-50/60">
                  <tr>
                    <th className={th}>Rate</th>
                    <th className={`${th} text-right`}>Sales taxable</th>
                    <th className={`${th} text-right`}>Output GST</th>
                    <th className={`${th} text-right`}>Purchases taxable</th>
                    <th className={`${th} text-right`}>Input credit</th>
                    <th className={`${th} text-right`}>Net</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {slabRates.map((rate) => {
                    const item = slabs[rate] || { purchaseTaxable: 0, inputGst: 0, salesTaxable: 0, outputGst: 0, netGst: 0 };
                    return (
                      <tr key={rate}>
                        <td className="py-2.5 px-4 font-medium text-slate-900">{rate}%</td>
                        <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(item.salesTaxable)}</td>
                        <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(item.outputGst)}</td>
                        <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(item.purchaseTaxable)}</td>
                        <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(item.inputGst)}</td>
                        <td className={`py-2.5 px-4 text-right tabular-nums ${item.netGst > 0 ? 'text-amber-700' : item.netGst < 0 ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {fmtInr(item.netGst)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="border-t border-slate-200 font-semibold text-slate-900">
                  <tr>
                    <td className="py-2.5 px-4">Total</td>
                    <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(summary.totalSalesTaxable)}</td>
                    <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(summary.totalOutputGst)}</td>
                    <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(summary.totalPurchasesTaxable)}</td>
                    <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(summary.totalInputGst)}</td>
                    <td className={`py-2.5 px-4 text-right tabular-nums ${netPayable ? 'text-amber-700' : 'text-emerald-700'}`}>
                      {fmtInr(summary.totalOutputGst - summary.totalInputGst)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-100 grid grid-cols-2 sm:grid-cols-3 gap-y-2 text-xs text-slate-600">
              <span>Output IGST {fmtInr(summary.totalIgstOutput)}</span>
              <span>Output CGST {fmtInr(summary.totalCgstOutput)}</span>
              <span>Output SGST {fmtInr(summary.totalSgstOutput)}</span>
              <span>Input IGST {fmtInr(summary.totalIgstInput)}</span>
              <span>Input CGST {fmtInr(summary.totalCgstInput)}</span>
              <span>Input SGST {fmtInr(summary.totalSgstInput)}</span>
            </div>
          </div>
        )}

        {/* ─── Sales tab ─── */}
        {activeTab === 'sales' && (
          <div className="space-y-3">
            {searchBox('Search bill number, customer or source')}
            {filteredSales.length === 0 ? (
              <EmptyState title="No sales in this period" text="Delivered app orders and counter bills appear here." />
            ) : (
              <div className={`${card} overflow-hidden`}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500 border-b border-slate-100 bg-slate-50/60">
                      <tr>
                        <th className={th}>Bill</th>
                        <th className={th}>Date</th>
                        <th className={th}>Customer</th>
                        <th className={th}>Rate</th>
                        <th className={`${th} text-right`}>Taxable</th>
                        <th className={`${th} text-right`}>GST</th>
                        <th className={`${th} text-right`}>Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredSales.map((inv) => (
                        <tr key={inv.id || inv.invoiceNumber} className={inv.taxComplete === false ? 'bg-red-50/40' : ''}>
                          <td className="py-2.5 px-4">
                            <p className="font-mono text-slate-900">{inv.invoiceNumber}</p>
                            <p className="text-[11px] text-slate-500">{inv.source}{inv.category === 'B2B' ? ' · B2B' : ''}</p>
                          </td>
                          <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">{fmtDay(inv.date)}</td>
                          <td className="py-2.5 px-4 text-slate-700">{inv.customerName}</td>
                          <td className="py-2.5 px-4 text-slate-700">{rateLabel(inv)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(inv.taxableAmount)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums">
                            {inv.taxComplete === false ? (
                              <span className="text-red-600">Missing</span>
                            ) : (
                              <>
                                <span className="text-slate-900">{fmtInr(inv.gstAmount)}</span>
                                <p className="text-[10px] text-slate-400">{taxHeads(inv)}</p>
                              </>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-right tabular-nums text-slate-900">{fmtInr(inv.totalAmount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ─── Purchases tab ─── */}
        {activeTab === 'purchases' && (
          <div className="space-y-3">
            {searchBox('Search supplier, invoice number or GSTIN')}
            {filteredPurchases.length === 0 ? (
              <EmptyState title="No purchase invoices in this period" text="B2B invoices from your suppliers appear here with their claimable input tax credit." />
            ) : (
              <div className={`${card} overflow-hidden`}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500 border-b border-slate-100 bg-slate-50/60">
                      <tr>
                        <th className={th}>Invoice</th>
                        <th className={th}>Date</th>
                        <th className={th}>Supplier</th>
                        <th className={th}>Rate</th>
                        <th className={`${th} text-right`}>Taxable</th>
                        <th className={`${th} text-right`}>GST</th>
                        <th className={`${th} text-right`}>Total</th>
                        <th className={th}>ITC</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredPurchases.map((inv) => (
                        <tr key={inv.id || inv.invoiceNumber}>
                          <td className="py-2.5 px-4 font-mono text-slate-900">{inv.invoiceNumber}</td>
                          <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">{fmtDay(inv.date)}</td>
                          <td className="py-2.5 px-4">
                            <p className="text-slate-900">{inv.sellerName}</p>
                            <p className={`text-[11px] font-mono ${inv.sellerGstinStatus === 'VALID' ? 'text-slate-500' : 'text-red-600'}`}>
                              {inv.sellerGstin || 'GSTIN not provided'}
                              {inv.sellerGstinStatus === 'INVALID' ? ' (invalid)' : ''}
                            </p>
                          </td>
                          <td className="py-2.5 px-4 text-slate-700">{rateLabel(inv)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(inv.taxableAmount)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums">
                            <span className="text-slate-900">{fmtInr(inv.gstAmount)}</span>
                            <p className="text-[10px] text-slate-400">{taxHeads(inv)}</p>
                          </td>
                          <td className="py-2.5 px-4 text-right tabular-nums text-slate-900">{fmtInr(inv.totalAmount)}</td>
                          <td className="py-2.5 px-4 whitespace-nowrap">
                            {inv.itcEligible ? (
                              <span className="text-emerald-700">Eligible</span>
                            ) : (
                              <span className="text-red-600" title={inv.itcNote || 'Tax information missing'}>
                                Not eligible
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ─── Filing records tab ─── */}
        {activeTab === 'history' && (
          <div className="space-y-3">
            <p className="text-xs text-slate-500">
              Records of returns you filed on the{' '}
              <a href="https://services.gst.gov.in/services/login" target="_blank" rel="noreferrer" className="text-purple-700 hover:underline">
                GST portal
              </a>
              . ZeeBac does not submit returns to the government.
            </p>
            {filingHistory.length === 0 ? (
              <EmptyState
                title="No filing records yet"
                text="After filing on the GST portal, use Mark as filed with the portal ARN to keep a record here."
              />
            ) : (
              <div className={`${card} overflow-hidden`}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500 border-b border-slate-100 bg-slate-50/60">
                      <tr>
                        <th className={th}>Period</th>
                        <th className={th}>Portal ARN</th>
                        <th className={th}>Filed on</th>
                        <th className={`${th} text-right`}>Output GST</th>
                        <th className={`${th} text-right`}>Input credit</th>
                        <th className={`${th} text-right`}>Net</th>
                        <th className={th} />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filingHistory.map((item) => (
                        <tr key={item._id || item.arn}>
                          <td className="py-2.5 px-4 text-slate-900">{item.periodName || item.period}</td>
                          <td className="py-2.5 px-4">
                            <span className="font-mono text-slate-800">{item.arn || '—'}</span>
                            {item.isLegacyAutoRecord && (
                              <p className="text-[11px] text-amber-700" title="Generated by an earlier version of ZeeBac, not by the GST portal">
                                Legacy record · not a portal ARN
                              </p>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">{fmtDay(item.filedAt)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(item.totalOutputGst)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums">{fmtInr(item.totalInputGst)}</td>
                          <td className="py-2.5 px-4 text-right tabular-nums text-slate-900">
                            {item.netGstPayable > 0 ? fmtInr(item.netGstPayable) : `${fmtInr(item.itcCarryForward)} CF`}
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            <button onClick={() => setFilingReceipt(item)} className="text-purple-700 hover:underline cursor-pointer">
                              View
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      {/* ─── MODAL: MARK AS FILED ─── */}
      {showFilingModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-slate-100 animate-in fade-in zoom-in-95 duration-200 max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <div className="w-9 h-9 rounded-xl bg-purple-100 text-purple-800 flex items-center justify-center">
                  <span className="material-symbols-outlined text-[20px]">task_alt</span>
                </div>
                <div>
                  <h3 className="font-display font-black text-base text-slate-900">Mark as Filed</h3>
                  <p className="text-xs text-slate-400">Period: {reportData?.periodName || '—'}</p>
                </div>
              </div>
              <button
                onClick={() => setShowFilingModal(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <div className="mt-4 p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[12px] text-amber-900 flex gap-2">
              <span className="material-symbols-outlined text-[18px] text-amber-600">info</span>
              <span>
                This only <strong>saves a record</strong> of a return you have already filed on the GST portal
                (gst.gov.in). ZeeBac does <strong>not</strong> submit returns to the government.
              </span>
            </div>

            <form onSubmit={handleFileGST} className="mt-4 space-y-4">
              <div className="bg-slate-50 rounded-2xl p-4 border border-slate-200/80 space-y-2 text-xs">
                <p className="text-[10px] uppercase tracking-wider font-bold text-slate-400">ZeeBac calculation (saved with the record)</p>
                <div className="flex justify-between">
                  <span className="text-slate-500">Sales taxable value:</span>
                  <span className="font-bold text-slate-800">{fmtInr(summary.totalSalesTaxable)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Output GST:</span>
                  <span className="font-bold text-purple-700">{fmtInr(summary.totalOutputGst)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Input Tax Credit:</span>
                  <span className="font-bold text-indigo-700">{fmtInr(summary.totalInputGst)}</span>
                </div>
                <div className="flex justify-between pt-2 border-t border-slate-200 font-bold text-sm">
                  <span className="text-slate-800">Net:</span>
                  <span className={summary.netGstPayable > 0 ? 'text-amber-800' : 'text-emerald-800'}>
                    {summary.netGstPayable > 0 ? `${fmtInr(summary.netGstPayable)} payable` : `${fmtInr(summary.itcCarryForward)} ITC surplus`}
                  </span>
                </div>
                {errorIssues.length > 0 && (
                  <p className="text-[11px] text-red-700 pt-1">
                    {errorIssues.length} {errorIssues.length > 1 ? 'documents have' : 'document has'} missing tax information and {errorIssues.length > 1 ? 'are' : 'is'} not in these totals.
                  </p>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">GST portal ARN *</label>
                <input
                  type="text"
                  required
                  maxLength={15}
                  placeholder="e.g. AA091126XXXXXXX"
                  value={customArn}
                  onChange={(e) => setCustomArn(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 text-xs rounded-xl bg-white border border-slate-200 outline-none focus:border-purple-500 font-mono"
                />
                <p className="text-[10px] text-slate-400 mt-1">The 15-character ARN shown on the GST portal after filing.</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Filed on *</label>
                  <input
                    type="date"
                    required
                    value={filedOn}
                    max={new Date().toISOString().slice(0, 10)}
                    onChange={(e) => setFiledOn(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-xl bg-white border border-slate-200 outline-none focus:border-purple-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Return</label>
                  <select
                    value={filingType}
                    onChange={(e) => setFilingType(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-xl bg-white border border-slate-200 outline-none focus:border-purple-500"
                  >
                    <option value="COMBINED">GSTR-1 + GSTR-3B</option>
                    <option value="GSTR_1">GSTR-1</option>
                    <option value="GSTR_3B">GSTR-3B</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Filed by</label>
                  <select
                    value={filingMode}
                    onChange={(e) => setFilingMode(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-xl bg-white border border-slate-200 outline-none focus:border-purple-500"
                  >
                    <option value="DIRECT_PORTAL">Me, on the portal</option>
                    <option value="CA_ASSISTED">My CA</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Notes</label>
                <input
                  type="text"
                  maxLength={500}
                  placeholder="e.g. Filed by CA Sharma & Associates"
                  value={filingNotes}
                  onChange={(e) => setFilingNotes(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-xl bg-white border border-slate-200 outline-none focus:border-purple-500"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowFilingModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-all cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingFiling}
                  className="px-5 py-2 rounded-xl bg-purple-700 hover:bg-purple-800 text-white text-xs font-bold shadow-md transition-all active:scale-95 cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[16px]">{isSubmittingFiling ? 'progress_activity' : 'save'}</span>
                  <span>{isSubmittingFiling ? 'Saving...' : 'Save Filing Record'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─── MODAL: FILING RECEIPT ─── */}
      {filingReceipt && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-100 animate-in fade-in zoom-in-95 duration-200 max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain">
            <div className="text-center">
              <div className="w-14 h-14 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-3 shadow-inner">
                <span className="material-symbols-outlined text-[32px]">verified</span>
              </div>
              <h3 className="font-display font-black text-lg text-slate-900">Filing Record</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Saved in ZeeBac. This is not a government acknowledgement.
              </p>
              {filingReceipt.isLegacyAutoRecord && (
                <p className="mt-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                  Legacy record: this ARN was generated by an earlier version of ZeeBac and is not a GST portal ARN.
                </p>
              )}
            </div>

            <div className="mt-4 bg-slate-50 rounded-2xl p-4 border border-slate-200/80 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-400">Portal ARN:</span>
                <span className="font-mono font-bold text-slate-900">{filingReceipt.arn}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Filed on (portal):</span>
                <span className="text-slate-800">{filingReceipt.filedAt ? new Date(filingReceipt.filedAt).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : '—'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Filing Period:</span>
                <span className="font-bold text-slate-800">{filingReceipt.periodName || filingReceipt.period}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">GSTIN:</span>
                <span className="font-mono font-bold text-purple-800">
                  {filingReceipt.gstin || vendorDetails.gstin || '—'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Net GST (ZeeBac calculation):</span>
                <span className="font-bold text-slate-900">
                  ₹{filingReceipt.netGstPayable ? Number(filingReceipt.netGstPayable || 0).toFixed(2) : '0.00'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">ITC Carried Forward:</span>
                <span className="font-bold text-emerald-700">
                  ₹{filingReceipt.itcCarryForward ? Number(filingReceipt.itcCarryForward || 0).toFixed(2) : '0.00'}
                </span>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                onClick={() => setFilingReceipt(null)}
                className="px-4 py-2 rounded-xl bg-purple-700 hover:bg-purple-800 text-white text-xs font-bold transition-all cursor-pointer w-full"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
