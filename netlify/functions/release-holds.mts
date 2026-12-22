// Every 30 minutes on the published Netlify site: release holds whose "asks you first" question went
// unanswered, and clear old run counters. Shopping requests also release holds as they start
// (lib/hold.ts); this covers the hours when nobody visits. Not more often, because each run wakes
// the database, and an awake database uses credits.

import { forgetOldRuns } from "../../lib/guard.ts";
import { releaseExpiredHolds } from "../../lib/hold.ts";

export default async function releaseHoldsJob() {
  await releaseExpiredHolds();
  await forgetOldRuns();
}

export const config = { schedule: "*/30 * * * *" };
