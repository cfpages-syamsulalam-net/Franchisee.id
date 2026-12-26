CREATE TABLE account_erasure_consents (
  id                          TEXT PRIMARY KEY,
  user_id                     TEXT REFERENCES users(id) ON DELETE SET NULL,
  email_hash                  TEXT,
  signer_full_name            TEXT NOT NULL,
  signature_format            TEXT NOT NULL DEFAULT 'path/v1'
                              CHECK (signature_format IN ('path/v1', 'image/webp', 'image/png')),
  signature_payload           TEXT NOT NULL,
  signature_point_count       INTEGER,
  contract_version            TEXT NOT NULL,
  acknowledgement_version     TEXT NOT NULL,
  membership_status_at_signing TEXT,
  membership_effective_at     TEXT,
  signed_at                   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE asset_cleanup_outbox (
  id            TEXT PRIMARY KEY,
  r2_bucket     TEXT,
  r2_key        TEXT NOT NULL,
  reason        TEXT NOT NULL DEFAULT 'account_erasure',
  user_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  franchise_id  TEXT,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'failed_retryable', 'done')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at  TEXT
);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  source_site_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL
);

CREATE TABLE d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE email_role_grants (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('franchisee', 'franchisor', 'admin', 'staff')),
  scope_type TEXT NOT NULL DEFAULT 'network' CHECK (scope_type IN ('network', 'site')),
  scope_id TEXT NOT NULL DEFAULT 'network',
  site_id TEXT,
  granted_by_user_id TEXT,
  note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  applied_user_id TEXT,
  applied_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (granted_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (applied_user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (email_normalized, role, scope_type, scope_id)
);

CREATE TABLE franchise_asset_knowledge (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  extraction_method TEXT NOT NULL,
  extraction_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (extraction_status IN ('pending', 'extracted', 'needs_ocr', 'failed')),
  source_text TEXT,
  structured_data TEXT,
  page_count INTEGER,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, source_text_r2_bucket TEXT, source_text_r2_key TEXT, source_text_preview TEXT, source_text_length INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (asset_id) REFERENCES franchise_assets(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  UNIQUE (asset_id)
);

CREATE TABLE franchise_assets (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  uploaded_by_user_id TEXT,
  asset_type TEXT NOT NULL CHECK (asset_type IN ('logo', 'cover', 'gallery', 'video', 'proposal', 'document', 'other')),
  r2_bucket TEXT,
  r2_key TEXT,
  public_url TEXT,
  legacy_url TEXT,
  mime_type TEXT,
  file_size_bytes INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_review', 'rejected', 'deleted')),
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (uploaded_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE franchise_claims (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  claimant_user_id TEXT,
  franchisor_profile_id TEXT,
  source_site_id TEXT,
  unclaimed_legacy_row_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  evidence_text TEXT,
  review_notes TEXT,
  reviewed_by_user_id TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (claimant_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (franchisor_profile_id) REFERENCES franchisor_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL,
  FOREIGN KEY (reviewed_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE franchise_contacts (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  source_site_id TEXT NOT NULL DEFAULT 'site_franchisee_id',
  contact_type TEXT NOT NULL
    CHECK (contact_type IN ('phone', 'whatsapp', 'email', 'website', 'address', 'instagram', 'facebook', 'tiktok', 'youtube', 'linkedin')),
  label TEXT,
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  url TEXT,
  source_field TEXT,
  confidence TEXT NOT NULL DEFAULT 'high'
    CHECK (confidence IN ('high', 'medium', 'low')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'invalid', 'archived')),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  UNIQUE (franchise_id, source_site_id, contact_type, normalized_value)
);

CREATE TABLE franchise_leads (
  id TEXT PRIMARY KEY,
  franchise_id TEXT,
  franchisee_user_id TEXT,
  franchisee_profile_id TEXT,
  source_site_id TEXT,
  name TEXT,
  email TEXT,
  country_code TEXT,
  whatsapp TEXT,
  city_origin TEXT,
  budget_range TEXT,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'sent', 'viewed', 'contacted', 'qualified', 'closed', 'spam', 'archived')),
  raw_payload TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE SET NULL,
  FOREIGN KEY (franchisee_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (franchisee_profile_id) REFERENCES franchisee_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL
);

CREATE TABLE franchise_locations (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  location_id TEXT,
  location_text TEXT,
  location_type TEXT NOT NULL DEFAULT 'available_area' CHECK (location_type IN ('head_office', 'outlet', 'available_area', 'origin')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, source_field TEXT, confidence_score REAL NOT NULL DEFAULT 0.8,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (location_id) REFERENCES locations(id) ON DELETE SET NULL
);

CREATE TABLE franchise_packages (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  package_name TEXT,
  package_label TEXT,
  price_idr INTEGER,
  min_capital_idr INTEGER,
  max_capital_idr INTEGER,
  description TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE
);

CREATE TABLE franchise_product_events (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  user_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('listing_view', 'save', 'unsave', 'inquiry', 'claim', 'contact_click')),
  surface TEXT,
  channel TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE franchise_quality_checks (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'site_franchisee_id',
  check_type TEXT NOT NULL
    CHECK (check_type IN ('missing_image', 'missing_contact', 'missing_description', 'missing_category', 'likely_all_caps', 'suspicious_contact', 'stale_listing', 'invalid_url')),
  severity TEXT NOT NULL DEFAULT 'warning'
    CHECK (severity IN ('info', 'warning', 'critical')),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'resolved', 'ignored')),
  message TEXT NOT NULL,
  details_json TEXT,
  reviewer_user_id TEXT,
  reviewer_notes TEXT,
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (reviewer_user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (franchise_id, site_id, check_type)
);

CREATE TABLE franchise_removals (
  id                    TEXT PRIMARY KEY,
  franchise_id          TEXT NOT NULL UNIQUE REFERENCES franchises(id) ON DELETE CASCADE,
  requested_by_user_id  TEXT REFERENCES users(id) ON DELETE SET NULL,
  basis                 TEXT NOT NULL CHECK (basis IN ('owner_verified', 'admin')),
  reason_code           TEXT NOT NULL CHECK (reason_code IN ('no_longer_offering', 'bankrupt', 'seasonal', 'other')),
  note                  TEXT,
  previous_publications TEXT,
  requested_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  effective_at          TEXT,
  revoked_at            TEXT,
  revoked_by_user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoke_note           TEXT
);

CREATE TABLE franchise_saved_opportunities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  source_site_id TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  UNIQUE (user_id, franchise_id, source_site_id)
);

CREATE TABLE franchise_site_publications (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  canonical_url TEXT,
  publication_status TEXT NOT NULL DEFAULT 'draft' CHECK (publication_status IN ('draft', 'published', 'hidden', 'archived')),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  first_published_at TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  UNIQUE (franchise_id, site_id),
  UNIQUE (site_id, slug)
);

CREATE TABLE franchise_submission_reviews (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL UNIQUE REFERENCES franchises(id) ON DELETE CASCADE,
  applicant_user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  review_notes TEXT NOT NULL DEFAULT '',
  reviewed_by_user_id TEXT REFERENCES users(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE franchise_subscriptions (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  plan_code TEXT NOT NULL DEFAULT 'premium_network_yearly',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'cancelled')),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  renewal_status TEXT NOT NULL DEFAULT 'none' CHECK (renewal_status IN ('none', 'pending', 'renewed', 'cancelled')),
  source_order_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (source_order_id) REFERENCES premium_orders(id) ON DELETE SET NULL
);

CREATE TABLE franchisee_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE,
  source_site_id TEXT,
  name TEXT,
  email TEXT,
  country_code TEXT,
  whatsapp TEXT,
  city_origin TEXT,
  interest_category TEXT,
  budget_range TEXT,
  location_plan TEXT,
  message TEXT,
  legacy_row_id TEXT UNIQUE,
  legacy_timestamp TEXT,
  raw_payload TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL
);

CREATE TABLE franchises (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT,
  franchisor_profile_id TEXT,
  source_site_id TEXT,
  brand_name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  category TEXT,
  subcategory TEXT,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('unclaimed', 'draft', 'pending_review', 'free', 'verified', 'premium', 'suspended', 'archived')),
  verification_tier TEXT NOT NULL DEFAULT 'free' CHECK (verification_tier IN ('unclaimed', 'free', 'verified', 'premium')),
  source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'franchisor_form', 'claim', 'sheet_import', 'csv_import', 'admin_import', 'scrape_import')),
  source_sheet TEXT CHECK (source_sheet IS NULL OR source_sheet IN ('FRANCHISOR', 'FRANCHISEE', 'UNCLAIMED')),
  legacy_row_id TEXT,
  legacy_timestamp TEXT,
  year_established INTEGER,
  city_origin TEXT,
  outlet_type TEXT,
  location_requirement TEXT,
  rent_cost_text TEXT,
  contract_duration_months INTEGER,
  fee_license_idr INTEGER,
  fee_capex_idr INTEGER,
  fee_construction_idr INTEGER,
  total_investment_idr INTEGER,
  min_investment_idr INTEGER,
  max_investment_idr INTEGER,
  estimated_bep_months INTEGER,
  omzet_monthly_idr INTEGER,
  hpp_percent REAL,
  net_profit_percent REAL,
  royalty_percent REAL,
  royalty_basis TEXT CHECK (royalty_basis IS NULL OR royalty_basis IN ('omzet', 'profit', 'fixed', 'none')),
  royalty_period TEXT,
  short_desc TEXT,
  full_desc TEXT,
  support_system TEXT,
  phone TEXT,
  office_address TEXT,
  outlets_location TEXT,
  logo_url TEXT,
  cover_url TEXT,
  gallery_urls TEXT,
  video_url TEXT,
  proposal_url TEXT,
  raw_payload TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, brand_country TEXT, target_market TEXT, min_area_sqm INTEGER, min_staff_count INTEGER, setup_duration_days INTEGER, working_capital_idr INTEGER, additional_cost_notes TEXT, estimated_bep_min_months INTEGER, estimated_bep_max_months INTEGER, omzet_monthly_min_idr INTEGER, omzet_monthly_max_idr INTEGER, net_profit_monthly_min_idr INTEGER, net_profit_monthly_max_idr INTEGER,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (franchisor_profile_id) REFERENCES franchisor_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL,
  UNIQUE (source_sheet, legacy_row_id)
);

CREATE TABLE franchisor_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE,
  source_site_id TEXT,
  company_name TEXT,
  legal_name TEXT,
  pic_name TEXT,
  email_contact TEXT,
  country_code TEXT,
  whatsapp TEXT,
  website_url TEXT,
  instagram_url TEXT,
  nib_number TEXT,
  haki_status TEXT CHECK (haki_status IS NULL OR haki_status IN ('registered', 'process', 'none')),
  haki_number TEXT,
  legacy_row_id TEXT UNIQUE,
  legacy_timestamp TEXT,
  raw_payload TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, facebook_url TEXT, tiktok_url TEXT, youtube_url TEXT, linkedin_url TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL
);

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('csv', 'google_sheet', 'manual', 'api')),
  source_site_id TEXT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  rows_seen INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  rows_updated INTEGER NOT NULL DEFAULT 0,
  rows_skipped INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL
);

CREATE TABLE legacy_source_rows (
  id TEXT PRIMARY KEY,
  import_batch_id TEXT,
  source_sheet TEXT NOT NULL CHECK (source_sheet IN ('FRANCHISOR', 'FRANCHISEE', 'UNCLAIMED')),
  legacy_row_id TEXT,
  normalized_key TEXT NOT NULL,
  target_table TEXT,
  target_id TEXT,
  raw_payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (import_batch_id) REFERENCES import_batches(id) ON DELETE SET NULL,
  UNIQUE (source_sheet, normalized_key)
);

CREATE TABLE listing_edit_suggestions (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'site_franchisee_id',
  suggested_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'auto_approved', 'cancelled')),
  field_name TEXT NOT NULL,
  old_value TEXT,
  suggested_value TEXT,
  reason TEXT,
  reviewed_by_user_id TEXT,
  reviewed_at TEXT,
  review_notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (suggested_by_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (reviewed_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE listing_outreach_events (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'site_franchisee_id',
  staff_user_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp', 'phone', 'email', 'note')),
  contact_label TEXT,
  contact_value TEXT,
  message_template_key TEXT,
  message_text TEXT,
  outcome TEXT NOT NULL DEFAULT 'contacted'
    CHECK (outcome IN ('queued', 'contacted', 'replied', 'claim_started', 'claimed', 'invalid_contact', 'no_response', 'note')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE listing_outreach_statuses (
  id TEXT PRIMARY KEY,
  franchise_id TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'site_franchisee_id',
  status TEXT NOT NULL DEFAULT 'uncontacted'
    CHECK (status IN (
      'uncontacted',
      'saved_contact',
      'contacted',
      'responded',
      'qualified',
      'claim_started',
      'claimed',
      'subscribed',
      'renewal_risk',
      'burned'
    )),
  assigned_staff_user_id TEXT,
  notes TEXT,
  last_contacted_at TEXT,
  last_response_at TEXT,
  last_claimed_at TEXT,
  last_subscribed_at TEXT,
  last_status_changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, next_follow_up_at TEXT, burned_reason TEXT,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (assigned_staff_user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (franchise_id, site_id)
);

CREATE TABLE locations (
  id TEXT PRIMARY KEY,
  country_code TEXT NOT NULL DEFAULT 'ID',
  province TEXT,
  city TEXT NOT NULL,
  district TEXT,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE network_sites (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  site_type TEXT NOT NULL CHECK (site_type IN ('franchisee', 'franchisor', 'directory', 'waralaba', 'admin', 'network')),
  locale TEXT NOT NULL DEFAULT 'id-ID',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE notification_email_queue (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'cancelled')),
  related_entity_type TEXT,
  related_entity_id TEXT,
  last_error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, provider TEXT, provider_message_id TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, locked_at TEXT, body_html TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE ocr_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  provider_key TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('cache_hit', 'succeeded', 'failed', 'quota_exhausted', 'skipped')),
  http_status INTEGER,
  latency_ms INTEGER,
  text_length INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (job_id) REFERENCES ocr_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (provider_key) REFERENCES ocr_provider_configs(provider_key) ON DELETE SET NULL
);

CREATE TABLE "ocr_batch_runs" (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'paused_rate_limit', 'paused_quota', 'completed', 'failed', 'cancelled')),
  target_count INTEGER NOT NULL DEFAULT 100,
  assigned_count INTEGER NOT NULL DEFAULT 0,
  processed_count INTEGER NOT NULL DEFAULT 0,
  succeeded_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  needs_review_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  scheduler_provider_key TEXT,
  scheduler_external_id TEXT,
  last_message TEXT,
  requested_by_user_id TEXT,
  started_at TEXT,
  last_run_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, scheduler_trigger_status TEXT, scheduler_trigger_delay_seconds INTEGER, scheduler_trigger_due_at TEXT, scheduler_last_triggered_at TEXT,
  FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE ocr_content_cache (
  content_hash TEXT PRIMARY KEY,
  source_url TEXT,
  mime_type TEXT,
  text TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  confidence REAL,
  text_length INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, text_r2_bucket TEXT, text_r2_key TEXT, text_preview TEXT,
  FOREIGN KEY (provider_key) REFERENCES ocr_provider_configs(provider_key) ON DELETE RESTRICT
);

CREATE TABLE "ocr_jobs" (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'needs_review', 'no_text', 'failed', 'cancelled')),
  priority INTEGER NOT NULL DEFAULT 100,
  source_url TEXT NOT NULL,
  mime_type TEXT,
  content_hash TEXT,
  provider_key TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  requested_by_user_id TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  batch_id TEXT,
  FOREIGN KEY (asset_id) REFERENCES franchise_assets(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (provider_key) REFERENCES ocr_provider_configs(provider_key) ON DELETE SET NULL,
  FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (asset_id)
);

CREATE TABLE ocr_provider_configs (
  provider_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  provider_type TEXT NOT NULL DEFAULT 'ocr',
  api_key TEXT,
  api_secret TEXT,
  account_id TEXT,
  endpoint_url TEXT,
  region TEXT,
  model TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  is_enabled INTEGER NOT NULL DEFAULT 0 CHECK (is_enabled IN (0, 1)),
  free_quota_limit INTEGER,
  free_quota_period TEXT NOT NULL DEFAULT 'account_specific'
    CHECK (free_quota_period IN ('daily', 'monthly', 'trial', 'compute_daily', 'account_specific')),
  quota_unit TEXT NOT NULL DEFAULT 'requests',
  quota_used INTEGER NOT NULL DEFAULT 0,
  quota_reset_at TEXT,
  trial_ends_at TEXT,
  health_status TEXT NOT NULL DEFAULT 'unconfigured'
    CHECK (health_status IN ('unconfigured', 'ready', 'cooldown', 'exhausted', 'blocked', 'disabled')),
  last_error TEXT,
  last_checked_at TEXT,
  updated_by_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, rate_limit_window_seconds INTEGER, rate_limit_max_requests INTEGER, cooldown_until TEXT,
  FOREIGN KEY (updated_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE ocr_provider_usage_events (
  id TEXT PRIMARY KEY,
  provider_key TEXT NOT NULL,
  job_id TEXT,
  content_hash TEXT,
  units INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'counted'
    CHECK (status IN ('counted', 'refunded', 'ignored')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (provider_key) REFERENCES ocr_provider_configs(provider_key) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES ocr_jobs(id) ON DELETE SET NULL
);

CREATE TABLE ocr_run_leases (
  lease_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT,
  owner_email TEXT,
  owner_label TEXT,
  acquired_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  heartbeat_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE ocr_scheduler_configs (
  provider_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  provider_type TEXT NOT NULL DEFAULT 'scheduler',
  endpoint_url TEXT,
  api_key TEXT,
  api_secret TEXT,
  schedule_external_id TEXT,
  schedule_cron TEXT,
  request_url TEXT,
  request_headers TEXT,
  request_body TEXT,
  is_enabled INTEGER NOT NULL DEFAULT 0,
  health_status TEXT NOT NULL DEFAULT 'unconfigured'
    CHECK (health_status IN ('unconfigured', 'ready', 'warning', 'failed', 'disabled')),
  last_error TEXT,
  last_checked_at TEXT,
  updated_by_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (updated_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE operation_events (
  id TEXT PRIMARY KEY,
  source_site_id TEXT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  route TEXT,
  message TEXT,
  entity_type TEXT,
  entity_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT,
  FOREIGN KEY (source_site_id) REFERENCES network_sites(id) ON DELETE SET NULL
);

CREATE TABLE payment_methods (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  method_type TEXT NOT NULL CHECK (method_type IN ('bank_transfer', 'qris', 'ewallet', 'gateway', 'other')),
  label TEXT NOT NULL,
  account_name TEXT,
  account_number TEXT,
  provider TEXT,
  instructions TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, qris_image_url TEXT, qris_image_alt TEXT);

CREATE TABLE premium_annual_reports (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  period_start_at TEXT NOT NULL,
  period_end_at TEXT NOT NULL,
  listing_views INTEGER NOT NULL DEFAULT 0,
  saves INTEGER NOT NULL DEFAULT 0,
  inquiries INTEGER NOT NULL DEFAULT 0,
  contact_clicks INTEGER NOT NULL DEFAULT 0,
  leads INTEGER NOT NULL DEFAULT 0,
  queued_email_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (subscription_id) REFERENCES franchise_subscriptions(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (queued_email_id) REFERENCES notification_email_queue(id) ON DELETE SET NULL,
  UNIQUE (subscription_id, period_start_at, period_end_at)
);

CREATE TABLE premium_funnel_events (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  franchise_id TEXT,
  order_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'premium_page_view',
    'premium_cta_click',
    'premium_order_created',
    'premium_confirmation_submitted',
    'premium_payment_approved',
    'premium_payment_rejected',
    'premium_activated'
  )),
  surface TEXT,
  channel TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE SET NULL,
  FOREIGN KEY (order_id) REFERENCES premium_orders(id) ON DELETE SET NULL
);

CREATE TABLE premium_grace_notifications (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  grace_day INTEGER NOT NULL,
  queued_email_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (subscription_id) REFERENCES franchise_subscriptions(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (queued_email_id) REFERENCES notification_email_queue(id) ON DELETE SET NULL,
  UNIQUE (subscription_id, grace_day)
);

CREATE TABLE premium_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  franchise_id TEXT,
  order_id TEXT,
  notification_type TEXT NOT NULL CHECK (notification_type IN (
    'payment_submitted',
    'payment_approved',
    'payment_rejected',
    'premium_activated',
    'premium_expiring'
  )),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  action_url TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE SET NULL,
  FOREIGN KEY (order_id) REFERENCES premium_orders(id) ON DELETE SET NULL
);

CREATE TABLE premium_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  plan_code TEXT NOT NULL DEFAULT 'premium_network_yearly',
  base_amount INTEGER NOT NULL DEFAULT 3000000,
  unique_code INTEGER NOT NULL CHECK (unique_code BETWEEN 1 AND 999),
  payable_amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'IDR',
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment', 'confirmation_submitted', 'paid', 'expired', 'cancelled', 'rejected')),
  payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
  payment_provider TEXT NOT NULL DEFAULT 'manual_bca',
  provider_invoice_id TEXT,
  provider_payment_url TEXT,
  expires_at TEXT NOT NULL,
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, discount_amount INTEGER NOT NULL DEFAULT 0, discount_reason TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE
);

CREATE TABLE premium_payment_confirmations (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  payer_name TEXT,
  payer_bank TEXT,
  submitted_amount INTEGER NOT NULL,
  submitted_paid_at TEXT,
  proof_asset_id TEXT,
  notes TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'rejected')),
  reviewed_by_user_id TEXT,
  reviewed_at TEXT,
  review_notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_id) REFERENCES premium_orders(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (proof_asset_id) REFERENCES franchise_assets(id) ON DELETE SET NULL,
  FOREIGN KEY (reviewed_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE premium_settings (
  setting_key TEXT PRIMARY KEY,
  value_text TEXT,
  value_number REAL,
  updated_by_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (updated_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE premium_subscription_reminders (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  franchise_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  reminder_type TEXT NOT NULL CHECK (reminder_type IN ('renewal_30d', 'renewal_14d', 'renewal_7d', 'renewal_1d')),
  queued_email_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (subscription_id) REFERENCES franchise_subscriptions(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (queued_email_id) REFERENCES notification_email_queue(id) ON DELETE SET NULL,
  UNIQUE (subscription_id, reminder_type)
);

CREATE TABLE site_publish_state (
  site_id TEXT PRIMARY KEY,
  publish_mode TEXT NOT NULL DEFAULT 'cloudflare_deploy_hook'
    CHECK (publish_mode IN ('cloudflare_deploy_hook', 'github_direct_deploy')),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  dirty_since TEXT,
  last_change_at TEXT,
  last_publish_triggered_at TEXT,
  last_published_at TEXT,
  pending_count INTEGER NOT NULL DEFAULT 0,
  queued_count INTEGER NOT NULL DEFAULT 0,
  daily_publish_count INTEGER NOT NULL DEFAULT 0,
  daily_publish_date TEXT,
  daily_publish_limit INTEGER NOT NULL DEFAULT 12,
  min_publish_interval_minutes INTEGER NOT NULL DEFAULT 30,
  stale_queued_after_minutes INTEGER NOT NULL DEFAULT 120,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE
);

CREATE TABLE site_rebuild_requests (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  franchise_id TEXT,
  reason TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'deployed', 'failed_retryable', 'cancelled')),
  requested_by_user_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  queued_at TEXT,
  deployed_at TEXT,
  failed_at TEXT,
  error_message TEXT,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE SET NULL,
  FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE staff_auto_approval_rules (
  id TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'site_franchisee_id',
  scope TEXT NOT NULL DEFAULT 'listing_suggestions'
    CHECK (scope IN ('listing_suggestions', 'outreach_notes')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  approved_by_user_id TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (staff_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (approved_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (staff_user_id, site_id, scope)
);

CREATE TABLE staff_google_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'google_contacts',
  google_sub TEXT,
  google_email TEXT,
  access_token_encrypted TEXT NOT NULL,
  refresh_token_encrypted TEXT,
  granted_scopes TEXT,
  token_type TEXT,
  expires_at TEXT,
  connected_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT,
  last_error TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE staff_google_oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  clerk_user_id TEXT NOT NULL,
  return_path TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  consumed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE subscription_plans (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  price_idr INTEGER,
  billing_period TEXT NOT NULL DEFAULT 'one_time' CHECK (billing_period IN ('one_time', 'monthly', 'quarterly', 'yearly')),
  includes_all_network_sites INTEGER NOT NULL DEFAULT 0 CHECK (includes_all_network_sites IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE subscription_site_entitlements (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  entitlement_type TEXT NOT NULL DEFAULT 'publication' CHECK (entitlement_type IN ('publication', 'featured', 'lead_delivery', 'analytics')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'expired')),
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  UNIQUE (subscription_id, site_id, entitlement_type)
);

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  plan_id TEXT,
  franchise_id TEXT,
  owner_user_id TEXT,
  franchisor_profile_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'past_due', 'cancelled', 'expired', 'refunded')),
  payment_provider TEXT,
  payment_reference TEXT,
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (plan_id) REFERENCES subscription_plans(id) ON DELETE SET NULL,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE SET NULL,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (franchisor_profile_id) REFERENCES franchisor_profiles(id) ON DELETE SET NULL
);

CREATE TABLE user_blocks (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT,
  email_hash              TEXT NOT NULL,
  hash_algorithm          TEXT NOT NULL DEFAULT 'sha256+salt-v1',
  reason                  TEXT,
  request_source          TEXT CHECK (request_source IS NULL OR request_source IN ('self_service', 'admin')),
  acknowledged_at         TEXT NOT NULL,
  acknowledgement_version TEXT NOT NULL,
  blocked_at              TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at              TEXT,
  revoked_by_user_id      TEXT,
  revoke_note             TEXT,
  UNIQUE (email_hash)
);

CREATE TABLE user_identities (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  provider       TEXT NOT NULL DEFAULT 'clerk',
  app_key        TEXT NOT NULL,
  clerk_user_id  TEXT NOT NULL,
  email_at_link  TEXT,
  link_basis     TEXT NOT NULL CHECK (link_basis IN ('first_identity', 'verified_email', 'admin_grant')),
  verified_email INTEGER NOT NULL DEFAULT 0 CHECK (verified_email IN (0, 1)),
  linked_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at   TEXT,
  revoked_at     TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (provider, clerk_user_id)
);

CREATE TABLE user_membership_events (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('free', 'premium')),
  reason              TEXT,
  source_site_id      TEXT,
  effective_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  recorded_by_user_id TEXT,
  recorded_at         TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE user_roles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('franchisee', 'franchisor', 'admin', 'staff')),
  scope_type TEXT NOT NULL DEFAULT 'network' CHECK (scope_type IN ('network', 'site')),
  scope_id TEXT NOT NULL DEFAULT 'network',
  site_id TEXT,
  assigned_by_user_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (site_id) REFERENCES network_sites(id) ON DELETE CASCADE,
  FOREIGN KEY (assigned_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (user_id, role, scope_type, scope_id)
);

CREATE TABLE user_status_events (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active', 'pending', 'suspended', 'blocked')),
  reason        TEXT,
  actor_user_id TEXT,
  effective_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  recorded_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  clerk_user_id TEXT NOT NULL UNIQUE,
  primary_email TEXT,
  display_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'suspended', 'deleted')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_account_erasure_consents_email
  ON account_erasure_consents (email_hash);

CREATE INDEX idx_account_erasure_consents_user
  ON account_erasure_consents (user_id);

CREATE UNIQUE INDEX idx_asset_cleanup_outbox_open_key
  ON asset_cleanup_outbox (r2_bucket, r2_key)
  WHERE status IN ('pending', 'failed_retryable');

CREATE INDEX idx_asset_cleanup_outbox_status
  ON asset_cleanup_outbox (status, created_at);

CREATE INDEX idx_audit_events_created_at ON audit_events(created_at);

CREATE INDEX idx_audit_events_entity ON audit_events(entity_type, entity_id);

CREATE INDEX idx_email_role_grants_applied_user ON email_role_grants(applied_user_id);

CREATE INDEX idx_email_role_grants_email ON email_role_grants(email_normalized, is_active);

CREATE INDEX idx_franchise_asset_knowledge_listing
  ON franchise_asset_knowledge(franchise_id, extraction_status, created_at DESC);

CREATE INDEX idx_franchise_asset_knowledge_text_r2
  ON franchise_asset_knowledge(source_text_r2_key);

CREATE INDEX idx_franchise_assets_franchise_type ON franchise_assets(franchise_id, asset_type);

CREATE INDEX idx_franchise_claims_status ON franchise_claims(status);

CREATE INDEX idx_franchise_contacts_franchise
  ON franchise_contacts(franchise_id, source_site_id, status, contact_type);

CREATE INDEX idx_franchise_contacts_type
  ON franchise_contacts(source_site_id, contact_type, status);

CREATE INDEX idx_franchise_leads_franchise_status ON franchise_leads(franchise_id, status);

CREATE INDEX idx_franchise_leads_source_site ON franchise_leads(source_site_id);

CREATE INDEX idx_franchise_locations_franchise ON franchise_locations(franchise_id);

CREATE INDEX idx_franchise_locations_location ON franchise_locations(location_id);

CREATE INDEX idx_franchise_locations_source_field ON franchise_locations(source_field);

CREATE INDEX idx_franchise_locations_type ON franchise_locations(location_type);

CREATE INDEX idx_franchise_quality_checks_franchise
  ON franchise_quality_checks(franchise_id, site_id, status);

CREATE INDEX idx_franchise_quality_checks_site_status
  ON franchise_quality_checks(site_id, status, severity, last_seen_at DESC);

CREATE INDEX idx_franchise_removals_active
  ON franchise_removals(franchise_id) WHERE revoked_at IS NULL;

CREATE INDEX idx_franchise_site_publications_site_status ON franchise_site_publications(site_id, publication_status);

CREATE INDEX idx_franchise_submission_reviews_status
  ON franchise_submission_reviews(status, created_at DESC);

CREATE INDEX idx_franchise_subscriptions_franchise_status
  ON franchise_subscriptions(franchise_id, status, ends_at);

CREATE UNIQUE INDEX idx_franchise_subscriptions_source_order
  ON franchise_subscriptions(source_order_id)
  WHERE source_order_id IS NOT NULL;

CREATE INDEX idx_franchise_subscriptions_user_status
  ON franchise_subscriptions(user_id, status, ends_at);

CREATE INDEX idx_franchisee_profiles_user_id ON franchisee_profiles(user_id);

CREATE INDEX idx_franchises_brand_country ON franchises(brand_country);

CREATE INDEX idx_franchises_brand_match
  ON franchises(LOWER(TRIM(brand_name)));

CREATE INDEX idx_franchises_brand_name ON franchises(brand_name);

CREATE INDEX idx_franchises_category ON franchises(category);

CREATE INDEX idx_franchises_franchisor_profile_id ON franchises(franchisor_profile_id);

CREATE INDEX idx_franchises_owner_user_id ON franchises(owner_user_id);

CREATE INDEX idx_franchises_status_tier ON franchises(status, verification_tier);

CREATE INDEX idx_franchisor_profiles_user_id ON franchisor_profiles(user_id);

CREATE INDEX idx_legacy_source_rows_target ON legacy_source_rows(target_table, target_id);

CREATE INDEX idx_listing_edit_suggestions_franchise
  ON listing_edit_suggestions(franchise_id, status, created_at DESC);

CREATE INDEX idx_listing_edit_suggestions_status
  ON listing_edit_suggestions(site_id, status, created_at DESC);

CREATE INDEX idx_listing_outreach_events_franchise
  ON listing_outreach_events(franchise_id, created_at DESC);

CREATE INDEX idx_listing_outreach_events_staff
  ON listing_outreach_events(staff_user_id, created_at DESC);

CREATE INDEX idx_listing_outreach_statuses_follow_up
  ON listing_outreach_statuses(site_id, next_follow_up_at, status);

CREATE INDEX idx_listing_outreach_statuses_site_status
  ON listing_outreach_statuses(site_id, status, updated_at DESC);

CREATE INDEX idx_listing_outreach_statuses_staff
  ON listing_outreach_statuses(assigned_staff_user_id, updated_at DESC);

CREATE INDEX idx_locations_slug ON locations(slug);

CREATE INDEX idx_notification_email_queue_due
  ON notification_email_queue(status, next_attempt_at, created_at);

CREATE INDEX idx_notification_email_queue_related
  ON notification_email_queue(related_entity_type, related_entity_id);

CREATE INDEX idx_notification_email_queue_status_created
  ON notification_email_queue(status, created_at);

CREATE INDEX idx_notification_email_queue_user_created
  ON notification_email_queue(user_id, created_at);

CREATE INDEX idx_ocr_attempts_job
  ON ocr_attempts(job_id, created_at DESC);

CREATE INDEX idx_ocr_batch_runs_scheduler_due
  ON ocr_batch_runs(scheduler_trigger_status, scheduler_trigger_due_at);

CREATE INDEX idx_ocr_batch_runs_status_created
  ON ocr_batch_runs(status, created_at DESC);

CREATE INDEX idx_ocr_content_cache_text_r2
  ON ocr_content_cache(text_r2_key);

CREATE INDEX idx_ocr_jobs_batch_status
  ON ocr_jobs(batch_id, status, updated_at);

CREATE INDEX idx_ocr_jobs_franchise
  ON ocr_jobs(franchise_id, status, created_at DESC);

CREATE INDEX idx_ocr_jobs_status_priority
  ON ocr_jobs(status, priority, created_at);

CREATE INDEX idx_ocr_provider_cooldown
  ON ocr_provider_configs(is_enabled, health_status, cooldown_until);

CREATE INDEX idx_ocr_provider_rotation
  ON ocr_provider_configs(is_enabled, priority, health_status);

CREATE INDEX idx_ocr_provider_usage_events_provider
  ON ocr_provider_usage_events(provider_key, created_at DESC);

CREATE INDEX idx_ocr_run_leases_expires
  ON ocr_run_leases(expires_at);

CREATE INDEX idx_operation_events_created_at
ON operation_events(created_at);

CREATE INDEX idx_operation_events_site_created
  ON operation_events(source_site_id, created_at);

CREATE INDEX idx_operation_events_type_status
  ON operation_events(event_type, status, severity);

CREATE UNIQUE INDEX idx_pending_new_brand_name
ON franchises(LOWER(TRIM(brand_name)))
WHERE source_sheet = 'FRANCHISOR' AND status = 'pending_review';

CREATE INDEX idx_premium_annual_reports_franchise
  ON premium_annual_reports(franchise_id, created_at);

CREATE INDEX idx_premium_confirmations_order
  ON premium_payment_confirmations(order_id);

CREATE INDEX idx_premium_confirmations_status_created
  ON premium_payment_confirmations(review_status, created_at);

CREATE INDEX idx_premium_funnel_events_franchise_created
  ON premium_funnel_events(franchise_id, created_at);

CREATE INDEX idx_premium_funnel_events_type_created
  ON premium_funnel_events(event_type, created_at);

CREATE INDEX idx_premium_grace_notifications_franchise
  ON premium_grace_notifications(franchise_id, created_at);

CREATE INDEX idx_premium_notifications_unread
  ON premium_notifications(user_id, read_at, created_at);

CREATE INDEX idx_premium_notifications_user_created
  ON premium_notifications(user_id, created_at);

CREATE INDEX idx_premium_orders_franchise_status
  ON premium_orders(franchise_id, status, expires_at);

CREATE UNIQUE INDEX idx_premium_orders_one_active_pending
  ON premium_orders(franchise_id, user_id, plan_code)
  WHERE status IN ('pending_payment', 'confirmation_submitted');

CREATE INDEX idx_premium_orders_unique_active
  ON premium_orders(payable_amount, status, expires_at);

CREATE INDEX idx_premium_orders_user_status
  ON premium_orders(user_id, status, created_at);

CREATE INDEX idx_premium_subscription_reminders_franchise
  ON premium_subscription_reminders(franchise_id, created_at);

CREATE INDEX idx_product_events_franchise_type_created
  ON franchise_product_events(franchise_id, event_type, created_at);

CREATE INDEX idx_product_events_site_created
  ON franchise_product_events(site_id, created_at);

CREATE INDEX idx_saved_opportunities_franchise
  ON franchise_saved_opportunities(franchise_id);

CREATE INDEX idx_saved_opportunities_user_created
  ON franchise_saved_opportunities(user_id, created_at DESC);

CREATE INDEX idx_site_rebuild_requests_franchise
  ON site_rebuild_requests(franchise_id, status);

CREATE INDEX idx_site_rebuild_requests_site_status
  ON site_rebuild_requests(site_id, status, created_at);

CREATE UNIQUE INDEX idx_staff_google_connections_user_provider
  ON staff_google_connections(user_id, provider);

CREATE INDEX idx_staff_google_oauth_states_expires
  ON staff_google_oauth_states(expires_at);

CREATE INDEX idx_staff_google_oauth_states_user
  ON staff_google_oauth_states(user_id, created_at);

CREATE INDEX idx_subscription_entitlements_site ON subscription_site_entitlements(site_id, status);

CREATE INDEX idx_subscriptions_franchise_status ON subscriptions(franchise_id, status);

CREATE INDEX idx_user_blocks_active
  ON user_blocks(email_hash) WHERE revoked_at IS NULL;

CREATE INDEX idx_user_blocks_user
  ON user_blocks(user_id);

CREATE INDEX idx_user_identities_lookup
  ON user_identities(clerk_user_id, provider);

CREATE INDEX idx_user_identities_user
  ON user_identities(user_id, provider);

CREATE INDEX idx_user_membership_events_current
  ON user_membership_events(user_id, effective_at DESC, recorded_at DESC);

CREATE INDEX idx_user_roles_role_scope ON user_roles(role, scope_type, scope_id);

CREATE INDEX idx_user_roles_user_id ON user_roles(user_id);

CREATE INDEX idx_user_status_events_current
  ON user_status_events(user_id, effective_at DESC, recorded_at DESC);

CREATE UNIQUE INDEX idx_users_primary_email_unique
  ON users(lower(TRIM(primary_email)))
  WHERE primary_email IS NOT NULL AND TRIM(primary_email) <> '';

CREATE UNIQUE INDEX unique_pending_owner_review ON listing_edit_suggestions (franchise_id, suggested_by_user_id, field_name) WHERE status = 'pending' AND reason = 'Perubahan pemilik setelah listing diterbitkan';

CREATE TRIGGER guard_franchise_claim_approval
BEFORE UPDATE OF status ON franchise_claims
WHEN NEW.status = 'approved' AND OLD.status <> 'approved'
BEGIN
  SELECT RAISE(ABORT, 'claim_target_not_unclaimed')
  WHERE OLD.status <> 'pending' OR NOT EXISTS (
    SELECT 1 FROM franchises
    WHERE id = NEW.franchise_id AND owner_user_id IS NULL
      AND status = 'unclaimed' AND source_sheet = 'UNCLAIMED'
  );
END;

CREATE TRIGGER guard_franchise_claim_pending
BEFORE INSERT ON franchise_claims
WHEN NEW.status = 'pending'
BEGIN
  SELECT RAISE(ABORT, 'claim_already_pending')
  WHERE EXISTS (
    SELECT 1 FROM franchise_claims
    WHERE franchise_id = NEW.franchise_id AND status = 'pending'
  );
  SELECT RAISE(ABORT, 'claim_target_not_unclaimed')
  WHERE NOT EXISTS (
    SELECT 1 FROM franchises
    WHERE id = NEW.franchise_id AND owner_user_id IS NULL
      AND status = 'unclaimed' AND source_sheet = 'UNCLAIMED'
  );
END;

CREATE TRIGGER guard_franchise_claim_single_review
BEFORE UPDATE OF status ON franchise_claims
WHEN OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'claim_already_reviewed');
END;

CREATE TRIGGER guard_new_brand_review_decision
BEFORE UPDATE OF status ON franchise_submission_reviews
BEGIN
  SELECT RAISE(ABORT, 'new_brand_already_reviewed') WHERE OLD.status <> 'pending';
  SELECT RAISE(ABORT, 'new_brand_invalid_decision') WHERE NEW.status NOT IN ('approved', 'rejected');
  SELECT RAISE(ABORT, 'new_brand_evidence_required')
    WHERE TRIM(COALESCE(NEW.review_notes, '')) = '' OR NEW.reviewed_by_user_id IS NULL;
  SELECT RAISE(ABORT, 'new_brand_not_pending') WHERE NOT EXISTS (
    SELECT 1 FROM franchises WHERE id = NEW.franchise_id
      AND source_sheet = 'FRANCHISOR' AND status = 'pending_review' AND owner_user_id IS NULL
  );
END;

CREATE TRIGGER guard_new_brand_review_insert
BEFORE INSERT ON franchise_submission_reviews
BEGIN
  SELECT RAISE(ABORT, 'new_brand_not_pending')
  WHERE NEW.status <> 'pending' OR NOT EXISTS (
    SELECT 1 FROM franchises WHERE id = NEW.franchise_id
      AND source_sheet = 'FRANCHISOR' AND status = 'pending_review' AND owner_user_id IS NULL
  );
END;

CREATE TRIGGER guard_owner_edit_review_decision
BEFORE UPDATE OF status ON listing_edit_suggestions
WHEN NEW.status IN ('approved', 'rejected')
BEGIN
  SELECT RAISE(ABORT, 'owner_edit_already_reviewed') WHERE OLD.status <> 'pending';
  SELECT RAISE(ABORT, 'owner_edit_target_changed')
    WHERE NEW.status = 'approved' AND OLD.reason = 'Perubahan pemilik setelah listing diterbitkan'
      AND NOT EXISTS (
        SELECT 1 FROM franchises f
        WHERE f.id = OLD.franchise_id AND f.owner_user_id = OLD.suggested_by_user_id
      );  SELECT RAISE(ABORT, 'owner_edit_review_notes_required')
    WHERE OLD.field_name = 'franchisor_profile'
      AND TRIM(COALESCE(NEW.review_notes, '')) = '';
END;

CREATE TRIGGER guard_unreviewed_brand_owner
BEFORE UPDATE OF owner_user_id, status ON franchises
WHEN EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = NEW.id AND r.status <> 'approved')
  AND (NEW.owner_user_id IS NOT NULL OR NEW.status IN ('free', 'verified', 'premium'))
BEGIN
  SELECT RAISE(ABORT, 'new_brand_review_required');
END;

CREATE TRIGGER guard_unreviewed_brand_publication_insert
BEFORE INSERT ON franchise_site_publications
WHEN NEW.publication_status = 'published'
  AND EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = NEW.franchise_id AND r.status <> 'approved')
BEGIN
  SELECT RAISE(ABORT, 'new_brand_review_required');
END;

CREATE TRIGGER guard_unreviewed_brand_publication_update
BEFORE UPDATE OF publication_status ON franchise_site_publications
WHEN NEW.publication_status = 'published'
  AND EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = NEW.franchise_id AND r.status <> 'approved')
BEGIN
  SELECT RAISE(ABORT, 'new_brand_review_required');
END;

CREATE TRIGGER operation_events_retention
AFTER INSERT ON operation_events
BEGIN
  DELETE FROM operation_events WHERE rowid IN (
    SELECT rowid FROM operation_events
    WHERE created_at < datetime('now', '-30 day')
    ORDER BY created_at LIMIT 100
  );
END;

