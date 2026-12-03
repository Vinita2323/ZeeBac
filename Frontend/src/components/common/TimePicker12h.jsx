// 12-hour time picker with explicit AM / PM buttons.
// Value in / out is always 24-hour "HH:mm" (e.g. "23:59"), so it is a drop-in
// replacement for <input type="time"> without changing what gets saved.

const HOURS = Array.from({ length: 12 }, (_, i) => i + 1); // 1..12
const BASE_MINUTES = [...Array.from({ length: 12 }, (_, i) => i * 5), 59]; // 00,05,...,55,59

const pad = (n) => String(n).padStart(2, '0');

const parse = (value) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(value || '');
  if (!m) return { hour12: '', minute: '', period: 'AM' };
  const h24 = Math.min(23, Number(m[1]));
  return {
    hour12: h24 % 12 === 0 ? 12 : h24 % 12,
    minute: Math.min(59, Number(m[2])),
    period: h24 >= 12 ? 'PM' : 'AM',
  };
};

const build = (hour12, minute, period) => {
  if (hour12 === '' || hour12 === undefined) return '';
  let h = Number(hour12) % 12;
  if (period === 'PM') h += 12;
  return `${pad(h)}:${pad(minute === '' || minute === undefined ? 0 : minute)}`;
};

export default function TimePicker12h({ value, onChange, accent = 'purple', invalid = false }) {
  const { hour12, minute, period } = parse(value);
  const minutes = minute !== '' && !BASE_MINUTES.includes(minute)
    ? [...BASE_MINUTES, minute].sort((a, b) => a - b)
    : BASE_MINUTES;

  const accentActive = accent === 'orange'
    ? 'bg-orange-500 text-white border-orange-500'
    : 'bg-purple-600 text-white border-purple-600';

  const selectCls = `h-11 flex-1 min-w-0 px-2 bg-slate-50 border rounded-xl text-[14px] font-bold text-slate-900 outline-none focus:bg-white cursor-pointer ${
    invalid ? 'border-rose-400' : 'border-slate-200'
  }`;

  const setPart = (part, v) => {
    const next = { hour12, minute, period, [part]: v };
    // Picking a period/minute before an hour defaults the hour to 12 so the value is never half-set
    if (next.hour12 === '') next.hour12 = 12;
    onChange(build(next.hour12, next.minute, next.period));
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <select aria-label="Hour" value={hour12} onChange={(e) => setPart('hour12', Number(e.target.value))} className={selectCls}>
          {hour12 === '' && <option value="">--</option>}
          {HOURS.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
        <span className="font-black text-slate-400">:</span>
        <select aria-label="Minute" value={minute} onChange={(e) => setPart('minute', Number(e.target.value))} className={selectCls}>
          {minute === '' && <option value="">--</option>}
          {minutes.map((m) => <option key={m} value={m}>{pad(m)}</option>)}
        </select>
      </div>
      <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="AM or PM">
        {['AM', 'PM'].map((p) => (
          <button
            key={p}
            type="button"
            role="radio"
            aria-checked={period === p && hour12 !== ''}
            onClick={() => setPart('period', p)}
            className={`h-9 rounded-lg border text-[12.5px] font-black transition-all cursor-pointer ${
              period === p && hour12 !== '' ? accentActive : 'bg-white text-slate-500 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {p === 'AM' ? 'AM (Morning)' : 'PM (Evening)'}
          </button>
        ))}
      </div>
    </div>
  );
}
