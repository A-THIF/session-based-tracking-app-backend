import crypto from 'crypto';
import { logger as defaultLogger } from '../utils/logger.js';

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Assigns a correlation/request ID to every request and echoes it back via
 * `X-Request-Id` so client reports can be matched to Render log lines.
 */
export const attachRequestId = (req, res, next) => {
  const incoming = req.get?.('x-request-id');
  const trimmed = typeof incoming === 'string' ? incoming.trim() : '';
  const requestId = SAFE_REQUEST_ID_RE.test(trimmed)
    ? trimmed
    : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
};

const safeRoutePath = (req) => {
  const base = req.baseUrl || '';
  const routePath =
    typeof req.route?.path === 'string' ? req.route.path : req.path || '';
  // Never include query strings: credentials can arrive in `?token=`.
  return `${base}${routePath}`.split('?')[0] || '/';
};

/**
 * Logs method, route (without query string), HTTP status and duration once the
 * response has finished. Uses `error` for 5xx, `warn` for 4xx, `info` otherwise.
 */
export const createHttpLogger = ({
  logger = defaultLogger,
  includePrefixes = ['/session', '/auth'],
} = {}) => {
  return (req, res, next) => {
    const startPath = `${req.baseUrl || ''}${req.path || ''}`;
    const shouldLog = includePrefixes.some(
      (prefix) => startPath === prefix || startPath.startsWith(`${prefix}/`),
    );
    if (!shouldLog) return next();

    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs =
        Math.round(Number(process.hrtime.bigint() - startedAt) / 1e4) / 100;
      const httpStatus = res.statusCode;
      const fields = {
        requestId: req.requestId,
        method: req.method,
        route: safeRoutePath(req),
        httpStatus,
        durationMs,
        ...(req.logContext || {}),
      };

      if (httpStatus >= 500) {
        logger.error('http.request', fields);
      } else if (httpStatus >= 400) {
        logger.warn('http.request', fields);
      } else {
        logger.info('http.request', fields);
      }
    });

    next();
  };
};

/**
 * Logs unexpected Express errors with stack traces before delegating to the
 * standard JSON error responder.
 */
export const createErrorLogger = ({ logger = defaultLogger } = {}) => {
  return (err, req, res, next) => {
    const httpStatus = Number(err?.status) || 500;
    const fields = {
      requestId: req?.requestId,
      method: req?.method,
      route: safeRoutePath(req || {}),
      httpStatus,
      ...(req?.logContext || {}),
      error: {
        name: err?.name || 'Error',
        message: err?.message || 'Internal Server Error',
        ...(err?.code ? { code: err.code } : {}),
        ...(httpStatus >= 500 && err?.stack ? { stack: err.stack } : {}),
      },
    };
    if (httpStatus >= 500) {
      logger.error('http.unhandled_error', fields);
    } else {
      logger.warn('http.request_error', fields);
    }
    next(err);
  };
};
