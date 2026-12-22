-- Holds waiting for the shopper's answer (lib/pending.ts).
CREATE TABLE pending_holds (
  authorization_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX pending_holds_expires_at ON pending_holds (expires_at);

-- AI runs per visitor per hour, and for the whole demo per day (lib/guard.ts).
-- Visitors are stored as a keyed hash, never as an IP address.
CREATE TABLE run_counts (
  key TEXT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  n INTEGER NOT NULL
);

-- Verified PayPal webhook events, shown on /verify (lib/webhook.ts).
CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  order_id TEXT,
  custom_id TEXT,
  status TEXT,
  amount DOUBLE PRECISION
);
CREATE INDEX webhook_events_order_id ON webhook_events (order_id);
CREATE INDEX webhook_events_custom_id ON webhook_events (custom_id);
