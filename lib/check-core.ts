// The product checker's plain-code parts, with no AI SDK import: what the model is shown, and the
// guard that keeps only answers backed by the store's own words. Shared by the app
// (lib/check-product.ts) and the model eval, including the Astropods container (zod only).

import type { CatalogProduct } from "./catalog.ts";
import type { CheckAnswer } from "./check-prompt.ts";
import type { CheckResult } from "./enforce.ts";
import type { Pref } from "./mandate.ts";
import type { Policy } from "./policy.ts";

// Everything the store says about the item: the only text a quote may come from.
export function listingText(p: CatalogProduct): string {
  const attrs = Object.entries(p.attributes).map(([k, v]) => `${k}: ${v}`);
  return [p.title, p.description ?? "", ...p.key_features, ...attrs, p.sizes.length ? `Sizes: ${p.sizes.join(", ")}` : "", p.condition ? `Condition: ${p.condition}` : ""]
    .filter(Boolean)
    .join("\n");
}

// The message the checker model gets: the requirements, the listing, and the store's policy if known.
export function checkMessage(product: CatalogProduct, reqs: Pref[], policy: Policy | null): string {
  const policyBlock = policy ? `Store return policy (${product.store}, from ${policy.url}):\n${policy.text}` : `Store return policy: not known for ${product.store}.`;
  const reqLines = reqs.map((r) => `- attr: ${JSON.stringify(r.attr)}, value: ${JSON.stringify(r.value)}`).join("\n");
  return `Requirements:\n${reqLines}\n\n<listing store="${product.store}">\n${listingText(product)}\n</listing>\n\n<policy>\n${policyBlock}\n</policy>`;
}

// The text a quote must come from: the listing plus the policy.
export const quoteSources = (product: CatalogProduct, policy: Policy | null) => `${listingText(product)}\n${policy?.text ?? ""}`;

// Words the store uses to say an item can't be returned. Plain code, so the final-sale check-in
// doesn't depend on the AI noticing it.
const FINAL_SALE = /final sale|non-?returnable|no returns|cannot be returned|can't be returned|(do not|don't|cannot|can't) accept returns/i;
// A whole policy page lists exceptions ("sale items are final sale") that don't apply to every item, so
// only a store-wide refusal makes every item final sale. The exceptions are shown with the terms instead.
const STORE_WIDE_FINAL = /(do not|don't|cannot|can't|does not|doesn't) accept (any )?returns|all sales (are )?final|no returns (or exchanges )?(are )?accepted/i;

export function isFinalSale(p: CatalogProduct, policy: Policy | null): boolean {
  return FINAL_SALE.test(listingText(p)) || STORE_WIDE_FINAL.test(policy?.text ?? "");
}

// Can this purchase be undone? Plain code, from the store's own words. The evidence label is what
// the shopper sees; "kind", "unclear" and "not_found" make enforcement ask before paying (lib/enforce.ts).
// "unclear": the store has a policy page, but it doesn't say how long you have to return.
export type ReturnsEvidence = "final_sale" | "kind" | "listing" | "policy" | "unclear" | "not_found";
export type Returns = { evidence: ReturnsEvidence; label: string };

// Items that usually can't be returned whatever the store's policy says.
const NO_RETURN_KIND = /personali[sz]ed|custom[- ]?(made|printed|engraved)|engraved|monogram|perishable|fresh (flowers|food)|\btickets?\b|digital (download|code)|e-?gift/i;

// A return window: "within 30 days", "a 30-day return policy", "60 days to try out". A number of days
// on its own ("labels from the last 7 days") is not one.
const WINDOW = /\b(within|up to|for)\s+\d{1,3}\s*(calendar |business )?days?\b|\b\d{1,3}[- ]?day (return|refund|exchange|money|trial)|\b\d{1,3}\s+(calendar |business )?days? (to|of|after|from)\b/i;
const ABOUT_RETURNS = /\b(returns?|returned|returnable|refunds?|exchanges?|try)\b/i;
const SHIPPING_TIME = /\b(ships?|shipping|dispatch(ed)?|deliver(y|ed)? (in|within)|processing)\b/i;
// How long the store takes once it has the return ("allow 9-12 business days… to process your refund").
const PROCESSING_TIME = /\b(please allow|allow up to|to (process|inspect)|processing|issue (your|a) refund|be credited|reflect(ed)? (on|in) your)\b/i;
// Who pays to send it back, or what a return costs.
const RETURN_COST = /\b(free returns?|returns? (are|is) free|free return shipping|return shipping|restocking|return fee|pre-?paid (shipping |return )?label|deducted from|responsible for return)/i;

const sentences = (text: string) =>
  text.split(/\n+|(?<=[.!?])\s+(?=[A-Z“"])/).map((s) => s.trim()).filter(Boolean);

// The store's own sentences that say how long a return is allowed, what it costs, and which items
// are excluded, copied word for word. Plain code, so the terms the shopper sees can't be invented.
// `cost` is a separate sentence about cost; costInWindow means the window sentence already says it.
export function returnTerms(policyText: string): { window: string | null; cost: string | null; costInWindow: boolean; exception: string | null } {
  const all = sentences(policyText);
  const windows = all.filter((s) => WINDOW.test(s) && !PROCESSING_TIME.test(s));
  const window = windows.find((s) => ABOUT_RETURNS.test(s)) ?? windows.find((s) => !SHIPPING_TIME.test(s)) ?? null;
  const costInWindow = window !== null && RETURN_COST.test(window);
  const cost = costInWindow ? null : (all.find((s) => s !== window && RETURN_COST.test(s)) ?? null);
  // A heading like "Exceptions / non-returnable items" says nothing alone, so the line after it is quoted.
  const at = all.findIndex((s) => s !== window && FINAL_SALE.test(s));
  const heading = at >= 0 && all[at].length < 50 && !/[.!?]$/.test(all[at]) && at + 1 < all.length;
  const exception = at < 0 ? null : heading ? all[at + 1] : all[at];
  return { window, cost, costInWindow, exception };
}

const quoted = (s: string) => `“${s.length > 220 ? `${s.slice(0, 217).replace(/\s+\S*$/, "")}…` : s}”`;

export function returnsFor(p: CatalogProduct, policy: Policy | null): Returns {
  if (isFinalSale(p, policy)) return { evidence: "final_sale", label: "Returns: final sale, can't be returned" };
  if (NO_RETURN_KIND.test(`${p.title}\n${p.category ?? ""}`)) return { evidence: "kind", label: "Returns: this kind of item usually can't be returned" };
  if (/\breturn(s|able|ed)?\b/i.test(listingText(p))) return { evidence: "listing", label: "Returns: stated in the listing" };
  if (policy) {
    const where = policy.source === "fetched" ? "the store's own site, not hand-checked" : "the store's policy page";
    const { window, cost, costInWindow, exception } = returnTerms(policy.text);
    if (!window) return { evidence: "unclear", label: `Returns: the store's policy doesn't say how long you have to return (from ${where}). Treated as final sale, please check` };
    const costPart = costInWindow ? "" : cost ? ` · Cost: ${quoted(cost)}` : " · Who pays return shipping: not mentioned in the policy";
    const exceptionPart = exception ? ` · Exceptions: ${quoted(exception)}` : "";
    return { evidence: "policy", label: `Returns (from ${where}): ${quoted(window)}${costPart}${exceptionPart}` };
  }
  return { evidence: "not_found", label: "Returns: not found, treated as final sale, please check" };
}

// Keep only answers the store's words support.
export function verify(reqs: Pref[], answer: CheckAnswer, sources: string): CheckResult[] {
  return reqs.map((r) => {
    const a = answer.results.find((x) => x.attr === r.attr && x.value === r.value);
    if (!a) return { attr: r.attr, value: r.value, verdict: "couldnt_check", quote: null };
    const quoted = a.quote !== null && a.quote.trim().length > 0 && sources.includes(a.quote);
    if (a.verdict === "couldnt_check") return { attr: r.attr, value: r.value, verdict: "couldnt_check", quote: null };
    // Checked or Didn't match both need the store's own words; without them we only know we couldn't check.
    if (!quoted) return { attr: r.attr, value: r.value, verdict: "couldnt_check", quote: null };
    return { attr: r.attr, value: r.value, verdict: a.verdict, quote: a.quote };
  });
}
