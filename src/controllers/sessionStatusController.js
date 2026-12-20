import { sql } from '../db/db.js';
import {
  normalizeSessionCode,
  isValidSessionCode,
  normalizeDeviceId,
  isValidDeviceId,
  readSessionToken,
  isSessionActive,
} from '../utils/sessionAuthz.js';
import { resolveSessionIdentity } from '../services/sessionIdentity.js';
import { logger as defaultLogger, setLogContext } from '../utils/logger.js';

/**
 * Read-only status sync for a participant.
 *
 * Returns ONLY the caller's own participant status and whether the session
 * has started. It never exposes location history, other participants,
 * credentials, or session metadata, and it NEVER writes to the database:
 * token_hash is untouched, no join/rejoin history is recorded and no
 * participant_status broadcast is emitted.
 *
 * Pending/disconnected guests may call this so they can recover approval or
 * start events missed while their Ably connection was attaching, without
 * rotating credentials (which would invalidate an already-running background
 * isolate).
 */
export const createSessionStatusHandler = ({
  sqlClient = sql,
  logger = defaultLogger,
} = {}) =>
  async (req, res) => {
    const sessionCode = normalizeSessionCode(
      req.query?.code ?? req.body?.code,
    );
    const deviceId = normalizeDeviceId(
      req.query?.deviceId ??
        req.get?.('x-device-id') ??
        req.body?.deviceId,
    );
    const token = readSessionToken(req);

    setLogContext(req, {
      sessionCode: isValidSessionCode(sessionCode) ? sessionCode : undefined,
    });

    if (!isValidSessionCode(sessionCode)) {
      logger.warn('session.status.denied', {
        requestId: req.requestId,
        httpStatus: 400,
        reason: 'invalid_session_code',
      });
      return res.status(400).json({ error: 'Valid session code required' });
    }
    if (!isValidDeviceId(deviceId)) {
      logger.warn('session.status.denied', {
        requestId: req.requestId,
        sessionCode,
        httpStatus: 400,
        reason: 'invalid_device_id',
      });
      return res.status(400).json({ error: 'Valid deviceId required' });
    }
    if (!token) {
      logger.warn('session.status.denied', {
        requestId: req.requestId,
        sessionCode,
        httpStatus: 401,
        reason: 'missing_credential',
      });
      return res.status(401).json({ error: 'Session credential required' });
    }

    try {
      const sessionRows = await sqlClient`
        SELECT code, host_id, host_token_hash, is_active, expires_at,
               started_at
        FROM sessions
        WHERE code = ${sessionCode}
        LIMIT 1
      `;
      const session = sessionRows[0];
      if (!session) {
        logger.warn('session.status.denied', {
          requestId: req.requestId,
          sessionCode,
          httpStatus: 404,
          reason: 'session_not_found',
        });
        return res.status(404).json({ error: 'Session not found' });
      }
      if (!isSessionActive(session)) {
        logger.warn('session.status.denied', {
          requestId: req.requestId,
          sessionCode,
          httpStatus: 410,
          reason: 'session_inactive_or_expired',
        });
        return res.status(410).json({ error: 'Session is no longer active' });
      }

      // Read-only authorization: pending/disconnected guests are allowed to
      // read their own status; rejected/left/invalid credentials are refused.
      const identity = await resolveSessionIdentity({
        session,
        sessionCode,
        token,
        deviceId,
        requireApproved: false,
        sqlClient,
      });
      if (!identity.ok) {
        logger.warn('session.status.denied', {
          requestId: req.requestId,
          sessionCode,
          httpStatus: identity.status,
          reason: identity.error,
        });
        return res.status(identity.status).json({ error: identity.error });
      }

      const role = identity.isHost ? 'host' : 'guest';
      const status = identity.isHost ? 'host' : identity.status;
      setLogContext(req, { role, status });

      logger.info('session.status.read', {
        requestId: req.requestId,
        sessionCode,
        role,
        status,
        sessionStarted: Boolean(session.started_at),
      });

      return res.status(200).json({
        success: true,
        status,
        sessionStarted: Boolean(session.started_at),
      });
    } catch (err) {
      logger.error('db.operation.failed', {
        requestId: req.requestId,
        operation: 'session.status',
        sessionCode,
        error: err,
      });
      return res.status(500).json({ error: 'Failed to fetch session status' });
    }
  };

export const getSessionStatus = createSessionStatusHandler();
