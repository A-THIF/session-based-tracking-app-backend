import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  parseAblySigningKey,
  webhookSigningConfigIssues,
  verifyAblySignature,
  webhookReplayKey,
  createWebhookReplayGuard,
} from '../src/utils/sessionAuthz.js';

// The controller imports the DB and realtime modules, which validate that
// configuration exists at import time. These tests never execute a query or
// publish (deliveries are rejected or contain no events), so placeholders are
// enough and no database or Ably endpoint is contacted.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/trace_test';
}
if (!process.env.ABLY_API_KEY) {
  process.env.ABLY_API_KEY = 'testkey.testsecret:testsecretvalue';
}
const { createAblyPresenceWebhookHandler } = await import(
  '../src/controllers/sessionController.js'
);

const KEY_NAME = 'abc123.key1';
const KEY_SECRET = 'super-secret-signing-value';

const sign = (rawBody, secret = KEY_SECRET) =>
  crypto.createHmac('sha256', secret).update(rawBody).digest('base64');

const makeReq = ({ rawBody, body, keyName = KEY_NAME, signature }) => ({
  requestId: 'req-test',
  rawBody,
  body,
  get: (header) => {
    const name = String(header).toLowerCase();
    if (name === 'x-ably-signature') return signature;
    if (name === 'x-ably-key') return keyName;
    return undefined;
  },
});

const makeRes = () => {
  const res = {
    statusCode: null,
    payload: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.payload = payload;
      return res;
    },
  };
  return res;
};

test('F-04 signing key parsing requires the full keyName:keySecret value', () => {
  assert.deepEqual(parseAblySigningKey(`  ${KEY_NAME}:${KEY_SECRET}  `), {
    name: KEY_NAME,
    secret: KEY_SECRET,
  });
  // Key-name-only values (the production misconfiguration) carry no secret.
  assert.equal(parseAblySigningKey(KEY_NAME), null);
  assert.equal(parseAblySigningKey(`${KEY_NAME}:   `), null);
  assert.equal(parseAblySigningKey(':secret'), null);
  assert.equal(parseAblySigningKey(''), null);
  assert.equal(parseAblySigningKey(null), null);
  assert.equal(parseAblySigningKey(undefined), null);
});

test('F-04 malformed ABLY_WEBHOOK_KEY is reported without leaking secrets', () => {
  const issues = webhookSigningConfigIssues({
    webhookKey: KEY_NAME,
    apiKey: '',
  });
  assert.equal(issues.length, 2);
  assert.ok(issues[0].includes('ABLY_WEBHOOK_KEY'));
  assert.ok(issues[0].includes('keyName:keySecret'));
  for (const issue of issues) {
    assert.equal(issue.includes(KEY_SECRET), false);
  }

  const ok = webhookSigningConfigIssues({
    webhookKey: ` ${KEY_NAME}:${KEY_SECRET} `,
    apiKey: '',
  });
  assert.deepEqual(ok, []);

  const apiFallback = webhookSigningConfigIssues({
    webhookKey: '',
    apiKey: `${KEY_NAME}:${KEY_SECRET}`,
  });
  assert.deepEqual(apiFallback, []);
});

test('F-04 webhook signature verification trims configured keys and headers', () => {
  const rawBody = Buffer.from(JSON.stringify({ items: [] }));
  const signature = sign(rawBody);
  const result = verifyAblySignature({
    rawBody,
    signature: ` ${signature} `,
    keyName: ` ${KEY_NAME} `,
    keys: [`  ${KEY_NAME}:${KEY_SECRET}  `],
  });
  assert.deepEqual(result, { ok: true });
});

test('F-04 key-name-only configuration is diagnosed, not reported as unknown-key', () => {
  const rawBody = Buffer.from('{}');
  const result = verifyAblySignature({
    rawBody,
    signature: sign(rawBody),
    keyName: KEY_NAME,
    keys: [KEY_NAME, `${KEY_NAME}:`],
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-signing-key-configured');
});

test('F-04 every candidate with a matching key name is tried', () => {
  const rawBody = Buffer.from('{"items":[]}');
  const signature = sign(rawBody, KEY_SECRET);
  const result = verifyAblySignature({
    rawBody,
    signature,
    keyName: KEY_NAME,
    keys: [
      `${KEY_NAME}:stale-secret-from-rotation`,
      `${KEY_NAME}:${KEY_SECRET}`,
      'other.key:unrelated',
    ],
  });
  assert.deepEqual(result, { ok: true });
});

test('F-04 signature for a different key name is rejected', () => {
  const rawBody = Buffer.from('{}');
  const result = verifyAblySignature({
    rawBody,
    signature: sign(rawBody),
    keyName: 'different.key',
    keys: [`${KEY_NAME}:${KEY_SECRET}`],
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unknown-key');
});

test('F-04 replay guard suppresses duplicates, releases failures and expires entries', () => {
  let now = 1_000_000;
  const guard = createWebhookReplayGuard({
    ttlMs: 1000,
    maxEntries: 2,
    now: () => now,
  });
  const key = webhookReplayKey({ keyName: KEY_NAME, signature: 'sig-a' });
  assert.ok(key && key.length === 64);

  assert.equal(guard.begin(key), true);
  // In-flight duplicate is suppressed.
  assert.equal(guard.begin(key), false);
  guard.commit(key);
  // Completed duplicate is suppressed.
  assert.equal(guard.begin(key), false);

  // A released (failed) delivery can be retried.
  const failing = webhookReplayKey({ keyName: KEY_NAME, signature: 'sig-b' });
  assert.equal(guard.begin(failing), true);
  guard.release(failing);
  assert.equal(guard.begin(failing), true);
  guard.commit(failing);

  // Entries expire after the TTL window.
  now += 1001;
  assert.equal(guard.begin(key), true);
  guard.release(key);
  assert.equal(guard.size(), 0);
});

test('F-04 controller accepts a trimmed full key and acknowledges duplicates', async () => {
  const handler = createAblyPresenceWebhookHandler({
    env: {
      ABLY_WEBHOOK_KEY: `  ${KEY_NAME}:${KEY_SECRET}  `,
      ABLY_API_KEY: '',
    },
  });

  const rawBody = Buffer.from(JSON.stringify({ items: [] }));
  const req = makeReq({
    rawBody,
    body: { items: [] },
    signature: sign(rawBody),
  });

  const first = makeRes();
  await handler(req, first);
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.payload, { success: true });

  const second = makeRes();
  await handler(req, second);
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.payload, { success: true, duplicate: true });
});

test('F-04 controller rejects forged signatures and key-name-only config', async () => {
  const malformedHandled = createAblyPresenceWebhookHandler({
    env: { ABLY_WEBHOOK_KEY: KEY_NAME, ABLY_API_KEY: '' },
  });
  const rawBody = Buffer.from('{"items":[]}');

  const forged = makeRes();
  await malformedHandled(
    makeReq({ rawBody, body: { items: [] }, signature: sign(rawBody) }),
    forged,
  );
  assert.equal(forged.statusCode, 401);
  assert.equal(forged.payload.success, false);
  assert.equal(forged.payload.error, 'Invalid webhook signature');

  const validHandler = createAblyPresenceWebhookHandler({
    env: { ABLY_WEBHOOK_KEY: `${KEY_NAME}:${KEY_SECRET}`, ABLY_API_KEY: '' },
  });
  const badSignature = makeRes();
  await validHandler(
    makeReq({
      rawBody,
      body: { items: [] },
      signature: sign(rawBody, 'wrong-secret'),
    }),
    badSignature,
  );
  assert.equal(badSignature.statusCode, 401);

  const missingHeaders = makeRes();
  await validHandler(
    makeReq({ rawBody, body: { items: [] }, keyName: '', signature: '' }),
    missingHeaders,
  );
  assert.equal(missingHeaders.statusCode, 401);
});
