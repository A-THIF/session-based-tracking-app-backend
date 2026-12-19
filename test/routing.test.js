import test from 'node:test';
import assert from 'node:assert/strict';
import polyline from '@mapbox/polyline';
import {
  parseRouteQuery,
  normalizeRouteMode,
  routeProfileFor,
  normalizeStadiaRoute,
  normalizeOrsRoute,
  buildStraightLineFallback,
  parseCoordinate,
} from '../src/utils/routing.js';
import {
  pickRequestedStyle,
  rewriteStyleUrls,
} from '../src/controllers/mapController.js';

test('parseRouteQuery rejects missing or out-of-range coordinates', () => {
  assert.equal(parseRouteQuery({}).ok, false);
  assert.equal(
    parseRouteQuery({ startLat: 12, startLng: 80, endLat: null, endLng: 81 })
      .ok,
    false,
  );
  assert.equal(
    parseRouteQuery({ startLat: 91, startLng: 80, endLat: 12, endLng: 81 }).ok,
    false,
  );
  // Number(null) === 0 must not be accepted as a valid coordinate.
  assert.equal(parseCoordinate(null, -90, 90), null);
  assert.equal(parseCoordinate('', -90, 90), null);
  assert.equal(parseCoordinate(0, -90, 90), 0);
});

test('parseRouteQuery returns parsed endpoints and normalized mode', () => {
  const parsed = parseRouteQuery({
    startLat: '12.9',
    startLng: '80.2',
    endLat: '13.05',
    endLng: '80.3',
    mode: 'DRIVING',
  });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.start, { lat: 12.9, lng: 80.2 });
  assert.deepEqual(parsed.end, { lat: 13.05, lng: 80.3 });
  assert.equal(parsed.mode, 'driving');
  assert.equal(normalizeRouteMode('flying'), 'walking');
  assert.equal(normalizeRouteMode(undefined), 'walking');
  assert.deepEqual(routeProfileFor('walking'), {
    stadiaCosting: 'pedestrian',
    orsProfile: 'foot-walking',
  });
  assert.deepEqual(routeProfileFor('driving'), {
    stadiaCosting: 'auto',
    orsProfile: 'driving-car',
  });
});

test('normalizeStadiaRoute scales kilometres to metres and decodes shape', () => {
  const shape = polyline.encode(
    [
      [12.9, 80.2],
      [12.95, 80.25],
      [13.0, 80.3],
    ],
    6,
  );
  const route = normalizeStadiaRoute({
    trip: {
      legs: [{ shape }],
      summary: { length: 12.34, time: 900 },
    },
  });
  assert.equal(route.provider, 'stadia');
  assert.equal(route.isFallback, false);
  assert.equal(route.distanceMeters, 12340);
  assert.equal(route.durationSeconds, 900);
  assert.equal(route.points.length, 3);
  assert.ok(Math.abs(route.points[0].latitude - 12.9) < 1e-4);
  assert.ok(Math.abs(route.points[0].longitude - 80.2) < 1e-4);
});

test('normalizeStadiaRoute derives duration when time missing', () => {
  const shape = polyline.encode(
    [
      [12.9, 80.2],
      [13.0, 80.3],
    ],
    6,
  );
  const route = normalizeStadiaRoute({
    trip: { legs: [{ shape }], summary: { length: 1 } },
  });
  assert.ok(route.durationSeconds > 0);
});

test('normalizeStadiaRoute rejects malformed responses', () => {
  assert.throws(() => normalizeStadiaRoute({}));
  assert.throws(() => normalizeStadiaRoute({ trip: { legs: [] } }));
  assert.throws(() =>
    normalizeStadiaRoute({
      trip: {
        legs: [{ shape: polyline.encode([[0, 0]], 6) }],
        summary: { length: 1 },
      },
    }),
  );
});

test('normalizeOrsRoute parses GeoJSON lon/lat coordinates', () => {
  const route = normalizeOrsRoute({
    features: [
      {
        geometry: {
          coordinates: [
            [80.2, 12.9],
            [80.3, 13.0],
          ],
        },
        properties: { summary: { distance: 1500, duration: 300 } },
      },
    ],
  });
  assert.equal(route.provider, 'ors');
  assert.equal(route.isFallback, false);
  assert.equal(route.distanceMeters, 1500);
  assert.equal(route.durationSeconds, 300);
  assert.deepEqual(route.points[0], { latitude: 12.9, longitude: 80.2 });
});

test('normalizeOrsRoute rejects missing coordinates or distance', () => {
  assert.throws(() => normalizeOrsRoute({ features: [] }));
  assert.throws(() =>
    normalizeOrsRoute({
      features: [
        {
          geometry: { coordinates: [[80.2, 12.9]] },
          properties: { summary: { distance: 100 } },
        },
      ],
    }),
  );
});

test('buildStraightLineFallback is flagged and only two points', () => {
  const fallback = buildStraightLineFallback(
    { lat: 12.9, lng: 80.2 },
    { lat: 13.0, lng: 80.3 },
  );
  assert.equal(fallback.provider, 'fallback');
  assert.equal(fallback.isFallback, true);
  assert.equal(fallback.points.length, 2);
  assert.ok(fallback.distanceMeters > 14000);
  assert.ok(fallback.durationSeconds > 0);
});

test('pickRequestedStyle maps themes without leaking across requests', () => {
  const config = { dark: 'dark-matter-brown', light: 'osm-bright' };
  assert.equal(pickRequestedStyle({ theme: 'light' }, config), 'osm-bright');
  assert.equal(pickRequestedStyle({ theme: 'dark' }, config), 'dark-matter-brown');
  assert.equal(pickRequestedStyle({}, config), 'dark-matter-brown');
  assert.equal(
    pickRequestedStyle({ style: 'dark-matter-brown', theme: 'light' }, config),
    'dark-matter-brown',
  );
  assert.equal(
    pickRequestedStyle({ style: '../../etc/passwd' }, config),
    'etcpasswd',
  );
});

test('rewriteStyleUrls proxies Geoapify assets and strips the API key', () => {
  const rewritten = rewriteStyleUrls(
    {
      sources: {
        openmaptiles: {
          tiles: ['https://maps.geoapify.com/v1/tiles/tile?apiKey=SECRET&style=x'],
        },
      },
      sprite: 'https://maps.geoapify.com/v1/sprites/map?apiKey=SECRET',
      glyphs: 'https://example.com/glyphs',
    },
    'https://api.example.com/map',
  );
  const tile = rewritten.sources.openmaptiles.tiles[0];
  assert.ok(tile.startsWith('https://api.example.com/map/proxy?url='));
  assert.ok(!tile.includes('SECRET'));
  assert.ok(tile.includes('style%3Dx'));
  assert.ok(!rewritten.sprite.includes('SECRET'));
  assert.equal(rewritten.glyphs, 'https://example.com/glyphs');
});
