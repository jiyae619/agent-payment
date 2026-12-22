// Holds waiting for the shopper's answer ("It asks you first"). A hold nobody answers would sit on
// the shopper's money until PayPal expires it (up to 29 days), so unanswered holds are released
// after ANSWER_MINUTES. Kept in the database when there is one (lib/db.ts), else in memory, where a
// restart forgets them. PayPal's own expiry is the backstop.

import { sql } from "./db.ts";

export const ANSWER_MINUTES = 30;

const open = new Map<string, number>(); // authorization id → when the question expires (ms)

export async function trackPending(authorizationId: string, now = Date.now()): Promise<number> {
  const expires = now + ANSWER_MINUTES * 60 * 1000;
  if (sql) {
    await sql`INSERT INTO pending_holds (authorization_id, expires_at) VALUES (${authorizationId}, ${new Date(expires).toISOString()})
      ON CONFLICT (authorization_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`;
  } else open.set(authorizationId, expires);
  return expires;
}

export async function settlePending(authorizationId: string) {
  if (sql) await sql`DELETE FROM pending_holds WHERE authorization_id = ${authorizationId}`;
  else open.delete(authorizationId);
}

// The holds whose question has expired; each is removed as it's read, so two sweeps running at the
// same moment never both release it.
export async function expiredPending(now = Date.now()): Promise<string[]> {
  if (sql) {
    const rows = await sql<{ authorization_id: string }>`DELETE FROM pending_holds WHERE expires_at <= ${new Date(now).toISOString()} RETURNING authorization_id`;
    return rows.map((r) => r.authorization_id);
  }
  const due = [...open].filter(([, at]) => at <= now).map(([id]) => id);
  for (const id of due) open.delete(id);
  return due;
}
