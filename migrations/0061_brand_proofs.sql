-- Part 2b: Brand ownership proof decision storage, private file outbox,
-- challenge replay protection, policy control, registration blocks,
-- material generation tracking, and free-plan quota buckets.
-- Additive only. Does not alter shared status enums, claim/review guards,
-- publication eligibility, or sibling site rows.

CREATE TABLE IF NOT EXISTS brand_proof_control (
  control_key TEXT PRIMARY KEY CHECK (control_key = 'site_franchisee_id'),
  active_policy_version TEXT,
  activation_version INTEGER NOT NULL DEFAULT 0 CHECK (activation_version >= 0),
  auto_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_enabled IN (0, 1)),
  hides_enabled INTEGER NOT NULL DEFAULT 0 CHECK (hides_enabled IN (0, 1)),
  suspended_policy_versions_json TEXT NOT NULL DEFAULT '[]',
  max_build_refresh_window_hours INTEGER NOT NULL DEFAULT 24 CHECK (max_build_refresh_window_hours >= 1 AND max_build_refresh_window_hours <= 168),
  -- New proof work (start, applicant upload) is accepted only while shared free-plan headroom has been
  -- checked and recorded here. NULL or past = unknown capacity = no new work.
  capacity_confirmed_until TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by_user_id TEXT REFERENCES users(id)
);

INSERT OR IGNORE INTO brand_proof_control (
  control_key, active_policy_version, activation_version, auto_enabled, hides_enabled,
  suspended_policy_versions_json, max_build_refresh_window_hours
) VALUES ('site_franchisee_id', NULL, 0, 0, 0, '[]', 24);

CREATE TABLE IF NOT EXISTS brand_proof_policies (
  policy_version TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  template_version TEXT NOT NULL,
  wording_version TEXT NOT NULL,
  field_map_version TEXT NOT NULL,
  verifier_route TEXT NOT NULL CHECK (verifier_route IN ('actions_pyhanko', 'pages', 'actions_fallback', 'disabled')),
  verifier_version TEXT NOT NULL,
  signer_pins_json TEXT NOT NULL,
  provider_policy_json TEXT NOT NULL,
  is_test_policy INTEGER NOT NULL DEFAULT 0 CHECK (is_test_policy IN (0, 1)),
  suspended_at TEXT,
  suspended_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by_user_id TEXT REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS brand_proof_generations (
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  publication_id TEXT NOT NULL REFERENCES franchise_site_publications(id),
  franchise_id TEXT NOT NULL REFERENCES franchises(id),
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (site_id, publication_id)
);

CREATE INDEX IF NOT EXISTS idx_brand_proof_generations_franchise
  ON brand_proof_generations(franchise_id, site_id);

CREATE TABLE IF NOT EXISTS brand_proofs (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('badge', 'takedown')),
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  publication_id TEXT NOT NULL REFERENCES franchise_site_publications(id),
  franchise_id TEXT NOT NULL REFERENCES franchises(id),
  requester_user_id TEXT NOT NULL REFERENCES users(id),
  requester_identity_id TEXT,
  target_owner_user_id TEXT,
  target_slug TEXT NOT NULL,
  material_generation INTEGER NOT NULL CHECK (material_generation >= 1),
  snapshot_digest TEXT NOT NULL,
  grant_type TEXT NOT NULL CHECK (grant_type IN ('owner', 'licensee', 'takedown_owner')),
  state TEXT NOT NULL CHECK (state IN (
    'started',
    'certificate_check',
    'awaiting_signature',
    'letter_check',
    'granted',
    'hidden',
    'unverified',
    'cancelled',
    'superseded',
    'expired',
    'withdrawn',
    'invalidated',
    'erased'
  )),
  reason_code TEXT,
  challenge_hash TEXT,
  statement_digest TEXT,
  base_pdf_sha256 TEXT,
  certificate_sha256 TEXT,
  signed_letter_sha256 TEXT,
  challenge_expires_at TEXT,
  upload_deadline_at TEXT,
  policy_version TEXT REFERENCES brand_proof_policies(policy_version),
  activation_version INTEGER NOT NULL DEFAULT 0 CHECK (activation_version >= 0),
  lease_token TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  next_eligible_at TEXT,
  operation_token TEXT,
  infra_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (infra_retry_count >= 0),
  signing_time_untrusted TEXT,
  attestation_id TEXT,
  attestation_version TEXT,
  stage1_operation_id TEXT,
  stage1_fingerprint TEXT,
  stage2_operation_id TEXT,
  stage2_fingerprint TEXT,
  -- Canonical registration (populated only after verified certificate check)
  jurisdiction TEXT CHECK (jurisdiction IS NULL OR jurisdiction = 'ID'),
  registration_number TEXT,
  registration_canonical TEXT,
  -- Public-safe validated certificate fields (never address, never raw PDF)
  cert_brand_name TEXT,
  cert_class TEXT,
  cert_goods_services TEXT,
  holder_display_name TEXT,
  protection_start TEXT,
  protection_end TEXT,
  -- Authorization scope fields
  permission_end TEXT,
  -- Single exclusive UTC end timestamp (earliest of mark protection end and permission end)
  effective_end_at TEXT,
  grantee_account_ref TEXT,
  permitted_operation TEXT,
  territory TEXT,
  -- Minimal private verification summary (purged after 30 days when superseded/terminal)
  private_summary_json TEXT,
  summary_purge_due_at TEXT,
  -- Form-submitted expectations for comparison (never public)
  claimed_registration_number TEXT,
  claimed_class TEXT,
  -- Decision / withdrawal metadata
  decision_at TEXT,
  actor_user_id TEXT REFERENCES users(id),
  withdrawal_reason TEXT,
  withdrawn_at TEXT,
  withdrawn_by_user_id TEXT REFERENCES users(id),
  report_id TEXT REFERENCES listing_reports(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One open revision per requester, target publication, and purpose.
CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_proofs_open_revision
  ON brand_proofs(site_id, publication_id, requester_user_id, purpose)
  WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check');

-- One active badge per publication.
CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_proofs_active_badge_pub
  ON brand_proofs(site_id, publication_id)
  WHERE purpose = 'badge' AND state = 'granted';

-- One active badge per canonical Indonesian registration across accounts.
-- Complaints (purpose = 'takedown') cannot reserve a mark.
CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_proofs_active_badge_reg
  ON brand_proofs(jurisdiction, registration_canonical)
  WHERE purpose = 'badge' AND state = 'granted' AND registration_canonical IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_brand_proofs_requester_history
  ON brand_proofs(requester_user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_brand_proofs_due_expiry
  ON brand_proofs(effective_end_at, id)
  WHERE purpose = 'badge' AND state = 'granted' AND effective_end_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_brand_proofs_lease_queue
  ON brand_proofs(next_eligible_at, id)
  WHERE state IN ('certificate_check', 'letter_check');

CREATE INDEX IF NOT EXISTS idx_brand_proofs_due_timeout
  ON brand_proofs(upload_deadline_at, id)
  WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')
    AND upload_deadline_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_pub
  ON brand_proofs(site_id, publication_id, purpose, state);

-- Invalidation triggers look up only open or granted revisions, never retired history. A query can use these
-- partial indexes only if it repeats the exact state list.
CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_franchise
  ON brand_proofs(site_id, franchise_id, state, purpose)
  WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');

CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_publication
  ON brand_proofs(site_id, publication_id, state, purpose)
  WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');

CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_target
  ON brand_proofs(target_owner_user_id, site_id, state)
  WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');

CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_requester
  ON brand_proofs(requester_user_id, site_id, state)
  WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');

CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_identity
  ON brand_proofs(site_id, requester_identity_id, state, id)
  WHERE requester_identity_id IS NOT NULL
    AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');

CREATE INDEX IF NOT EXISTS idx_brand_proofs_live_reg
  ON brand_proofs(jurisdiction, registration_canonical, purpose, state);

CREATE INDEX IF NOT EXISTS idx_brand_proofs_target_owner
  ON brand_proofs(target_owner_user_id, state, id);

CREATE INDEX IF NOT EXISTS idx_brand_proofs_summary_purge
  ON brand_proofs(summary_purge_due_at, id)
  WHERE summary_purge_due_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_brand_proofs_operation_token
  ON brand_proofs(operation_token)
  WHERE operation_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS brand_proof_files (
  id TEXT PRIMARY KEY,
  proof_id TEXT NOT NULL REFERENCES brand_proofs(id),
  role TEXT NOT NULL CHECK (role IN ('certificate', 'base_letter', 'signed_letter')),
  object_key TEXT NOT NULL UNIQUE,
  object_version TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  sha256 TEXT NOT NULL,
  -- base_letter only: hash of the certificate facts, statement and challenge the verifier issued this letter from.
  receipt_sha256 TEXT,
  state TEXT NOT NULL CHECK (state IN ('put_in_flight', 'reserved', 'stored', 'superseded', 'delete_pending', 'delete_failed', 'deleted')),
  cancel_requested_at TEXT,
  purge_due_at TEXT NOT NULL,
  deleted_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Allow retry after failed/cancelled upload while enforcing at most one live slot per (proof_id, role).
CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_proof_files_active_slot
  ON brand_proof_files(proof_id, role)
  WHERE state IN ('put_in_flight', 'reserved', 'stored');

CREATE INDEX IF NOT EXISTS idx_brand_proof_files_sha256
  ON brand_proof_files(sha256, role);

CREATE INDEX IF NOT EXISTS idx_brand_proof_files_due_cleanup
  ON brand_proof_files(purge_due_at, id)
  WHERE state IN ('reserved', 'stored', 'superseded', 'delete_pending', 'delete_failed');

CREATE INDEX IF NOT EXISTS idx_brand_proof_files_stuck_put
  ON brand_proof_files(updated_at, id)
  WHERE state = 'put_in_flight';

CREATE INDEX IF NOT EXISTS idx_brand_proof_files_proof
  ON brand_proof_files(proof_id, role);

CREATE TABLE IF NOT EXISTS brand_proof_challenges (
  challenge_hash TEXT PRIMARY KEY,
  proof_id TEXT NOT NULL UNIQUE REFERENCES brand_proofs(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('badge', 'takedown')),
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  publication_id TEXT NOT NULL REFERENCES franchise_site_publications(id),
  requester_user_id TEXT NOT NULL REFERENCES users(id),
  base_pdf_sha256 TEXT NOT NULL,
  statement_digest TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_operation_token TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS brand_proof_registration_blocks (
  jurisdiction TEXT NOT NULL CHECK (jurisdiction = 'ID'),
  registration_canonical TEXT NOT NULL,
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  reason_code TEXT NOT NULL,
  source_proof_id TEXT REFERENCES brand_proofs(id),
  blocked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  blocked_by_user_id TEXT REFERENCES users(id),
  resolved_at TEXT,
  resolved_by_user_id TEXT REFERENCES users(id),
  resolution_note TEXT,
  PRIMARY KEY (jurisdiction, registration_canonical, site_id)
);

CREATE TABLE IF NOT EXISTS brand_proof_quota_buckets (
  bucket_key TEXT PRIMARY KEY,
  bucket_date TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('global_day', 'account_day', 'storage', 'maintenance_day')),
  starts_used INTEGER NOT NULL DEFAULT 0 CHECK (starts_used >= 0),
  requests_used INTEGER NOT NULL DEFAULT 0 CHECK (requests_used >= 0),
  d1_reads_used INTEGER NOT NULL DEFAULT 0 CHECK (d1_reads_used >= 0),
  d1_writes_used INTEGER NOT NULL DEFAULT 0 CHECK (d1_writes_used >= 0),
  r2_bytes_reserved INTEGER NOT NULL DEFAULT 0 CHECK (r2_bytes_reserved >= 0),
  r2_bytes_outstanding INTEGER NOT NULL DEFAULT 0 CHECK (r2_bytes_outstanding >= 0),
  active_jobs INTEGER NOT NULL DEFAULT 0 CHECK (active_jobs >= 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_brand_proof_quota_date
  ON brand_proof_quota_buckets(bucket_date, scope);

CREATE TABLE IF NOT EXISTS brand_proof_takedown_locks (
  proof_id TEXT PRIMARY KEY REFERENCES brand_proofs(id),
  publication_id TEXT NOT NULL REFERENCES franchise_site_publications(id),
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  report_id TEXT NOT NULL REFERENCES listing_reports(id),
  operation_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Independently attested holder identity / corporate authority links (F06).
-- Never derived from registration number or name alone.
CREATE TABLE IF NOT EXISTS brand_proof_holder_attestations (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  jurisdiction TEXT NOT NULL CHECK (jurisdiction = 'ID'),
  registration_canonical TEXT NOT NULL,
  holder_display_name TEXT NOT NULL,
  attested_holder_id TEXT NOT NULL,
  attestation_source TEXT NOT NULL,
  attestation_version TEXT NOT NULL,
  company_authority_ref TEXT,
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by_user_id TEXT REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_bp_holder_attestations_lookup
  ON brand_proof_holder_attestations(site_id, jurisdiction, registration_canonical)
  WHERE revoked_at IS NULL;

-- Keyed operation-to-rebuild receipt linking every proof decision/effect to its rebuild request (F02/F10).
CREATE TABLE IF NOT EXISTS brand_proof_rebuild_receipts (
  proof_id TEXT NOT NULL REFERENCES brand_proofs(id),
  operation_token TEXT NOT NULL,
  site_id TEXT NOT NULL REFERENCES network_sites(id) CHECK (site_id = 'site_franchisee_id'),
  rebuild_request_id TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('granted', 'withdrawn', 'expired', 'invalidated', 'hidden', 'policy_suspended', 'erased')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (proof_id, operation_token)
);

CREATE INDEX IF NOT EXISTS idx_bp_rebuild_receipts_request
  ON brand_proof_rebuild_receipts(rebuild_request_id);

-- Partial index enabling exact keyed lookup of active pending rebuilds without JSON scans or temp B-trees (F02).
CREATE INDEX IF NOT EXISTS idx_site_rebuild_requests_bp_pending
  ON site_rebuild_requests(site_id, reason, franchise_id, entity_type, entity_id)
  WHERE status IN ('pending', 'failed_retryable');

-- Monotonic material-generation triggers.
-- Guarded with EXISTS on brand_proof_generations so unproven listings pay ZERO
-- extra writes and existing Part 2a meta.changes assertions stay unaffected.

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_franchise_update
AFTER UPDATE OF
  brand_name, category, subcategory, owner_user_id, franchisor_profile_id,
  status, slug, phone, office_address, short_desc, full_desc, outlet_type,
  target_market, city_origin
ON franchises
WHEN (
    OLD.brand_name IS NOT NEW.brand_name
    OR OLD.category IS NOT NEW.category
    OR OLD.subcategory IS NOT NEW.subcategory
    OR OLD.owner_user_id IS NOT NEW.owner_user_id
    OR OLD.franchisor_profile_id IS NOT NEW.franchisor_profile_id
    OR OLD.status IS NOT NEW.status
    OR OLD.slug IS NOT NEW.slug
    OR OLD.phone IS NOT NEW.phone
    OR OLD.office_address IS NOT NEW.office_address
    OR OLD.short_desc IS NOT NEW.short_desc
    OR OLD.full_desc IS NOT NEW.full_desc
    OR OLD.outlet_type IS NOT NEW.outlet_type
    OR OLD.target_market IS NOT NEW.target_market
    OR OLD.city_origin IS NOT NEW.city_origin
  )
  AND EXISTS (
    SELECT 1 FROM brand_proof_generations g
    WHERE g.franchise_id = NEW.id AND g.site_id = 'site_franchisee_id'
  )
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE franchise_id = NEW.id AND site_id = 'site_franchisee_id';
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'material_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.franchise_id = NEW.id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'material_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_pub_update
AFTER UPDATE OF slug, publication_status, site_id, franchise_id
ON franchise_site_publications
WHEN (
    OLD.slug IS NOT NEW.slug
    OR OLD.publication_status IS NOT NEW.publication_status
    OR OLD.site_id IS NOT NEW.site_id
    OR OLD.franchise_id IS NOT NEW.franchise_id
  )
  AND EXISTS (
    SELECT 1 FROM brand_proof_generations g
    WHERE g.site_id = 'site_franchisee_id' AND g.publication_id = NEW.id
  )
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id' AND publication_id = NEW.id;
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND publication_id = NEW.id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'publication_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.publication_id = NEW.id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'publication_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND publication_id = NEW.id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
     AND NOT (purpose = 'takedown' AND NEW.publication_status = 'hidden' AND OLD.slug IS NEW.slug AND OLD.franchise_id IS NEW.franchise_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_listing_contacts_update
AFTER UPDATE ON listing_contacts
WHEN (
    OLD.company_name IS NOT NEW.company_name
    OR OLD.pic_name IS NOT NEW.pic_name
    OR OLD.email_contact IS NOT NEW.email_contact
    OR OLD.country_code IS NOT NEW.country_code
    OR OLD.whatsapp IS NOT NEW.whatsapp
    OR OLD.website_url IS NOT NEW.website_url
    OR OLD.instagram_url IS NOT NEW.instagram_url
    OR OLD.facebook_url IS NOT NEW.facebook_url
    OR OLD.tiktok_url IS NOT NEW.tiktok_url
    OR OLD.youtube_url IS NOT NEW.youtube_url
    OR OLD.linkedin_url IS NOT NEW.linkedin_url
  )
  AND EXISTS (
    SELECT 1 FROM brand_proof_generations g
    WHERE g.franchise_id = NEW.franchise_id AND g.site_id = 'site_franchisee_id'
  )
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE franchise_id = NEW.franchise_id AND site_id = 'site_franchisee_id';
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.franchise_id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'contact_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.franchise_id = NEW.franchise_id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'contact_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.franchise_id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_listing_contacts_insert
AFTER INSERT ON listing_contacts
WHEN EXISTS (
  SELECT 1 FROM brand_proof_generations g
  WHERE g.franchise_id = NEW.franchise_id AND g.site_id = 'site_franchisee_id'
)
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE franchise_id = NEW.franchise_id AND site_id = 'site_franchisee_id';
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.franchise_id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'contact_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.franchise_id = NEW.franchise_id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'contact_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.franchise_id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_listing_contacts_delete
AFTER DELETE ON listing_contacts
WHEN EXISTS (
  SELECT 1 FROM brand_proof_generations g
  WHERE g.franchise_id = OLD.franchise_id AND g.site_id = 'site_franchisee_id'
)
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE franchise_id = OLD.franchise_id AND site_id = 'site_franchisee_id';
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = OLD.franchise_id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'contact_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.franchise_id = OLD.franchise_id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'contact_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = OLD.franchise_id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_franchisor_profile_update
AFTER UPDATE OF
  company_name, legal_name, pic_name, email_contact, country_code, whatsapp,
  website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url,
  haki_status, haki_number
ON franchisor_profiles
WHEN (
    OLD.company_name IS NOT NEW.company_name
    OR OLD.legal_name IS NOT NEW.legal_name
    OR OLD.pic_name IS NOT NEW.pic_name
    OR OLD.email_contact IS NOT NEW.email_contact
    OR OLD.country_code IS NOT NEW.country_code
    OR OLD.whatsapp IS NOT NEW.whatsapp
    OR OLD.website_url IS NOT NEW.website_url
    OR OLD.instagram_url IS NOT NEW.instagram_url
    OR OLD.facebook_url IS NOT NEW.facebook_url
    OR OLD.tiktok_url IS NOT NEW.tiktok_url
    OR OLD.youtube_url IS NOT NEW.youtube_url
    OR OLD.linkedin_url IS NOT NEW.linkedin_url
    OR OLD.haki_status IS NOT NEW.haki_status
    OR OLD.haki_number IS NOT NEW.haki_number
  )
  AND EXISTS (
    SELECT 1 FROM franchises f
    JOIN brand_proof_generations g ON g.franchise_id = f.id AND g.site_id = 'site_franchisee_id'
    WHERE f.franchisor_profile_id = NEW.id
  )
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id IN (SELECT f.id FROM franchises f WHERE f.franchisor_profile_id = NEW.id);
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id IN (SELECT f.id FROM franchises f WHERE f.franchisor_profile_id = NEW.id)
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'profile_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.franchise_id IN (SELECT f.id FROM franchises f WHERE f.franchisor_profile_id = NEW.id)
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'profile_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id IN (SELECT f.id FROM franchises f WHERE f.franchisor_profile_id = NEW.id)
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_invalidate_user_status
AFTER UPDATE OF status ON users
WHEN OLD.status = 'active' AND NEW.status <> 'active'
  AND EXISTS (
       SELECT r.id FROM brand_proofs r
        WHERE r.requester_user_id = NEW.id AND r.site_id = 'site_franchisee_id' AND r.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
       UNION
       SELECT o.id FROM brand_proofs o
        WHERE o.target_owner_user_id = NEW.id AND o.site_id = 'site_franchisee_id' AND o.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
  )
BEGIN
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE id IN (
       SELECT r.id FROM brand_proofs r
        WHERE r.requester_user_id = NEW.id AND r.site_id = 'site_franchisee_id' AND r.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
       UNION
       SELECT o.id FROM brand_proofs o
        WHERE o.target_owner_user_id = NEW.id AND o.site_id = 'site_franchisee_id' AND o.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
     )
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'account_inactive', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.id IN (
       SELECT r.id FROM brand_proofs r
        WHERE r.requester_user_id = NEW.id AND r.site_id = 'site_franchisee_id' AND r.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
       UNION
       SELECT o.id FROM brand_proofs o
        WHERE o.target_owner_user_id = NEW.id AND o.site_id = 'site_franchisee_id' AND o.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
     )
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'account_inactive',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE id IN (
       SELECT r.id FROM brand_proofs r
        WHERE r.requester_user_id = NEW.id AND r.site_id = 'site_franchisee_id' AND r.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
       UNION
       SELECT o.id FROM brand_proofs o
        WHERE o.target_owner_user_id = NEW.id AND o.site_id = 'site_franchisee_id' AND o.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
     )
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_invalidate_role_delete
AFTER DELETE ON user_roles
WHEN OLD.role = 'franchisor'
  AND (OLD.scope_type = 'network' OR OLD.site_id = 'site_franchisee_id')
  AND NOT EXISTS (
    SELECT 1 FROM user_roles ur
    WHERE ur.user_id = OLD.user_id
      AND ur.role = 'franchisor'
      AND (ur.scope_type = 'network' OR ur.site_id = 'site_franchisee_id')
  )
  AND EXISTS (
    SELECT 1 FROM brand_proofs bp
    WHERE bp.site_id = 'site_franchisee_id'
      AND bp.requester_user_id = OLD.user_id
      AND bp.purpose = 'badge'
      AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
  )
BEGIN
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND requester_user_id = OLD.user_id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'role_revoked', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.requester_user_id = OLD.user_id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'role_revoked',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND requester_user_id = OLD.user_id
     AND purpose = 'badge'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_invalidate_identity_revoke
AFTER UPDATE OF revoked_at ON user_identities
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM brand_proofs bp
    WHERE bp.site_id = 'site_franchisee_id'
      AND bp.requester_identity_id = NEW.id
      AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted')
  )
BEGIN
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND requester_identity_id = NEW.id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'identity_revoked', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.requester_identity_id = NEW.id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'identity_revoked',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND requester_identity_id = NEW.id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_gen_declaration_update
AFTER UPDATE ON listing_declarations
WHEN (
    OLD.authority IS NOT NEW.authority
    OR OLD.truth IS NOT NEW.truth
    OR OLD.stpw_number IS NOT NEW.stpw_number
    OR OLD.attempt_id IS NOT NEW.attempt_id
  )
  AND EXISTS (
    SELECT 1 FROM brand_proof_generations g
    WHERE g.franchise_id = NEW.franchise_id AND g.site_id = 'site_franchisee_id'
  )
BEGIN
  UPDATE brand_proof_generations
     SET generation = generation + 1, updated_at = CURRENT_TIMESTAMP
   WHERE franchise_id = NEW.franchise_id AND site_id = 'site_franchisee_id';
  -- One operation per invalidated grant, stored on the proof and carried into its delivery receipt.
  UPDATE brand_proofs
     SET operation_token = 'bpinv_' || lower(hex(randomblob(12)))
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.franchise_id
     AND purpose = 'badge'
     AND state = 'granted'
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
  SELECT 'sr_bpinv_' || lower(hex(randomblob(8))), 'site_franchisee_id', bp.franchise_id,
         'brand_proof_invalidated', 'brand_proofs', bp.id,
         json_object('proof_id', bp.id, 'publication_id', bp.publication_id, 'reason_code', 'declaration_changed', 'operation_token', bp.operation_token)
    FROM brand_proofs bp
   WHERE bp.site_id = 'site_franchisee_id'
     AND bp.franchise_id = NEW.franchise_id
     AND bp.purpose = 'badge'
     AND bp.state = 'granted'
     AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
  UPDATE brand_proofs
     SET state = 'invalidated',
         reason_code = 'declaration_changed',
         lease_token = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_eligible_at = NULL,
         summary_purge_due_at = COALESCE(summary_purge_due_at, datetime('now', '+30 days')),
         updated_at = CURRENT_TIMESTAMP
   WHERE site_id = 'site_franchisee_id'
     AND franchise_id = NEW.franchise_id
     AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check', 'granted');
END;

-- Prevent accidental deletion of terminal brand_proofs rows (only erasure scrubs fields).
CREATE TRIGGER IF NOT EXISTS trg_bp_no_delete
BEFORE DELETE ON brand_proofs
BEGIN
  SELECT RAISE(ABORT, 'brand_proofs_delete_forbidden');
END;

-- Prevent deleting brand_proof_files before confirmed deletion state.
CREATE TRIGGER IF NOT EXISTS trg_bp_files_no_delete_open
BEFORE DELETE ON brand_proof_files
WHEN OLD.state <> 'deleted'
BEGIN
  SELECT RAISE(ABORT, 'brand_proof_file_not_deleted');
END;

-- The verifier's receipt is written once with the upload; it may only be erased.
CREATE TRIGGER IF NOT EXISTS trg_bp_files_receipt_immutable
BEFORE UPDATE OF receipt_sha256 ON brand_proof_files
WHEN NEW.receipt_sha256 IS NOT NULL AND NEW.receipt_sha256 IS NOT OLD.receipt_sha256
BEGIN
  SELECT RAISE(ABORT, 'BRAND_PROOF_RECEIPT_IMMUTABLE');
END;

-- Record keyed receipt for trigger-driven invalidations (F10).
CREATE TRIGGER IF NOT EXISTS trg_bp_rebuild_receipt_invalidated
AFTER INSERT ON site_rebuild_requests
WHEN NEW.site_id = 'site_franchisee_id'
  AND NEW.reason = 'brand_proof_invalidated'
  AND NEW.entity_type = 'brand_proofs'
  AND NEW.entity_id IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO brand_proof_rebuild_receipts (
    proof_id, operation_token, site_id, rebuild_request_id, effect, created_at
  ) VALUES (
    NEW.entity_id,
    COALESCE(json_extract(NEW.metadata, '$.operation_token'), NEW.id),
    NEW.site_id,
    NEW.id,
    'invalidated',
    CURRENT_TIMESTAMP
  );
END;
