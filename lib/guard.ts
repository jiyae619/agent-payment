// Spend guard for the public demo. Every draft and shopping run calls paid AI models on the
// operator's key, so a visitor (or a script) can't run them without limit.
// Counted in the database when there is one (lib/db.ts), so every server copy shares the same limits;
// else in memory, which resets when the server restarts.

import { createHmac } from "node:crypto";
import { sql } from "./db.ts";
import { recordingOn } from "./recording.ts";

export const PER_VISITOR_PER_HOUR = 12;
export const PER_DAY = 300;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type Counter = { start: number; n: number };
const visitors = new Map<string, Counter>();
let today: Counter = { start: 0, n: 0 };

export function visitorKey(request: Request): string {
  // On Netlify the platform names the visitor's address itself; a visitor can't forge it with a header.
  const ip = (globalThis as { Netlify?: { context?: { ip?: string } | null } }).Netlify?.context?.ip;
  if (ip) return ip;
  // Elsewhere, a proxy in front puts the visitor's address first in x-forwarded-for.
  return request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
}

const DAY_LIMIT = "The demo has reached today's limit. Please try again tomorrow.";
const HOUR_LIMIT = "You've tried this a lot in the last hour. Please wait a bit and try again.";

// Adds one run to a counter, starting it again once its window has passed. One statement, so two
// runs at the same moment are both counted.
async function count(key: string, windowMs: number, now: number): Promise<number> {
  const at = new Date(now).toISOString();
  const cutoff = new Date(now - windowMs).toISOString();
  const [row] = await sql!<{ n: number }>`INSERT INTO run_counts AS c (key, started_at, n) VALUES (${key}, ${at}, 1)
    ON CONFLICT (key) DO UPDATE SET
      n = CASE WHEN c.started_at <= ${cutoff} THEN 1 ELSE c.n + 1 END,
      started_at = CASE WHEN c.started_at <= ${cutoff} THEN EXCLUDED.started_at ELSE c.started_at END
    RETURNING n`;
  return row.n;
}

// Counts one AI run. Drafting and shopping pass their own key for the same visitor, so one full
// request uses one of each instead of two of one limit; both count toward the day. Returns the message to show when the run isn't allowed, or null.
export async function allowRun(key: string, now = Date.now()): Promise<string | null> {
  // Local recording mode (lib/recording.ts) replays saved answers, so retakes spend nothing.
  if (recordingOn()) return null;
  if (sql) {
    try {
      // A visitor over their own limit doesn't use up the day's runs for everyone else.
      const visitor = createHmac("sha256", process.env.APPROVAL_SECRET ?? "").update(`visitor:${key}`).digest("base64url");
      if ((await count(`visitor:${visitor}`, HOUR, now)) > PER_VISITOR_PER_HOUR) return HOUR_LIMIT;
      return (await count("day", DAY, now)) > PER_DAY ? DAY_LIMIT : null;
    } catch (err) {
      // Runs that can't be counted can't be limited, so none start.
      console.error(`[guard] couldn't count this run: ${(err as Error).message}`);
      return "The demo can't start a run right now. Please try again in a moment.";
    }
  }
  if (now - today.start >= DAY) today = { start: now, n: 0 };
  if (today.n >= PER_DAY) return DAY_LIMIT;

  let v = visitors.get(key);
  if (!v || now - v.start >= HOUR) v = { start: now, n: 0 };
  if (v.n >= PER_VISITOR_PER_HOUR) return HOUR_LIMIT;

  v.n++;
  today.n++;
  visitors.set(key, v);
  return null;
}

// Visitor counters are useless once their hour has passed; each shopping run clears the old ones.
// It never stops the run that called it.
export async function forgetOldRuns(now = Date.now()) {
  if (!sql) return;
  try {
    await sql`DELETE FROM run_counts WHERE started_at <= ${new Date(now - DAY).toISOString()}`;
  } catch (err) {
    console.error(`[guard] couldn't clear old run counts: ${(err as Error).message}`);
  }
}

export function resetGuard() {
  visitors.clear();
  today = { start: 0, n: 0 };
}
