import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Deliberately "development" to prove error bodies are generic there too.
process.env.NODE_ENV = 'development';
process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/trace_test';
process.env.ABLY_API_KEY ||= 'testkey.testsecret:testsecretvalue';
process.env.SESSION_RATE_LIMIT_MAX = '1000';
process.env.MAP_RATE_LIMIT_MAX = '1000';

const { formatErrorResponse } = await import(
  '../src/utils/errorResponse.js'
);
const { default: app } = await import('../src/app.js');

test('F-10 5xx errors never expose exception messages or database details', () => {
  const dbError = Object.assign(
    new Error('relation "participants" does not exist at character 42'),
    {
      code: '42P01',
      detail: 'Undefined table',
      constraint: 'participants_session_code_fkey',
      stack: 'Error: relation "participants" does not exist\n    at db.js:1:1',
      status: 500,
    },
  );

  const { status, body } = formatErrorResponse(dbError);
  assert.equal(status, 500);
  assert.deepEqual(body, {
    success: false,
    message: 'Internal Server Error',
  });
  const serialized = JSON.stringify(body);
  for (const leaked of [
    'relation',
    'participants',
    '42P01',
    'Undefined table',
    'stack',
    'details',
  ]) {
    assert.equal(serialized.includes(leaked), false, leaked);
  }
});

test('F-10 5xx statuses stay generic and invalid statuses fall back to 500', () => {
  assert.deepEqual(
    formatErrorResponse(Object.assign(new Error('upstream secret'), { status: 503 })),
    { status: 503, body: { success: false, message: 'Internal Server Error' } },
  );
  assert.deepEqual(formatErrorResponse(new Error('boom')), {
    status: 500,
    body: { success: false, message: 'Internal Server Error' },
  });
  assert.deepEqual(formatErrorResponse({ status: 'nonsense' }), {
    status: 500,
    body: { success: false, message: 'Internal Server Error' },
  });
});

test('F-10 4xx errors are generic too and do not echo the exception text', () => {
  const parseError = Object.assign(
    new SyntaxError('Unexpected token } in JSON at position 4 near password hash'),
    { status: 400, expose: true },
  );
  const { status, body } = formatErrorResponse(parseError);
  assert.equal(status, 400);
  assert.deepEqual(body, { success: false, message: 'Bad Request' });
  assert.equal(JSON.stringify(body).includes('JSON'), false);
  assert.equal(JSON.stringify(body).includes('password'), false);
});

test('F-10 malformed JSON request receives a generic 400 without parser details', async () => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/user/identity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"uuid": "broken"',
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.deepEqual(body, { success: false, message: 'Bad Request' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('F-10 sessionController no longer returns err.message in responses', async () => {
  const source = await readFile(
    new URL('../src/controllers/sessionController.js', import.meta.url),
    'utf8',
  );
  assert.equal(/details\s*:\s*err/.test(source), false);
  assert.equal(/error\s*:\s*err\.message/.test(source), false);
});
