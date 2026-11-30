const { Pool } = require("pg");

async function openPostgres(connectionString, seed) {
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5_000, query_timeout: 8_000, statement_timeout: 6_000 });
  pool.on("error", (error) => console.error("[postgres]", error.code || error.name));
  let revision;
  async function read() {
    const { rows: [row] } = await pool.query("SELECT data, revision FROM xx_bot_state WHERE id = 1");
    if (!row) throw new Error("Missing bot state");
    revision = row.revision;
    return row.data;
  }
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS xx_bot_state (
      id integer PRIMARY KEY CHECK (id = 1), data json NOT NULL, revision bigint NOT NULL DEFAULT 0
    )`);
    const existing = await pool.query("SELECT 1 FROM xx_bot_state WHERE id = 1");
    if (!existing.rowCount) {
      await pool.query("INSERT INTO xx_bot_state (id, data) VALUES (1, $1) ON CONFLICT DO NOTHING", [JSON.stringify(seed())]);
    }
    const data = await read();
    return {
      data,
      async write(state) {
        const { rows: [row] } = await pool.query(
          "UPDATE xx_bot_state SET data = $1, revision = revision + 1 WHERE id = 1 AND revision = $2 RETURNING revision",
          [JSON.stringify(state), revision],
        );
        if (!row) throw Object.assign(new Error("Bot state changed in another process"), { code: "STATE_CONFLICT" });
        revision = row.revision;
      },
      close: () => pool.end(),
    };
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}

module.exports = { openPostgres };
