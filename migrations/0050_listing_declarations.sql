-- Part 2a: durable declaration evidence for self-published listings, plus the
-- local hold table for applications that waited in the old review queue.
-- Additive only. No trigger here rejects a status change on a shared table.

CREATE TABLE IF NOT EXISTS listing_declarations (
  attempt_id TEXT PRIMARY KEY REFERENCES franchisor_submission_attempts(id),
  franchise_id TEXT NOT NULL UNIQUE REFERENCES franchises(id),
  site_id TEXT NOT NULL REFERENCES network_sites(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  authority INTEGER NOT NULL CHECK (authority = 1),
  truth INTEGER NOT NULL CHECK (truth = 1),
  wording_version TEXT NOT NULL,
  declared_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  stpw_number TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_listing_declarations_user_declared
  ON listing_declarations(user_id, declared_at);

CREATE TABLE IF NOT EXISTS legacy_declaration_holds (
  franchise_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL UNIQUE,
  site_id TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_legacy_declaration_holds_site
  ON legacy_declaration_holds(site_id, franchise_id);
