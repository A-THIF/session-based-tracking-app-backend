import { adjectives, nouns } from '../data/usernames.js';
import { sql } from '../db/db.js';
import {
  generateSessionToken,
  hashSessionToken,
} from '../utils/sessionAuthz.js';
import {
  normalizeIdentityUuid,
  isValidIdentityUuid,
  normalizeUsername,
  readIdentityToken,
  canUpdateIdentity,
  isUniqueViolation,
} from '../utils/identitySecurity.js';
import { logger } from '../utils/logger.js';

export const getUsernameSuggestions = async (req, res) => {
  const count = 5; 
  const suggestions = [];

  for (let i = 0; i < count; i++) {
    const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
    const noun = nouns[Math.floor(Math.random() * nouns.length)];
    const joiner = Math.random() > 0.5 ? '.' : '_';
    suggestions.push(`${adj}${joiner}${noun}`);
  }

  res.json({ suggestions });
};

/**
 * Registers a first-time identity or updates an existing one (TRC-03).
 *
 * A caller-supplied UUID is never proof of ownership: it is the public
 * TRACE device id. First registration issues an identity token (stored only
 * as a SHA-256 hash) and returns it once to the registering device. Every
 * later update must present that token; a wrong/missing token or a legacy
 * row without a stored hash is refused with a generic error.
 */
export const claimIdentityWithSql = async (req, res, { sql: db } = { sql }) => {
  const uuid = normalizeIdentityUuid(req.body?.uuid);
  const username = normalizeUsername(req.body?.username);
  const providedToken = readIdentityToken(req);

  if (!isValidIdentityUuid(uuid) || username === null) {
    return res
      .status(400)
      .json({ success: false, error: 'Valid UUID and username required' });
  }

  try {
    const identityToken = generateSessionToken();
    const traceId = `TR-${Math.floor(Math.random() * 900 + 100)}-${
      Math.random().toString(36).substring(2, 5).toUpperCase()
    }`;

    // First-time registration only. DO NOTHING guarantees an existing row is
    // never overwritten just because the caller knows its UUID.
    const inserted = await db`
      INSERT INTO users (id, username, trace_id, last_seen, identity_token_hash)
      VALUES (
        ${uuid}, ${username}, ${traceId}, NOW(),
        ${hashSessionToken(identityToken)}
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING id, username, trace_id
    `;

    if (inserted.length > 0) {
      return res.status(200).json({
        success: true,
        user: inserted[0],
        identityToken,
      });
    }

    // Existing identity: ownership must be proven by the identity token.
    const existing = await db`
      SELECT identity_token_hash FROM users WHERE id = ${uuid} LIMIT 1
    `;
    if (
      !existing[0] ||
      !canUpdateIdentity({
        providedToken,
        storedHash: existing[0].identity_token_hash,
      })
    ) {
      logger.warn('user.identity.denied', {
        requestId: req.requestId,
        httpStatus: 403,
        reason: existing[0] ? 'invalid_identity_token' : 'user_not_found',
      });
      return res
        .status(403)
        .json({ success: false, error: 'Identity could not be verified' });
    }

    const updated = await db`
      UPDATE users
      SET username = ${username}, last_seen = NOW()
      WHERE id = ${uuid}
      RETURNING id, username, trace_id
    `;
    if (updated.length === 0) {
      return res
        .status(403)
        .json({ success: false, error: 'Identity could not be verified' });
    }
    // The token is not echoed back on updates: the caller already holds it,
    // and credentials should not be repeated in response bodies.
    return res.status(200).json({
      success: true,
      user: updated[0],
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, error: 'Username taken' });
    }
    // Generic production error: never leak database details to the client.
    logger.error('user.identity.failed', {
      requestId: req.requestId,
      operation: 'user.claim_identity',
      error: err,
    });
    return res
      .status(500)
      .json({ success: false, error: 'Could not update identity' });
  }
};

export const claimIdentity = (req, res) => claimIdentityWithSql(req, res, { sql });

/**
 * Deletes an existing user identity (TRC-03 authenticated).
 *
 * Safe to retry: if the row is already gone, returns 200 `{ success: true,
 * deleted: false }` so the client can finish clearing local credentials.
 * A wrong/missing token for an existing row returns 403. Refuses deletion
 * (409) while the user is hosting or participating in an active session.
 */
export const deleteIdentityWithSql = async (req, res, { sql: db } = { sql }) => {
  const rawUuid = req.body?.uuid ?? req.get?.('x-device-id');
  const uuid = normalizeIdentityUuid(rawUuid);
  const providedToken = readIdentityToken(req);

  if (!isValidIdentityUuid(uuid)) {
    return res
      .status(400)
      .json({ success: false, error: 'Valid UUID required' });
  }

  try {
    const existing = await db`
      SELECT identity_token_hash FROM users WHERE id = ${uuid} LIMIT 1
    `;

    if (existing.length === 0) {
      return res.status(200).json({ success: true, deleted: false });
    }

    if (
      !canUpdateIdentity({
        providedToken,
        storedHash: existing[0].identity_token_hash,
      })
    ) {
      logger.warn('user.identity.delete_denied', {
        requestId: req.requestId,
        httpStatus: 403,
        reason: 'invalid_identity_token',
      });
      return res
        .status(403)
        .json({ success: false, error: 'Identity could not be verified' });
    }

    const activeHost = await db`
      SELECT code FROM sessions
      WHERE host_id = ${uuid}
        AND is_active = TRUE
        AND expires_at > NOW()
      LIMIT 1
    `;
    const activeGuest = await db`
      SELECT p.session_code
      FROM participants p
      INNER JOIN sessions s ON s.code = p.session_code
      WHERE p.device_id = ${uuid}
        AND p.status NOT IN ('left', 'rejected')
        AND s.is_active = TRUE
        AND s.expires_at > NOW()
      LIMIT 1
    `;

    if (activeHost.length > 0 || activeGuest.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'End or leave your active session before resetting identity',
      });
    }

    await db`DELETE FROM users WHERE id = ${uuid}`;
    return res.status(200).json({ success: true, deleted: true });
  } catch (err) {
    logger.error('user.identity.delete_failed', {
      requestId: req.requestId,
      operation: 'user.delete_identity',
      error: err,
    });
    return res
      .status(500)
      .json({ success: false, error: 'Could not delete identity' });
  }
};

export const deleteIdentity = (req, res) =>
  deleteIdentityWithSql(req, res, { sql });

export const getProfile = async (req, res) => {
  const { uuid } = req.query;
  try {
    // Explicit column list: credentials such as identity_token_hash must
    // never be returned by a profile read.
    const user = await sql`
      SELECT id, username, trace_id, profile_type, is_dark_theme,
             created_at, last_seen
      FROM users
      WHERE id = ${uuid}
    `;
    if (user.length === 0) return res.status(404).json({ error: "USER_NOT_FOUND" });
    res.json({ success: true, user: user[0] });
  } catch (err) {
    res.status(500).json({ error: "FETCH_FAILED" });
  }
};
