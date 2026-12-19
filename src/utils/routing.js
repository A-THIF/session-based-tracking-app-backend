import polyline from '@mapbox/polyline';

/** Per-provider network budget; two providers stay under the client's 15s timeout. */
export const PROVIDER_TIMEOUT_MS = 6000;

/** Matches the client's "ETA (walking)" readout. */
export const WALKING_SPEED_MPS = 1.4;

const ROUTE_MODES = {
  walking: { stadiaCosting: 'pedestrian', orsProfile: 'foot-walking' },
  driving: { stadiaCosting: 'auto', orsProfile: 'driving-car' },
};

/** Unknown modes fall back to walking, matching the client's ETA label. */
export const normalizeRouteMode = (value) => {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(ROUTE_MODES, mode)
    ? mode
    : 'walking';
};

export const routeProfileFor = (mode) => ROUTE_MODES[normalizeRouteMode(mode)];

/**
 * Missing values must be rejected: `Number(null)` is `0`, which is a valid
 * latitude and previously turned absent coordinates into the Gulf of Guinea.
 */
export const parseCoordinate = (value, min, max) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
};

export const parseRouteQuery = (query = {}) => {
  const startLat = parseCoordinate(query.startLat, -90, 90);
  const startLng = parseCoordinate(query.startLng, -180, 180);
  const endLat = parseCoordinate(query.endLat, -90, 90);
  const endLng = parseCoordinate(query.endLng, -180, 180);

  if (
    startLat === null ||
    startLng === null ||
    endLat === null ||
    endLng === null
  ) {
    return {
      ok: false,
      error: 'Valid start and end coordinates are required',
    };
  }

  return {
    ok: true,
    start: { lat: startLat, lng: startLng },
    end: { lat: endLat, lng: endLng },
    mode: normalizeRouteMode(query.mode),
  };
};

/** Great-circle distance in metres — used when both providers fail. */
export const haversineMeters = (lat1, lng1, lat2, lng2) => {
  const earthRadius = 6371000;
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(a)));
};

const assertValidPoints = (points) => {
  if (!Array.isArray(points) || points.length < 2) {
    throw new Error('Route has fewer than two points');
  }
  for (const point of points) {
    if (
      !Number.isFinite(point.latitude) ||
      !Number.isFinite(point.longitude) ||
      point.latitude < -90 ||
      point.latitude > 90 ||
      point.longitude < -180 ||
      point.longitude > 180
    ) {
      throw new Error('Route contains an invalid coordinate');
    }
  }
  return points;
};

/**
 * Valhalla-shaped response from Stadia Maps.
 *
 * `units: 'kilometers'` makes `summary.length` kilometres; the previous request
 * sent `units: 'meters'`, which Valhalla rejects as an unknown unit, so Stadia
 * failed on every call. The client expects metres.
 */
export const normalizeStadiaRoute = (data) => {
  const leg = data?.trip?.legs?.[0];
  const summary = data?.trip?.summary;

  if (!leg || typeof leg.shape !== 'string' || leg.shape.length === 0) {
    throw new Error('Stadia response missing leg shape');
  }

  let decoded;
  try {
    decoded = polyline.decode(leg.shape, 6);
  } catch {
    throw new Error('Stadia shape is not a valid polyline');
  }

  const points = assertValidPoints(
    decoded.map((pair) => ({
      latitude: Number(pair?.[0]),
      longitude: Number(pair?.[1]),
    })),
  );

  const lengthKm = Number(summary?.length);
  if (!Number.isFinite(lengthKm) || lengthKm <= 0) {
    throw new Error('Stadia response missing distance');
  }

  const distanceMeters = Math.round(lengthKm * 1000);
  const rawTime = Number(summary?.time);
  const durationSeconds =
    Number.isFinite(rawTime) && rawTime > 0
      ? Math.max(1, Math.round(rawTime))
      : Math.max(1, Math.round(distanceMeters / WALKING_SPEED_MPS));

  return {
    provider: 'stadia',
    points,
    distanceMeters,
    durationSeconds,
    isFallback: false,
  };
};

/** ORS v2 GeoJSON response (coordinates are [longitude, latitude]). */
export const normalizeOrsRoute = (data) => {
  const feature = data?.features?.[0];
  const summary = feature?.properties?.summary;
  const coordinates = feature?.geometry?.coordinates;

  if (!Array.isArray(coordinates) || coordinates.length < 2) {
    throw new Error('ORS response missing route coordinates');
  }

  const points = assertValidPoints(
    coordinates.map((pair) => ({
      latitude: Number(pair?.[1]),
      longitude: Number(pair?.[0]),
    })),
  );

  const distanceMeters = Number(summary?.distance);
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    throw new Error('ORS response missing distance');
  }

  const rawDuration = Number(summary?.duration);
  const durationSeconds =
    Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.max(1, Math.round(rawDuration))
      : Math.max(1, Math.round(distanceMeters / WALKING_SPEED_MPS));

  return {
    provider: 'ors',
    points,
    distanceMeters,
    durationSeconds,
    isFallback: false,
  };
};

export const buildStraightLineFallback = (start, end) => {
  const distanceMeters = haversineMeters(
    start.lat,
    start.lng,
    end.lat,
    end.lng,
  );

  return {
    provider: 'fallback',
    points: [
      { latitude: start.lat, longitude: start.lng },
      { latitude: end.lat, longitude: end.lng },
    ],
    distanceMeters,
    durationSeconds: Math.max(
      1,
      Math.round(distanceMeters / WALKING_SPEED_MPS),
    ),
    isFallback: true,
  };
};
