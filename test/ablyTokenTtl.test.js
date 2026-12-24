import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ABLY_TOKEN_TTL_MS,
  computeAblyTokenTtlMs,
} from '../src/utils/sessionAuthz.js';

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

test('F-02 Ably token lifetime is capped at five minutes', () => {
  assert.ok(MAX_ABLY_TOKEN_TTL_MS <= 5 * 60 * 1000);
  assert.ok(MAX_ABLY_TOKEN_TTL_MS >= 60 * 1000);
});

test('F-02 a long session still receives only a short token TTL', () => {
  const sessionExpiresAt = new Date(NOW + 24 * 60 * 60 * 1000).toISOString();
  assert.equal(
    computeAblyTokenTtlMs(sessionExpiresAt, NOW),
    MAX_ABLY_TOKEN_TTL_MS,
  );
});

test('F-02 token never outlives a session that expires sooner', () => {
  const sessionExpiresAt = new Date(NOW + 90 * 1000).toISOString();
  assert.equal(computeAblyTokenTtlMs(sessionExpiresAt, NOW), 90 * 1000);
});

test('F-02 token TTL floors at one second for expired or malformed sessions', () => {
  const expired = new Date(NOW - 60 * 1000).toISOString();
  assert.equal(computeAblyTokenTtlMs(expired, NOW), 1000);
  assert.equal(computeAblyTokenTtlMs(null, NOW), 1000);
  assert.equal(computeAblyTokenTtlMs('not-a-date', NOW), 1000);
  assert.equal(computeAblyTokenTtlMs(undefined, NOW), 1000);
});
