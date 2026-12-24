import { verifySessionToken } from './sessionAuthz.js';

/**
 * Pure helpers for POST /user/identity ownership checks (TRC-03).
 *
 * The user UUID is not a secret: it is stored locally as the TRACE device id
 * and broadcast to every session member as the Ably clientId. Ownership of an
 * identity is therefore proven with a server-issued identity token whose
 * SHA-256 hash is the only thing stored in `users.identity_token_hash`.
 */

export const IDENTITY_TOKEN_HEADER = 'x-identity-token';

export const IDENTITY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const USERNAME_MAX_LENGTH = 100;

export const normalizeIdentityUuid = (value) =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

export const isValidIdentityUuid = (value) =>
  IDENTITY_UUID_PATTERN.test(normalizeIdentityUuid(value));

/**
 * Trims and validates a username. Returns null when unusable so the caller
 * responds with a 400 instead of hitting a DB constraint.
 */
export const normalizeUsername = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > USERNAME_MAX_LENGTH) return null;
  // Control characters allow log/UI forging; reject rather than silently edit.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
};

/** Reads the identity token from the header, falling back to the body. */
export const readIdentityToken = (req) => {
  const candidates = [
    req?.get?.(IDENTITY_TOKEN_HEADER),
    req?.body?.identityToken,
  ];
  const found = candidates.find(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
  return found ? found.trim() : '';
};

/**
 * An existing identity may only be updated by a caller holding the matching
 * identity token. A missing stored hash (legacy row created before tokens
 * existed) fails closed: the UUID alone proves nothing.
 */
export const canUpdateIdentity = ({ providedToken, storedHash }) => {
  if (typeof storedHash !== 'string' || storedHash.length === 0) return false;
  return verifySessionToken(providedToken, storedHash);
};

/** Detects a unique-constraint violation (username or trace id collision). */
export const isUniqueViolation = (err) =>
  err?.code === '23505' ||
  /unique constraint|duplicate key/i.test(String(err?.message ?? ''));
