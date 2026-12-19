import { useEffect } from 'react';
import { MapContainer, TileLayer, Marker, Popup, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

const riderDotIcon = L.divIcon({
  className: 'rider-pin-dot',
  html: '<div style="width:14px;height:14px;border-radius:9999px;background:#2563eb;border:3px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.35);"></div>',
  iconSize: [14, 14],
  iconAnchor: [7, 7],
});

function FitView({ drop, rider }) {
  const map = useMap();
  useEffect(() => {
    const t = setTimeout(() => map.invalidateSize(), 150);
    if (drop && rider) {
      const bounds = L.latLngBounds([
        [drop.lat, drop.lng],
        [rider.lat, rider.lng],
      ]);
      map.fitBounds(bounds, { padding: [28, 28], maxZoom: 16 });
    } else if (drop) {
      map.setView([drop.lat, drop.lng], 16);
    }
    return () => clearTimeout(t);
  }, [map, drop?.lat, drop?.lng, rider?.lat, rider?.lng]);
  return null;
}

export default function RiderDropPinMap({ dropCoords, riderCoords, customerName = 'Customer', height = 160 }) {
  if (!dropCoords || !Number.isFinite(dropCoords.lat) || !Number.isFinite(dropCoords.lng)) {
    return null;
  }

  const validRider =
    riderCoords &&
    Number.isFinite(riderCoords.lat) &&
    Number.isFinite(riderCoords.lng) &&
    !(riderCoords.lat === 0 && riderCoords.lng === 0)
      ? riderCoords
      : null;

  return (
    <div
      className="rounded-2xl overflow-hidden border border-emerald-300 shadow-xs relative z-0"
      style={{ height }}
    >
      <MapContainer
        center={[dropCoords.lat, dropCoords.lng]}
        zoom={16}
        scrollWheelZoom={false}
        style={{ height: '100%', width: '100%' }}
      >
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        <FitView drop={dropCoords} rider={validRider} />
        <Marker position={[dropCoords.lat, dropCoords.lng]}>
          <Popup>Drop: {customerName}</Popup>
        </Marker>
        {validRider && (
          <Marker position={[validRider.lat, validRider.lng]} icon={riderDotIcon}>
            <Popup>Your Location</Popup>
          </Marker>
        )}
      </MapContainer>
    </div>
  );
}
