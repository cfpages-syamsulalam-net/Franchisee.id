-- Part 2a round 2: operation tokens bind report moderation audits, holds and
-- restore writes to the winning transition. Additive columns only.

ALTER TABLE listing_reports ADD COLUMN operation_token TEXT;
ALTER TABLE listing_moderation_holds ADD COLUMN operation_token TEXT;

CREATE INDEX IF NOT EXISTS idx_listing_reports_operation_token
  ON listing_reports(operation_token);

CREATE INDEX IF NOT EXISTS idx_listing_moderation_holds_operation_token
  ON listing_moderation_holds(operation_token);
