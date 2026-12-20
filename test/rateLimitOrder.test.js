import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// Set dummy config BEFORE importing app: app.js pulls in db.js/ably.js.
process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:5432/test';
process.env.ABLY_API_KEY ||= 'appid.keyid:secret';
process.env.SESSION_RATE_LIMIT_MAX = '2';
process.env.SESSION_RATE_LIMIT_WINDOW_MS = '60000';

const { default: app } = await import('../src/app.js');
const {
  createSessionRateLimiter,
  DEFAULT_SESSION_RATE_LIMIT_MAX,
} = await import('../src/middleware/sessionRateLimit.js');

const listen = (application) =>
  new Promise((resolve) => {
    const server = application.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });

test('rate limiter executes before /session and /auth route handlers', async () => {
  const { server, port } = await listen(app);
  try {
    // Missing params make the route handlers answer 400 without any DB call.
    const first = await fetch(`http://127.0.0.1:${port}/session/status`);
    assert.equal(first.status, 400);

    const second = await fetch(`http://127.0.0.1:${port}/auth`);
    assert.equal(second.status, 400);

    // Limit is 2 across the shared limiter: this request must be rejected by
    // middleware before the route handler can return its usual 400.
    const third = await fetch(`http://127.0.0.1:${port}/session/status`);
    assert.equal(third.status, 429);
    const body = await third.json();
    assert.equal(body.error, 'TOO_MANY_REQUESTS');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('default limit allows normal two-device traffic behind one NAT IP', async () => {
  assert.ok(
    DEFAULT_SESSION_RATE_LIMIT_MAX >= 240,
    'shared-NAT two-device budget should not be tiny',
  );

  const mini = express();
  mini.use(createSessionRateLimiter({ max: DEFAULT_SESSION_RATE_LIMIT_MAX }));
  mini.get('/session/status', (_req, res) => res.status(200).json({ ok: true }));
  mini.get('/auth', (_req, res) => res.status(200).json({ ok: true }));

  const { server, port } = await listen(mini);
  try {
    // Simulate two devices behind the same IP exchanging status/config
    // requests. None of these normal-use requests may be throttled.
    const results = [];
    for (let i = 0; i < 60; i++) {
      const path = i % 2 === 0 ? '/session/status' : '/auth';
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      results.push(response.status);
    }
    assert.equal(results.includes(429), false);
    assert.ok(results.every((status) => status === 200));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
