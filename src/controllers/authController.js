import { realtime } from '../config/ably.js';
import { sql } from '../db/db.js';
import {
  normalizeSessionCode,
  isValidSessionCode,
  normalizeDeviceId,
  isValidDeviceId,
  isSessionActive,
  readSessionToken,
  ablyCapabilityMapForMember,
  ablyLifecycleChannelName,
  ablyLocationChannelName,
  buildAblyTokenResponse,
} from '../utils/sessionAuthz.js';
import { resolveSessionIdentity } from '../services/sessionIdentity.js';
import { logger, setLogContext } from '../utils/logger.js';

// Ably tokens never outlive the session they are scoped to.
const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;

export const generateToken = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.query?.sessionCode);
  const clientId = normalizeDeviceId(req.query?.clientId);
  const sessionToken = readSessionToken(req);

  setLogContext(req, {
    sessionCode: isValidSessionCode(sessionCode) ? sessionCode : undefined,
  });

  if (!isValidSessionCode(sessionCode)) {
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      httpStatus: 400,
      reason: 'invalid_session_code',
      locationAccess: 'denied',
    });
    return res
      .status(400)
      .json({ success: false, message: 'Invalid session code' });
  }
  if (!isValidDeviceId(clientId)) {
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      sessionCode,
      httpStatus: 400,
      reason: 'invalid_client_id',
      locationAccess: 'denied',
    });
    return res
      .status(400)
      .json({ success: false, message: 'Valid clientId required' });
  }

  logger.info('auth.ably_token.requested', {
    requestId: req.requestId,
    sessionCode,
  });

  let session;
  try {
    const rows = await sql`
      SELECT code, host_id, host_token_hash, is_active, expires_at
      FROM sessions
      WHERE code = ${sessionCode}
      LIMIT 1
    `;
    session = rows[0];
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'auth.find_session',
      sessionCode,
      error: err,
    });
    return res.status(500).json({ success: false, error: 'Auth failed' });
  }

  if (!session) {
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      sessionCode,
      httpStatus: 404,
      reason: 'session_not_found',
      locationAccess: 'denied',
    });
    return res
      .status(404)
      .json({ success: false, message: 'Session not found' });
  }

  // No token for a dead room.
  if (!isSessionActive(session)) {
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      sessionCode,
      httpStatus: 403,
      reason: 'session_inactive_or_expired',
      locationAccess: 'denied',
    });
    return res
      .status(403)
      .json({ success: false, message: 'Session is not active' });
  }

  let identity;
  try {
    // Membership is proven by the session credential, never by the claimed
    // clientId (which every member can see). Pending/disconnected guests are
    // allowed through with subscribe/presence-only capabilities so they can
    // wait for approval and session start; rejected/left remain denied.
    identity = await resolveSessionIdentity({
      session,
      sessionCode,
      token: sessionToken,
      deviceId: clientId,
      requireApproved: false,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'auth.resolve_identity',
      sessionCode,
      error: err,
    });
    return res.status(500).json({ success: false, error: 'Auth failed' });
  }

  if (!identity.ok) {
    setLogContext(req, { role: 'unknown', status: 'denied' });
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      sessionCode,
      httpStatus: identity.status,
      reason: identity.error,
      locationAccess: 'denied',
    });
    return res
      .status(identity.status)
      .json({ success: false, message: identity.error });
  }

  const role = identity.isHost ? 'host' : 'guest';
  setLogContext(req, { role, status: identity.status });

  // A credential may only request an Ably identity for itself; otherwise a
  // guest could ask for a token under the host's clientId.
  if (normalizeDeviceId(identity.deviceId) !== clientId) {
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      sessionCode,
      role,
      status: identity.status,
      httpStatus: 403,
      reason: 'client_id_mismatch',
      locationAccess: 'denied',
    });
    return res.status(403).json({
      success: false,
      message: 'Credential does not authorize this clientId',
    });
  }

  // Lifecycle events and peer locations live on separate channels.
  // Pending/disconnected guests only get subscribe/presence on the
  // lifecycle channel; the location channel is absent from their map, so
  // Ably denies any subscribe/publish there. Rejected/left get no token.
  const capabilityMap = ablyCapabilityMapForMember({
    sessionCode,
    isHost: identity.isHost,
    status: identity.status,
  });
  if (!capabilityMap) {
    logger.warn('auth.ably_token.denied', {
      requestId: req.requestId,
      sessionCode,
      role,
      status: identity.status,
      httpStatus: 403,
      reason: 'no_ably_capabilities',
      locationAccess: 'denied',
    });
    return res.status(403).json({
      success: false,
      message: 'Participant access not authorized',
    });
  }
  const capabilities =
    capabilityMap[ablyLifecycleChannelName(sessionCode)] ?? [];
  const locationCapabilities =
    capabilityMap[ablyLocationChannelName(sessionCode)] ?? null;
  const locationAccess = locationCapabilities ? 'granted' : 'denied';

  const remainingMs = new Date(session.expires_at).getTime() - Date.now();
  const ttl = Math.max(1000, Math.min(MAX_TOKEN_TTL_MS, remainingMs));

  try {
    const tokenDetails = await realtime.auth.requestToken({
      clientId,
      ttl,
      capability: capabilityMap,
    });

    logger.info('auth.ably_token.issued', {
      requestId: req.requestId,
      sessionCode,
      role,
      status: identity.status,
      locationAccess,
      ttlMs: ttl,
      lifecycleCapabilities: capabilities,
      locationCapabilities,
    });

    res.status(200).json(
      buildAblyTokenResponse({
        tokenDetails,
        capabilities,
        locationCapabilities,
      })
    );
  } catch (err) {
    logger.error('ably.token.failed', {
      requestId: req.requestId,
      sessionCode,
      role,
      status: identity.status,
      locationAccess,
      error: err,
    });
    res.status(500).json({ success: false, error: 'Auth failed' });
  }
};
