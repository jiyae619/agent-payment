// Where the shared state lives (lib/db.ts), and which memory an approval was made under. Kept apart from
// the database itself because the /verify page's browser code imports the seals, which need this.

import { randomBytes } from "node:crypto";

// On Netlify's functions a missing database is a setup mistake: lib/db.ts then throws, rather than
// quietly counting runs in memory that no other copy can see.
export const USES_DATABASE = Boolean(process.env.NETLIFY_DB_URL || process.env.AWS_LAMBDA_FUNCTION_NAME);

// In memory, a restart forgets what an approval already paid for, so approvals from before it are
// refused (lib/approval.ts). A database remembers, so any server will do.
export const MEMORY_ID = USES_DATABASE ? "database" : randomBytes(16).toString("hex");
