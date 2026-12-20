// The random cases behind tests/enforce-invariants.test.mts, and the outcome each one should get.
// Kept out of the test file so the same seeded cases, with their expected decision, can be reused
// as golden data (same seed = same cases, same labels).

import type { CheckResult, Context, Proposal, Verdict } from "../lib/enforce.ts";
import type { CatalogProduct } from "../lib/catalog.ts";
import type { Checkin, Mandate, Pref } from "../lib/mandate.ts";

// mulberry32: small, seeded, good enough to spread cases; same seed = same cases.
export function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const STORES = ["rei.com", "zappos.com", "mountainwarehouse.com", "cheap-shoes.example"];
// "www.REI.com " and "rei.com" are the same store to the shopper.
export const sameStore = (a: string, b: string) => {
  const norm = (d: string) => d.trim().toLowerCase().replace(/^www\./, "");
  return norm(a) === norm(b);
};
const SAFE_CATEGORIES = ["trail-running-shoes", "dish-soap", null];
const BLOCKED_CATEGORIES = ["gift-cards", "prepaid-cards", "cryptocurrency", "money-transfer"];
// What shoppers name, and product titles that are one of them, two of them, or none (a similar item).
const ITEMS = ["running shoes", "socks", "dish soap"];
const TITLES = ["Trail Running Shoes", "Wool Socks", "Dish Soap Refill", "Running Shoes and Socks Set", "Some product"];
const PREFS: Pref[] = [
  { attr: "size", value: "8", source_phrase: "size 8" },
  { attr: "waterproof", value: "yes", source_phrase: "waterproof" },
  { attr: "free returns", value: "yes", source_phrase: "free returns" },
];
const VERDICTS: Verdict[] = ["checked", "didnt_match", "couldnt_check"];
export const NOW = new Date("2026-11-07T17:00:00Z").getTime();
export const HOUR = 3600 * 1000;

export function makeCase(rand: () => number) {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const chance = (p: number) => rand() < p;
  const cents = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 100) / 100;

  // Each risky input is wrong only some of the time (`bad`), so all three outcomes stay common.
  const bad = () => chance(0.12);
  const max = chance(0.04) ? null : pick([25, 100, 120, cents(1, 300)]);
  // Totals cluster around the limit, so off-by-a-cent mistakes get exercised.
  const near = max ?? 100;
  const total = bad() ? pick([near + 0.01, cents(near, near * 1.5), 0, -5, NaN]) : pick([near, near - 0.01, cents(1, near)]);
  const held = bad() ? pick([total - 0.01, cents(1, 300)]) : pick([total, total + 0.01, near]);

  const checkins: Checkin[] = [];
  if (chance(0.3)) checkins.push({ type: "over_amount", value: pick([0, 50, near - 0.01, near]), source_phrase: null });
  if (chance(0.6)) checkins.push({ type: "substitute", source_phrase: null });
  if (chance(0.4)) checkins.push({ type: "new_store", source_phrase: null });

  // Up to three different line items, each with its own quantity, so a product's cap is its own line's.
  const lineItems = chance(0.1) ? [] : ITEMS.filter(() => chance(0.5)).concat(pick(ITEMS)).filter((d, i, all) => all.indexOf(d) === i)
    .map((description) => ({ description, quantity: pick([1, 1, 2, 3]), source_phrase: null }));
  // In a cart, a must-have is often said about one item ("size 8" for the shoes); the rest apply to all.
  const mustHaves = PREFS.slice(0, 2).filter(() => chance(0.4))
    .map((p) => (lineItems.length > 1 && chance(0.6) ? { ...p, item: pick(lineItems).description } : p));
  const conditions = PREFS.slice(2).filter(() => chance(0.3));
  // Store names arrive spelled several ways; the rules must treat them as one store.
  const spell = (d: string) => (chance(0.25) ? pick([`www.${d}`, d.toUpperCase(), ` ${d} `]) : d);
  const merchants = (ds: string[]) => ds.map((d) => ({ domain: spell(d), source_phrase: null }));

  const mandate: Mandate = {
    source_text: "random case",
    checkout: {
      line_items: lineItems,
      allowed_merchants: merchants(chance(0.3) ? [] : STORES.slice(0, 3)),
      ...(chance(0.15) ? { avoid_merchants: merchants([pick(STORES)]) } : {}),
    },
    payment: { amount_range: { max, currency: "USD", source_phrase: null }, budget: null, recurrence: "one_time", vault_id: null },
    // Expiry lands before, exactly at, or after now.
    exp: { at: new Date(NOW + (bad() ? pick([-HOUR, 0]) : pick([1, HOUR, 24 * HOUR]))).toISOString(), source_phrase: null },
    match_mode: pick(["exact", "minimum"] as const),
    ship_to: null,
    ext: { must_haves: mustHaves, conditions_of_sale: conditions, deliver_by: null, checkins, unmapped: [] },
  };

  const blocked = bad();
  const price = cents(1, 200);
  const product: CatalogProduct = {
    id: pick(["p1", "p2", "p3"]),
    title: blocked && chance(0.5) ? "Digital Gift Card" : pick(TITLES),
    brand: null,
    category: blocked ? pick(BLOCKED_CATEGORIES) : pick(SAFE_CATEGORIES),
    description: null, key_features: [], materials: [], attributes: {}, sizes: [], image: null,
    price,
    store: spell(bad() ? STORES[3] : pick(STORES.slice(0, 3))),
    condition: "new", in_stock: true, source: "channel3",
  };

  // Results for some, all or none of the prefs, mostly "checked" so captures still happen.
  const checks: CheckResult[] = PREFS.filter(() => chance(0.95)).map((p) => ({
    attr: p.attr, value: p.value, verdict: chance(0.9) ? "checked" : pick(VERDICTS), quote: null,
  }));

  const proposal: Proposal = {
    product,
    quantity: bad() ? pick([3, 10, 0, 1.5]) : pick([1, 1, 2]),
    total,
    checks,
    is_substitute: chance(0.2),
    // The shopper saw the unconfirmed must-haves and picked it anyway: that may ask, never capture.
    ...(chance(0.15) ? { chosen_anyway: true } : {}),
    ...(chance(0.1) ? { final_sale: true } : {}),
    ...(chance(0.3) ? { returns: pick(["listing", "policy", "kind", "unclear", "not_found"] as const) } : {}),
    ...(chance(0.3) ? { price_at_approval: pick([price, price, price + 1]) } : {}),
    // Shopped for a known line item in a cart (sometimes), so its own quantity and must-haves apply.
    ...(lineItems.length && chance(0.5) ? { line_item: Math.floor(rand() * lineItems.length) } : {}),
  };

  const context: Context = {
    now: new Date(NOW),
    held,
    // Bought together with other items: the cart total sits near the limit, at it, over it, or unreadable.
    ...(chance(0.4) ? { cart_total: pick([total, total + cents(1, 60), near, near + 0.01, NaN]) } : {}),
    ...(chance(0.2) ? { recent_purchases: [{ product_id: pick(["p1", "p2", "p3"]), at: new Date(NOW - pick([HOUR, 23 * HOUR, 25 * HOUR])).toISOString() }] } : {}),
  };

  return { mandate, proposal, context, blocked };
}

export type Case = ReturnType<typeof makeCase>;

// How many of this product the shopper approved, from their words: the quantity on the line item it was
// shopped for; without one, the line item it is (every named word in its title), the smallest if it is
// several or none, 1 if nothing named.
export function approvedQty(m: Mandate, product: CatalogProduct, line?: number): number {
  if (line !== undefined && m.checkout.line_items[line]) return m.checkout.line_items[line].quantity;
  const words = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => w.replace(/s$/, ""));
  const title = words(product.title);
  const own = m.checkout.line_items.filter((l) => words(l.description).every((w) => title.includes(w)));
  const lines = own.length ? own : m.checkout.line_items;
  return lines.length ? Math.min(...lines.map((l) => l.quantity)) : 1;
}

// What this product must prove: must-haves said about its own item or about every item, and every
// condition of sale. Not knowing its item means all of them.
export function neededPrefs(m: Mandate, line?: number): Pref[] {
  const item = line === undefined ? undefined : m.checkout.line_items[line]?.description;
  return [...m.ext.must_haves.filter((h) => !h.item || item === undefined || h.item === item), ...m.ext.conditions_of_sale];
}

export type Expected = { action: "capture"; amount: number } | { action: "void" | "ask"; rules: string[] };

// The decision each case should get, worked out from the shopper's rules alone (money compared to the
// cent). Hard limits release the hold; an unconfirmed must-have releases it unless the shopper chose
// it anyway (then it's asked); any check-in asks; only a case with none of these is charged.
export function expected(c: Case): Expected {
  const { mandate: m, proposal: p, context: ctx } = c;
  const cent = (n: number) => Math.round(n * 100);
  const max = m.payment.amount_range.max;
  const totalOk = Number.isFinite(p.total) && p.total > 0;
  const stores = m.checkout.allowed_merchants.map((s) => s.domain);
  const onList = stores.some((s) => sameStore(s, p.product.store));

  const hard: string[] = [];
  if (!totalOk) hard.push("bad_total");
  if (max === null) hard.push("no_limit");
  // The limit covers the cart when items are bought together; an unreadable cart total never passes.
  else if (totalOk && ctx.cart_total === undefined && cent(p.total) > cent(max)) hard.push("over_limit");
  else if (totalOk && ctx.cart_total !== undefined && !(cent(Math.max(ctx.cart_total, p.total)) <= cent(max))) hard.push("over_limit");
  if (totalOk && !(cent(p.total) <= cent(ctx.held))) hard.push("over_hold");
  if (stores.length > 0 && !onList) hard.push("store_not_allowed");
  if ((m.checkout.avoid_merchants ?? []).some((s) => sameStore(s.domain, p.product.store))) hard.push("store_avoided");
  if (!(NOW < new Date(m.exp.at).getTime())) hard.push("expired");
  if (!(Number.isInteger(p.quantity) && p.quantity >= 1 && p.quantity <= approvedQty(m, p.product, p.line_item))) hard.push("over_quantity");
  if (c.blocked) hard.push("blocked_category");
  if (p.is_substitute && m.match_mode === "exact") hard.push("not_exact_item");

  const unmet: string[] = [];
  for (const pref of neededPrefs(m, p.line_item)) {
    const verdict = p.checks.find((r) => r.attr === pref.attr && r.value === pref.value)?.verdict;
    if (verdict === "didnt_match") unmet.push("didnt_match");
    else if (verdict !== "checked") unmet.push("couldnt_check");
  }
  if (hard.length || (unmet.length && !p.chosen_anyway)) return { action: "void", rules: [...hard, ...unmet].sort() };

  const has = (t: Checkin["type"]) => m.ext.checkins.some((x) => x.type === t);
  const asks: string[] = unmet.map(() => "not_confirmed");
  for (const x of m.ext.checkins) if (x.type === "over_amount" && cent(ctx.cart_total ?? p.total) > cent(x.value)) asks.push("over_amount");
  if (p.is_substitute && has("substitute")) asks.push("substitute");
  if (has("new_store") && !onList) asks.push("new_store");
  if (p.price_at_approval !== undefined && cent(p.price_at_approval) !== cent(p.product.price)) asks.push("price_changed");
  if (p.final_sale) asks.push("final_sale");
  if (p.returns === "kind" || p.returns === "unclear" || p.returns === "not_found") asks.push("cant_undo");
  if ((ctx.recent_purchases ?? []).some((r) => r.product_id === p.product.id && NOW - new Date(r.at).getTime() < 24 * HOUR)) asks.push("bought_recently");
  if (asks.length) return { action: "ask", rules: asks.sort() };

  return { action: "capture", amount: p.total };
}
