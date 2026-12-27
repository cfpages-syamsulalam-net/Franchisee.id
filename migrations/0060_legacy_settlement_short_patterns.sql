-- D1 refuses a LIKE or GLOB pattern longer than 50 bytes; local SQLite does not, so the offline tests passed.
-- Same guard as 0059, with each date checked in two short pieces.
DROP TRIGGER IF EXISTS settle_legacy_queued_cohort;

CREATE TRIGGER settle_legacy_queued_cohort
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
        OR json_extract(item.value, '$.id') IS NULL
        OR json_extract(item.value, '$.reason') IS NULL
        OR NOT (substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
          AND substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 11, 1) = ' '
          AND substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]')
        OR NOT (substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
          AND substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 11, 1) = ' '
          AND substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]')
        OR NOT (substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
          AND substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 11, 1) = ' '
          AND substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]')
        OR CAST(substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 12, 2) AS INTEGER) > 23
        OR CAST(substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 12, 2) AS INTEGER) > 23
        OR CAST(substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 12, 2) AS INTEGER) > 23
        OR datetime(substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 1, 19)) IS NULL
        OR datetime(substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 1, 19)) IS NULL
        OR datetime(substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 1, 19)) IS NULL
    ) <> 0
    THEN RAISE(ABORT, 'legacy_settlement_item_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM json_each(NEW.snapshot_json) AS item
      WHERE json_extract(item.value, '$.reason') = 'proposal_media_migration'
        AND substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 1, 10) <> '2026-07-03'
    ) <> 0
    THEN RAISE(ABORT, 'legacy_settlement_created_at_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM json_each(NEW.snapshot_json) AS item
      WHERE json_extract(item.value, '$.reason') = 'dashboard_listing_edit'
        AND substr(replace(COALESCE(json_extract(item.value, '$.created_at'), ''), 'T', ' '), 1, 10) <> '2026-07-06'
    ) <> 0
    THEN RAISE(ABORT, 'legacy_settlement_created_at_invalid')
  END;

  SELECT CASE
    WHEN (
      SELECT COUNT(*) FROM json_each(NEW.snapshot_json) AS item
      WHERE substr(replace(COALESCE(json_extract(item.value, '$.queued_at'), ''), 'T', ' '), 1, 10) <> '2026-08-14'
        OR substr(replace(COALESCE(json_extract(item.value, '$.updated_at'), ''), 'T', ' '), 1, 10) <> '2026-08-14'
    ) <> 0
    THEN RAISE(ABORT, 'legacy_settlement_queued_at_invalid')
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
       AND (r.failed_at IS NULL OR datetime(r.failed_at) < datetime(r.queued_at))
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

  SELECT CASE
    WHEN (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = 'site_franchisee_id' AND status = 'queued') <> 0
    THEN RAISE(ABORT, 'legacy_settlement_queued_after_settlement')
  END;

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

  SELECT CASE
    WHEN changes() <> 1
      OR (SELECT queued_count FROM site_publish_state WHERE site_id = 'site_franchisee_id') <> 0
    THEN RAISE(ABORT, 'legacy_settlement_state_missing')
  END;
END;
