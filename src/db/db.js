import ws from "ws";
import { neon, neonConfig, Pool } from "@neondatabase/serverless";
import { ensureParticipantStatusSchema } from "./participantStatusMigration.js";
import { ensureUsernameUniqueLowerIndex } from "./usernameUniqueMigration.js";

neonConfig.webSocketConstructor = ws;

// DB connection (HTTP query client for simple single-statement queries)
export const sql = neon(process.env.DATABASE_URL);

// Lazy WebSocket Pool for interactive transactions (BEGIN ... FOR UPDATE ... COMMIT)
let _pool;
const getPool = () => {
  if (!_pool) {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is missing in .env");
    }
    _pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return _pool;
};

/**
 * Runs [fn(client)] inside a single PostgreSQL interactive transaction.
 * Commits on success and rolls back on any thrown error.
 */
export const withTransaction = async (fn) => {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {
      // Preserve the original error if rollback also fails.
    }
    throw err;
  } finally {
    client.release();
  }
};

export const initDb = async () => {
  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is missing in .env");
    }

    console.log("🔌 Connecting to database...");

    // Enable UUID generation
    await sql`CREATE EXTENSION IF NOT EXISTS "pgcrypto";`;

    // =========================
    // 1. Sessions Table
    // =========================
    await sql`
  CREATE TABLE IF NOT EXISTS sessions (
    id SERIAL PRIMARY KEY,
    code VARCHAR(6) UNIQUE NOT NULL,
    host_id VARCHAR(50),
    duration_minutes INTEGER DEFAULT 60,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    is_active BOOLEAN DEFAULT TRUE,
    started_at TIMESTAMPTZ
  );
`;

    // =========================
    // 2. Participants Table
    // =========================
    await sql`
      CREATE TABLE IF NOT EXISTS participants (
        id SERIAL PRIMARY KEY,
        session_code VARCHAR(6) REFERENCES sessions(code) ON DELETE CASCADE,
        device_id VARCHAR(100),
        joined_at TIMESTAMPTZ DEFAULT NOW(),
        name VARCHAR(100),
        status VARCHAR(20) NOT NULL DEFAULT 'pending'
      );
    `;

    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS participants_session_device_key
      ON participants (session_code, device_id);
    `;

    // =========================
    // 3. Location History Table
    // =========================
    await sql`
      CREATE TABLE IF NOT EXISTS location_history (
        id SERIAL PRIMARY KEY,
        session_code VARCHAR(6) REFERENCES sessions(code) ON DELETE CASCADE,
        device_id VARCHAR(100) NOT NULL,
        latitude DOUBLE PRECISION NOT NULL,
        longitude DOUBLE PRECISION NOT NULL,
        recorded_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    // =========================
    // 3.1 Participant History Table
    // =========================
    await sql`
      CREATE TABLE IF NOT EXISTS participant_history (
        id SERIAL PRIMARY KEY,
        session_code VARCHAR(6) REFERENCES sessions(code) ON DELETE CASCADE,
        device_id VARCHAR(100) NOT NULL,
        previous_status VARCHAR(20),
        new_status VARCHAR(20) NOT NULL,
        changed_at TIMESTAMPTZ DEFAULT NOW(),
        event_type VARCHAR(50) NOT NULL, -- join, approve, reject, leave, reconnect, disconnect
        triggered_by VARCHAR(50) -- host, system, participant
      );
    `;

    // Add index for faster participant history queries
    await sql`
      CREATE INDEX IF NOT EXISTS participant_history_session_device_time
      ON participant_history (session_code, device_id, changed_at DESC);
    `;

    // =========================
// 4. Users Table
// =========================
await sql`
  CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username VARCHAR(100) UNIQUE NOT NULL,
    trace_id VARCHAR(20) UNIQUE NOT NULL,
    profile_type VARCHAR(50) DEFAULT 'genz_1',
    is_dark_theme BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    last_seen TIMESTAMPTZ DEFAULT NOW()
  );
`;

    // =========================
    // 5. Non-destructive migrations
    // =========================
    // `CREATE TABLE IF NOT EXISTS` never alters a table that already exists,
    // so new nullable columns are added explicitly. Nothing is dropped or
    // recreated, and existing rows are preserved.
    await sql`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS host_token_hash TEXT;
    `;

    await sql`
      ALTER TABLE participants
      ADD COLUMN IF NOT EXISTS token_hash TEXT;
    `;

    await sql`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
    `;

    // TRC-03: identity ownership credential hash for POST /user/identity.
    // Nullable and additive; legacy rows fail closed until re-registered.
    await sql`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS identity_token_hash TEXT;
    `;

    await sql`
      ALTER TABLE participants
      ADD COLUMN IF NOT EXISTS name VARCHAR(100);
    `;

    // Add last_seen timestamp for connectivity tracking
    await sql`
      ALTER TABLE participants
      ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;
    `;

    // Add left_at timestamp for explicit departures
    await sql`
      ALTER TABLE participants
      ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ;
    `;

    // Host approval workflow: every participant starts pending until the host
    // approves them (including rejoining devices). This is idempotent and
    // never rewrites an existing approved/pending status — see the module for
    // the reasoning (the old NOT NULL DEFAULT form backfilled every row).
    await ensureParticipantStatusSchema(sql);
    await ensureUsernameUniqueLowerIndex(sql);

    console.log("🐘 Database ready");
  } catch (err) {
    console.error("❌ DB Initialization Failed:", err.message);
    throw err;
  }
};