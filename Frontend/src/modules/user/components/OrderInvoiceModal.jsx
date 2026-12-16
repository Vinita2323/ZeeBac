import { createPortal } from 'react-dom';
import { getOrderGstBreakdown, getOrderGstLabel } from '../../../utils/orderGst';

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
  if (!order) return null;

  return createPortal(

        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 animate-fadeIn">
          <div className="bg-white rounded-3xl max-w-sm w-full p-5 shadow-2xl border border-slate-100 space-y-4 max-h-[90vh] overflow-y-auto">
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
            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3 text-xs">
              <div className="text-center space-y-0.5 border-b border-dashed border-slate-300 pb-3">
                <h3 className="font-display font-black text-base text-slate-900">
                  {order.storeName}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Zeebac Store ID: {order.vendorZeebacId || 'ZBV-STORE'}
                </p>
                <p className="text-[10px] text-slate-400">Verified Merchant Store</p>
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
                  <span className="font-bold">{order.paymentMethod}</span>
                </div>
                {order.deliverySchedule?.deliveryType === 'SCHEDULED' && (
                  <div className="flex justify-between text-amber-800 font-bold">
                    <span>Scheduled Delivery:</span>
                    <span>{order.deliverySchedule.scheduledDate}</span>
                  </div>
                )}
              </div>

              {/* Items Table */}
              <div className="border-t border-b border-dashed border-slate-300 py-2.5 space-y-1.5">
                <div className="flex justify-between font-black text-[10.5px] text-slate-500 uppercase tracking-wider">
                  <span>Item</span>
                  <span>Qty</span>
                  <span>Price</span>
                  <span>Total</span>
                </div>
                {order.items?.map((it, idx) => (
                  <div key={idx} className="flex justify-between text-[11.5px] text-slate-800">
                    <span className="font-bold truncate max-w-[140px]">{it.name}</span>
                    <span className="text-center">{it.quantity}</span>
                    <span className="font-mono text-slate-600">₹{it.price}</span>
                    <span className="font-mono font-bold text-slate-900">₹{it.price * it.quantity}</span>
                  </div>
                ))}
              </div>

              {/* Total & Cashback */}
              <div className="space-y-1 text-[12px]">
                {order.tipAmount > 0 && (
                  <div className="flex justify-between text-purple-700 font-bold">
                    <span>Delivery Partner Tip:</span>
                    <span className="font-mono">₹{order.tipAmount}</span>
                  </div>
                )}
                <div className="flex justify-between font-black text-slate-900 text-sm">
                  <span>Grand Total:</span>
                  <span className="font-mono text-purple-900">
                    ₹{order.finalPayableAmount || order.totalAmount}
                  </span>
                </div>
                {(() => {
                  const gst = getOrderGstBreakdown(order);
                  if (!(gst.total > 0)) {
                    return (
                      <div className="flex justify-between text-[10px] text-slate-400">
                        <span>GST:</span>
                        <span>Not applicable</span>
                      </div>
                    );
                  }
                  return (
                    <div className="space-y-0.5 pt-0.5 border-t border-dashed border-slate-200">
                      <div className="flex justify-between text-[10.5px] text-slate-500">
                        <span>{getOrderGstLabel(order, 'GST')}:</span>
                        <span className="font-mono">₹{gst.total}</span>
                      </div>
                      {gst.isMixed &&
                        gst.slabs.map((slab) => (
                          <div key={slab.rate} className="flex justify-between text-[10px] text-slate-400 pl-2">
                            <span>GST {slab.rate}% on ₹{slab.taxableValue}</span>
                            <span className="font-mono">₹{slab.tax}</span>
                          </div>
                        ))}
                    </div>
                  );
                })()}

                <div className="bg-purple-100 text-purple-900 rounded-xl p-2.5 text-center mt-2 space-y-0.5">
                  <span className="font-black text-xs block">
                    <span className="material-symbols-outlined text-[13px] align-middle">redeem</span> ZEEBAC INSTANT REWARD
                  </span>
                  <span className="font-mono font-black text-sm text-purple-700 block">
                    +{order.totalCashbackPoints} Cashback Points
                  </span>
                  <span className="text-[10px] text-purple-800 font-medium block">
                    Points Credited to Customer Wallet!
                  </span>
                </div>
              </div>
            </div>

            {/* Actions */}
            <div className="flex gap-2">
              <button
                onClick={() => window.print()}
                className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs flex items-center justify-center gap-1 cursor-pointer transition-all shadow-xs"
              >
                <span className="material-symbols-outlined text-[16px]">print</span>
                <span>Print Receipt</span>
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
