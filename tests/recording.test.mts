// Recording mode exists so every take of the demo video plays the same way without paying for or
// waiting on the AI again. It must be invisible when off (the public demo always calls the AI),
// and when on it must replay the exact saved answer for the same input and run live for a new one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

process.chdir(await mkdtemp(path.join(tmpdir(), "recording-")));
const { recorded } = await import("../lib/recording.ts");
const { allowRun, resetGuard, PER_VISITOR_PER_HOUR } = await import("../lib/guard.ts");

function counter() {
  let calls = 0;
  return { live: async () => ({ answer: `live #${++calls}` }), calls: () => calls };
}

test("off: every call goes to the live AI, nothing is replayed", async () => {
  delete process.env.RECORDING_MODE;
  const c = counter();
  await recorded("draft", { text: "shoes" }, c.live);
  await recorded("draft", { text: "shoes" }, c.live);
  assert.equal(c.calls(), 2);
});

test("on: the first take runs live, later takes get the same answer back without calling it", async () => {
  process.env.RECORDING_MODE = "1";
  process.env.RECORDING_SPEED = "0";
  const c = counter();
  const first = await recorded("check", { content: "listing A" }, c.live);
  const second = await recorded("check", { content: "listing A" }, c.live);
  assert.deepEqual(second, first);
  assert.equal(c.calls(), 1, "the second take must not call the AI");
  delete process.env.RECORDING_MODE;
});

test("on: a different input is never answered with another input's recording", async () => {
  process.env.RECORDING_MODE = "1";
  process.env.RECORDING_SPEED = "0";
  const c = counter();
  await recorded("check", { content: "listing B" }, c.live);
  const other = await recorded("check", { content: "listing C" }, c.live);
  assert.equal(c.calls(), 2);
  assert.equal(other.answer, "live #2");
  delete process.env.RECORDING_MODE;
});

test("the run limit still applies to the public demo; only recording mode lifts it", async () => {
  resetGuard();
  delete process.env.RECORDING_MODE;
  for (let i = 0; i < PER_VISITOR_PER_HOUR; i++) await allowRun("a", 1000);
  assert.match((await allowRun("a", 1000)) ?? "", /wait a bit/);
  process.env.RECORDING_MODE = "1";
  assert.equal(await allowRun("a", 1000), null);
  delete process.env.RECORDING_MODE;
});
