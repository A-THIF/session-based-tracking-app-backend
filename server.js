import 'dotenv/config';
import app from './src/app.js';
import { initDb, sql } from './src/db/db.js';
import userRoutes from './src/routes/userRoutes.js';
import authRoutes from './src/routes/authRoutes.js';
import sessionRoutes from './src/routes/sessionRoutes.js';
import { purgeSessions } from './src/services/sessionLifecycle.js';
import { logger } from './src/utils/logger.js';
import { webhookSigningConfigIssues } from './src/utils/sessionAuthz.js';

const PORT = process.env.PORT || 3000;

// 🛡️ Rate limiting for /session and /auth is mounted in app.js BEFORE the
// route handlers so it actually executes. The old copy here ran after the
// routes had already been registered and therefore never applied.

// 🛣️ Route Registration
app.use('/user', userRoutes);
app.use('/auth', authRoutes);
app.use('/session', sessionRoutes);

// 🧹 Optimized Batch Janitor (Matches your latest logs)
// F-07: scan every 5 minutes (was hourly) and include already-inactive expired
// rows so leftovers from the previous incomplete purge are also removed.
const JANITOR_INTERVAL_MS = 5 * 60 * 1000;
setInterval(async () => {
  console.log("🧹 Janitor scanning...");
  try {
    const expired = await sql`
      SELECT code FROM sessions
      WHERE expires_at < NOW()
    `;

    if (expired.length === 0) {
      console.log("✅ No expired sessions");
      return;
    }

    const codes = expired.map(s => s.code);

    // Atomic: an expired session is purged completely or not at all.
    await purgeSessions(codes);

    logger.info('session.expired', {
      count: codes.length,
      sessionCodes: codes,
      reason: 'expired',
    });
  } catch (err) {
    logger.error('db.operation.failed', {
      operation: 'session.expiry_janitor',
      error: err,
    });
  }
}, JANITOR_INTERVAL_MS);

// F-10: production should run with NODE_ENV=production (Render env var).
// Error bodies are already generic regardless, but keep the operator aware.
if (process.env.NODE_ENV !== 'production') {
  console.warn('⚠️ NODE_ENV is not "production"');
  logger.warn('config.node_env.not_production', {
    nodeEnv: process.env.NODE_ENV || 'unset',
  });
}

// F-09: the map style response embeds this backend's public origin in every
// proxied tile URL. Warn when it is not pinned, because the fallback trusts
// the request Host header.
if (!(process.env.PUBLIC_BACKEND_URL || '').trim()) {
  console.warn(
    '⚠️ PUBLIC_BACKEND_URL is not set; map style URLs fall back to the request Host header',
  );
  logger.warn('config.public_backend_url.missing', {});
}

// F-04: surface webhook signing misconfiguration at startup instead of
// discovering it as a silent 401 `unknown-key` in production logs.
const webhookConfigIssues = webhookSigningConfigIssues({
  webhookKey: process.env.ABLY_WEBHOOK_KEY,
  apiKey: process.env.ABLY_API_KEY,
});
if (webhookConfigIssues.length > 0) {
  for (const issue of webhookConfigIssues) {
    console.warn(`⚠️ Ably webhook config: ${issue}`);
  }
  logger.warn('config.ably_webhook.invalid', { issues: webhookConfigIssues });
}

initDb().then(() => {
  app.listen(PORT, () => console.log(`🚀 Trace Server running on port ${PORT}`));
}).catch(err => {
  console.error("❌ Startup failed:", err);
  process.exit(1);
});