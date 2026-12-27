import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { PollerError, mutateD1, queryD1, validateConfiguration } from './d1-static-publish-poller.mjs';

const HOME_SITE = 'site_franchisee_id';
const COHORT_KEY = 'home_legacy_queued_2026';
const REFRESH_ID = 'rebuild_legacy_full_refresh_site_franchisee_id';
const EXPECTED_COUNT = 35;
const EXPECTED_REASONS = new Map([
  ['proposal_media_migration', 34],
  ['dashboard_listing_edit', 1],
]);
const ACTIVE_STATUSES = ['claimed', 'reserved', 'dispatched', 'unconfirmed'];

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function configFor(env) {
  const cfg = validateConfiguration(env);
  if (cfg.siteId !== HOME_SITE) throw new PollerError('legacy queue settlement applies only to the home site');
  return cfg;
}

function isValidId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeDate(value, label) {
  if (typeof value !== 'string' || !value || value.length > 64 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new PollerError(`refused: ${label} is missing or malformed`);
  }
  const normalized = value.includes('T') ? value.replace('T', ' ').replace(/Z$/, '') : value;
  if (!/^2026-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) {
    throw new PollerError(`refused: ${label} is not a normalized 2026 database date`);
  }
  const [datePart, timePart] = normalized.split(' ');
  const [year, month, day] = datePart.split('-').map(Number);
  const [hour, minute, second] = timePart.split(':').map(Number);
  if (year !== 2026 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new PollerError(`refused: ${label} is not a valid date`);
  }
  const ms = Date.parse(`${datePart}T${timePart}Z`);
  if (!Number.isFinite(ms)) throw new PollerError(`refused: ${label} is not a valid date`);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new PollerError(`refused: ${label} is not a valid date`);
  }
  return value;
}

function dayOf(value) {
  return String(value).replace('T', ' ').replace(/Z$/, '').slice(0, 10);
}

function validateMetadata(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 16384 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new PollerError('refused: rebuild metadata is malformed');
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new PollerError('refused: rebuild metadata is not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PollerError('refused: rebuild metadata is not an object');
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'publish_attempt_id')) {
    throw new PollerError('refused: rebuild metadata is bound to an attempt');
  }
  return value;
}

function optionalText(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new PollerError(`refused: ${label} is malformed`);
  }
  return value;
}

async function readLedger(env, fetchImpl) {
  const rows = await queryD1(
    env,
    `SELECT cohort_key, snapshot_digest, snapshot_json, settled_at, cancelled_count
       FROM legacy_queue_settlements WHERE cohort_key = ? LIMIT 1`,
    [COHORT_KEY],
    fetchImpl,
  );
  return rows.length === 0 ? null : rows[0];
}

async function buildPlan(env, fetchImpl) {
  const cfg = configFor(env);
  const stateRows = await queryD1(env, `SELECT site_id FROM site_publish_state WHERE site_id = ? LIMIT 1`, [cfg.siteId], fetchImpl);
  if (stateRows.length !== 1) throw new PollerError('refused: publish state is missing for the home site');

  const recoveryRows = await queryD1(
    env,
    `SELECT COUNT(*) AS count FROM site_publish_attempts WHERE site_id = ? AND source = 'recovery'`,
    [cfg.siteId],
    fetchImpl,
  );
  if (Number(recoveryRows[0]?.count || 0) > 0) throw new PollerError('refused: recovery_attempt_exists');

  const activeRows = await queryD1(
    env,
    `SELECT COUNT(*) AS count FROM site_publish_attempts
      WHERE site_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(', ')})`,
    [cfg.siteId, ...ACTIVE_STATUSES],
    fetchImpl,
  );
  if (Number(activeRows[0]?.count || 0) > 0) throw new PollerError('refused: active_attempt_exists');

  const refreshRows = await queryD1(
    env,
    `SELECT id FROM site_rebuild_requests WHERE id = ? LIMIT 1`,
    [REFRESH_ID],
    fetchImpl,
  );
  if (refreshRows.length > 0) throw new PollerError('refused: refresh_request_already_exists');

  const rows = await queryD1(
    env,
    `SELECT id, site_id, franchise_id, reason, status, entity_type, entity_id, requested_by_user_id,
            metadata, error_message, created_at, updated_at, queued_at, deployed_at, failed_at
       FROM site_rebuild_requests
      WHERE site_id = ? AND status = 'queued'
      ORDER BY id ASC
      LIMIT 201`,
    [cfg.siteId],
    fetchImpl,
  );
  if (rows.length !== EXPECTED_COUNT) {
    throw new PollerError(`refused: expected exactly ${EXPECTED_COUNT} queued home-site rows, found ${rows.length}`);
  }
  const counts = new Map();
  const ids = new Set();
  const snapshot = [];
  for (const row of rows) {
    if (!isValidId(row.id) || ids.has(row.id)) throw new PollerError('refused: malformed or duplicate rebuild request id');
    ids.add(row.id);
    if (row.site_id !== cfg.siteId) throw new PollerError('refused: rebuild request belongs to another site');
    if (row.status !== 'queued') throw new PollerError('refused: rebuild request status is not queued');
    if (!EXPECTED_REASONS.has(row.reason)) throw new PollerError('refused: unexpected queued request reason');
    counts.set(row.reason, (counts.get(row.reason) || 0) + 1);
    if (row.deployed_at !== null && row.deployed_at !== undefined) throw new PollerError('refused: queued request has deployed evidence');
    // A failure that was queued again afterwards is history; the old publisher never cleared failed_at.
    if (row.failed_at !== null && row.failed_at !== undefined && !(normalizeDate(row.failed_at, 'failed_at') < normalizeDate(row.queued_at, 'queued_at'))) {
      throw new PollerError('refused: queued request has failure evidence');
    }
    const createdAt = normalizeDate(row.created_at, 'created_at');
    const updatedAt = normalizeDate(row.updated_at, 'updated_at');
    const queuedAt = normalizeDate(row.queued_at, 'queued_at');
    const expectedCreatedDay = row.reason === 'proposal_media_migration' ? '2026-07-03' : '2026-07-06';
    if (dayOf(createdAt) !== expectedCreatedDay) {
      throw new PollerError(`refused: created_at date does not match the ${row.reason} cohort`);
    }
    if (dayOf(queuedAt) !== '2026-08-14' || dayOf(updatedAt) !== '2026-08-14') {
      throw new PollerError('refused: queued_at/updated_at date is not the 2026-08-14 cohort date');
    }
    const metadata = validateMetadata(row.metadata);
    const franchiseId = row.franchise_id === null || row.franchise_id === undefined
      ? null
      : isValidId(row.franchise_id) ? row.franchise_id : (() => { throw new PollerError('refused: franchise identity is malformed'); })();
    snapshot.push({
      id: row.id,
      site_id: row.site_id,
      franchise_id: franchiseId,
      reason: row.reason,
      status: row.status,
      entity_type: optionalText(row.entity_type, 'entity_type'),
      entity_id: optionalText(row.entity_id, 'entity_id'),
      requested_by_user_id: optionalText(row.requested_by_user_id, 'requested_by_user_id'),
      metadata,
      error_message: optionalText(row.error_message, 'error_message'),
      created_at: createdAt,
      updated_at: updatedAt,
      queued_at: queuedAt,
    });
  }
  for (const [reason, expected] of EXPECTED_REASONS) {
    if ((counts.get(reason) || 0) !== expected) {
      throw new PollerError(`refused: reason count mismatch for ${reason}`);
    }
  }
  snapshot.sort((a, b) => a.id.localeCompare(b.id));
  const attemptRows = await queryD1(
    env,
    `SELECT id, snapshot_json FROM site_publish_attempts WHERE site_id = ? LIMIT 1000`,
    [cfg.siteId],
    fetchImpl,
  );
  if (attemptRows.length >= 1000) throw new PollerError('refused: attempt history exceeds the review bound');
  for (const attempt of attemptRows) {
    let items;
    try {
      items = JSON.parse(attempt.snapshot_json);
    } catch {
      throw new PollerError('refused: historical attempt snapshot is malformed');
    }
    if (!Array.isArray(items)) throw new PollerError('refused: historical attempt snapshot is malformed');
    for (const item of items) {
      if (item && typeof item === 'object' && ids.has(item.id)) {
        throw new PollerError('refused: historical_attempt_binding');
      }
    }
  }
  const snapshotJson = canonicalJson(snapshot);
  const digest = sha256(snapshotJson);
  return {
    cohort: COHORT_KEY,
    count: snapshot.length,
    by_reason: Object.fromEntries([...counts.entries()].sort()),
    digest,
    snapshotJson,
    snapshot,
  };
}

export async function planLegacySettlement(env, fetchImpl = fetch) {
  configFor(env);
  const ledger = await readLedger(env, fetchImpl);
  if (ledger) {
    return {
      ready: false,
      already_settled: true,
      cohort: COHORT_KEY,
      count: Number(ledger.cancelled_count),
      digest: ledger.snapshot_digest,
    };
  }
  const plan = await buildPlan(env, fetchImpl);
  return { ready: true, already_settled: false, ...plan };
}

export async function applyLegacySettlement(env, fetchImpl = fetch, options = {}) {
  const cfg = configFor(env);
  const digest = options && options.digest;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new PollerError('refused: apply requires --digest <64 lowercase hex characters> from the plan');
  }
  const existing = await readLedger(env, fetchImpl);
  if (existing) {
    if (existing.snapshot_digest !== digest) throw new PollerError('refused: settlement digest does not match the existing ledger');
    const check = await readbackLegacySettlement(env, fetchImpl);
    if (!check.settled || !check.consistent) throw new PollerError('refused: legacy settlement ledger exists but rows are inconsistent');
    return {
      applied: false,
      already_settled: true,
      cohort: COHORT_KEY,
      count: Number(existing.cancelled_count),
      digest: existing.snapshot_digest,
      pending_count: check.pending_count,
      queued_count: check.queued_count,
    };
  }
  const plan = await buildPlan(env, fetchImpl);
  if (plan.digest !== digest) {
    throw new PollerError('refused: settlement plan digest changed; re-read the plan and pass the current digest');
  }
  try {
    await mutateD1(
      env,
      `INSERT INTO legacy_queue_settlements (cohort_key, snapshot_digest, snapshot_json, cancelled_count)
       VALUES (?, ?, ?, ?)`,
      [COHORT_KEY, plan.digest, plan.snapshotJson, EXPECTED_COUNT],
      fetchImpl,
      1,
    );
  } catch (error) {
    if (!(error instanceof PollerError)) throw error;
    const after = await readLedger(env, fetchImpl);
    if (!after) throw error;
    if (after.snapshot_digest !== plan.digest) throw new PollerError('legacy settlement ledger digest does not match the plan');
    const check = await readbackLegacySettlement(env, fetchImpl);
    if (!check.settled || !check.consistent) throw error;
    return {
      applied: false,
      already_settled: true,
      replayed: true,
      cohort: COHORT_KEY,
      count: Number(after.cancelled_count),
      digest: after.snapshot_digest,
      pending_count: check.pending_count,
      queued_count: check.queued_count,
    };
  }
  const check = await readbackLegacySettlement(env, fetchImpl);
  if (!check.settled || !check.consistent) throw new PollerError('legacy settlement readback failed after apply');
  return {
    applied: true,
    already_settled: false,
    cohort: COHORT_KEY,
    count: plan.count,
    by_reason: plan.by_reason,
    digest: plan.digest,
    pending_count: check.pending_count,
    queued_count: check.queued_count,
  };
}

export async function readbackLegacySettlement(env, fetchImpl = fetch) {
  const cfg = configFor(env);
  const ledger = await readLedger(env, fetchImpl);
  if (!ledger) return { settled: false, consistent: false };
  let consistent = true;
  let snapshot = null;
  try {
    snapshot = JSON.parse(ledger.snapshot_json);
    if (!Array.isArray(snapshot) || snapshot.length !== EXPECTED_COUNT) consistent = false;
    if (sha256(ledger.snapshot_json) !== ledger.snapshot_digest || canonicalJson(snapshot) !== ledger.snapshot_json) consistent = false;
  } catch {
    consistent = false;
  }
  if (!consistent || !Array.isArray(snapshot)) {
    return { settled: true, consistent: false, digest: ledger.snapshot_digest, cancelled_count: Number(ledger.cancelled_count) };
  }
  const ids = snapshot.map((item) => item.id);
  const byId = new Map();
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const placeholders = chunk.map(() => '?').join(', ');
    const chunkRows = await queryD1(
      env,
      `SELECT id, franchise_id, reason, status, entity_type, entity_id, requested_by_user_id, metadata,
              error_message, created_at, updated_at, queued_at, deployed_at
         FROM site_rebuild_requests
        WHERE site_id = ? AND id IN (${placeholders})`,
      [cfg.siteId, ...chunk],
      fetchImpl,
    );
    for (const row of chunkRows) byId.set(row.id, row);
  }
  let cancelled = 0;
  for (const item of snapshot) {
    const row = byId.get(item.id);
    if (!row) { consistent = false; continue; }
    if (row.status !== 'cancelled' || row.error_message !== 'superseded: legacy queue settlement') consistent = false;
    if (row.created_at !== item.created_at || row.queued_at !== item.queued_at) consistent = false;
    if (typeof row.updated_at !== 'string' || !row.updated_at.trim() || /[\u0000-\u001f\u007f]/.test(row.updated_at)) consistent = false;
    if ((row.metadata ?? null) !== (item.metadata ?? null) || (row.franchise_id ?? null) !== (item.franchise_id ?? null) || row.reason !== item.reason) consistent = false;
    if ((row.entity_type ?? null) !== (item.entity_type ?? null) || (row.entity_id ?? null) !== (item.entity_id ?? null)) consistent = false;
    if ((row.requested_by_user_id ?? null) !== (item.requested_by_user_id ?? null)) consistent = false;
    if (row.deployed_at !== null) consistent = false;
    if (row.status === 'cancelled') cancelled += 1;
  }
  if (cancelled !== EXPECTED_COUNT) consistent = false;
  const refresh = await queryD1(
    env,
    `SELECT id, site_id, status, reason, franchise_id, deployed_at FROM site_rebuild_requests WHERE site_id = ? AND id = ? LIMIT 1`,
    [cfg.siteId, REFRESH_ID],
    fetchImpl,
  );
  const refreshRow = refresh.length === 1 ? refresh[0] : null;
  const allowedRefreshStates = new Set(['pending', 'queued', 'deployed', 'failed_retryable']);
  const refreshPresent = Boolean(
    refreshRow
    && refreshRow.id === REFRESH_ID
    && refreshRow.site_id === cfg.siteId
    && refreshRow.reason === 'legacy_full_refresh'
    && refreshRow.franchise_id === null
    && allowedRefreshStates.has(refreshRow.status)
    && (refreshRow.status !== 'deployed' || Boolean(refreshRow.deployed_at)),
  );
  if (!refreshPresent) consistent = false;
  const countRows = await queryD1(
    env,
    `SELECT
       (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status IN ('pending', 'failed_retryable')) AS pending_count,
       (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status = 'queued') AS queued_count`,
    [cfg.siteId, cfg.siteId],
    fetchImpl,
  );
  const pendingCount = Number(countRows[0]?.pending_count || 0);
  const queuedCount = Number(countRows[0]?.queued_count || 0);
  const stateRows = await queryD1(
    env,
    `SELECT pending_count, queued_count FROM site_publish_state WHERE site_id = ? LIMIT 1`,
    [cfg.siteId],
    fetchImpl,
  );
  if (stateRows.length !== 1 || Number(stateRows[0].pending_count) !== pendingCount || Number(stateRows[0].queued_count) !== queuedCount) {
    consistent = false;
  }
  return {
    settled: true,
    consistent,
    digest: ledger.snapshot_digest,
    cancelled_count: cancelled,
    pending_count: pendingCount,
    queued_count: queuedCount,
    refresh_present: refreshPresent,
  };
}

function printSummary(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function cli() {
  const args = process.argv.slice(2);
  const command = args[0] || 'plan';
  const env = process.env;
  if (command === 'plan') {
    if (args.length !== 1) throw new PollerError('argument syntax is invalid');
    const plan = await planLegacySettlement(env, fetch);
    if (plan.already_settled) {
      printSummary({ command: 'plan', cohort: plan.cohort, already_settled: true, count: plan.count, digest: plan.digest });
      return;
    }
    printSummary({
      command: 'plan',
      cohort: plan.cohort,
      ready: plan.ready,
      count: plan.count,
      by_reason: plan.by_reason,
      digest: plan.digest,
    });
    return;
  }
  if (command === 'apply') {
    if (args.length !== 3 || args[1] !== '--digest') throw new PollerError('apply requires exactly: apply --digest <64 lowercase hex>');
    const result = await applyLegacySettlement(env, fetch, { digest: args[2] });
    printSummary({ command: 'apply', cohort: result.cohort, applied: result.applied, already_settled: result.already_settled, count: result.count, by_reason: result.by_reason, digest: result.digest, pending_count: result.pending_count, queued_count: result.queued_count });
    return;
  }
  if (command === 'readback') {
    if (args.length !== 1) throw new PollerError('argument syntax is invalid');
    const result = await readbackLegacySettlement(env, fetch);
    printSummary({ command: 'readback', cohort: COHORT_KEY, settled: result.settled, consistent: result.consistent, digest: result.digest, cancelled_count: result.cancelled_count, pending_count: result.pending_count, queued_count: result.queued_count, refresh_present: result.refresh_present });
    if (!result.settled || !result.consistent) process.exitCode = 1;
    return;
  }
  throw new PollerError('unknown settle command');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cli().catch((error) => {
    const message = error instanceof PollerError ? error.message : 'legacy queue settlement failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
