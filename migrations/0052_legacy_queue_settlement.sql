-- Part 2a: one-time settlement of the 35 legacy queued requests on the home
-- site. Additive only. The ledger row is the operation token: a single guarded
-- AFTER INSERT trigger validates the bound plan snapshot, supersedes exactly
-- the planned queued rows and queues one deterministic full refresh.

CREATE TABLE IF NOT EXISTS legacy_queue_settlements (
  cohort_key TEXT PRIMARY KEY CHECK (cohort_key = 'home_legacy_queued_2026'),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64),
  snapshot_json TEXT NOT NULL CHECK (
    json_valid(snapshot_json)
    AND json_type(snapshot_json) = 'array'
    AND json_array_length(snapshot_json) = 35
  ),
  settled_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cancelled_count INTEGER NOT NULL CHECK (cancelled_count = 35)
);

CREATE TRIGGER IF NOT EXISTS guard_legacy_queue_settlement_immutable_update
BEFORE UPDATE ON legacy_queue_settlements
BEGIN
  SELECT RAISE(ABORT, 'legacy_settlement_immutable');
END;

CREATE TRIGGER IF NOT EXISTS guard_legacy_queue_settlement_immutable_delete
BEFORE DELETE ON legacy_queue_settlements
BEGIN
  SELECT RAISE(ABORT, 'legacy_settlement_immutable');
END;

CREATE TRIGGER IF NOT EXISTS settle_legacy_queued_cohort
AFTER INSERT ON legacy_queue_settlements
BEGIN
  SELECT CASE
    WHEN NEW.cohort_key <> 'home_legacy_queued_2026'
      OR NEW.cancelled_count <> 35
      OR json_array_length(NEW.snapshot_json) <> 35
    THEN RAISE(ABORT, 'legacy_settlement_plan_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM json_each(NEW.snapshot_json)
      WHERE json_extract(value, '$.reason') = 'proposal_media_migration'
    ) <> 34
    THEN RAISE(ABORT, 'legacy_settlement_reason_count_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM json_each(NEW.snapshot_json)
      WHERE json_extract(value, '$.reason') = 'dashboard_listing_edit'
    ) <> 1
    THEN RAISE(ABORT, 'legacy_settlement_reason_count_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM json_each(NEW.snapshot_json) AS item
      WHERE json_extract(item.value, '$.status') IS NOT 'queued'
        OR json_extract(item.value, '$.site_id') IS NOT 'site_franchisee_id'
        OR substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 1, 4) IS NOT '2026'
        OR substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 1, 4) IS NOT '2026'
        OR substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 1, 4) IS NOT '2026'
        OR json_extract(item.value, '$.id') IS NULL
        OR json_extract(item.value, '$.reason') IS NULL
    ) <> 0
    THEN RAISE(ABORT, 'legacy_settlement_item_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*)
      FROM json_each(NEW.snapshot_json) AS item
      JOIN site_rebuild_requests AS r
        ON r.id = json_extract(item.value, '$.id')
       AND r.site_id = 'site_franchisee_id'
       AND r.status = 'queued'
       AND r.reason = json_extract(item.value, '$.reason')
       AND r.franchise_id IS json_extract(item.value, '$.franchise_id')
       AND r.entity_type IS json_extract(item.value, '$.entity_type')
       AND r.entity_id IS json_extract(item.value, '$.entity_id')
       AND r.requested_by_user_id IS json_extract(item.value, '$.requested_by_user_id')
       AND r.metadata IS json_extract(item.value, '$.metadata')
       AND r.error_message IS json_extract(item.value, '$.error_message')
       AND r.created_at IS json_extract(item.value, '$.created_at')
       AND r.updated_at IS json_extract(item.value, '$.updated_at')
       AND r.queued_at IS json_extract(item.value, '$.queued_at')
       AND r.deployed_at IS NULL
       AND r.failed_at IS NULL
    ) <> 35
    THEN RAISE(ABORT, 'legacy_settlement_snapshot_mismatch')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM site_rebuild_requests
      WHERE site_id = 'site_franchisee_id' AND status = 'queued'
    ) <> 35
    THEN RAISE(ABORT, 'legacy_settlement_extra_queued_rows')
  END;

  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM site_publish_attempts
      WHERE site_id = 'site_franchisee_id'
        AND status IN ('claimed', 'reserved', 'dispatched', 'unconfirmed')
    )
    THEN RAISE(ABORT, 'legacy_settlement_active_attempt')
  END;

  SELECT CASE
    WHEN EXISTS (
      SELECT 1
      FROM site_publish_attempts AS a
      JOIN json_each(NEW.snapshot_json) AS item
        ON EXISTS (
          SELECT 1 FROM json_each(a.snapshot_json) AS attempted
          WHERE json_extract(attempted.value, '$.id') = json_extract(item.value, '$.id')
        )
      WHERE a.site_id = 'site_franchisee_id'
    )
    THEN RAISE(ABORT, 'legacy_settlement_attempt_history')
  END;

  UPDATE site_rebuild_requests
  SET status = 'cancelled',
      error_message = 'superseded: legacy queue settlement',
      updated_at = CURRENT_TIMESTAMP
  WHERE site_id = 'site_franchisee_id'
    AND status = 'queued'
    AND id IN (SELECT json_extract(value, '$.id') FROM json_each(NEW.snapshot_json));

  SELECT CASE WHEN changes() <> 35 THEN RAISE(ABORT, 'legacy_settlement_update_count') END;

  INSERT INTO site_rebuild_requests (
    id, site_id, franchise_id, reason, entity_type, entity_id, requested_by_user_id, metadata
  ) VALUES (
    'rebuild_legacy_full_refresh_site_franchisee_id',
    'site_franchisee_id',
    NULL,
    'legacy_full_refresh',
    NULL,
    NULL,
    NULL,
    '{"source":"legacy_queue_settlement"}'
  );

  UPDATE site_publish_state
  SET pending_count = (
        SELECT COUNT(*) FROM site_rebuild_requests
        WHERE site_id = 'site_franchisee_id' AND status IN ('pending', 'failed_retryable')
      ),
      queued_count = (
        SELECT COUNT(*) FROM site_rebuild_requests
        WHERE site_id = 'site_franchisee_id' AND status = 'queued'
      ),
      dirty_since = COALESCE(dirty_since, CURRENT_TIMESTAMP),
      last_change_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
  WHERE site_id = 'site_franchisee_id';

  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'legacy_settlement_state_missing') END;
END;
