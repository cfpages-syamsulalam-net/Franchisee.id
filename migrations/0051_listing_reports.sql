-- Part 2a: visitor reports and admin moderation holds. Additive only.

CREATE TABLE IF NOT EXISTS listing_reports (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES network_sites(id),
  franchise_id TEXT NOT NULL REFERENCES franchises(id),
  publication_id TEXT NOT NULL REFERENCES franchise_site_publications(id),
  reason TEXT NOT NULL CHECK (reason IN ('merek_tanpa_izin', 'informasi_menyesatkan', 'lainnya')),
  detail TEXT NOT NULL CHECK (length(detail) > 0 AND length(detail) <= 1000),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  handled_at TEXT,
  handled_by TEXT REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_listing_reports_queue
  ON listing_reports(site_id, handled_at, created_at, id);

CREATE INDEX IF NOT EXISTS idx_listing_reports_publication_created
  ON listing_reports(publication_id, created_at);

CREATE TABLE IF NOT EXISTS listing_moderation_holds (
  publication_id TEXT PRIMARY KEY REFERENCES franchise_site_publications(id),
  site_id TEXT NOT NULL REFERENCES network_sites(id),
  franchise_id TEXT NOT NULL REFERENCES franchises(id),
  report_id TEXT REFERENCES listing_reports(id),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by TEXT NOT NULL REFERENCES users(id),
  cleared_at TEXT,
  cleared_by TEXT REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_listing_moderation_holds_site
  ON listing_moderation_holds(site_id, franchise_id);

CREATE TRIGGER IF NOT EXISTS guard_moderation_hold_clear
BEFORE UPDATE OF cleared_at ON listing_moderation_holds
WHEN OLD.cleared_at IS NULL AND NEW.cleared_at IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NEW.cleared_by IS NULL THEN RAISE(ABORT, 'moderation_hold_clear_requires_admin')
  END;
END;

CREATE TRIGGER IF NOT EXISTS guard_moderation_hold_delete
BEFORE DELETE ON listing_moderation_holds
BEGIN
  SELECT RAISE(ABORT, 'moderation_hold_delete_forbidden');
END;
