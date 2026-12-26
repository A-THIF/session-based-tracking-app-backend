// src/services/joinSessionTx.js
//
// Transactional body for POST /session/join.
// Kept free of top-level DB imports so unit tests can run real concurrent
// `Promise.all` joins against a fake lock-enforcing transaction client.

import {
  isHost,
  canReclaimParticipantSlot,
  generateSessionToken,
  hashSessionToken,
  expectedRejoinStatus,
} from '../utils/sessionAuthz.js';

export const MAX_SESSION_PARTICIPANTS = 5;

const ACTIVE_SLOT_EXCLUDED_STATUSES = new Set(['left', 'rejected']);

const resolveRejoinStatusTx = async (client, sessionCode, deviceId, status) => {
  if (status === 'approved' || status === 'pending') return status;
  let lastDisconnectPreviousStatus = null;
  if (status === 'disconnected') {
    const res = await client.query(
      `SELECT previous_status FROM participant_history
       WHERE session_code = $1
         AND device_id = $2
         AND new_status = 'disconnected'
       ORDER BY changed_at DESC
       LIMIT 1`,
      [sessionCode, deviceId],
    );
    lastDisconnectPreviousStatus = res.rows[0]?.previous_status ?? null;
  }
  return expectedRejoinStatus({
    currentStatus: status,
    lastDisconnectPreviousStatus,
  });
};

/**
 * Executes the join/rejoin logic inside an already-opened PostgreSQL
 * transaction (`BEGIN` ... `COMMIT`/`ROLLBACK`):
 *   1. Acquires a per-session advisory transaction lock (`pg_advisory_xact_lock`)
 *   2. Row-locks the active session row (`FOR UPDATE`)
 *   3. Verifies ownership/reclaim credentials
 *   4. Counts occupied slots (1 host + non-left/non-rejected guests)
 *   5. Inserts or updates the participant row
 */
export const executeJoinTransaction = async (
  client,
  {
    sessionCode,
    deviceId,
    displayName,
    token,
    maxParticipants = MAX_SESSION_PARTICIPANTS,
  },
) => {
  // 1. Per-session advisory lock (released automatically at COMMIT/ROLLBACK)
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    sessionCode,
  ]);

  // 2. Lock the active session row so endSession cannot race us
  const sessionRes = await client.query(
    `SELECT id, code, host_id, is_active, expires_at, started_at
     FROM sessions
     WHERE code = $1
       AND is_active = TRUE
       AND expires_at > NOW()
     FOR UPDATE`,
    [sessionCode],
  );
  const session = sessionRes.rows[0];
  if (!session) {
    return { ok: false, status: 404, body: { success: false, message: 'Invalid session' } };
  }

  // 3. Host cannot join their own session as a guest
  if (isHost(session, deviceId)) {
    return {
      ok: false,
      status: 403,
      body: {
        success: false,
        message: 'This device owns the session and cannot join as a guest',
      },
    };
  }

  // 4. Existing slot check + credential verification
  const existingRes = await client.query(
    `SELECT token_hash, status
     FROM participants
     WHERE session_code = $1 AND device_id = $2
     LIMIT 1`,
    [sessionCode, deviceId],
  );
  const existing = existingRes.rows[0] ?? null;

  if (
    existing &&
    !canReclaimParticipantSlot({
      providedToken: token,
      storedHash: existing.token_hash,
    })
  ) {
    return {
      ok: false,
      status: 403,
      body: {
        success: false,
        message: 'This device has already joined this session',
      },
    };
  }

  // 5. Enforce 5-person cap (1 host + guests occupying active slots)
  // Both brand-new joins and guests returning from 'left'/'rejected' claim a slot.
  const needsSlot =
    !existing || ACTIVE_SLOT_EXCLUDED_STATUSES.has(existing.status);
  if (needsSlot) {
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM participants
       WHERE session_code = $1
         AND status NOT IN ('left', 'rejected')`,
      [sessionCode],
    );
    const activeGuests = countRes.rows[0]?.cnt ?? 0;
    if (1 + activeGuests >= maxParticipants) {
      return {
        ok: false,
        status: 403,
        body: {
          success: false,
          error: `Session is full (maximum ${maxParticipants} people)`,
        },
      };
    }
  }

  const newToken = generateSessionToken();
  const newTokenHash = hashSessionToken(newToken);

  let upsertedRes;
  if (existing) {
    const newStatus =
      existing.status === 'left'
        ? 'pending'
        : await resolveRejoinStatusTx(client, sessionCode, deviceId, existing.status);

    upsertedRes = await client.query(
      `UPDATE participants
       SET token_hash = $1,
           status = $2,
           name = COALESCE($3, name)
       WHERE session_code = $4 AND device_id = $5
       RETURNING name, status`,
      [newTokenHash, newStatus, displayName || null, sessionCode, deviceId],
    );
  } else {
    upsertedRes = await client.query(
      `INSERT INTO participants (
         session_code, device_id, joined_at, token_hash, name, status
       )
       VALUES ($1, $2, NOW(), $3, $4, 'pending')
       RETURNING name, status`,
      [sessionCode, deviceId, newTokenHash, displayName || null],
    );
  }

  const row = upsertedRes.rows[0];
  return {
    ok: true,
    session,
    newToken,
    participantName: row?.name ?? displayName,
    effectiveStatus: row?.status ?? 'pending',
    joinEvent: existing ? 'rejoin' : 'join',
  };
};
