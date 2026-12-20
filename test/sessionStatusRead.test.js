import test from 'node:test';
import assert from 'node:assert/strict';

// The controller module imports db.js, which constructs a Neon client at
// import time. A dummy URL avoids needing any real database; all queries in
// this test go through the injected fake sql client.
process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:5432/test';

const { createSessionStatusHandler } = await import(
  '../src/controllers/sessionStatusController.js'
);
const { hashSessionToken } = await import('../src/utils/sessionAuthz.js');

const SESSION_CODE = 'AB12CD';
const GUEST_ID = 'guest-device-1';
const TOKEN = 'participant-credential';

const makeReq = ({ token = TOKEN, code = SESSION_CODE, deviceId = GUEST_ID } = {}) => ({
  query: { code, deviceId },
  body: {},
  get: (name) => (name?.toLowerCase() === 'x-session-token' ? token : undefined),
});

const makeRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const makeSql = ({ session, participant }) => {
  const queries = [];
  const sqlClient = async (strings, ...values) => {
    const text = strings.join('?');
    queries.push({ text, values });
    if (text.includes('FROM sessions')) return session ? [session] : [];
    if (text.includes('FROM participants')) return participant ? [participant] : [];
    throw new Error(`Unexpected query: ${text}`);
  };
  return { sqlClient, queries };
};

test('status read returns only own status and sessionStarted without mutating credentials', async () => {
  const tokenHash = hashSessionToken(TOKEN);
  const participant = {
    token_hash: tokenHash,
    status: 'pending',
  };
  const session = {
    code: SESSION_CODE,
    host_id: 'host-device',
    host_token_hash: hashSessionToken('host-secret'),
    is_active: true,
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    started_at: null,
  };
  const { sqlClient, queries } = makeSql({ session, participant });
  const handler = createSessionStatusHandler({ sqlClient });

  const req = makeReq();
  const res = makeRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    success: true,
    status: 'pending',
    sessionStarted: false,
  });
  // No location history, token hash, or participant list leaks.
  assert.deepEqual(Object.keys(res.body).sort(), [
    'sessionStarted',
    'status',
    'success',
  ]);
  // Only SELECT queries ran; token_hash is byte-for-byte unchanged.
  assert.ok(queries.length >= 2);
  for (const query of queries) {
    assert.match(query.text.trim(), /^SELECT/i);
  }
  assert.equal(participant.token_hash, tokenHash);
});

test('status read reports approved and sessionStarted without rotating token_hash', async () => {
  const tokenHash = hashSessionToken(TOKEN);
  const participant = { token_hash: tokenHash, status: 'approved' };
  const session = {
    code: SESSION_CODE,
    host_id: 'host-device',
    host_token_hash: hashSessionToken('host-secret'),
    is_active: true,
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    started_at: new Date(),
  };
  const { sqlClient, queries } = makeSql({ session, participant });
  const handler = createSessionStatusHandler({ sqlClient });

  const res = makeRes();
  await handler(makeReq(), res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    success: true,
    status: 'approved',
    sessionStarted: true,
  });
  for (const query of queries) {
    assert.match(query.text.trim(), /^SELECT/i);
  }
  assert.equal(participant.token_hash, tokenHash);
});

test('status read rejects invalid credentials and inactive sessions without writes', async () => {
  const participant = {
    token_hash: hashSessionToken(TOKEN),
    status: 'approved',
  };
  const session = {
    code: SESSION_CODE,
    host_id: 'host-device',
    host_token_hash: hashSessionToken('host-secret'),
    is_active: true,
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    started_at: null,
  };

  // Wrong token -> 403, no write queries.
  {
    const { sqlClient, queries } = makeSql({ session, participant });
    const handler = createSessionStatusHandler({ sqlClient });
    const res = makeRes();
    await handler(makeReq({ token: 'wrong-token' }), res);
    assert.equal(res.statusCode, 403);
    for (const q of queries) assert.match(q.text.trim(), /^SELECT/i);
  }

  // Missing token -> 401 without touching the database.
  {
    const { sqlClient, queries } = makeSql({ session, participant });
    const handler = createSessionStatusHandler({ sqlClient });
    const res = makeRes();
    await handler(makeReq({ token: '' }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(queries.length, 0);
  }

  // Inactive session -> 410, no writes.
  {
    const inactive = { ...session, is_active: false };
    const { sqlClient, queries } = makeSql({
      session: inactive,
      participant,
    });
    const handler = createSessionStatusHandler({ sqlClient });
    const res = makeRes();
    await handler(makeReq(), res);
    assert.equal(res.statusCode, 410);
    for (const q of queries) assert.match(q.text.trim(), /^SELECT/i);
  }
});
