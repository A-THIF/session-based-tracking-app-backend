import { realtime } from '../config/ably.js';
import { sql } from '../db/db.js';
import {
  normalizeSessionCode,
  isValidSessionCode,
  normalizeDeviceId,
  isValidDeviceId,
  isSessionActive,
  readSessionToken,
  canAccessSessionResources,
} from '../utils/sessionAuthz.js';
import { resolveSessionIdentity } from '../services/sessionIdentity.js';

// Ably tokens never outlive the session they are scoped to.
const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;

export const generateToken = async (req, res) => {
  try {
    const sessionCode = normalizeSessionCode(req.query?.sessionCode);
    const clientId = normalizeDeviceId(req.query?.clientId);
    const sessionToken = readSessionToken(req);

    if (!isValidSessionCode(sessionCode)) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid session code' });
    }
    if (!isValidDeviceId(clientId)) {
      return res
        .status(400)
        .json({ success: false, message: 'Valid clientId required' });
    }

    const rows = await sql`
      SELECT code, host_id, host_token_hash, is_active, expires_at
      FROM sessions
      WHERE code = ${sessionCode}
      LIMIT 1
    `;
    const session = rows[0];

    if (!session) {
      return res
        .status(404)
        .json({ success: false, message: 'Session not found' });
    }

    // No token for a dead room.
    if (!isSessionActive(session)) {
      return res
        .status(403)
        .json({ success: false, message: 'Session is not active' });
    }

    // Membership is proven by the session credential, never by the claimed
    // clientId (which every member can see).
    const identity = await resolveSessionIdentity({
      session,
      sessionCode,
      token: sessionToken,
      deviceId: clientId,
    });
    if (!identity.ok) {
      return res
        .status(identity.status)
        .json({ success: false, message: identity.error });
    }

    // A credential may only request an Ably identity for itself; otherwise a
    // guest could ask for a token under the host's clientId.
    if (normalizeDeviceId(identity.deviceId) !== clientId) {
      return res.status(403).json({
        success: false,
        message: 'Credential does not authorize this clientId',
      });
    }

    // Restrict capabilities based on participant status
    const capabilities = ['subscribe', 'presence']; // Basic capabilities for all members
    if (identity.isHost || canAccessSessionResources(identity.status)) {
      capabilities.push('publish', 'history'); // Full capabilities for approved participants
    }

    const remainingMs = new Date(session.expires_at).getTime() - Date.now();
    const ttl = Math.max(1000, Math.min(MAX_TOKEN_TTL_MS, remainingMs));

    const tokenDetails = await realtime.auth.requestToken({
      clientId,
      ttl,
      capability: {
        [`session_${sessionCode}`]: capabilities,
      },
    });

    res.status(200).json({
      success: true,
      token: tokenDetails.token,
    });
  } catch (err) {
    console.error('Ably Auth Error:', err);
    res.status(500).json({ success: false, error: 'Auth failed' });
  }
};
