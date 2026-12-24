import test from 'node:test';
import assert from 'node:assert/strict';

// Configure the allowed origin BEFORE importing the app.
process.env.CORS_ALLOWED_ORIGINS =
  'https://app.trace.test, https://admin.trace.test/';
process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/trace_test';
process.env.ABLY_API_KEY ||= 'testkey.testsecret:testsecretvalue';
process.env.SESSION_RATE_LIMIT_MAX = '1000';
process.env.MAP_RATE_LIMIT_MAX = '1000';

const { default: app } = await import('../src/app.js');
const { parseAllowedOrigins, createCorsOptions } = await import(
  '../src/middleware/corsPolicy.js'
);
const { readSessionToken } = await import('../src/utils/sessionAuthz.js');

const withServer = async (fn) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

test('F-12 allowed origins are parsed strictly and wildcard is ignored', () => {
  assert.deepEqual(
    parseAllowedOrigins('https://a.test, https://b.test/ ,, * ,  '),
    ['https://a.test', 'https://b.test'],
  );
  assert.deepEqual(parseAllowedOrigins(''), []);
  assert.deepEqual(parseAllowedOrigins(undefined), []);
  assert.deepEqual(parseAllowedOrigins('*'), []);
});

test('F-12 CORS headers are sent only for configured origins', async () => {
  await withServer(async (base) => {
    const allowed = await fetch(`${base}/`, {
      headers: { Origin: 'https://app.trace.test' },
    });
    assert.equal(allowed.status, 200);
    assert.equal(
      allowed.headers.get('access-control-allow-origin'),
      'https://app.trace.test',
    );

    // Trailing slash in configuration still matches the browser's origin.
    const normalized = await fetch(`${base}/`, {
      headers: { Origin: 'https://admin.trace.test' },
    });
    assert.equal(
      normalized.headers.get('access-control-allow-origin'),
      'https://admin.trace.test',
    );

    const denied = await fetch(`${base}/`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);

    // Mobile clients send no Origin and continue to work unchanged.
    const mobile = await fetch(`${base}/`);
    assert.equal(mobile.status, 200);
    assert.equal(mobile.headers.get('access-control-allow-origin'), null);
  });
});

test('F-12 preflight allows configured origins and rejects others', async () => {
  await withServer(async (base) => {
    const allowed = await fetch(`${base}/user/identity`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.trace.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-session-token',
      },
    });
    assert.ok([200, 204].includes(allowed.status));
    assert.equal(
      allowed.headers.get('access-control-allow-origin'),
      'https://app.trace.test',
    );
    const allowHeaders = (
      allowed.headers.get('access-control-allow-headers') || ''
    ).toLowerCase();
    assert.ok(allowHeaders.includes('x-session-token'));
    assert.ok(allowHeaders.includes('content-type'));

    const denied = await fetch(`${base}/user/identity`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  });
});

test('F-12 createCorsOptions rejects wildcard and unlisted origins', () => {
  const options = createCorsOptions({ allowedOrigins: ['https://ok.test'] });
  const check = (origin) =>
    new Promise((resolve) => {
      options.origin(origin, (_err, allowed) => resolve(allowed));
    });
  return Promise.all([
    check('https://ok.test'),
    check('https://evil.test'),
    check('null'),
    check(undefined),
  ]).then(([ok, evil, nullOrigin, missing]) => {
    assert.equal(ok, true);
    assert.equal(evil, false);
    assert.equal(nullOrigin, false);
    assert.equal(missing, false);
  });
});

test('F-12 query-string session tokens are never accepted', async () => {
  assert.equal(
    readSessionToken({
      get: () => undefined,
      query: { token: 'leaked-in-url' },
      body: {},
    }),
    '',
  );

  await withServer(async (base) => {
    // Route reaches the missing-credential guard (401) even though a token is
    // present in the query string.
    const response = await fetch(
      `${base}/session/status?code=AB12CD&deviceId=guest-device-1&token=leaked-in-url`,
    );
    assert.equal(response.status, 401);
  });
});
