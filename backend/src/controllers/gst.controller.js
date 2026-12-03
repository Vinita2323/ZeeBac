import Vendor from '../models/Vendor.js';
import GstFiling from '../models/GstFiling.js';
import logger from '../utils/logger.js';
import { validateArn, validateGstin, r2 } from '../utils/gst.util.js';
import {
  resolveGstPeriod, buildGstReport, buildGstr1Json, buildGstCsv, overlappingFilingFilter,
} from '../utils/gstReport.util.js';

// req.vendor is only set by the requireRole fallback path; load it when missing
const resolveRequestVendor = async (req) => req.vendor || (req.user?.id ? Vendor.findById(req.user.id).lean() : null);

const IST_OFFSET_MS = 330 * 60 * 1000;

const filingView = (f) => (f ? {
  status: f.status,
  arn: f.arn,
  filedAt: f.filedAt,
  filingType: f.filingType,
  filingMode: f.filingMode,
  period: f.period,
  periodName: f.periodName,
  notes: f.notes,
  recordedAt: f.createdAt,
  // Legacy records carry an ARN ZeeBac made up — never a real portal filing
  isLegacyAutoRecord: f.filingMode === 'ZEEBAC_AUTO',
} : null);

const stripInternal = ({ _period, ...rest }) => rest;

// ─────────────────────────────────────────────────────────────
// GET /vendor/gst-report?month=&year=  |  ?quarter=Q1..Q4&year=<FY start year>
// ─────────────────────────────────────────────────────────────
export const getVendorGSTReport = async (req, res) => {
  try {
    const vendor = await resolveRequestVendor(req);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const period = resolveGstPeriod(req.query || {});
    if (!period) return res.status(400).json({ success: false, message: 'Invalid month, quarter or year' });

    const report = await buildGstReport(vendor, period);
    const overlapping = await GstFiling.findOne(overlappingFilingFilter(vendor._id, period)).lean();

    return res.status(200).json({
      success: true,
      data: {
        ...stripInternal(report),
        filingStatus: overlapping ? filingView(overlapping) : { status: 'NOT_FILED' },
      },
    });
  } catch (error) {
    logger.error(`[getVendorGSTReport] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to calculate GST report' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /vendor/gst-export?format=gstr1|csv&month=&year=|&quarter=
// Built on the server from database records; refused while blocking issues exist.
// ─────────────────────────────────────────────────────────────
export const exportVendorGST = async (req, res) => {
  try {
    const vendor = await resolveRequestVendor(req);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const format = String(req.query?.format || '').toLowerCase();
    if (!['gstr1', 'csv'].includes(format)) {
      return res.status(400).json({ success: false, message: 'format must be gstr1 or csv' });
    }
    const period = resolveGstPeriod(req.query || {});
    if (!period) return res.status(400).json({ success: false, message: 'Invalid month, quarter or year' });

    const report = await buildGstReport(vendor, period);
    if (!report.exportReady[format]) {
      const blocking = report.issues.filter((i) => i.severity === 'error'
        && (format === 'gstr1' || !i.code.startsWith('VENDOR_GSTIN_')));
      return res.status(422).json({
        success: false,
        code: 'EXPORT_BLOCKED',
        message: `Fix ${blocking.length} issue(s) before exporting: ${blocking[0]?.message || ''}`,
        data: { issues: blocking },
      });
    }

    if (format === 'gstr1') {
      return res.status(200).json({
        success: true,
        data: {
          fileName: `GSTR1_${report.vendorDetails.gstin}_${period.fp}.json`,
          gstr1: buildGstr1Json(report),
          warnings: report.issues.filter((i) => i.severity === 'warning'),
        },
      });
    }
    return res.status(200).json({
      success: true,
      data: { fileName: `GST_Report_${period.key}.csv`, csv: buildGstCsv(report) },
    });
  } catch (error) {
    logger.error(`[exportVendorGST] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to prepare GST export' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /vendor/gst-file — "Mark as Filed"
// Saves a record of a return the vendor already filed on the GST portal.
// It does NOT submit anything to the government.
// Body: { month, year } | { quarter, year }, arn, filedOn (YYYY-MM-DD),
//       filingType (GSTR_1 | GSTR_3B | COMBINED), filingMode (DIRECT_PORTAL | CA_ASSISTED), notes
// Any totals in the body are ignored — the snapshot is recalculated here.
// ─────────────────────────────────────────────────────────────
export const fileVendorGST = async (req, res) => {
  try {
    const vendor = await resolveRequestVendor(req);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    const body = req.body || {};
    // Accept the period as month/quarter + year, or as a period key ("2026-11", "Q3-2026")
    let periodInput = body;
    const keyMatch = /^(\d{4})-(\d{2})$/.exec(body.period || '') || /^(Q[1-4])-(\d{4})$/.exec(body.period || '');
    if (!body.month && !body.quarter && keyMatch) {
      periodInput = keyMatch[1].startsWith('Q') ? { quarter: keyMatch[1], year: keyMatch[2] } : { year: keyMatch[1], month: keyMatch[2] };
    }
    if (!body.month && !body.quarter && !keyMatch) {
      return res.status(400).json({ success: false, message: 'Filing period is required' });
    }
    const period = resolveGstPeriod(periodInput);
    if (!period) return res.status(400).json({ success: false, message: 'Invalid filing period' });

    const ownGstin = validateGstin(vendor.gstNumber);
    if (ownGstin.status !== 'VALID') {
      return res.status(400).json({
        success: false,
        code: 'VENDOR_GSTIN_' + ownGstin.status,
        message: 'Add a valid GSTIN to your store profile before recording a filed return',
      });
    }

    // Evidence: the portal ARN and the filing date
    const arnCheck = validateArn(body.arn, ownGstin.stateCode);
    if (!arnCheck.ok) return res.status(400).json({ success: false, code: 'INVALID_ARN', message: arnCheck.reason });

    if (!body.filedOn || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.filedOn))) {
      return res.status(400).json({ success: false, code: 'INVALID_FILED_DATE', message: 'Enter the date the return was filed on the GST portal' });
    }
    const [fy, fm, fd] = String(body.filedOn).split('-').map(Number);
    const filedAt = new Date(Date.UTC(fy, fm - 1, fd) - IST_OFFSET_MS);
    const todayEndIst = new Date(Math.floor((Date.now() + IST_OFFSET_MS) / 86400000) * 86400000 + 86400000 - IST_OFFSET_MS);
    if (Number.isNaN(filedAt.getTime()) || new Date(Date.UTC(fy, fm - 1, fd)).getUTCDate() !== fd) {
      return res.status(400).json({ success: false, code: 'INVALID_FILED_DATE', message: 'Filing date is not a valid date' });
    }
    if (filedAt >= todayEndIst) {
      return res.status(400).json({ success: false, code: 'INVALID_FILED_DATE', message: 'Filing date cannot be in the future' });
    }
    if (filedAt < period.start) {
      return res.status(400).json({ success: false, code: 'INVALID_FILED_DATE', message: 'A return cannot be filed before its tax period begins' });
    }

    const filingType = ['GSTR_1', 'GSTR_3B', 'COMBINED'].includes(body.filingType) ? body.filingType : 'COMBINED';
    const filingMode = body.filingMode === 'CA_ASSISTED' ? 'CA_ASSISTED' : 'DIRECT_PORTAL';

    // One record per vendor per tax period, and no monthly/quarterly overlap
    const existing = await GstFiling.findOne(overlappingFilingFilter(vendor._id, period)).lean();
    if (existing) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_FILING',
        message: `A filing record already exists for ${existing.periodName || existing.period}. Past records are kept as they are and can't be overwritten.`,
        data: filingView(existing),
      });
    }

    const report = await buildGstReport(vendor, period);
    const s = report.summary;

    let filing;
    try {
      filing = await GstFiling.create({
        vendorId: vendor._id,
        vendorZeebacId: vendor.zeebacId,
        gstin: ownGstin.gstin,
        storeName: vendor.storeName,
        period: period.key,
        periodName: period.name,
        periodType: period.type,
        coveredMonths: period.months,
        financialYear: period.financialYear,
        totalSalesTaxable: s.totalSalesTaxable,
        totalOutputGst: s.totalOutputGst,
        salesInvoicesCount: s.salesInvoicesCount,
        totalPurchasesTaxable: s.totalPurchasesTaxable,
        totalInputGst: s.totalInputGst,
        purchaseInvoicesCount: s.purchaseInvoicesCount,
        netGstPayable: s.netGstPayable,
        itcCarryForward: s.itcCarryForward,
        status: 'FILED',
        filingType,
        filingMode,
        arn: arnCheck.arn,
        filedAt,
        notes: String(body.notes || '').trim().slice(0, 500),
        recordedBy: req.user?.name || req.user?.phone || String(req.user?.id || ''),
        calculatedSnapshot: {
          ...s,
          slabs: report.slabs,
          issueCount: report.issues.length,
          errorCount: report.issues.filter((i) => i.severity === 'error').length,
          calculatedAt: new Date(),
        },
      });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({ success: false, code: 'DUPLICATE_FILING', message: 'A filing record already exists for this period' });
      }
      throw err;
    }

    return res.status(201).json({
      success: true,
      message: 'Filing record saved. This only records a return you filed on the GST portal — ZeeBac has not submitted anything to the government.',
      data: filing,
    });
  } catch (error) {
    logger.error(`[fileVendorGST] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to save filing record' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /vendor/gst-history — all filing records, oldest data untouched
// ─────────────────────────────────────────────────────────────
export const getVendorGSTFilingHistory = async (req, res) => {
  try {
    const vendor = await resolveRequestVendor(req);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });
    const filings = await GstFiling.find({ vendorId: vendor._id }).sort({ createdAt: -1 }).lean();
    return res.status(200).json({
      success: true,
      data: filings.map((f) => ({
        ...f,
        isLegacyAutoRecord: f.filingMode === 'ZEEBAC_AUTO',
        totalSalesTaxable: r2(f.totalSalesTaxable),
      })),
    });
  } catch (error) {
    logger.error(`[getVendorGSTFilingHistory] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Failed to fetch GST filing history' });
  }
};
