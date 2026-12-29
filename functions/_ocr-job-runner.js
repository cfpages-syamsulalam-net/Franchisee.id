import { proposalKnowledgeStatements, extractProposalCandidatesFromText, sanitizeProposalSourceText } from "./_proposal-knowledge.js";
import { readOcrTextObject, storeOcrTextObject } from "./_ocr-text-store.js";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import { auditStatement, assertAdmin, isAdmin, jsonResponse, randomId } from "./_dashboard-utils.js";
import { callOcrProvider, MIN_OCR_TEXT_CHARS } from "./_ocr-provider-adapters.js";
import { maskBatchRow, refreshBatchProgress } from "./_ocr-batch-runs.js";
import { claimPendingJobs, cleanOcrError as cleanError, EFFECT_PENDING, releaseUnprocessedJobs, renewOcrJobClaim, textOrNull } from "./_ocr-job-claiming.js";
import { getActiveOcrRunLease, requireOcrRunLease } from "./_ocr-run-lease.js";
import { runClock } from "./_asset-cleanup.mjs";
import { DAY_UNITS, getOcrWorkerUsage, PERIOD_CURRENT, prepareQuota, providerQuotaCanReset, quotaIncrementStatement, TRIAL_CURRENT } from "./_ocr-quota-policy.js";
import { getOcrEnrichmentQueue } from "./_ocr-enrichment-review.js";
import { acknowledged, activeActorCondition, commitGuard, unreservedObjectStatements } from "./_active-actor.js";
import { isDeadline, linkedWriteStatements, reserveObjectWrite, writeClock } from "./_object-writes.js";

const MAX_ENQUEUE_LIMIT = 200;
const MAX_RUN_LIMIT = 5;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const CACHE_TEXT_CHARS = 60_000;
const JOB_TABLE_ERROR = /ocr_jobs|ocr_attempts|ocr_content_cache|ocr_provider_usage_events|ocr_batch_runs|ocr_run_leases|batch_id|no such table|no such column/i;
const PAUSE_RATE_LIMIT_NOTE = "OCR_PAUSED_RATE_LIMIT";
const PAUSE_QUOTA_NOTE = "OCR_PAUSED_QUOTA";

/** Whether a commit happened could not be established: the job, its reservations and any late commit are left alone. */
class UnresolvedCommit extends Error {
  constructor() {
    super("OCR_COMMIT_UNRESOLVED");
  }
}

/** A constraint refusal is the database saying the whole batch rolled back; any other failure may still commit. */
const rolledBack = (error) => /constraint failed|SQLITE_CONSTRAINT/i.test(String(error?.message || ""));

export async function getOcrJobState(db, auth, env = {}) {
  if (!isAdmin(auth)) return { admin_only: true, counts: {}, recent: [], results: [], migration_required: false };
  try {
    const [counts, recent, candidates, results, batches, activeRunLease, workerUsage, enrichmentQueue] = await Promise.all([
      db.prepare("SELECT status, COUNT(*) count FROM ocr_jobs GROUP BY status").all(),
      db
        .prepare(
          `SELECT j.id, j.asset_id, j.franchise_id, j.status, j.provider_key, j.attempt_count,
                  j.error_message, j.created_at, j.updated_at, j.batch_id, f.brand_name, f.slug,
                  COALESCE(a.display_order, 0) display_order,
                  COALESCE(j.source_url, a.public_url, a.legacy_url) source_url
           FROM ocr_jobs j
           LEFT JOIN franchises f ON f.id = j.franchise_id
           LEFT JOIN franchise_assets a ON a.id = j.asset_id
           ORDER BY j.updated_at DESC
           LIMIT 120`,
        )
        .all(),
      db
        .prepare(
          `SELECT COUNT(*) count
           FROM franchise_assets a
           LEFT JOIN ocr_jobs j ON j.asset_id = a.id
           LEFT JOIN franchise_asset_knowledge k ON k.asset_id = a.id
           WHERE a.asset_type = 'proposal'
             AND a.status = 'active'
             AND COALESCE(a.public_url, '') <> ''
             AND LOWER(COALESCE(a.mime_type, '')) LIKE 'image/%'
             AND j.id IS NULL
             AND COALESCE(k.extraction_status, '') NOT IN ('extracted')`,
        )
        .first(),
      db
        .prepare(
          `SELECT k.id, k.asset_id, k.franchise_id, k.extraction_method, k.extraction_status,
                  COALESCE(k.source_text_preview, SUBSTR(COALESCE(k.source_text, ''), 1, 900)) source_text_preview,
                  COALESCE(NULLIF(k.source_text_length, 0), LENGTH(COALESCE(k.source_text, ''))) text_length,
                  k.structured_data, k.updated_at, f.brand_name, f.slug,
                  COALESCE(a.display_order, 0) display_order, a.public_url, a.legacy_url,
                  (
                    SELECT s.id
                    FROM listing_edit_suggestions s
                    WHERE s.franchise_id = k.franchise_id
                      AND s.field_name = 'proposal_extraction'
                    ORDER BY s.created_at DESC
                    LIMIT 1
                  ) suggestion_id,
                  (
                    SELECT s.status
                    FROM listing_edit_suggestions s
                    WHERE s.franchise_id = k.franchise_id
                      AND s.field_name = 'proposal_extraction'
                    ORDER BY s.created_at DESC
                    LIMIT 1
                  ) suggestion_status
           FROM franchise_asset_knowledge k
           LEFT JOIN franchises f ON f.id = k.franchise_id
           LEFT JOIN franchise_assets a ON a.id = k.asset_id
           WHERE k.extraction_status IN ('extracted', 'needs_ocr', 'failed')
           ORDER BY k.updated_at DESC
           LIMIT 120`,
        )
        .all(),
      db
        .prepare(
          `SELECT id, status, target_count, assigned_count, processed_count, succeeded_count,
                  failed_count, needs_review_count, skipped_count, scheduler_provider_key,
                  scheduler_external_id, scheduler_trigger_status, scheduler_trigger_delay_seconds,
                  scheduler_trigger_due_at, scheduler_last_triggered_at, last_message, started_at,
                  last_run_at, completed_at, cancelled_at, created_at, updated_at
           FROM ocr_batch_runs
           ORDER BY created_at DESC
           LIMIT 8`,
        )
        .all(),
      getActiveOcrRunLease(db),
      getOcrWorkerUsage(db, env),
      getOcrEnrichmentQueue(db),
    ]);
    const refreshedBatches = [];
    for (const batch of batches.results || []) {
      if (["queued", "running"].includes(batch.status)) {
        refreshedBatches.push(await refreshBatchProgress(db, batch.id));
      } else {
        refreshedBatches.push(maskBatchRow(batch));
      }
    }
    return {
      admin_only: false,
      migration_required: false,
      counts: Object.fromEntries((counts.results || []).map((row) => [row.status, Number(row.count || 0)])),
      recent: (recent.results || []).map(maskJobRow),
      results: (results.results || []).map(maskResultRow),
      batches: refreshedBatches.filter(Boolean),
      enqueue_candidates: Number(candidates?.count || 0),
      active_run_lease: activeRunLease,
      worker_usage: workerUsage,
      enrichment_queue: enrichmentQueue,
    };
  } catch (error) {
    if (JOB_TABLE_ERROR.test(error?.message || "")) {
      return { admin_only: false, migration_required: true, counts: {}, recent: [], results: [], enqueue_candidates: 0, worker_usage: null };
    }
    throw error;
  }
}

export async function handleEnqueueOcrJobs(db, auth, data) {
  assertAdmin(auth);
  const limit = Math.min(Math.max(Number(data.limit || 50), 1), MAX_ENQUEUE_LIMIT);
  const rows = await db
    .prepare(
      `SELECT a.id asset_id, a.franchise_id, COALESCE(a.public_url, a.legacy_url) source_url,
              a.mime_type, COALESCE(a.display_order, 0) display_order
       FROM franchise_assets a
       LEFT JOIN ocr_jobs j ON j.asset_id = a.id
       LEFT JOIN franchise_asset_knowledge k ON k.asset_id = a.id
       WHERE a.asset_type = 'proposal'
         AND a.status = 'active'
         AND COALESCE(a.public_url, a.legacy_url, '') <> ''
         AND LOWER(COALESCE(a.mime_type, '')) LIKE 'image/%'
         AND (? IS NULL OR a.franchise_id = ?)
         AND (? = 1 OR j.id IS NULL)
         AND j.error_message IS NOT ?
         AND (? = 1 OR COALESCE(k.extraction_status, '') NOT IN ('extracted'))
       ORDER BY a.franchise_id, COALESCE(a.display_order, 0), a.created_at
       LIMIT ?`,
    )
    .bind(textOrNull(data.franchise_id), textOrNull(data.franchise_id), data.force ? 1 : 0, EFFECT_PENDING, data.force ? 1 : 0, limit)
    .all();

  const statements = [];
  const nowPriority = Number(data.priority || 100);
  let currentFranchiseId = "";
  let franchiseIndex = -1;
  for (const row of rows.results || []) {
    if (!isSafeExternalUrl(row.source_url)) continue;
    if (row.franchise_id !== currentFranchiseId) {
      currentFranchiseId = row.franchise_id;
      franchiseIndex += 1;
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO ocr_jobs (
             id, asset_id, franchise_id, status, priority, source_url, mime_type, requested_by_user_id
           ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
           ON CONFLICT(asset_id) DO UPDATE SET
             status = CASE WHEN ? = 1 THEN 'pending' ELSE ocr_jobs.status END,
             priority = excluded.priority,
             source_url = excluded.source_url,
             mime_type = excluded.mime_type,
             error_message = CASE WHEN ? = 1 THEN NULL ELSE ocr_jobs.error_message END,
             requested_by_user_id = excluded.requested_by_user_id,
             updated_at = CURRENT_TIMESTAMP
           WHERE ocr_jobs.error_message IS NOT ?`,
        )
        .bind(
          `ocrjob_${randomId()}`,
          row.asset_id,
          row.franchise_id,
          nowPriority + (franchiseIndex * 1000) + Number(row.display_order || 0),
          row.source_url,
          row.mime_type || null,
          auth.id,
          data.force ? 1 : 0,
          data.force ? 1 : 0,
          EFFECT_PENDING,
        ),
    );
  }

  statements.push(auditStatement(db, "dashboard.ocr_jobs.enqueue", "ocr_jobs", null, {
    requested: (rows.results || []).length,
    inserted_or_refreshed: statements.length,
    franchise_id: textOrNull(data.franchise_id),
    force: Boolean(data.force),
  }, auth.id));
  const enqueued = Math.max(0, statements.length - 1);
  statements.push(...unreservedObjectStatements(db, (rows.results || []).map((row) => row.source_url)));
  if (statements.length) await db.batch(statements);
  return jsonResponse({ success: true, enqueued });
}

export async function handleRunOcrJobs(db, auth, data, env, options = {}) {
  assertAdmin(auth);
  const maxJobs = Math.min(Math.max(Number(data.max_jobs || 1), 1), MAX_RUN_LIMIT);
  if (!textOrNull(data.batch_id) && maxJobs > 1) {
    const lease = await requireOcrRunLease(db, auth, data.lease_id);
    if (!lease.ok) return lease.response;
  }
  const result = await runOcrJobs(db, env, auth, { ...options, maxJobs, batchId: data.batch_id });
  return jsonResponse({ success: true, ...result });
}

export async function handleRunOcrDryRun(db, auth, data, env, options = {}) {
  assertAdmin(auth);
  if (!textOrNull(env.OCR_KEY)) {
    return jsonResponse({
      success: false,
      error: "OCR_KEY_REQUIRED",
      message: "Tambahkan Cloudflare Pages secret OCR_KEY sebelum menjalankan dry-run OCR.",
    }, { status: 400 });
  }

  const providers = await loadRunnableProviders(db);
  if (!providers.length) {
    return jsonResponse({
      success: false,
      error: "OCR_PROVIDER_REQUIRED",
      message: "Aktifkan minimal satu provider OCR yang sudah memiliki credential sebelum menjalankan dry-run.",
    }, { status: 400 });
  }

  const prepared = await prepareOneDryRunJob(db, auth, data);
  if (prepared.held) {
    return jsonResponse({
      success: false,
      error: "OCR_JOB_HELD",
      message: "Proposal ini punya job OCR yang tertahan karena hasilnya belum pasti. Periksa manual sebelum dry-run.",
    }, { status: 409 });
  }
  if (!prepared.job) {
    return jsonResponse({
      success: false,
      error: "OCR_DRY_RUN_NO_CANDIDATE",
      message: "Belum ada proposal gambar yang bisa dipakai untuk dry-run OCR.",
    }, { status: 404 });
  }

  const result = await runOcrJobs(db, env, auth, { ...options, maxJobs: 1, jobId: prepared.job.id });
  return jsonResponse({
    success: true,
    dry_run: true,
    enqueued: prepared.enqueued ? 1 : 0,
    target_job: maskJobRow(prepared.job),
    ...result,
  });
}

export async function handleSearchOcrResults(db, auth, data) {
  assertAdmin(auth);
  const limit = Math.min(Math.max(Number(data.limit || 40), 1), 100);
  const offset = Math.min(Math.max(Number(data.offset || 0), 0), 5000);
  const status = textOrNull(data.status) || "all";
  const franchiseId = textOrNull(data.franchise_id);
  const assetId = textOrNull(data.asset_id);
  const query = textOrNull(data.query);
  const where = ["k.extraction_status IN ('extracted', 'needs_ocr', 'failed')"];
  const binds = [];

  if (assetId) {
    where.push("k.asset_id = ?");
    binds.push(assetId);
  }
  if (status !== "all") {
    where.push("k.extraction_status = ?");
    binds.push(status);
  }
  if (franchiseId) {
    where.push("k.franchise_id = ?");
    binds.push(franchiseId);
  }
  if (query) {
    const like = `%${query.toLowerCase()}%`;
    where.push(`(
      LOWER(COALESCE(f.brand_name, '')) LIKE ?
      OR LOWER(COALESCE(f.slug, '')) LIKE ?
      OR LOWER(COALESCE(k.source_text_preview, k.source_text, '')) LIKE ?
      OR LOWER(COALESCE(k.structured_data, '')) LIKE ?
    )`);
    binds.push(like, like, like, like);
  }

  const whereSql = where.join(" AND ");
  const count = await bindStatement(db
    .prepare(
      `SELECT COUNT(*) count
       FROM franchise_asset_knowledge k
       LEFT JOIN franchises f ON f.id = k.franchise_id
       LEFT JOIN franchise_assets a ON a.id = k.asset_id
       WHERE ${whereSql}`,
    ), binds)
    .first();
  const rows = await bindStatement(db
    .prepare(
      `SELECT k.id, k.asset_id, k.franchise_id, k.extraction_method, k.extraction_status,
              COALESCE(k.source_text_preview, SUBSTR(COALESCE(k.source_text, ''), 1, 900)) source_text_preview,
              COALESCE(NULLIF(k.source_text_length, 0), LENGTH(COALESCE(k.source_text, ''))) text_length,
              k.structured_data, k.updated_at, f.brand_name, f.slug,
              COALESCE(a.display_order, 0) display_order, a.public_url, a.legacy_url,
              (
                SELECT s.id
                FROM listing_edit_suggestions s
                WHERE s.franchise_id = k.franchise_id
                  AND s.field_name = 'proposal_extraction'
                ORDER BY s.created_at DESC
                LIMIT 1
              ) suggestion_id,
              (
                SELECT s.status
                FROM listing_edit_suggestions s
                WHERE s.franchise_id = k.franchise_id
                  AND s.field_name = 'proposal_extraction'
                ORDER BY s.created_at DESC
                LIMIT 1
              ) suggestion_status
       FROM franchise_asset_knowledge k
       LEFT JOIN franchises f ON f.id = k.franchise_id
       LEFT JOIN franchise_assets a ON a.id = k.asset_id
       WHERE ${whereSql}
       ORDER BY COALESCE(f.brand_name, k.franchise_id), COALESCE(a.display_order, 0), k.updated_at DESC
       LIMIT ? OFFSET ?`,
    ), [...binds, limit, offset])
    .all();
  const total = Number(count?.count || 0);
  const results = (rows.results || []).map(maskResultRow);
  return jsonResponse({
    success: true,
    results,
    total,
    limit,
    offset,
    has_more: offset + results.length < total,
    filters: { query: query || "", status, franchise_id: franchiseId || "", asset_id: assetId || "" },
  });
}

export async function handleSearchOcrJobs(db, auth, data) {
  assertAdmin(auth);
  const limit = Math.min(Math.max(Number(data.limit || 120), 1), 120);
  const offset = Math.min(Math.max(Number(data.offset || 0), 0), 5000);
  const status = textOrNull(data.status) || "all";
  const franchiseId = textOrNull(data.franchise_id);

  if (status === "unqueued") {
    return searchUnqueuedOcrAssets(db, { franchiseId, limit, offset, status });
  }

  const where = [];
  const binds = [];
  if (status !== "all") {
    where.push("j.status = ?");
    binds.push(status);
  }
  if (franchiseId) {
    where.push("j.franchise_id = ?");
    binds.push(franchiseId);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const count = await bindStatement(db
    .prepare(
      `SELECT COUNT(*) count
       FROM ocr_jobs j
       ${whereSql}`,
    ), binds)
    .first();
  const rows = await bindStatement(db
    .prepare(
      `SELECT j.id, j.asset_id, j.franchise_id, j.status, j.provider_key, j.attempt_count,
              j.error_message, j.created_at, j.updated_at, j.batch_id, f.brand_name, f.slug,
              COALESCE(a.display_order, 0) display_order,
              COALESCE(j.source_url, a.public_url, a.legacy_url) source_url
       FROM ocr_jobs j
       LEFT JOIN franchises f ON f.id = j.franchise_id
       LEFT JOIN franchise_assets a ON a.id = j.asset_id
       ${whereSql}
       ORDER BY COALESCE(f.brand_name, j.franchise_id), COALESCE(a.display_order, 0), j.updated_at DESC
       LIMIT ? OFFSET ?`,
    ), [...binds, limit, offset])
    .all();
  const total = Number(count?.count || 0);
  const jobs = (rows.results || []).map(maskJobRow);
  return jsonResponse({
    success: true,
    jobs,
    total,
    limit,
    offset,
    has_more: offset + jobs.length < total,
    filters: { status, franchise_id: franchiseId || "" },
  });
}

async function searchUnqueuedOcrAssets(db, options) {
  const where = [
    "a.asset_type = 'proposal'",
    "a.status = 'active'",
    "COALESCE(a.public_url, a.legacy_url, '') <> ''",
    "LOWER(COALESCE(a.mime_type, '')) LIKE 'image/%'",
    "j.id IS NULL",
    "COALESCE(k.extraction_status, '') NOT IN ('extracted')",
  ];
  const binds = [];
  if (options.franchiseId) {
    where.push("a.franchise_id = ?");
    binds.push(options.franchiseId);
  }
  const whereSql = where.join(" AND ");
  const count = await bindStatement(db
    .prepare(
      `SELECT COUNT(*) count
       FROM franchise_assets a
       LEFT JOIN ocr_jobs j ON j.asset_id = a.id
       LEFT JOIN franchise_asset_knowledge k ON k.asset_id = a.id
       WHERE ${whereSql}`,
    ), binds)
    .first();
  const rows = await bindStatement(db
    .prepare(
      `SELECT a.id asset_id, a.franchise_id, COALESCE(a.public_url, a.legacy_url) source_url,
              COALESCE(a.display_order, 0) display_order, a.created_at, a.updated_at,
              f.brand_name, f.slug
       FROM franchise_assets a
       LEFT JOIN ocr_jobs j ON j.asset_id = a.id
       LEFT JOIN franchise_asset_knowledge k ON k.asset_id = a.id
       LEFT JOIN franchises f ON f.id = a.franchise_id
       WHERE ${whereSql}
       ORDER BY COALESCE(f.brand_name, a.franchise_id), COALESCE(a.display_order, 0), a.created_at
       LIMIT ? OFFSET ?`,
    ), [...binds, options.limit, options.offset])
    .all();
  const total = Number(count?.count || 0);
  const jobs = (rows.results || []).map(maskUnqueuedJobRow);
  return jsonResponse({
    success: true,
    jobs,
    total,
    limit: options.limit,
    offset: options.offset,
    has_more: options.offset + jobs.length < total,
    filters: { status: options.status, franchise_id: options.franchiseId || "" },
  });
}

export async function runOcrJobs(db, env, auth, options = {}) {
  if (!textOrNull(env.OCR_KEY)) throw new Error("Tambahkan Cloudflare Pages secret OCR_KEY sebelum menjalankan OCR.");
  const maxJobs = Math.min(Math.max(Number(options.maxJobs || 1), 1), MAX_RUN_LIMIT);
  const jobs = await claimPendingJobs(db, maxJobs, options.jobId, options.batchId);
  const processed = [];
  let claimedIndex = 0;
  let providerCount = 0;
  while (claimedIndex < jobs.length) {
    const providerState = await loadRunnableProviderState(db);
    providerCount = Math.max(providerCount, Number(providerState.providers?.length || 0));
    const concurrency = concurrentOcrJobLimit(providerState, jobs.length - claimedIndex, options);
    const wave = jobs.slice(claimedIndex, claimedIndex + concurrency);
    const waveResults = concurrency > 1
      ? await Promise.all(wave.map((job, index) => processJob(db, env, auth, job, rotateProviderState(providerState, index), options)))
      : [await processJob(db, env, auth, wave[0], providerState, options)];
    processed.push(...waveResults);
    claimedIndex += wave.length;
    const pause = waveResults.find(isPausedResult);
    if (pause) {
      await releaseUnprocessedJobs(db, jobs.slice(claimedIndex), pause.note);
      break;
    }
  }
  const pause = processed.find(isPausedResult);
  const batch = options.batchId ? await refreshBatchProgress(db, options.batchId, batchProgressOptions(processed, pause)) : null;
  return {
    processed_count: processed.filter((item) => !isPausedResult(item) && !isClaimLostResult(item)).length,
    unresolved_count: processed.filter((item) => item.status === "unresolved").length,
    processed,
    provider_count: processed.length ? Math.max(providerCount, Number(processed[processed.length - 1]?.provider_count || 0)) : providerCount,
    batch,
  };
}

function concurrentOcrJobLimit(providerState, remainingJobs, options = {}) {
  if (options.jobId) return 1;
  const providers = Array.isArray(providerState?.providers) ? providerState.providers : [];
  if (providers.length <= 1) return 1;
  return Math.max(1, Math.min(Number(remainingJobs || 1), providers.length, MAX_RUN_LIMIT));
}

function rotateProviderState(providerState, offset) {
  const providers = Array.isArray(providerState?.providers) ? providerState.providers : [];
  if (providers.length <= 1) return providerState;
  const start = Math.abs(Number(offset || 0)) % providers.length;
  return {
    ...providerState,
    providers: providers.slice(start).concat(providers.slice(0, start)),
  };
}

async function loadRunnableProviderState(db) {
  const result = await db
    .prepare(
      `SELECT *
       FROM ocr_provider_configs
       WHERE is_enabled = 1
         AND COALESCE(api_key, '') <> ''
         AND COALESCE(health_status, 'ready') IN ('ready', 'cooldown', 'exhausted')
       ORDER BY priority, display_name`,
    )
    .all();
  const rows = result.results || [];
  const now = new Date();
  const providers = rows.filter((provider) => {
    if (provider.health_status === "exhausted" && !providerQuotaCanReset(provider, now)) return false;
    const cooldownUntil = provider.cooldown_until ? new Date(provider.cooldown_until) : null;
    return !cooldownUntil || cooldownUntil <= now;
  });
  const exhaustedCount = rows.filter((provider) => provider.health_status === "exhausted").length;
  const cooldowns = rows
    .map((provider) => provider.cooldown_until ? new Date(provider.cooldown_until) : null)
    .filter((date) => date && date > now)
    .sort((a, b) => a.getTime() - b.getTime());
  return {
    providers,
    configuredCount: rows.length,
    exhaustedCount,
    cooldownUntil: cooldowns.length ? cooldowns[0].toISOString() : "",
  };
}

async function loadRunnableProviders(db) {
  return (await loadRunnableProviderState(db)).providers;
}

async function prepareOneDryRunJob(db, auth, data) {
  const scopedFranchiseId = textOrNull(data.franchise_id);
  const candidate = await db
    .prepare(
      `SELECT a.id asset_id, a.franchise_id, COALESCE(a.public_url, a.legacy_url) source_url,
              a.mime_type, COALESCE(a.display_order, 0) display_order
       FROM franchise_assets a
       LEFT JOIN ocr_jobs j ON j.asset_id = a.id
       LEFT JOIN franchise_asset_knowledge k ON k.asset_id = a.id
       WHERE a.asset_type = 'proposal'
         AND a.status = 'active'
         AND COALESCE(a.public_url, a.legacy_url, '') <> ''
         AND LOWER(COALESCE(a.mime_type, '')) LIKE 'image/%'
         AND (? IS NULL OR a.franchise_id = ?)
         AND j.error_message IS NOT ?
         AND COALESCE(k.extraction_status, '') NOT IN ('extracted')
       ORDER BY a.franchise_id, COALESCE(a.display_order, 0), a.created_at
       LIMIT 1`,
    )
    .bind(scopedFranchiseId, scopedFranchiseId, EFFECT_PENDING)
    .first();

  if (!candidate || !isSafeExternalUrl(candidate.source_url)) {
    const pending = await db
      .prepare(
        `SELECT j.id, j.asset_id, j.franchise_id, j.source_url, j.mime_type, j.status,
                j.provider_key, j.attempt_count, j.error_message, j.created_at, j.updated_at,
                f.brand_name
         FROM ocr_jobs j
         LEFT JOIN franchises f ON f.id = j.franchise_id
         WHERE j.status = 'pending'
           AND (? IS NULL OR j.franchise_id = ?)
         ORDER BY j.priority, j.created_at
         LIMIT 1`,
      )
      .bind(scopedFranchiseId, scopedFranchiseId)
      .first();
    if (pending) return { job: pending, enqueued: false };
    const held = await db
      .prepare("SELECT id FROM ocr_jobs WHERE status = 'running' AND error_message IS ? AND (? IS NULL OR franchise_id = ?) LIMIT 1")
      .bind(EFFECT_PENDING, scopedFranchiseId, scopedFranchiseId)
      .first();
    return { job: null, enqueued: false, held: Boolean(held) };
  }

  await db.batch([
    db
      .prepare(
        `INSERT INTO ocr_jobs (
           id, asset_id, franchise_id, status, priority, source_url, mime_type, requested_by_user_id
         ) VALUES (?, ?, ?, 'pending', 1, ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET
           status = 'pending',
           priority = 1,
           source_url = excluded.source_url,
           mime_type = excluded.mime_type,
           error_message = NULL,
           requested_by_user_id = excluded.requested_by_user_id,
           updated_at = CURRENT_TIMESTAMP
         WHERE ocr_jobs.error_message IS NOT ?`,
      )
      .bind(`ocrdry_${randomId()}`, candidate.asset_id, candidate.franchise_id, candidate.source_url, candidate.mime_type || null, auth.id, EFFECT_PENDING),
    ...unreservedObjectStatements(db, [candidate.source_url]),
    auditStatement(db, "dashboard.ocr_jobs.dry_run_prepare", "franchise_assets", candidate.asset_id, {
      franchise_id: candidate.franchise_id,
      source_url: candidate.source_url,
    }, auth.id),
  ]);

  const job = await db
    .prepare(
      `SELECT j.id, j.asset_id, j.franchise_id, j.source_url, j.mime_type, j.status,
              j.provider_key, j.attempt_count, j.error_message, j.created_at, j.updated_at,
              f.brand_name
       FROM ocr_jobs j
       LEFT JOIN franchises f ON f.id = j.franchise_id
       WHERE j.asset_id = ?
       LIMIT 1`,
    )
    .bind(candidate.asset_id)
    .first();
  if (job?.status === "running" && job.error_message === EFFECT_PENDING) return { job: null, enqueued: false, held: true };
  return { job, enqueued: true };
}

async function processJob(db, env, auth, job, providerState, options) {
  const providers = Array.isArray(providerState) ? providerState : providerState.providers || [];
  try {
    const image = await loadImage(job, options.fetchImpl || fetch);
    const contentHash = await sha256Base64Url(image.bytes);
    // A cache hit is one deadline from the cache row to the commit and its reconciliation.
    const cacheRun = writeClock();
    const cacheHit = await cacheRun(() => db.prepare("SELECT * FROM ocr_content_cache WHERE content_hash = ? LIMIT 1").bind(contentHash).first());
    if (cacheHit) return await finishFromCache(db, env, auth, job, cacheHit, contentHash, cacheRun);

    if (!providers.length) {
      if (providerState?.configuredCount && providerState?.exhaustedCount) {
        const message = "Semua provider OCR aktif sedang kehabisan kuota harian/bulanan. Batch dijeda; aktifkan provider OCR lain untuk lanjut sekarang, atau tunggu kuota provider reset.";
        await pauseJob(db, job, message);
        return processedResult(job, "paused", "", 0, PAUSE_QUOTA_NOTE, providers.length, message);
      }
      if (providerState?.configuredCount && providerState?.cooldownUntil) {
        const message = `Semua provider OCR aktif sedang cooldown/rate limit. Batch dijeda sampai ${providerState.cooldownUntil}.`;
        await pauseJob(db, job, message);
        return processedResult(job, "paused", "", 0, PAUSE_RATE_LIMIT_NOTE, providers.length, message);
      }
      await failJob(db, job, "Belum ada provider OCR aktif yang siap dipakai.");
      return processedResult(job, "failed", "", 0, "NO_PROVIDER", providers.length);
    }

    let lastError = null;
    let textTooShortCount = 0;
    let hardFailureCount = 0;
    let rateLimitPauseCount = 0;
    let quotaPauseCount = 0;
    for (const provider of providers) {
      const quota = await prepareQuota(db, provider);
      if (!quota.allowed && quota.stale) {
        // The period cannot be shown to be running: nothing is charged or sent, and a later run prepares it again.
        quotaPauseCount += 1;
        lastError = providerAttemptError("OCR_PROVIDER_PERIOD_UNPROVEN", "Periode kuota atau trial provider OCR belum bisa dipastikan. Job dicoba lagi pada run berikutnya.", null, 0);
        continue;
      }
      if (!quota.allowed) {
        quotaPauseCount += 1;
        lastError = providerAttemptError("OCR_PROVIDER_QUOTA_EXHAUSTED", providerQuotaExhaustedMessage(provider, quota.reason), null, 0);
        if (!await renewOcrJobClaim(db, job)) return claimLostResult(job);
        await db.batch([
          attemptStatement(db, job.id, provider.provider_key, "quota_exhausted", null, null, 0, "OCR_PROVIDER_QUOTA_EXHAUSTED", providerQuotaExhaustedMessage(provider, quota.reason)),
          providerHealthStatement(db, provider.provider_key, "exhausted", providerQuotaExhaustedMessage(provider, quota.reason)),
        ]);
        continue;
      }
      const rateLimit = await prepareRateLimit(db, provider);
      if (!rateLimit.allowed) {
        rateLimitPauseCount += 1;
      if (!await renewOcrJobClaim(db, job)) return claimLostResult(job);
      await db.batch([
          attemptStatement(db, job.id, provider.provider_key, "skipped", null, null, 0, "OCR_PROVIDER_RATE_LIMITED", rateLimit.reason),
          providerCooldownStatement(db, provider.provider_key, rateLimit.cooldownUntil, rateLimit.reason),
        ]);
        continue;
      }

      // The mark and the unit are recorded before the provider is asked.
      const barrier = await holdJob(db, job, { provider, contentHash, quota, dailyCap: options.dailyCap });
      if (barrier.state === "claim_lost") return claimLostResult(job);
      if (barrier.state === "day_spent") {
        const message = "Batas harian worker OCR tercapai. Batch dijeda dan dilanjutkan setelah hari UTC berganti.";
        await pauseJob(db, job, message);
        return processedResult(job, "paused", "", 0, PAUSE_QUOTA_NOTE, providers.length, message);
      }
      if (barrier.state === "exhausted") {
        quotaPauseCount += 1;
        lastError = providerAttemptError("OCR_PROVIDER_QUOTA_EXHAUSTED", providerQuotaExhaustedMessage(provider), null, 0);
        continue;
      }

      const started = Date.now();
      let unproven = false;
      let dispatched = false;
      let result;
      // Only the call is caught. Nothing it throws says what a sent request did: after dispatch that is unknown,
      // before it nothing was sent.
      try {
        const send = options.fetchImpl;
        result = await callOcrProvider(provider, image, env, {
          ...options,
          // Credentials and signing are done by now: the unit is proven current last, with nothing awaited after.
          fetchImpl: async (address, init) => {
            unproven = true;
            const stillOpen = await dispatchWindow(db, barrier);
            if (!stillOpen?.()) throw new Error("OCR_DISPATCH_UNPROVEN");
            unproven = false;
            dispatched = true;
            return send ? send(address, init) : fetch(address, init);
          },
        });
      } catch (_error) {
        result = { outcome: dispatched ? "unknown" : "not_sent" };
      }
      // Counted but not proven current when it was to leave: nothing is settled, returned or asked elsewhere.
      if (unproven) throw new UnresolvedCommit();
      const latency = Date.now() - started;
      if (result.outcome === "text") {
        // From here nothing else is asked of a provider: a failure leaves this job held.
        const text = result.text.slice(0, CACHE_TEXT_CHARS);
        // The cached text belongs to a live document and this run's claim; the reservation records both.
        const actorUserId = effectiveActorUserId(auth, job);
        const sourceLive = [
          { sql: "EXISTS (SELECT 1 FROM franchise_assets WHERE id = ? AND status <> 'deleted')", params: [job.asset_id] },
          ...(actorUserId ? [activeActorCondition(actorUserId)] : []),
        ];
        // One deadline for both text objects, the link and its reconciliation.
        const run = writeClock();
        if (!await run(() => renewOcrJobClaim(db, job))) return claimLostResult(job);
        const storedText = await storeOcrTextObject(env, {
          run,
          reserve: (key) => reserveObjectWrite(db, {
            key,
            userId: actorUserId,
            franchiseId: job.franchise_id,
            requires: [...sourceLive, claimCondition(job)],
          }),
          text,
          franchiseId: job.franchise_id,
          assetId: job.asset_id,
          contentHash,
          kind: "ocr-cache",
          revision: job.claimStartedAt,
          method: `ocr_${provider.provider_key}_v1`,
        });
        const knowledgeStatements = await successStatements(db, env, auth, job, {
          contentHash,
          providerKey: provider.provider_key,
          text,
          textLength: text.length,
          method: `ocr_${provider.provider_key}_v1`,
          run,
        });
        // A plain insert: of two runs for the same content exactly one records it.
        const cached = {
          content_hash: contentHash,
          provider_key: provider.provider_key,
          text: storedText.legacyText,
          text_r2_bucket: storedText.bucket,
          text_r2_key: storedText.key,
          text_length: storedText.length,
        };
        const cacheInsert = db
            .prepare(
              `INSERT INTO ocr_content_cache (
                 content_hash, source_url, mime_type, text, text_r2_bucket, text_r2_key,
                 text_preview, provider_key, confidence, text_length
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              contentHash,
              job.source_url,
              image.mimeType,
              cached.text,
              cached.text_r2_bucket,
              cached.text_r2_key,
              storedText.preview,
              cached.provider_key,
              null,
              cached.text_length,
            );
        const inserted = oneChange(db);
        const addressGuard = unreservedObjectStatements(db, [job.source_url]);
        const cachePointer = cacheRecorded(cached);
        const cacheStatements = linkedWriteStatements(db, storedText.reservation || null, {
          requires: sourceLive,
          writes: [cacheInsert, ...inserted, ...addressGuard],
          pointer: cachePointer,
        });
        const spent = [providerHealthStatement(db, provider.provider_key, "ready", null)];
        if (!await run(() => renewOcrJobClaim(db, job))) return claimLostResult(job);
        const claim = claimStatements(db, job);
        const terminal = successTerminalStatements(db, auth, job, {
          assetId: job.asset_id,
          franchiseId: job.franchise_id,
          contentHash,
          providerKey: provider.provider_key,
          textLength: text.length,
        });
        try {
          await commitJob(db, run, {
            statements: [
              ...claim,
              ...cacheStatements,
              attemptStatement(db, job.id, provider.provider_key, "succeeded", result.httpStatus || null, latency, text.length, null, null),
              ...spent,
              ...knowledgeStatements,
              ...terminal,
            ],
            exact: [...claim, cacheInsert, ...inserted, ...addressGuard, ...cacheStatements.exact, ...knowledgeStatements.exact, ...terminal.exact],
            proof: [
              jobSaved(job, contentHash),
              cachePointer,
              knowledgeStatements.proof,
              ...dropped([storedText.reservation, knowledgeStatements.reservation]),
            ],
          });
        } catch (error) {
          // Only a definite rollback may fall back to another run's value.
          if (!rolledBack(error)) throw error;
          const winner = await run(() => db.prepare("SELECT * FROM ocr_content_cache WHERE content_hash = ? LIMIT 1").bind(contentHash).first());
          if (!winner || (storedText.key && winner.text_r2_key === storedText.key)) throw error;
          // Another run recorded this content first. Its value is used; this run's objects stay reserved.
          return await finishFromCache(db, env, auth, job, winner, contentHash, run, spent);
        }
        return processedResult(job, "succeeded", provider.provider_key, text.length, "provider");
      }

      const failure = providerFailure(result);
      const { effect } = failure;
      lastError = failure;
      const textTooShort = isTextTooShortFailure(failure);
      const quotaFailure = isQuotaFailure(failure);
      const rateLimitFailure = isRateLimitFailure(failure);
      if (textTooShort) textTooShortCount += 1;
      else if (rateLimitFailure) rateLimitPauseCount += 1;
      else if (quotaFailure) quotaPauseCount += 1;
      else hardFailureCount += 1;
      const failureStatements = [
        attemptStatement(
          db,
          job.id,
          provider.provider_key,
          textTooShort ? "skipped" : quotaFailure && effect !== "unknown" ? "quota_exhausted" : "failed",
          failure.httpStatus || null,
          latency,
          Number(failure.textLength || 0),
          failure.code || "OCR_PROVIDER_FAILED",
          cleanError(failure.message),
        ),
      ];
      if (textTooShort) {
        failureStatements.push(providerHealthStatement(db, provider.provider_key, "ready", null));
      } else {
        failureStatements.push(rateLimitFailure
          ? providerCooldownStatement(db, provider.provider_key, nextRateCooldown(provider), cleanError(failure.message))
          : providerHealthStatement(db, provider.provider_key, quotaFailure && effect !== "unknown" ? "exhausted" : "ready", cleanError(failure.message)));
      }
      // An unknown effect keeps the mark: the call is never repeated, and no other provider is asked.
      if (effect === "unknown") {
        await writeClock()(() => db.batch(failureStatements));
        throw new UnresolvedCommit();
      }
      if (!await renewOcrJobClaim(db, job)) return claimLostResult(job);
      await clearHold(db, job, failureStatements, effect === "short" ? null : barrier.reservation);
    }

    if (rateLimitPauseCount > 0 && hardFailureCount === 0) {
      const message = cleanError(lastError?.message || "Provider OCR terkena rate limit. Batch dijeda dan job akan dicoba lagi setelah cooldown.");
      await pauseJob(db, job, message);
      return processedResult(job, "paused", "", 0, PAUSE_RATE_LIMIT_NOTE, providers.length, message);
    }

    if (quotaPauseCount > 0 && hardFailureCount === 0) {
      const message = cleanError(lastError?.message || "Kuota provider OCR habis. Batch dijeda; aktifkan provider OCR lain untuk lanjut sekarang, atau tunggu kuota provider reset.");
      await pauseJob(db, job, message);
      return processedResult(job, "paused", "", 0, PAUSE_QUOTA_NOTE, providers.length, message);
    }

    if (lastError && isRateLimitFailure(lastError)) {
      const message = cleanError(lastError.message || "Provider OCR terkena rate limit. Batch dijeda dan job akan dicoba lagi setelah cooldown.");
      await pauseJob(db, job, message);
      return processedResult(job, "paused", "", 0, PAUSE_RATE_LIMIT_NOTE, providers.length, message);
    }

    if (lastError && isQuotaFailure(lastError)) {
      const message = cleanError(lastError.message || "Kuota provider OCR habis. Batch dijeda; aktifkan provider OCR lain untuk lanjut sekarang, atau tunggu kuota provider reset.");
      await pauseJob(db, job, message);
      return processedResult(job, "paused", "", 0, PAUSE_QUOTA_NOTE, providers.length, message);
    }

    if (textTooShortCount > 0 && hardFailureCount === 0) {
      const message = "OCR selesai, tetapi halaman brosur ini tidak memiliki teks yang cukup untuk dipakai. Lihat gambar untuk memastikan.";
      if (!await markJobNeedsReview(db, auth, job, message)) return claimLostResult(job);
      return processedResult(job, "needs_review", "", 0, "OCR_TEXT_TOO_SHORT", providers.length);
    }

    await failJob(db, job, lastError?.message || "Semua provider OCR gagal atau sudah mencapai limit.");
    return processedResult(job, "failed", "", 0, cleanError(lastError?.message || "FAILED"), providers.length);
  } catch (error) {
    // A held job, an unknown commit and an expired deadline end the run without another write to the job.
    if (job.held || error instanceof UnresolvedCommit || isDeadline(error)) {
      const note = isDeadline(error) ? "OCR_DEADLINE" : "OCR_COMMIT_UNRESOLVED";
      return processedResult(job, "unresolved", "", 0, note, providers.length, "Hasil OCR belum bisa dipastikan. Job ditahan untuk diperiksa manual dan tidak diulang otomatis.");
    }
    await failJob(db, job, error.message);
    return processedResult(job, "failed", "", 0, cleanError(error.message), providers.length);
  }
}

/** What an answer with nothing to store means, as a fixed diagnostic. Anything unrecognised is unknown. */
function providerFailure({ outcome, httpStatus = null, textLength = 0 }) {
  const failure = (effect, code, message) => Object.assign(providerAttemptError(code, message, httpStatus, textLength), { effect });
  switch (outcome) {
    case "short":
      return failure("short", "OCR_TEXT_TOO_SHORT", "Provider tidak mengembalikan teks yang cukup untuk dipakai.");
    case "refused":
      return failure("refused", "OCR_PROVIDER_HTTP_ERROR", `Provider OCR menolak permintaan (HTTP ${httpStatus}).`);
    case "not_sent":
      return failure("not_sent", "OCR_PROVIDER_NOT_CALLED", "Provider OCR tidak bisa dipanggil. Periksa kredensial dan konfigurasi provider.");
    default:
      return failure("unknown", "OCR_EFFECT_UNKNOWN", `Balasan provider OCR tidak pasti${httpStatus ? ` (HTTP ${httpStatus})` : ""}.`);
  }
}

/** Aborts the batch unless the statement just before it changed exactly one row. */
function oneChange(db) {
  return commitGuard(db, "changes() = 1", []);
}

/**
 * The restart barrier, written under this run's claim and source before a first effect. With a provider it also
 * reserves one usage unit, only while the provider's captured period has capacity and, for a capped run, the day
 * does too. States: `held` (confirmed, with the reservation and what must still hold when the request leaves),
 * `claim_lost`, `exhausted`, `day_spent`; an unconfirmed write that the records do not prove throws, and nothing is
 * sent.
 */
async function holdJob(db, job, { provider = null, contentHash = null, quota = null, dailyCap = null } = {}) {
  const run = writeClock();
  if (!await run(() => renewOcrJobClaim(db, job))) return { state: "claim_lost" };
  const mark = db
    .prepare("UPDATE ocr_jobs SET error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'running' AND started_at = ? AND source_url IS ?")
    .bind(EFFECT_PENDING, job.id, job.claimStartedAt, job.source_url);
  const statements = [mark, ...oneChange(db)];
  const proof = [heldCondition(job)];
  const limits = [];
  const charged = []; // must still hold after the unit is counted
  const day = new Date().toISOString().slice(0, 10);
  let reservation = null;
  let dispatch = null;
  if (provider) {
    reservation = Object.freeze({
      eventId: `ocrusage:${job.id}:${provider.provider_key}:${job.claimStartedAt}`,
      providerKey: provider.provider_key,
      period: quota.period,
      resetAt: quota.resetAt,
      limit: quota.limit,
      trialEndsAt: quota.trialEndsAt,
      requiresPeriod: quota.requiresPeriod,
      capped: dailyCap !== null,
    });
    if (dailyCap !== null) limits.push({ state: "day_spent", sql: `${DAY_UNITS} < ?`, params: [dailyCap] });
    limits.push({ state: "exhausted", sql: CAPACITY, params: periodOf(reservation) });
    const usage = usageStatement(db, reservation.eventId, provider.provider_key, job.id, contentHash, 1, "counted");
    const increment = quotaIncrementStatement(db, provider.provider_key);
    charged.push({ sql: OPEN_PERIOD, params: periodOf(reservation) });
    if (dailyCap !== null) {
      charged.push({
        sql: `EXISTS (SELECT 1 FROM ocr_provider_usage_events WHERE id = ? AND date(created_at) = date('now')) AND ${DAY_UNITS} <= ?`,
        params: [reservation.eventId, dailyCap],
      });
    }
    const guards = (conditions) => conditions.flatMap((condition) => commitGuard(db, condition.sql, condition.params));
    statements.push(...guards(limits), usage, ...oneChange(db), increment, ...oneChange(db), ...guards(charged));
    // A lost reply is read back against the same conditions: an ended period or day authorises nothing.
    proof.push(usageEvent(job, reservation, "counted"), ...charged);
    dispatch = Object.freeze([
      ...proof,
      { sql: "EXISTS (SELECT 1 FROM ocr_jobs WHERE id = ? AND source_url IS ?)", params: [job.id, job.source_url] },
      { sql: COUNTED_UNIT, params: periodOf(reservation) },
    ]);
  }
  const before = job.held;
  // Set before sending: the write may land even when no reply does.
  job.held = true;
  try {
    const replies = await run(() => db.batch(statements));
    if (acknowledged(replies, statements, new Map([[mark, { exact: 1 }]]))) return { state: "held", reservation, dispatch };
  } catch (error) {
    if (rolledBack(error)) {
      job.held = before;
      if (!await run(() => renewOcrJobClaim(db, job))) return { state: "claim_lost" };
      for (const limit of limits) {
        if (!await run(() => db.prepare(`SELECT 1 AS free WHERE ${limit.sql}`).bind(...limit.params).first())) return { state: limit.state };
      }
      // The UTC day turned inside the batch: pause like any ended period.
      if (dailyCap !== null && new Date().toISOString().slice(0, 10) !== day) return { state: "exhausted" };
      throw error;
    }
  }
  if (await proven(db, run, proof)) return { state: "held", reservation, dispatch };
  throw new UnresolvedCommit();
}

/**
 * Lifts the barrier after a confirmed refusal, nothing sent, or a complete answer with nothing to store. `unused`
 * names a reservation that was not spent: its unit goes back only to the period that reserved it. Every step must
 * change exactly its one row and the end state must hold, or the batch rolls back and the job stays held.
 */
async function clearHold(db, job, writes, unused) {
  const clear = db
    .prepare("UPDATE ocr_jobs SET error_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'running' AND started_at = ? AND error_message IS ?")
    .bind(job.id, job.claimStartedAt, EFFECT_PENDING);
  const proof = [{
    sql: "EXISTS (SELECT 1 FROM ocr_jobs WHERE id = ? AND status = 'running' AND started_at = ? AND error_message IS NULL)",
    params: [job.id, job.claimStartedAt],
  }];
  const steps = [clear];
  if (unused) {
    const decrement = db
      .prepare(
        `UPDATE ocr_provider_configs SET quota_used = quota_used - 1, updated_at = CURRENT_TIMESTAMP
         WHERE ${SAME_PERIOD} AND quota_used >= 1 AND (COALESCE(free_quota_limit, 0) = 0 OR ${PERIOD_CURRENT})`,
      )
      .bind(...periodOf(unused));
    const refund = db
      .prepare("UPDATE ocr_provider_usage_events SET status = 'refunded' WHERE id = ? AND provider_key = ? AND job_id = ? AND units = 1 AND status = 'counted'")
      .bind(unused.eventId, unused.providerKey, job.id);
    steps.unshift(decrement, refund);
    proof.push(usageEvent(job, unused, "refunded"));
  }
  const statements = [
    ...writes,
    ...steps.flatMap((step) => [step, ...oneChange(db)]),
    ...proof.flatMap((condition) => commitGuard(db, condition.sql, condition.params)),
  ];
  const run = writeClock();
  try {
    const replies = await run(() => db.batch(statements));
    if (acknowledged(replies, statements, new Map(steps.map((step) => [step, { exact: 1 }])))) {
      job.held = false;
      return;
    }
  } catch (error) {
    if (rolledBack(error)) throw new UnresolvedCommit();
  }
  if (!await proven(db, run, proof)) throw new UnresolvedCommit();
  job.held = false;
}

/** The captured provider, period and boundary, unchanged. */
const SAME_PERIOD = "provider_key = ? AND free_quota_period IS ? AND quota_reset_at IS ?";
/** That period is still running, or the provider is unlimited. */
const OPEN_PERIOD = `EXISTS (SELECT 1 FROM ocr_provider_configs WHERE ${SAME_PERIOD} AND (COALESCE(free_quota_limit, 0) = 0 OR ${PERIOD_CURRENT}))`;
/** The same, with a unit still free. */
const CAPACITY = `EXISTS (SELECT 1 FROM ocr_provider_configs WHERE ${SAME_PERIOD}
  AND (COALESCE(free_quota_limit, 0) = 0 OR (COALESCE(quota_used, 0) < free_quota_limit AND ${PERIOD_CURRENT})))`;

/** The captured period's count, for a limited provider, holds at least the reserved unit and no more than the limit. */
const COUNTED_UNIT = `EXISTS (SELECT 1 FROM ocr_provider_configs WHERE ${SAME_PERIOD} AND (COALESCE(free_quota_limit, 0) = 0
  OR (typeof(free_quota_limit) = 'integer' AND typeof(quota_used) = 'integer' AND quota_used BETWEEN 1 AND free_quota_limit)))`;

/** Time that must remain in a period or capped day beyond what the last read took. */
const DISPATCH_MARGIN_MS = 250;

/**
 * One bounded read, just before transport: the provider still switched on with the limit, period and trial end the
 * unit was reserved under, the held job, its counted unit, and the running period, day and trial. Returns a test, to
 * be called directly before sending, of whether every time that applies still covers the time passed since the read
 * began; null when the read proves nothing.
 */
async function dispatchWindow(db, { reservation, dispatch }) {
  const since = runClock(0);
  const row = await writeClock()(() => db
    .prepare(
      `SELECT CASE WHEN free_quota_limit > 0 AND free_quota_period IN ('daily', 'monthly', 'compute_daily')
          THEN (julianday(quota_reset_at) - julianday('now')) * 86400000.0 END AS period_ms,
        ${reservation.capped ? "(julianday('now', 'start of day', '+1 day') - julianday('now')) * 86400000.0" : "NULL"} AS day_ms,
        (julianday(trial_ends_at) - julianday('now')) * 86400000.0 AS trial_ms
       FROM ocr_provider_configs
       WHERE provider_key = ? AND is_enabled = 1 AND free_quota_limit IS ? AND free_quota_period IS ?
         AND quota_reset_at IS ? AND trial_ends_at IS ? AND ${TRIAL_CURRENT}
         AND ${dispatch.map((condition) => condition.sql).join(" AND ")}`,
    )
    .bind(
      reservation.providerKey, reservation.limit, reservation.period, reservation.resetAt, reservation.trialEndsAt,
      ...dispatch.flatMap((condition) => condition.params),
    )
    .first());
  if (!row) return null;
  // The reservation says which times must be there. The reply never does: an applicable one is a finite number, any
  // other is exactly null.
  const required = {
    period_ms: reservation.requiresPeriod,
    day_ms: reservation.capped,
    trial_ms: reservation.trialEndsAt !== null,
  };
  return () => {
    const spent = -since();
    return Number.isFinite(spent) && spent >= 0 && Object.entries(required).every(([field, needed]) => (needed
      ? Number.isFinite(row[field]) && row[field] > spent + DISPATCH_MARGIN_MS
      : row[field] === null));
  };
}

const periodOf = (reservation) => [reservation.providerKey, reservation.period, reservation.resetAt];

const usageEvent = (job, reservation, status) => ({
  sql: "EXISTS (SELECT 1 FROM ocr_provider_usage_events WHERE id = ? AND provider_key = ? AND job_id = ? AND units = 1 AND status = ?)",
  params: [reservation.eventId, reservation.providerKey, job.id, status],
});

function heldCondition(job) {
  return {
    sql: "EXISTS (SELECT 1 FROM ocr_jobs WHERE id = ? AND status = 'running' AND started_at = ? AND error_message IS ?)",
    params: [job.id, job.claimStartedAt, EFFECT_PENDING],
  };
}

/** Records a job from a cached value: the listing gets its own copy of the text. `spent` records a provider call. */
async function finishFromCache(db, env, auth, job, cached, contentHash, run, spent = []) {
  const text = await run(() => readOcrTextObject(env, cached, "text"));
  if (text.length < MIN_OCR_TEXT_CHARS) throw new Error("Cache OCR tidak memiliki teks yang bisa dipakai.");
  const length = Number(cached.text_length || 0);
  // Marked before the first object or record write. Already marked when a provider was asked.
  if ((await holdJob(db, job)).state === "claim_lost") return claimLostResult(job);
  const knowledgeStatements = await successStatements(db, env, auth, job, {
    contentHash,
    providerKey: cached.provider_key,
    text,
    textLength: length,
    method: `ocr_cache_${cached.provider_key}`,
    run,
  });
  if (!await run(() => renewOcrJobClaim(db, job))) return claimLostResult(job);
  const claim = claimStatements(db, job);
  // Only the row that was read is touched, and it must still be that row when the batch commits.
  const same = cacheRecorded(cached);
  const touch = db.prepare(`UPDATE ocr_content_cache SET last_used_at = CURRENT_TIMESTAMP WHERE ${CACHE_IDENTITY}`).bind(...same.params);
  const touched = oneChange(db);
  const present = commitGuard(db, same.sql, same.params);
  const terminal = successTerminalStatements(db, auth, job, {
    assetId: job.asset_id,
    franchiseId: job.franchise_id,
    contentHash,
    providerKey: cached.provider_key,
    textLength: length,
  });
  await commitJob(db, run, {
    statements: [
      ...claim,
      touch,
      ...touched,
      attemptStatement(db, job.id, cached.provider_key, "cache_hit", null, null, length, null, null),
      ...spent,
      ...knowledgeStatements,
      ...present,
      ...terminal,
    ],
    exact: [...claim, touch, ...touched, ...knowledgeStatements.exact, ...present, ...terminal.exact],
    proof: [
      jobSaved(job, contentHash),
      same,
      knowledgeStatements.proof,
      ...dropped([knowledgeStatements.reservation]),
    ],
  });
  return processedResult(job, "succeeded", cached.provider_key, length, "cache_hit");
}

/**
 * Commits one run's success. Only a complete reply counts; after a thrown or malformed one the records must prove
 * the whole batch, within the same deadline.
 */
async function commitJob(db, run, { statements, exact, proof }) {
  let failure = null;
  try {
    const replies = await run(() => db.batch(statements));
    if (acknowledged(replies, statements, new Map(exact.map((statement) => [statement, { exact: 1 }])))) return;
  } catch (error) {
    failure = error;
  }
  if (await proven(db, run, proof)) return;
  if (failure && rolledBack(failure)) throw failure;
  throw new UnresolvedCommit();
}

/** True only when one read shows every condition; a failed or late read proves nothing. */
async function proven(db, run, conditions) {
  try {
    const row = await run(() => db
      .prepare(`SELECT CASE WHEN ${conditions.map((condition) => `(${condition.sql})`).join(" AND ")} THEN 1 ELSE 0 END AS settled`)
      .bind(...conditions.flatMap((condition) => condition.params))
      .first());
    return row?.settled === 1;
  } catch (_error) {
    return false;
  }
}

/** The job ended under this run's claim with this content. */
function jobSaved(job, contentHash) {
  return {
    sql: "EXISTS (SELECT 1 FROM ocr_jobs WHERE id = ? AND status = 'succeeded' AND started_at = ? AND content_hash = ?)",
    params: [job.id, job.claimStartedAt, contentHash],
  };
}

const CACHE_IDENTITY = "content_hash = ? AND provider_key IS ? AND text_r2_bucket IS ? AND text_r2_key IS ? AND text_length IS ? AND text IS ?";

/** The cache row holds exactly these values. */
function cacheRecorded(row) {
  return {
    sql: `EXISTS (SELECT 1 FROM ocr_content_cache WHERE ${CACHE_IDENTITY})`,
    params: [row.content_hash, row.provider_key ?? null, row.text_r2_bucket ?? null, row.text_r2_key ?? null, row.text_length ?? null, row.text ?? null],
  };
}

function dropped(reservations) {
  return reservations.filter(Boolean).map((reservation) => ({
    sql: "NOT EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE id = ?)",
    params: [reservation.id],
  }));
}

async function successStatements(db, env, auth, job, result) {
  const listing = await result.run(() => loadListing(db, job.franchise_id));
  const candidates = extractProposalCandidatesFromText(result.text);
  const actorUserId = effectiveActorUserId(auth, job);
  return proposalKnowledgeStatements(db, {
      assetId: job.asset_id,
      listing,
      result: {
        method: result.method,
        status: "extracted",
        sourceText: result.text,
        contentHash: result.contentHash,
        pageCount: 1,
        candidates: onlyMissingCandidates(candidates, listing),
      },
      env,
      actorUserId,
      siteId: SITE_FRANCHISEE_ID,
      revision: job.claimStartedAt,
      reserveRequires: [claimCondition(job)],
      run: result.run,
    });
}

/** True only while this run still holds the job. Read `claimStartedAt` when called: renewing changes it. */
function claimCondition(job) {
  return {
    sql: "EXISTS (SELECT 1 FROM ocr_jobs WHERE id = ? AND status = 'running' AND started_at = ?)",
    params: [job.id, job.claimStartedAt],
  };
}

function claimStatements(db, job) {
  const condition = claimCondition(job);
  return commitGuard(db, condition.sql, condition.params);
}

function successTerminalStatements(db, auth, job, result) {
  const actorUserId = effectiveActorUserId(auth, job);
  const update = db
      .prepare(
        `UPDATE ocr_jobs
         SET status = 'succeeded', provider_key = ?, content_hash = ?, attempt_count = attempt_count + 1,
             completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, error_message = NULL
         WHERE id = ? AND status = 'running' AND started_at = ?`,
      )
      .bind(result.providerKey, result.contentHash, job.id, job.claimStartedAt);
  // The batch cannot commit unless the job really ended.
  const saved = jobSaved(job, result.contentHash);
  const guards = commitGuard(db, saved.sql, saved.params);
  const audit = auditStatement(db, "dashboard.ocr_jobs.succeeded", "ocr_jobs", job.id, {
    asset_id: job.asset_id,
    franchise_id: job.franchise_id,
    provider_key: result.providerKey,
    text_length: result.textLength,
  }, actorUserId);
  return Object.assign([update, ...guards, audit], { exact: [update, ...guards] });
}

async function loadListing(db, franchiseId) {
  const row = await db
    .prepare(
      `SELECT id, brand_name, slug,
              outlet_type, location_requirement, total_investment_idr, fee_license_idr,
              estimated_bep_months, royalty_percent, net_profit_percent, support_system
       FROM franchises
       WHERE id = ?
       LIMIT 1`,
    )
    .bind(franchiseId)
    .first();
  if (!row) throw new Error("Listing untuk job OCR tidak ditemukan.");
  return row;
}

async function loadImage(job, fetchImpl) {
  if (!isSafeExternalUrl(job.source_url)) throw new Error("URL aset proposal tidak valid untuk OCR.");
  const response = await fetchImpl(job.source_url, { cf: { cacheTtl: 300 } });
  if (!response.ok) throw new Error(`Aset proposal gagal diambil untuk OCR (${response.status}).`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Aset proposal terlalu besar untuk OCR batch.");
  const mimeType = response.headers.get("content-type")?.split(";")[0] || job.mime_type || "application/octet-stream";
  if (!String(mimeType).toLowerCase().startsWith("image/")) throw new Error("OCR batch saat ini hanya untuk gambar proposal.");
  return {
    sourceUrl: job.source_url,
    bytes,
    base64: arrayBufferToBase64(bytes),
    mimeType,
  };
}

async function prepareRateLimit(db, provider) {
  const windowSeconds = Number(provider.rate_limit_window_seconds || 0);
  const maxRequests = Number(provider.rate_limit_max_requests || 0);
  const now = new Date();
  const cooldownUntil = provider.cooldown_until ? new Date(provider.cooldown_until) : null;
  if (cooldownUntil && cooldownUntil > now) {
    return {
      allowed: false,
      cooldownUntil: cooldownUntil.toISOString(),
      reason: `Provider cooldown sampai ${cooldownUntil.toISOString()}.`,
    };
  }
  if (!windowSeconds || !maxRequests) return { allowed: true };

  const windowStart = new Date(now.getTime() - (windowSeconds * 1000)).toISOString();
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(units), 0) used
       FROM ocr_provider_usage_events
       WHERE provider_key = ?
         AND status = 'counted'
         AND datetime(created_at) >= datetime(?)`,
    )
    .bind(provider.provider_key, windowStart)
    .first();
  const used = Number(row?.used || 0);
  if (used < maxRequests) return { allowed: true };
  const nextWindow = new Date(now.getTime() + (windowSeconds * 1000)).toISOString();
  return {
    allowed: false,
    cooldownUntil: nextWindow,
    reason: `Rate limit lokal provider tercapai (${used}/${maxRequests} dalam ${windowSeconds} detik).`,
  };
}

function attemptStatement(db, jobId, providerKey, status, httpStatus, latencyMs, textLength, errorCode, errorMessage) {
  return db
    .prepare(
      `INSERT INTO ocr_attempts (
         id, job_id, provider_key, status, http_status, latency_ms, text_length, error_code, error_message
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(`ocrattempt_${randomId()}`, jobId, providerKey || null, status, httpStatus, latencyMs, textLength || 0, errorCode, errorMessage);
}

function usageStatement(db, id, providerKey, jobId, contentHash, units, status) {
  return db
    .prepare(
      `INSERT INTO ocr_provider_usage_events (id, provider_key, job_id, content_hash, units, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, providerKey, jobId, contentHash, units, status);
}

function providerHealthStatement(db, providerKey, healthStatus, errorMessage) {
  return db
    .prepare(
      `UPDATE ocr_provider_configs
       SET health_status = ?, last_error = ?, cooldown_until = NULL,
           last_checked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE provider_key = ?`,
    )
    .bind(healthStatus, errorMessage || null, providerKey);
}

function providerCooldownStatement(db, providerKey, cooldownUntil, errorMessage) {
  return db
    .prepare(
      `UPDATE ocr_provider_configs
       SET health_status = 'cooldown', cooldown_until = ?, last_error = ?,
           last_checked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE provider_key = ?`,
    )
    .bind(cooldownUntil || null, errorMessage || null, providerKey);
}

async function failJob(db, job, message) {
  await db
    .prepare(
      `UPDATE ocr_jobs
       SET status = 'failed', error_message = ?, attempt_count = attempt_count + 1,
           completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'running' AND started_at = ? AND error_message IS NOT ?`,
    )
    .bind(cleanError(message), job.id, job.claimStartedAt, EFFECT_PENDING)
    .run();
}

async function pauseJob(db, job, message) {
  await db
    .prepare(
      `UPDATE ocr_jobs
       SET status = 'pending', error_message = ?,
           started_at = NULL, completed_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'running' AND started_at = ? AND error_message IS NOT ?`,
    )
    .bind(cleanError(message), job.id, job.claimStartedAt, EFFECT_PENDING)
    .run();
}

async function markJobNeedsReview(db, auth, job, message) {
  if (!await renewOcrJobClaim(db, job)) return false;
  const actorUserId = effectiveActorUserId(auth, job);
  await db.batch([
    markJobNeedsReviewStatement(db, job.id, job.claimStartedAt, message, actorUserId),
    auditStatement(db, "dashboard.ocr_jobs.needs_review", "ocr_jobs", job.id, {
      asset_id: job.asset_id,
      franchise_id: job.franchise_id,
      reason: message,
    }, actorUserId),
  ]);
  return true;
}

function markJobNeedsReviewStatement(db, jobId, claimStartedAt, message, userId) {
  return db
    .prepare(
      `UPDATE ocr_jobs
       SET status = 'needs_review', error_message = ?, requested_by_user_id = ?,
           completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'running' AND started_at = ? AND error_message IS NOT ?`,
    )
    .bind(cleanError(message), userId, jobId, claimStartedAt, EFFECT_PENDING);
}

function onlyMissingCandidates(candidates, listing) {
  return Object.fromEntries(Object.entries(candidates || {}).filter(([field]) => !hasValue(listing?.[field])));
}

function effectiveActorUserId(auth, job) {
  const authId = textOrNull(auth?.id);
  if (authId && authId !== "ocr_worker") return authId;
  return textOrNull(job?.requested_by_user_id);
}

function bindStatement(statement, values) {
  return values && values.length ? statement.bind(...values) : statement;
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function maskJobRow(row) {
  return {
    id: row.id,
    asset_id: row.asset_id,
    franchise_id: row.franchise_id,
    batch_id: row.batch_id || "",
    brand_name: row.brand_name || "",
    slug: row.slug || "",
    page_number: Number(row.display_order || 0) > 0 ? Number(row.display_order || 0) : null,
    source_url: row.source_url || "",
    status: row.status,
    provider_key: row.provider_key || "",
    attempt_count: Number(row.attempt_count || 0),
    error_message: row.error_message === EFFECT_PENDING
      ? "Tertahan: hasil OCR belum pasti; perlu diperiksa manual dan tidak diulang otomatis."
      : row.error_message || "",
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

function maskUnqueuedJobRow(row) {
  return {
    id: "",
    asset_id: row.asset_id,
    franchise_id: row.franchise_id,
    batch_id: "",
    brand_name: row.brand_name || "",
    slug: row.slug || "",
    page_number: Number(row.display_order || 0) > 0 ? Number(row.display_order || 0) : null,
    source_url: row.source_url || "",
    status: "unqueued",
    provider_key: "",
    attempt_count: 0,
    error_message: "",
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

function maskResultRow(row) {
  const structuredData = parseJsonObject(row.structured_data);
  return {
    id: row.id,
    asset_id: row.asset_id,
    franchise_id: row.franchise_id,
    brand_name: row.brand_name || "",
    slug: row.slug || "",
    page_number: Number(row.display_order || 0) > 0 ? Number(row.display_order || 0) : null,
    source_url: row.public_url || row.legacy_url || "",
    extraction_method: row.extraction_method || "",
    extraction_status: row.extraction_status || "",
    source_text_preview: sanitizeProposalSourceText(row.source_text_preview || ""),
    text_length: Number(row.text_length || 0),
    candidate_count: Object.keys(structuredData).length,
    candidate_fields: Object.keys(structuredData),
    suggestion_id: row.suggestion_id || "",
    suggestion_status: row.suggestion_status || "",
    updated_at: row.updated_at || null,
  };
}

function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_error) {
    return {};
  }
}

function processedResult(job, status, providerKey, textLength, note, providerCount = 0, message = "") {
  return {
    job_id: job.id,
    asset_id: job.asset_id,
    franchise_id: job.franchise_id,
    status,
    provider_key: providerKey || "",
    text_length: Number(textLength || 0),
    note: note || "",
    provider_count: Number(providerCount || 0),
    message: message || "",
  };
}

function providerAttemptError(code, message, httpStatus, textLength) {
  const error = new Error(message);
  error.code = code;
  error.httpStatus = httpStatus || null;
  error.textLength = Number(textLength || 0);
  return error;
}

function isTextTooShortFailure(error) {
  return error?.code === "OCR_TEXT_TOO_SHORT";
}

function isQuotaFailure(error) {
  return error?.httpStatus === 429 || /quota|limit|rate|E553/i.test(error?.message || "") || /QUOTA|LIMIT|RATE/i.test(error?.code || "");
}

function isRateLimitFailure(error) {
  return error?.httpStatus === 429 || /rate limit|rate-limit|too many requests|E553/i.test(error?.message || "") || /RATE/i.test(error?.code || "");
}

function isPausedResult(result) {
  return result?.note === PAUSE_RATE_LIMIT_NOTE || result?.note === PAUSE_QUOTA_NOTE;
}

function isClaimLostResult(result) {
  return result?.note === "OCR_CLAIM_LOST";
}

function claimLostResult(job) {
  return processedResult(job, "claim_lost", "", 0, "OCR_CLAIM_LOST", 0, "Job OCR telah dilepas atau diambil worker lain.");
}

function batchProgressOptions(processed, pause) {
  if (pause?.note === PAUSE_RATE_LIMIT_NOTE) {
    return {
      status: "paused_rate_limit",
      message: pause.message || "Batch OCR dijeda karena provider mencapai rate limit. Retry setelah cooldown selesai.",
    };
  }
  if (pause?.note === PAUSE_QUOTA_NOTE) {
    return {
      status: "paused_quota",
      message: pause.message || "Batch OCR dijeda karena kuota provider habis. Aktifkan provider OCR lain untuk lanjut sekarang, atau tunggu reset kuota provider.",
    };
  }
  return {
    message: processed.length ? `Memproses ${processed.length} job terakhir.` : "Tidak ada job pending di batch ini.",
  };
}

function providerQuotaExhaustedMessage(provider, reason = "") {
  const label = provider?.display_name || provider?.provider_key || "Provider OCR";
  const detail = cleanError(reason || "kuota provider habis");
  return `${label} kehabisan kuota OCR. ${detail}. Aktifkan provider OCR lain untuk melanjutkan batch sekarang, atau tunggu kuota provider ini reset.`;
}

function nextRateCooldown(provider) {
  const windowSeconds = Math.max(Number(provider?.rate_limit_window_seconds || 60), 30);
  return new Date(Date.now() + (windowSeconds * 1000)).toISOString();
}

function isSafeExternalUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host !== "localhost" && !host.endsWith(".localhost") && !/^\d+\.\d+\.\d+\.\d+$/.test(host);
  } catch (_error) {
    return false;
  }
}

async function sha256Base64Url(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return arrayBufferToBase64Url(digest);
}

function arrayBufferToBase64(buffer) {
  let binary = "";
  new Uint8Array(buffer).forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

function arrayBufferToBase64Url(buffer) {
  return arrayBufferToBase64(buffer).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
