import crypto from 'crypto';

/**
 * Pure, database-free authorization helpers.
 *
 * Keeping these free of imports from `db.js` / `ably.js` means they can be
 * unit tested without a database connection or Ably credentials.
 */

/** Session codes are 6 uppercase hex characters (crypto.randomBytes(3)). */
export const SESSION_CODE_PATTERN = /^[A-F0-9]{6}$/;

/** participants.device_id is VARCHAR(100); sessions.host_id is VARCHAR(50). */
export const DEVICE_ID_MAX_LENGTH = 100;

export const normalizeSessionCode = (code) =>
  typeof code === 'string' ? code.trim().toUpperCase() : '';

export const isValidSessionCode = (code) =>
  SESSION_CODE_PATTERN.test(normalizeSessionCode(code));

export const normalizeDeviceId = (deviceId) =>
  typeof deviceId === 'string' ? deviceId.trim() : '';

export const isValidDeviceId = (deviceId) => {
  const id = normalizeDeviceId(deviceId);
  return id.length > 0 && id.length <= DEVICE_ID_MAX_LENGTH;
};

export const isSessionExpired = (session, now = Date.now()) => {
  const expiresAt = session?.expires_at;
  if (!expiresAt) return true;
  const timestamp = new Date(expiresAt).getTime();
  return Number.isNaN(timestamp) ? true : timestamp <= now;
};

export const isSessionActive = (session, now = Date.now()) =>
  Boolean(session) && session.is_active === true && !isSessionExpired(session, now);

/** A session is only endable by a known, matching host. */
export const hasValidHost = (session) => {
  const host = session?.host_id;
  return typeof host === 'string' && host.trim().length > 0;
};

export const isHost = (session, deviceId) => {
  if (!hasValidHost(session)) return false;
  const id = normalizeDeviceId(deviceId);
  return id.length > 0 && session.host_id === id;
};

/** Only the host may terminate a session; guests leave locally instead. */
export const canEndSession = (session, deviceId) =>
  hasValidHost(session) && isHost(session, deviceId);

/**
 * Strips newlines/control characters and truncates, so client supplied
 * strings cannot forge log lines or flood the log stream.
 */
export const sanitizeLogField = (value, maxLength = 200) => {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, maxLength)}...`
    : cleaned;
};

const safeEqual = (a, b) => {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
};

/**
 * Per-member bearer credential.
 *
 * The device id alone cannot be a credential: it is broadcast to every
 * participant as the Ably `clientId`. These tokens are issued once, stored
 * only as SHA-256 hashes, and required for every privileged call.
 */
export const generateSessionToken = () =>
  crypto.randomBytes(32).toString('base64url');

export const hashSessionToken = (token) => {
  if (typeof token !== 'string' || token.length === 0) return '';
  return crypto.createHash('sha256').update(token).digest('hex');
};

export const verifySessionToken = (token, expectedHash) => {
  const actual = hashSessionToken(token);
  if (!actual) return false;
  if (typeof expectedHash !== 'string' || expectedHash.length === 0) {
    return false;
  }
  return safeEqual(actual, expectedHash);
};

/**
 * Validates participant status for authorization decisions.
 * Only 'approved' participants can access session data and publish locations.
 */
export const isValidParticipantStatus = (status) => {
  return status === 'approved';
};

/**
 * Checks if a participant can access session resources (locations, Ably channels).
 */
export const canAccessSessionResources = (status) => {
  return status === 'approved';
};

/**
 * Checks if a participant can reconnect to a session.
 * 'left' participants cannot reconnect, others can with proper credentials.
 */
export const canReconnect = (status) => {
  return status !== 'left';
};

/**
 * Validates that a participant is active (not left or disconnected).
 */
export const isActiveParticipant = (status) => {
  return status === 'pending' || status === 'approved';
};

/**
 * Channel names used for realtime traffic.
 *
 * Lifecycle traffic (session_state, participant_status) and presence stay on
 * the base channel. Peer location updates and tracking spotlight signals use
 * a separate location channel so pending guests can follow approval/start
 * without ever being able to subscribe to location data.
 */
export const ablyLifecycleChannelName = (sessionCode) =>
  `session_${sessionCode}`;

export const ablyLocationChannelName = (sessionCode) =>
  `session_${sessionCode}_location`;

/**
 * Computes Ably capabilities for the lifecycle channel.
 * - Host / approved guest: full publish/subscribe/presence/history.
 * - Pending / disconnected guest: subscribe + presence only so they can
 *   wait for approval and session_state events without publishing locations.
 * - Rejected / left / unknown: null (token issuance denied).
 */
export const ablyCapabilitiesForMember = ({ isHost: memberIsHost, status }) => {
  if (memberIsHost || canAccessSessionResources(status)) {
    return ['subscribe', 'presence', 'publish', 'history'];
  }
  if (status === 'pending' || status === 'disconnected') {
    return ['subscribe', 'presence'];
  }
  return null;
};

/**
 * Computes Ably capabilities for the separate location channel.
 * Only the host and approved guests may subscribe to or publish on it.
 * Pending/disconnected guests receive no capability for this channel at all,
 * so Ably rejects any attach/subscribe/publish attempt.
 */
export const ablyLocationCapabilitiesForMember = ({
  isHost: memberIsHost,
  status,
}) => {
  if (memberIsHost || canAccessSessionResources(status)) {
    return ['subscribe', 'publish', 'history'];
  }
  return null;
};

/**
 * Builds the exact channel-capability map handed to Ably when issuing a
 * token. Channel names are matched exactly by Ably: granting the base
 * lifecycle channel does not grant the `_location` channel.
 * Returns null when the member must not receive a token at all.
 */
export const ablyCapabilityMapForMember = ({
  sessionCode,
  isHost: memberIsHost,
  status,
}) => {
  const lifecycle = ablyCapabilitiesForMember({
    isHost: memberIsHost,
    status,
  });
  if (!lifecycle) return null;

  const capabilityMap = {
    [ablyLifecycleChannelName(sessionCode)]: lifecycle,
  };

  const location = ablyLocationCapabilitiesForMember({
    isHost: memberIsHost,
    status,
  });
  if (location) {
    capabilityMap[ablyLocationChannelName(sessionCode)] = location;
  }

  return capabilityMap;
};

/**
 * Decides what a signed presence webhook event should do.
 *
 * Temporary host disconnects are NOT terminations: the session row,
 * participant rows and approved guest identities are preserved so the host
 * can reconnect. Only an explicit authenticated `endSession` (or expiry)
 * purges a session.
 */
export const decidePresenceAction = ({
  eventAction,
  isHostMember,
  participantStatus,
}) => {
  if (eventAction !== 'absent' && eventAction !== 'leave') {
    return 'ignore';
  }
  if (isHostMember) {
    return 'preserve_session';
  }
  if (participantStatus === 'pending' || participantStatus === 'approved') {
    return 'mark_disconnected';
  }
  return 'ignore';
};

/**
 * Pure status-resolution rule used by join/reconnect:
 * - approved stays approved, pending stays pending
 * - disconnected is restored to approved only when the last disconnect came
 *   directly from approved; otherwise the guest must be approved again
 * - left/rejected/unknown start over as pending
 */
export const expectedRejoinStatus = ({
  currentStatus,
  lastDisconnectPreviousStatus,
}) => {
  if (currentStatus === 'approved' || currentStatus === 'pending') {
    return currentStatus;
  }
  if (currentStatus === 'disconnected') {
    return lastDisconnectPreviousStatus === 'approved'
      ? 'approved'
      : 'pending';
  }
  return 'pending';
};

/** Reads the bearer credential from the header, query string or JSON body. */
export const readSessionToken = (req) => {
  const candidates = [
    req?.get?.('x-session-token'),
    req?.query?.token,
    req?.body?.token,
  ];
  const found = candidates.find(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
  return found ? found.trim() : '';
};


/** Presence actions arrive as numbers on the wire: 0 absent … 4 update. */
const PRESENCE_ACTION_NAMES = ['absent', 'present', 'enter', 'leave', 'update'];

export const normalizePresenceAction = (action) => {
  if (typeof action === 'string') {
    const text = action.trim().toLowerCase();
    return PRESENCE_ACTION_NAMES.includes(text) ? text : '';
  }
  if (typeof action === 'number' && Number.isInteger(action)) {
    return PRESENCE_ACTION_NAMES[action] ?? '';
  }
  return '';
};

/**
 * Flattens every shape Ably can deliver a presence event in.
 *
 * Ably's real payload does not look like the old handler assumed: a batched
 * enveloped event is `items[].data.presence[]` with a numeric `action` and the
 * channel in `data.channelId`. Reading `item.action`/`item.channel` therefore
 * never matched, so host-crash auto-teardown silently never ran. This handles
 * batched, enveloped and single deliveries.
 */
export const extractPresenceEvents = (body) => {
  const items = Array.isArray(body?.items) ? body.items : body ? [body] : [];
  const events = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;

    const channel =
      typeof item.data?.channelId === 'string'
        ? item.data.channelId
        : typeof item.channel === 'string'
          ? item.channel
          : '';

    const presence = Array.isArray(item.data?.presence)
      ? item.data.presence
      : Array.isArray(item.presence)
        ? item.presence
        : null;

    if (presence) {
      for (const member of presence) {
        events.push({
          channel,
          clientId: member?.clientId,
          action: normalizePresenceAction(member?.action),
        });
      }
      continue;
    }

    const action = normalizePresenceAction(item.action);
    if (action) {
      events.push({ channel, clientId: item.clientId, action });
    }
  }

  return events.filter((event) => event.channel.length > 0);
};

/**
 * Verifies an Ably signed webhook request.
 *
 * Per Ably's documentation: `X-Ably-Key` carries the key name and
 * `X-Ably-Signature` is base64(HMAC-SHA256(rawBody, keySecret)), where
 * keySecret is the part of the API key after the ":".
 */
export const verifyAblySignature = ({
  rawBody,
  signature,
  keyName,
  keys = [],
}) => {
  if (!rawBody || rawBody.length === 0) {
    return { ok: false, reason: 'missing-body' };
  }
  if (typeof signature !== 'string' || signature.length === 0) {
    return { ok: false, reason: 'missing-signature' };
  }
  if (typeof keyName !== 'string' || keyName.trim().length === 0) {
    return { ok: false, reason: 'missing-key-name' };
  }

  const candidates = keys
    .filter((key) => typeof key === 'string' && key.includes(':'))
    .map((key) => {
      const separator = key.indexOf(':');
      return { name: key.slice(0, separator), secret: key.slice(separator + 1) };
    })
    .filter((key) => key.name.length > 0 && key.secret.length > 0);

  if (candidates.length === 0) {
    return { ok: false, reason: 'no-signing-key-configured' };
  }

  const key = candidates.find((candidate) => candidate.name === keyName.trim());
  if (!key) {
    return { ok: false, reason: 'unknown-key' };
  }

  const expected = crypto
    .createHmac('sha256', key.secret)
    .update(rawBody)
    .digest('base64');

  if (!safeEqual(expected, signature.trim())) {
    return { ok: false, reason: 'signature-mismatch' };
  }

  return { ok: true };
};

const normalizeEpochMs = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;

/**
 * Serializes Ably `TokenDetails` metadata into the `/auth` JSON payload.
 * Timestamps remain epoch milliseconds to match `ably-js`, `ably_flutter`,
 * and `ably-android`.
 */
export const buildAblyTokenResponse = ({
  tokenDetails,
  capabilities,
  locationCapabilities,
}) => {
  const payload = {
    success: true,
    token: tokenDetails?.token ?? null,
    capabilities,
    locationCapabilities,
  };

  const expires = normalizeEpochMs(tokenDetails?.expires);
  if (expires !== null) payload.expires = expires;

  const issued = normalizeEpochMs(tokenDetails?.issued);
  if (issued !== null) payload.issued = issued;

  if (
    typeof tokenDetails?.capability === 'string' &&
    tokenDetails.capability.length > 0
  ) {
    payload.capability = tokenDetails.capability;
  } else if (
    tokenDetails?.capability &&
    typeof tokenDetails.capability === 'object'
  ) {
    payload.capability = JSON.stringify(tokenDetails.capability);
  }

  if (
    typeof tokenDetails?.clientId === 'string' &&
    tokenDetails.clientId.length > 0
  ) {
    payload.clientId = tokenDetails.clientId;
  }

  return payload;
};
