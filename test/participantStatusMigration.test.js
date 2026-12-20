import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PARTICIPANT_STATUSES,
  PARTICIPANT_STATUS_CONSTRAINT,
  ensureParticipantStatusColumn,
  ensureParticipantStatusConstraint,
  ensureParticipantStatusSchema,
} from '../src/db/participantStatusMigration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbSource = fs.readFileSync(
  path.resolve(here, '../src/db/db.js'),
  'utf8',
);

// Minimal stand-in for Neon's `sql` tagged template. Records the rendered SQL
// (interpolations replaced by <param:0>, <param:1>, ...) and returns whatever
// the script callback decides for that call.
const makeFakeSql = (script = () => []) => {
  const calls = [];
  const sql = (strings, ...values) => {
    const text = strings
      .reduce(
        (acc, chunk, i) =>
          acc + chunk + (i < values.length ? `<param:${i}>` : ''),
        '',
      )
      .replace(/\s+/g, ' ')
      .trim();
    const call = { text, values };
    calls.push(call);
    return Promise.resolve(script(call, calls.length));
  };
  sql.calls = calls;
  return sql;
};

test('status constraint uses valid PostgreSQL syntax', async () => {
  const sql = makeFakeSql((call) =>
    // First call is the pg_constraint guard: report "not present".
    call.text.includes('pg_constraint') ? [] : undefined,
  );

  const result = await ensureParticipantStatusConstraint(sql);

  assert.equal(result.added, true);
  assert.equal(sql.calls.length, 2);

  const alter = sql.calls[1].text;
  assert.match(alter, /ALTER TABLE participants ADD CONSTRAINT valid_participant_status/);
  assert.match(alter, /CHECK \(status IN \(/);
  assert.match(alter, /NOT VALID/);
  assert.doesNotMatch(alter, /ADD CONSTRAINT IF NOT EXISTS/i);
  assert.doesNotMatch(alter, /ADD CONSTRAINT.*IF NOT EXISTS/i);
});

test('constraint check queries pg_constraint with the expected values', async () => {
  const sql = makeFakeSql(() => []);
  await ensureParticipantStatusConstraint(sql);

  const check = sql.calls[0].text;
  assert.match(check, /FROM pg_constraint/);
  assert.match(check, /conname = <param:0>/);
  assert.match(check, /conrelid = 'participants'::regclass/);
  assert.deepEqual(sql.calls[0].values, [PARTICIPANT_STATUS_CONSTRAINT]);
});

test('constraint is not re-added when it already exists', async () => {
  const sql = makeFakeSql((call) =>
    call.text.includes('pg_constraint') ? [{ '?column?': 1 }] : [],
  );

  const result = await ensureParticipantStatusConstraint(sql);

  assert.equal(result.added, false);
  assert.equal(sql.calls.length, 1);
  assert.ok(
    sql.calls.every((c) => !/ALTER TABLE/.test(c.text)),
    'no DDL should run when the constraint is already present',
  );
});

test('constraint accepts every status the app knows about', async () => {
  const sql = makeFakeSql(() => []);
  await ensureParticipantStatusConstraint(sql);
  const alter = sql.calls[1].text;

  // Drift guard: adding a status to PARTICIPANT_STATUSES without updating the
  // SQL (or vice versa) fails here.
  for (const status of PARTICIPANT_STATUSES) {
    assert.ok(
      alter.includes(`'${status}'`),
      `constraint SQL is missing status '${status}'`,
    );
  }
});

test('status column is added nullable and never backfilled over existing values', async () => {
  const sql = makeFakeSql(() => []);
  await ensureParticipantStatusColumn(sql);

  const texts = sql.calls.map((c) => c.text);

  // The column must be added WITHOUT a NOT NULL/DEFAULT that would rewrite
  // every existing row if the column was missing.
  const addColumn = texts.find((t) => /ADD COLUMN IF NOT EXISTS status/.test(t));
  assert.ok(addColumn, 'expected ADD COLUMN IF NOT EXISTS status');
  assert.doesNotMatch(addColumn, /NOT NULL/);
  assert.doesNotMatch(addColumn, /DEFAULT/i);

  // Any UPDATE that writes 'pending' must be guarded so it only touches
  // rows whose status is NULL (legacy rows created before the column).
  const updates = texts.filter((t) => /^UPDATE participants/.test(t));
  assert.ok(updates.length >= 1, 'expected a legacy-row backfill');
  for (const update of updates) {
    assert.match(update, /SET status = 'pending'/);
    assert.match(update, /WHERE status IS NULL/);
  }

  // Default and NOT NULL are applied afterwards, by ALTER COLUMN, which is
  // idempotent and only constrains future writes.
  assert.ok(
    texts.some((t) => /ALTER COLUMN status SET DEFAULT 'pending'/.test(t)),
  );
  assert.ok(texts.some((t) => /ALTER COLUMN status SET NOT NULL/.test(t)));
});

test('column migration preserves existing approved statuses', async () => {
  // Simulate a table that already has rows: the pre-existing 'approved' row
  // must never be matched by the only UPDATE that runs.
  const rows = [
    { device_id: 'a', status: 'approved' },
    { device_id: 'b', status: 'pending' },
    { device_id: 'c', status: null },
  ];
  const sql = makeFakeSql((call) => {
    if (/^UPDATE participants SET status = 'pending'/.test(call.text)) {
      // Apply the WHERE clause the way PostgreSQL would.
      assert.match(call.text, /WHERE status IS NULL/);
      for (const row of rows) {
        if (row.status === null) row.status = 'pending';
      }
    }
    return [];
  });

  await ensureParticipantStatusColumn(sql);

  assert.deepEqual(rows, [
    { device_id: 'a', status: 'approved' },
    { device_id: 'b', status: 'pending' },
    { device_id: 'c', status: 'pending' },
  ]);
});

test('migration is safe to re-run after a partial failure', async () => {
  // First boot: the pg_constraint guard reports "missing", then the ALTER
  // succeeds (simulated by recording the constraint).
  const constraints = new Set();
  const sql = makeFakeSql((call) => {
    if (call.text.includes('FROM pg_constraint')) {
      return constraints.has(PARTICIPANT_STATUS_CONSTRAINT)
        ? [{ '?column?': 1 }]
        : [];
    }
    if (/ADD CONSTRAINT valid_participant_status/.test(call.text)) {
      constraints.add(PARTICIPANT_STATUS_CONSTRAINT);
    }
    return [];
  });

  const first = await ensureParticipantStatusSchema(sql);
  assert.deepEqual(first, { added: true });

  // Second boot (the retry after a deploy failure): everything is a no-op and
  // no DDL error occurs.
  const before = sql.calls.length;
  const second = await ensureParticipantStatusSchema(sql);
  assert.deepEqual(second, { added: false });
  const replayed = sql.calls.slice(before);
  assert.ok(
    replayed.every((c) => !/ADD CONSTRAINT/.test(c.text)),
    'second run must not attempt to re-add the constraint',
  );
});

test('db.js no longer contains invalid ADD CONSTRAINT IF NOT EXISTS', () => {
  assert.doesNotMatch(dbSource, /ADD CONSTRAINT\s+IF NOT EXISTS/i);
  assert.match(dbSource, /ensureParticipantStatusSchema\(sql\)/);
});
