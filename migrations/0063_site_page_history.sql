-- 0063_site_page_history.sql
-- Persistent inventory of public HTML paths, one JSON array per site.
-- Only relative HTML paths are stored: no listing records or personal data.

CREATE TABLE IF NOT EXISTS site_page_history (
  site_id TEXT PRIMARY KEY REFERENCES network_sites(id) ON DELETE CASCADE,
  paths TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(paths) AND json_type(paths) = 'array'),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (length(CAST(paths AS BLOB)) <= 1048576),
  CHECK (json_array_length(paths) <= 20000)
);

CREATE TRIGGER IF NOT EXISTS site_page_history_strings_insert
BEFORE INSERT ON site_page_history
WHEN EXISTS (SELECT 1 FROM json_each(NEW.paths) WHERE type <> 'text')
BEGIN
  SELECT RAISE(ABORT, 'site_page_history paths must be JSON strings');
END;

CREATE TRIGGER IF NOT EXISTS site_page_history_strings_update
BEFORE UPDATE OF paths ON site_page_history
WHEN EXISTS (SELECT 1 FROM json_each(NEW.paths) WHERE type <> 'text')
BEGIN
  SELECT RAISE(ABORT, 'site_page_history paths must be JSON strings');
END;
