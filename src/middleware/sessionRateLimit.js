import rateLimit from 'express-rate-limit';
import { logger as defaultLogger } from '../utils/logger.js';

/**
 * Shared rate limit for /session and /auth.
 *
 * Two phones behind the same NAT share one IP, so the default budget must be
 * generous enough for normal host+guest traffic (hourly token renewals,
 * reconnects, participant/status reads, route requests) in a 15-minute window.
 * Set SESSION_RATE_LIMIT_MAX / SESSION_RATE_LIMIT_WINDOW_MS to tune.
 */
export const DEFAULT_SESSION_RATE_LIMIT_MAX = 600;
export const DEFAULT_SESSION_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

// F-09: map style/tile requests are cheaper to serve than session traffic but
// directly consume the server-side Geoapify quota, so they get their own
// budget. Override with MAP_RATE_LIMIT_MAX / MAP_RATE_LIMIT_WINDOW_MS.
export const DEFAULT_MAP_RATE_LIMIT_MAX = 600;
export const DEFAULT_MAP_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const buildRateLimiter = ({ max, windowMs, logger }) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      logger.warn('http.rate_limited', {
        requestId: req.requestId,
        method: req.method,
        route: `${req.baseUrl || ''}${req.path || ''}`.split('?')[0] || '/',
        httpStatus: 429,
        ip: req.ip,
      });
      res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: 'Slow down! You are moving too fast.',
      });
    },
  });

export const createSessionRateLimiter = ({
  max = Number(process.env.SESSION_RATE_LIMIT_MAX) ||
    DEFAULT_SESSION_RATE_LIMIT_MAX,
  windowMs = Number(process.env.SESSION_RATE_LIMIT_WINDOW_MS) ||
    DEFAULT_SESSION_RATE_LIMIT_WINDOW_MS,
  logger = defaultLogger,
} = {}) => buildRateLimiter({ max, windowMs, logger });

export const createMapRateLimiter = ({
  max = Number(process.env.MAP_RATE_LIMIT_MAX) ||
    DEFAULT_MAP_RATE_LIMIT_MAX,
  windowMs = Number(process.env.MAP_RATE_LIMIT_WINDOW_MS) ||
    DEFAULT_MAP_RATE_LIMIT_WINDOW_MS,
  logger = defaultLogger,
} = {}) => buildRateLimiter({ max, windowMs, logger });

export const sessionRateLimiter = createSessionRateLimiter();
export const mapRateLimiter = createMapRateLimiter();
