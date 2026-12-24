import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ablyCapabilitiesForMember,
  ablyLocationCapabilitiesForMember,
  ablyCapabilityMapForMember,
  ablyLifecycleChannelName,
  ablyLocationChannelName,
  canAccessSessionResources,
  isValidParticipantStatus,
  decidePresenceAction,
  expectedRejoinStatus,
} from '../src/utils/sessionAuthz.js';

test('pending and disconnected guests get subscribe/presence only', () => {
  assert.deepEqual(
    ablyCapabilitiesForMember({ isHost: false, status: 'pending' }),
    ['subscribe', 'presence'],
  );
  assert.deepEqual(
    ablyCapabilitiesForMember({ isHost: false, status: 'disconnected' }),
    ['subscribe', 'presence'],
  );
});

test('host and approved guests get lifecycle read/presence capabilities only', () => {
  // TRC-01: lifecycle events are backend-published only, so no member —
  // host included — may hold publish on the lifecycle channel.
  assert.deepEqual(
    ablyCapabilitiesForMember({ isHost: true, status: 'host' }),
    ['subscribe', 'presence', 'history'],
  );
  assert.deepEqual(
    ablyCapabilitiesForMember({ isHost: false, status: 'approved' }),
    ['subscribe', 'presence', 'history'],
  );
});

test('no member can publish lifecycle events on session_<code>', () => {
  const members = [
    { isHost: true, status: 'host' },
    { isHost: false, status: 'approved' },
    { isHost: false, status: 'pending' },
    { isHost: false, status: 'disconnected' },
  ];
  for (const member of members) {
    const map = ablyCapabilityMapForMember({
      sessionCode: 'AB12CD',
      ...member,
    });
    assert.ok(map, `expected lifecycle access for ${member.status}`);
    const lifecycle = map.session_AB12CD;
    assert.ok(lifecycle.includes('subscribe'), 'guests keep receiving lifecycle');
    assert.ok(lifecycle.includes('presence'), 'presence stays available');
    assert.equal(
      lifecycle.includes('publish'),
      false,
      `${member.status} must not publish lifecycle events`,
    );
  }
});

test('rejected, left, and unknown statuses are denied Ably tokens', () => {
  assert.equal(
    ablyCapabilitiesForMember({ isHost: false, status: 'rejected' }),
    null,
  );
  assert.equal(
    ablyCapabilitiesForMember({ isHost: false, status: 'left' }),
    null,
  );
  assert.equal(
    ablyCapabilitiesForMember({ isHost: false, status: 'unknown' }),
    null,
  );
  assert.equal(
    ablyCapabilitiesForMember({ isHost: false, status: undefined }),
    null,
  );
});

test('REST resource protections remain approved-only', () => {
  // Token access for pending guests must not widen REST resource access.
  assert.equal(canAccessSessionResources('approved'), true);
  assert.equal(canAccessSessionResources('pending'), false);
  assert.equal(canAccessSessionResources('disconnected'), false);
  assert.equal(canAccessSessionResources('rejected'), false);
  assert.equal(canAccessSessionResources('left'), false);

  assert.equal(isValidParticipantStatus('approved'), true);
  assert.equal(isValidParticipantStatus('pending'), false);
});

test('lifecycle and location channels are distinct', () => {
  assert.equal(ablyLifecycleChannelName('AB12CD'), 'session_AB12CD');
  assert.equal(ablyLocationChannelName('AB12CD'), 'session_AB12CD_location');
  assert.notEqual(
    ablyLifecycleChannelName('AB12CD'),
    ablyLocationChannelName('AB12CD'),
  );
});

test('pending guests cannot subscribe to the location channel', () => {
  for (const status of ['pending', 'disconnected']) {
    const map = ablyCapabilityMapForMember({
      sessionCode: 'AB12CD',
      isHost: false,
      status,
    });
    assert.ok(map, `expected lifecycle access for ${status}`);
    // Only the lifecycle channel is granted.
    assert.deepEqual(Object.keys(map), ['session_AB12CD']);
    assert.deepEqual(map.session_AB12CD, ['subscribe', 'presence']);
    // The location channel is not in the token capability map at all.
    assert.equal(map.session_AB12CD_location, undefined);
    assert.equal(
      ablyLocationCapabilitiesForMember({ isHost: false, status }),
      null,
    );
    // Lifecycle access must not allow publishing either.
    assert.equal(map.session_AB12CD.includes('publish'), false);
  }
});

test('approved guests and host can subscribe and publish on the location channel', () => {
  for (const member of [
    { isHost: true, status: 'host' },
    { isHost: false, status: 'approved' },
  ]) {
    const map = ablyCapabilityMapForMember({
      sessionCode: 'AB12CD',
      ...member,
    });
    assert.ok(map);
    assert.deepEqual(map.session_AB12CD_location, [
      'subscribe',
      'publish',
      'history',
    ]);
    assert.ok(map.session_AB12CD_location.includes('subscribe'));
    assert.ok(map.session_AB12CD_location.includes('publish'));
    // Lifecycle channel is read/presence only (TRC-01).
    assert.deepEqual(map.session_AB12CD, [
      'subscribe',
      'presence',
      'history',
    ]);
  }
});

test('rejected, left and unknown members receive no channel capabilities', () => {
  for (const status of ['rejected', 'left', 'unknown', undefined]) {
    assert.equal(
      ablyCapabilityMapForMember({
        sessionCode: 'AB12CD',
        isHost: false,
        status,
      }),
      null,
    );
    assert.equal(
      ablyLocationCapabilitiesForMember({ isHost: false, status }),
      null,
    );
  }
});

test('temporary host disconnect preserves the session', () => {
  for (const eventAction of ['absent', 'leave']) {
    assert.equal(
      decidePresenceAction({
        eventAction,
        isHostMember: true,
        participantStatus: null,
      }),
      'preserve_session',
    );
  }
  // Presence enter/update noise never touches the session.
  assert.equal(
    decidePresenceAction({
      eventAction: 'enter',
      isHostMember: true,
      participantStatus: null,
    }),
    'ignore',
  );
});

test('guest presence only marks active participants disconnected', () => {
  assert.equal(
    decidePresenceAction({
      eventAction: 'leave',
      isHostMember: false,
      participantStatus: 'approved',
    }),
    'mark_disconnected',
  );
  assert.equal(
    decidePresenceAction({
      eventAction: 'absent',
      isHostMember: false,
      participantStatus: 'pending',
    }),
    'mark_disconnected',
  );
  for (const status of ['left', 'rejected', 'disconnected', undefined]) {
    assert.equal(
      decidePresenceAction({
        eventAction: 'leave',
        isHostMember: false,
        participantStatus: status,
      }),
      'ignore',
    );
  }
});

test('approved guest identities recover after a temporary host drop', () => {
  // Approved guests are not modified by a host disconnect, so they remain
  // approved on reconnect.
  assert.equal(
    expectedRejoinStatus({
      currentStatus: 'approved',
      lastDisconnectPreviousStatus: null,
    }),
    'approved',
  );
  // If a guest was marked disconnected while approved, reconnecting restores
  // approval instead of sending them back to the waiting room.
  assert.equal(
    expectedRejoinStatus({
      currentStatus: 'disconnected',
      lastDisconnectPreviousStatus: 'approved',
    }),
    'approved',
  );
  // A guest that never got approved must still be approved by the host.
  assert.equal(
    expectedRejoinStatus({
      currentStatus: 'disconnected',
      lastDisconnectPreviousStatus: 'pending',
    }),
    'pending',
  );
  // Explicit leave/rejection never regains access automatically.
  assert.equal(
    expectedRejoinStatus({
      currentStatus: 'left',
      lastDisconnectPreviousStatus: 'approved',
    }),
    'pending',
  );
  assert.equal(
    expectedRejoinStatus({
      currentStatus: 'rejected',
      lastDisconnectPreviousStatus: 'approved',
    }),
    'pending',
  );
});
