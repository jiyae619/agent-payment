// Run: npm test
// An option that enforcement would release must be caught before PayPal holds anything, so a
// shopper is never offered a purchase the rules already rule out.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CatalogProduct } from "../lib/catalog.ts";
import type { Mandate } from "../lib/mandate.ts";
import { wontPass, type Candidate } from "../lib/purchase.ts";

const mandate: Mandate = {
  source_text: "Waterproof running shoes, size 8, under $120. Free returns please.",
  checkout: { line_items: [{ description: "running shoes", quantity: 1, source_phrase: "running shoes" }], allowed_merchants: [] },
  payment: { amount_range: { max: 120, currency: "USD", source_phrase: "under $120" }, budget: null, recurrence: "one_time", vault_id: "v" },
  exp: { at: "2099-01-01T00:00:00Z", source_phrase: null },
  match_mode: "minimum", ship_to: null,
  ext: { must_haves: [], conditions_of_sale: [{ attr: "free returns", value: "yes", source_phrase: "Free returns please" }], deliver_by: null, checkins: [], unmapped: [] },
};
const product = { id: "p", title: "Trail running shoes", price: 92.81, store: "zappos.com", in_stock: true, key_features: [], attributes: {}, sizes: [] } as unknown as CatalogProduct;
const option = (verdict: "checked" | "couldnt_check"): Candidate => ({
  product, checks: [{ attr: "free returns", value: "yes", verdict, quote: verdict === "checked" ? "free returns" : null }],
  policy: null, final_sale: false, returns: { evidence: "policy", label: "Returns: found on the store's policy page" },
});

test("an option whose must-have can't be confirmed won't pass, and says why, before any hold", () => {
  const why = wontPass(mandate, option("couldnt_check"), 1);
  assert.equal(why.length, 1);
  assert.match(why[0], /free returns/);
});

test("an option that proves every rule passes the pre-check", () => {
  assert.deepEqual(wontPass(mandate, option("checked"), 1), []);
});

test("a shopper can choose anyway when only their own must-haves are unconfirmed", async () => {
  const { canChooseAnyway } = await import("../lib/purchase.ts");
  assert.equal(canChooseAnyway(mandate, option("couldnt_check"), 1), true);
  // Over the $120 limit is a hard limit: no "choose anyway".
  const pricey = { ...option("couldnt_check"), product: { ...product, price: 150 } as CatalogProduct };
  assert.equal(canChooseAnyway(mandate, pricey, 1), false);
});

test("each option is bought in its own line item's quantity: the shoes in '2 socks + 1 pair of shoes' are one pair", async () => {
  const { approvedQuantity } = await import("../lib/enforce.ts");
  const m: Mandate = { ...mandate, checkout: { ...mandate.checkout, line_items: [{ description: "socks", quantity: 2, source_phrase: null }, { description: "running shoes", quantity: 1, source_phrase: null }] } };
  assert.equal(approvedQuantity(m, product), 1);
  assert.deepEqual(wontPass(m, option("checked"), approvedQuantity(m, product)), []);
  // The first line's quantity would buy 2 pairs of shoes; enforcement refuses that.
  assert.ok(wontPass(m, option("checked"), 2).some((why) => /It would buy 2, but you approved 1/.test(why)));
});

test("a cart is refused before any hold when together it's over the limit, an option can't pass, or an item is picked twice", async () => {
  process.env.APPROVAL_SECRET ??= "test-secret-that-is-at-least-32-characters-long";
  const { sealApproval } = await import("../lib/approval.ts");
  const { purchaseCart } = await import("../lib/purchase.ts");
  // "running shoes and 2 pairs of socks, under $120, free returns" (free returns applies to both).
  const m: Mandate = { ...mandate, checkout: { ...mandate.checkout, line_items: [{ description: "running shoes", quantity: 1, source_phrase: null }, { description: "socks", quantity: 2, source_phrase: null }] } };
  const socks = { ...product, id: "s", title: "Wool Socks", price: 15 } as CatalogProduct;
  const sockOption = (verdict: "checked" | "couldnt_check"): Candidate => ({ ...option(verdict), product: socks });
  const group = (line: number, candidates: Candidate[]) => ({ line, funnel: [], shortlist: [], candidates, recommended: null });
  const choice = (shoes: Candidate, sock: Candidate) => ({
    approval: sealApproval({ mandate: m, approved_at: "2026-11-07T17:00:00Z" }), search_source: "cart", funnel: [], shortlist: [], candidates: [],
    recommended: { id: "", reason: "", by: "code" as const }, groups: [group(0, [shoes]), group(1, [sock])],
  });
  const both = [{ line: 0, productId: "p" }, { line: 1, productId: "s" }];

  // $92.81 shoes + 2 × $15 socks = $122.81, over $120: nothing is held.
  const over = await purchaseCart(choice(option("checked"), sockOption("checked")), both);
  assert.equal(over.status, 400);
  assert.match(JSON.stringify(over.body), /Together these cost \$122\.81, more than your \$120 limit/);

  // Under the limit, but the socks' free returns couldn't be confirmed: nothing is held.
  const cheap = { ...option("checked"), product: { ...product, price: 80 } as CatalogProduct };
  const unconfirmed = await purchaseCart(choice(cheap, sockOption("couldnt_check")), both);
  assert.equal(unconfirmed.status, 400);
  assert.match((unconfirmed.body as { error: string }).error, /"Wool Socks" can't pass your rules/);

  // Two options for the same item isn't a cart.
  const twice = await purchaseCart(choice(cheap, sockOption("checked")), [{ line: 0, productId: "p" }, { line: 0, productId: "p" }]);
  assert.equal(twice.status, 400);
});
