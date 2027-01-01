-- Brand proof lease settlement (slice 1, round 6/10): settle a claimed check exactly once. It also seeds the second
-- personal-name policy, disabled and not selected (slice 3).
-- Additive only. Leaves 0061-0064 intact. Apply after 0064 and before the code: claim, erasure and purge name the table.
-- Undo: deploy the earlier code first; then drop triggers trg_bp_preparation_drop and trg_bp_erased_drop, tables
-- brand_proof_preparations and brand_proof_settlements (their indexes go with them), index
-- idx_brand_proofs_lease_expiry, idx_brand_proofs_site_registration and idx_brand_proof_registration_blocks_source and triggers trg_bp_queue_insert and
-- trg_bp_queue_update. The two control columns stay, and so does the disabled policy row.

ALTER TABLE brand_proof_control ADD COLUMN queue_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE brand_proof_control ADD COLUMN last_ready_at TEXT NULL
  CHECK (last_ready_at IS NULL OR (julianday(last_ready_at) IS NOT NULL AND datetime(julianday(last_ready_at)) = last_ready_at));

CREATE TABLE IF NOT EXISTS brand_proof_settlements (
  proof_id TEXT NOT NULL REFERENCES brand_proofs(id),
  stage TEXT NOT NULL CHECK (stage IN ('certificate_check', 'letter_check')),
  lease_digest TEXT NOT NULL CHECK (length(lease_digest) = 64 AND lease_digest GLOB '[0-9a-f]*' AND lease_digest NOT GLOB '*[^0-9a-f]*'),
  operation_id TEXT NOT NULL CHECK (length(trim(operation_id)) > 0),
  activation_version INTEGER NOT NULL,
  material_generation INTEGER NOT NULL,
  policy_version TEXT NOT NULL,
  due_at TEXT NOT NULL CHECK (julianday(due_at) IS NOT NULL AND datetime(julianday(due_at)) = due_at AND due_at = strftime('%Y-%m-%d %H:%M:%S', julianday(due_at))),
  outcome TEXT NOT NULL CHECK (outcome IN ('leased', 'reconciling', 'committed', 'retried', 'exhausted', 'deferred', 'obsolete')),
  reason_code TEXT,
  source TEXT,
  result_fingerprint TEXT,
  base_file_id TEXT,
  retry_count INTEGER,
  next_eligible_at TEXT CHECK (next_eligible_at IS NULL OR (julianday(next_eligible_at) IS NOT NULL AND datetime(julianday(next_eligible_at)) = next_eligible_at AND next_eligible_at = strftime('%Y-%m-%d %H:%M:%S', julianday(next_eligible_at)))),
  settled_at TEXT CHECK (settled_at IS NULL OR (julianday(settled_at) IS NOT NULL AND datetime(julianday(settled_at)) = settled_at AND settled_at = strftime('%Y-%m-%d %H:%M:%S', julianday(settled_at)))),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (proof_id, stage, lease_digest),
  -- One outcome and only its own facts. COALESCE: a NULL would otherwise pass a CHECK.
  CHECK (COALESCE((
    (outcome IN ('leased','reconciling') AND retry_count IS NULL AND next_eligible_at IS NULL AND settled_at IS NULL
      AND result_fingerprint IS NULL AND reason_code IS NULL AND source IS NULL)
    OR (outcome IN ('retried','exhausted') AND typeof(retry_count) = 'integer' AND settled_at IS NOT NULL AND result_fingerprint IS NULL
      AND reason_code IN ('timeout','verifier_subprocess_failed','verifier_output_too_large','verifier_error',
        'verifier_rlimit_failed','verifier_malformed_output','unknown_verifier_op','verifier_trust_config_invalid')
      AND source IN ('release','recovery')
      AND ((outcome = 'retried' AND retry_count IN (1,2) AND next_eligible_at IS NOT NULL)
        OR (outcome = 'exhausted' AND retry_count = 3 AND next_eligible_at IS NULL)))
    -- A busy or unreachable picture reader puts a certificate check off without charging a retry.
    -- It keeps the count of earlier charges, so that a repeated release is answered as the first one was.
    OR (outcome = 'deferred' AND stage = 'certificate_check' AND typeof(retry_count) = 'integer' AND retry_count IN (0,1,2)
      AND next_eligible_at IS NOT NULL
      AND settled_at IS NOT NULL AND result_fingerprint IS NULL AND reason_code = 'brand_reader_unavailable' AND source = 'release')
    OR (outcome = 'committed' AND retry_count IS NULL AND next_eligible_at IS NULL AND settled_at IS NOT NULL
      AND reason_code IS NULL AND source IS NULL AND result_fingerprint IS NOT NULL AND length(trim(result_fingerprint)) > 0)
    OR (outcome = 'obsolete' AND retry_count IS NULL AND next_eligible_at IS NULL AND settled_at IS NOT NULL
      AND reason_code IS NULL AND source IS NULL AND result_fingerprint IS NULL)
  ), 0))
);

CREATE INDEX IF NOT EXISTS idx_brand_proof_settlements_due
  ON brand_proof_settlements(due_at, proof_id, stage)
  WHERE outcome IN ('leased', 'reconciling');

CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_proof_settlements_open
  ON brand_proof_settlements(proof_id, stage)
  WHERE outcome IN ('leased', 'reconciling');

CREATE INDEX IF NOT EXISTS idx_brand_proof_settlements_proof
  ON brand_proof_settlements(proof_id, stage, due_at);

-- The validated stage-one result of one prepared base letter, for a later lease to submit when a reply was lost.
-- Private and short-lived: no PDF, lease token, address or raw challenge. Every batch that ends the certificate check
-- removes it.
CREATE TABLE IF NOT EXISTS brand_proof_preparations (
  proof_id TEXT PRIMARY KEY REFERENCES brand_proofs(id),
  base_file_id TEXT NOT NULL UNIQUE REFERENCES brand_proof_files(id),
  object_version TEXT,
  operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 80),
  policy_version TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL CHECK (length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'),
  result_json TEXT NOT NULL CHECK (json_valid(result_json) AND length(result_json) <= 32768),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- The database's own invalidations (0061) end a revision without a route batch.
CREATE TRIGGER IF NOT EXISTS trg_bp_preparation_drop
AFTER UPDATE OF state ON brand_proofs
WHEN NEW.state = 'invalidated'
BEGIN
  DELETE FROM brand_proof_preparations WHERE proof_id = NEW.id;
END;

-- Account erasure clears the requester identity of every captured proof in one statement. The private check history and
-- prepared result go in the same step, without adding statements to the bounded erasure batch.
CREATE TRIGGER IF NOT EXISTS trg_bp_erased_drop
AFTER UPDATE OF requester_identity_id ON brand_proofs
WHEN NEW.requester_identity_id IS NULL
BEGIN
  DELETE FROM brand_proof_settlements WHERE proof_id = NEW.id;
  DELETE FROM brand_proof_preparations WHERE proof_id = NEW.id;
END;

-- Recovery of expired leases that have no history row (made before this migration).
CREATE INDEX IF NOT EXISTS idx_brand_proofs_lease_expiry
  ON brand_proofs(lease_expires_at, id)
  WHERE lease_token IS NOT NULL AND state IN ('certificate_check', 'letter_check');

-- The queue generation moves on with every change that can alter the return plan: a new open check, a change of
-- state, eligibility, lease or deadline of one, and its end. Triggers, so that no writer can forget it, the
-- database's own invalidations included. A plan is booked only while the generation is the one it was made from.
CREATE TRIGGER IF NOT EXISTS trg_bp_queue_insert
AFTER INSERT ON brand_proofs
WHEN NEW.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')
BEGIN
  UPDATE brand_proof_control SET queue_generation = queue_generation + 1 WHERE control_key = NEW.site_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_queue_update
AFTER UPDATE OF state, next_eligible_at, lease_expires_at, upload_deadline_at, challenge_expires_at ON brand_proofs
WHEN (OLD.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')
    OR NEW.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check'))
  AND (OLD.state IS NOT NEW.state OR OLD.next_eligible_at IS NOT NEW.next_eligible_at
    OR OLD.lease_expires_at IS NOT NEW.lease_expires_at OR OLD.upload_deadline_at IS NOT NEW.upload_deadline_at
    OR OLD.challenge_expires_at IS NOT NEW.challenge_expires_at)
BEGIN
  UPDATE brand_proof_control SET queue_generation = queue_generation + 1 WHERE control_key = NEW.site_id;
END;

-- The foreign key from a registration block to its proof (0061): without this index every proof insert scans the blocks.
CREATE INDEX IF NOT EXISTS idx_brand_proof_registration_blocks_source
  ON brand_proof_registration_blocks(source_proof_id);

-- Version 2 of the personal-name policy: a sole holder whose certificate states no category may be matched by the
-- signed name. Disabled and not selected; nothing here turns checking on or changes an existing proof. Its versions
-- are one set with those in src/lib/brand-proof-versions.mjs and brand_proof_policy.py; evidence mode, letter
-- profile, pins and the complete-grant triggers are those of 0064.
INSERT OR IGNORE INTO brand_proof_policies (
  policy_version, enabled, template_version, wording_version, field_map_version, verifier_route, verifier_version,
  signer_pins_json, provider_policy_json, is_test_policy
) VALUES (
  'bp-vida-personal-name-v2', 0, 'bp-letter-3.0', 'bp-id-name-v3', 'djki-2023-2p-v1', 'actions_pyhanko',
  'pyhanko-0.38.2-v3',
  '["9b660792587e80492df247d84c71c743a7c442c3aca6e5486455249d8db6e557"]',
  '{"evidence_mode":"personal_name_match_v1","letter_profile":"vida-personal-v1","trust_bundle_version":"id-ds-g1-vida-v1"}',
  0
);

-- The admin list finds one registration by equality; 0064 already keys the name match's own field.
CREATE INDEX IF NOT EXISTS idx_brand_proofs_site_registration
  ON brand_proofs(site_id, registration_canonical) WHERE registration_canonical IS NOT NULL;
