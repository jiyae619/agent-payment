// The shared state every server copy must agree on: unanswered holds, run counts and webhook events.
// On Netlify, requests land on short-lived copies that share no memory, so these live in Netlify
// Database (tables in netlify/database/migrations/). Without NETLIFY_DB_URL (Render, `npm run dev`)
// `sql` is null and each module keeps its state in memory, which is right for one long-running server.

import { getDatabase } from "@netlify/database";
import { USES_DATABASE } from "./memory.ts";

function connect() {
  if (!USES_DATABASE) return null;
  const db = getDatabase();
  // The database sleeps when idle and drops its connections; unhandled, that would end the process.
  (db.pool as { on(event: "error", listener: (err: Error) => void): unknown }).on("error", (err) =>
    console.error(`[db] idle connection closed: ${err.message}`));
  return db.sql;
}

export const sql = connect();
