import { ApprovalError, seal, unseal } from "@/lib/approval.ts";
import { readOrder, releaseExpiredHolds, releaseHold } from "@/lib/hold.ts";
import { settlePending } from "@/lib/pending.ts";
import { PayPalError } from "@/lib/paypal.ts";
import { sealProof, whoCovers, type Proof } from "@/lib/proof.ts";
import { chargeReserved, ChargeUnknown, reserve, spentOn } from "@/lib/spent.ts";

// POST { pending, answer: "pay" | "dont" } → the shopper's answer to "It asks you first".
// `pending` is the sealed record from /api/shop, so the amount, the hold and the proof so far can't be swapped.
export async function POST(request: Request) {
  await releaseExpiredHolds();
  const body = await request.json().catch(() => ({}));
  let p: { spending: string; line: number; authorizationId: string; orderId: string; amount: number; limit: number; proof: Proof; expires_at?: number };
  try {
    p = unseal(String(body.pending ?? "")) as typeof p;
  } catch (err) {
    return Response.json({ error: err instanceof ApprovalError ? err.message : "This purchase couldn't be read." }, { status: 400 });
  }
  if (body.answer !== "pay" && body.answer !== "dont") return Response.json({ error: "Answer must be pay or dont." }, { status: 400 });
  const now = () => new Date().toISOString();
  // Only once PayPal took or released the money: a hold whose answer failed must stay on the sweep's list.
  // Best effort: the seal's own expiry already stops a late charge, and the sweep can't release a charged hold.
  const settle = () => settlePending(p.authorizationId).catch((err) => console.error(`[hold] couldn't clear ${p.authorizationId}: ${(err as Error).message}`));
  // A late "Pay" can't charge: once the answer window ends, the hold is released instead.
  const late = p.expires_at !== undefined && Date.now() > p.expires_at;

  try {
    // Counted against the approval's limit first: something else may have been bought since it asked.
    const fits = body.answer === "pay" && !late && (await reserve(p.spending, p.line, p.amount, p.limit));
    if (fits) {
      const capture = await chargeReserved(p.spending, p.line, p, p.amount, p.limit);
      await settle();
      // The money is taken: failing to read it back must not say otherwise.
      const status = await readOrder(p.orderId).catch(() => null);
      const proof: Proof = {
        ...p.proof,
        paypal: { ...p.proof.paypal, capture_id: capture.captureId, captured: capture.amount, status: status?.authorization ?? status?.order ?? capture.status },
        outcome: { status: "charged", amount: capture.amount },
        who_covers: whoCovers(true, p.proof.return_policy !== null),
        events: [...p.proof.events, { at: now(), what: `You said pay, so PayPal took $${capture.amount.toFixed(2)}.` }],
      };
      const refund = seal({ captureId: capture.captureId, orderId: p.orderId, amount: capture.amount, proof });
      return Response.json({ outcome: "bought", paypal: { authorizationId: p.authorizationId, ...capture, readBack: status }, proof, proof_seal: sealProof(proof), refund });
    }
    // Paid for already, or being paid for right now by another press: a hold that may be charging is
    // never released here. If it wasn't this one, it stays on the sweep's list.
    if (body.answer === "pay" && !late && (await spentOn(p.spending)).lines.includes(p.line)) {
      return Response.json({ error: "You already paid for this item, so it wasn't charged again." }, { status: 400 });
    }
    // Charged by an earlier press: there's nothing to release.
    if ((await readOrder(p.orderId)).capture) return Response.json({ error: "You already paid for this one, so nothing changed." }, { status: 400 });
    // The sweep may already have released it; then this reads back what PayPal says now.
    const released = await releaseHold(p.authorizationId).catch(async (err) => {
      const status = (await readOrder(p.orderId)).authorization;
      if (status !== "VOIDED") throw err; // still held: never say it was released
      return { status };
    });
    await settle();
    const status = await readOrder(p.orderId).catch(() => null);
    const [what, message] = late
      ? ["The question went unanswered, so PayPal released the hold.", "This question expired, so PayPal released the hold. Nothing was charged."]
      : body.answer === "pay"
        ? ["You said pay, but with what this approval already bought it would pass your limit, so PayPal released the hold.", "With what you already bought, this would pass your limit, so PayPal released the hold. Nothing was charged."]
        : ["You said don't buy, so PayPal released the hold.", undefined];
    const proof: Proof = {
      ...p.proof,
      paypal: { ...p.proof.paypal, status: status?.authorization ?? released.status },
      outcome: { status: "released", amount: 0 },
      who_covers: whoCovers(false, p.proof.return_policy !== null),
      events: [...p.proof.events, { at: now(), what }],
    };
    return Response.json({ outcome: "released", ...(message ? { message } : {}), paypal: { authorizationId: p.authorizationId, status: released.status, readBack: status }, proof, proof_seal: sealProof(proof) });
  } catch (err) {
    if (err instanceof ChargeUnknown) return Response.json({ error: err.message }, { status: 502 });
    if (err instanceof PayPalError) return Response.json({ error: `PayPal didn't answer${err.status ? ` (${err.status})` : ""}. Nothing was charged.` }, { status: 502 });
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }
}
