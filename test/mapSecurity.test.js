import test from 'node:test';
import assert from 'node:assert/strict';

// app.js imports db.js and ably.js, which require configuration at import.
// Placeholders are enough: the map routes below are rejected by the rate
// limiter / missing-key guard without touching the database or Ably.
process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/trace_test';
process.env.ABLY_API_KEY ||= 'testkey.testsecret:testsecretvalue';
process.env.MAP_RATE_LIMIT_MAX = '2';
process.env.MAP_RATE_LIMIT_WINDOW_MS = '60000';
process.env.SESSION_RATE_LIMIT_MAX = '1000';

const {
  isAllowedTarget,
  createAssetCache,
  createMapProxyHandler,
  createMapStyleHandler,
  publicBaseUrl,
} = await import('../src/controllers/mapController.js');
const { default: app } = await import('../src/app.js');

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    sent: null,
    ended: false,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
    set(name, value) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    send(data) {
      res.sent = data;
      return res;
    },
    end() {
      res.ended = true;
      return res;
    },
  };
  return res;
};

const makeReq = (url) => ({
  query: { url },
  get: () => 'trace.example.test',
  protocol: 'https',
});

test('F-09 map proxy only allows HTTPS Geoapify map asset paths', () => {
  const allowed = [
    'https://maps.geoapify.com/v1/tiles/tile?style=osm-bright&x=1&y=2&z=3',
    'https://maps.geoapify.com/v1/sprites/map?apiKey=x',
    'https://maps.geoapify.com/v1/glyphs/roboto/0-255.pbf',
    'https://maps.geoapify.com/v1/styles/osm-bright/glyphs/roboto/0-255.pbf',
  ];
  for (const url of allowed) {
    assert.equal(isAllowedTarget(url), true, url);
  }

  const rejected = [
    'https://maps.geoapify.com/v1/geocode/search?text=chennai',
    'https://maps.geoapify.com/v1/places?categories=catering',
    'https://maps.geoapify.com/v1/routing?waypoints=1,2|3,4',
    'https://maps.geoapify.com/v1/',
    'https://maps.geoapify.com/v2/tiles/tile',
    'http://maps.geoapify.com/v1/tiles/tile',
    'https://evil.example/v1/tiles/tile',
    'https://maps.geoapify.com.evil.example/v1/tiles/tile',
    'not-a-url',
    '',
    null,
  ];
  for (const url of rejected) {
    assert.equal(isAllowedTarget(url), false, String(url));
  }
});

test('F-09 proxy rejects non-asset requests before any upstream fetch', async () => {
  let fetches = 0;
  const handler = createMapProxyHandler({
    apiKey: 'server-key',
    cache: createAssetCache(),
    fetchAsset: async () => {
      fetches++;
      return { status: 200, contentType: 'image/png', data: Buffer.from('x') };
    },
  });
  const res = makeRes();
  await handler(
    makeReq('https://maps.geoapify.com/v1/geocode/search?text=abc'),
    res,
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.equal(fetches, 0);
});

test('F-09 proxy injects the server key and caches successful assets', async () => {
  let fetches = 0;
  let lastUrl = null;
  const cache = createAssetCache();
  const handler = createMapProxyHandler({
    apiKey: 'server-key',
    cache,
    fetchAsset: async (url) => {
      fetches++;
      lastUrl = url;
      return {
        status: 200,
        contentType: 'image/png',
        data: Buffer.from('tile-bytes'),
      };
    },
  });

  const res1 = makeRes();
  await handler(
    makeReq('https://maps.geoapify.com/v1/tiles/tile?style=osm-bright&z=1'),
    res1,
  );
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.headers['content-type'], 'image/png');
  assert.equal(res1.headers['cache-control'], 'public, max-age=86400');
  assert.equal(res1.sent.toString(), 'tile-bytes');
  assert.equal(fetches, 1);
  assert.equal(lastUrl.searchParams.get('apiKey'), 'server-key');

  // Same asset requested again (even with a client-supplied apiKey param):
  // served from cache, no second upstream call.
  const res2 = makeRes();
  await handler(
    makeReq(
      'https://maps.geoapify.com/v1/tiles/tile?z=1&style=osm-bright&apiKey=attacker',
    ),
    res2,
  );
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.sent.toString(), 'tile-bytes');
  assert.equal(fetches, 1);
  assert.equal(cache.size(), 1);
});

test('F-09 proxy does not cache upstream failures', async () => {
  let fetches = 0;
  const handler = createMapProxyHandler({
    apiKey: 'server-key',
    cache: createAssetCache(),
    fetchAsset: async () => {
      fetches++;
      return fetches === 1
        ? { status: 404, contentType: 'text/plain', data: Buffer.from('no') }
        : { status: 200, contentType: 'image/png', data: Buffer.from('ok') };
    },
  });
  const url = 'https://maps.geoapify.com/v1/tiles/tile?z=2';
  const first = makeRes();
  await handler(makeReq(url), first);
  assert.equal(first.statusCode, 404);

  const second = makeRes();
  await handler(makeReq(url), second);
  assert.equal(second.statusCode, 200);
  assert.equal(fetches, 2);
});

test('F-09 asset cache is bounded by entries and bytes', () => {
  const cache = createAssetCache({ maxEntries: 2, maxBytes: 10 });
  cache.set('a', { data: Buffer.from('123456') }); // 6 bytes
  cache.set('b', { data: Buffer.from('1234') }); // 4 bytes, total 10
  assert.equal(cache.size(), 2);
  cache.set('c', { data: Buffer.from('1') }); // evicts a
  assert.equal(cache.size(), 2);
  assert.equal(cache.get('a'), null);
  assert.ok(cache.get('b'));
  assert.ok(cache.get('c'));

  // Oversized entries are skipped instead of evicting everything.
  cache.set('huge', { data: Buffer.from('x'.repeat(11)) });
  assert.equal(cache.get('huge'), null);
  assert.ok(cache.bytes() <= 10);
});

test('F-09 style handler proxies asset URLs and caches upstream style JSON', async () => {
  let fetches = 0;
  const handler = createMapStyleHandler({
    apiKey: 'server-key',
    cache: new Map(),
    cacheTtlMs: 1000,
    now: () => 5000,
    baseUrl: () => 'https://trace.example.test',
    fetchStyle: async (style, key) => {
      fetches++;
      assert.equal(key, 'server-key');
      assert.ok(style.length > 0);
      return {
        version: 8,
        sprite: `https://maps.geoapify.com/v1/sprites/${style}?apiKey=${key}`,
        sources: {
          tiles: {
            tiles: [
              `https://maps.geoapify.com/v1/tiles/tile?style=${style}&apiKey=${key}`,
            ],
          },
        },
      };
    },
  });

  const req = { query: { theme: 'dark' }, get: () => 'ignored', protocol: 'https' };
  const res1 = makeRes();
  await handler(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(fetches, 1);
  assert.ok(
    res1.body.sources.tiles.tiles[0].startsWith(
      'https://trace.example.test/map/proxy?url=',
    ),
  );
  assert.equal(JSON.stringify(res1.body).includes('server-key'), false);

  // Second request within TTL is served from cache.
  const res2 = makeRes();
  await handler(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(fetches, 1);
});

test('F-09 style handler fails closed without key and does not cache failures', async () => {
  const noKey = createMapStyleHandler({
    apiKey: '',
    cache: new Map(),
    fetchStyle: async () => {
      throw new Error('must not be called');
    },
  });
  const missing = makeRes();
  await noKey({ query: {}, get: () => 'x', protocol: 'https' }, missing);
  assert.equal(missing.statusCode, 503);

  let fetches = 0;
  const flaky = createMapStyleHandler({
    apiKey: 'server-key',
    cache: new Map(),
    baseUrl: () => 'https://trace.example.test',
    fetchStyle: async () => {
      fetches++;
      // The first request tries the requested style and the fallback style.
      if (fetches <= 2) throw new Error('upstream down');
      return { version: 8 };
    },
  });
  const req = { query: {}, get: () => 'x', protocol: 'https' };
  const first = makeRes();
  await flaky(req, first);
  assert.equal(first.statusCode, 502);

  const second = makeRes();
  await flaky(req, second);
  assert.equal(second.statusCode, 200);
  assert.equal(fetches, 3);
});

test('F-09 public base URL prefers configured origin and sanitizes Host', () => {
  const previous = process.env.PUBLIC_BACKEND_URL;
  try {
    process.env.PUBLIC_BACKEND_URL = 'https://api.trace.example/';
    assert.equal(
      publicBaseUrl({ get: () => 'evil.example', protocol: 'http' }),
      'https://api.trace.example',
    );

    delete process.env.PUBLIC_BACKEND_URL;
    assert.equal(
      publicBaseUrl({
        get: () => 'trace.example.test',
        protocol: 'https',
      }),
      'https://trace.example.test',
    );
    assert.equal(
      publicBaseUrl({ get: () => 'localhost:3000', protocol: 'http' }),
      'http://localhost:3000',
    );
    // Attacker-controlled Host values are not echoed into tile URLs.
    assert.equal(
      publicBaseUrl({ get: () => 'evil.example/path?x=1', protocol: 'https' }),
      'http://localhost',
    );
    assert.equal(
      publicBaseUrl({ get: () => '', protocol: 'https' }),
      'http://localhost',
    );
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_BACKEND_URL;
    else process.env.PUBLIC_BACKEND_URL = previous;
  }
});

test('F-09 /map routes are rate limited before handlers run', async () => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  try {
    const url = `http://127.0.0.1:${port}/map/style`;
    const first = await fetch(url);
    assert.equal(first.status, 503); // no GEOAPIFY key configured in tests

    const second = await fetch(url);
    assert.equal(second.status, 503);

    const third = await fetch(url);
    assert.equal(third.status, 429);
    const body = await third.json();
    assert.equal(body.error, 'TOO_MANY_REQUESTS');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
