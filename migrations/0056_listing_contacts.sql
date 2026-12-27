-- Part 2a round 2: private listing contact snapshot for declared self-submissions.
-- One row per franchise, owner bound, public contact fields only.
-- Additive only.

CREATE TABLE IF NOT EXISTS listing_contacts (
  franchise_id TEXT PRIMARY KEY REFERENCES franchises(id),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  company_name TEXT NULL,
  pic_name TEXT NULL,
  email_contact TEXT NULL,
  country_code TEXT NULL,
  whatsapp TEXT NULL,
  website_url TEXT NULL,
  instagram_url TEXT NULL,
  facebook_url TEXT NULL,
  tiktok_url TEXT NULL,
  youtube_url TEXT NULL,
  linkedin_url TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_listing_contacts_owner
  ON listing_contacts(owner_user_id);
