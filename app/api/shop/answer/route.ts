import { answerPending } from "@/lib/answer.ts";
import { releaseExpiredHolds } from "@/lib/hold.ts";

// POST { pending, answer: "pay" | "dont" } → the shopper's answer to "It asks you first" (lib/answer.ts).
// `pending` is the sealed record from /api/shop/buy, so the amount, the hold and the proof so far can't be swapped.
export async function POST(request: Request) {
  await releaseExpiredHolds();
  const body = (await request.json().catch(() => null)) ?? {};
  const { status, body: result } = await answerPending(String(body.pending ?? ""), body.answer);
  return Response.json(result, { status });
}
