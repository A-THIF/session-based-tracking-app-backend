const REDACTED_KEY_RE =
  /token|secret|password|apikey|api_key|authorization|cookie|credential|hash|^(lat|lng|latitude|longitude)$|^(name|username|displayname|email|phone)$/i;

const MAX_STRING_LENGTH = 500;

const sanitizeString = (value) => {
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ');
  return cleaned.length > MAX_STRING_LENGTH
    ? `${cleaned.slice(0, MAX_STRING_LENGTH)}...`
    : cleaned;
};

/**
 * Drops sensitive keys recursively so tokens, API keys, authorization headers,
 * raw GPS coordinates and personal names can never be written to logs.
 */
export const redactFields = (input) => {
  if (!input || typeof input !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (REDACTED_KEY_RE.test(key)) continue;
    if (value === null) {
      out[key] = null;
    } else if (typeof value === 'string') {
      out[key] = sanitizeString(value);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value
        .slice(0, 20)
        .map((item) =>
          typeof item === 'string'
            ? sanitizeString(item)
            : typeof item === 'object' && item !== null
              ? redactFields(item)
              : item,
        );
    } else if (value instanceof Error) {
      out[key] = {
        name: value.name,
        message: sanitizeString(value.message || ''),
        ...(value.code ? { code: value.code } : {}),
        ...(value.stack ? { stack: value.stack } : {}),
      };
    } else if (key === 'error' && typeof value === 'object') {
      // Preserve error type/name inside structured `error` objects (matching
      // Error-instance serialization) without weakening `name` redaction elsewhere.
      const safeError = redactFields(value);
      if (typeof value.name === 'string') {
        safeError.name = sanitizeString(value.name);
      }
      out[key] = safeError;
    } else if (typeof value === 'object') {
      out[key] = redactFields(value);
    }
  }
  return out;
};

/**
 * Creates a minimal single-line JSON logger suitable for Render logs.
 * Accepts an injectable sink (`{ info, warn, error }`) for testing.
 */
export const createLogger = ({ sink = console } = {}) => {
  const emit = (level, event, fields = {}) => {
    const safeFields = redactFields(fields);
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...safeFields,
    };
    const line = JSON.stringify(entry);
    const writer =
      level === 'error'
        ? sink.error
        : level === 'warn'
          ? sink.warn
          : sink.info;
    writer.call(sink, line);
    return entry;
  };

  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
};

export const logger = createLogger();

/** Safely attaches non-sensitive correlation fields for the HTTP finish log. */
export const setLogContext = (req, fields) => {
  if (!req || !fields || typeof fields !== 'object') return;
  req.logContext = {
    ...(req.logContext || {}),
    ...redactFields(fields),
  };
};
