import { sql } from '../db/db.js';
import { realtime } from '../config/ably.js';

/**
 * Single owner of "wipe this session's data" so every teardown path
 * (host end, host-disconnect webhook, expiry janitor) is atomic and
 * identical.
 *
 * The three statements run in one Postgres transaction: either every
 * breadcrumb and participant row is gone and the session is inactive,
 * or nothing changed. Previously a mid-sequence failure could leave a
 * session active with no participants, or participants pointing at a
 * session that still claimed to be live.
 */
export const purgeSession = async (code) =>
  sql.transaction([
    sql`DELETE FROM location_history WHERE session_code = ${code}`,
    sql`DELETE FROM participants WHERE session_code = ${code}`,
    sql`UPDATE sessions SET is_active = FALSE WHERE code = ${code}`,
  ]);

/** Batched variant used by the expiry janitor. */
export const purgeSessions = async (codes) => {
  if (!Array.isArray(codes) || codes.length === 0) return [];
  return sql.transaction([
    sql`DELETE FROM location_history WHERE session_code = ANY(${codes})`,
    sql`DELETE FROM participants WHERE session_code = ANY(${codes})`,
    sql`UPDATE sessions SET is_active = FALSE WHERE code = ANY(${codes})`,
  ]);
};

/**
 * Broadcasts termination after the database has committed.
 *
 * Deliberately outside the transaction: an Ably outage must never roll
 * back a purge. A failed publish is logged and reported, not thrown, so
 * callers still return the (already durable) success.
 */
export const publishSessionEnded = async (channelName, reason) => {
  try {
    const channel = realtime.channels.get(channelName);
    await channel.publish('session_state', { state: 'ended', reason });
    return true;
  } catch (err) {
    console.error(`Ably end-broadcast failed for ${channelName}:`, err.message);
    return false;
  }
};
