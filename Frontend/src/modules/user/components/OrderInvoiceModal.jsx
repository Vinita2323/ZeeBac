import { createPortal } from 'react-dom';
import useReceiptModal from '../../../hooks/useReceiptModal';
import { hasNativeShell } from '../../../services/nativeBridge';
import { generateOrderInvoicePDF } from '../../../utils/exportUtils';
import { getOrderGstBreakdown } from '../../../utils/orderGst';
import { formatBillAmount, getOrderBill, getOrderStore, PAYMENT_METHOD_LABELS } from '../../../utils/orderBill';

const ITEM_GRID = 'grid grid-cols-[minmax(0,1fr)_2rem_4rem_4.5rem] gap-1.5';

/**
 * Tax invoice / receipt for a single order.
 *
 * This used to live inside the orders list, where every card carried its own
 * "Bill" button. The list now only summarises an order, so the invoice is
 * opened from that order's own tracking page instead.
 */
const formatDateTime = (val) => {
  if (!val) return '';
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    return d.toLocaleString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(val);
  }
};

export default function OrderInvoiceModal({ order, customer, onClose }) {
  useReceiptModal(Boolean(order));
  if (!order) return null;

  const bill = getOrderBill(order);
  const gst = getOrderGstBreakdown(order);
  const store = getOrderStore(order);
  const storeAddress = store.address || order.storeLocation?.fullAddress || '';
  // The app's webview cannot save a generated file, so it only offers Print.
  const canDownload = !hasNativeShell();

  return createPortal(

        <div className="receipt-overlay fixed inset-0 z-[9999] bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-fadeIn">
          <div className="bg-white rounded-3xl max-w-sm w-full p-5 shadow-2xl border border-slate-100 space-y-4 max-h-[90vh] overflow-y-auto overscroll-contain">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-1.5 text-purple-700 font-display font-black text-sm">
                <span className="material-symbols-outlined text-[18px]">receipt_long</span>
                <span>Tax Invoice / Bill</span>
              </div>
              <button
                onClick={() => onClose()}
                className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {/* Receipt Body (Matching Zeebac Tax Invoice Template) */}
            <div className="receipt-print p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3 text-xs">
              <div className="text-center space-y-0.5 border-b border-dashed border-slate-300 pb-3">
                <h3 className="font-display font-black text-base text-slate-900">
                  {store.name}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Zeebac Store ID: {order.vendorZeebacId || 'ZBV-STORE'}
                </p>
                {store.phone && <p className="text-[11px] text-slate-600">Ph: {store.phone}</p>}
                {storeAddress && <p className="text-[10px] text-slate-500">{storeAddress}</p>}
                {order.sellerGstin && (
                  <p className="text-[10px] text-slate-500">GSTIN: <span className="font-mono">{order.sellerGstin}</span></p>
                )}
              </div>

              <div className="space-y-1 text-slate-600 text-[11px]">
                <div className="flex justify-between">
                  <span>Bill / Order No:</span>
                  <span className="font-mono font-bold text-slate-900">#{order.orderId}</span>
                </div>
                <div className="flex justify-between">
                  <span>Date & Time:</span>
                  <span>{formatDateTime(order.createdAt)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Customer:</span>
                  <span className="font-bold">{order.customerName || customer?.name || 'Customer'}</span>
                </div>
                <div className="flex justify-between">
                  <span>Customer ID:</span>
                  <span className="font-mono font-bold">{customer?.zeebacId || 'ZBC-CUSTOMER'}</span>
                </div>
                <div className="flex justify-between">
                  <span>Payment Mode:</span>
                  <span className="font-bold">{PAYMENT_METHOD_LABELS[order.paymentMethod] || order.paymentMethod}</span>
                </div>
                <div className="flex justify-between">
                  <span>Payment Status:</span>
                  <span className="font-bold">{order.paymentStatus === 'PENDING' ? 'Not paid yet' : order.paymentStatus}</span>
                </div>
                {order.fulfillmentType !== 'pickup' && order.deliveryAddress && (
                  <div className="flex justify-between gap-4">
                    <span className="shrink-0">Deliver To:</span>
                    <span className="text-right break-words min-w-0">{order.deliveryAddress}</span>
                  </div>
                )}
                {order.deliverySchedule?.deliveryType === 'SCHEDULED' && (
                  <div className="flex justify-between text-amber-800 font-bold">
                    <span>Scheduled Delivery:</span>
                    <span>{order.deliverySchedule.scheduledDate}</span>
                  </div>
                )}
              </div>

              {/* Items Table */}
              <div className="border-t border-b border-dashed border-slate-300 py-2.5 space-y-1.5">
                <div className={`${ITEM_GRID} font-black text-[10.5px] text-slate-500 uppercase tracking-wider`}>
                  <span>Item</span>
                  <span className="text-center">Qty</span>
                  <span className="text-right">Price</span>
                  <span className="text-right">Total</span>
                </div>
                {order.items?.map((it, idx) => (
                  <div key={idx} className={`${ITEM_GRID} receipt-row text-[11.5px] text-slate-800`}>
                    <span className="min-w-0 break-words">
                      <span className="font-bold">{it.name}</span>
                      {(it.variant || it.hsnCode) && (
                        <span className="block text-[10px] text-slate-500">
                          {[it.variant, it.hsnCode && `HSN ${it.hsnCode}`].filter(Boolean).join(' • ')}
                        </span>
                      )}
                    </span>
                    <span className="text-center">{it.quantity}</span>
                    <span className="text-right font-mono text-slate-600">₹{formatBillAmount(it.price)}</span>
                    <span className="text-right font-mono font-bold text-slate-900">
                      ₹{formatBillAmount(it.price * it.quantity)}
                    </span>
                  </div>
                ))}
              </div>

              {/* Full amount breakdown */}
              <div className="space-y-1 text-[12px]">
                {bill.charges.map((row) => (
                  <div key={row.label}>
                    <div className="flex justify-between text-slate-600">
                      <span>{row.label}:</span>
                      <span className="font-mono font-bold text-slate-900">
                        {row.freeWhenZero && !row.amount ? 'FREE' : `₹${formatBillAmount(row.amount)}`}
                      </span>
                    </div>
                    {row.isGst && gst.isMixed &&
                      gst.slabs.map((slab) => (
                        <div key={slab.rate} className="flex justify-between text-[10px] text-slate-400 pl-2">
                          <span>GST {slab.rate}% on ₹{formatBillAmount(slab.taxableValue)}</span>
                          <span className="font-mono">₹{formatBillAmount(slab.tax)}</span>
                        </div>
                      ))}
                  </div>
                ))}
                <div className="flex justify-between font-black text-slate-900 text-sm pt-1 border-t border-slate-200">
                  <span>Grand Total:</span>
                  <span className="font-mono">₹{formatBillAmount(bill.total)}</span>
                </div>
                {bill.points > 0 && (
                  <div className="flex justify-between text-emerald-700 font-bold">
                    <span>Zeebac Points Redeemed:</span>
                    <span className="font-mono">-₹{formatBillAmount(bill.points)}</span>
                  </div>
                )}
                <div className="flex justify-between font-black text-slate-900 text-sm">
                  <span>{bill.payableLabel}:</span>
                  <span className="font-mono text-purple-900">₹{formatBillAmount(bill.payable)}</span>
                </div>
                {bill.includedTax > 0 && (
                  <p className="text-[10px] text-slate-500">
                    Item prices include GST of ₹{formatBillAmount(bill.includedTax)}.
                  </p>
                )}
                {!bill.hasGst && <p className="text-[10px] text-slate-400">GST: Not applicable</p>}

                <div className="bg-purple-100 text-purple-900 rounded-xl p-2.5 text-center mt-2 space-y-0.5">
                  <span className="font-black text-xs block">
                    <span className="material-symbols-outlined text-[13px] align-middle">redeem</span> ZEEBAC INSTANT REWARD
                  </span>
                  <span className="font-mono font-black text-sm text-purple-700 block">
                    +{order.totalCashbackPoints} Cashback Points
                  </span>
                  <span className="text-[10px] text-purple-800 font-medium block">
                    {order.orderStatus === 'DELIVERED' ? 'Points Credited to Customer Wallet!' : 'Credited after delivery'}
                  </span>
                </div>
              </div>
            </div>

            {/* Actions */}
            <div className="flex gap-2">
              {canDownload && (
                <button
                  onClick={() => generateOrderInvoicePDF(order, customer)}
                  className="flex-1 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs flex items-center justify-center gap-1 cursor-pointer transition-all shadow-xs"
                >
                  <span className="material-symbols-outlined text-[16px]">download</span>
                  <span>Save PDF</span>
                </button>
              )}
              <button
                onClick={() => window.print()}
                className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs flex items-center justify-center gap-1 cursor-pointer transition-all shadow-xs"
              >
                <span className="material-symbols-outlined text-[16px]">print</span>
                <span>Print Bill</span>
              </button>
              <button
                onClick={() => onClose()}
                className="py-2.5 px-4 rounded-xl border border-slate-200 text-slate-700 font-bold text-xs cursor-pointer hover:bg-slate-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>,
    document.body
  );
}
