// The shopper's answer to "It asks you first": charge the hold or release it. The hold, the amount and
// the proof so far come back sealed, so they can't be swapped. Plain code, no AI.

import { ApprovalError, seal, unseal } from "./approval.ts";
import { MEMORY_ID } from "./memory.ts";
import { readOrder, releaseHold, tookMoney } from "./hold.ts";
import { settlePending } from "./pending.ts";
import { PayPalError } from "./paypal.ts";
import { sealProof, whoCovers, type Proof } from "./proof.ts";
import { chargeReserved, ChargeUnknown, HoldReleased, reserve, spentOn } from "./spent.ts";

type Pending = { memory?: string; spending: string; line: number; authorizationId: string; orderId: string; amount: number; limit: number; proof: Proof; expires_at?: number };
type Capture = { captureId: string; status: string; amount: number };
type Order = Awaited<ReturnType<typeof readOrder>> | null;

export async function answerPending(pending: string, answer: unknown): Promise<{ status: number; body: object }> {
  let p: Pending;
  try {
    p = unseal(pending) as Pending;
  } catch (err) {
    return { status: 400, body: { error: err instanceof ApprovalError ? err.message : "This purchase couldn't be read." } };
  }
  if (answer !== "pay" && answer !== "dont") return { status: 400, body: { error: "Answer must be pay or dont." } };
  const event = (what: string) => ({ at: new Date().toISOString(), what });
  // Only once PayPal took or released the money: a hold whose answer failed must stay on the sweep's list.
  // Best effort: the seal's own expiry already stops a late charge, and the sweep can't release a charged hold.
  const settle = () => settlePending(p.authorizationId).catch((err) => console.error(`[hold] couldn't clear ${p.authorizationId}: ${(err as Error).message}`));

  const bought = async (capture: Capture, order: Order, what: string, message?: string) => {
    await settle();
    const proof: Proof = {
      ...p.proof,
      paypal: { ...p.proof.paypal, capture_id: capture.captureId, captured: capture.amount, status: order?.authorization ?? order?.order ?? capture.status },
      outcome: { status: "charged", amount: capture.amount },
      who_covers: whoCovers(true, p.proof.return_policy !== null),
      events: [...p.proof.events, event(what)],
    };
    const refund = seal({ captureId: capture.captureId, orderId: p.orderId, amount: capture.amount, proof });
    return { status: 200, body: { outcome: "bought", ...(message ? { message } : {}), paypal: { authorizationId: p.authorizationId, ...capture, readBack: order }, proof, proof_seal: sealProof(proof), refund } };
  };
  const released = async (status: string, what: string, message?: string) => {
    await settle();
    const order = await readOrder(p.orderId).catch(() => null);
    const proof: Proof = {
      ...p.proof,
      paypal: { ...p.proof.paypal, status: order?.authorization ?? status },
      outcome: { status: "released", amount: 0 },
      who_covers: whoCovers(false, p.proof.return_policy !== null),
      events: [...p.proof.events, event(what)],
    };
    return { status: 200, body: { outcome: "released", ...(message ? { message } : {}), paypal: { authorizationId: p.authorizationId, status, readBack: order }, proof, proof_seal: sealProof(proof) } };
  };
  // An earlier press charged this hold and its answer got lost: give the shopper that receipt.
  const earlier = async (order: Order) => {
    const c = order?.capture;
    if (!c || !tookMoney(c.status)) return null;
    if (c.status === "REFUNDED") return { status: 400, body: { error: "You already paid for this one and it was refunded, so nothing changed." } };
    return bought({ captureId: c.id, status: c.status, amount: c.amount }, order, `PayPal had already taken $${c.amount.toFixed(2)} for this.`, "You already paid for this one, so it wasn't charged again. This is its receipt.");
  };

  // A late "Pay" can't charge: once the answer window ends, the hold is released instead. Nor can one from
  // before a restart: what this approval already paid for is forgotten, so the limit can't be checked.
  const late = p.expires_at !== undefined && Date.now() > p.expires_at;
  const restarted = p.memory !== MEMORY_ID;
  const pay = answer === "pay" && !late && !restarted;

  try {
    // Counted against the approval's limit first: something else may have been bought since it asked.
    if (pay && (await reserve(p.spending, p.line, p.amount, p.limit))) {
      const capture = await chargeReserved(p.spending, p.line, p, p.amount, p.limit);
      // The money is taken: failing to read it back must not say otherwise.
      return await bought(capture, await readOrder(p.orderId).catch(() => null), `You said pay, so PayPal took $${capture.amount.toFixed(2)}.`);
    }
    // Paid for already, or being paid for right now by another press: a hold that may be charging is
    // never released here. If it wasn't this one, it stays on the sweep's list.
    if (pay && (await spentOn(p.spending)).lines.includes(p.line)) {
      return (await earlier(await readOrder(p.orderId).catch(() => null)))
        ?? { status: 400, body: { error: "This item is already paid for, or being paid for right now, so it wasn't charged again." } };
    }
    const receipt = await earlier(await readOrder(p.orderId));
    if (receipt) return receipt;
    // The sweep may already have released it; then this reads back what PayPal says now.
    const { status } = await releaseHold(p.authorizationId).catch(async (err) => {
      const now = (await readOrder(p.orderId)).authorization;
      if (now !== "VOIDED") throw err; // still held: never say it was released
      return { status: now };
    });
    if (late) return await released(status, "The question went unanswered, so PayPal released the hold.", "This question expired, so PayPal released the hold. Nothing was charged.");
    if (answer === "dont") return await released(status, "You said don't buy, so PayPal released the hold.");
    if (restarted) return await released(status, "You said pay, but the server had restarted and couldn't check your limit, so PayPal released the hold.", "The server restarted after you approved, so it couldn't check your limit and PayPal released the hold. Nothing was charged. Press Edit request to approve again.");
    return await released(status, "You said pay, but with what this approval already bought it would pass your limit, so PayPal released the hold.", "With what you already bought, this would pass your limit, so PayPal released the hold. Nothing was charged.");
  } catch (err) {
    if (err instanceof HoldReleased) return released("VOIDED", "You said pay, but PayPal didn't confirm the charge, so the hold was released.", err.message);
    if (err instanceof ChargeUnknown) return { status: 502, body: { error: err.message } };
    if (err instanceof PayPalError) return { status: 502, body: { error: `PayPal didn't answer${err.status ? ` (${err.status})` : ""}. ${pay ? "Nothing was charged." : "Please try again."}` } };
    return { status: 400, body: { error: (err as Error).message } };
  }
}
