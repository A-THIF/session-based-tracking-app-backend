// src/db/participantStatusMigration.js
//
// Participant status schema migration.
//
// Kept out of db.js on purpose: db.js creates the Neon client at import time,
// which makes it impossible to unit test without a live DATABASE_URL. These
// helpers only take an `sql` tagged-template function, so tests can pass a
// recording fake and assert the exact DDL that production will run.
//
// Two rules drove this design:
//   1. Every statement must be safe to re-run. initDb() runs on every boot and
//      earlier statements have already executed before any later one fails.
//   2. No existing row may change status. Only rows with a NULL status (i.e.
//      created before the column existed) are backfilled to 'pending'.

/** Statuses the approval workflow understands. */
export const PARTICIPANT_STATUSES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'left',
  'disconnected',
]);

export const PARTICIPANT_STATUS_CONSTRAINT = 'valid_participant_status';

/**
 * Ensures `participants.status` exists, is populated and is NOT NULL.
 *
 * The old statement added the column as `NOT NULL DEFAULT 'pending'`, which on
 * an existing table backfills *every* row with 'pending' — silently revoking
 * approvals. Adding the column nullable and only filling NULLs keeps any
 * 'approved'/'pending' value that is already stored.
 */
export const ensureParticipantStatusColumn = async (sql) => {
  await sql`
    ALTER TABLE participants
    ADD COLUMN IF NOT EXISTS status VARCHAR(20);
  `;

  // Only pre-existing rows without a status get the default.
  await sql`
    UPDATE participants
    SET status = 'pending'
    WHERE status IS NULL;
  `;

  await sql`
    ALTER TABLE participants
    ALTER COLUMN status SET DEFAULT 'pending';
  `;

  await sql`
    ALTER TABLE participants
    ALTER COLUMN status SET NOT NULL;
  `;
};

/**
 * Adds the status CHECK constraint exactly once.
 *
 * PostgreSQL has no `ADD CONSTRAINT IF NOT EXISTS`; the previous form was a
 * hard syntax error (SQLSTATE 42601) that aborted startup. The guard query
 * against pg_constraint makes the operation idempotent.
 *
 * `NOT VALID` means PostgreSQL enforces the constraint for new writes without
 * scanning (or rejecting) rows written before it existed. No legacy row is
 * modified and no destructive backfill is needed.
 */
export const ensureParticipantStatusConstraint = async (sql) => {
  const existing = await sql`
    SELECT 1
    FROM pg_constraint
    WHERE conname = ${PARTICIPANT_STATUS_CONSTRAINT}
      AND conrelid = 'participants'::regclass
    LIMIT 1
  `;

  if (Array.isArray(existing) && existing.length > 0) {
    return { added: false };
  }

  await sql`
    ALTER TABLE participants
    ADD CONSTRAINT valid_participant_status
    CHECK (status IN ('pending', 'approved', 'rejected', 'left', 'disconnected'))
    NOT VALID;
  `;

  return { added: true };
};

/** Runs both steps in the order the schema requires. */
export const ensureParticipantStatusSchema = async (sql) => {
  await ensureParticipantStatusColumn(sql);
  return ensureParticipantStatusConstraint(sql);
};
