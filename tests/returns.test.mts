// Run: npm test
// "Can it be undone?" decides whether the shopper is asked before paying. A wrong "returnable"
// label would let money move on something nobody can send back, so silence must mean "no".

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CatalogProduct } from "../lib/catalog.ts";
import { returnsFor } from "../lib/check-core.ts";
import type { Policy } from "../lib/policy.ts";

const product = (over: Partial<CatalogProduct> = {}) =>
  ({ id: "p", title: "Trail running shoes", price: 80, store: "shop.example.com", in_stock: true, description: "", key_features: [], attributes: {}, sizes: [], ...over }) as CatalogProduct;
const policy: Policy = { store: "shop.example.com", topic: "returns", text: "Return unworn items within 30 days.", url: "https://shop.example.com/returns", retrieved: "2026-11-01" };

test("no return terms in the listing and no policy page counts as can't be undone", () => {
  assert.equal(returnsFor(product(), null).evidence, "not_found");
  assert.match(returnsFor(product(), null).label, /treated as final sale/);
});

test("returns stated in the listing, or a store policy page, count as returnable, and the label says which", () => {
  assert.equal(returnsFor(product({ key_features: ["Free 60-day returns"] }), null).evidence, "listing");
  assert.equal(returnsFor(product(), policy).evidence, "policy");
});

test("personalized, perishable, tickets and digital codes can't be undone even with a policy", () => {
  for (const title of ["Personalized name necklace", "Concert tickets x2", "Engraved water bottle", "Digital download: photo pack"]) {
    assert.equal(returnsFor(product({ title }), policy).evidence, "kind", title);
  }
});

test("final sale wins over everything else", () => {
  assert.equal(returnsFor(product({ description: "Final sale. Free returns on other items." }), policy).evidence, "final_sale");
});

test("a store that says it doesn't accept returns makes every item final sale (ATTITUDE's policy page)", async () => {
  const { findPolicy } = await import("../lib/policy.ts");
  const attitude = findPolicy("us-shop.attitudeliving.com", "returns");
  assert.ok(attitude, "ATTITUDE's policy is on file");
  assert.equal(returnsFor(product({ store: "us-shop.attitudeliving.com" }), attitude).evidence, "final_sale");
  // A store with ordinary return terms on file counts as returnable without asking.
  assert.equal(returnsFor(product({ store: "chewy.com" }), findPolicy("chewy.com", "returns")).evidence, "policy");
});

test("no policy excerpt mentions final sale, so one exception can't mark a whole store final sale", async () => {
  const data = (await import("../data/policies.json", { with: { type: "json" } })).default as { policies: { store: string; text: string }[] };
  for (const p of data.policies) assert.doesNotMatch(p.text, /final sale/i, p.store);
});

// The returns label is what the shopper reads before money moves, so its terms must be the store's
// own words, and a term the policy doesn't state must say so instead of being assumed.
const fetched = (text: string): Policy => ({ store: "shop.example.com", topic: "returns", text, url: "https://shop.example.com/returns", retrieved: "2026-12-09", source: "fetched" });
const quotes = (label: string) => [...label.matchAll(/“([^”]*)”/g)].map((m) => m[1]);

test("a policy with a return window shows that window and the cost, quoted word for word", () => {
  const text = "We have a 30-day return policy, which means you have 30 days after receiving your item to request a return. Return shipping costs $6.95 and is deducted from your refund.";
  const r = returnsFor(product(), fetched(text));
  assert.equal(r.evidence, "policy");
  assert.deepEqual(quotes(r.label), ["We have a 30-day return policy, which means you have 30 days after receiving your item to request a return.", "Return shipping costs $6.95 and is deducted from your refund."]);
  assert.match(r.label, /not hand-checked/);
});

test("when the policy doesn't say who pays return shipping, the label says it isn't mentioned", () => {
  const r = returnsFor(product(), fetched("Unworn items may be returned within 30 days of delivery for a full refund."));
  assert.equal(r.evidence, "policy");
  assert.match(r.label, /Who pays return shipping: not mentioned in the policy/);
});

test("a policy page with no return window is 'unclear', so the shopper is asked first", () => {
  for (const text of [
    "To start a return, email support with your order number. Returns are reviewed case by case.",
    // Refund processing time and label reprints are not a return window (Williams-Sonoma's page).
    "Please allow 9-12 business days after your return is delivered to our returns facility for us to inspect your items, process your return and issue your refund.\nYou can reprint shipping label for returns that were processed online in the last 7 days.",
  ]) {
    const r = returnsFor(product(), fetched(text));
    assert.equal(r.evidence, "unclear", text);
    assert.match(r.label, /doesn't say how long you have to return/);
  }
});

test("an item exception on a policy page is shown, and doesn't make every item final sale", () => {
  const r = returnsFor(product(), fetched("Items can be returned within 30 days of purchase.\nExceptions / non-returnable items\nThe following items are not returnable: mounted skis and climbing equipment."));
  assert.equal(r.evidence, "policy");
  assert.deepEqual(quotes(r.label).at(-1), "The following items are not returnable: mounted skis and climbing equipment.");
  // A store-wide refusal still makes everything final sale.
  assert.equal(returnsFor(product(), fetched("All sales are final. We do not accept returns.")).evidence, "final_sale");
});

test("every quote in the label of each hand-copied policy is the store's own words", async () => {
  const data = (await import("../data/policies.json", { with: { type: "json" } })).default as { policies: Policy[] };
  for (const p of data.policies) {
    const r = returnsFor(product({ store: p.store }), p);
    if (r.evidence !== "policy") continue;
    const qs = quotes(r.label);
    assert.ok(qs.length >= 1, `${p.store}: the label should quote the return window`);
    for (const q of qs) assert.ok(p.text.includes(q.replace(/…$/, "")), `${p.store}: "${q}" is not in the policy`);
  }
});
