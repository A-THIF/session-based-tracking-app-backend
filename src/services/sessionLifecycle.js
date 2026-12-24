import { sql } from '../db/db.js';
import { realtime } from '../config/ably.js';
import { logger } from '../utils/logger.js';

/**
 * Single owner of "wipe this session's data" so every explicit teardown path
 * (host POST /session/end, expiry janitor) is atomic and identical.
 *
 * Temporary host disconnects never call this; they preserve the session and
 * participant identities for recovery.
 *
 * F-07: a terminal purge removes every row that references the session —
 * location history, participant status history, participants and finally the
 * sessions row itself (host id, token hash, metadata) — in one transaction.
 * Previously `participant_history` and the `sessions` row survived forever,
 * contradicting the API message "All session data purged."
 *
 * Child tables are deleted first, then the parent session row. Either every
 * trace is gone or nothing changed.
 */
export const purgeSession = async (code, sqlClient = sql) =>
  sqlClient.transaction([
    sqlClient`DELETE FROM participant_history WHERE session_code = ${code}`,
    sqlClient`DELETE FROM location_history WHERE session_code = ${code}`,
    sqlClient`DELETE FROM participants WHERE session_code = ${code}`,
    sqlClient`DELETE FROM sessions WHERE code = ${code}`,
  ]);

/** Batched variant used by the expiry janitor. */
export const purgeSessions = async (codes, sqlClient = sql) => {
  if (!Array.isArray(codes) || codes.length === 0) return [];
  return sqlClient.transaction([
    sqlClient`DELETE FROM participant_history WHERE session_code = ANY(${codes})`,
    sqlClient`DELETE FROM location_history WHERE session_code = ANY(${codes})`,
    sqlClient`DELETE FROM participants WHERE session_code = ANY(${codes})`,
    sqlClient`DELETE FROM sessions WHERE code = ANY(${codes})`,
  ]);
};

/**
 * Broadcasts termination after the database has committed.
 *
 * Deliberately outside the transaction: an Ably outage must never roll
 * back a purge. A failed publish is logged and reported, not thrown, so
 * callers still return the (already durable) success.
 */
/**
 * Single owner of REST broadcasts to a session channel. A failed publish is
 * logged and reported, never thrown: database state is already committed.
 */
export const publishChannelEvent = async (channelName, name, data) => {
  try {
    const channel = realtime.channels.get(channelName);
    await channel.publish(name, data);
    return true;
  } catch (err) {
    logger.error('ably.publish.failed', {
      channel: channelName,
      messageName: name,
      state: data?.state,
      participantStatus: data?.status,
      error: err,
    });
    return false;
  }
};

export const publishSessionEnded = (channelName, reason) =>
  publishChannelEvent(channelName, 'session_state', {
    state: 'ended',
    reason,
  });

export const publishSessionStarted = (sessionCode) =>
  publishChannelEvent(`session_${sessionCode}`, 'session_state', {
    state: 'started',
  });

export const publishParticipantStatus = (sessionCode, payload) =>
  publishChannelEvent(
    `session_${sessionCode}`,
    'participant_status',
    payload,
  );
