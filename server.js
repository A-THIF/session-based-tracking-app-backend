import 'dotenv/config';
import app from './src/app.js';
import { initDb, sql } from './src/db/db.js';
import userRoutes from './src/routes/userRoutes.js';
import authRoutes from './src/routes/authRoutes.js';
import sessionRoutes from './src/routes/sessionRoutes.js';
import { purgeSessions } from './src/services/sessionLifecycle.js';
import { logger } from './src/utils/logger.js';

const PORT = process.env.PORT || 3000;

// 🛡️ Rate limiting for /session and /auth is mounted in app.js BEFORE the
// route handlers so it actually executes. The old copy here ran after the
// routes had already been registered and therefore never applied.

// 🛣️ Route Registration
app.use('/user', userRoutes);
app.use('/auth', authRoutes);
app.use('/session', sessionRoutes);

// 🧹 Optimized Batch Janitor (Matches your latest logs)
setInterval(async () => {
  console.log("🧹 Janitor scanning...");
  try {
    const expired = await sql`
      SELECT code FROM sessions
      WHERE expires_at < NOW() AND is_active = TRUE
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
}, 60 * 60 * 1000);

initDb().then(() => {
  app.listen(PORT, () => console.log(`🚀 Trace Server running on port ${PORT}`));
}).catch(err => {
  console.error("❌ Startup failed:", err);
  process.exit(1);
});