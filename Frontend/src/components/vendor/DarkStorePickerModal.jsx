import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import ProductBarcodeScannerModal from '../common/ProductBarcodeScannerModal';
import { OrderAPI, getMediaUrl } from '../../services/api';
import { toast } from 'react-hot-toast';

// Audio feedback synthesizers (matching dark store scanner sounds)
const playSuccessChime = () => {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.1); // A5
    gain.gain.setValueAtTime(0.2, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
    if (navigator.vibrate) navigator.vibrate([40, 60, 40]);
  } catch (_) {}
};

const playErrorBuzz = () => {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(150, ctx.currentTime);
    gain.gain.setValueAtTime(0.25, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
    if (navigator.vibrate) navigator.vibrate([150, 50, 150]);
  } catch (_) {}
};

export default function DarkStorePickerModal(props) {
  if (!props.isOpen || !props.order) return null;
  return <DarkStorePickerModalContent key={props.order._id || props.order.orderId} {...props} />;
}

function DarkStorePickerModalContent({ onClose, order, onOrderUpdated }) {
  // Tote / Bag ID
  const [toteNumber, setToteNumber] = useState(
    order.toteNumber || `TOTE-${String(order.orderId || '').replace(/\D/g, '').slice(-3) || '01'}`
  );
  const [isEditingTote, setIsEditingTote] = useState(false);

  // Sorting items by physical warehouse location path (Rack -> Shelf -> Bin)
  const [items, setItems] = useState(() => {
    const list = Array.isArray(order.items) ? [...order.items] : [];
    // Sort so picker walks aisle A -> B -> C sequentially
    return list.sort((a, b) => {
      const locA = (a.binCode || a.warehouseLocation?.binCode || 'ZZZ').toUpperCase();
      const locB = (b.binCode || b.warehouseLocation?.binCode || 'ZZZ').toUpperCase();
      return locA.localeCompare(locB);
    });
  });

  const [activeItemIndex, setActiveItemIndex] = useState(() => {
    const firstUnpicked = items.findIndex((i) => !i.picked);
    return firstUnpicked >= 0 ? firstUnpicked : 0;
  });

  // Camera Barcode Scanner Modal State
  const [scannerOpen, setScannerOpen] = useState(false);
  const [manualBarcodeInput, setManualBarcodeInput] = useState('');
  const [scanErrorMsg, setScanErrorMsg] = useState('');

  // Timer SLA Countdown (Quick Commerce 120s / 2min pick SLA)
  const [secondsElapsed, setSecondsElapsed] = useState(() => {
    if (order.pickingStartedAt) {
      const diff = Math.floor((Date.now() - new Date(order.pickingStartedAt).getTime()) / 1000);
      return Math.max(0, diff);
    }
    return 0;
  });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isFinishing, setIsFinishing] = useState(false);

  // Start picking session on mount if not already started
  useEffect(() => {
    if (order && order.packingStatus !== 'PICKING_IN_PROGRESS' && order.packingStatus !== 'PICKED' && order.packingStatus !== 'READY_FOR_PICKUP') {
      OrderAPI.startPicking(order._id || order.orderId, { toteNumber })
        .then((res) => {
          if (res.success && res.data?.order) {
            if (onOrderUpdated) onOrderUpdated(res.data.order);
          }
        })
        .catch((err) => console.warn('startPicking auto-call error:', err));
    }
  }, [order?._id]);

  // SLA Timer interval
  useEffect(() => {
    const timer = setInterval(() => {
      setSecondsElapsed((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const formatTimer = (totalSec) => {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const currentItem = items[activeItemIndex] || items[0];
  const pickedCount = items.filter((i) => i.picked).length;
  const totalCount = items.length;
  const progressPercent = totalCount > 0 ? Math.round((pickedCount / totalCount) * 100) : 0;
  const isOrderFullyPicked = pickedCount === totalCount && totalCount > 0;

  // Handle Barcode Detection from Camera Scanner or Manual Barcode input
  const handleBarcodeScanned = async (scannedCode) => {
    if (!currentItem) return;
    const cleanScanned = String(scannedCode || '').trim();
    const cleanExpected = String(currentItem.barcode || '').trim();

    setScanErrorMsg('');

    // If item has a registered barcode and they don't match -> alert error
    if (cleanExpected && cleanScanned.toLowerCase() !== cleanExpected.toLowerCase()) {
      playErrorBuzz();
      setScanErrorMsg(`Barcode Mismatch! Scanned "${cleanScanned}", expected "${cleanExpected}" for ${currentItem.name}.`);
      toast.error(`❌ Wrong item scanned! Check Bin ${currentItem.binCode || 'location'}.`);
      return;
    }

    // Success! Mark item as picked
    await confirmItemPicked(currentItem, cleanScanned, false);
  };

  // Confirm item pick (via scanned barcode or 1-tap manual confirm)
  const confirmItemPicked = async (itemToPick, barcodeUsed = '', isManual = false) => {
    setIsSubmitting(true);
    setScanErrorMsg('');
    try {
      const res = await OrderAPI.pickOrderItem(order._id || order.orderId, {
        itemId: itemToPick._id || itemToPick.productId,
        barcode: barcodeUsed || itemToPick.barcode,
        quantity: itemToPick.quantity,
        isManualConfirm: isManual,
      });

      if (res.success) {
        playSuccessChime();
        toast.success(`✅ Picked ${itemToPick.name} (${itemToPick.quantity} units)!`);

        // Update local item list
        const updatedList = items.map((it) =>
          it._id === itemToPick._id || it.productId === itemToPick.productId
            ? { ...it, picked: true, pickedQuantity: it.quantity, pickedAt: new Date() }
            : it
        );
        setItems(updatedList);

        if (onOrderUpdated && res.data?.order) {
          onOrderUpdated(res.data.order);
        }

        // Close camera scanner if open
        setScannerOpen(false);
        setManualBarcodeInput('');

        // Find next unpicked item index
        const nextUnpickedIndex = updatedList.findIndex((i) => !i.picked);
        if (nextUnpickedIndex >= 0) {
          setActiveItemIndex(nextUnpickedIndex);
        }
      } else {
        playErrorBuzz();
        setScanErrorMsg(res.message || 'Failed to pick item');
        toast.error(res.message || 'Failed to pick item');
      }
    } catch (err) {
      playErrorBuzz();
      const msg = err.response?.data?.message || 'Error confirming pick';
      setScanErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Finish packing and stage on dispatch rack
  const handleFinishPacking = async () => {
    setIsFinishing(true);
    try {
      const res = await OrderAPI.finishPacking(order._id || order.orderId, { toteNumber });
      if (res.success) {
        playSuccessChime();
        toast.success(`🎉 Order #${order.orderId} packed in Tote ${toteNumber} and ready for pickup!`);
        if (onOrderUpdated && res.data?.order) {
          onOrderUpdated(res.data.order);
        }
        onClose();
      } else {
        toast.error(res.message || 'Failed to finish packing');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error finishing packing');
    } finally {
      setIsFinishing(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[200] bg-slate-950/75 sm:backdrop-blur-md flex items-end sm:items-center justify-center p-0 sm:p-4 animate-fade-in text-left">
      <div className="bg-[#f6f7fb] sm:bg-white w-full h-[100dvh] sm:h-auto sm:max-h-[92vh] sm:max-w-lg rounded-none sm:rounded-3xl flex flex-col shadow-2xl sm:border sm:border-slate-200/80 overflow-hidden">
        {/* ── TOP HEADER (Dark Store WMS Picker Station Bar) ── */}
        <div className="bg-gradient-to-br from-[#2e1065] via-[#3b0764] to-[#1e1b4b] text-white px-4 pt-3.5 pb-3.5 shrink-0 shadow-md">
          {/* Row 1: Mode Status + Close */}
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-white/10">
            <div className="flex items-center gap-2 min-w-0">
              <span className="relative flex h-2 w-2 shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-400"></span>
              </span>
              <span className="text-[10.5px] font-black uppercase tracking-[0.12em] text-emerald-300 whitespace-nowrap truncate">
                Dark Store Picker Mode
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close picker"
              className="w-8 h-8 rounded-full bg-white/12 hover:bg-white/22 text-white flex items-center justify-center cursor-pointer active:scale-95 transition-all shrink-0"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>
          </div>

          {/* Row 2: Order Info + Pick Timer */}
          <div className="flex items-center justify-between gap-3 pt-3">
            <div className="min-w-0 flex-1">
              <h3 className="font-display font-black text-[17px] sm:text-lg leading-tight tracking-tight text-white truncate">
                Order #{order.orderId}
              </h3>
              <p className="text-[12px] text-purple-200 mt-0.5 truncate">
                <span className="font-semibold text-white">{order.customerName || 'Customer'}</span>
                <span className="mx-1.5 text-purple-300/60">•</span>
                <span>{totalCount} {totalCount === 1 ? 'item' : 'items'}</span>
              </p>
            </div>

            {/* SLA Pick Timer Chip */}
            <div className="bg-black/30 border border-white/15 rounded-xl px-3 py-1.5 text-center shrink-0 min-w-[78px]">
              <div className="text-[9px] uppercase tracking-[0.1em] text-purple-200 font-bold leading-none">
                Pick Timer
              </div>
              <div
                className={`font-mono font-black text-[16px] leading-tight tabular-nums mt-0.5 ${
                  secondsElapsed > 120 ? 'text-rose-400 animate-pulse' : 'text-emerald-300'
                }`}
              >
                {formatTimer(secondsElapsed)}
              </div>
            </div>
          </div>

          {/* Row 3: Tote Pill + Pick Progress */}
          <div className="mt-3 pt-2.5 border-t border-white/10 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {isEditingTote ? (
                <div className="flex items-center gap-1.5 bg-white/15 border border-white/30 rounded-lg px-2 py-1">
                  <span className="material-symbols-outlined text-[14px] text-amber-300 shrink-0">shopping_basket</span>
                  <input
                    type="text"
                    value={toteNumber}
                    onChange={(e) => setToteNumber(e.target.value)}
                    onBlur={() => setIsEditingTote(false)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setIsEditingTote(false);
                    }}
                    autoFocus
                    className="w-28 bg-transparent text-white font-mono font-bold text-[11.5px] focus:outline-none"
                  />
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsEditingTote(true)}
                  className="inline-flex items-center gap-1.5 bg-amber-400 hover:bg-amber-300 text-slate-950 font-mono font-black text-[11px] px-2.5 py-1 rounded-lg cursor-pointer active:scale-95 transition-all shadow-2xs whitespace-nowrap shrink-0"
                  title="Tap to edit Tote ID"
                >
                  <span className="material-symbols-outlined text-[14px]">shopping_basket</span>
                  <span>{toteNumber}</span>
                  <span className="material-symbols-outlined text-[12px] opacity-70">edit</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 text-[11.5px] whitespace-nowrap shrink-0">
              <span className="font-semibold text-purple-100">
                {pickedCount}/{totalCount} picked
              </span>
              <span className="font-mono font-black text-emerald-300 tabular-nums">
                ({progressPercent}%)
              </span>
            </div>
          </div>

          {/* Progress Bar */}
          <div className="w-full bg-white/15 h-1.5 rounded-full overflow-hidden mt-2.5">
            <div
              className="bg-emerald-400 h-full transition-all duration-300 rounded-full"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>

        {/* ── MAIN CONTENT AREA ── */}
        <div className="flex-1 overflow-y-auto px-3.5 sm:px-5 py-3.5 sm:py-4 space-y-3">
          {/* COMPLETION CELEBRATION VIEW */}
          {isOrderFullyPicked ? (
            <div className="bg-white border border-emerald-200 rounded-2xl p-5 text-center space-y-3.5 shadow-sm">
              <div className="w-16 h-16 rounded-full bg-emerald-500 text-white flex items-center justify-center mx-auto shadow-md shadow-emerald-500/25">
                <span className="material-symbols-outlined text-[36px]">check_circle</span>
              </div>
              <div>
                <h3 className="font-display font-black text-xl text-slate-900">All Items Picked!</h3>
                <p className="text-xs text-slate-600 max-w-xs mx-auto mt-1 leading-relaxed">
                  Completed in <strong className="text-emerald-700 font-bold">{secondsElapsed}s</strong>. Place items in{' '}
                  <strong className="font-mono text-slate-900">{toteNumber}</strong> and stage at the dispatch counter.
                </p>
              </div>

              {/* Store Pickup OTP info for rider handover */}
              <div className="bg-emerald-50/70 rounded-xl p-3 border border-emerald-200 flex items-center justify-between gap-2 max-w-xs mx-auto">
                <div className="text-left">
                  <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Handover OTP</p>
                  <p className="font-mono font-black text-xl text-purple-900 tracking-widest leading-tight">
                    {order.pickupOtp || '----'}
                  </p>
                </div>
                <span className="text-[10.5px] font-bold text-emerald-700 bg-white border border-emerald-200 px-2.5 py-1 rounded-full whitespace-nowrap">
                  Ready for Rider
                </span>
              </div>

              <button
                type="button"
                onClick={handleFinishPacking}
                disabled={isFinishing}
                className="w-full h-12 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-display font-black text-sm shadow-md active:scale-[0.99] transition-all cursor-pointer flex items-center justify-center gap-2"
              >
                {isFinishing ? (
                  <span className="animate-spin material-symbols-outlined text-[18px]">progress_activity</span>
                ) : (
                  <span className="material-symbols-outlined text-[20px]">inventory</span>
                )}
                <span>Stage for Dispatch Handover</span>
              </button>
            </div>
          ) : (
            <>
              {currentItem && (
                <>
                  {/* ── BIN LOCATION HERO CARD ── */}
                  <div className="bg-gradient-to-br from-[#5b21b6] via-[#6d28d9] to-[#4338ca] text-white rounded-2xl p-3.5 sm:p-4 shadow-md shadow-purple-900/15">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1 text-purple-100/90 text-[10px] font-bold uppercase tracking-[0.1em]">
                          <span className="material-symbols-outlined text-[14px] text-amber-300 shrink-0">location_on</span>
                          <span className="whitespace-nowrap">Walk to Bin</span>
                        </div>
                        <h2 className="font-mono font-black text-[22px] sm:text-[26px] tracking-wide leading-tight text-white mt-1 whitespace-nowrap truncate">
                          {currentItem.binCode || currentItem.warehouseLocation?.binCode || 'C01-S01-B01'}
                        </h2>
                      </div>

                      <div className="bg-white/18 backdrop-blur-md rounded-xl px-3 py-1.5 text-center shrink-0 border border-white/25 min-w-[66px]">
                        <p className="text-[9px] uppercase tracking-[0.12em] text-purple-100 font-bold leading-none">
                          Pick Qty
                        </p>
                        <h3 className="font-display font-black text-[22px] leading-tight text-white tabular-nums mt-0.5">
                          ×{currentItem.quantity}
                        </h3>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 mt-2.5 pt-2.5 border-t border-white/15 flex-wrap">
                      <span className="text-[10.5px] font-semibold bg-white/12 px-2 py-0.5 rounded-md whitespace-nowrap">
                        Rack {currentItem.warehouseLocation?.rack || 'C01'}
                      </span>
                      <span className="text-[10.5px] font-semibold bg-white/12 px-2 py-0.5 rounded-md whitespace-nowrap">
                        Shelf {currentItem.warehouseLocation?.shelf || 'S01'}
                      </span>
                      <span className="text-[10.5px] font-semibold bg-white/12 px-2 py-0.5 rounded-md whitespace-nowrap">
                        Bin {currentItem.warehouseLocation?.bin || 'B01'}
                      </span>
                    </div>
                  </div>

                  {/* ── ACTIVE PRODUCT CARD ── */}
                  <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-xs space-y-3">
                    <div className="flex items-start gap-3">
                      <div className="w-16 h-16 sm:w-[72px] sm:h-[72px] rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-center p-1.5 shrink-0 overflow-hidden">
                        {currentItem.image ? (
                          <img
                            src={getMediaUrl(currentItem.image)}
                            alt={currentItem.name}
                            className="w-full h-full object-contain"
                          />
                        ) : (
                          <span className="material-symbols-outlined text-purple-700 text-[28px]">inventory_2</span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[10px] font-extrabold uppercase tracking-wider text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md border border-purple-100 whitespace-nowrap">
                            {currentItem.category || 'Product'}
                          </span>
                          {currentItem.picked && (
                            <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200 inline-flex items-center gap-0.5 whitespace-nowrap">
                              <span className="material-symbols-outlined text-[12px]">check</span>
                              <span>Picked</span>
                            </span>
                          )}
                        </div>
                        <h4 className="font-bold text-slate-900 text-[15px] leading-snug line-clamp-2 mt-1">
                          {currentItem.name}
                        </h4>
                        <div className="flex items-baseline gap-2 mt-1 flex-wrap">
                          <span className="font-mono font-bold text-[13px] text-slate-900">
                            ₹{currentItem.price}
                          </span>
                          <span className="text-[11px] text-slate-400 font-medium">× {currentItem.quantity}</span>
                          <span className="text-[11px] font-semibold text-slate-500 ml-auto whitespace-nowrap">
                            Total <span className="font-mono font-bold text-slate-800">₹{currentItem.price * currentItem.quantity}</span>
                          </span>
                        </div>
                      </div>
                    </div>

                    {(currentItem.barcode || currentItem.batchNumber) && (
                      <div className="flex items-center gap-2 pt-2.5 border-t border-slate-100 flex-wrap">
                        {currentItem.barcode && (
                          <div className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-200/80 rounded-lg px-2.5 py-1 text-[10.5px] whitespace-nowrap">
                            <span className="text-slate-400 font-semibold">Barcode</span>
                            <span className="font-mono font-bold text-slate-800">{currentItem.barcode}</span>
                          </div>
                        )}
                        {currentItem.batchNumber && (
                          <div className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-200/80 rounded-lg px-2.5 py-1 text-[10.5px] whitespace-nowrap">
                            <span className="text-slate-400 font-semibold">Batch</span>
                            <span className="font-mono font-bold text-slate-800">{currentItem.batchNumber}</span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Scan Error Message Banner (if wrong barcode scanned) */}
                    {scanErrorMsg && (
                      <div className="bg-rose-50 border border-rose-200 rounded-xl p-2.5 flex items-start gap-2 text-rose-800 text-xs animate-shake">
                        <span className="material-symbols-outlined text-rose-600 text-[18px] shrink-0">error</span>
                        <div className="min-w-0 flex-1 leading-snug">
                          <strong className="block font-bold">Scanning Mismatch</strong>
                          <span>{scanErrorMsg}</span>
                        </div>
                      </div>
                    )}

                    {/* Barcode Verification Actions */}
                    {!currentItem.picked ? (
                      <div className="space-y-2 pt-1">
                        {/* Primary Button: Open Camera Scanner */}
                        <button
                          type="button"
                          onClick={() => setScannerOpen(true)}
                          className="w-full h-12 rounded-xl bg-[#6000da] hover:bg-[#5000b8] text-white font-display font-bold text-[13.5px] shadow-md shadow-purple-700/20 active:scale-[0.99] transition-all cursor-pointer flex items-center justify-center gap-2"
                        >
                          <span className="material-symbols-outlined text-[20px]">qr_code_scanner</span>
                          <span>Scan Item Barcode</span>
                        </button>

                        {/* Manual Barcode Input Fallback */}
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={manualBarcodeInput}
                            onChange={(e) => setManualBarcodeInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && manualBarcodeInput.trim() && !isSubmitting) {
                                handleBarcodeScanned(manualBarcodeInput);
                              }
                            }}
                            placeholder="Enter barcode manually..."
                            className="flex-1 min-w-0 h-10 px-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 placeholder:font-sans placeholder:font-medium placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-purple-600"
                          />
                          <button
                            type="button"
                            onClick={() => handleBarcodeScanned(manualBarcodeInput)}
                            disabled={!manualBarcodeInput.trim() || isSubmitting}
                            className="px-4 h-10 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-bold rounded-xl cursor-pointer transition-colors shrink-0"
                          >
                            Verify
                          </button>
                        </div>

                        {/* 1-Tap Manual Confirm Pick Button (for damaged/missing barcodes) */}
                        <button
                          type="button"
                          onClick={() => confirmItemPicked(currentItem, currentItem.barcode || '', true)}
                          disabled={isSubmitting}
                          className="w-full h-10 rounded-xl bg-purple-50/70 hover:bg-purple-100 border border-purple-200/70 text-purple-800 text-[12px] font-bold active:scale-[0.99] transition-all cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-50"
                        >
                          <span className="material-symbols-outlined text-[16px]">bolt</span>
                          <span>Manual Confirm Pick (×{currentItem.quantity})</span>
                        </button>
                      </div>
                    ) : (
                      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-2.5 text-center">
                        <p className="text-xs font-bold text-emerald-800 flex items-center justify-center gap-1.5">
                          <span className="material-symbols-outlined text-[16px]">verified</span>
                          <span>Item verified & placed in {toteNumber}</span>
                        </p>
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* ── PICK ROUTE CHECKLIST (All Items in Order) ── */}
              <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
                <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-slate-100 bg-slate-50/60">
                  <div className="flex items-center gap-1.5">
                    <h4 className="font-display font-black text-[11px] uppercase tracking-wider text-slate-700">
                      Pick Route
                    </h4>
                    <span className="text-[10px] font-bold bg-slate-200/80 text-slate-700 px-1.5 py-0.5 rounded-full leading-none">
                      {items.length}
                    </span>
                  </div>
                  <span className="text-[10.5px] text-slate-400 font-medium">Sorted by aisle</span>
                </div>

                <div className="divide-y divide-slate-100 max-h-52 overflow-y-auto p-1.5">
                  {items.map((it, idx) => {
                    const isCurrent = idx === activeItemIndex;
                    return (
                      <div
                        key={it._id || idx}
                        onClick={() => setActiveItemIndex(idx)}
                        className={`p-2 rounded-xl flex items-center justify-between gap-2.5 transition-colors cursor-pointer ${
                          isCurrent
                            ? 'bg-purple-50/90 border border-purple-200'
                            : it.picked
                            ? 'bg-emerald-50/40 hover:bg-emerald-50'
                            : 'hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <div
                            className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 ${
                              it.picked
                                ? 'bg-emerald-500 text-white'
                                : isCurrent
                                ? 'bg-[#6000da] text-white'
                                : 'bg-slate-200 text-slate-600'
                            }`}
                          >
                            <span className="material-symbols-outlined text-[14px]">
                              {it.picked ? 'check' : 'location_on'}
                            </span>
                          </div>

                          <div className="min-w-0 flex-1">
                            <p
                              className={`text-[12.5px] font-bold truncate ${
                                it.picked ? 'line-through text-slate-400' : 'text-slate-900'
                              }`}
                            >
                              {it.name}
                            </p>
                            <p className="text-[10.5px] font-mono font-bold text-purple-700 truncate">
                              {it.binCode || it.warehouseLocation?.binCode || 'C01-S01-B01'}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-bold text-xs font-mono text-slate-800 tabular-nums">×{it.quantity}</span>
                          {it.picked ? (
                            <span className="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full whitespace-nowrap">
                              Picked
                            </span>
                          ) : (
                            <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">
                              Pending
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {/* ── FOOTER ACTIONS ── */}
        <div className="px-3.5 sm:px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-white border-t border-slate-200/80 flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="h-11 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[13px] transition-colors cursor-pointer shrink-0 active:scale-[0.98]"
          >
            Exit Station
          </button>

          {!isOrderFullyPicked ? (
            <button
              type="button"
              onClick={() => {
                // Advance to next item
                const nextIndex = (activeItemIndex + 1) % items.length;
                setActiveItemIndex(nextIndex);
              }}
              className="flex-1 h-11 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-[13px] transition-colors cursor-pointer flex items-center justify-center gap-1 active:scale-[0.98]"
            >
              <span>Next Item</span>
              <span className="material-symbols-outlined text-[18px]">chevron_right</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleFinishPacking}
              disabled={isFinishing}
              className="flex-1 h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-[13px] transition-all active:scale-[0.98] cursor-pointer flex items-center justify-center gap-1.5 shadow-sm"
            >
              <span>Ready for Handover</span>
              <span className="material-symbols-outlined text-[18px]">arrow_forward</span>
            </button>
          )}
        </div>
      </div>

      {/* ── INTEGRATED CAMERA BARCODE SCANNER MODAL ── */}
      <ProductBarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        title={`Scan Barcode for ${currentItem?.name || 'Item'}`}
        subtitle={`Target Bin: ${currentItem?.binCode || 'location'}`}
        onScanSuccess={handleBarcodeScanned}
      />
    </div>,
    document.body
  );
}
