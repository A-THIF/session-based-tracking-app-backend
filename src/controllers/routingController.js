import axios from 'axios';
import polyline from '@mapbox/polyline';

// Render Environment Variables
const STADIA_KEY = process.env.STADIA_API_KEY;
const ORS_KEY = process.env.ORS_API_KEY;

// Matches the client's "ETA (walking)" readout.
const WALKING_SPEED_MPS = 1.4;

const parseCoordinate = (value, min, max) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
};

/** Great-circle distance in metres — used when both providers fail. */
const haversineMeters = (lat1, lng1, lat2, lng2) => {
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

/**
 * Waterfall Routing Logic
 * 1. Stadia Maps (auto costing)
 * 2. OpenRouteService (foot-walking profile for walking ETA)
 * 3. Straight-line fallback (with real distance/duration, never null)
 */
export const getRoutePath = async (req, res) => {
  const startLat = parseCoordinate(req.query?.startLat, -90, 90);
  const startLng = parseCoordinate(req.query?.startLng, -180, 180);
  const endLat = parseCoordinate(req.query?.endLat, -90, 90);
  const endLng = parseCoordinate(req.query?.endLng, -180, 180);

  if (
    startLat === null ||
    startLng === null ||
    endLat === null ||
    endLng === null
  ) {
    return res.status(400).json({
      error: 'Valid start and end coordinates are required',
    });
  }

  // Try Stadia Maps first
  try {
    const stadiaUrl = `https://api.stadiamaps.com/route/v1?api_key=${STADIA_KEY}`;

    const stadiaResponse = await axios.post(stadiaUrl, {
      locations: [
        { lat: startLat, lon: startLng },
        { lat: endLat, lon: endLng },
      ],
      costing: 'auto',
      units: 'meters',
    });

    const trip = stadiaResponse.data.trip;
    const leg = trip.legs[0];
    const summary = trip.summary;

    const decoded = polyline.decode(leg.shape, 6);

    const points = decoded.map((p) => ({
      latitude: p[0],
      longitude: p[1],
    }));

    return res.json({
      provider: 'stadia',
      points,
      distanceMeters: summary.length,
      durationSeconds: summary.time,
    });
  } catch (stadiaError) {
    console.error('Stadia failed:', stadiaError.message);
    console.log('Trying ORS fallback...');
  }

  // Try OpenRouteService with foot-walking profile
  try {
    // ORS v2 API uses /ors/v2/directions/{profile} format
    // foot-walking profile for walking routes (matching the "ETA (walking)" label)
    const orsUrl = `https://api.openrouteservice.org/ors/v2/directions/foot-walking`;

    const orsResponse = await axios.post(
      orsUrl,
      {
        coordinates: [
          [startLng, startLat],
          [endLng, endLat],
        ],
        format: 'geojson',
        units: 'm',
      },
      {
        headers: {
          Authorization: ORS_KEY,
          'Content-Type': 'application/json',
          Accept: 'application/json, application/geo+json',
        },
      },
    );

    const feature = orsResponse.data.features[0];
    const summary = feature.properties.summary;

    const points = feature.geometry.coordinates.map((c) => ({
      latitude: c[1],
      longitude: c[0],
    }));

    return res.json({
      provider: 'ors',
      points,
      distanceMeters: summary.distance,
      durationSeconds: summary.duration,
    });
  } catch (orsError) {
    console.error('ORS failed:', orsError.message);
    console.log('Using straight-line fallback...');
  }

  // Straight-line fallback with walking ETA
  const distanceMeters = haversineMeters(
    startLat,
    startLng,
    endLat,
    endLng,
  );

  return res.json({
    provider: 'fallback',
    points: [
      { latitude: startLat, longitude: startLng },
      { latitude: endLat, longitude: endLng },
    ],
    distanceMeters,
    durationSeconds: Math.max(
      1,
      Math.round(distanceMeters / WALKING_SPEED_MPS),
    ),
    isFallback: true,
  });
};
