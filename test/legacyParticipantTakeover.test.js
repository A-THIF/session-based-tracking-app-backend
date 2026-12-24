import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canReclaimParticipantSlot,
  generateSessionToken,
  hashSessionToken,
} from '../src/utils/sessionAuthz.js';

test('legacy participant rows with token_hash NULL cannot be reclaimed', () => {
  // A device id is public (Ably clientId), so a NULL hash must never allow
  // an existing participant slot to be claimed without credentials.
  for (const providedToken of [
    undefined,
    null,
    '',
    '   ',
    generateSessionToken(),
  ]) {
    assert.equal(
      canReclaimParticipantSlot({ providedToken, storedHash: null }),
      false,
      `expected NULL hash to reject token=${String(providedToken)}`,
    );
  }
  assert.equal(
    canReclaimParticipantSlot({ providedToken: 'anything', storedHash: '' }),
    false,
  );
});

test('existing participant rows require their matching credential', () => {
  const token = generateSessionToken();
  const other = generateSessionToken();
  const storedHash = hashSessionToken(token);

  assert.equal(
    canReclaimParticipantSlot({ providedToken: token, storedHash }),
    true,
  );
  assert.equal(
    canReclaimParticipantSlot({ providedToken: other, storedHash }),
    false,
  );
  assert.equal(
    canReclaimParticipantSlot({ providedToken: undefined, storedHash }),
    false,
  );
});
