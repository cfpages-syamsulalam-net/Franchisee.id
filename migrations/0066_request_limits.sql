-- Daily counters for the server addresses (functions/_request-limits.js). WITHOUT ROWID keeps one
-- table entry per counter, so counting a call writes one row. 0064 and 0065 are reserved.
CREATE TABLE IF NOT EXISTS request_limits (
  day TEXT NOT NULL,
  bucket TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bucket)
) WITHOUT ROWID;

-- The page build checks for an owner-entered location once per stored location; this lets it look
-- at one listing's rows instead of every owner-entered row.
CREATE INDEX IF NOT EXISTS idx_franchise_locations_franchise_source
  ON franchise_locations(franchise_id, source_field);
