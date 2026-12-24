import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  normalizeSessionCode,
  isValidSessionCode,
  normalizeDeviceId,
  isValidDeviceId,
  isSessionExpired,
  isSessionActive,
  isHost,
  canEndSession,
  sanitizeLogField,
  verifyAblySignature,
  generateSessionToken,
  hashSessionToken,
  verifySessionToken,
  readSessionToken,
  normalizePresenceAction,
  extractPresenceEvents,
} from '../src/utils/sessionAuthz.js';

const HOST = '11111111-1111-4111-8111-111111111111';
const GUEST = '22222222-2222-4222-8222-222222222222';

const session = (overrides = {}) => ({
  code: 'ABCDEF',
  host_id: HOST,
  is_active: true,
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  ...overrides,
});

test('session codes are normalized and strictly validated', () => {
  assert.equal(normalizeSessionCode(' abc123 '), 'ABC123');
  assert.equal(normalizeSessionCode(undefined), '');
  assert.equal(normalizeSessionCode(12345), '');

  assert.equal(isValidSessionCode('ABCDEF'), true);
  assert.equal(isValidSessionCode('abcdef'), true);
  assert.equal(isValidSessionCode('ABCDE'), false);
  assert.equal(isValidSessionCode('ABCDEFG'), false);
  assert.equal(isValidSessionCode('ABCDEG'), false); // G is not hex
  assert.equal(isValidSessionCode("' OR 1=1"), false);
  assert.equal(isValidSessionCode(null), false);
});

test('device ids are trimmed and length bounded to the column size', () => {
  assert.equal(normalizeDeviceId('  abc  '), 'abc');
  assert.equal(isValidDeviceId(HOST), true);
  assert.equal(isValidDeviceId('   '), false);
  assert.equal(isValidDeviceId(''), false);
  assert.equal(isValidDeviceId(undefined), false);
  assert.equal(isValidDeviceId('x'.repeat(101)), false);
  assert.equal(isValidDeviceId('x'.repeat(100)), true);
});

test('expired sessions are never active', () => {
  assert.equal(isSessionExpired(session()), false);
  assert.equal(
    isSessionExpired(session({ expires_at: new Date(Date.now() - 1).toISOString() })),
    true,
  );
  assert.equal(isSessionExpired(session({ expires_at: null })), true);
  assert.equal(isSessionExpired(session({ expires_at: 'not-a-date' })), true);

  assert.equal(isSessionActive(session()), true);
  assert.equal(isSessionActive(session({ is_active: false })), false);
  assert.equal(
    isSessionActive(session({ expires_at: new Date(Date.now() - 1).toISOString() })),
    false,
  );
  assert.equal(isSessionActive(null), false);
});

test('only the recorded host is authorized to end a session', () => {
  assert.equal(isHost(session(), HOST), true);
  assert.equal(isHost(session(), GUEST), false);
  assert.equal(isHost(session({ host_id: 'other' }), HOST), false);
  assert.equal(isHost(session({ host_id: '' }), HOST), false);
  assert.equal(isHost(session({ host_id: null }), HOST), false);

  assert.equal(canEndSession(session(), HOST), true);
  assert.equal(canEndSession(session(), GUEST), false);
  // Fail closed: a session with no recorded host cannot be ended by anyone.
  assert.equal(canEndSession(session({ host_id: null }), HOST), false);
  assert.equal(canEndSession(session({ host_id: null }), ' '), false);
});

test('log fields cannot forge extra log lines', () => {
  const forged = sanitizeLogField('EVENT\n[\nREMOTE_AUDIT] EVENT: fake\u0000');
  assert.equal(forged.includes('\n'), false);
  assert.equal(forged.includes('\u0000'), false);
  assert.equal(forged, 'EVENT [ REMOTE_AUDIT] EVENT: fake');

  assert.equal(sanitizeLogField(null), '');
  assert.equal(sanitizeLogField(42), '42');
  assert.equal(sanitizeLogField('x'.repeat(10), 4), 'xxxx...');
});

test('signed Ably webhooks are verified against the raw body', () => {
  const secret = 'super-secret-part';
  const key = `appkey:${secret}`;
  const rawBody = Buffer.from(JSON.stringify({ items: [] }));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('base64');

  const ok = verifyAblySignature({
    rawBody,
    signature,
    keyName: 'appkey',
    keys: [key],
  });
  assert.deepEqual(ok, { ok: true });

  // Tampered payload
  assert.equal(
    verifyAblySignature({
      rawBody: Buffer.from('{"items":[{"action":"leave"}]}'),
      signature,
      keyName: 'appkey',
      keys: [key],
    }).ok,
    false,
  );

  // Wrong key name
  assert.deepEqual(
    verifyAblySignature({ rawBody, signature, keyName: 'other', keys: [key] }),
    { ok: false, reason: 'unknown-key' },
  );

  // No signature / no body / no configured key
  assert.equal(
    verifyAblySignature({ rawBody, signature: '', keyName: 'appkey', keys: [key] })
      .ok,
    false,
  );
  assert.equal(
    verifyAblySignature({ rawBody: Buffer.alloc(0), signature, keyName: 'appkey', keys: [key] })
      .ok,
    false,
  );
  assert.equal(
    verifyAblySignature({ rawBody, signature, keyName: 'appkey', keys: [] }).ok,
    false,
  );
});

test('session tokens are high entropy and verified against a stored hash', () => {
  const token = generateSessionToken();
  const other = generateSessionToken();

  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 43); // 32 random bytes, base64url
  assert.notEqual(token, other);

  const hash = hashSessionToken(token);
  assert.match(hash, /^[a-f0-9]{64}$/);
  // The token itself must never be recoverable from what is stored.
  assert.notEqual(hash, token);

  assert.equal(verifySessionToken(token, hash), true);
  assert.equal(verifySessionToken(other, hash), false);
  assert.equal(verifySessionToken('', hash), false);
  assert.equal(verifySessionToken(token, ''), false);
  assert.equal(verifySessionToken(token, null), false);
  // Hashing is deterministic, so equal tokens compare equal.
  assert.equal(hashSessionToken(token), hash);
});

test('a session credential is read from header or body, never the query string', () => {
  const header = { get: (name) => (name === 'x-session-token' ? ' abc ' : undefined) };
  assert.equal(readSessionToken({ get: header.get }), 'abc');

  // F-12: query-string credentials are rejected so tokens cannot leak via URLs.
  assert.equal(
    readSessionToken({ get: () => undefined, query: { token: ' from-query ' } }),
    '',
  );
  assert.equal(
    readSessionToken({ get: () => undefined, query: {}, body: { token: 'body' } }),
    'body',
  );
  assert.equal(readSessionToken({ get: () => undefined, query: {} }), '');
  assert.equal(readSessionToken(undefined), '');
});

test('presence actions are normalized from Ably wire values', () => {
  assert.equal(normalizePresenceAction(0), 'absent');
  assert.equal(normalizePresenceAction(2), 'enter');
  assert.equal(normalizePresenceAction(3), 'leave');
  assert.equal(normalizePresenceAction(4), 'update');
  assert.equal(normalizePresenceAction(' LEAVE '), 'leave');
  assert.equal(normalizePresenceAction(9), '');
  assert.equal(normalizePresenceAction('nope'), '');
  assert.equal(normalizePresenceAction(undefined), '');
});

test('presence events are extracted from real Ably payload shapes', () => {
  // Batched + enveloped, exactly as Ably documents it: the channel is in
  // data.channelId and the events are in data.presence with numeric actions.
  const batched = extractPresenceEvents({
    items: [
      {
        name: 'presence.message',
        source: 'channel.presence',
        data: {
          channelId: 'session_ABCDEF',
          presence: [
            { clientId: HOST, action: 3 },
            { clientId: GUEST, action: 4 },
          ],
        },
      },
    ],
  });

  assert.deepEqual(batched, [
    { channel: 'session_ABCDEF', clientId: HOST, action: 'leave' },
    { channel: 'session_ABCDEF', clientId: GUEST, action: 'update' },
  ]);

  // Single enveloped delivery.
  const enveloped = extractPresenceEvents({
    channel: 'session_ABCDEF',
    presence: [{ clientId: GUEST, action: 'leave' }],
  });
  assert.deepEqual(enveloped, [
    { channel: 'session_ABCDEF', clientId: GUEST, action: 'leave' },
  ]);

  // Legacy/flat shape and garbage, which must never throw.
  assert.deepEqual(
    extractPresenceEvents({
      items: [{ channel: 'session_ABCDEF', clientId: HOST, action: 'absent' }],
    }),
    [{ channel: 'session_ABCDEF', clientId: HOST, action: 'absent' }],
  );
  assert.deepEqual(extractPresenceEvents(null), []);
  assert.deepEqual(extractPresenceEvents({ items: [null, 3, 'x'] }), []);
  // Events without a channel cannot be routed and are dropped.
  assert.deepEqual(
    extractPresenceEvents({ items: [{ clientId: HOST, action: 3 }] }),
    [],
  );
});
