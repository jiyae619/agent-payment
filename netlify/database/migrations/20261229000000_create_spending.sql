-- What each approval has already paid for (lib/spent.ts), so one approval can't pay for the same
-- item twice or pass its limit over several tries. The approval is stored as a hash, never itself.
CREATE TABLE spending (
  approval TEXT PRIMARY KEY,
  cents INTEGER NOT NULL DEFAULT 0,
  lines INTEGER[] NOT NULL DEFAULT '{}',
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
