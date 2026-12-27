-- The site build looks up each listing's packages four times. Without this index each lookup read the whole table.
CREATE INDEX IF NOT EXISTS idx_franchise_packages_listing
  ON franchise_packages (franchise_id, is_active, display_order, created_at);
