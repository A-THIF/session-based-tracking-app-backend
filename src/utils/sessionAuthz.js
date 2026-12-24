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
 * Maximum lifetime of an Ably token issued to a client.
 *
 * Ably tokens cannot be revoked individually, so short-lived tokens are the
 * revocation mechanism: rejection, leave and early session end only take
 * effect at Ably once the already-issued token expires (or the SDK renews it
 * and the backend denies the request). Keeping this window small bounds how
 * long stale realtime capabilities can survive after access is revoked.
 */
export const MAX_ABLY_TOKEN_TTL_MS = 5 * 60 * 1000;

/**
 * Computes the Ably token TTL for a session: never longer than
 * [MAX_ABLY_TOKEN_TTL_MS], never beyond the session expiry, and never below
 * one second. An unparseable expiry falls back to the minimum so a malformed
 * row cannot mint a long-lived token.
 */
export const computeAblyTokenTtlMs = (sessionExpiresAt, nowMs = Date.now()) => {
  const expiryMs = new Date(sessionExpiresAt).getTime();
  const remainingMs = expiryMs - nowMs;
  if (!Number.isFinite(remainingMs)) return 1000;
  return Math.max(1000, Math.min(MAX_ABLY_TOKEN_TTL_MS, remainingMs));
};

/**
 * Decides whether a caller may reclaim an existing participant row.
 *
 * The row's own credential must match. Legacy rows written before
 * credentials existed have `token_hash IS NULL`, which no token can ever
 * match, so they fail closed instead of letting anyone who knows the device
 * id claim an existing (possibly approved) participant slot. The host can
 * remove such a row (reject) so the device can join again with fresh
 * credentials.
 */
export const canReclaimParticipantSlot = ({ providedToken, storedHash }) =>
  verifySessionToken(providedToken, storedHash);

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
 *
 * Lifecycle events (`session_state`, `participant_status`) are published
 * exclusively by the backend using its own Ably API key. Clients — host and
 * guest alike — must never hold `publish` on this channel, otherwise any
 * member could forge a session end, a session start or an approval event.
 *
 * - Host / approved guest: subscribe/presence/history (no publish).
 * - Pending / disconnected guest: subscribe + presence only so they can
 *   wait for approval and session_state events.
 * - Rejected / left / unknown: null (token issuance denied).
 */
export const ablyCapabilitiesForMember = ({ isHost: memberIsHost, status }) => {
  if (memberIsHost || canAccessSessionResources(status)) {
    return ['subscribe', 'presence', 'history'];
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

/**
 * Reads the bearer credential from the `x-session-token` header or JSON body.
 *
 * F-12: query-string tokens (`?token=`) are no longer accepted. URLs leak into
 * proxy logs, browser history and analytics; every TRACE client already sends
 * the header.
 */
export const readSessionToken = (req) => {
  const candidates = [
    req?.get?.('x-session-token'),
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
 * Parses an Ably signing key of the form `keyName:keySecret`.
 *
 * Surrounding whitespace (common in environment configuration) is trimmed.
 * Returns null for missing values, key-name-only values (the secret part is
 * required to verify the HMAC) and other malformed strings.
 */
export const parseAblySigningKey = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const separator = trimmed.indexOf(':');
  if (separator <= 0) return null;
  const name = trimmed.slice(0, separator).trim();
  const secret = trimmed.slice(separator + 1).trim();
  if (name.length === 0 || secret.length === 0) return null;
  return { name, secret };
};

/**
 * Reports webhook signing configuration problems without ever returning key
 * material. Used at startup and on webhook rejection to turn a silent
 * `unknown-key` into an actionable configuration diagnostic.
 */
export const webhookSigningConfigIssues = ({ webhookKey, apiKey } = {}) => {
  const issues = [];
  const webhookTrimmed =
    typeof webhookKey === 'string' ? webhookKey.trim() : '';
  const apiTrimmed = typeof apiKey === 'string' ? apiKey.trim() : '';

  if (webhookTrimmed.length > 0 && !parseAblySigningKey(webhookTrimmed)) {
    issues.push(
      'ABLY_WEBHOOK_KEY is malformed: expected the full "keyName:keySecret" value',
    );
  }
  const validKeys = [webhookTrimmed, apiTrimmed].filter(
    (key) => parseAblySigningKey(key) !== null,
  );
  if (validKeys.length === 0) {
    issues.push(
      'No valid Ably signing key configured for presence webhooks (set ABLY_WEBHOOK_KEY to "keyName:keySecret")',
    );
  }
  return issues;
};

/**
 * Verifies an Ably signed webhook request.
 *
 * Per Ably's documentation: `X-Ably-Key` carries the key name and
 * `X-Ably-Signature` is base64(HMAC-SHA256(rawBody, keySecret)), where
 * keySecret is the part of the API key after the ":".
 *
 * Every configured key with the matching name is tried, so a stale duplicate
 * entry (for example an old webhook secret with the same key name) can never
 * mask the valid key.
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

  const candidates = keys.map(parseAblySigningKey).filter(Boolean);
  if (candidates.length === 0) {
    return { ok: false, reason: 'no-signing-key-configured' };
  }

  const headerKeyName = keyName.trim();
  const matching = candidates.filter(
    (candidate) => candidate.name === headerKeyName,
  );
  if (matching.length === 0) {
    return { ok: false, reason: 'unknown-key' };
  }

  const providedSignature = signature.trim();
  for (const key of matching) {
    const expected = crypto
      .createHmac('sha256', key.secret)
      .update(rawBody)
      .digest('base64');
    if (safeEqual(expected, providedSignature)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: 'signature-mismatch' };
};

/**
 * Stable cache key for a signed webhook delivery. The signature is a unique
 * HMAC over the exact body for a given key, so hashing it identifies a
 * delivery without storing the raw header value.
 */
export const webhookReplayKey = ({ keyName, signature }) => {
  const name = typeof keyName === 'string' ? keyName.trim() : '';
  const sig = typeof signature === 'string' ? signature.trim() : '';
  if (name.length === 0 || sig.length === 0) return null;
  return crypto
    .createHash('sha256')
    .update(`${name}:${sig}`)
    .digest('hex');
};

/**
 * In-memory duplicate/replay guard for signed webhook deliveries.
 *
 * Ably does not provide a signature timestamp, so freshness is enforced by
 * remembering each accepted signature for a bounded window: an identical
 * signed request inside the window is acknowledged (200) without being
 * processed again, and concurrent duplicates are suppressed while the first
 * is still in flight. Failed processing releases the slot so Ably's retry is
 * processed normally.
 */
export const createWebhookReplayGuard = ({
  ttlMs = 15 * 60 * 1000,
  maxEntries = 1000,
  now = () => Date.now(),
} = {}) => {
  const seen = new Map();
  const inFlight = new Set();

  const prune = (current) => {
    for (const [key, expiresAt] of seen) {
      if (expiresAt <= current) seen.delete(key);
    }
  };

  const remember = (key, current) => {
    prune(current);
    if (seen.size >= maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.set(key, current + ttlMs);
  };

  return {
    /** Returns false when this delivery is a duplicate or already in flight. */
    begin(key) {
      if (typeof key !== 'string' || key.length === 0) return true;
      const current = now();
      prune(current);
      const expiresAt = seen.get(key);
      if (expiresAt !== undefined && expiresAt > current) return false;
      if (inFlight.has(key)) return false;
      inFlight.add(key);
      return true;
    },
    /** Marks the delivery processed; later duplicates are suppressed. */
    commit(key) {
      if (typeof key !== 'string' || key.length === 0) return;
      inFlight.delete(key);
      remember(key, now());
    },
    /** Releases the slot so a failed delivery can be retried. */
    release(key) {
      if (typeof key === 'string') inFlight.delete(key);
    },
    size() {
      prune(now());
      return seen.size;
    },
  };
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
