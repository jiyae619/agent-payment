// Run: npm test
// The disk cache saves paying twice for the same AI answer. It must never hand back an answer for a
// different input (another model, prompt or listing), must respect age limits, and must be off for evals.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { diskGet, diskSet } from "../lib/disk-cache.ts";

const dir = mkdtempSync(path.join(tmpdir(), "okay-pay-cache-"));
process.env.CACHE_DIR = dir;
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("a saved answer comes back for the same input, and survives a fresh read from disk", async () => {
  delete process.env.DISK_CACHE;
  const key = { model: "claude-haiku-5-5", system: "prompt v1", content: "listing A" };
  await diskSet("check", key, { results: [{ verdict: "checked" }] });
  assert.deepEqual(await diskGet("check", key), { results: [{ verdict: "checked" }] });
});

test("a different model, prompt or input never gets the saved answer", async () => {
  delete process.env.DISK_CACHE;
  await diskSet("check", { model: "m1", system: "p1", content: "c1" }, "answer");
  assert.equal(await diskGet("check", { model: "m2", system: "p1", content: "c1" }), undefined);
  assert.equal(await diskGet("check", { model: "m1", system: "p2", content: "c1" }), undefined);
  assert.equal(await diskGet("check", { model: "m1", system: "p1", content: "c2" }), undefined);
  assert.equal(await diskGet("terms", { model: "m1", system: "p1", content: "c1" }), undefined, "kinds are kept apart");
});

test("an answer older than its age limit is not used", async () => {
  delete process.env.DISK_CACHE;
  const day = 24 * 60 * 60 * 1000;
  await diskSet("policy-page", "trailco.com", { text: "30 days" }, 0);
  assert.equal(await diskGet("policy-page", "trailco.com", 7 * day, 8 * day), undefined);
  assert.deepEqual(await diskGet("policy-page", "trailco.com", 7 * day, 6 * day), { text: "30 days" });
});

test("DISK_CACHE=0 turns it off both ways, so evals always get fresh answers", async () => {
  process.env.DISK_CACHE = "0";
  await diskSet("check", "eval-key", "stale");
  assert.equal(await diskGet("check", "eval-key"), undefined);
  delete process.env.DISK_CACHE;
  assert.equal(await diskGet("check", "eval-key"), undefined, "nothing was written while it was off");
});
