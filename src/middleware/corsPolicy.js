/**
 * F-12: CORS is restricted to explicitly configured browser origins.
 *
 * TRACE clients are mobile apps, which do not send an Origin header and are
 * unaffected by CORS. A wildcard was unnecessary surface area. Set
 * CORS_ALLOWED_ORIGINS to a comma-separated list (for example
 * "https://app.example.com") when a browser client is genuinely needed.
 * Traditional pattern matching is intentionally not used.
 */
export const parseAllowedOrigins = (value = '') =>
  String(value)
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin.length > 0 && origin !== '*');

export const createCorsOptions = ({
  allowedOrigins = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS),
} = {}) => ({
  origin(origin, callback) {
    if (!origin) return callback(null, false);
    const normalized = String(origin).trim().replace(/\/+$/, '');
    return callback(null, allowedOrigins.includes(normalized));
  },
  methods: ['GET', 'POST', 'DELETE'],
  allowedHeaders: [
    'Content-Type',
    'x-session-token',
    'x-identity-token',
    'x-device-id',
    'x-request-id',
  ],
  exposedHeaders: ['x-request-id'],
  credentials: false,
  maxAge: 600,
});
