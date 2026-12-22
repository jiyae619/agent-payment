// Claude turns the shopper's words into a draft of instructions. This is the only AI step
// before approval: the readback screen, warnings and enforcement are all plain code.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { Draft, normalizeDraft } from "./draft-schema.ts";
import { DRAFT_SYSTEM } from "./draft-prompt.ts";
import type { Mandate } from "./mandate.ts";
import { recorded } from "./recording.ts";

// Chosen by the model eval (eval/LOG.md, Round 4): the only model with zero critical errors.
// High effort (Sonnet 5's default): at medium it wrote brooks.com for "Brooks" (eval/LOG.md, Round 6).
// High did too in Round 14, so lib/brand-sites.ts now corrects that in code.
// Haiku 5.5 re-checked in Round 13: one critical error at medium and at high (quantity 0), so Sonnet stays.
const MODEL = "claude-sonnet-5";
const EFFORT: DraftModel["effort"] = "high";

export class DraftError extends Error {}

export type DraftModel = { model: string; effort?: "low" | "medium" | "high" };

// `use` lets the drafter eval (npm run fixtures) run this exact code with other models; the app uses the default.
export async function draftMandate(text: string, now = new Date(), use: DraftModel = { model: MODEL, effort: EFFORT }): Promise<Mandate> {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    throw new DraftError("The AI isn't set up yet (add ANTHROPIC_API_KEY to .env.local).");
  }
  const client = new Anthropic();

  const response = await recorded("draft", { model: use.model, text }, async () => {
    const r = await client.messages.parse({
      model: use.model,
      max_tokens: 16000,
      output_config: { ...(use.effort ? { effort: use.effort } : {}), format: zodOutputFormat(Draft) },
      system: DRAFT_SYSTEM,
      messages: [{ role: "user", content: text }],
    });
    return { stop_reason: r.stop_reason, parsed_output: r.parsed_output };
  });

  if (response.stop_reason === "refusal") {
    throw new DraftError("Claude declined this request. Try rewording it.");
  }
  if (!response.parsed_output) {
    throw new DraftError(`Claude's answer could not be read (stop reason: ${response.stop_reason}).`);
  }
  return normalizeDraft(response.parsed_output, text, now);
}
