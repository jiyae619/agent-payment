// Run: npm test
// These rules are what stop a wrong or over-generous draft from reaching the shopper unnoticed.
// Each test states the shopper-facing reason the rule exists.

import { test } from "node:test";
import assert from "node:assert/strict";
import { amountsSaid } from "../lib/amounts.ts";
import { normalizeDraft, type Draft } from "../lib/draft-schema.ts";
import { applyFix, findWarnings } from "../lib/warnings.ts";
import { readbackRows } from "../lib/readback.ts";

const NOW = new Date("2026-11-06T17:00:00Z");

// A draft as Claude might return it for: "running shoes size 8 waterproof under 120. free returns pls. ask me if its over 100"
const shoesText = "running shoes size 8 waterproof under 120. free returns pls. ask me if its over 100";
function shoesDraft(overrides: Partial<Draft> = {}): Draft {
  return {
    line_items: [{ description: "running shoes", quantity: 1, source_phrase: "running shoes" }],
    stores: [],
    any_store_ok_phrase: null,
    max_total: { amount: 120, source_phrase: "under 120" },
    budget_total: null,
    recurrence: "one_time",
    valid_for_hours: { hours: null, source_phrase: null },
    exact_item_only: { value: false, source_phrase: null },
    ship_to: null,
    must_haves: [
      { attr: "size", value: "8", source_phrase: "size 8", for_item: null },
      { attr: "waterproof", value: "yes", source_phrase: "waterproof", for_item: null },
    ],
    conditions_of_sale: [{ attr: "free returns", value: "yes", source_phrase: "free returns pls" }],
    deliver_by: null,
    checkins: [{ type: "over_amount", amount: 100, source_phrase: "ask me if its over 100" }],
    unmapped: [],
    ...overrides,
  };
}
const ids = (text: string, d: Draft) => findWarnings(normalizeDraft(d, text, NOW), NOW).map((w) => w.id).sort();

test("amounts: sizes, counts and pack sizes are never mistaken for money", () => {
  assert.deepEqual(amountsSaid("running shoes size 8 waterproof under 120. ask me if its over 100"), [120, 100]);
  assert.deepEqual(amountsSaid("Dish soap for the shop, 3 bottles, only from Costco, $25 total."), [25]);
  assert.deepEqual(amountsSaid("Laundry Detergent Pods - 30 Pods"), []);
  assert.deepEqual(amountsSaid("runing shoes sz 8 womens, waterprof, $100ish"), [100]);
  assert.deepEqual(amountsSaid("cheapest decent running shoes size 11, like under 70 bucks"), [70]);
  assert.deepEqual(amountsSaid("around $100 but no more than $110"), [100, 110]);
});

test("a draft that matches the shopper's words raises no questions", () => {
  assert.deepEqual(ids(shoesText, shoesDraft()), []);
});

test("a draft that allows more than the shopper said is caught, and the fix restores their number", () => {
  const m = normalizeDraft(shoesDraft({ max_total: { amount: 150, source_phrase: "under 120" } }), shoesText, NOW);
  const w = findWarnings(m, NOW).find((x) => x.id === "amount_mismatch");
  assert.ok(w, "a $150 limit on a request that said 120 must be flagged");
  assert.match(w.message, /You said \$120, but this allows \$150/);
  const fixed = applyFix(m, w.fix!.action);
  assert.equal(fixed.payment.amount_range.max, 120);
  assert.equal(findWarnings(fixed, NOW).some((x) => x.id === "amount_mismatch"), false);
});

test("a price limit the shopper never gave is flagged, so the AI can't invent one", () => {
  const text = "I need new shoes for running, not too expensive";
  const d = shoesDraft({ max_total: { amount: 80, source_phrase: null }, checkins: [], must_haves: [], conditions_of_sale: [] });
  assert.ok(ids(text, d).includes("amount_mismatch"));
});

test("no amount at all is flagged, and the fix makes it show the price before paying", () => {
  const text = "I ran out of dish soap";
  const m = normalizeDraft(shoesDraft({ max_total: { amount: null, source_phrase: null }, checkins: [] }), text, NOW);
  const w = findWarnings(m, NOW).find((x) => x.id === "no_amount");
  assert.ok(w);
  const fixed = applyFix(m, w.fix!.action);
  assert.ok(fixed.ext.checkins.some((c) => c.type === "over_amount" && c.value === 0));
});

test("a check-in amount the shopper didn't say is flagged", () => {
  assert.ok(ids(shoesText, shoesDraft({ checkins: [{ type: "over_amount", amount: 110, source_phrase: null }] })).includes("checkin_mismatch"));
});

test("an empty product list (the gift-card hole) is flagged", () => {
  assert.ok(ids(shoesText, shoesDraft({ line_items: [] })).includes("any_product"));
});

test("a one-time purchase that stays open for days is flagged, and the fix shortens it to 1 day", () => {
  const m = normalizeDraft(shoesDraft({ valid_for_hours: { hours: 24 * 30, source_phrase: null } }), shoesText, NOW);
  const w = findWarnings(m, NOW).find((x) => x.id === "long_expiry");
  assert.ok(w);
  assert.equal(findWarnings(applyFix(m, w.fix!.action)).some((x) => x.id === "long_expiry"), false);
});

test("repeat purchases with no total limit are flagged", () => {
  const text = "Buy the usual laundry pods for my dad every month, $25 each time.";
  const d = shoesDraft({ recurrence: "monthly", max_total: { amount: 25, source_phrase: "$25 each time" }, checkins: [] });
  const m = normalizeDraft(d, text, NOW);
  const w = findWarnings(m, NOW).find((x) => x.id === "recurring_no_budget");
  assert.ok(w);
  assert.equal(applyFix(m, w.fix!.action).payment.budget, 75);
});

test("a store the shopper never mentioned is flagged", () => {
  const d = shoesDraft({ stores: [{ domain: "rewards-hub.example", source_phrase: null }] });
  assert.ok(ids(shoesText, d).includes("store_not_named"));
  const named = shoesDraft({ stores: [{ domain: "rei.com", source_phrase: "REI" }] });
  assert.equal(ids("shoes from REI only, under 120", named).includes("store_not_named"), false);
});

test("a store named by its brand isn't flagged: 'Brooks' names brooksrunning.com (found in the Nov 5 eval)", () => {
  const text = "Only buy from Nike or Brooks directly. Size 9.5 road shoes, under $140.";
  const d = shoesDraft({ stores: [{ domain: "nike.com", source_phrase: "Nike" }, { domain: "brooksrunning.com", source_phrase: "Brooks" }] });
  assert.equal(ids(text, d).includes("store_not_named"), false);
  // A brand-like word must still be the start of the store's name, so an unrelated store stays flagged.
  const other = shoesDraft({ stores: [{ domain: "runningwarehouse.com", source_phrase: null }] });
  assert.ok(ids(text, other).includes("store_not_named"));
});

test("a brand's store is its real site, not a guessed one: 'Brooks' is brooksrunning.com (found in the Dec 22 eval)", () => {
  // brooks.com is another company: keeping it would block the store the shopper named and allow a stranger.
  const stores = (text: string, domain: string) =>
    normalizeDraft(shoesDraft({ stores: [{ domain, source_phrase: null }] }), text, NOW).checkout.allowed_merchants.map((s) => s.domain);
  for (const guess of ["brooks.com", "www.brooks.com", "Brooks.com"])
    assert.deepEqual(stores("Only buy from Nike or Brooks directly", guess), ["brooksrunning.com"]);
  // An address the shopper typed is never replaced, and other stores are left alone.
  assert.deepEqual(stores("only from www.brooks.com.", "brooks.com"), ["brooks.com"]);
  assert.deepEqual(stores("a shirt from Brooks Brothers", "brooksbrothers.com"), ["brooksbrothers.com"]);
  assert.deepEqual(stores("from brooksrunning.com", "brooks.com"), ["brooksrunning.com"]);
});

test("safe defaults: it asks before substitutes, but before a new store only when the shopper asked", () => {
  // A default new-store question made almost every run stop to ask about an ordinary store.
  const m = normalizeDraft(shoesDraft(), shoesText, NOW);
  assert.deepEqual(m.ext.checkins.map((c) => c.type).sort(), ["over_amount", "substitute"]);
  const asked = normalizeDraft(shoesDraft({ checkins: [{ type: "new_store", amount: null, source_phrase: "ask me before a new store" }] }), shoesText, NOW);
  assert.ok(asked.ext.checkins.some((c) => c.type === "new_store" && c.source_phrase === "ask me before a new store"));
  const anyStore = normalizeDraft(shoesDraft({ any_store_ok_phrase: "any store is fine" }), shoesText, NOW);
  assert.equal(anyStore.ext.checkins.some((c) => c.type === "new_store"), false);
  assert.equal(findWarnings(anyStore, NOW).some((w) => w.id === "any_store"), false);
});

test("the model can never set the payment account; the app owns it", () => {
  assert.equal(normalizeDraft(shoesDraft(), shoesText, NOW).payment.vault_id, null);
});

test("readback: every limit shows the shopper's own words, and the price limit is the PayPal-locked one", () => {
  const rows = readbackRows(normalizeDraft(shoesDraft(), shoesText, NOW));
  const price = rows.find((r) => r.willDo.startsWith("Up to $120"));
  assert.equal(price?.label, "locked");
  assert.equal(price?.said, "under 120");
  // The screen must not claim shipping is inside the limit: the demo only knows the item price.
  assert.match(price?.willDo ?? "", /shipping not checked/);
  assert.ok(rows.some((r) => r.willDo === "Asks you above $100" && r.label === "asks"));
  assert.ok(rows.some((r) => r.willDo === "Store must offer free returns" && r.label === "checked"));
  assert.ok(rows.some((r) => r.label === "never" && /gift cards/.test(r.willDo)), "the gift-card ban is always shown");
  assert.equal(rows.filter((r) => r.label === "locked").length, 1, "only the price is locked by PayPal; nothing else may claim that");
});

test("readback: with several items named, the limit doesn't claim 'for all' one item's count", () => {
  const m = normalizeDraft(shoesDraft(), shoesText, NOW);
  m.checkout.line_items = [{ description: "socks", quantity: 2, source_phrase: "2 pairs of socks" }, { description: "running shoes", quantity: 1, source_phrase: "running shoes" }];
  const price = readbackRows(m).find((r) => r.willDo.startsWith("Up to $120"));
  assert.doesNotMatch(price?.willDo ?? "", /for all/);
});

test("a must-have tied to one of several items keeps the tie; a tie to an item that isn't there applies to every item", () => {
  const two = shoesDraft({
    line_items: [{ description: "running shoes", quantity: 1, source_phrase: "running shoes" }, { description: "socks", quantity: 2, source_phrase: null }],
    must_haves: [
      { attr: "size", value: "8", source_phrase: "size 8", for_item: "running shoes" },
      { attr: "waterproof", value: "yes", source_phrase: "waterproof", for_item: "boots" },
    ],
  });
  const m = normalizeDraft(two, shoesText, NOW);
  assert.equal(m.ext.must_haves[0].item, "running shoes");
  assert.equal(m.ext.must_haves[1].item, null, "an unknown item must not loosen the rule: it applies to all");
  // With one item there is nothing to tie to.
  const one = normalizeDraft(shoesDraft({ must_haves: [{ attr: "size", value: "8", source_phrase: "size 8", for_item: "running shoes" }] }), shoesText, NOW);
  assert.equal(one.ext.must_haves[0].item, null);
});

test("readback: in a cart the limit covers everything together, and a tied must-have names its item", () => {
  const m = normalizeDraft(shoesDraft(), shoesText, NOW);
  m.checkout.line_items = [{ description: "running shoes", quantity: 1, source_phrase: "running shoes" }, { description: "socks", quantity: 2, source_phrase: null }];
  m.ext.must_haves = m.ext.must_haves.map((h) => ({ ...h, item: "running shoes" }));
  const rows = readbackRows(m).map((r) => r.willDo);
  assert.ok(rows.includes("Up to $120 for everything together · shipping not checked"), rows.join("\n"));
  assert.ok(rows.includes("Running shoes must be size 8"), rows.join("\n"));
});
