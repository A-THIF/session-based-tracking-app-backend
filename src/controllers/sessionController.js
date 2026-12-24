import crypto from 'crypto';
import { sql } from '../db/db.js';
import {
  normalizeSessionCode,
  isValidSessionCode,
  normalizeDeviceId,
  isValidDeviceId,
  isSessionActive,
  hasValidHost,
  isHost,
  sanitizeLogField,
  verifyAblySignature,
  webhookSigningConfigIssues,
  webhookReplayKey,
  createWebhookReplayGuard,
  generateSessionToken,
  hashSessionToken,
  verifySessionToken,
  canReclaimParticipantSlot,
  readSessionToken,
  extractPresenceEvents,
  decidePresenceAction,
  expectedRejoinStatus,
} from '../utils/sessionAuthz.js';
import {
  purgeSession,
  publishSessionEnded,
  publishSessionStarted,
  publishParticipantStatus,
} from '../services/sessionLifecycle.js';
import { resolveSessionIdentity } from '../services/sessionIdentity.js';
import { logger, setLogContext } from '../utils/logger.js';

/** Columns safe to expose to a session member — never credentials. */
const findSession = async (code) => {
  const rows = await sql`
    SELECT id, code, host_id, host_token_hash, duration_minutes, expires_at,
           created_at, is_active, started_at
    FROM sessions
    WHERE code = ${code}
    LIMIT 1
  `;
  return rows[0] ?? null;
};

/**
 * Works out which status a rejoining participant should land in.
 *
 * Approved stays approved, pending stays pending and a left participant
 * starts over as pending. A disconnected participant is restored to approved
 * only when they were approved immediately before disconnecting; otherwise
 * they must be approved again.
 */
const resolveRejoinStatus = async (sessionCode, deviceId, status) => {
  if (status === 'approved' || status === 'pending') return status;
  let lastDisconnectPreviousStatus = null;
  if (status === 'disconnected') {
    const lastDisconnect = await sql`
      SELECT previous_status FROM participant_history
      WHERE session_code = ${sessionCode}
        AND device_id = ${deviceId}
        AND new_status = 'disconnected'
      ORDER BY changed_at DESC
      LIMIT 1
    `;
    lastDisconnectPreviousStatus = lastDisconnect[0]?.previous_status ?? null;
  }
  return expectedRejoinStatus({
    currentStatus: status,
    lastDisconnectPreviousStatus,
  });
};

/** Host-provided bearer credential, verified against the stored hash. */
const isAuthorizedHostToken = (session, token) =>
  hasValidHost(session) &&
  Boolean(session.host_token_hash) &&
  verifySessionToken(token, session.host_token_hash);

/**
 * Session credentials never leave the server: the host id could be used to
 * impersonate the host in `endSession`, and the token hash is a credential.
 */
const toPublicSession = (session) => {
  const safe = { ...session };
  delete safe.host_id;
  delete safe.host_token_hash;
  return safe;
};

export const createSession = async (req, res) => {
  const requestedDuration = req.body?.duration ?? 60;
  const duration = Number(requestedDuration);
  const deviceId = normalizeDeviceId(req.body?.deviceId);
  setLogContext(req, { role: 'host' });

  if (!Number.isInteger(duration) || duration < 1 || duration > 1440) {
    return res.status(400).json({
      error: 'Invalid duration: expected whole minutes between 1 and 1440',
    });
  }

  // The host identity is the session's only end credential, so a session
  // must never be created without one.
  if (!isValidDeviceId(deviceId)) {
    return res.status(400).json({ error: 'Valid deviceId required' });
  }

  const code = crypto.randomBytes(3).toString('hex').toUpperCase();

  // The host credential is returned exactly once, to the creating device.
  // Only its hash is stored, so a database leak cannot be replayed.
  const token = generateSessionToken();

  try {
    const result = await sql`
      INSERT INTO sessions (
        code, duration_minutes, expires_at, host_id, host_token_hash
      )
      VALUES (
        ${code},
        ${duration},
        NOW() + (${duration} * INTERVAL '1 minute'),
        ${deviceId},
        ${hashSessionToken(token)}
      )
      RETURNING code, expires_at
    `;
    setLogContext(req, { sessionCode: result[0].code, role: 'host', status: 'host' });
    logger.info('session.created', {
      requestId: req.requestId,
      sessionCode: result[0].code,
      role: 'host',
      durationMinutes: duration,
      expiresAt: result[0].expires_at,
    });
    res.status(201).json({
      sessionCode: result[0].code,
      expiresAt: result[0].expires_at,
      token,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.create',
      sessionCode: code,
      role: 'host',
      error: err,
    });
    // F-10: log the cause (above) but never echo exception details to clients.
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const joinSession = async (req, res, next) => {
  const sessionCode = normalizeSessionCode(req.body?.code);
  const deviceId = normalizeDeviceId(req.body?.deviceId);
  const displayName = sanitizeLogField(req.body?.name, 100);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res
      .status(400)
      .json({ success: false, message: 'Invalid session code' });
  }
  if (!isValidDeviceId(deviceId)) {
    return res
      .status(400)
      .json({ success: false, message: 'Valid deviceId required' });
  }

  try {
    const session = await sql`
      SELECT id, code, host_id, is_active, expires_at, started_at FROM sessions
      WHERE code = ${sessionCode}
      AND is_active = TRUE
      AND expires_at > NOW()
      LIMIT 1
    `;

    if (session.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: 'Invalid session' });
    }

    // Joining with the host's device id would otherwise create a participant
    // row for the host and let a guest obtain an Ably token for that
    // `clientId` — enough to fake a host "leave" and purge the session.
    if (isHost(session[0], deviceId)) {
      return res.status(403).json({
        success: false,
        message: 'This device owns the session and cannot join as a guest',
      });
    }

    // Membership row + this device's own credential. A device that is
    // already a member must prove it holds the existing credential before
    // it can rotate it: otherwise any member could rejoin under another
    // member's device id and take their session over.
    const existing = await sql`
      SELECT token_hash, status FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${deviceId}
      LIMIT 1
    `;

    if (
      existing[0] &&
      !canReclaimParticipantSlot({
        providedToken: token,
        storedHash: existing[0].token_hash,
      })
    ) {
      // Every existing row requires its own credential. Legacy rows with
      // `token_hash IS NULL` can never satisfy this check, so they fail
      // closed rather than letting a caller claim an existing (possibly
      // approved) participant slot by device id alone. The host can remove
      // the legacy row (reject) and the device can then join fresh.
      return res.status(403).json({
        success: false,
        message: 'This device has already joined this session',
      });
    }

    const newToken = generateSessionToken();
    
    // Handle reconnections properly - preserve status if reconnecting, reset only for first-time joins
    // Declared here: the value is read below after the if/else.
    let upserted;
    if (existing[0]) {
      // Reconnecting participant - preserve status if allowed. A guest who
      // dropped while pending returns as pending; one who dropped while
      // approved keeps approval.
      const newStatus = existing[0].status === 'left'
        ? 'pending'
        : await resolveRejoinStatus(sessionCode, deviceId, existing[0].status);
      
      upserted = await sql`
        INSERT INTO participants (
          session_code, device_id, joined_at, token_hash, name, status
        )
        VALUES (
          ${sessionCode}, ${deviceId}, NOW(), ${hashSessionToken(newToken)},
          ${displayName || null}, ${newStatus}
        )
        ON CONFLICT (session_code, device_id)
        DO UPDATE SET
          token_hash = EXCLUDED.token_hash,
          status = ${newStatus},
          name = COALESCE(EXCLUDED.name, participants.name)
        RETURNING name, status
      `;
    } else {
      // First-time join
      upserted = await sql`
        INSERT INTO participants (
          session_code, device_id, joined_at, token_hash, name, status
        )
        VALUES (
          ${sessionCode}, ${deviceId}, NOW(), ${hashSessionToken(newToken)},
          ${displayName || null}, 'pending'
        )
        ON CONFLICT (session_code, device_id)
        DO UPDATE SET
          token_hash = EXCLUDED.token_hash,
          status = 'pending',
          name = COALESCE(EXCLUDED.name, participants.name)
        RETURNING name, status
      `;
    }

    const participantName = upserted[0]?.name ?? displayName;
    const effectiveStatus = upserted[0]?.status ?? 'pending';
    const joinEvent = existing[0] ? 'rejoin' : 'join';
    setLogContext(req, { sessionCode, role: 'guest', status: effectiveStatus });

    const notified = await publishParticipantStatus(sessionCode, {
      deviceId,
      name: participantName || '',
      status: effectiveStatus,
      event: joinEvent,
    });
    logger.info('session.join.requested', {
      requestId: req.requestId,
      sessionCode,
      role: 'guest',
      status: effectiveStatus,
      joinType: joinEvent,
      sessionStarted: Boolean(session[0].started_at),
      notified,
    });
    if (!notified) {
      logger.warn('ably.publish.not_delivered', {
        requestId: req.requestId,
        sessionCode,
        role: 'guest',
        status: effectiveStatus,
        operation: joinEvent,
      });
    }

    res.status(200).json({
      success: true,
      session: { code: session[0].code, id: session[0].id },
      token: newToken,
      status: effectiveStatus,
      sessionStarted: Boolean(session[0].started_at),
      notified,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.join',
      sessionCode,
      role: 'guest',
      error: err,
    });
    next(err);
  }
};

export const endSession = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.body?.code);
  const deviceId = normalizeDeviceId(req.body?.deviceId);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // Fail closed: a session whose host was never recorded cannot prove
    // ownership, so nobody is allowed to terminate it. Holding the host
    // token — not merely knowing the host's device id — is the credential.
    if (!hasValidHost(session)) {
      return res
        .status(403)
        .json({ error: 'Session owner cannot be verified' });
    }
    if (
      !session.host_token_hash ||
      !verifySessionToken(token, session.host_token_hash)
    ) {
      return res
        .status(403)
        .json({ error: 'Only the session host can end this session' });
    }
    if (isValidDeviceId(deviceId) && deviceId !== session.host_id) {
      return res
        .status(403)
        .json({ error: 'Session credential does not match this device' });
    }

    if (!isSessionActive(session)) {
      // Idempotent: already ended or expired, nothing left to purge.
      return res
        .status(200)
        .json({ success: true, message: 'Session already ended' });
    }

    await purgeSession(sessionCode);
    const notified = await publishSessionEnded(
      `session_${sessionCode}`,
      'manual_termination',
    );
    setLogContext(req, { sessionCode, role: 'host', status: 'ended' });
    logger.info('session.ended', {
      requestId: req.requestId,
      sessionCode,
      role: 'host',
      reason: 'manual_termination',
      notified,
    });

    res.status(200).json({
      success: true,
      message: 'All session data purged.',
      notified,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.end',
      sessionCode,
      role: 'host',
      error: err,
    });
    res.status(500).json({ error: 'Internal Server Error during purge' });
  }
};

export const logAuditError = async (req, res) => {
  // Unauthenticated by design (this is the client's crash reporter), so
  // every field is sanitised to prevent log forging / log flooding.
  const event = sanitizeLogField(req.body?.event, 64);
  const session = sanitizeLogField(req.body?.session, 16);
  const message = sanitizeLogField(req.body?.message, 500);
  const device = sanitizeLogField(req.body?.device, 100);
  const timestamp = sanitizeLogField(req.body?.timestamp, 40);

  console.warn(`
    [REMOTE_AUDIT] ----------------------------
    EVENT:     ${event}
    SESSION:   ${session || 'N/A'}
    DEVICE:    ${device || 'Unknown'}
    TIME:      ${timestamp}
    MESSAGE:   ${message}
    -------------------------------------------
  `);

  res.status(200).json({ success: true });
};

export const getSessionDetails = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.params?.code);
  // The credential travels in a header when possible so it never lands in a
  // URL that proxies may log.
  const token = readSessionToken(req);
  const deviceId = normalizeDeviceId(
    req.query?.deviceId ?? req.get('x-device-id'),
  );

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // Authorization before anything else: no path, no session rows, no
    // hints about whether the room exists. Guests must be approved.
    const identity = await resolveSessionIdentity({
      session,
      sessionCode,
      token,
      deviceId,
    });
    if (!identity.ok) {
      return res.status(identity.status).json({ error: identity.error });
    }

    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }

    // Scoped to the caller: a guest only ever sees their own breadcrumbs.
    const path = await sql`
      SELECT latitude, longitude, recorded_at
      FROM location_history
      WHERE session_code = ${sessionCode}
        AND device_id = ${identity.deviceId}
      ORDER BY recorded_at ASC
    `;

    let participantStatus = 'host';
    if (!identity.isHost) {
      const statusRows = await sql`
        SELECT status FROM participants
        WHERE session_code = ${sessionCode} AND device_id = ${identity.deviceId}
        LIMIT 1
      `;
      participantStatus = statusRows[0]?.status ?? 'none';
    }

    res.json({
      session: toPublicSession(session),
      path,
      participantStatus,
      sessionStarted: Boolean(session.started_at),
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.details',
      sessionCode,
      error: err,
    });
    res.status(500).json({ error: 'Failed to fetch history' });
  }
};

/**
 * Host-only: approve or deny a participant. Approving updates the row and
 * broadcasts the new status to the guest's Ably connection; denying removes
 * the membership so the credential can no longer authorize room access.
 */
export const approveParticipant = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.body?.code);
  const targetDeviceId = normalizeDeviceId(req.body?.deviceId);
  const approve = req.body?.approve !== false;
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!isValidDeviceId(targetDeviceId)) {
    return res.status(400).json({ error: 'Valid participant deviceId required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!isAuthorizedHostToken(session, token)) {
      return res
        .status(403)
        .json({ error: 'Only the session host can approve participants' });
    }
    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }
    if (targetDeviceId === session.host_id) {
      return res
        .status(400)
        .json({ error: 'The host is not a participant request' });
    }

    if (approve) {
      const existing = await sql`
        SELECT status FROM participants
        WHERE session_code = ${sessionCode} AND device_id = ${targetDeviceId}
        LIMIT 1
      `;
      if (existing.length === 0) {
        return res
          .status(404)
          .json({ error: 'Participant request not found' });
      }
      const rows = await sql`
        UPDATE participants
        SET status = 'approved'
        WHERE session_code = ${sessionCode} AND device_id = ${targetDeviceId}
        RETURNING device_id, name, status
      `;
      if (rows.length === 0) {
        return res
          .status(404)
          .json({ error: 'Participant request not found' });
      }
      if (existing[0].status !== 'approved') {
        await sql`
          INSERT INTO participant_history (
            session_code, device_id, previous_status, new_status,
            event_type, triggered_by
          ) VALUES (
            ${sessionCode}, ${targetDeviceId}, ${existing[0].status}, 'approved',
            'approval', 'host'
          )
        `;
      }
      const notified = await publishParticipantStatus(sessionCode, {
        deviceId: targetDeviceId,
        name: rows[0].name ?? '',
        status: 'approved',
        event: 'approval',
      });
      setLogContext(req, { sessionCode, role: 'host', status: 'approved' });
      logger.info('session.participant.approved', {
        requestId: req.requestId,
        sessionCode,
        role: 'guest',
        previousStatus: existing[0].status,
        status: 'approved',
        triggeredBy: 'host',
        notified,
      });
      if (!notified) {
        logger.warn('ably.publish.not_delivered', {
          requestId: req.requestId,
          sessionCode,
          role: 'guest',
          status: 'approved',
          operation: 'approval',
        });
      }
      return res.status(200).json({
        success: true,
        deviceId: targetDeviceId,
        status: 'approved',
        notified,
      });
    }

    const rows = await sql`
      DELETE FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${targetDeviceId}
      RETURNING device_id, name
    `;
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Participant request not found' });
    }
    const notified = await publishParticipantStatus(sessionCode, {
      deviceId: targetDeviceId,
      name: rows[0].name ?? '',
      status: 'rejected',
      event: 'rejection',
    });
    setLogContext(req, { sessionCode, role: 'host', status: 'rejected' });
    logger.info('session.participant.rejected', {
      requestId: req.requestId,
      sessionCode,
      role: 'guest',
      status: 'rejected',
      triggeredBy: 'host',
      notified,
    });
    return res.status(200).json({
      success: true,
      deviceId: targetDeviceId,
      status: 'rejected',
      notified,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.approve',
      sessionCode,
      role: 'host',
      error: err,
    });
    return res.status(500).json({ error: 'Failed to update participant' });
  }
};

/**
 * Host-only: mark the session started and broadcast it. At least one approved
 * participant is required so a session never starts with nobody admitted.
 */
export const startSession = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.body?.code);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!isAuthorizedHostToken(session, token)) {
      return res
        .status(403)
        .json({ error: 'Only the session host can start this session' });
    }
    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }

    const approved = await sql`
      SELECT COUNT(*)::int AS count FROM participants
      WHERE session_code = ${sessionCode} AND status = 'approved'
    `;
    if (Number(approved[0]?.count ?? 0) < 1) {
      return res
        .status(409)
        .json({ error: 'Approve at least one participant before starting' });
    }

    const updated = await sql`
      UPDATE sessions
      SET started_at = COALESCE(started_at, NOW())
      WHERE code = ${sessionCode}
      RETURNING started_at
    `;
    const notified = await publishSessionStarted(sessionCode);
    setLogContext(req, { sessionCode, role: 'host', status: 'started' });
    logger.info('session.started', {
      requestId: req.requestId,
      sessionCode,
      role: 'host',
      approvedCount: Number(approved[0]?.count ?? 0),
      notified,
    });
    if (!notified) {
      logger.warn('ably.publish.not_delivered', {
        requestId: req.requestId,
        sessionCode,
        role: 'host',
        operation: 'start',
      });
    }

    return res.status(200).json({
      success: true,
      startedAt: updated[0]?.started_at ?? null,
      notified,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.start',
      sessionCode,
      role: 'host',
      error: err,
    });
    return res.status(500).json({ error: 'Failed to start session' });
  }
};

/** Host-only participant list with approval status. */
export const getParticipants = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.params?.code);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!isAuthorizedHostToken(session, token)) {
      return res
        .status(403)
        .json({ error: 'Only the session host can list participants' });
    }
    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }

    const rows = await sql`
      SELECT device_id, name, status, joined_at
      FROM participants
      WHERE session_code = ${sessionCode}
      ORDER BY joined_at ASC
    `;
    return res.status(200).json({
      success: true,
      sessionStarted: Boolean(session.started_at),
      participants: rows.map((row) => ({
        deviceId: row.device_id,
        name: row.name ?? '',
        status: row.status ?? 'pending',
        joinedAt: row.joined_at,
      })),
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.list_participants',
      sessionCode,
      role: 'host',
      error: err,
    });
    return res.status(500).json({ error: 'Failed to list participants' });
  }
};

/**
 * Participant explicitly leaves the session.
 * Updates participant status to 'left' and notifies other participants.
 */
export const leaveSession = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.body?.code);
  const deviceId = normalizeDeviceId(req.body?.deviceId);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!isValidDeviceId(deviceId)) {
    return res.status(400).json({ error: 'Valid deviceId required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }

    // Verify the participant is actually a member
    const participant = await sql`
      SELECT device_id, name, status, token_hash FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${deviceId}
      LIMIT 1
    `;
    if (!participant[0]) {
      return res.status(404).json({ error: 'Participant not found in session' });
    }

    // Verify the token matches the participant
    if (!verifySessionToken(token, participant[0].token_hash)) {
      return res.status(403).json({ error: 'Invalid session credential for this participant' });
    }

    // Don't allow leaving if already left
    if (participant[0].status === 'left') {
      return res.status(400).json({ error: 'Participant has already left the session' });
    }

    // Update participant status to 'left' and clear token hash to prevent reuse
    const updated = await sql`
      UPDATE participants 
      SET status = 'left', left_at = NOW(), token_hash = NULL
      WHERE session_code = ${sessionCode} AND device_id = ${deviceId}
      RETURNING device_id, name, status
    `;

    // Record the state change in history
    await sql`
      INSERT INTO participant_history (
        session_code, device_id, previous_status, new_status, 
        event_type, triggered_by
      ) VALUES (
        ${sessionCode}, ${deviceId}, ${participant[0].status}, 'left',
        'leave', 'participant'
      )
    `;

    // Notify other participants about the departure
    const notified = await publishParticipantStatus(sessionCode, {
      deviceId,
      name: participant[0].name || '',
      status: 'left',
      event: 'leave',
    });
    setLogContext(req, { sessionCode, role: 'guest', status: 'left' });
    logger.info('session.participant.left', {
      requestId: req.requestId,
      sessionCode,
      role: 'guest',
      previousStatus: participant[0].status,
      status: 'left',
      notified,
    });

    res.status(200).json({
      success: true,
      deviceId,
      status: 'left',
      notified,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.leave',
      sessionCode,
      role: 'guest',
      error: err,
    });
    res.status(500).json({ error: 'Failed to process leave request' });
  }
};

/**
 * Participant reconnects after temporary disconnect.
 * Preserves approval status if previously approved.
 */
export const reconnectSession = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.body?.code);
  const deviceId = normalizeDeviceId(req.body?.deviceId);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!isValidDeviceId(deviceId)) {
    return res.status(400).json({ error: 'Valid deviceId required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }

    // Verify the participant is actually a member
    const participant = await sql`
      SELECT device_id, name, status, token_hash FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${deviceId}
      LIMIT 1
    `;
    if (!participant[0]) {
      return res.status(404).json({ error: 'Participant not found in session' });
    }

    // Verify the token matches the participant
    if (!verifySessionToken(token, participant[0].token_hash)) {
      return res.status(403).json({ error: 'Invalid session credential for this participant' });
    }

    // LEFT participants cannot reconnect - they must join as a new participant
    if (participant[0].status === 'left') {
      return res.status(403).json({ error: 'Participant has left the session and must join again' });
    }

    // Restore approval if the participant was already approved, or if they
    // disconnected directly from an approved state.
    const newStatus = await resolveRejoinStatus(
      sessionCode,
      deviceId,
      participant[0].status,
    );
    
    // Update participant status and clear disconnect timestamp
    const updated = await sql`
      UPDATE participants 
      SET status = ${newStatus}, left_at = NULL
      WHERE session_code = ${sessionCode} AND device_id = ${deviceId}
      RETURNING device_id, name, status
    `;

    // Record the state change in history
    await sql`
      INSERT INTO participant_history (
        session_code, device_id, previous_status, new_status, 
        event_type, triggered_by
      ) VALUES (
        ${sessionCode}, ${deviceId}, ${participant[0].status}, ${newStatus},
        'reconnect', 'participant'
      )
    `;

    // Notify other participants about the reconnection
    const notified = await publishParticipantStatus(sessionCode, {
      deviceId,
      name: participant[0].name || '',
      status: newStatus,
      event: 'reconnect',
    });
    setLogContext(req, { sessionCode, role: 'guest', status: newStatus });
    logger.info('session.participant.reconnected', {
      requestId: req.requestId,
      sessionCode,
      role: 'guest',
      previousStatus: participant[0].status,
      status: newStatus,
      sessionStarted: Boolean(session.started_at),
      notified,
    });

    res.status(200).json({
      success: true,
      deviceId,
      status: newStatus,
      previousStatus: participant[0].status,
      sessionStarted: Boolean(session.started_at),
      notified,
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.reconnect',
      sessionCode,
      role: 'guest',
      error: err,
    });
    res.status(500).json({ error: 'Failed to process reconnection request' });
  }
};

/**
 * Get participant history for a session.
 * Only accessible by the session host.
 */
export const getParticipantHistory = async (req, res) => {
  const sessionCode = normalizeSessionCode(req.params?.code);
  const token = readSessionToken(req);

  if (!isValidSessionCode(sessionCode)) {
    return res.status(400).json({ error: 'Valid session code required' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Session credential required' });
  }

  try {
    const session = await findSession(sessionCode);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!isAuthorizedHostToken(session, token)) {
      return res
        .status(403)
        .json({ error: 'Only the session host can view participant history' });
    }
    if (!isSessionActive(session)) {
      return res.status(410).json({ error: 'Session is no longer active' });
    }

    const deviceId = req.query?.deviceId;
    let query = sql`
      SELECT device_id, previous_status, new_status, changed_at, 
             event_type, triggered_by
      FROM participant_history
      WHERE session_code = ${sessionCode}
    `;
    
    if (deviceId && isValidDeviceId(deviceId)) {
      query = sql`
        SELECT device_id, previous_status, new_status, changed_at, 
               event_type, triggered_by
        FROM participant_history
        WHERE session_code = ${sessionCode} AND device_id = ${deviceId}
        ORDER BY changed_at DESC
        LIMIT 50
      `;
    } else {
      query = sql`
        SELECT device_id, previous_status, new_status, changed_at, 
               event_type, triggered_by
        FROM participant_history
        WHERE session_code = ${sessionCode}
        ORDER BY changed_at DESC
        LIMIT 100
      `;
    }

    const history = await query;
    return res.status(200).json({
      success: true,
      sessionCode,
      history: history.map(row => ({
        deviceId: row.device_id,
        previousStatus: row.previous_status,
        newStatus: row.new_status,
        changedAt: row.changed_at,
        eventType: row.event_type,
        triggeredBy: row.triggered_by,
      })),
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      requestId: req.requestId,
      operation: 'session.participant_history',
      sessionCode,
      role: 'host',
      error: err,
    });
    return res.status(500).json({ error: 'Failed to fetch participant history' });
  }
};

export const createAblyPresenceWebhookHandler = ({
  env = process.env,
  replayGuard = createWebhookReplayGuard(),
  verifySignature = verifyAblySignature,
} = {}) => async (req, res) => {
  logger.info('webhook.presence.received', {
    requestId: req.requestId,
    hasSignature: Boolean(req.get('X-Ably-Signature')),
    hasKeyName: Boolean(req.get('X-Ably-Key')),
  });

  const webhookKey = env.ABLY_WEBHOOK_KEY;
  const apiKey = env.ABLY_API_KEY;

  // Anyone can POST to this endpoint, and a forged "host left" event would
  // wipe a live session. Only accept requests signed by Ably.
  const verification = verifySignature({
    rawBody: req.rawBody,
    signature: req.get('X-Ably-Signature'),
    keyName: req.get('X-Ably-Key'),
    keys: [webhookKey, apiKey],
  });

  if (!verification.ok) {
    const configIssues = webhookSigningConfigIssues({ webhookKey, apiKey });
    logger.warn('webhook.presence.rejected', {
      requestId: req.requestId,
      httpStatus: 401,
      reason: verification.reason,
      // Actionable diagnostics for misconfiguration (never key material).
      ...(configIssues.length > 0 ? { configIssues } : {}),
    });
    return res
      .status(401)
      .json({ success: false, error: 'Invalid webhook signature' });
  }

  // Ably retries deliveries; the same signed request must not be applied
  // twice. Duplicates are acknowledged so Ably stops retrying.
  const replayKey = webhookReplayKey({
    keyName: req.get('X-Ably-Key'),
    signature: req.get('X-Ably-Signature'),
  });
  if (!replayGuard.begin(replayKey)) {
    logger.info('webhook.presence.duplicate', {
      requestId: req.requestId,
    });
    return res.status(200).json({ success: true, duplicate: true });
  }

  const events = extractPresenceEvents(req.body);
  logger.info('webhook.presence.validated', {
    requestId: req.requestId,
    eventCount: events.length,
  });

  let processedCount = 0;
  let ignoredCount = 0;

  try {
    for (const event of events) {
      const channelName = event.channel;
      const match = /^session_([A-Za-z0-9]{6})$/.exec(channelName);
      if (!match) {
        ignoredCount++;
        logger.info('webhook.presence.ignored', {
          requestId: req.requestId,
          channel: channelName,
          presenceAction: event.action,
          reason: 'non_lifecycle_channel',
        });
        continue;
      }

      const sessionCode = match[1].toUpperCase();
      if (!isValidSessionCode(sessionCode)) {
        ignoredCount++;
        continue;
      }

      // Only a disconnect removes presence. `present`/`enter`/`update` are
      // noise here.
      if (event.action !== 'absent' && event.action !== 'leave') {
        ignoredCount++;
        logger.info('webhook.presence.ignored', {
          requestId: req.requestId,
          sessionCode,
          presenceAction: event.action,
          reason: 'non_disconnect_action',
        });
        continue;
      }

      const clientId = normalizeDeviceId(event.clientId);
      if (!isValidDeviceId(clientId)) {
        ignoredCount++;
        logger.info('webhook.presence.ignored', {
          requestId: req.requestId,
          sessionCode,
          presenceAction: event.action,
          reason: 'invalid_client_id',
        });
        continue;
      }

      const session = await findSession(sessionCode);
      if (!session || !isSessionActive(session)) {
        ignoredCount++;
        logger.info('webhook.presence.ignored', {
          requestId: req.requestId,
          sessionCode,
          presenceAction: event.action,
          reason: !session ? 'session_not_found' : 'session_inactive',
        });
        continue;
      }

      if (isHost(session, clientId)) {
        // A temporary host network drop must never end or purge the session.
        // Session row, participant rows and approved guest identities are
        // preserved so the host can reconnect; explicit termination stays
        // on the authenticated POST /session/end path.
        const action = decidePresenceAction({
          eventAction: event.action,
          isHostMember: true,
          participantStatus: null,
        });
        if (action === 'preserve_session') {
          processedCount++;
          logger.warn('webhook.presence.processed', {
            requestId: req.requestId,
            sessionCode,
            role: 'host',
            presenceAction: event.action,
            outcome: 'session_preserved',
          });
        } else {
          ignoredCount++;
        }
        continue;
      } else {
        // Only mark active participants (pending/approved) as disconnected so
        // explicit leaves and rejections are never overwritten.
        const existing = await sql`
          SELECT status, name FROM participants
          WHERE session_code = ${sessionCode} AND device_id = ${clientId}
          LIMIT 1
        `;
        const action = decidePresenceAction({
          eventAction: event.action,
          isHostMember: false,
          participantStatus: existing[0]?.status,
        });
        if (action !== 'mark_disconnected') {
          ignoredCount++;
          logger.info('webhook.presence.ignored', {
            requestId: req.requestId,
            sessionCode,
            role: 'guest',
            status: existing[0]?.status ?? 'unknown',
            presenceAction: event.action,
            reason: 'status_not_transitionable',
          });
          continue;
        }

        await sql`
          UPDATE participants
          SET status = 'disconnected', last_seen = NOW()
          WHERE session_code = ${sessionCode} AND device_id = ${clientId}
        `;

        await sql`
          INSERT INTO participant_history (
            session_code, device_id, previous_status, new_status,
            event_type, triggered_by
          ) VALUES (
            ${sessionCode}, ${clientId}, ${existing[0].status}, 'disconnected',
            'disconnect', 'system'
          )
        `;

        // Notify other participants about the disconnect
        const notified = await publishParticipantStatus(sessionCode, {
          deviceId: clientId,
          name: existing[0].name || 'Participant',
          status: 'disconnected',
          event: 'disconnect',
        });

        processedCount++;
        logger.info('session.participant.disconnected', {
          requestId: req.requestId,
          sessionCode,
          role: 'guest',
          previousStatus: existing[0].status,
          status: 'disconnected',
          presenceAction: event.action,
          notified,
        });
        logger.info('webhook.presence.processed', {
          requestId: req.requestId,
          sessionCode,
          role: 'guest',
          presenceAction: event.action,
          previousStatus: existing[0].status,
          status: 'disconnected',
          outcome: 'marked_disconnected',
          notified,
        });
      }
    }

    setLogContext(req, { processedCount, ignoredCount });
    replayGuard.commit(replayKey);
    res.status(200).json({ success: true });
  } catch (err) {
    // 5xx makes Ably retry, which matters for durable participant updates.
    // Release the replay slot so the retry is actually processed.
    replayGuard.release(replayKey);
    logger.error('webhook.presence.failed', {
      requestId: req.requestId,
      processedCount,
      ignoredCount,
      error: err,
    });
    res.status(500).json({ success: false, error: 'Webhook processing failed' });
  }
};

export const handleAblyPresenceWebhook = createAblyPresenceWebhookHandler();
