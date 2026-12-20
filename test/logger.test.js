import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createLogger, redactFields, setLogContext } from '../src/utils/logger.js';
import {
  attachRequestId,
  createHttpLogger,
  createErrorLogger,
} from '../src/middleware/requestLogger.js';
import { createSessionRateLimiter } from '../src/middleware/sessionRateLimit.js';

const makeCaptureSink = () => {
  const entries = [];
  const push = (level) => (line) => {
    entries.push({ level, raw: line, parsed: JSON.parse(line) });
  };
  return {
    entries,
    sink: {
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
    },
  };
};

const listen = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });

test('redactFields drops tokens, keys, auth headers, GPS coordinates and names', () => {
  const cleaned = redactFields({
    sessionCode: 'AB12CD',
    role: 'guest',
    status: 'approved',
    token: 'secret-token',
    sessionToken: 'secret-session-token',
    apiKey: 'secret-api-key',
    authorization: 'Bearer xyz',
    token_hash: 'deadbeef',
    lat: 12.97,
    lng: 80.24,
    latitude: 12.97,
    longitude: 80.24,
    name: 'Alice',
    username: 'alice_1',
    phone: '+15551234567',
    nested: {
      name: 'Alice Nested',
      email: 'alice@example.com',
      locationAccess: 'granted',
    },
    error: {
      name: 'TypeError',
      message: 'boom',
      token: 'nested-secret',
    },
  });

  assert.deepEqual(cleaned, {
    sessionCode: 'AB12CD',
    role: 'guest',
    status: 'approved',
    nested: { locationAccess: 'granted' },
    error: { name: 'TypeError', message: 'boom' },
  });
});

test('createLogger emits single-line JSON with ts, level, event, and safe fields', () => {
  const { entries, sink } = makeCaptureSink();
  const log = createLogger({ sink });

  log.info('session.participant.approved', {
    requestId: 'req-123',
    sessionCode: 'AB12CD',
    role: 'guest',
    status: 'approved',
    token: 'must-never-appear',
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].level, 'info');
  assert.equal(entries[0].parsed.level, 'info');
  assert.equal(entries[0].parsed.event, 'session.participant.approved');
  assert.equal(entries[0].parsed.sessionCode, 'AB12CD');
  assert.equal(entries[0].parsed.requestId, 'req-123');
  assert.ok(entries[0].parsed.ts);
  assert.equal(entries[0].raw.includes('must-never-appear'), false);
});

test('http logger logs session/auth routes without query strings and maps levels by status', async () => {
  const { entries, sink } = makeCaptureSink();
  const log = createLogger({ sink });

  const app = express();
  app.use(attachRequestId);
  app.use(createHttpLogger({ logger: log }));
  const limiter = createSessionRateLimiter({ max: 2, logger: log });
  app.use('/session', limiter);
  app.use('/auth', limiter);

  app.get('/auth', (req, res) => {
    setLogContext(req, { sessionCode: 'AB12CD', role: 'guest', status: 'pending' });
    res.status(200).json({ ok: true });
  });
  app.get('/session/status', (_req, res) => res.status(403).json({ error: 'denied' }));
  app.get('/health', (_req, res) => res.status(200).json({ ok: true }));

  const { server, port } = await listen(app);
  try {
    // /health should not emit http.request logs.
    await fetch(`http://127.0.0.1:${port}/health`);

    // Query string token must never appear in logs.
    const r1 = await fetch(`http://127.0.0.1:${port}/auth?token=TOP_SECRET_TOKEN`, {
      headers: { 'x-request-id': 'client-req-1' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-request-id'), 'client-req-1');

    // 403 logs at warn.
    const r2 = await fetch(`http://127.0.0.1:${port}/session/status?code=AB12CD`);
    assert.equal(r2.status, 403);

    // 3rd request hits rate limiter -> http.rate_limited + 429 http.request.
    const r3 = await fetch(`http://127.0.0.1:${port}/auth`);
    assert.equal(r3.status, 429);
    const body3 = await r3.json();
    assert.equal(body3.error, 'TOO_MANY_REQUESTS');

    assert.equal(entries.some((e) => e.raw.includes('TOP_SECRET_TOKEN')), false);

    const authEntry = entries.find(
      (e) => e.parsed.event === 'http.request' && e.parsed.route === '/auth' && e.parsed.httpStatus === 200,
    );
    assert.ok(authEntry);
    assert.equal(authEntry.level, 'info');
    assert.equal(authEntry.parsed.requestId, 'client-req-1');
    assert.equal(authEntry.parsed.sessionCode, 'AB12CD');
    assert.equal(authEntry.parsed.role, 'guest');
    assert.equal(typeof authEntry.parsed.durationMs, 'number');

    const deniedEntry = entries.find(
      (e) => e.parsed.event === 'http.request' && e.parsed.httpStatus === 403,
    );
    assert.ok(deniedEntry);
    assert.equal(deniedEntry.level, 'warn');

    const rateLimitEntry = entries.find(
      (e) => e.parsed.event === 'http.rate_limited',
    );
    assert.ok(rateLimitEntry);
    assert.equal(rateLimitEntry.level, 'warn');
    assert.equal(rateLimitEntry.parsed.httpStatus, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('error logger records 5xx stack traces and skips stacks on 4xx', async () => {
  const { entries, sink } = makeCaptureSink();
  const log = createLogger({ sink });

  const app = express();
  app.use(attachRequestId);
  app.get('/session/boom', (_req, _res, next) => next(new Error('DB exploded')));
  app.get('/session/bad', (_req, _res, next) => {
    const err = new Error('Bad input');
    err.status = 400;
    next(err);
  });
  app.use(createErrorLogger({ logger: log }));
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const { server, port } = await listen(app);
  try {
    const boom = await fetch(`http://127.0.0.1:${port}/session/boom`);
    assert.equal(boom.status, 500);

    const bad = await fetch(`http://127.0.0.1:${port}/session/bad`);
    assert.equal(bad.status, 400);

    const errEntry = entries.find((e) => e.parsed.event === 'http.unhandled_error');
    assert.ok(errEntry);
    assert.equal(errEntry.level, 'error');
    assert.equal(errEntry.parsed.httpStatus, 500);
    assert.equal(errEntry.parsed.error.name, 'Error');
    assert.equal(errEntry.parsed.error.message, 'DB exploded');
    assert.ok(errEntry.parsed.error.stack.includes('DB exploded'));

    const warnEntry = entries.find((e) => e.parsed.event === 'http.request_error');
    assert.ok(warnEntry);
    assert.equal(warnEntry.level, 'warn');
    assert.equal(warnEntry.parsed.httpStatus, 400);
    assert.equal(warnEntry.parsed.error.name, 'Error');
    assert.equal(warnEntry.parsed.error.stack, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
