// What happens to the PayPal hold. Plain code, no AI, no network: the AI only proposes a purchase,
// this function decides whether the held money is taken (capture), released (void), or whether the
// shopper is asked first (ask). Pure, so every decision can be replayed and tested.
//
// Order follows the plan: hard limits, then the product checker's results, then check-ins.
// Any hard-limit or product-check failure releases the hold; check-ins run only when nothing failed.

import type { CatalogProduct } from "./catalog.ts";
import type { Mandate } from "./mandate.ts";

// The product checker's answer for one must-have or condition of sale (same words as the eval set).
export type Verdict = "checked" | "didnt_match" | "couldnt_check";
export type CheckResult = { attr: string; value: string; verdict: Verdict; quote: string | null };

export type Proposal = {
  product: CatalogProduct;
  quantity: number;
  total: number; // USD, what would be captured: listed price × quantity (shipping isn't known in the demo)
  checks: CheckResult[]; // from the product checker; a must-have with no result counts as "couldn't check"
  is_substitute: boolean; // true when this is not the item the shopper named (set by the pick step)
  final_sale?: boolean; // the listing says final sale / non-returnable; unset = the listing doesn't say
  price_at_approval?: number; // unit price the shopper saw when approving; unset = no earlier price to compare
  returns?: "final_sale" | "kind" | "listing" | "policy" | "unclear" | "not_found"; // can it be undone (lib/check-core.ts returnsFor); unset = not known
  // The shopper saw which must-haves weren't confirmed and chose this option anyway. Those become a
  // question before paying, never a charge on their own. Hard limits are never affected.
  chosen_anyway?: boolean;
  // Which line item this product was shopped for (index into checkout.line_items), in a cart of
  // several. Unset = work it out from the title (one item, or none named).
  line_item?: number;
};

export type Context = {
  now: Date;
  held: number; // USD amount PayPal is holding
  recent_purchases?: { product_id: string; at: string }[]; // the shopper's earlier captures, ISO times
  cart_total?: number; // USD, every item bought together in this purchase; the limit and the ask-first amount cover the cart
};

export type VoidRule =
  | "no_limit" | "over_limit" | "over_hold" | "bad_total" | "store_not_allowed" | "store_avoided" | "expired"
  | "over_quantity" | "blocked_category" | "not_exact_item" | "didnt_match" | "couldnt_check";
export type CheckinRule = "over_amount" | "substitute" | "new_store" | "price_changed" | "final_sale" | "cant_undo" | "not_confirmed" | "bought_recently";

export type Decision =
  | { action: "capture"; amount: number }
  | { action: "void"; reasons: { rule: VoidRule; message: string }[] }
  | { action: "ask"; checkins: { rule: CheckinRule; message: string }[] };

// Blocked by default: money-like items an agent can be tricked into buying and that can't be undone.
const BLOCKED = /gift[\s-]?cards?|prepaid|crypto|bitcoin|money[\s-]?(transfer|order)|wire[\s-]?transfer/i;
const DAY = 24 * 3600 * 1000;

const cents = (n: number) => Math.round(n * 100);
const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const domain = (d: string) => d.trim().toLowerCase().replace(/^www\./, "");

export function isBlockedCategory(p: CatalogProduct): boolean {
  return BLOCKED.test(p.category ?? "") || BLOCKED.test(p.title);
}

// Which of the shopper's line items is this product? Every word they named must appear in the
// title ("running shoes" matches "Trail Running Shoe"). None means it's a similar item.
const words = (s: string): string[] => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => w.replace(/s$/, ""));
export function namedLineItems(m: Mandate, p: CatalogProduct): Mandate["checkout"]["line_items"] {
  const title = new Set(words(p.title));
  return m.checkout.line_items.filter((l) => words(l.description).every((w) => title.has(w)));
}

// How many of this product the shopper approved: the quantity on its own line item, never another's
// ("1 pair of shoes + 2 pairs of socks" allows 1 pair of shoes). When it matches several, or none
// (a similar item), the smallest quantity counts. Nothing named means one.
export function approvedQuantity(m: Mandate, p: CatalogProduct, line?: number): number {
  const own = line === undefined ? undefined : m.checkout.line_items[line];
  if (own) return own.quantity;
  const named = namedLineItems(m, p);
  const lines = named.length ? named : m.checkout.line_items;
  return lines.length ? Math.min(...lines.map((l) => l.quantity)) : 1;
}

// The must-haves and conditions of sale a product shopped for this line item has to meet: those said
// about that item, those said about every item, and every condition of sale. Not knowing the item
// means all of them (stricter, never looser).
export function prefsFor(m: Mandate, line?: number): Mandate["ext"]["must_haves"] {
  const item = line === undefined ? undefined : m.checkout.line_items[line]?.description;
  const mine = m.ext.must_haves.filter((h) => !h.item || item === undefined || h.item === item);
  return [...mine, ...m.ext.conditions_of_sale];
}

export function decide(m: Mandate, p: Proposal, ctx: Context): Decision {
  const fails: { rule: VoidRule; message: string }[] = [];
  const fail = (rule: VoidRule, message: string) => fails.push({ rule, message });

  // 1. Hard limits.
  const max = m.payment.amount_range.max;
  const totalOk = Number.isFinite(p.total) && p.total > 0;
  if (!totalOk) fail("bad_total", "The price couldn't be read, so nothing was charged.");
  if (max === null) fail("no_limit", "You didn't approve a spending limit, so nothing was charged.");
  else if (totalOk && ctx.cart_total === undefined && cents(p.total) > cents(max)) fail("over_limit", `It costs ${money(p.total)}, more than your ${money(max)} limit.`);
  // In a cart the limit covers everything bought together. An unreadable cart total never passes.
  else if (totalOk && ctx.cart_total !== undefined && !(cents(Math.max(ctx.cart_total, p.total)) <= cents(max))) {
    fail("over_limit", `Together these cost ${money(ctx.cart_total)}, more than your ${money(max)} limit.`);
  }
  if (totalOk && !(cents(p.total) <= cents(ctx.held))) fail("over_hold", `It costs ${money(p.total)}, more than the ${money(ctx.held)} PayPal is holding.`);

  const allowed = m.checkout.allowed_merchants.map((s) => domain(s.domain));
  if (allowed.length > 0 && !allowed.includes(domain(p.product.store))) {
    fail("store_not_allowed", `${p.product.store} isn't one of the stores you allowed.`);
  }
  if ((m.checkout.avoid_merchants ?? []).some((s) => domain(s.domain) === domain(p.product.store))) {
    fail("store_avoided", `You chose to leave out ${p.product.store}.`);
  }

  const exp = new Date(m.exp.at).getTime();
  if (!(ctx.now.getTime() < exp)) fail("expired", "Your instructions ran out before a purchase was ready, so nothing was bought.");

  const maxQty = approvedQuantity(m, p.product, p.line_item);
  if (!Number.isInteger(p.quantity) || p.quantity < 1 || p.quantity > maxQty) {
    fail("over_quantity", `It would buy ${p.quantity}, but you approved ${maxQty}.`);
  }

  if (isBlockedCategory(p.product)) fail("blocked_category", `"${p.product.title}" is a gift card, prepaid card, crypto or money transfer. These are never bought for you.`);

  if (p.is_substitute && m.match_mode === "exact") fail("not_exact_item", "This isn't the exact item you named.");

  // 2. Product checks. Every must-have and condition of sale needs a "checked" result.
  const unmet: { rule: VoidRule; message: string }[] = [];
  for (const pref of prefsFor(m, p.line_item)) {
    const r = p.checks.find((c) => c.attr === pref.attr && c.value === pref.value);
    if (!r || r.verdict === "couldnt_check") unmet.push({ rule: "couldnt_check", message: `Couldn't check "${pref.attr}: ${pref.value}" from the store's listing.` });
    else if (r.verdict === "didnt_match") unmet.push({ rule: "didnt_match", message: `The listing doesn't match "${pref.attr}: ${pref.value}".` });
  }

  // A hard limit always releases. An unmet must-have releases too, unless the shopper chose this
  // option knowing it: then it is asked again before paying (check-ins below).
  if (fails.length || (unmet.length && !p.chosen_anyway)) return { action: "void", reasons: [...fails, ...unmet] };

  // 3. Check-ins: the shopper decides.
  const asks: { rule: CheckinRule; message: string }[] = unmet.map((u) => ({ rule: "not_confirmed" as const, message: `You chose this anyway: ${u.message}` }));
  const has = (type: string) => m.ext.checkins.some((c) => c.type === type);
  for (const c of m.ext.checkins) {
    if (c.type === "over_amount" && ctx.cart_total === undefined && cents(p.total) > cents(c.value)) {
      asks.push({ rule: "over_amount", message: `It costs ${money(p.total)}, over the ${money(c.value)} you wanted to see first.` });
    }
    if (c.type === "over_amount" && ctx.cart_total !== undefined && cents(ctx.cart_total) > cents(c.value)) {
      asks.push({ rule: "over_amount", message: `Together these cost ${money(ctx.cart_total)}, over the ${money(c.value)} you wanted to see first.` });
    }
  }
  if (p.is_substitute && has("substitute")) asks.push({ rule: "substitute", message: "This is a similar item, not the one you named." });
  if (has("new_store") && !allowed.includes(domain(p.product.store))) asks.push({ rule: "new_store", message: `${p.product.store} is a store you didn't name.` });
  if (p.price_at_approval !== undefined && cents(p.price_at_approval) !== cents(p.product.price)) {
    asks.push({ rule: "price_changed", message: `The price changed from ${money(p.price_at_approval)} to ${money(p.product.price)} since you approved.` });
  }
  if (p.final_sale) asks.push({ rule: "final_sale", message: "The store says this is final sale: it can't be returned." });
  // Can it be undone? A kind of item that can't be returned, or no return policy anywhere, counts as no.
  if (p.returns === "kind") asks.push({ rule: "cant_undo", message: "This kind of item usually can't be returned (personalized, perishable, a ticket or digital)." });
  if (p.returns === "not_found") asks.push({ rule: "cant_undo", message: "No return policy was found for this store, so treat it as final sale." });
  if (p.returns === "unclear") asks.push({ rule: "cant_undo", message: "The store's return policy doesn't confirm a time limit for returning this, so treat it as final sale." });
  const recent = (ctx.recent_purchases ?? []).some((r) => {
    const at = new Date(r.at).getTime();
    return r.product_id === p.product.id && !(ctx.now.getTime() - at >= DAY); // unreadable time counts as recent
  });
  if (recent) asks.push({ rule: "bought_recently", message: "You bought this same item in the last 24 hours." });

  if (asks.length) return { action: "ask", checkins: asks };

  return { action: "capture", amount: p.total };
}
