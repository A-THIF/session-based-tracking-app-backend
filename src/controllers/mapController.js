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

// requestedStyle -> style name that Geoapify actually served. Keyed, so a
// light request can never change what a dark request resolves to.
const resolvedStyles = new Map();

/** Public origin of this backend, used to build tile proxy URLs. */
const publicBaseUrl = (req) => {
  const configured = (process.env.PUBLIC_BACKEND_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const host = req.get('host') || '';
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.protocol === 'http' && !isLocal ? 'https' : req.protocol;
  return `${proto}://${host}`;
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

const fetchStyleJson = async (style) => {
  const { data } = await axios.get(`${STYLE_BASE}/${style}/style.json`, {
    params: { apiKey: GEOAPIFY_KEY },
    timeout: 15000,
  });
  return data;
};

/** GET /map/style — Geoapify style JSON with every asset URL proxied. */
export const getMapStyle = async (req, res) => {
  if (!GEOAPIFY_KEY) {
    return res
      .status(503)
      .json({ success: false, message: 'Map tiles are not configured' });
  }

  const requested = pickRequestedStyle(req.query);
  const cached = resolvedStyles.get(requested);
  // Candidate chain: the requested style, then the fallback style, deduped.
  const candidates = [];
  for (const name of [cached, requested, FALLBACK_STYLE]) {
    if (name && !candidates.includes(name)) candidates.push(name);
  }

  let styleJson;
  let resolved = null;
  let lastError = null;
  for (const name of candidates) {
    try {
      styleJson = await fetchStyleJson(name);
      resolved = name;
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!styleJson) {
    console.error('Geoapify style fetch failed:', lastError?.message);
    return res
      .status(502)
      .json({ success: false, message: 'Unable to load map style' });
  }
  resolvedStyles.set(requested, resolved);

  const base = `${publicBaseUrl(req)}/map`;
  // Responses vary by theme/style and the asset URLs embed the request host.
  res.set('Cache-Control', 'public, max-age=300');
  res.set('Vary', 'Accept-Encoding');
  return res.json(rewriteStyleUrls(styleJson, base));
};

const isAllowedTarget = (raw) => {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    if (!ALLOWED_HOST.test(url.hostname)) return false;
    return url.pathname.startsWith('/v1/');
  } catch {
    return false;
  }
};

/** GET /map/proxy?url=… — forwards a Geoapify tile/glyph/sprite with the key attached. */
export const proxyMapAsset = async (req, res) => {
  if (!GEOAPIFY_KEY) {
    return res
      .status(503)
      .json({ success: false, message: 'Map tiles are not configured' });
  }

  const target = req.query.url;
  if (typeof target !== 'string' || !isAllowedTarget(target)) {
    return res
      .status(400)
      .json({ success: false, message: 'Invalid map tile request' });
  }

  try {
    const url = new URL(target);
    url.searchParams.set('apiKey', GEOAPIFY_KEY);

    const upstream = await axios.get(url.toString(), {
      responseType: 'arraybuffer',
      timeout: 15000,
      validateStatus: () => true,
    });

    if (upstream.status !== 200) {
      return res.status(upstream.status === 404 ? 404 : 502).end();
    }

    res.set('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=86400');
    return res.send(Buffer.from(upstream.data));
  } catch (err) {
    console.error('Map tile proxy failed:', err.message);
    return res.status(502).end();
  }
};
