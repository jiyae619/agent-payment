// The policy reader: AI reads a store's return policy in context and points at the sentences that say
// whether returns are accepted, for how long, and who pays. Code keeps only quotes found word for word
// (lib/policy-terms-core.ts acceptTerms), and the returns label and enforcement are built from those.
// One read per store's policy text, shared by every product from that store.

import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Policy } from "./policy.ts";
import { acceptTerms, TERMS_SYSTEM, TermsAnswer, termsMessage, type PolicyTerms } from "./policy-terms-core.ts";
import { recorded } from "./recording.ts";

export type { PolicyTerms } from "./policy-terms-core.ts";

// Chosen by the policy-terms eval (eval/LOG.md, Round 12): 20/20 and no critical mistake. Haiku 5.5 was
// also free of critical mistakes (19/20) and is the fallback if cost matters; this runs once per store.
const MODEL = "claude-sonnet-5";
const EFFORT = "high";

export type TermsModel = { model: string; effort?: "low" | "medium" | "high" };

// The model's answer before the quote guard, for the eval. The app uses readTerms.
export async function askTerms(policyText: string, use: TermsModel = { model: MODEL, effort: EFFORT }): Promise<{ answer: TermsAnswer | null; usage: { input_tokens: number; output_tokens: number } }> {
  const r = await recorded("terms", { use, policyText }, async () => {
    const res = await new Anthropic().messages.parse({
      model: use.model,
      max_tokens: 4000,
      output_config: { ...(use.effort ? { effort: use.effort } : {}), format: zodOutputFormat(TermsAnswer) },
      system: TERMS_SYSTEM,
      messages: [{ role: "user", content: termsMessage(policyText) }],
    });
    return { parsed_output: res.parsed_output, usage: res.usage };
  });
  return { answer: r.parsed_output ?? null, usage: { input_tokens: r.usage.input_tokens, output_tokens: r.usage.output_tokens } };
}

// Per policy text, shared by concurrent checks of the same store (one AI read, not six).
const cache = new Map<string, Promise<PolicyTerms | null>>();

// The verified terms, or null if the AI couldn't be reached: the label then says the policy couldn't
// be read, and the shopper is asked before paying.
export function readTerms(policy: Policy): Promise<PolicyTerms | null> {
  const key = createHash("sha256").update(policy.text).digest("hex");
  let hit = cache.get(key);
  if (!hit) {
    hit = askTerms(policy.text)
      .then(({ answer }) => acceptTerms(answer, policy.text))
      .catch(() => {
        cache.delete(key); // try again next time
        return null;
      });
    cache.set(key, hit);
  }
  return hit;
}
