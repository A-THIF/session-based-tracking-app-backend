import axios from 'axios';

// Geoapify key stays on the server (Render env var) — never sent to the client.
const GEOAPIFY_KEY = process.env.GEOAPIFY_API_KEY;

const STYLE_BASE = 'https://maps.geoapify.com/v1/styles';
const PREFERRED_STYLE = (process.env.GEOAPIFY_MAP_STYLE || 'dark-matter-brown').trim();
const FALLBACK_STYLE = 'osm-bright';

const GEOAPIFY_URL_RE = /^https:\/\/([a-z0-9.-]+\.geoapify\.com)(\/[^\s]*)$/i;
const ALLOWED_HOST = /(^|\.)geoapify\.com$/i;

// Remembers the first style Geoapify actually serves, so later requests skip
// the failing preferred name.
let resolvedStyle = null;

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

  const requested =
    String(req.query.style || '').replace(/[^a-z0-9-]/gi, '') ||
    resolvedStyle ||
    PREFERRED_STYLE;

  let styleJson;
  try {
    styleJson = await fetchStyleJson(requested);
    resolvedStyle = requested;
  } catch (err) {
    // Unknown/renamed style name — try the fallback once.
    if (requested !== FALLBACK_STYLE) {
      try {
        styleJson = await fetchStyleJson(FALLBACK_STYLE);
        resolvedStyle = FALLBACK_STYLE;
      } catch (fallbackErr) {
        console.error('Geoapify style fetch failed:', fallbackErr.message);
        return res
          .status(502)
          .json({ success: false, message: 'Unable to load map style' });
      }
    } else {
      console.error('Geoapify style fetch failed:', err.message);
      return res
        .status(502)
        .json({ success: false, message: 'Unable to load map style' });
    }
  }

  const base = `${publicBaseUrl(req)}/map`;
  res.set('Cache-Control', 'public, max-age=300');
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
