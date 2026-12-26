import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeJoinTransaction,
  MAX_SESSION_PARTICIPANTS,
} from '../src/services/joinSessionTx.js';
import { hashSessionToken } from '../src/utils/sessionAuthz.js';

/**
 * In-memory PostgreSQL transaction simulator that honours
 * `pg_advisory_xact_lock` per session code so concurrent `Promise.all`
 * joins are strictly serialized — verifying both lock acquisition order
 * and that the 5-person cap cannot be exceeded under contention.
 */
const createMockDb = () => {
  const sessions = new Map([
    [
      'ABC123',
      {
        id: 1,
        code: 'ABC123',
        host_id: 'host-device',
        is_active: true,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        started_at: null,
      },
    ],
  ]);
  const participants = [];
  const lockChains = new Map();
  const operations = [];

  const withMockTx = async (sessionCode, fn) => {
    let releaseLock = null;
    let locked = false;

    const acquireLock = async (code) => {
      const prev = lockChains.get(code) ?? Promise.resolve();
      let nextResolve;
      const current = new Promise((r) => {
        nextResolve = r;
      });
      lockChains.set(code, prev.then(() => current));
      await prev;
      locked = true;
      releaseLock = nextResolve;
    };

    const client = {
      async query(text, params = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        operations.push(sql);

        if (sql.includes('pg_advisory_xact_lock')) {
          await acquireLock(params[0]);
          return { rows: [{ pg_advisory_xact_lock: '' }] };
        }
        if (sql.includes('FROM sessions') && sql.includes('FOR UPDATE')) {
          assert.equal(locked, true, 'must acquire advisory lock before FOR UPDATE');
          const s = sessions.get(params[0]);
          return { rows: s && s.is_active ? [s] : [] };
        }
        if (sql.startsWith('SELECT token_hash, status FROM participants')) {
          const found = participants.find(
            (p) => p.session_code === params[0] && p.device_id === params[1],
          );
          return { rows: found ? [found] : [] };
        }
        if (sql.startsWith('SELECT COUNT(*)::int AS cnt FROM participants')) {
          // Artificial yield to maximize race window if locking were missing!
          await new Promise((r) => setTimeout(r, 15));
          const cnt = participants.filter(
            (p) =>
              p.session_code === params[0] &&
              p.status !== 'left' &&
              p.status !== 'rejected',
          ).length;
          return { rows: [{ cnt }] };
        }
        if (sql.startsWith('INSERT INTO participants')) {
          const row = {
            session_code: params[0],
            device_id: params[1],
            token_hash: params[2],
            name: params[3],
            status: 'pending',
          };
          participants.push(row);
          return { rows: [{ name: row.name, status: row.status }] };
        }
        if (sql.startsWith('UPDATE participants')) {
          const found = participants.find(
            (p) => p.session_code === params[3] && p.device_id === params[4],
          );
          if (found) {
            found.token_hash = params[0];
            found.status = params[1];
            found.name = params[2] ?? found.name;
          }
          return { rows: found ? [{ name: found.name, status: found.status }] : [] };
        }
        return { rows: [] };
      },
    };

    try {
      return await fn(client);
    } finally {
      if (releaseLock) releaseLock();
    }
  };

  return { participants, operations, withMockTx };
};

test('concurrent joins cannot exceed MAX_SESSION_PARTICIPANTS (5)', async () => {
  assert.equal(MAX_SESSION_PARTICIPANTS, 5);
  const db = createMockDb();

  // Seed 3 active guests (1 host + 3 guests = 4 total; only 1 slot left!)
  for (let i = 1; i <= 3; i++) {
    db.participants.push({
      session_code: 'ABC123',
      device_id: `guest-${i}`,
      token_hash: hashSessionToken(`tok-${i}`),
      name: `Guest ${i}`,
      status: 'approved',
    });
  }

  // Fire 4 simultaneous joins for the single remaining slot.
  const results = await Promise.all(
    ['guest-4', 'guest-5', 'guest-6', 'guest-7'].map((deviceId) =>
      db.withMockTx('ABC123', (client) =>
        executeJoinTransaction(client, {
          sessionCode: 'ABC123',
          deviceId,
          displayName: deviceId,
          token: '',
        }),
      ),
    ),
  );

  const succeeded = results.filter((r) => r.ok);
  const rejectedFull = results.filter((r) => !r.ok && r.status === 403);

  assert.equal(succeeded.length, 1, 'exactly one concurrent join may claim the 5th slot');
  assert.equal(rejectedFull.length, 3, 'other three concurrent joins must be rejected with 403');
  assert.equal(
    db.participants.filter((p) => p.status !== 'left' && p.status !== 'rejected').length,
    4,
    'total active guests must never exceed 4 (5 including host)',
  );
  assert.ok(
    db.operations.some((q) => q.includes('pg_advisory_xact_lock')),
    'must use per-session advisory lock',
  );
  assert.ok(
    db.operations.some((q) => q.includes('FOR UPDATE')),
    'must lock session row FOR UPDATE',
  );
});

test('departed (left) guest rejoining when session is full is rejected with 403', async () => {
  const db = createMockDb();
  for (let i = 1; i <= 4; i++) {
    db.participants.push({
      session_code: 'ABC123',
      device_id: `guest-${i}`,
      token_hash: hashSessionToken(`tok-${i}`),
      name: `Guest ${i}`,
      status: 'approved',
    });
  }
  const leftToken = 'left-tok-9';
  db.participants.push({
    session_code: 'ABC123',
    device_id: 'guest-9',
    token_hash: hashSessionToken(leftToken),
    name: 'Guest 9',
    status: 'left',
  });

  const res = await db.withMockTx('ABC123', (client) =>
    executeJoinTransaction(client, {
      sessionCode: 'ABC123',
      deviceId: 'guest-9',
      displayName: 'Guest 9',
      token: leftToken,
    }),
  );

  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
});
