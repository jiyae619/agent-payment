// What one approval has already paid for. The limit covers everything bought under an approval, not
// each try on its own, and each item in it is paid for once. Kept in the database when there is one
// (lib/db.ts), else in memory, where a restart forgets it (PayPal still refuses to charge a hold twice).
// A refund doesn't free up the limit: buying more takes a new approval.

import { createHash } from "node:crypto";
import { sql } from "./db.ts";
import { captureHold, readOrder, releaseHold, tookMoney } from "./hold.ts";

export type Spent = { total: number; lines: number[] }; // lines: items already paid for

const memory = new Map<string, { cents: number; lines: number[] }>();
const cents = (n: number) => Math.round(n * 100);

export const approvalKey = (approval: string) => createHash("sha256").update(approval).digest("hex");

export async function spentOn(key: string): Promise<Spent> {
  const row = sql ? (await sql<{ cents: number; lines: number[] }>`SELECT cents, lines FROM spending WHERE approval = ${key}`)[0] : memory.get(key);
  return { total: (row?.cents ?? 0) / 100, lines: row?.lines ?? [] };
}

// Counts an item before it's charged, in one step, so two requests at the same moment can't both
// fit. False = already paid for, or it would pass the limit; then nothing is counted.
export async function reserve(key: string, line: number, amount: number, limit: number): Promise<boolean> {
  if (sql) {
    await sql`INSERT INTO spending (approval) VALUES (${key}) ON CONFLICT DO NOTHING`;
    const rows = await sql`UPDATE spending SET cents = cents + ${cents(amount)}::int, lines = array_append(lines, ${line}::int)
      WHERE approval = ${key} AND NOT (${line}::int = ANY(lines)) AND cents + ${cents(amount)}::int <= ${cents(limit)}::int RETURNING approval`;
    return rows.length > 0;
  }
  const now = memory.get(key) ?? { cents: 0, lines: [] };
  if (now.lines.includes(line) || now.cents + cents(amount) > cents(limit)) return false;
  memory.set(key, { cents: now.cents + cents(amount), lines: [...now.lines, line] });
  return true;
}

export async function unreserve(key: string, line: number, amount: number) {
  if (sql) {
    await sql`UPDATE spending SET cents = cents - ${cents(amount)}::int, lines = array_remove(lines, ${line}::int) WHERE approval = ${key} AND ${line}::int = ANY(lines)`;
    return;
  }
  const now = memory.get(key);
  if (now?.lines.includes(line)) memory.set(key, { cents: now.cents - cents(amount), lines: now.lines.filter((l) => l !== line) });
}

// The receipt of each item bought, so a shopper whose answer got lost gets it back by trying again.
const receipts = new Map<string, object>();
export const saveReceipt = (key: string, line: number, receipt: object) => void receipts.set(`${key}|${line}`, receipt);
export const receiptFor = (key: string, line: number) => receipts.get(`${key}|${line}`);

// PayPal didn't confirm the charge and couldn't be asked about it either.
export class ChargeUnknown extends Error {}
// Same, but PayPal then released the hold, which it refuses to do for a charged one: no money moved.
export class HoldReleased extends Error {}

// Charge a counted hold. When PayPal's answer to the charge gets lost, PayPal is asked what happened:
// charged after all is a success, not charged gives the amount back to the limit. When it can't say, the
// hold is released; if that fails too, the amount stays counted, so the limit can never be passed.
export async function chargeReserved(key: string, line: number, hold: { authorizationId: string; orderId: string }, amount: number, limit: number) {
  try {
    return await captureHold(hold.authorizationId, amount, limit);
  } catch (err) {
    const order = await readOrder(hold.orderId).catch(() => null);
    if (order?.capture && tookMoney(order.capture.status)) return { captureId: order.capture.id, status: order.capture.status, amount: order.capture.amount };
    const released = order ? null : await releaseHold(hold.authorizationId).catch(() => null);
    if (!order && released?.status !== "VOIDED") throw new ChargeUnknown("PayPal didn't confirm this charge. Check your PayPal account before you try again.");
    await unreserve(key, line, amount).catch((e) => console.error(`[spent] couldn't uncount a charge that didn't happen: ${(e as Error).message}`));
    throw released ? new HoldReleased("PayPal didn't confirm the charge, so the hold was released. Nothing was charged.") : err;
  }
}
