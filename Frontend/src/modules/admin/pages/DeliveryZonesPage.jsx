import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'react-hot-toast';
import { MapContainer, TileLayer, Circle, CircleMarker, useMap, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import { AdminAPI } from '../../../services/api';

const DEMAND = [
  ['LOW', 'Low'],
  ['NORMAL', 'Normal'],
  ['HIGH_DEMAND', 'High demand'],
  ['SURGE', 'Surge'],
];
const EMPTY = { name: '', city: '', state: '', latitude: '', longitude: '', radiusKm: 5, localities: '', demandLevel: 'NORMAL', demandBadge: '', surgeBonus: 0, isActive: true };

const toForm = (z) => ({
  _id: z._id,
  name: z.name || '',
  city: z.city || '',
  state: z.state || '',
  latitude: z.centerCoordinates?.latitude ?? '',
  longitude: z.centerCoordinates?.longitude ?? '',
  radiusKm: z.radiusKm ?? 5,
  localities: (z.localities || []).join(', '),
  demandLevel: z.demandLevel || 'NORMAL',
  demandBadge: z.demandBadge || '',
  surgeBonus: z.surgeBonus ?? 0,
  isActive: z.isActive !== false,
});

const hasPoint = (f) => f.latitude !== '' && f.longitude !== '' && Number.isFinite(Number(f.latitude)) && Number.isFinite(Number(f.longitude));

/** Click on the map moves the zone centre. */
function PickCentre({ onPick }) {
  useMapEvents({ click: (e) => onPick(e.latlng) });
  return null;
}
function FlyTo({ lat, lng }) {
  const map = useMap();
  useEffect(() => {
    if (Number.isFinite(lat) && Number.isFinite(lng)) map.setView([lat, lng], Math.max(map.getZoom(), 12));
  }, [lat, lng, map]);
  return null;
}

/** Admin: the areas riders work in. Nothing is built in — every zone is made here. */
export default function DeliveryZonesPage() {
  const [zones, setZones] = useState([]);
  const [loading, setLoading] = useState(true);
  const [city, setCity] = useState('');
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await AdminAPI.getAdminDeliveryZones();
      if (res.success) setZones(res.data || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load zones');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const cities = useMemo(() => [...new Set(zones.map((z) => z.city).filter(Boolean))].sort(), [zones]);
  const shown = city ? zones.filter((z) => z.city === city) : zones;

  const set = (k, v) => setEditing((f) => ({ ...f, [k]: v }));

  const useMyLocation = () => {
    if (!navigator.geolocation) return toast.error('Location is not available in this browser');
    navigator.geolocation.getCurrentPosition(
      (p) => setEditing((f) => ({ ...f, latitude: +p.coords.latitude.toFixed(6), longitude: +p.coords.longitude.toFixed(6) })),
      () => toast.error('Could not get your location'),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  const save = async () => {
    const f = editing;
    if (!f.name.trim() || !f.city.trim()) return toast.error('Name and city are required');
    if (!hasPoint(f)) return toast.error('Set the zone centre: click the map or enter latitude and longitude');
    setSaving(true);
    try {
      const body = {
        name: f.name, city: f.city, state: f.state,
        latitude: Number(f.latitude), longitude: Number(f.longitude), radiusKm: Number(f.radiusKm),
        localities: f.localities, demandLevel: f.demandLevel, demandBadge: f.demandBadge,
        surgeBonus: Number(f.surgeBonus) || 0, isActive: f.isActive,
      };
      const res = f._id ? await AdminAPI.updateDeliveryZone(f._id, body) : await AdminAPI.createDeliveryZone(body);
      if (res.success) {
        toast.success(f._id ? 'Zone saved' : 'Zone created');
        setEditing(null);
        load();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save the zone');
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (z) => {
    try {
      await AdminAPI.updateDeliveryZone(z._id, { isActive: !z.isActive });
      toast.success(z.isActive ? 'Zone turned off' : 'Zone turned on');
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not update the zone');
    }
  };

  const remove = async (z) => {
    if (!window.confirm(`Delete the zone "${z.name}" in ${z.city}? This cannot be undone.`)) return;
    try {
      await AdminAPI.deleteDeliveryZone(z._id);
      toast.success('Zone deleted');
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not delete the zone');
    }
  };

  const lat = Number(editing?.latitude);
  const lng = Number(editing?.longitude);
  const point = editing && hasPoint(editing) ? [lat, lng] : null;

  return (
    <div className="space-y-5 pb-10 text-left">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-[24px] font-black text-slate-900">Delivery Zones</h1>
          <p className="text-[13px] text-slate-500">
            The areas riders work in. A rider is placed in a zone when they are inside its circle. Only zones that are on are shown in the rider app.
          </p>
        </div>
        <button onClick={() => setEditing({ ...EMPTY, city: city || '' })} className="px-3 py-2 rounded-xl bg-[#7c3aed] text-white text-[12px] font-bold flex items-center gap-1 cursor-pointer self-start sm:self-auto">
          <span className="material-symbols-outlined text-[16px]">add</span>
          New zone
        </button>
      </div>

      {cities.length > 0 && (
        <div className="flex-wrap flex gap-2">
          {[['', `All (${zones.length})`], ...cities.map((c) => [c, `${c} (${zones.filter((z) => z.city === c).length})`])].map(([k, l]) => (
            <button key={k || 'all'} onClick={() => setCity(k)} className={`px-3 py-1.5 rounded-xl text-[12px] font-bold cursor-pointer ${city === k ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>
              {l}
            </button>
          ))}
        </div>
      )}

      <div className="bg-white rounded-2xl border border-slate-200 overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead className="bg-slate-50 text-slate-500">
            <tr>
              <th className="px-3 py-2.5 text-left font-bold">Zone</th>
              <th className="px-3 py-2.5 text-left font-bold">City</th>
              <th className="px-3 py-2.5 text-left font-bold">Radius</th>
              <th className="px-3 py-2.5 text-left font-bold">Demand</th>
              <th className="px-3 py-2.5 text-left font-bold">Riders</th>
              <th className="px-3 py-2.5 text-left font-bold">Status</th>
              <th className="px-3 py-2.5 text-right font-bold">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={7} className="px-3 py-10 text-center text-slate-400">Loading…</td></tr>
            ) : shown.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-12 text-center">
                  <span className="material-symbols-outlined text-slate-300 text-[40px]">map</span>
                  <p className="font-bold text-slate-700 mt-1">No zones yet</p>
                  <p className="text-[12px] text-slate-500">Create a zone so riders can pick where they work.</p>
                </td>
              </tr>
            ) : (
              shown.map((z) => (
                <tr key={z._id} className="border-t border-slate-100 align-top">
                  <td className="px-3 py-2.5">
                    <p className="font-bold text-slate-800">{z.name}</p>
                    {z.localities?.length > 0 && <p className="text-[11px] text-slate-500 line-clamp-1">{z.localities.join(', ')}</p>}
                  </td>
                  <td className="px-3 py-2.5 text-slate-600">{[z.city, z.state].filter(Boolean).join(', ')}</td>
                  <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">{z.radiusKm} km</td>
                  <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">
                    {DEMAND.find(([k]) => k === z.demandLevel)?.[1] || '—'}
                    {z.surgeBonus > 0 && <span className="text-emerald-700 font-bold"> · +₹{z.surgeBonus}</span>}
                  </td>
                  <td className="px-3 py-2.5 text-slate-600">{z.ridersCount || 0}</td>
                  <td className="px-3 py-2.5">
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${z.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{z.isActive ? 'On' : 'Off'}</span>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex justify-end gap-1.5">
                      <button onClick={() => setEditing(toForm(z))} className="px-2.5 py-1 rounded-lg border border-slate-200 font-bold text-slate-700 cursor-pointer">Edit</button>
                      <button onClick={() => toggle(z)} className="px-2.5 py-1 rounded-lg border border-slate-200 font-bold text-slate-700 cursor-pointer">{z.isActive ? 'Turn off' : 'Turn on'}</button>
                      <button
                        onClick={() => remove(z)}
                        disabled={z.ridersCount > 0}
                        title={z.ridersCount > 0 ? 'Riders work in this zone. Turn it off instead.' : 'Delete zone'}
                        className="px-2.5 py-1 rounded-lg border border-rose-200 font-bold text-rose-600 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {editing && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={() => !saving && setEditing(null)}>
          <div className="bg-white w-full sm:max-w-3xl max-h-[92dvh] overflow-y-auto rounded-t-2xl sm:rounded-2xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="font-black text-[18px] text-slate-900">{editing._id ? 'Edit zone' : 'New zone'}</h2>
              <button onClick={() => setEditing(null)} className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center cursor-pointer">
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <div className="grid sm:grid-cols-2 gap-4">
              <div className="space-y-3">
                <Field label="Zone name *"><input value={editing.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Vijay Nagar" className={inputCls} /></Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="City *"><input value={editing.city} onChange={(e) => set('city', e.target.value)} list="zone-cities" className={inputCls} /></Field>
                  <Field label="State"><input value={editing.state} onChange={(e) => set('state', e.target.value)} className={inputCls} /></Field>
                </div>
                <datalist id="zone-cities">{cities.map((c) => <option key={c} value={c} />)}</datalist>
                <div className="grid grid-cols-3 gap-2">
                  <Field label="Latitude *"><input type="number" step="any" value={editing.latitude} onChange={(e) => set('latitude', e.target.value)} className={inputCls} /></Field>
                  <Field label="Longitude *"><input type="number" step="any" value={editing.longitude} onChange={(e) => set('longitude', e.target.value)} className={inputCls} /></Field>
                  <Field label="Radius (km) *"><input type="number" min="1" max="50" step="0.5" value={editing.radiusKm} onChange={(e) => set('radiusKm', e.target.value)} className={inputCls} /></Field>
                </div>
                <button type="button" onClick={useMyLocation} className="text-[12px] font-bold text-[#7c3aed] flex items-center gap-1 cursor-pointer">
                  <span className="material-symbols-outlined text-[16px]">my_location</span>
                  Use my current location
                </button>
                <Field label="Localities (comma separated)"><input value={editing.localities} onChange={(e) => set('localities', e.target.value)} className={inputCls} /></Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Demand">
                    <select value={editing.demandLevel} onChange={(e) => set('demandLevel', e.target.value)} className={inputCls}>
                      {DEMAND.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </Field>
                  <Field label="Surge bonus (₹)"><input type="number" min="0" value={editing.surgeBonus} onChange={(e) => set('surgeBonus', e.target.value)} className={inputCls} /></Field>
                </div>
                <Field label="Badge shown to riders"><input value={editing.demandBadge} onChange={(e) => set('demandBadge', e.target.value)} placeholder="e.g. High Demand 🔥" className={inputCls} /></Field>
                <label className="flex items-center gap-2 text-[13px] font-bold text-slate-700 cursor-pointer">
                  <input type="checkbox" checked={editing.isActive} onChange={(e) => set('isActive', e.target.checked)} />
                  Zone is on (shown to riders)
                </label>
              </div>

              <div className="space-y-1.5">
                <p className="text-[12px] font-bold text-slate-600">Click the map to set the centre</p>
                <div className="h-[320px] rounded-xl overflow-hidden border border-slate-200">
                  <MapContainer center={point || [22.5, 79]} zoom={point ? 12 : 5} className="h-full w-full">
                    <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" attribution="&copy; OpenStreetMap" />
                    <PickCentre onPick={({ lat: a, lng: b }) => setEditing((f) => ({ ...f, latitude: +a.toFixed(6), longitude: +b.toFixed(6) }))} />
                    {point && <FlyTo lat={lat} lng={lng} />}
                    {point && (
                      <>
                        <Circle center={point} radius={(Number(editing.radiusKm) || 0) * 1000} pathOptions={{ color: '#7c3aed', fillOpacity: 0.12 }} />
                        <CircleMarker center={point} radius={6} pathOptions={{ color: '#7c3aed', fillColor: '#7c3aed', fillOpacity: 1 }} />
                      </>
                    )}
                  </MapContainer>
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setEditing(null)} disabled={saving} className="px-4 py-2 rounded-xl border border-slate-200 text-[13px] font-bold text-slate-700 cursor-pointer">Cancel</button>
              <button onClick={save} disabled={saving} className="px-4 py-2 rounded-xl bg-[#7c3aed] text-white text-[13px] font-bold cursor-pointer disabled:opacity-60">
                {saving ? 'Saving…' : editing._id ? 'Save zone' : 'Create zone'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const inputCls = 'w-full px-3 py-2 rounded-xl border border-slate-200 text-[13px] focus:outline-none focus:border-[#7c3aed]';
function Field({ label, children }) {
  return (
    <label className="block space-y-1">
      <span className="text-[11.5px] font-bold text-slate-600">{label}</span>
      {children}
    </label>
  );
}
