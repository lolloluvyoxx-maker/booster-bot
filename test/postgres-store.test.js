const assert = require("node:assert/strict");
const { test } = require("node:test");
const { openPostgres } = require("../postgres-store");

test("PostgreSQL imports once, persists complete bot state and rejects stale writes", {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const url = process.env.TEST_DATABASE_URL;
  const first = await openPostgres(url, () => ({ guilds: { a: { xp: { n: { total: 20 } } } }, afk: {} }));
  try {
    assert.equal(first.data.guilds.a.xp.n.total, 20);
    const stale = await openPostgres(url, () => assert.fail("existing data must win over the file"));
    try {
      const changed = { ...first.data, afk: { n: { reason: "a\u0000b" } }, extra: { all: true } };
      await first.write(changed);
      await assert.rejects(stale.write(stale.data), { code: "STATE_CONFLICT" });
      const restarted = await openPostgres(url, () => assert.fail("migration must not run twice"));
      try { assert.deepEqual(restarted.data, changed); }
      finally { await restarted.close(); }
    } finally { await stale.close(); }
  } finally { await first.close(); }
});
