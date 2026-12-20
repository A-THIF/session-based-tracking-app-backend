import { sql } from '../db/db.js';
import {
  normalizeDeviceId,
  isValidDeviceId,
  hasValidHost,
  verifySessionToken,
  canAccessSessionResources,
  isValidParticipantStatus,
} from '../utils/sessionAuthz.js';

/**
 * Resolves who is calling, from a credential rather than from a claimed id.
 *
 * The device id alone cannot prove identity: it is handed to the client at
 * join time and broadcast to every member as the Ably `clientId`. A session
 * token is issued once (host) or at join (guest), stored only as a SHA-256
 * hash, and is the only thing accepted as proof here.
 *
 * Returns `{ ok: true, deviceId, isHost }` or `{ ok: false, status, error }`.
 * Existing sessions created before tokens existed have a null hash and
 * therefore fail closed.
 */
export const resolveSessionIdentity = async ({
  session,
  sessionCode,
  token,
  deviceId,
  requireApproved = true,
  sqlClient = sql,
}) => {
  if (typeof token !== 'string' || token.length === 0) {
    return { ok: false, status: 401, error: 'Session credential required' };
  }

  if (
    session?.host_token_hash &&
    verifySessionToken(token, session.host_token_hash)
  ) {
    if (!hasValidHost(session)) {
      return { ok: false, status: 403, error: 'Session owner cannot be verified' };
    }
    return { ok: true, deviceId: session.host_id, isHost: true, status: 'host' };
  }

  if (!isValidDeviceId(deviceId)) {
    return { ok: false, status: 401, error: 'Valid deviceId required' };
  }

  const normalized = normalizeDeviceId(deviceId);
  const rows = await sqlClient`
    SELECT token_hash, status FROM participants
    WHERE session_code = ${sessionCode} AND device_id = ${normalized}
    LIMIT 1
  `;

  if (!rows[0] || !verifySessionToken(token, rows[0].token_hash)) {
    return { ok: false, status: 403, error: 'Not a member of this session' };
  }

  const status = rows[0].status;

  // Rejected and left participants are never authorized to access session
  // resources or obtain Ably tokens.
  if (status === 'rejected' || status === 'left') {
    return { ok: false, status: 403, error: 'Participant access not authorized' };
  }

  // Protected REST endpoints (routing, session details, history) default to
  // requiring approval. Ably token issuance explicitly passes
  // `requireApproved: false` and applies narrower per-status permissions.
  if (requireApproved && !isValidParticipantStatus(status)) {
    return { ok: false, status: 403, error: 'Participant access not authorized' };
  }

  return { ok: true, deviceId: normalized, isHost: false, status };
};
