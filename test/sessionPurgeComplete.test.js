import test from 'node:test';
import assert from 'node:assert/strict';

// sessionLifecycle imports db.js and config/ably.js, which validate that
// configuration exists at import time. Placeholders avoid needing real
// credentials; every query goes through the injected fake sql client.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/trace_test';
}
if (!process.env.ABLY_API_KEY) {
  process.env.ABLY_API_KEY = 'testkey.testsecret:testsecretvalue';
}

const { purgeSession, purgeSessions } = await import(
  '../src/services/sessionLifecycle.js'
);

const makeFakeSql = () => {
  const executed = [];
  let transactions = 0;

  const sqlClient = (strings, ...values) => {
    const query = {
      text: strings.join('?').replace(/\s+/g, ' ').trim(),
      values,
    };
    executed.push(query);
    return query;
  };
  sqlClient.transaction = async (queries) => {
    transactions++;
    return queries;
  };

  return { sqlClient, executed, get transactions() { return transactions; } };
};

test('F-07 purgeSession deletes every session-scoped table and the session row', async () => {
  const fake = makeFakeSql();
  await purgeSession('AB12CD', fake.sqlClient);

  assert.equal(fake.transactions, 1);
  const texts = fake.executed.map((q) => q.text);

  assert.ok(
    texts.some((t) => t.startsWith('DELETE FROM participant_history')),
    'participant_history must be purged',
  );
  assert.ok(
    texts.some((t) => t.startsWith('DELETE FROM location_history')),
    'location_history must be purged',
  );
  assert.ok(
    texts.some((t) => t.startsWith('DELETE FROM participants')),
    'participants must be purged',
  );
  assert.ok(
    texts.some((t) => t === 'DELETE FROM sessions WHERE code = ?'),
    'sessions row must be deleted, not merely deactivated',
  );
  assert.equal(
    texts.some((t) => /UPDATE\s+sessions/i.test(t)),
    false,
    'sessions row must not be left behind as inactive',
  );

  // The parent row is removed last so child references never dangle.
  assert.ok(texts[texts.length - 1].startsWith('DELETE FROM sessions'));

  // Every statement targets only the requested session code.
  for (const query of fake.executed) {
    assert.deepEqual(query.values, ['AB12CD']);
  }
});

test('F-07 purgeSessions deletes all four tables for every expired code', async () => {
  const fake = makeFakeSql();
  await purgeSessions(['AB12CD', 'EF34GH'], fake.sqlClient);

  assert.equal(fake.transactions, 1);
  const texts = fake.executed.map((q) => q.text);
  assert.equal(texts.length, 4);
  for (const table of [
    'participant_history',
    'location_history',
    'participants',
    'sessions',
  ]) {
    assert.ok(
      texts.some((t) => t.startsWith(`DELETE FROM ${table}`)),
      `${table} must be purged in batch`,
    );
  }
  assert.ok(texts[texts.length - 1].startsWith('DELETE FROM sessions'));
  for (const query of fake.executed) {
    assert.deepEqual(query.values, [['AB12CD', 'EF34GH']]);
  }
});

test('F-07 purgeSessions is a no-op for an empty code list', async () => {
  const fake = makeFakeSql();
  const result = await purgeSessions([], fake.sqlClient);
  assert.deepEqual(result, []);
  assert.equal(fake.transactions, 0);
  assert.equal(fake.executed.length, 0);
});
