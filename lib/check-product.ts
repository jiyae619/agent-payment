// The product checker: AI reads one listing (and the store's return policy, if known) and says,
// for each requirement, Checked / Didn't match / Couldn't check, quoting the store's own words.
// Plain code then verifies every quote (lib/check-core.ts): a "checked" whose quote the store never
// wrote becomes "couldn't check", so an invented proof can't spend the shopper's money.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { CatalogProduct } from "./catalog.ts";
import { checkMessage, isFinalSale, quoteSources, returnsFor, verify, type Returns } from "./check-core.ts";
import { CHECK_SYSTEM, CheckAnswer } from "./check-prompt.ts";
import type { CheckResult } from "./enforce.ts";
import type { Pref } from "./mandate.ts";
import { getPolicy, type Policy } from "./policy.ts";
import { readTerms } from "./policy-terms.ts";
import { recorded } from "./recording.ts";
import { diskGet, diskSet } from "./disk-cache.ts";

export { isFinalSale, listingText, verify } from "./check-core.ts";

// Chosen by the product-check eval (eval/LOG.md, Round 13): Haiku 5.5 at high effort, 33/38 with zero
// critical mistakes, matching or beating Sonnet 5 (Round 7: 34/37; Round 11: 32/38) at about 1/18 the cost.
// Rule: the cheaper model is used wherever its eval shows no critical mistake.
const MODEL = "claude-haiku-5-5";
const EFFORT = "high";

export class CheckError extends Error {}

export type CheckModel = { model: string; effort?: "low" | "medium" | "high" };

// `use` lets the model eval run this exact code with other models; the app always uses the default.
// `knownPolicy` lets the eval supply a case's policy text; the app leaves it out and looks the store up.
export async function checkProduct(
  product: CatalogProduct,
  reqs: Pref[],
  use: CheckModel = { model: MODEL, effort: EFFORT },
  knownPolicy?: Policy | null,
): Promise<{ checks: CheckResult[]; policy: Policy | null; final_sale: boolean; returns: Returns; usage?: { input_tokens: number; output_tokens: number } }> {
  const policy = knownPolicy !== undefined ? knownPolicy : await recorded("policy", { store: product.store }, () => getPolicy(product.store, "returns"));
  // The policy's return terms (AI reads, code verifies the quotes) run alongside the product check.
  const termsRead = policy ? readTerms(policy) : Promise.resolve(null);
  const done = async () => {
    const terms = await termsRead;
    return { final_sale: isFinalSale(product, terms), returns: returnsFor(product, policy, terms) };
  };
  if (reqs.length === 0) return { checks: [], policy, ...(await done()) };

  const content = checkMessage(product, reqs, policy);
  // The same listing, requirements and policy get the same check: the AI's raw answer is kept on disk
  // per model and prompt (lib/disk-cache.ts), and the quote guard below reruns on every use.
  const diskKey = { use, system: CHECK_SYSTEM, content };
  const saved = await diskGet<CheckAnswer>("check", diskKey);
  if (saved) return { checks: verify(reqs, saved, quoteSources(product, policy)), policy, ...(await done()), usage: { input_tokens: 0, output_tokens: 0 } };
  const response = await recorded("check", { use, content }, async () => {
    const r = await new Anthropic().messages.parse({
      model: use.model,
      max_tokens: 16000,
      output_config: { ...(use.effort ? { effort: use.effort } : {}), format: zodOutputFormat(CheckAnswer) },
      system: CHECK_SYSTEM,
      messages: [{ role: "user", content }],
    });
    return { stop_reason: r.stop_reason, parsed_output: r.parsed_output, usage: r.usage };
  });
  if (!response.parsed_output) throw new CheckError(`The product check could not be read (stop reason: ${response.stop_reason}).`);
  await diskSet("check", diskKey, response.parsed_output);
  const usage = { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
  return { checks: verify(reqs, response.parsed_output, quoteSources(product, policy)), policy, ...(await done()), usage };
}
