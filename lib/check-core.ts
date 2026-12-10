// The product checker's plain-code parts, with no AI SDK import: what the model is shown, and the
// guard that keeps only answers backed by the store's own words. Shared by the app
// (lib/check-product.ts) and the model eval, including the Astropods container (zod only).

import type { CatalogProduct } from "./catalog.ts";
import type { CheckAnswer } from "./check-prompt.ts";
import type { CheckResult } from "./enforce.ts";
import type { Pref } from "./mandate.ts";
import type { Policy } from "./policy.ts";
import type { PolicyTerms } from "./policy-terms-core.ts";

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

// Words a listing uses to say the item can't be returned. Plain code, so the final-sale check-in
// doesn't depend on the AI noticing it. A store's policy is read in context instead
// (lib/policy-terms.ts): only a store-wide "no returns" makes every item final sale, since a policy
// page also lists exceptions ("sale items are final sale") that don't apply to every item.
const FINAL_SALE = /final sale|non-?returnable|no returns|cannot be returned|can't be returned|(do not|don't|cannot|can't) accept returns/i;

export function isFinalSale(p: CatalogProduct, terms: PolicyTerms | null = null): boolean {
  return FINAL_SALE.test(listingText(p)) || terms?.accepted === "no";
}

// Can this purchase be undone? Plain code decides, from the store's own words. The evidence label is
// what the shopper sees; "kind", "unclear" and "not_found" make enforcement ask before paying
// (lib/enforce.ts). "unclear": the store has a policy, but it doesn't confirm a return time limit.
export type ReturnsEvidence = "final_sale" | "kind" | "listing" | "policy" | "unclear" | "not_found";
export type Returns = { evidence: ReturnsEvidence; label: string };

// Items that usually can't be returned whatever the store's policy says.
const NO_RETURN_KIND = /personali[sz]ed|custom[- ]?(made|printed|engraved)|engraved|monogram|perishable|fresh (flowers|food)|\btickets?\b|digital (download|code)|e-?gift/i;

const quoted = (s: string) => `“${s.length > 220 ? `${s.slice(0, 217).replace(/\s+\S*$/, "")}…` : s}”`;

// `terms` are the policy's return terms as read by lib/policy-terms.ts, every quote already verified
// word for word. null with a policy means the policy couldn't be read.
export function returnsFor(p: CatalogProduct, policy: Policy | null, terms: PolicyTerms | null = null): Returns {
  if (FINAL_SALE.test(listingText(p))) return { evidence: "final_sale", label: "Returns: final sale, can't be returned" };
  if (NO_RETURN_KIND.test(`${p.title}\n${p.category ?? ""}`)) return { evidence: "kind", label: "Returns: this kind of item usually can't be returned" };
  if (/\breturn(s|able|ed)?\b/i.test(listingText(p))) return { evidence: "listing", label: "Returns: stated in the listing" };
  if (!policy) return { evidence: "not_found", label: "Returns: not found, treated as final sale, please check" };

  const where = policy.source === "fetched" ? "the store's own site, not hand-checked" : "the store's policy page";
  if (!terms) return { evidence: "unclear", label: `Returns: the store's policy couldn't be read right now (from ${where}). Treated as final sale, please check` };
  if (terms.accepted === "no") return { evidence: "final_sale", label: `Returns: final sale. The store says ${quoted(terms.accepted_quote!)}` };
  if (terms.accepted === "unclear") return { evidence: "unclear", label: `Returns: the store's policy doesn't say whether items can be returned (from ${where}). Treated as final sale, please check` };

  const cost = terms.who_pays === "not_stated" ? " · Who pays return shipping: not mentioned in the policy" : terms.cost === terms.window ? "" : ` · Return shipping: ${quoted(terms.cost!)}`;
  const exception = terms.exception ? ` · Exceptions: ${quoted(terms.exception)}` : "";
  if (!terms.window) return { evidence: "unclear", label: `Returns (from ${where}): ${quoted(terms.accepted_quote!)} · Time limit to return: not mentioned in the policy${cost}${exception}` };
  return { evidence: "policy", label: `Returns (from ${where}): ${quoted(terms.window)}${cost}${exception}` };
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
