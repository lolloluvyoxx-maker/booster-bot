const { test } = require("node:test"),
  assert = require("node:assert/strict");
const { renderLimited } = require("../../src/features/leveling/rank-service");
test("busy renderers fail promptly and always release slots after failure", async () => {
  let finish;
  const gate = new Promise((r) => (finish = r));
  const active = ["a", "b", "c"].map((id) => renderLimited(id, () => gate));
  await assert.rejects(
    renderLimited("d", () => assert.fail()),
    /text rank/,
  );
  finish();
  await Promise.all(active);
  await assert.rejects(
    renderLimited("e", async () => {
      throw Error("decode");
    }),
    /decode/,
  );
  assert.equal(await renderLimited("e", async () => 1), 1);
  await assert.rejects(
    renderLimited("e", () => assert.fail()),
    /text rank/,
  );
});
