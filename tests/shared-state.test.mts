// On Netlify, requests land on server copies that share no memory. The spend limit, the release of
// unanswered holds and PayPal's own confirmations must still hold across all of them, so these run
// against a real Postgres with the migration that ships, not the in-memory fallback.

import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NetlifyDB } from "@netlify/database-dev";

const db = new NetlifyDB({ logger: () => {} });
process.env.NETLIFY_DB_URL = await db.start();
process.env.APPROVAL_SECRET = "test-secret-that-is-long-enough-123";
process.env.PAYPAL_CLIENT_ID = "id";
process.env.PAYPAL_CLIENT_SECRET = "secret";
await db.applyMigrations("./netlify/database/migrations");

const { allowRun, forgetOldRuns, PER_DAY, PER_VISITOR_PER_HOUR } = await import("../lib/guard.ts");
const { ANSWER_MINUTES, expiredPending, settlePending, trackPending } = await import("../lib/pending.ts");
const { eventsFor, recordEvent } = await import("../lib/webhook.ts");
const { reserve, spentOn, unreserve } = await import("../lib/spent.ts");
const { releaseExpiredHolds } = await import("../lib/hold.ts");

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-22T12:00:00Z");
const rows = async (table: string) => (await db.query<Record<string, unknown>>(`SELECT * FROM ${table}`)).rows;

beforeEach(async () => { await db.exec("DELETE FROM pending_holds; DELETE FROM run_counts; DELETE FROM webhook_events; DELETE FROM spending;"); });
after(() => setImmediate(() => process.exit()));

test("runs starting at the same moment can't slip past a visitor's limit", async () => {
  const answers = await Promise.all(Array.from({ length: PER_VISITOR_PER_HOUR + 8 }, () => allowRun("203.0.113.5", T0)));
  assert.equal(answers.filter((a) => a === null).length, PER_VISITOR_PER_HOUR);
  assert.equal(await allowRun("203.0.113.6", T0), null, "another visitor isn't affected");
  assert.equal(await allowRun("203.0.113.5", T0 + HOUR), null, "allowed again after an hour");
});

test("the day's ceiling holds, and a blocked visitor doesn't use it up for others", async () => {
  for (let i = 0; i < PER_VISITOR_PER_HOUR + 5; i++) await allowRun("a", T0);
  assert.equal((await rows("run_counts")).find((r) => r.key === "day")?.n, PER_VISITOR_PER_HOUR);
  await db.exec(`UPDATE run_counts SET n = ${PER_DAY} WHERE key = 'day'`);
  assert.match((await allowRun("b", T0)) ?? "", /today's limit/);
  assert.equal(await allowRun("b", T0 + 24 * HOUR), null, "resets the next day");
});

test("a visitor's IP address is never stored", async () => {
  await allowRun("203.0.113.5", T0);
  assert.doesNotMatch(JSON.stringify(await rows("run_counts")), /203\.0\.113/);
});

test("old visitor counters are cleared; today's are kept", async () => {
  await allowRun("old", T0 - 25 * HOUR);
  await allowRun("new", T0);
  await forgetOldRuns(T0);
  assert.equal((await rows("run_counts")).length, 2, "the new visitor and the day");
});

test("an approval's limit holds when items are charged at the same moment, and each item counts once", async () => {
  const same = await Promise.all(Array.from({ length: 5 }, () => reserve("a", 0, 19.6, 70)));
  assert.equal(same.filter(Boolean).length, 1);
  const rest = await Promise.all([1, 2, 3].map((line) => reserve("a", line, 25.2, 70))); // two more fit exactly
  assert.equal(rest.filter(Boolean).length, 2);
  assert.equal((await spentOn("a")).total, 70);
  assert.equal(await reserve("b", 0, 70, 70), true, "another approval isn't affected");

  // A charge that didn't happen gives its amount back, once.
  await unreserve("a", 0, 19.6);
  await unreserve("a", 0, 19.6);
  assert.equal((await spentOn("a")).total, 50.4);
  assert.equal(await reserve("a", 0, 19.6, 70), true);
});

test("two sweeps at once release an expired hold only once; an answered one never", async () => {
  await trackPending("auth-1", T0);
  await trackPending("auth-2", T0);
  await settlePending("auth-2");
  const due = T0 + ANSWER_MINUTES * 60 * 1000;
  assert.deepEqual(await expiredPending(due - 1), [], "not before the window ends");
  assert.deepEqual((await Promise.all([expiredPending(due), expiredPending(due)])).flat(), ["auth-1"]);
});

test("PayPal's retried delivery is stored once and attaches to its own order and proof", async () => {
  const e = { id: "WH-1", type: "PAYMENT.CAPTURE.COMPLETED", at: "2026-12-22T12:00:00Z", order_id: "ORDER-1", custom_id: "okp_1", status: "COMPLETED", amount: 54.99 };
  const refund = { ...e, id: "WH-2", order_id: null, custom_id: "okp_2", amount: null };
  assert.equal(await recordEvent(e), true);
  assert.equal(await recordEvent(e), false);
  assert.equal(await recordEvent(refund), true);
  assert.deepEqual(await eventsFor("ORDER-1", null), [e]);
  assert.deepEqual(await eventsFor(null, "okp_2"), [refund]);
  assert.deepEqual(await eventsFor(null, null), [], "no ids must not match events with missing ids");
});

test("the sweep releases at PayPal; an outage is retried later, a refusal isn't", async () => {
  const realFetch = globalThis.fetch;
  const voided: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/oauth2/token")) return Response.json({ access_token: "t", expires_in: 3600 });
    const id = url.match(/authorizations\/([^/]+)/)![1];
    if (url.endsWith("/void")) {
      if (id === "outage") return Response.json({}, { status: 503 });
      if (id === "charged") return Response.json({}, { status: 422 });
      voided.push(id);
      return new Response(null, { status: 204 });
    }
    return Response.json({ status: "VOIDED" });
  }) as typeof fetch;
  try {
    for (const id of ["stale", "outage", "charged"]) await trackPending(id, Date.now() - HOUR);
    await trackPending("fresh");
    await releaseExpiredHolds();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(voided, ["stale"]);
  assert.deepEqual((await rows("pending_holds")).map((r) => r.authorization_id).sort(), ["fresh", "outage"]);
});

// Last: it stops the database.
test("when the database is down no paid run starts, and cleanup doesn't break the request", async () => {
  await db.stop();
  assert.match((await allowRun("a", T0)) ?? "", /can't start a run/);
  await releaseExpiredHolds();
  await forgetOldRuns(T0);
});
