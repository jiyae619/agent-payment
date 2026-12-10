// Run: npm test
// "Can it be undone?" decides whether the shopper is asked before paying. A wrong "returnable"
// label would let money move on something nobody can send back, so silence must mean "no".

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CatalogProduct } from "../lib/catalog.ts";
import { isFinalSale, returnsFor } from "../lib/check-core.ts";
import type { PolicyTerms } from "../lib/policy-terms-core.ts";
import type { Policy } from "../lib/policy.ts";

const product = (over: Partial<CatalogProduct> = {}) =>
  ({ id: "p", title: "Trail running shoes", price: 80, store: "shop.example.com", in_stock: true, description: "", key_features: [], attributes: {}, sizes: [], ...over }) as CatalogProduct;
const policy: Policy = { store: "shop.example.com", topic: "returns", text: "Return unworn items within 30 days.", url: "https://shop.example.com/returns", retrieved: "2026-11-01" };

test("no return terms in the listing and no policy page counts as can't be undone", () => {
  assert.equal(returnsFor(product(), null).evidence, "not_found");
  assert.match(returnsFor(product(), null).label, /treated as final sale/);
});

test("returns stated in the listing, or a store policy with a time limit, count as returnable, and the label says which", () => {
  assert.equal(returnsFor(product({ key_features: ["Free 60-day returns"] }), null).evidence, "listing");
  const w = "Return unworn items within 30 days.";
  assert.equal(returnsFor(product(), policy, { accepted: "yes", accepted_quote: w, window: w, who_pays: "not_stated", cost: null, exception: null }).evidence, "policy");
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
  // As the policy reader reads it (eval: curated-attitude): no returns at all, quoting the store.
  const no = "For reasons of hygiene, health and safety, as well as to reduce our environmental footprint by reducing additional packaging and transportation, we do not accept returns or exchanges.";
  assert.ok(attitude.text.includes(no));
  assert.equal(returnsFor(product({ store: "us-shop.attitudeliving.com" }), attitude, { accepted: "no", accepted_quote: no, window: null, who_pays: "not_stated", cost: null, exception: null }).evidence, "final_sale");
  // A store with ordinary return terms on file counts as returnable without asking.
  const chewy = findPolicy("chewy.com", "returns")!;
  const w = "Return items within 365 days of purchase with free return shipping.";
  assert.ok(chewy.text.includes(w));
  assert.equal(returnsFor(product({ store: "chewy.com" }), chewy, { accepted: "yes", accepted_quote: w, window: w, who_pays: "store", cost: w, exception: null }).evidence, "policy");
});

test("no policy excerpt mentions final sale, so one exception can't mark a whole store final sale", async () => {
  const data = (await import("../data/policies.json", { with: { type: "json" } })).default as { policies: { store: string; text: string }[] };
  for (const p of data.policies) assert.doesNotMatch(p.text, /final sale/i, p.store);
});

// The returns label is what the shopper reads before money moves. The AI reads the policy's terms in
// context (lib/policy-terms.ts); these tests fix what plain code does with them: every quote shown is
// the store's own words, a term the policy doesn't state says so, and no time limit means ask first.
const fetched = (text: string): Policy => ({ store: "shop.example.com", topic: "returns", text, url: "https://shop.example.com/returns", retrieved: "2026-12-09", source: "fetched" });
const quotes = (label: string) => [...label.matchAll(/“([^”]*)”/g)].map((m) => m[1]);
const terms = (over: Partial<PolicyTerms> = {}): PolicyTerms => ({ accepted: "yes", accepted_quote: null, window: null, who_pays: "not_stated", cost: null, exception: null, ...over });

const TEXT = "Unworn items can be returned within two months of purchase. Return shipping costs $6.95 and is deducted from your refund. Sale items are final sale.";

test("a policy with a time limit shows it, the cost and the exceptions, quoted word for word, and doesn't ask", () => {
  const r = returnsFor(product(), fetched(TEXT), terms({
    accepted_quote: "Unworn items can be returned within two months of purchase.",
    window: "Unworn items can be returned within two months of purchase.",
    who_pays: "shopper", cost: "Return shipping costs $6.95 and is deducted from your refund.", exception: "Sale items are final sale.",
  }));
  assert.equal(r.evidence, "policy");
  assert.deepEqual(quotes(r.label), ["Unworn items can be returned within two months of purchase.", "Return shipping costs $6.95 and is deducted from your refund.", "Sale items are final sale."]);
  assert.match(r.label, /not hand-checked/);
});

test("when the policy doesn't say who pays return shipping, the label says it isn't mentioned", () => {
  const w = "Unworn items can be returned within two months of purchase.";
  const r = returnsFor(product(), fetched(TEXT), terms({ accepted_quote: w, window: w }));
  assert.equal(r.evidence, "policy");
  assert.match(r.label, /Who pays return shipping: not mentioned in the policy/);
});

test("returns accepted but no time limit: the policy is quoted, the missing limit is named, and it asks first", () => {
  const q = "We accept returns of unused items.";
  const r = returnsFor(product(), fetched(`${q} Contact support to start a return.`), terms({ accepted_quote: q }));
  assert.equal(r.evidence, "unclear");
  assert.deepEqual(quotes(r.label), [q]);
  assert.match(r.label, /Time limit to return: not mentioned in the policy/);
});

test("a store that takes no returns makes every item final sale, quoting the store", () => {
  const q = "All sales are final.";
  const r = returnsFor(product(), fetched(`${q} We do not offer refunds.`), terms({ accepted: "no", accepted_quote: q }));
  assert.equal(r.evidence, "final_sale");
  assert.deepEqual(quotes(r.label), [q]);
  assert.equal(isFinalSale(product(), terms({ accepted: "no", accepted_quote: q })), true);
  // An exceptions sentence alone ("sale items are final sale") never makes the whole store final sale.
  assert.equal(isFinalSale(product(), terms({ exception: "Sale items are final sale." })), false);
});

test("a policy that couldn't be read, or doesn't say, asks first and says why", () => {
  assert.equal(returnsFor(product(), fetched(TEXT), null).evidence, "unclear");
  assert.match(returnsFor(product(), fetched(TEXT), null).label, /couldn't be read/);
  const r = returnsFor(product(), fetched(TEXT), terms({ accepted: "unclear" }));
  assert.equal(r.evidence, "unclear");
  assert.match(r.label, /doesn't say whether items can be returned/);
});
