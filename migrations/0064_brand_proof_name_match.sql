-- Signed-letter name match (profile vida-personal-v1): a mark holder's name compared with the name on a certified
-- signature. Additive only. Older grants are not converted, and the policy row below is disabled and not selected.
-- To undo before any grant exists: keep the columns (they are NULL), drop the two triggers and the index, and
-- delete the policy row 'bp-vida-personal-name-v1'.

ALTER TABLE brand_proofs ADD COLUMN evidence_mode TEXT
  CHECK (evidence_mode IS NULL OR evidence_mode = 'personal_name_match_v1');
ALTER TABLE brand_proofs ADD COLUMN holder_kind TEXT
  CHECK (holder_kind IS NULL OR holder_kind IN ('individual', 'organization', 'unknown'));
-- The canonical registration of this evidence. registration_canonical stays NULL so that the unique index of 0061
-- never reserves a registration for a name match: two publications may carry the same mark.
ALTER TABLE brand_proofs ADD COLUMN name_match_registration TEXT
  CHECK (name_match_registration IS NULL OR (
    length(name_match_registration) BETWEEN 9 AND 15
    AND name_match_registration GLOB 'IDM[0-9]*'
    AND substr(name_match_registration, 4) NOT GLOB '*[^0-9]*'));
ALTER TABLE brand_proofs ADD COLUMN linkage_method TEXT
  CHECK (linkage_method IS NULL OR linkage_method = 'certified_name_match');
ALTER TABLE brand_proofs ADD COLUMN letter_profile TEXT
  CHECK (letter_profile IS NULL OR letter_profile = 'vida-personal-v1');
-- Until when the revocation evidence used for the decision counted as fresh ('YYYY-MM-DD HH:MM:SS', UTC).
ALTER TABLE brand_proofs ADD COLUMN evidence_valid_until TEXT
  CHECK (evidence_valid_until IS NULL OR datetime(julianday(evidence_valid_until)) = evidence_valid_until);

CREATE INDEX IF NOT EXISTS idx_brand_proofs_name_match_reg
  ON brand_proofs(site_id, name_match_registration)
  WHERE evidence_mode = 'personal_name_match_v1';

-- Every new grant is a complete name match. Grants that already exist are not touched; retiring, invalidating and
-- erasing a grant stay possible because only the step into 'granted' is checked.
CREATE TRIGGER IF NOT EXISTS trg_bp_name_match_grant_insert
BEFORE INSERT ON brand_proofs
WHEN NEW.state = 'granted' AND NOT COALESCE(
  NEW.purpose = 'badge' AND NEW.grant_type = 'owner' AND NEW.evidence_mode = 'personal_name_match_v1'
  AND NEW.holder_kind = 'individual' AND NEW.linkage_method = 'certified_name_match'
  AND NEW.letter_profile = 'vida-personal-v1' AND NEW.jurisdiction = 'ID'
  AND NEW.name_match_registration IS NOT NULL AND NEW.registration_canonical IS NULL
  AND NEW.attestation_id IS NULL AND NEW.attestation_version IS NULL
  AND NEW.certificate_sha256 IS NOT NULL AND NEW.base_pdf_sha256 IS NOT NULL
  AND NEW.signed_letter_sha256 IS NOT NULL AND NEW.statement_digest IS NOT NULL
  AND NEW.challenge_hash IS NOT NULL AND NEW.evidence_valid_until IS NOT NULL
  AND NEW.decision_at IS NOT NULL, 0)
BEGIN
  SELECT RAISE(ABORT, 'BRAND_PROOF_GRANT_INCOMPLETE');
END;

CREATE TRIGGER IF NOT EXISTS trg_bp_name_match_grant_update
BEFORE UPDATE OF state ON brand_proofs
WHEN NEW.state = 'granted' AND OLD.state IS NOT 'granted' AND NOT COALESCE(
  NEW.purpose = 'badge' AND NEW.grant_type = 'owner' AND NEW.evidence_mode = 'personal_name_match_v1'
  AND NEW.holder_kind = 'individual' AND NEW.linkage_method = 'certified_name_match'
  AND NEW.letter_profile = 'vida-personal-v1' AND NEW.jurisdiction = 'ID'
  AND NEW.name_match_registration IS NOT NULL AND NEW.registration_canonical IS NULL
  AND NEW.attestation_id IS NULL AND NEW.attestation_version IS NULL
  AND NEW.certificate_sha256 IS NOT NULL AND NEW.base_pdf_sha256 IS NOT NULL
  AND NEW.signed_letter_sha256 IS NOT NULL AND NEW.statement_digest IS NOT NULL
  AND NEW.challenge_hash IS NOT NULL AND NEW.evidence_valid_until IS NOT NULL
  AND NEW.decision_at IS NOT NULL, 0)
BEGIN
  SELECT RAISE(ABORT, 'BRAND_PROOF_GRANT_INCOMPLETE');
END;

INSERT OR IGNORE INTO brand_proof_policies (
  policy_version, enabled, template_version, wording_version, field_map_version, verifier_route, verifier_version,
  signer_pins_json, provider_policy_json, is_test_policy
) VALUES (
  'bp-vida-personal-name-v1', 0, 'bp-letter-2.0', 'bp-id-name-v2', 'djki-jasper-2p-v2', 'actions_pyhanko',
  'pyhanko-0.38.2-v2',
  '["9b660792587e80492df247d84c71c743a7c442c3aca6e5486455249d8db6e557"]',
  '{"evidence_mode":"personal_name_match_v1","letter_profile":"vida-personal-v1","trust_bundle_version":"id-ds-g1-vida-v1"}',
  0
);
