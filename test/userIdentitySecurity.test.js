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
    isUniqueViolation({ message: 'duplicate key value violates unique constraint' }),
    true,
  );
  assert.equal(isUniqueViolation({ message: 'connection terminated' }), false);
  assert.equal(isUniqueViolation(null), false);
});
