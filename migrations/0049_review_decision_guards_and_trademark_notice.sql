-- Additive guards for review decisions, applicant evidence attempts and the
-- persistent trademark-proof notice. Additive only: new columns and new tables.
-- No trigger here may reject a status change on the shared review tables: Franchisor.id decides claims, edits and
-- brand reviews on them without a decision token. This site enforces the token in its own handlers.

ALTER TABLE franchise_submission_reviews ADD COLUMN decision_token TEXT;
ALTER TABLE franchise_submission_reviews ADD COLUMN trademark_notice TEXT;
ALTER TABLE franchise_submission_reviews ADD COLUMN trademark_notice_set_by TEXT;
ALTER TABLE franchise_submission_reviews ADD COLUMN trademark_notice_set_at TEXT;

ALTER TABLE franchise_claims ADD COLUMN decision_token TEXT;
ALTER TABLE listing_edit_suggestions ADD COLUMN decision_token TEXT;
ALTER TABLE listing_edit_suggestions ADD COLUMN decision_applied_fields TEXT;

-- Per-request in-batch invariant check. A handler inserts ok=1 only when its
-- post-write invariants hold; ok=0 violates the CHECK and aborts the whole batch.
CREATE TABLE IF NOT EXISTS review_commit_guards (
  token TEXT PRIMARY KEY,
  ok INTEGER NOT NULL CHECK (ok = 1)
);

-- Durable, access-controlled record of each submission attempt and its original
-- evidence, separate from the mutable franchisor profile fields.
CREATE TABLE IF NOT EXISTS franchisor_submission_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  profile_id TEXT,
  franchise_id TEXT,
  claim_id TEXT,
  public_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('brand', 'claim')),
  brand_name TEXT,
  email_contact TEXT,
  whatsapp TEXT,
  company_name TEXT,
  pic_name TEXT,
  nib_number TEXT,
  haki_number TEXT,
  evidence_text TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (profile_id) REFERENCES franchisor_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (franchise_id) REFERENCES franchises(id) ON DELETE SET NULL,
  FOREIGN KEY (claim_id) REFERENCES franchise_claims(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_submission_attempts_pending_fingerprint
  ON franchisor_submission_attempts(user_id, fingerprint)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_submission_attempts_user_created
  ON franchisor_submission_attempts(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_submission_attempts_franchise
  ON franchisor_submission_attempts(franchise_id, status);

CREATE TRIGGER IF NOT EXISTS guard_trademark_notice_decided
BEFORE UPDATE OF trademark_notice ON franchise_submission_reviews
WHEN OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'trademark_notice_decided');
END;

CREATE TRIGGER IF NOT EXISTS guard_trademark_notice_fields
BEFORE UPDATE OF trademark_notice ON franchise_submission_reviews
WHEN NEW.trademark_notice IS NOT NULL
  AND (
    length(NEW.trademark_notice) > 2000
    OR NEW.trademark_notice_set_by IS NULL
    OR NEW.trademark_notice_set_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'trademark_notice_invalid');
END;

CREATE TRIGGER IF NOT EXISTS guard_trademark_notice_insert
BEFORE INSERT ON franchise_submission_reviews
WHEN NEW.trademark_notice IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'trademark_notice_invalid');
END;
