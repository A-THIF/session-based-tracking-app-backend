// src/db/usernameUniqueMigration.js
//
// Enforces case-insensitive unique usernames on `users` via a functional
// unique index on LOWER(username). Kept out of db.js so unit tests can pass
// a recording fake `sql` without a live DATABASE_URL.

export const USERNAME_LOWER_INDEX = 'users_username_lower_key';

/**
 * Verifies no case-insensitive duplicate usernames exist, then creates
 * `users_username_lower_key` idempotently.
 */
export const ensureUsernameUniqueLowerIndex = async (sql) => {
  const duplicates = await sql`
    SELECT LOWER(username) AS uname_lower, COUNT(*)::int AS cnt
    FROM users
    GROUP BY LOWER(username)
    HAVING COUNT(*) > 1
  `;

  if (Array.isArray(duplicates) && duplicates.length > 0) {
    throw new Error(
      `Cannot create ${USERNAME_LOWER_INDEX}: ${duplicates.length} case-insensitive duplicate username(s) exist`,
    );
  }

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_key
    ON users (LOWER(username));
  `;

  return { created: true };
};
