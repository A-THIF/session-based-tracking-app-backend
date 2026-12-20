import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAblyTokenResponse } from '../src/utils/sessionAuthz.js';

test('buildAblyTokenResponse includes expires, issued, capability, and clientId', () => {
  const capability = JSON.stringify({
    session_AB12CD: ['subscribe', 'presence'],
  });
  const payload = buildAblyTokenResponse({
    tokenDetails: {
      token: 'xVLyHw.test-token',
      expires: 1766270400000,
      issued: 1766266800000,
      capability,
      clientId: 'guest-1',
    },
    capabilities: ['subscribe', 'presence'],
    locationCapabilities: null,
  });

  assert.deepEqual(payload, {
    success: true,
    token: 'xVLyHw.test-token',
    expires: 1766270400000,
    issued: 1766266800000,
    capability,
    clientId: 'guest-1',
    capabilities: ['subscribe', 'presence'],
    locationCapabilities: null,
  });
});

test('buildAblyTokenResponse omits invalid or zero timestamps and empty optional fields', () => {
  const payload = buildAblyTokenResponse({
    tokenDetails: {
      token: 'xVLyHw.test-token',
      expires: 0,
      issued: -5,
      capability: '',
      clientId: '',
    },
    capabilities: ['subscribe', 'presence', 'publish', 'history'],
    locationCapabilities: ['subscribe', 'publish', 'history'],
  });

  assert.equal(payload.success, true);
  assert.equal(payload.token, 'xVLyHw.test-token');
  assert.equal('expires' in payload, false);
  assert.equal('issued' in payload, false);
  assert.equal('capability' in payload, false);
  assert.equal('clientId' in payload, false);
  assert.deepEqual(payload.locationCapabilities, [
    'subscribe',
    'publish',
    'history',
  ]);
});

test('buildAblyTokenResponse stringifies object capability maps and truncates float timestamps', () => {
  const payload = buildAblyTokenResponse({
    tokenDetails: {
      token: 'xVLyHw.test-token',
      expires: 1766270400123.9,
      issued: 1766266800456.2,
      capability: { session_AB12CD: ['subscribe'] },
      clientId: 'host-1',
    },
    capabilities: ['subscribe'],
    locationCapabilities: null,
  });

  assert.equal(payload.expires, 1766270400123);
  assert.equal(payload.issued, 1766266800456);
  assert.equal(
    payload.capability,
    JSON.stringify({ session_AB12CD: ['subscribe'] })
  );
  assert.equal(payload.clientId, 'host-1');
});
