import axios from 'axios';

// Geoapify key stays on the server (Render env var) — never sent to the client.
const GEOAPIFY_KEY = process.env.GEOAPIFY_API_KEY;

const STYLE_BASE = 'https://maps.geoapify.com/v1/styles';
const FALLBACK_STYLE = 'osm-bright';

// Explicit style names (`?style=`) win; otherwise the `theme` query picks one
// of the two configured styles. No module-level "last successful style": that
// cache leaked one request's style into every later request across users and
// themes. Resolution is remembered per requested style name only.
const readStyleConfig = () => {
  const dark = (process.env.GEOAPIFY_MAP_STYLE_DARK || process.env.GEOAPIFY_MAP_STYLE || 'dark-matter-brown').trim();
  const light = (process.env.GEOAPIFY_MAP_STYLE_LIGHT || 'osm-bright').trim();
  return { dark, light };
};

export const pickRequestedStyle = (query = {}, config = readStyleConfig()) => {
  const explicit = String(query.style || '').replace(/[^a-z0-9-]/gi, '');
  if (explicit) return explicit;
  const theme = String(query.theme || '').trim().toLowerCase();
  if (theme === 'light') return config.light;
  return config.dark;
};

const GEOAPIFY_URL_RE = /^https:\/\/([a-z0-9.-]+\.geoapify\.com)(\/[^\s]*)$/i;
const ALLOWED_HOST = /(^|\.)geoapify\.com$/i;

// F-09: the proxy exists to serve map assets (vector tiles, sprites, glyphs
// and style-scoped font files) — not arbitrary Geoapify v1 APIs such as
// geocoding, places or routing, which would burn the server's quota on behalf
// of anonymous callers.
const ALLOWED_ASSET_PATH = /^\/v1\/(?:tiles|sprites|glyphs|styles)\//i;

// requestedStyle -> style name that Geoapify actually served. Keyed, so a
// light request can never change what a dark request resolves to.
const resolvedStyles = new Map();

// Host header values are attacker-controlled. Only accept a plain hostname
// (or hostname:port); otherwise fall back to localhost so proxied URLs never
// embed injected content.
const SAFE_HOST_RE =
  /^(?:localhost|127\.0\.0\.1|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::\d{1,5})?$/i;

/** Public origin of this backend, used to build tile proxy URLs. */
export const publicBaseUrl = (req) => {
  const configured = (process.env.PUBLIC_BACKEND_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const host = typeof req?.get === 'function' ? (req.get('host') || '').trim() : '';
  if (!SAFE_HOST_RE.test(host)) return 'http://localhost';
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.protocol === 'http' && !isLocal ? 'https' : req.protocol;
  return `${proto || 'http'}://${host}`;
};

/**
 * Points a Geoapify asset URL (tiles, glyphs, sprite) at our own proxy and
 * strips the apiKey parameter. Placeholders like {z}/{x}/{y} are kept readable
 * so MapLibre can still substitute them on the client.
 */
const toProxyUrl = (raw, base) => {
  const match = GEOAPIFY_URL_RE.exec(raw);
  if (!match) return raw;
  const [, host, rest] = match;
  const queryIndex = rest.indexOf('?');
  const path = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : rest.slice(queryIndex + 1);
  const kept = query
    .split('&')
    .filter((part) => part && !/^apiKey=/i.test(part))
    .join('&');
  const target = `https://${host}${path}${kept ? `?${kept}` : ''}`;
  const encoded = encodeURIComponent(target)
    .replace(/%7B/gi, '{')
    .replace(/%7D/gi, '}');
  return `${base}/proxy?url=${encoded}`;
};

export const rewriteStyleUrls = (value, base) => {
  if (typeof value === 'string') return toProxyUrl(value, base);
  if (Array.isArray(value)) return value.map((item) => rewriteStyleUrls(item, base));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = rewriteStyleUrls(item, base);
    }
    return out;
  }
  return value;
};

const fetchStyleJson = async (style, apiKey) => {
  const { data } = await axios.get(`${STYLE_BASE}/${style}/style.json`, {
    params: { apiKey },
    timeout: 15000,
  });
  return data;
};

/**
 * GET /map/style — Geoapify style JSON with every asset URL proxied.
 *
 * Factory keeps the upstream fetch and cache injectable for tests. Successful
 * styles are cached briefly so repeated anonymous requests do not each spend a
 * Geoapify call.
 */
export const createMapStyleHandler = ({
  apiKey = GEOAPIFY_KEY,
  fetchStyle = fetchStyleJson,
  cache = new Map(),
  maxCacheEntries = 16,
  cacheTtlMs = 5 * 60 * 1000,
  now = () => Date.now(),
  baseUrl = publicBaseUrl,
} = {}) =>
  async (req, res) => {
    if (!apiKey) {
      return res
        .status(503)
        .json({ success: false, message: 'Map tiles are not configured' });
    }

    const requested = pickRequestedStyle(req.query);
    const cachedName = resolvedStyles.get(requested);
    // Candidate chain: the cached resolution, the requested style, then the
    // fallback style, deduped.
    const candidates = [];
    for (const name of [cachedName, requested, FALLBACK_STYLE]) {
      if (name && !candidates.includes(name)) candidates.push(name);
    }

    let styleJson = null;
    let resolved = null;
    let lastError = null;
    for (const name of candidates) {
      const entry = cache.get(name);
      if (entry && entry.expiresAt > now()) {
        styleJson = entry.data;
        resolved = name;
        break;
      }
      if (entry) cache.delete(name);
      try {
        styleJson = await fetchStyle(name, apiKey);
        resolved = name;
        if (cache.size >= maxCacheEntries && !cache.has(name)) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(name, { data: styleJson, expiresAt: now() + cacheTtlMs });
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!styleJson) {
      console.error(
        'Geoapify style fetch failed:',
        lastError?.response?.status || lastError?.code || 'unknown',
      );
      return res
        .status(502)
        .json({ success: false, message: 'Unable to load map style' });
    }
    resolvedStyles.set(requested, resolved);

    const base = `${baseUrl(req)}/map`;
    // Responses vary by theme/style and the asset URLs embed the request host.
    res.set('Cache-Control', 'public, max-age=300');
    res.set('Vary', 'Accept-Encoding');
    return res.json(rewriteStyleUrls(styleJson, base));
  };

export const getMapStyle = createMapStyleHandler();

/**
 * URL allowlist for the tile proxy: HTTPS only, Geoapify-owned host, and a
 * path under one of the map asset namespaces.
 */
export const isAllowedTarget = (raw) => {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    if (!ALLOWED_HOST.test(url.hostname)) return false;
    return ALLOWED_ASSET_PATH.test(url.pathname);
  } catch {
    return false;
  }
};

/** Bounded in-memory cache for successful proxied map assets. */
export const createAssetCache = ({
  maxEntries = 256,
  maxBytes = 8 * 1024 * 1024,
} = {}) => {
  const entries = new Map();
  let bytes = 0;

  const remove = (key) => {
    const existing = entries.get(key);
    if (!existing) return;
    bytes -= existing.data.length;
    entries.delete(key);
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      // Refresh recency.
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key, entry) {
      if (!entry?.data) return;
      const size = entry.data.length;
      if (size > maxBytes) return;
      remove(key);
      while (entries.size >= maxEntries || bytes + size > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
      entries.set(key, entry);
      bytes += size;
    },
    size() {
      return entries.size;
    },
    bytes() {
      return bytes;
    },
  };
};

const defaultAssetCache = createAssetCache();

const assetCacheKey = (url) => {
  const params = [...url.searchParams.entries()]
    .filter(([key]) => key.toLowerCase() !== 'apikey')
    .sort(([a], [b]) => a.localeCompare(b));
  return `${url.origin}${url.pathname}?${new URLSearchParams(params).toString()}`;
};

const defaultFetchAsset = async (url) => {
  const upstream = await axios.get(url.toString(), {
    responseType: 'arraybuffer',
    timeout: 15000,
    validateStatus: () => true,
  });
  return {
    status: upstream.status,
    contentType: upstream.headers?.['content-type'] || 'application/octet-stream',
    data: Buffer.from(upstream.data),
  };
};

/**
 * GET /map/proxy?url=… — forwards a Geoapify tile/glyph/sprite with the key
 * attached. Successful assets are cached in memory so repeated tile requests
 * do not consume an upstream Geoapify call each time.
 */
export const createMapProxyHandler = ({
  apiKey = GEOAPIFY_KEY,
  fetchAsset = defaultFetchAsset,
  cache = defaultAssetCache,
  isTargetAllowed = isAllowedTarget,
} = {}) =>
  async (req, res) => {
    if (!apiKey) {
      return res
        .status(503)
        .json({ success: false, message: 'Map tiles are not configured' });
    }

    const target = req.query.url;
    if (typeof target !== 'string' || !isTargetAllowed(target)) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid map tile request' });
    }

    try {
      const url = new URL(target);
      const cacheKey = assetCacheKey(url);
      const cached = cache.get(cacheKey);
      if (cached) {
        res.set('Content-Type', cached.contentType);
        res.set('Cache-Control', 'public, max-age=86400');
        return res.send(cached.data);
      }

      url.searchParams.set('apiKey', apiKey);
      const upstream = await fetchAsset(url);

      if (upstream.status !== 200) {
        return res.status(upstream.status === 404 ? 404 : 502).end();
      }

      const contentType = upstream.contentType || 'application/octet-stream';
      const data = Buffer.from(upstream.data);
      cache.set(cacheKey, { contentType, data });
      res.set('Content-Type', contentType);
      res.set('Cache-Control', 'public, max-age=86400');
      return res.send(data);
    } catch {
      // Never log the upstream URL: it contains the server API key.
      console.error('Map tile proxy failed');
      return res.status(502).end();
    }
  };

export const proxyMapAsset = createMapProxyHandler();
