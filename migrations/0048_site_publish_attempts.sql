-- Durable, evidence-bound static publication attempts.
-- A single attempt owns one reserved deployment window. Queue rows are claimed,
-- reserved, executed and finalised under SQLite guards so a crash or a changed
-- row can never produce a second provider dispatch or a false deployed state.

CREATE TABLE IF NOT EXISTS site_publish_attempts (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('cloudflare_deploy_hook', 'github_direct_deploy')),
  status TEXT NOT NULL CHECK (status IN (
    'claimed', 'reserved', 'dispatched', 'verified',
    'failed_retryable', 'unconfirmed'
  )),
  snapshot_digest TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (
    json_valid(snapshot_json)
    AND json_type(snapshot_json) = 'array'
    AND json_array_length(snapshot_json) > 0
    AND json_array_length(snapshot_json) <= 200
    AND length(snapshot_json) <= 200000
  ),
  request_count INTEGER NOT NULL CHECK (
    request_count > 0 AND request_count <= 200
    AND request_count = json_array_length(snapshot_json)
  ),
  bypass_interval INTEGER NOT NULL DEFAULT 0 CHECK (bypass_interval IN (0, 1)),
  target_ref TEXT NOT NULL CHECK (length(target_ref) > 0 AND length(target_ref) <= 200),
  source TEXT NOT NULL CHECK (source IN ('poller', 'recovery')),
  reserved_at TEXT,
  reservation_date TEXT,
  dispatched_at TEXT,
  verified_at TEXT,
  failed_at TEXT,
  last_error TEXT,
  receipt_digest TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (site_id) REFERENCES site_publish_state(site_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS unique_active_publish_attempt_per_site
  ON site_publish_attempts(site_id)
  WHERE status IN ('claimed', 'reserved', 'dispatched', 'unconfirmed');

CREATE INDEX IF NOT EXISTS idx_site_publish_attempts_site_created
  ON site_publish_attempts(site_id, created_at, id);

CREATE TRIGGER IF NOT EXISTS guard_publish_attempt_snapshot
BEFORE INSERT ON site_publish_attempts
WHEN NEW.status = 'claimed'
BEGIN
  SELECT CASE
    WHEN (
      SELECT COUNT(*)
      FROM json_each(NEW.snapshot_json) AS item
      JOIN site_rebuild_requests AS r
        ON r.id = json_extract(item.value, '$.id')
       AND r.site_id = NEW.site_id
      WHERE r.status = json_extract(item.value, '$.status')
        AND r.created_at IS json_extract(item.value, '$.created_at')
        AND r.metadata IS json_extract(item.value, '$.metadata')
        AND r.status IN ('pending', 'failed_retryable')
    ) <> NEW.request_count
    THEN RAISE(ABORT, 'publish_snapshot_conflict')
  END;
END;

CREATE TRIGGER IF NOT EXISTS claim_publish_attempt_rows
AFTER INSERT ON site_publish_attempts
WHEN NEW.status = 'claimed'
BEGIN
  UPDATE site_rebuild_requests
  SET status = 'queued',
      queued_at = NEW.created_at,
      error_message = NULL,
      metadata = json_set(
        CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
        '$.publish_attempt_id',
        NEW.id
      ),
      updated_at = NEW.updated_at
  WHERE site_id = NEW.site_id
    AND id IN (
      SELECT json_extract(item.value, '$.id')
      FROM json_each(NEW.snapshot_json) AS item
    )
    AND status IN ('pending', 'failed_retryable');

  UPDATE site_publish_state
  SET pending_count = (
        SELECT COUNT(*) FROM site_rebuild_requests r
        WHERE r.site_id = NEW.site_id AND r.status IN ('pending', 'failed_retryable')
      ),
      queued_count = (
        SELECT COUNT(*) FROM site_rebuild_requests r
        WHERE r.site_id = NEW.site_id AND r.status = 'queued'
      ),
      dirty_since = COALESCE(dirty_since, NEW.created_at),
      updated_at = NEW.updated_at
  WHERE site_id = NEW.site_id;
END;

CREATE TRIGGER IF NOT EXISTS guard_publish_attempt_transition
BEFORE UPDATE OF status ON site_publish_attempts
WHEN NEW.status <> OLD.status
  AND NOT (
    (OLD.status = 'claimed' AND NEW.status IN ('reserved', 'failed_retryable'))
    OR (OLD.status = 'reserved' AND NEW.status IN ('dispatched', 'failed_retryable'))
    OR (OLD.status = 'dispatched' AND NEW.status IN ('verified', 'failed_retryable'))
  )
BEGIN
  SELECT RAISE(ABORT, 'publish_attempt_transition_invalid');
END;

-- A confirmed provider refusal (not an unknown outcome) may release a dispatched
-- attempt. It must carry a sanitized failure reason and a failed timestamp.
CREATE TRIGGER IF NOT EXISTS guard_publish_attempt_dispatched_failure
BEFORE UPDATE OF status ON site_publish_attempts
WHEN OLD.status = 'dispatched' AND NEW.status = 'failed_retryable'
BEGIN
  SELECT CASE
    WHEN NEW.failed_at IS NULL OR TRIM(COALESCE(NEW.last_error, '')) = ''
    THEN RAISE(ABORT, 'publish_failure_reason_required')
  END;
END;



CREATE TRIGGER IF NOT EXISTS guard_publish_attempt_reservation
BEFORE UPDATE OF status ON site_publish_attempts
WHEN OLD.status = 'claimed' AND NEW.status = 'reserved'
BEGIN
  SELECT CASE
    WHEN NEW.reserved_at IS NULL OR NEW.reservation_date IS NULL
    THEN RAISE(ABORT, 'publish_reservation_incomplete')
  END;
  SELECT CASE
    WHEN (
      SELECT COUNT(*)
      FROM site_rebuild_requests AS r
      JOIN json_each(NEW.snapshot_json) AS item
        ON r.id = json_extract(item.value, '$.id')
      WHERE r.site_id = NEW.site_id
        AND r.status = 'queued'
        AND r.created_at IS json_extract(item.value, '$.created_at')
        AND json_extract(r.metadata, '$.publish_attempt_id') = NEW.id
        AND json_valid(r.metadata)
        AND json_type(r.metadata) = 'object'
        AND (
          SELECT COUNT(*) FROM json_each(r.metadata) WHERE key <> 'publish_attempt_id'
        ) = (
          SELECT COUNT(*) FROM json_each(
            CASE
              WHEN json_valid(json_extract(item.value, '$.metadata'))
                AND json_type(json_extract(item.value, '$.metadata')) = 'object'
              THEN json_extract(item.value, '$.metadata')
              ELSE '{}'
            END
          ) WHERE key <> 'publish_attempt_id'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(r.metadata) AS current
          WHERE current.key <> 'publish_attempt_id'
            AND NOT EXISTS (
              SELECT 1
              FROM json_each(
                CASE
                  WHEN json_valid(json_extract(item.value, '$.metadata'))
                    AND json_type(json_extract(item.value, '$.metadata')) = 'object'
                  THEN json_extract(item.value, '$.metadata')
                  ELSE '{}'
                END
              ) AS original
              WHERE original.key = current.key
                AND original.type = current.type
                AND original.value IS current.value
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(
            CASE
              WHEN json_valid(json_extract(item.value, '$.metadata'))
                AND json_type(json_extract(item.value, '$.metadata')) = 'object'
              THEN json_extract(item.value, '$.metadata')
              ELSE '{}'
            END
          ) AS original
          WHERE original.key <> 'publish_attempt_id'
            AND NOT EXISTS (
              SELECT 1 FROM json_each(r.metadata) AS current
              WHERE current.key = original.key
                AND current.type = original.type
                AND current.value IS original.value
            )
        )
    ) <> NEW.request_count
    THEN RAISE(ABORT, 'publish_attempt_conflict')
  END;
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1
      FROM site_publish_state AS s
      WHERE s.site_id = NEW.site_id
        AND s.publish_mode = NEW.mode
        AND s.is_enabled = 1
        AND s.daily_publish_limit IS NOT NULL
        AND typeof(s.daily_publish_limit) = 'integer'
        AND s.daily_publish_limit >= 1
        AND (
          s.daily_publish_date IS NULL
          OR s.daily_publish_date <> NEW.reservation_date
          OR (
            typeof(s.daily_publish_count) = 'integer'
            AND s.daily_publish_count >= 0
            AND s.daily_publish_count < s.daily_publish_limit
          )
        )
        AND (
          NEW.bypass_interval = 1
          OR (
            COALESCE(s.last_publish_triggered_at, s.last_published_at) IS NULL
            OR (
              typeof(s.min_publish_interval_minutes) = 'integer'
              AND s.min_publish_interval_minutes >= 0
              AND (julianday(NEW.reserved_at) - julianday(COALESCE(s.last_publish_triggered_at, s.last_published_at))) * 1440 >= s.min_publish_interval_minutes
            )
          )
        )
    )
    THEN RAISE(ABORT, 'publish_reservation_unavailable')
  END;
END;

CREATE TRIGGER IF NOT EXISTS reserve_publish_budget
AFTER UPDATE OF status ON site_publish_attempts
WHEN OLD.status = 'claimed' AND NEW.status = 'reserved'
BEGIN
  UPDATE site_publish_state
  SET daily_publish_date = NEW.reservation_date,
      daily_publish_count = CASE
        WHEN daily_publish_date = NEW.reservation_date THEN COALESCE(daily_publish_count, 0) + 1
        ELSE 1
      END,
      last_publish_triggered_at = NEW.reserved_at,
      updated_at = NEW.reserved_at
  WHERE site_id = NEW.site_id;
END;

CREATE TRIGGER IF NOT EXISTS guard_publish_attempt_finalize
BEFORE UPDATE OF status ON site_publish_attempts
WHEN OLD.status = 'dispatched' AND NEW.status = 'verified'
BEGIN
  SELECT CASE
    WHEN NEW.verified_at IS NULL OR NEW.receipt_digest IS NULL
    THEN RAISE(ABORT, 'publish_receipt_incomplete')
  END;
  SELECT CASE
    WHEN (
      SELECT COUNT(*)
      FROM site_rebuild_requests AS r
      JOIN json_each(NEW.snapshot_json) AS item
        ON r.id = json_extract(item.value, '$.id')
      WHERE r.site_id = NEW.site_id
        AND r.status = 'queued'
        AND r.created_at IS json_extract(item.value, '$.created_at')
        AND json_extract(r.metadata, '$.publish_attempt_id') = NEW.id
        AND json_valid(r.metadata)
        AND json_type(r.metadata) = 'object'
        AND (
          SELECT COUNT(*) FROM json_each(r.metadata) WHERE key <> 'publish_attempt_id'
        ) = (
          SELECT COUNT(*) FROM json_each(
            CASE
              WHEN json_valid(json_extract(item.value, '$.metadata'))
                AND json_type(json_extract(item.value, '$.metadata')) = 'object'
              THEN json_extract(item.value, '$.metadata')
              ELSE '{}'
            END
          ) WHERE key <> 'publish_attempt_id'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(r.metadata) AS current
          WHERE current.key <> 'publish_attempt_id'
            AND NOT EXISTS (
              SELECT 1
              FROM json_each(
                CASE
                  WHEN json_valid(json_extract(item.value, '$.metadata'))
                    AND json_type(json_extract(item.value, '$.metadata')) = 'object'
                  THEN json_extract(item.value, '$.metadata')
                  ELSE '{}'
                END
              ) AS original
              WHERE original.key = current.key
                AND original.type = current.type
                AND original.value IS current.value
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(
            CASE
              WHEN json_valid(json_extract(item.value, '$.metadata'))
                AND json_type(json_extract(item.value, '$.metadata')) = 'object'
              THEN json_extract(item.value, '$.metadata')
              ELSE '{}'
            END
          ) AS original
          WHERE original.key <> 'publish_attempt_id'
            AND NOT EXISTS (
              SELECT 1 FROM json_each(r.metadata) AS current
              WHERE current.key = original.key
                AND current.type = original.type
                AND current.value IS original.value
            )
        )
    ) <> NEW.request_count
    THEN RAISE(ABORT, 'publish_attempt_conflict')
  END;
END;

CREATE TRIGGER IF NOT EXISTS finalize_publish_attempt_rows
AFTER UPDATE OF status ON site_publish_attempts
WHEN OLD.status = 'dispatched' AND NEW.status = 'verified'
BEGIN
  UPDATE site_rebuild_requests
  SET status = 'deployed',
      deployed_at = NEW.verified_at,
      error_message = NULL,
      metadata = json_set(
        CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
        '$.publish_receipt_digest',
        NEW.receipt_digest
      ),
      updated_at = NEW.verified_at
  WHERE site_id = NEW.site_id
    AND status = 'queued'
    AND id IN (
      SELECT json_extract(item.value, '$.id')
      FROM json_each(NEW.snapshot_json) AS item
    )
    AND json_extract(metadata, '$.publish_attempt_id') = NEW.id;

  UPDATE site_publish_state
  SET pending_count = (
        SELECT COUNT(*) FROM site_rebuild_requests r
        WHERE r.site_id = NEW.site_id AND r.status IN ('pending', 'failed_retryable')
      ),
      queued_count = (
        SELECT COUNT(*) FROM site_rebuild_requests r
        WHERE r.site_id = NEW.site_id AND r.status = 'queued'
      ),
      last_published_at = NEW.verified_at,
      dirty_since = CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM site_rebuild_requests r
          WHERE r.site_id = NEW.site_id AND r.status IN ('pending', 'failed_retryable', 'queued')
        ) THEN NULL
        ELSE COALESCE(dirty_since, NEW.verified_at)
      END,
      updated_at = NEW.verified_at
  WHERE site_id = NEW.site_id;
END;

CREATE TRIGGER IF NOT EXISTS fail_publish_attempt_rows
AFTER UPDATE OF status ON site_publish_attempts
WHEN OLD.status IN ('claimed', 'reserved', 'dispatched') AND NEW.status = 'failed_retryable'
BEGIN
  UPDATE site_rebuild_requests
  SET status = 'failed_retryable',
      queued_at = NULL,
      error_message = COALESCE(NEW.last_error, 'publish attempt released'),
      metadata = json_remove(
        CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
        '$.publish_attempt_id'
      ),
      updated_at = COALESCE(NEW.failed_at, NEW.updated_at)
  WHERE site_id = NEW.site_id
    AND status = 'queued'
    AND id IN (
      SELECT json_extract(item.value, '$.id')
      FROM json_each(NEW.snapshot_json) AS item
    )
    AND json_extract(metadata, '$.publish_attempt_id') = NEW.id;

  UPDATE site_publish_state
  SET pending_count = (
        SELECT COUNT(*) FROM site_rebuild_requests r
        WHERE r.site_id = NEW.site_id AND r.status IN ('pending', 'failed_retryable')
      ),
      queued_count = (
        SELECT COUNT(*) FROM site_rebuild_requests r
        WHERE r.site_id = NEW.site_id AND r.status = 'queued'
      ),
      dirty_since = CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM site_rebuild_requests r
          WHERE r.site_id = NEW.site_id AND r.status IN ('pending', 'failed_retryable', 'queued')
        ) THEN NULL
        ELSE COALESCE(dirty_since, COALESCE(NEW.failed_at, NEW.updated_at))
      END,
      updated_at = COALESCE(NEW.failed_at, NEW.updated_at)
  WHERE site_id = NEW.site_id;
END;
