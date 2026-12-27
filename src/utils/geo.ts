const EARTH_RADIUS_KM = 6371;
const AVG_CITY_SPEED_KMH = 22; // realistic urban delivery speed

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateEtaMinutes(
  riderLat: number,
  riderLng: number,
  targetLat: number,
  targetLng: number,
  extraBufferMinutes = 2
): number {
  const km = haversineKm(riderLat, riderLng, targetLat, targetLng);
  const travelMinutes = (km / AVG_CITY_SPEED_KMH) * 60;
  return Math.max(1, Math.round(travelMinutes + extraBufferMinutes));
}
