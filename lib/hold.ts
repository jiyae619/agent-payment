// PayPal steps for one purchase: hold the money for the real item, then take it or release it.
// Only plain code calls these, after enforcement decides; the AI never reaches them.

import { expiredPending, trackPending } from "./pending.ts";
import { authorizationFrom, money, paypal, PayPalError, stepRequestId, vaultedHoldOrderBody, type Json } from "./paypal.ts";

export type Hold = { orderId: string; authorizationId: string; amount: number; status: string };

// requestKey is stable for one approval + one product, so a retried request can't hold twice.
// A repeated key gets PayPal's first answer back, even if that hold was released since, so the status
// is read from the hold itself.
export async function placeHold(vaultId: string, itemName: string, total: number, requestKey: string, extra: { proofId?: string; note?: string } = {}): Promise<Hold> {
  const order: Json = await paypal("POST", "/v2/checkout/orders", vaultedHoldOrderBody(vaultId, itemName, total, extra), {
    requestId: stepRequestId(requestKey, "hold"),
  });
  const auth = authorizationFrom(order);
  if (!auth?.id) throw new Error(`PayPal didn't place the hold (order status ${order.status}).`);
  // Held, but its status can't be read: the sweep releases it unless a retry, which reuses it, settles it first.
  const now: Json = await paypal("GET", `/v2/payments/authorizations/${auth.id}`).catch(async (err) => {
    await trackPending(auth.id);
    throw err;
  });
  return { orderId: order.id, authorizationId: auth.id, amount: Number(auth.amount.value), status: String(now.status) };
}

// A capture PayPal refused is still a capture on the order, but no money moved.
export const tookMoney = (captureStatus: string) => !["DECLINED", "FAILED"].includes(captureStatus);

// Take the money. Refuses anything above what PayPal holds or the shopper's limit, and a hold
// that's already been charged or released (a repeated request id would replay the old result).
export async function captureHold(authorizationId: string, amount: number, limit: number) {
  const auth: Json = await paypal("GET", `/v2/payments/authorizations/${authorizationId}`);
  const held = Number(auth.amount.value);
  if (auth.status !== "CREATED") throw new Error(`Refused: this hold is ${auth.status}, so it can't be charged.`);
  if (!(amount > 0) || Math.round(amount * 100) > Math.round(Math.min(held, limit) * 100)) {
    throw new Error(`Refused: $${amount} is more than PayPal holds ($${held}) or your limit ($${limit}).`);
  }
  const capture: Json = await paypal(
    "POST",
    `/v2/payments/authorizations/${authorizationId}/capture`,
    { amount: money(amount), final_capture: true },
    { requestId: stepRequestId(authorizationId, "capture") },
  );
  if (!tookMoney(String(capture.status))) throw new Error("PayPal declined this charge. Nothing was charged.");
  return { captureId: String(capture.id), status: String(capture.status), amount };
}

// What PayPal itself says now, for the receipt: read back, never assumed from our own calls.
export async function readOrder(orderId: string) {
  const order: Json = await paypal("GET", `/v2/checkout/orders/${orderId}`);
  const payments = order?.purchase_units?.[0]?.payments ?? {};
  const auth = payments.authorizations?.[0];
  const capture = payments.captures?.[0];
  return {
    order: String(order.status),
    custom_id: order?.purchase_units?.[0]?.custom_id ? String(order.purchase_units[0].custom_id) : null,
    authorization: auth ? String(auth.status) : null,
    capture: capture ? { id: String(capture.id), status: String(capture.status), amount: Number(capture.amount?.value) } : null,
  };
}

export async function releaseHold(authorizationId: string) {
  await paypal("POST", `/v2/payments/authorizations/${authorizationId}/void`, {}, { requestId: stepRequestId(authorizationId, "void") });
  const auth: Json = await paypal("GET", `/v2/payments/authorizations/${authorizationId}`);
  return { status: String(auth.status) };
}

// Give the money back: a full refund of one charge. Refuses a charge that isn't COMPLETED (already
// refunded, or still pending); a retried click reuses the request id, so PayPal can't refund twice.
export async function refundCapture(captureId: string) {
  const capture: Json = await paypal("GET", `/v2/payments/captures/${captureId}`);
  if (capture.status !== "COMPLETED") throw new Error(`Refused: this charge is ${capture.status}, so it can't be refunded.`);
  const refund: Json = await paypal("POST", `/v2/payments/captures/${captureId}/refund`, {}, {
    requestId: stepRequestId(captureId, "refund"),
  });
  return { refundId: String(refund.id), status: String(refund.status), amount: Number(refund.amount?.value ?? capture.amount?.value) };
}

// Release holds whose "asks you first" question went unanswered (lib/pending.ts). Called at the start
// of each shopping request, so on a quiet day a stale hold waits for the next shopper, with PayPal's
// own expiry as the backstop. No scheduled job: each run would wake the database, which costs
// credits, and the held money here is sandbox money. It never stops the request that called it.
export async function releaseExpiredHolds() {
  let due: string[];
  try {
    due = await expiredPending();
  } catch (err) {
    return console.error(`[hold] couldn't read the unanswered holds: ${(err as Error).message}`);
  }
  for (const id of due) {
    try {
      await releaseHold(id);
      console.info(`[hold] released an unanswered hold after the answer window: ${id}`);
    } catch (err) {
      console.error(`[hold] couldn't release unanswered hold ${id}: ${(err as Error).message}`);
      // PayPal refusing (already charged or released) is final; an outage gets another try later.
      const refused = err instanceof PayPalError && (err.status === 404 || err.status === 422);
      if (!refused) await trackPending(id).catch(() => {});
    }
  }
}
