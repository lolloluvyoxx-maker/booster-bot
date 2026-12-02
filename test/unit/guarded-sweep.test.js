const { test } = require("node:test"),
  assert = require("node:assert/strict");
const { guardedSweep } = require("../../src/features/booster/booster-sync");
test("grace survives repeated scans, reboost cancels, uncertain preflight makes zero kicks", async () => {
  let kicks = 0,
    now = 1000;
  const state = {},
    protectedIds = new Set(),
    candidate = () => ({ candidate: true, kick: async () => kicks++ });
  const args = {
    ids: ["1", "2"],
    state,
    source: "s",
    target: "t",
    graceMs: 1000,
    population: 100,
    valid: () => true,
    inspect: async (id) => (protectedIds.has(id) ? null : candidate()),
    persist: async () => {},
    alert: async () => {},
  };
  await guardedSweep({ ...args, now });
  assert.equal(kicks, 0);
  protectedIds.add("1");
  await guardedSweep({ ...args, now: 1500 });
  assert.equal(state.pending["1"], undefined);
  protectedIds.clear();
  await assert.rejects(
    guardedSweep({
      ...args,
      now: 3000,
      inspect: async (id) => {
        if (id === "2") throw Error("API");
        return candidate();
      },
    }),
  );
  assert.equal(kicks, 0);
  await guardedSweep({ ...args, now: 3000 });
  assert.equal(kicks, 1);
  assert.equal(state.pending["1"], 3000);
  await guardedSweep({ ...args, now: 3100, dry: true });
  assert.equal(kicks, 1);
});
test("fifty percent trips the percentage breaker even below the absolute cap", async () => {
  let alerts = 0;
  const r = await guardedSweep({
    ids: ["1"],
    state: { target: "t", pending: { 1: 1 } },
    valid: () => true,
    target: "t",
    now: 2000,
    graceMs: 1000,
    population: 2,
    inspect: async () => ({ candidate: true, kick: () => assert.fail() }),
    persist: async () => {},
    alert: async () => alerts++,
  });
  assert.equal(r.blocked, true);
  assert.equal(alerts, 1);
});

test("invalid stored grace timestamps restart grace and notify once", async () => {
  const notices = [];
  const opts = {
    ids: ["1"],
    state: { target: "t", pending: { 1: -500000 } },
    target: "t",
    valid: () => true,
    population: 100,
    graceMs: 1000,
    persist: async () => {},
    alert: async () => {},
    notify: async (id) => notices.push(id),
    inspect: async () => ({
      candidate: true,
      kick: () => assert.fail("malformed grace must not authorize a kick"),
    }),
  };
  await guardedSweep({ ...opts, now: 10000 });
  await guardedSweep({ ...opts, now: 10200 });
  assert.equal(opts.state.pending["1"], 10000);
  assert.deepEqual(notices, ["1"]);
});
