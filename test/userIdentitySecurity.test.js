import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeIdentityUuid,
  isValidIdentityUuid,
  normalizeUsername,
  readIdentityToken,
  canUpdateIdentity,
  isUniqueViolation,
} from '../src/utils/identitySecurity.js';
import {
  generateSessionToken,
  hashSessionToken,
} from '../src/utils/sessionAuthz.js';

const UUID = '11111111-1111-4111-8111-111111111111';

test('TRC-03 identity UUIDs are strictly validated', () => {
  assert.equal(normalizeIdentityUuid(` ${UUID.toUpperCase()} `), UUID);
  assert.equal(isValidIdentityUuid(UUID), true);
  assert.equal(isValidIdentityUuid('unknown'), false);
  assert.equal(isValidIdentityUuid(''), false);
  assert.equal(isValidIdentityUuid("' OR 1=1 --"), false);
  assert.equal(isValidIdentityUuid(123), false);
  assert.equal(isValidIdentityUuid(null), false);
  assert.equal(isValidIdentityUuid('11111111-1111-4111-8111-11111111111'), false);
});

test('TRC-03 usernames are trimmed, bounded and free of control chars', () => {
  assert.equal(normalizeUsername('  bravo.tiger_1  '), 'bravo.tiger_1');
  assert.equal(normalizeUsername('Two Words'), 'Two Words');
  assert.equal(normalizeUsername('   '), null);
  assert.equal(normalizeUsername(''), null);
  assert.equal(normalizeUsername('x'.repeat(100)), 'x'.repeat(100));
  assert.equal(normalizeUsername('x'.repeat(101)), null);
  assert.equal(normalizeUsername('bad\nname'), null);
  assert.equal(normalizeUsername('bad\u0000name'), null);
  assert.equal(normalizeUsername(42), null);
  assert.equal(normalizeUsername(undefined), null);
});

test('TRC-03 identity token is read from header or body', () => {
  const req = (headerValue, body) => ({
    get: (name) =>
      name === 'x-identity-token' ? headerValue : undefined,
    body,
  });
  assert.equal(readIdentityToken(req(' abc ', {})), 'abc');
  assert.equal(
    readIdentityToken(req(undefined, { identityToken: ' body-token ' })),
    'body-token',
  );
  assert.equal(readIdentityToken(req(undefined, {})), '');
  assert.equal(readIdentityToken({ get: () => undefined, body: {} }), '');
  assert.equal(readIdentityToken(undefined), '');
});

test('TRC-03 only the matching identity token may update an identity', () => {
  const token = generateSessionToken();
  const other = generateSessionToken();
  const hash = hashSessionToken(token);

  assert.equal(canUpdateIdentity({ providedToken: token, storedHash: hash }), true);
  assert.equal(canUpdateIdentity({ providedToken: other, storedHash: hash }), false);
  assert.equal(canUpdateIdentity({ providedToken: '', storedHash: hash }), false);
  assert.equal(canUpdateIdentity({ providedToken: token, storedHash: null }), false);
  assert.equal(canUpdateIdentity({ providedToken: token, storedHash: '' }), false);
  // Legacy rows without a stored hash fail closed: UUID alone proves nothing.
  assert.equal(canUpdateIdentity({ providedToken: undefined, storedHash: null }), false);
});

test('unique constraint violations are detected across driver shapes', () => {
  assert.equal(isUniqueViolation({ code: '23505' }), true);
  assert.equal(
    isUniqueViolation({
      code: '23505',
      constraint: 'users_username_lower_key',
      message: 'duplicate key value violates unique constraint "users_username_lower_key"',
    }),
    true,
  );
  assert.equal(
    isUniqueViolation({ message: 'duplicate key value violates unique constraint' }),
    true,
  );
  assert.equal(isUniqueViolation({ message: 'connection terminated' }), false);
  assert.equal(isUniqueViolation(null), false);
});

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    return res;
  };
  return res;
};

test('usernameUniqueMigration creates LOWER(username) index and aborts on duplicates', async () => {
  const { ensureUsernameUniqueLowerIndex } = await import(
    '../src/db/usernameUniqueMigration.js'
  );
  const queries = [];
  const cleanSql = async (strings) => {
    const q = strings.join(' ').trim();
    queries.push(q);
    if (q.startsWith('SELECT LOWER(username)')) return [];
    return [];
  };
  const res = await ensureUsernameUniqueLowerIndex(cleanSql);
  assert.equal(res.created, true);
  assert.ok(queries.some((q) => q.includes('users_username_lower_key') && q.includes('LOWER(username)')));

  const dupeSql = async (strings) => {
    const q = strings.join(' ').trim();
    if (q.startsWith('SELECT LOWER(username)')) {
      return [{ uname_lower: 'alex', cnt: 2 }];
    }
    throw new Error('Should not create index when duplicates exist');
  };
  await assert.rejects(() => ensureUsernameUniqueLowerIndex(dupeSql), /duplicate/);
});

test('claimIdentity returns 409 on users_username_lower_key violation', async () => {
  process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/trace_test';
  const { claimIdentityWithSql } = await import('../src/controllers/userController.js');
  const token = generateSessionToken();
  const hash = hashSessionToken(token);

  const fakeSql = async (strings) => {
    const q = strings.join(' ').trim();
    if (q.startsWith('INSERT INTO users')) return [];
    if (q.startsWith('SELECT identity_token_hash')) return [{ identity_token_hash: hash }];
    if (q.startsWith('UPDATE users')) {
      const err = new Error(
        'duplicate key value violates unique constraint "users_username_lower_key"',
      );
      err.code = '23505';
      err.constraint = 'users_username_lower_key';
      throw err;
    }
    return [];
  };

  const req = {
    body: { uuid: UUID, username: 'Alex' },
    get: (h) => (h === 'x-identity-token' ? token : undefined),
  };
  const res = makeRes();
  await claimIdentityWithSql(req, res, { sql: fakeSql });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body?.error, 'Username taken');
});

test('DELETE /user/identity: safe retry when gone, 403 on wrong token, 409 on active session, 200 on success', async () => {
  process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/trace_test';
  const { deleteIdentityWithSql } = await import('../src/controllers/userController.js');
  const token = generateSessionToken();
  const wrongToken = generateSessionToken();
  const hash = hashSessionToken(token);

  // 1. Missing row -> 200 { success: true, deleted: false } (safe to retry)
  {
    const req = { body: { uuid: UUID }, get: () => token };
    const res = makeRes();
    await deleteIdentityWithSql(req, res, { sql: async () => [] });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, deleted: false });
  }

  // 2. Existing row + wrong token -> 403
  {
    const req = {
      body: { uuid: UUID },
      get: (h) => (h === 'x-identity-token' ? wrongToken : undefined),
    };
    const res = makeRes();
    await deleteIdentityWithSql(req, res, {
      sql: async (strings) =>
        strings.join(' ').includes('SELECT identity_token_hash')
          ? [{ identity_token_hash: hash }]
          : [],
    });
    assert.equal(res.statusCode, 403);
  }

  // 3. Active session -> 409
  {
    const req = {
      body: { uuid: UUID },
      get: (h) => (h === 'x-identity-token' ? token : undefined),
    };
    const res = makeRes();
    await deleteIdentityWithSql(req, res, {
      sql: async (strings) => {
        const q = strings.join(' ');
        if (q.includes('SELECT identity_token_hash')) return [{ identity_token_hash: hash }];
        if (q.includes('FROM sessions')) return [{ code: 'ABC123' }];
        return [];
      },
    });
    assert.equal(res.statusCode, 409);
  }

  // 4. Valid token & no active session -> 200 { success: true, deleted: true }
  {
    let deleted = false;
    const req = {
      body: { uuid: UUID },
      get: (h) => (h === 'x-identity-token' ? token : undefined),
    };
    const res = makeRes();
    await deleteIdentityWithSql(req, res, {
      sql: async (strings) => {
        const q = strings.join(' ');
        if (q.includes('SELECT identity_token_hash')) return [{ identity_token_hash: hash }];
        if (q.includes('DELETE FROM users')) {
          deleted = true;
          return [{ id: UUID }];
        }
        return [];
      },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, deleted: true });
    assert.equal(deleted, true);
  }
});
