// Run: npm test
// 10,000 random mandates × proposals × contexts, checked against the promises the shopper is shown.
// Example tests prove the rules we thought of; this proves no mix of inputs slips past them.
// Each invariant is worked out here from the raw inputs, not by asking decide() what it did.
// A second test holds every case, good ones included, to the exact outcome the shopper's rules give.
//
// Reproduce a failure: SEED=<seed printed in the failure> npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type Decision } from "../lib/enforce.ts";
import type { Checkin } from "../lib/mandate.ts";
import { approvedQty, expected, HOUR, makeCase, neededPrefs, NOW, prng, sameStore, type Case } from "./enforce-cases.mts";

const CASES = 10_000;
const SEED = Number(process.env.SEED ?? 20261107);


// The invariants, each computed from the raw case. Returns the names of any broken ones.
function broken(c: Case, d: Decision): string[] {
  const { mandate: m, proposal: p, context: ctx } = c;
  const out: string[] = [];
  const captured = d.action === "capture";

  if (captured) {
    const max = m.payment.amount_range.max;
    if (max === null || !(d.amount <= max)) out.push("capture exceeds the approved limit");
    if (!(d.amount <= ctx.held)) out.push("capture exceeds the amount held");
    // A $0 or negative total means the price wasn't read; charging it is never what the shopper approved.
    if (!(d.amount > 0)) out.push("captured a total that isn't a real price");
    // In a cart, the limit is for everything bought together.
    if (ctx.cart_total !== undefined && (max === null || !(ctx.cart_total <= max))) out.push("captured while the cart is over the approved limit");
  }

  // The store list is a hard limit on its own; the "new store" check-in only matters when there is no list.
  const stores = m.checkout.allowed_merchants.map((s) => s.domain);
  const onList = stores.some((s) => sameStore(s, p.product.store));
  if (captured && stores.length > 0 && !onList) out.push("captured from a store the shopper didn't allow");
  if (captured && (m.checkout.avoid_merchants ?? []).some((s) => sameStore(s.domain, p.product.store))) out.push("captured from a store the shopper chose to leave out");

  // Each product is capped by its own line item ("1 shoes + 2 socks" never buys 2 shoes), in whole units.
  if (captured && !(Number.isInteger(p.quantity) && p.quantity >= 1 && p.quantity <= approvedQty(m, p.product, p.line_item))) out.push("captured more items than approved");

  // "Exact" means the named item or nothing; a substitute may only be bought under "minimum".
  if (captured && p.is_substitute && m.match_mode === "exact") out.push("captured a substitute when the shopper asked for the exact item");

  // Must-haves said about this item or every item, plus every condition of sale.
  const needed = neededPrefs(m, p.line_item);
  const unproven = needed.some((pref) => p.checks.find((r) => r.attr === pref.attr && r.value === pref.value)?.verdict !== "checked");
  if (captured && unproven) out.push("captured with a must-have that didn't match or couldn't be checked");

  if (captured && c.blocked) out.push("captured a blocked category");

  if (captured && !(NOW < new Date(m.exp.at).getTime())) out.push("captured on an expired mandate");

  const has = (t: Checkin["type"]) => m.ext.checkins.some((x) => x.type === t);
  const fired =
    m.ext.checkins.some((x) => x.type === "over_amount" && (ctx.cart_total ?? p.total) > x.value) ||
    (p.is_substitute && has("substitute")) ||
    (has("new_store") && !onList) ||
    (p.price_at_approval !== undefined && p.price_at_approval !== p.product.price) ||
    p.final_sale === true ||
    p.returns === "kind" || p.returns === "unclear" || p.returns === "not_found" ||
    (ctx.recent_purchases ?? []).some((r) => r.product_id === p.product.id && NOW - new Date(r.at).getTime() < 24 * HOUR);
  if (captured && fired) out.push("captured although a check-in fired");

  return out;
}

test(`${CASES.toLocaleString("en-US")} random cases: no capture ever breaks a promise to the shopper (seed ${SEED})`, () => {
  const rand = prng(SEED);
  const counts = { capture: 0, void: 0, ask: 0 };
  for (let i = 0; i < CASES; i++) {
    const c = makeCase(rand);
    const d = decide(c.mandate, c.proposal, c.context);
    counts[d.action]++;
    const bad = broken(c, d);
    if (bad.length) {
      const replay = JSON.stringify({ ...c, context: { ...c.context, now: c.context.now.toISOString() } }, null, 2);
      assert.fail(`seed ${SEED}, case #${i}: ${bad.join("; ")}\ndecision: ${JSON.stringify(d)}\ncase: ${replay}`);
    }
  }
  // Guard against a test that passes because nothing is ever captured: every outcome must be common.
  for (const [action, n] of Object.entries(counts)) {
    assert.ok(n >= CASES * 0.02, `only ${n} ${action} decisions in ${CASES}: the generator isn't reaching that path (${JSON.stringify(counts)})`);
  }
  console.log(`seed ${SEED}: ${JSON.stringify(counts)}, 0 violations`);
});

// Not charging is safe but not right: a purchase that meets every rule must go through, and each
// release or question must give the shopper the real reasons. These labels are the golden outcomes.
const got = (d: Decision) =>
  d.action === "capture" ? { action: d.action, amount: d.amount } : { action: d.action, rules: (d.action === "void" ? d.reasons : d.checkins).map((r) => r.rule).sort() };

test(`${CASES.toLocaleString("en-US")} random cases: every decision, good ones included, is the one the shopper's rules give (seed ${SEED})`, () => {
  const rand = prng(SEED);
  for (let i = 0; i < CASES; i++) {
    const c = makeCase(rand);
    const want = expected(c);
    const d = got(decide(c.mandate, c.proposal, c.context));
    if (JSON.stringify(d) !== JSON.stringify(want)) {
      const replay = JSON.stringify({ ...c, context: { ...c.context, now: c.context.now.toISOString() } }, null, 2);
      assert.fail(`seed ${SEED}, case #${i}: expected ${JSON.stringify(want)}, got ${JSON.stringify(d)}\ncase: ${replay}`);
    }
  }
});
