import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import DeliveryTopBar from '../components/DeliveryTopBar';
import DeliveryBottomNav from '../components/DeliveryBottomNav';
import { DeliveryAPI } from '../../../services/api';
import { chooseWorkingZone, detectWorkingZone } from '../utils/workingZone';
import useDeliveryStore from '../../../store/useDeliveryStore';
import { toast } from 'react-hot-toast';

export default function DeliveryGigsScreen() {
  const navigate = useNavigate();
  const setOnlineStatus = useDeliveryStore((state) => state.setOnlineStatus);

  const [loading, setLoading] = useState(true);
  const [zones, setZones] = useState([]);
  const [selectedZone, setSelectedZone] = useState('');
  const [selectedCity, setSelectedCity] = useState('');
  const [zoneReady, setZoneReady] = useState(false);
  const [days, setDays] = useState([]);
  const [slots, setSlots] = useState([]);
  const [bookedGigs, setBookedGigs] = useState([]);
  const [globalSurgeBonus, setGlobalSurgeBonus] = useState(0);
  const [nightSurgeBonus, setNightSurgeBonus] = useState(0);
  const [selectedDay, setSelectedDay] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [activeTab, setActiveTab] = useState('book'); // 'book' | 'my_gigs'
  // Popup asking the rider to confirm: { type: 'book', day, slot } | { type: 'cancel', gig }
  const [confirmAction, setConfirmAction] = useState(null);

  const currentDate = new Date();
  const currentMonthName = currentDate.toLocaleString('default', { month: 'long' }).toUpperCase();
  const currentYear = currentDate.getFullYear();

  // Load zones & gigs
  const loadData = async (zoneName = selectedZone, city = selectedCity) => {
    try {
      setLoading(true);
      const [zonesRes, gigsRes] = await Promise.all([
        DeliveryAPI.getZones(city ? { city } : {}),
        DeliveryAPI.getGigs(zoneName ? { zoneName } : {}),
      ]);

      if (zonesRes.success && zonesRes.data) {
        setZones(zonesRes.data.zones || []);
      }

      if (gigsRes.success && gigsRes.data) {
        setDays(gigsRes.data.days || []);
        setSlots(gigsRes.data.slots || []);
        setBookedGigs(gigsRes.data.bookedGigs || []);
        setGlobalSurgeBonus(Number(gigsRes.data.globalSurgeBonus) || 0);
        setNightSurgeBonus(Number(gigsRes.data.nightSurgeBonus) || 0);
        if (gigsRes.data.days?.length > 0 && !selectedDay) {
          setSelectedDay(gigsRes.data.days[0]);
        }
      }
    } catch (err) {
      console.error('Error fetching gigs data:', err);
      toast.error('Failed to load gigs schedule');
    } finally {
      setLoading(false);
    }
  };

  // Start from the zone the rider is in (found when the app opened), or the one
  // they last chose. Nothing is preselected when there is neither.
  useEffect(() => {
    let cancelled = false;
    const start = async () => {
      await detectWorkingZone();
      try {
        const res = await DeliveryAPI.getZones();
        if (!cancelled && res.success) {
          setSelectedZone(res.data.currentZone || '');
          setSelectedCity(res.data.currentCity || '');
        }
      } catch (err) {
        console.error('Error fetching working zone:', err);
      }
      if (!cancelled) setZoneReady(true);
    };
    start();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (zoneReady) loadData(selectedZone);
  }, [zoneReady]);

  const handleZoneChange = async (newZone) => {
    const city = zones.find((z) => z.name === newZone)?.city || selectedCity;
    try {
      await chooseWorkingZone({ zoneName: newZone, city });
      setSelectedZone(newZone);
      setSelectedCity(city);
      toast.success(`Working zone changed to ${newZone}`);
      loadData(newZone, city);
    } catch {
      toast.error('Failed to update zone');
    }
  };

  const askToBook = (day, slot) => {
    if (!selectedZone) {
      toast.error('Please choose your working zone first');
      return;
    }
    setConfirmAction({ type: 'book', day, slot });
  };

  const handleBookSlot = async (dayObj, slot) => {
    setIsSubmitting(true);
    try {
      const res = await DeliveryAPI.bookGig({
        date: dayObj.date,
        slotId: slot.slotId,
        zoneName: selectedZone,
      });

      if (res.success) {
        toast.success(res.message || '🎉 Gig slot successfully booked! Surge incentives activated.');
        setConfirmAction(null);
        await loadData(selectedZone);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to book slot');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelGig = async (gigId) => {
    setIsSubmitting(true);
    try {
      const res = await DeliveryAPI.cancelGig(gigId);
      if (res.success) {
        toast.success('Gig slot cancelled');
        setConfirmAction(null);
        await loadData(selectedZone);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to cancel gig');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCheckInGig = async (gigId) => {
    setIsSubmitting(true);
    try {
      const res = await DeliveryAPI.checkInGig(gigId);
      if (res.success) {
        toast.success(res.message || '🚀 Checked in! You are now ONLINE & ready to receive orders.');
        setOnlineStatus(true);
        navigate('/delivery');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Check-in failed');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Real incentive values for the promo chips (no hardcoded amounts)
  const slotSurges = slots.map((s) => Number(s.surgeBonus) || 0).filter((v) => v > 0);
  const minSlotSurge = slotSurges.length ? Math.min(...slotSurges) : 0;
  const maxSlotSurge = slotSurges.length ? Math.max(...slotSurges) : 0;
  const promoChips = [
    slotSurges.length > 0 && {
      key: 'peak',
      title: 'Peak Hour Surge',
      subtitle:
        minSlotSurge === maxSlotSurge
          ? `+₹${maxSlotSurge} / order on surge slots`
          : `+₹${minSlotSurge} to +₹${maxSlotSurge} / order`,
      icon: 'trending_up',
      color: 'bg-purple-50 text-purple-700',
    },
    globalSurgeBonus > 0 && {
      key: 'surge',
      title: 'Rain & High-Demand Surge',
      subtitle: `+₹${globalSurgeBonus} / order (active now)`,
      icon: 'rainy',
      color: 'bg-blue-50 text-blue-700',
    },
    nightSurgeBonus > 0 && {
      key: 'night',
      title: 'Night Surge',
      subtitle: `+₹${nightSurgeBonus} / order at night`,
      icon: 'dark_mode',
      color: 'bg-indigo-50 text-indigo-700',
    },
  ].filter(Boolean);

  // Helper: the rider's active booking of a slot on a date, if any
  const findBooking = (dateStr, slotId) => {
    return bookedGigs.find(
      (g) => g.date === dateStr && g.slotId === slotId && ['BOOKED', 'CHECKED_IN'].includes(g.status)
    );
  };

  // What the confirmation popup shows
  const isBookConfirm = confirmAction?.type === 'book';
  const confirmShift = isBookConfirm ? confirmAction.slot : confirmAction?.gig;
  const confirmDate = isBookConfirm ? confirmAction.day.date : confirmAction?.gig?.date;
  const confirmDay = days.find((d) => d.date === confirmDate);
  const confirmRows = confirmAction
    ? [
        ['Date', confirmDay ? `${confirmDay.dayName}, ${confirmDay.fullDateFormatted || confirmDate}` : confirmDate],
        ['Time', confirmShift.timeRange || confirmShift.time],
        ['Shift', confirmShift.label],
        ['Zone', isBookConfirm ? selectedZone : confirmShift.zone],
        ['Surge bonus', Number(confirmShift.surgeBonus) > 0 && `+₹${confirmShift.surgeBonus} / order`],
      ].filter(([, value]) => value)
    : [];

  return (
    <div className="min-h-screen bg-[#f5f6f8] text-slate-900 pb-24 font-sans overflow-x-hidden">
      {/* Top Header */}
      <DeliveryTopBar />

      <main className="w-full max-w-[480px] mx-auto px-3.5 sm:px-4 py-3.5 sm:py-4 space-y-3.5 sm:space-y-4">
        {/* Working Zone Selector Card — stacked cleanly so long zone names never overflow */}
        <div className="bg-white rounded-2xl p-3.5 border border-slate-100 shadow-2xs space-y-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">location_on</span>
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 leading-none">
                Current Working Zone
              </p>
              <h4 className="font-display font-black text-[13px] text-slate-900 truncate mt-1">
                {!zoneReady
                  ? 'Locating…'
                  : selectedZone
                  ? [selectedZone, selectedCity].filter(Boolean).join(' • ')
                  : 'Not set'}
              </h4>
            </div>
          </div>

          {/* Full-width Zone Picker Dropdown */}
          <div className="relative">
            <select
              value={selectedZone}
              onChange={(e) => handleZoneChange(e.target.value)}
              aria-label="Choose working zone"
              className="w-full h-10 appearance-none text-xs font-bold bg-slate-50 hover:bg-slate-100/80 border border-slate-200 rounded-xl pl-3 pr-9 text-slate-800 focus:outline-none focus:border-emerald-500 focus:bg-white transition-colors cursor-pointer truncate"
            >
              {!selectedZone && (
                <option value="" disabled>
                  Choose zone
                </option>
              )}
              {zones.map((z) => (
                <option key={z.zoneId || z._id} value={z.name}>
                  {z.name} {z.surgeBonus > 0 ? `(+₹${z.surgeBonus} Surge)` : ''}
                </option>
              ))}
            </select>
            <span className="material-symbols-outlined pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">
              expand_more
            </span>
          </div>
        </div>

        {/* View Switcher: Book Gigs vs My Booked Shifts */}
        <div className="flex p-1 bg-slate-200/80 rounded-2xl gap-1">
          <button
            type="button"
            onClick={() => setActiveTab('book')}
            className={`flex-1 min-w-0 py-2 px-2 text-[11.5px] sm:text-xs font-black rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap ${
              activeTab === 'book'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            <span className="material-symbols-outlined text-[15px] shrink-0">calendar_month</span>
            <span className="truncate">Slots ({slots.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('my_gigs')}
            className={`flex-1 min-w-0 py-2 px-2 text-[11.5px] sm:text-xs font-black rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'my_gigs'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            <span className="truncate">My Shifts</span>
            {bookedGigs.length > 0 && (
              <span
                className={`min-w-[18px] h-[18px] px-1 inline-flex items-center justify-center rounded-full text-[10px] font-black shrink-0 ${
                  activeTab === 'my_gigs' ? 'bg-white text-emerald-700' : 'bg-emerald-600 text-white'
                }`}
              >
                {bookedGigs.length}
              </span>
            )}
          </button>
        </div>

        {/* Horizontal Promo Chips */}
        {promoChips.length > 0 && (
          <div className="flex items-center gap-2.5 overflow-x-auto scroll-hide pb-1">
            {promoChips.map((chip) => (
              <div
                key={chip.key}
                className="bg-white rounded-2xl p-3.5 border border-slate-100 shadow-2xs min-w-[210px] shrink-0 flex items-center justify-between"
              >
                <div>
                  <p className="text-xs font-black text-slate-900">{chip.title}</p>
                  <p className="text-[11px] text-slate-400 font-medium">{chip.subtitle}</p>
                </div>
                <div className={`w-9 h-9 rounded-xl ${chip.color} flex items-center justify-center font-bold text-xs`}>
                  <span className="material-symbols-outlined text-[20px]">{chip.icon}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* TAB 1: BOOK GIGS */}
        {activeTab === 'book' && (
          <div className="space-y-4">
            {/* Month Title */}
            <div className="pt-1 flex items-center justify-between gap-2">
              <p className="text-[11px] font-black uppercase tracking-widest text-slate-400 truncate min-w-0">
                {currentMonthName} {currentYear} • NEXT 7 DAYS
              </p>
              <span className="text-[11px] font-bold text-emerald-600 bg-emerald-50 px-2.5 py-0.5 rounded-full whitespace-nowrap shrink-0">
                Slots Open
              </span>
            </div>

            {/* 7 Days Horizontal Date Selector */}
            <div className="flex gap-2 overflow-x-auto scroll-hide py-1.5 px-1 -mx-1">
              {days.map((day) => {
                const isSelected = selectedDay?.date === day.date;
                const hasBookingOnDay = bookedGigs.some(
                  (g) => g.date === day.date && ['BOOKED', 'CHECKED_IN'].includes(g.status)
                );

                return (
                  <button
                    key={day.date}
                    onClick={() => setSelectedDay(day)}
                    className={`flex flex-col items-center justify-center min-w-[62px] shrink-0 py-2.5 px-3 rounded-2xl border transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-emerald-600 text-white border-emerald-600 shadow-md scale-105'
                        : 'bg-white text-slate-800 border-slate-200 hover:border-emerald-300'
                    }`}
                  >
                    <span className="text-[10px] font-black uppercase tracking-wide whitespace-nowrap opacity-80">
                      {day.dayName}
                    </span>
                    <span className="text-base font-black font-display my-0.5">
                      {day.dateNum}
                    </span>
                    {hasBookingOnDay && (
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          isSelected ? 'bg-amber-300' : 'bg-emerald-500'
                        }`}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Selected Date Header */}
            {selectedDay && (
              <div className="bg-slate-100 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-700 whitespace-nowrap shrink-0">
                  {selectedDay.dayName}, {selectedDay.fullDateFormatted || selectedDay.date}
                </span>
                <span className="text-slate-500 text-[11px] truncate min-w-0">
                  {selectedZone ? `${selectedZone} Area` : 'Choose your zone'}
                </span>
              </div>
            )}

            {/* Slot Cards List */}
            {loading ? (
              <div className="p-8 text-center text-slate-400 text-xs font-bold">
                Loading available slots...
              </div>
            ) : slots.length === 0 ? (
              <div className="bg-white rounded-2xl p-6 text-center text-slate-500 border border-slate-100">
                <p className="font-bold text-sm">No slots open for this zone</p>
                <p className="text-xs mt-1 text-slate-400">Try selecting another working zone.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {slots.map((slot) => {
                  const booking = selectedDay ? findBooking(selectedDay.date, slot.slotId) : null;
                  const booked = Boolean(booking);
                  const isCheckedIn = booking?.status === 'CHECKED_IN';

                  return (
                    <div
                      key={slot.slotId}
                      className={`p-3.5 rounded-2xl border transition-all flex items-center justify-between gap-3 ${
                        booked
                          ? 'bg-emerald-50/80 border-emerald-300 shadow-2xs'
                          : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-display font-black text-xs text-slate-900 whitespace-nowrap">
                            {slot.timeRange || slot.time}
                          </span>
                          {(slot.isHot || (slot.surgeBonus && slot.surgeBonus > 0)) && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[9px] font-black uppercase tracking-wider whitespace-nowrap">
                              +{slot.surgeBonus || 20} SURGE 🔥
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium mt-0.5 truncate">
                          {slot.label}
                        </p>
                        <p className="text-[10px] text-emerald-700 font-bold mt-0.5 truncate">
                          {slot.incentiveBadge || (slot.surgeBonus ? `+₹${slot.surgeBonus} extra per order` : 'High Demand Slot')}
                        </p>
                      </div>

                      <button
                        onClick={() =>
                          booked
                            ? setConfirmAction({ type: 'cancel', gig: booking })
                            : askToBook(selectedDay, slot)
                        }
                        disabled={isSubmitting || isCheckedIn}
                        className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap shrink-0 ${
                          isCheckedIn ? 'cursor-default' : 'cursor-pointer'
                        } ${
                          booked
                            ? 'bg-emerald-600 text-white shadow-2xs'
                            : 'bg-slate-900 hover:bg-black text-white shadow-2xs active:scale-95'
                        }`}
                      >
                        {booked ? 'Booked ✓' : 'Book Gig'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: MY BOOKED SHIFTS */}
        {activeTab === 'my_gigs' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between pt-1">
              <h3 className="font-display font-black text-sm text-slate-900">
                Your Scheduled Shifts ({bookedGigs.length})
              </h3>
            </div>

            {bookedGigs.length === 0 ? (
              <div className="bg-white rounded-2xl p-8 text-center text-slate-500 border border-slate-100 space-y-2">
                <span className="material-symbols-outlined text-4xl text-slate-300">event_busy</span>
                <p className="font-bold text-sm text-slate-800">No active shifts booked</p>
                <p className="text-xs text-slate-400">
                  Book a slot from the Available Slots tab to reserve your delivery shift with surge incentives.
                </p>
                <button
                  onClick={() => setActiveTab('book')}
                  className="mt-2 px-4 py-2 bg-emerald-600 text-white text-xs font-bold rounded-xl shadow-2xs cursor-pointer"
                >
                  Browse Slots
                </button>
              </div>
            ) : (
              bookedGigs.map((gig) => {
                const isCheckedIn = gig.status === 'CHECKED_IN';
                const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
                const isToday = gig.date === todayStr;

                return (
                  <div
                    key={gig.gigId}
                    className="bg-white rounded-2xl p-4 border border-slate-100 shadow-2xs space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-black font-display text-slate-900 whitespace-nowrap">
                            {gig.timeRange}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[9px] font-black uppercase whitespace-nowrap ${
                              isCheckedIn
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-blue-100 text-blue-800'
                            }`}
                          >
                            {isCheckedIn ? 'Checked In • Working' : 'Confirmed'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 font-bold mt-0.5">
                          📅 {gig.date} {isToday ? '(Today)' : ''}
                        </p>
                        <p className="text-[11px] text-slate-400 font-medium break-words">
                          📍 Zone: <span className="text-slate-700 font-semibold">{gig.zone}</span>
                          {gig.surgeBonus > 0 && ` • +₹${gig.surgeBonus} Surge Bonus`}
                        </p>
                      </div>

                      <div className="text-right shrink-0">
                        <span className="font-mono text-xs font-black text-emerald-700">
                          {gig.gigId.slice(-6)}
                        </span>
                      </div>
                    </div>

                    {/* Actions: Check In & Cancel */}
                    <div className="flex items-center gap-2 pt-2 border-t border-slate-100">
                      {!isCheckedIn ? (
                        <>
                          <button
                            onClick={() => handleCheckInGig(gig.gigId)}
                            disabled={isSubmitting}
                            className="flex-1 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-all"
                          >
                            <span className="material-symbols-outlined text-[16px]">login</span>
                            <span>Check-In & Go Online 🚀</span>
                          </button>
                          <button
                            onClick={() => setConfirmAction({ type: 'cancel', gig })}
                            disabled={isSubmitting}
                            className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-rose-50 text-slate-600 hover:text-rose-600 text-xs font-bold transition-all cursor-pointer"
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <div className="flex items-center justify-between gap-2 w-full">
                          <div className="flex items-center gap-1.5 text-xs text-emerald-700 font-black min-w-0">
                            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping shrink-0" />
                            <span className="truncate">Shift Active • Online</span>
                          </div>
                          <button
                            onClick={() => navigate('/delivery')}
                            className="px-3 py-1.5 rounded-xl bg-slate-900 text-white text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
                          >
                            Go to Orders →
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </main>

      {/* Confirm before booking or cancelling a gig */}
      {confirmAction && (
        <div
          className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => !isSubmitting && setConfirmAction(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="gig-confirm-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-3xl max-w-sm w-full p-5 space-y-4 shadow-2xl"
          >
            <div>
              <h3 id="gig-confirm-title" className="font-display font-black text-base text-slate-900">
                {isBookConfirm ? 'Book this gig?' : 'Cancel this booking?'}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                {isBookConfirm
                  ? 'Please check the details before you confirm.'
                  : 'You will lose this shift. You can book it again if the slot is still open.'}
              </p>
            </div>

            <div className="bg-slate-50 border border-slate-100 rounded-2xl p-3.5 space-y-1.5 text-xs">
              {confirmRows.map(([label, value]) => (
                <div key={label} className="flex justify-between gap-3">
                  <span className="text-slate-500 shrink-0">{label}</span>
                  <span className="font-bold text-slate-900 text-right">{value}</span>
                </div>
              ))}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                disabled={isSubmitting}
                className="flex-1 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isBookConfirm ? 'Not Now' : 'Keep Booking'}
              </button>
              <button
                type="button"
                onClick={() =>
                  isBookConfirm
                    ? handleBookSlot(confirmAction.day, confirmAction.slot)
                    : handleCancelGig(confirmAction.gig.gigId)
                }
                disabled={isSubmitting}
                className={`flex-1 py-2.5 rounded-xl text-white text-xs font-black cursor-pointer disabled:opacity-50 ${
                  isBookConfirm ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {isSubmitting ? 'Please wait…' : isBookConfirm ? 'Yes, Book Gig' : 'Yes, Cancel It'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Nav */}
      <DeliveryBottomNav />
    </div>
  );
}
