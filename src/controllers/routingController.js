import axios from 'axios';
import { sql } from '../db/db.js';
import {
  normalizeSessionCode,
  isValidSessionCode,
  normalizeDeviceId,
  readSessionToken,
  isSessionActive,
} from '../utils/sessionAuthz.js';
import { resolveSessionIdentity } from '../services/sessionIdentity.js';
import {
  PROVIDER_TIMEOUT_MS,
  parseRouteQuery,
  routeProfileFor,
  normalizeStadiaRoute,
  normalizeOrsRoute,
  buildStraightLineFallback,
} from '../utils/routing.js';

const STADIA_ROUTE_URL = 'https://api.stadiamaps.com/route/v1';
const ORS_DIRECTIONS_URL = 'https://api.openrouteservice.org/v2/directions';

/**
 * Routing is paid provider capacity — only members of a live session may use
 * it. Authorization runs before any provider request, mirroring the session
 * endpoints: a valid credential for the session code is required.
 */
const authorizeRouteRequest = async (req) => {
  const sessionCode = normalizeSessionCode(req.query?.sessionCode);
  if (!isValidSessionCode(sessionCode)) {
    return { ok: false, status: 400, error: 'Valid sessionCode required' };
  }

  const token = readSessionToken(req);
  const deviceId = normalizeDeviceId(
    req.query?.deviceId ?? req.get('x-device-id'),
  );

  const rows = await sql`
    SELECT id, code, host_id, host_token_hash, is_active, expires_at
    FROM sessions
    WHERE code = ${sessionCode}
    LIMIT 1
  `;
  const session = rows[0];
  if (!session) {
    return { ok: false, status: 404, error: 'Session not found' };
  }

  const identity = await resolveSessionIdentity({
    session,
    sessionCode,
    token,
    deviceId,
  });
  if (!identity.ok) {
    return { ok: false, status: identity.status, error: identity.error };
  }

  if (!isSessionActive(session)) {
    return { ok: false, status: 410, error: 'Session is no longer active' };
  }

  // Routing is only for members the host has admitted.
  if (!identity.isHost) {
    const rows = await sql`
      SELECT status FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${identity.deviceId}
      LIMIT 1
    `;
    if (rows[0]?.status !== 'approved') {
      return {
        ok: false,
        status: 403,
        error: 'Participant is not approved for this session',
      };
    }
  }

  return { ok: true, sessionCode, identity };
};

/**
 * Waterfall Routing Logic
 * 1. Stadia Maps (Valhalla) — costing depends on the requested mode
 * 2. OpenRouteService (v2 directions, matching profile)
 * 3. Straight-line fallback, explicitly flagged `isFallback: true`
 */
export const getRoutePath = async (req, res) => {
  const parsed = parseRouteQuery(req.query);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  let auth;
  try {
    auth = await authorizeRouteRequest(req);
  } catch (err) {
    console.error('Route authorization failed:', err.message);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const { start, end, mode } = parsed;
  const profile = routeProfileFor(mode);
  const stadiaKey = (process.env.STADIA_API_KEY || '').trim();
  const orsKey = (process.env.ORS_API_KEY || '').trim();

  res.set('Cache-Control', 'no-store');

  if (stadiaKey) {
    try {
      const { data } = await axios.post(
        STADIA_ROUTE_URL,
        {
          locations: [
            { lat: start.lat, lon: start.lng },
            { lat: end.lat, lon: end.lng },
          ],
          costing: profile.stadiaCosting,
          units: 'kilometers',
        },
        {
          params: { api_key: stadiaKey },
          timeout: PROVIDER_TIMEOUT_MS,
        },
      );
      const route = normalizeStadiaRoute(data);
      return res.json({ ...route, mode });
    } catch (stadiaError) {
      console.error('Stadia failed:', stadiaError.message);
      console.log('Trying ORS fallback...');
    }
  } else {
    console.warn('Stadia routing skipped: STADIA_API_KEY is not configured');
  }

  if (orsKey) {
    try {
      // ORS v2 path: /v2/directions/{profile}. The previous URL had an extra
      // `/ors` segment and always returned 404.
      const { data } = await axios.post(
        `${ORS_DIRECTIONS_URL}/${profile.orsProfile}`,
        {
          coordinates: [
            [start.lng, start.lat],
            [end.lng, end.lat],
          ],
          format: 'geojson',
          units: 'm',
        },
        {
          headers: {
            Authorization: orsKey,
            'Content-Type': 'application/json',
            Accept: 'application/json, application/geo+json',
          },
          timeout: PROVIDER_TIMEOUT_MS,
        },
      );
      const route = normalizeOrsRoute(data);
      return res.json({ ...route, mode });
    } catch (orsError) {
      console.error('ORS failed:', orsError.message);
      console.log('Using straight-line fallback...');
    }
  } else {
    console.warn('ORS routing skipped: ORS_API_KEY is not configured');
  }

  return res.json({ ...buildStraightLineFallback(start, end), mode });
};
