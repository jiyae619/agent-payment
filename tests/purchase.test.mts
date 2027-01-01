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

// A stand-in for PayPal that, like the real one, answers a repeated request id with its first answer.
function fakePayPal() {
  const answers = new Map<string, string>();
  const holds = new Map<string, { id: string; status: string; amount: { value: string } }>();
  const captures = new Map<string, object>(); // by hold id
  // What goes wrong: the answer to a charge gets lost (charged or not), reads or releases fail, or PayPal declines.
  const lose = { capture: false, charged: true, reads: false, status: false, voids: false, declined: false };
  const json = (body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body));
  const fetch = async (input: unknown, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/oauth2/token") return json({ access_token: "t", expires_in: 3600 });
    const requestId = (init.headers as Record<string, string>)["PayPal-Request-Id"];
    if (requestId && answers.has(requestId)) return json(answers.get(requestId)!);
    const [, kind, id, action] = path.match(/^\/v2\/(?:checkout|payments)\/(\w+)(?:\/([\w-]+))?(?:\/(\w+))?$/)!;
    let body: unknown;
    if (kind === "orders" && !id) {
      const hold = { id: `auth-${holds.size + 1}`, status: "CREATED", amount: JSON.parse(String(init.body)).purchase_units[0].amount };
      holds.set(hold.id, hold);
      body = { id: `order-${holds.size}`, status: "COMPLETED", purchase_units: [{ payments: { authorizations: [hold] } }] };
    } else if (kind === "orders") {
      if (lose.reads) throw new TypeError("fetch failed");
      const capture = captures.get(id.replace("order", "auth"));
      body = { id, status: "COMPLETED", purchase_units: [{ payments: { authorizations: [holds.get(id.replace("order", "auth"))], captures: capture ? [capture] : [] } }] };
    } else {
      const hold = holds.get(id)!;
      if (!action && lose.status) throw new TypeError("fetch failed");
      if (action === "void" && lose.voids) throw new TypeError("fetch failed");
      if (action === "void" && hold.status !== "CREATED") return new Response("{}", { status: 422 }); // as the real one does
      if (action === "void") hold.status = "VOIDED";
      if (action === "capture") {
        if (lose.capture && !lose.charged) throw new TypeError("fetch failed");
        if (!lose.declined) hold.status = "CAPTURED";
        captures.set(id, { id: `capture-${id}`, status: lose.declined ? "DECLINED" : "COMPLETED", amount: hold.amount });
        if (lose.capture) throw new TypeError("fetch failed");
      }
      body = action === "capture" ? captures.get(id) : hold;
    }
    const text = JSON.stringify(body);
    if (requestId) answers.set(requestId, text);
    return json(text);
  };
  return { fetch: fetch as typeof globalThis.fetch, holds, lose };
}

async function buyer(t: { mock: { method: typeof import("node:test").mock.method } }, c: Candidate) {
  process.env.APPROVAL_SECRET ??= "test-secret-that-is-at-least-32-characters-long";
  process.env.PAYPAL_CLIENT_ID ??= "test";
  process.env.PAYPAL_CLIENT_SECRET ??= "test";
  const { sealApproval } = await import("../lib/approval.ts");
  const { purchase } = await import("../lib/purchase.ts");
  const paypal = fakePayPal();
  t.mock.method(globalThis, "fetch", paypal.fetch);
  const choice = {
    approval: sealApproval({ mandate, approved_at: "2026-11-07T17:00:00Z" }), search_source: "live", funnel: [], shortlist: [],
    candidates: [c], recommended: { id: "p", reason: "", by: "code" as const },
  };
  type Bought = { outcome?: string; error?: string; proof_id?: string; pending?: string; refund?: string; paypal: { authorizationId: string } };
  return { holds: paypal.holds, lose: paypal.lose, buy: async () => (await purchase(choice, "p")).body as Bought };
}

test("an item the shopper declined can be chosen again: PayPal places a new hold that can be charged", async (t) => {
  const { captureHold, releaseHold } = await import("../lib/hold.ts");
  const { holds, buy } = await buyer(t, { ...option("checked"), final_sale: true }); // final sale: it asks first

  const first = await buy();
  assert.equal(first.outcome, "ask", first.error);
  // A repeated request before the answer is the same purchase, so it reuses the hold.
  assert.equal((await buy()).paypal.authorizationId, first.paypal.authorizationId);
  assert.equal(holds.size, 1);

  // Don't buy, choose it again, twice over: each time there's one new live hold with its own proof id.
  const ids = [first.proof_id];
  let last = first;
  for (let held = 2; held <= 3; held++) {
    await releaseHold(last.paypal.authorizationId);
    last = await buy();
    assert.equal(last.outcome, "ask", last.error);
    assert.equal(holds.get(last.paypal.authorizationId)?.status, "CREATED");
    assert.equal((await buy()).paypal.authorizationId, last.paypal.authorizationId);
    assert.equal(holds.size, held);
    ids.push(last.proof_id);
  }
  assert.equal(new Set(ids).size, 3);
  await captureHold(last.paypal.authorizationId, 92.81, 120);
  assert.equal(holds.get(last.paypal.authorizationId)?.status, "CAPTURED");
});

test("a repeated request for an item that was already charged returns its receipt and never places a second hold", async (t) => {
  const { holds, buy } = await buyer(t, option("checked"));
  const first = await buy();
  assert.equal(first.outcome, "bought");
  // The shopper may never have seen the first answer, and the receipt is the only way to refund.
  const again = await buy();
  assert.equal(again.outcome, "bought");
  assert.equal(again.refund, first.refund);
  assert.equal(holds.size, 1);
});

test("the same product chosen for two cart items gets two holds, one per item", async (t) => {
  const mug = { ...option("checked"), product: { ...product, price: 40 } as CatalogProduct };
  const { holds } = await buyer(t, mug);
  const { sealApproval } = await import("../lib/approval.ts");
  const { purchaseCart } = await import("../lib/purchase.ts");
  const m: Mandate = { ...mandate, checkout: { ...mandate.checkout, line_items: [{ description: "running shoes", quantity: 1, source_phrase: null }, { description: "trail running shoes", quantity: 1, source_phrase: null }] } };
  const group = (line: number) => ({ line, funnel: [], shortlist: [], candidates: [mug], recommended: null });
  const cart = await purchaseCart({
    approval: sealApproval({ mandate: m, approved_at: "2026-11-07T17:00:00Z" }), search_source: "cart", funnel: [], shortlist: [], candidates: [],
    recommended: { id: "", reason: "", by: "code" as const }, groups: [group(0), group(1)],
  }, [{ line: 0, productId: "p" }, { line: 1, productId: "p" }]);
  assert.equal(cart.status, 200, JSON.stringify(cart.body));
  assert.equal(holds.size, 2);
});

// Running shoes and socks under one $120 approval, bought over several tries.
async function cartBuyer(t: Parameters<typeof buyer>[0], socksOption: Partial<Candidate> = {}) {
  const at = (id: string, price: number, extra: Partial<Candidate> = {}): Candidate => ({ ...option("checked"), ...extra, product: { ...product, id, title: id, price } as CatalogProduct });
  const { holds, lose } = await buyer(t, option("checked"));
  const { sealApproval } = await import("../lib/approval.ts");
  const { purchaseCart } = await import("../lib/purchase.ts");
  const m: Mandate = { ...mandate, checkout: { ...mandate.checkout, line_items: [{ description: "running shoes", quantity: 1, source_phrase: null }, { description: "socks", quantity: 1, source_phrase: null }] } };
  const group = (line: number, candidates: Candidate[]) => ({ line, funnel: [], shortlist: [], candidates, recommended: null });
  const choice = {
    approval: sealApproval({ mandate: m, approved_at: "2026-11-07T17:00:00Z" }), search_source: "cart", funnel: [], shortlist: [], candidates: [],
    recommended: { id: "", reason: "", by: "code" as const },
    groups: [group(0, [at("shoes", 80), at("other shoes", 30)]), group(1, [at("socks", 30, socksOption), at("wool socks", 50)])],
  };
  type Item = { line: number; outcome?: string; error?: string; pick?: { product: { id: string } }; paypal?: { authorizationId: string } };
  const buy = async (...picks: [number, string][]) => {
    const r = await purchaseCart(choice, picks.map(([line, productId]) => ({ line, productId })));
    return { status: r.status, ...(r.body as { error?: string; items?: Item[] }) };
  };
  return { holds, lose, buy };
}

test("one approval pays for each item once: another option for a paid item returns the first one's receipt", async (t) => {
  const { holds, buy } = await cartBuyer(t);
  assert.equal((await buy([0, "other shoes"])).items?.[0].outcome, "bought");
  const again = await buy([0, "shoes"]);
  assert.equal(again.items?.[0].pick?.product.id, "other shoes");
  assert.equal(holds.size, 1);
});

test("the limit covers everything bought under an approval, not each try on its own", async (t) => {
  const { holds, buy } = await cartBuyer(t);
  assert.equal((await buy([0, "shoes"])).items?.[0].outcome, "bought");
  // $80 paid + $50 passes $120, though $50 alone doesn't.
  const over = await buy([1, "wool socks"]);
  assert.equal(over.status, 400);
  assert.match(over.error ?? "", /already paid \$80\.00.*\$50\.00 more/);
  assert.equal(holds.size, 1);
  assert.equal((await buy([1, "socks"])).items?.[0].outcome, "bought", "$80 + $30 fits");
});

test("two requests at the same moment can't charge past the limit", async (t) => {
  const { holds, buy } = await cartBuyer(t);
  await Promise.all([buy([0, "shoes"]), buy([1, "wool socks"])]);
  assert.equal([...holds.values()].filter((h) => h.status === "CAPTURED").length, 1);
  assert.equal([...holds.values()].filter((h) => h.status === "CREATED").length, 0, "nothing stays held");
});

test("a charge whose answer got lost is reported as bought when PayPal says it went through", async (t) => {
  const { lose, buy } = await cartBuyer(t);
  lose.capture = true;
  assert.equal((await buy([0, "shoes"])).items?.[0].outcome, "bought");
});

test("a charge that didn't happen releases the hold and leaves the limit free for another try", async (t) => {
  const { holds, lose, buy } = await cartBuyer(t);
  Object.assign(lose, { capture: true, charged: false });
  assert.match((await buy([0, "shoes"])).items?.[0].error ?? "", /Nothing was charged/);
  assert.equal([...holds.values()][0].status, "VOIDED");
  lose.capture = false;
  assert.equal((await buy([0, "shoes"])).items?.[0].outcome, "bought");
});

test("when PayPal can't say whether it charged, we don't say nothing was charged, and the item can't be bought again", async (t) => {
  const { lose, buy } = await cartBuyer(t);
  Object.assign(lose, { capture: true, reads: true });
  const error = (await buy([0, "shoes"])).items?.[0].error ?? "";
  assert.match(error, /didn't confirm/);
  assert.doesNotMatch(error, /Nothing was charged/);
  Object.assign(lose, { capture: false, reads: false });
  assert.equal((await buy([0, "other shoes"])).status, 400);
});

test("a cart whose answer got lost can be sent again: paid items come back with receipts and only the rest is bought", async (t) => {
  const { holds, buy } = await cartBuyer(t);
  await buy([0, "shoes"]);
  const r = await buy([0, "shoes"], [1, "socks"]);
  assert.deepEqual(r.items?.map((x) => [x.line, x.outcome]), [[0, "bought"], [1, "bought"]]);
  assert.equal(holds.size, 2);
});

test("when PayPal can't say whether it charged but then releases the hold, no money moved and the item can be bought again", async (t) => {
  const { holds, lose, buy } = await cartBuyer(t);
  Object.assign(lose, { capture: true, charged: false, reads: true });
  assert.match((await buy([0, "shoes"])).items?.[0].error ?? "", /hold was released\. Nothing was charged/);
  assert.equal([...holds.values()][0].status, "VOIDED");
  Object.assign(lose, { capture: false, reads: false });
  assert.equal((await buy([0, "shoes"])).items?.[0].outcome, "bought");
});

test("a charge PayPal declines is never shown as bought, and the limit stays free", async (t) => {
  const { lose, buy } = await cartBuyer(t);
  lose.declined = true;
  const item = (await buy([0, "shoes"])).items?.[0];
  assert.equal(item?.outcome, undefined);
  assert.match(item?.error ?? "", /declined/);
  lose.declined = false;
  assert.equal((await buy([0, "shoes"])).items?.[0].outcome, "bought");
});

test("a hold whose status can't be read is still released later, not left on the shopper's money", async (t) => {
  const { expiredPending } = await import("../lib/pending.ts");
  const { holds, lose, buy } = await buyer(t, option("checked"));
  lose.status = true;
  assert.ok((await buy()).error);
  const [hold] = [...holds.values()];
  assert.equal(hold.status, "CREATED");
  assert.ok((await expiredPending(Date.now() + 31 * 60 * 1000)).includes(hold.id));
});

// A question ("it asks you first") and the shopper's answers to it.
async function asked(t: Parameters<typeof buyer>[0]) {
  const { answerPending } = await import("../lib/answer.ts");
  const { holds, lose, buy } = await buyer(t, { ...option("checked"), final_sale: true });
  const pending = (await buy()).pending!;
  type Answer = { outcome?: string; error?: string; message?: string; refund?: string };
  const answer = async (a: "pay" | "dont", sealed = pending) => (await answerPending(sealed, a)).body as Answer;
  return { hold: [...holds.values()][0], lose, pending, answer };
}

test("pressing Pay again after the answer got lost returns the receipt, with the refund it's the only way to get", async (t) => {
  const { answer } = await asked(t);
  assert.equal((await answer("pay")).outcome, "bought");
  for (const press of ["pay", "dont"] as const) {
    const again = await answer(press);
    assert.equal(again.outcome, "bought", again.error);
    assert.ok(again.refund);
    assert.match(again.message ?? "", /already paid/);
  }
});

test("a paid question whose state PayPal can't read back never says nothing was charged", async (t) => {
  const { answer, lose } = await asked(t);
  await answer("pay");
  lose.reads = true;
  for (const press of ["pay", "dont"] as const) {
    const { error } = await answer(press);
    assert.ok(error);
    assert.doesNotMatch(error, /Nothing was charged/);
  }
});

test("Pay that PayPal never confirmed ends as released, and says so", async (t) => {
  const { answer, hold, lose } = await asked(t);
  Object.assign(lose, { capture: true, charged: false, reads: true });
  const r = await answer("pay");
  assert.equal(r.outcome, "released");
  assert.match(r.message ?? "", /Nothing was charged/);
  assert.equal(hold.status, "VOIDED");
});

test("after a restart the limit can't be checked, so an old approval buys nothing and an old question is released", async (t) => {
  const { ApprovalError, openApproval, seal, unseal } = await import("../lib/approval.ts");
  const { answer, hold, pending } = await asked(t);
  const before = { memory: "the server before the restart" };
  assert.throws(() => openApproval(seal({ mandate, approved_at: "2026-11-07T17:00:00Z", ...before })), (e) => e instanceof ApprovalError && /restarted/.test(e.message));
  const r = await answer("pay", seal({ ...(unseal(pending) as object), ...before }));
  assert.equal(r.outcome, "released");
  assert.match(r.message ?? "", /restarted/);
  assert.equal(hold.status, "VOIDED");
});
