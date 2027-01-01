import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PUBLIC_LISTING_PREDICATE, RESERVED_LISTING_SLUGS } from '../src/lib/public-predicate.mjs';
import { buildListingSql, listingProjectionDigest } from '../src/lib/listing-build-projection.mjs';
import { renderRemovedListingPage } from '../src/lib/listing-removed-stub.mjs';
import { isValidListingSlug } from '../src/lib/listing-slug-rules.mjs';
import {
  ORDINARY_D1_MAX_BYTES,
  PUBLIC_EXPORT_MAX_BYTES,
  PUBLIC_EXPORT_MAX_ROWS,
  fetchD1QueryBounded,
  fetchPublicExportBounded,
  readStreamBytesBounded,
} from './d1-public-export.mjs';
import { assertDeploymentFileBudget, inventoryDistribution, reconcilePublicPageHistory } from './public-page-history.mjs';
import { artifactForRoute, parseArtifact, routeKey } from './page-address.mjs';

const POLLER_SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DIR = path.resolve(POLLER_SCRIPT_DIR, '..');
const RENDER_EXPECTED_SCRIPT = path.join(POLLER_SCRIPT_DIR, 'render-expected-distribution.ts');
const RENDER_TIMEOUT_MS = 120000;

const REPOS = {
  'cfpages-syamsulalam-net/Franchisee.id': {
    siteId: 'site_franchisee_id',
    project: 'franchisee-id',
    accountId: '0ba63b7f0096bc267a93fe5c80b1f571',
    databaseId: '812cd8ac-edd0-45d9-981f-c9a15358317b',
  },
  'cfpages-syamsulalam-net/Franchisor.id': {
    siteId: 'site_franchisor_id',
    project: 'franchisor-id',
    accountId: '0ba63b7f0096bc267a93fe5c80b1f571',
    databaseId: '812cd8ac-edd0-45d9-981f-c9a15358317b',
  },
};

const MODES = new Set(['cloudflare_deploy_hook', 'github_direct_deploy']);
const ALLOWED_BRANCHES = new Set(['main']);
const ACTIVE_STATUSES = ['claimed', 'reserved', 'dispatched', 'unconfirmed'];
const RECEIPT_VERSION = 2;
const RECEIPT_VERSION_V1 = 1;
const MAX_ATTEMPT_REQUESTS = 50;
// Cloudflare Pages free plan: 500 builds a month for the whole account. A database setting may be stricter, never looser.
export const MAX_DAILY_PUBLISHES = 4;
export const MIN_PUBLISH_INTERVAL_MINUTES = 180;
const MAX_SNAPSHOT_REQUESTS = 200;
const MAX_SNAPSHOT_BYTES = 200000;
// D1 allows 100 bound variables per statement; each chunk query also binds site_id.
const D1_CHUNK_SIZE = 99;
// The receipt lists every file, about 170 bytes each.
const MAX_RECEIPT_BYTES = 5000000;
// Cloudflare Pages free plan: at most 20,000 files in one deployment.
const MAX_MANIFEST_FILES = 20000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const RECEIPT_KEYS = [
  'schema_version', 'attempt_id', 'site_id', 'mode', 'target_ref', 'snapshot_digest',
  'source_revision', 'generated_at', 'routes', 'listing_bindings', 'stub_routes', 'removed_routes', 'artifact_manifest', 'artifact_digest',
];
const RECEIPT_KEYS_V1 = [
  'schema_version', 'attempt_id', 'site_id', 'mode', 'target_ref', 'snapshot_digest',
  'source_revision', 'generated_at', 'routes', 'removed_routes', 'artifact_manifest', 'artifact_digest',
];

export class PollerError extends Error {
  constructor(message, code = 'poller_error') {
    super(message);
    this.name = code === 'poller_conflict' ? 'ConflictError' : 'PollerError';
    this.code = code;
  }
}

export class ConflictError extends PollerError {
  constructor(message) {
    super(message, 'poller_conflict');
    this.name = 'ConflictError';
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function hasControl(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function escapeRegexLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REMOVED_LISTING_STUB_BYTES = Buffer.from(renderRemovedListingPage(), 'utf8');
const REMOVED_LISTING_STUB_SHA256 = sha256(REMOVED_LISTING_STUB_BYTES);
const REMOVED_LISTING_STUB_SIZE = REMOVED_LISTING_STUB_BYTES.length;

function parseNow(options = {}) {
  const value = options.now ?? new Date().toISOString();
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new PollerError('invalid clock value');
  return { ms, iso: new Date(ms).toISOString() };
}

function parseTimestamp(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 64 || hasControl(value)) {
    throw new PollerError(`invalid ${label} timestamp`);
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) throw new PollerError(`invalid ${label} timestamp`);
  return ms;
}

function parseForcePublish(env) {
  const raw = env.FORCE_PUBLISH;
  if (raw === undefined || raw === '') return false;
  if (typeof raw !== 'string') throw new PollerError('invalid FORCE_PUBLISH value');
  const lowered = raw.toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  throw new PollerError('invalid FORCE_PUBLISH value');
}

function validateHttpsUrl(value, label, { allowPath = true } = {}) {
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() || hasControl(value) || /\s/.test(value)) {
    throw new PollerError(`${label} must be a valid HTTPS URL`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new PollerError(`${label} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    throw new PollerError(`${label} must be a valid HTTPS URL`);
  }
  if (!allowPath && (parsed.pathname !== '/' || parsed.search || parsed.hash)) {
    throw new PollerError(`${label} must be an origin`);
  }
  return parsed;
}

function requestTimeoutMs(env) {
  const raw = env?.PUBLISH_REQUEST_TIMEOUT_MS;
  if (raw === undefined || raw === '') return REQUEST_TIMEOUT_MS;
  if (typeof raw !== 'string' || !/^\d{2,6}$/.test(raw)) throw new PollerError('invalid publish request timeout');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 50 || value > 60000) throw new PollerError('invalid publish request timeout');
  return value;
}

export function validateConfiguration(env, options = {}) {
  if (!isRecord(env)) throw new PollerError('configuration is required');
  const repo = env.GITHUB_REPOSITORY;
  if (typeof repo !== 'string' || !Object.hasOwn(REPOS, repo)) throw new PollerError('unsupported repository');
  const expected = REPOS[repo];
  if (env.SITE_ID !== expected.siteId) throw new PollerError('site identity does not match repository');
  if (env.PAGES_PROJECT_NAME !== expected.project) throw new PollerError('pages project does not match repository');
  if (env.CLOUDFLARE_ACCOUNT_ID !== expected.accountId) throw new PollerError('Cloudflare account does not match repository');
  if (env.CLOUDFLARE_D1_DATABASE_ID !== expected.databaseId) throw new PollerError('D1 database does not match repository');
  if (typeof env.CLOUDFLARE_API_TOKEN !== 'string' || env.CLOUDFLARE_API_TOKEN.length < 8 || env.CLOUDFLARE_API_TOKEN.length > 4096 || hasControl(env.CLOUDFLARE_API_TOKEN) || /\s/.test(env.CLOUDFLARE_API_TOKEN)) {
    throw new PollerError('Cloudflare API token is missing or malformed');
  }
  const ref = env.TARGET_REF;
  if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..') || ref.endsWith('/') || ref.includes('//')) {
    throw new PollerError('invalid target ref');
  }
  if (env.GITHUB_REF_TYPE !== undefined && env.GITHUB_REF_TYPE !== 'branch') {
    throw new PollerError('publishing requires a branch ref type');
  }
  if (env.GITHUB_REF_NAME !== undefined && env.GITHUB_REF_NAME !== ref) {
    throw new PollerError('checked-out ref does not match target ref');
  }
  const defaultBranch = env.GITHUB_DEFAULT_BRANCH ?? 'main';
  if (typeof defaultBranch !== 'string' || !ALLOWED_BRANCHES.has(defaultBranch)) {
    throw new PollerError('unsupported default branch');
  }
  if (ref !== defaultBranch) throw new PollerError('target ref is not the allowlisted production branch');
  const sourceRevision = env.SOURCE_REVISION;
  if (typeof sourceRevision !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sourceRevision)) {
    throw new PollerError('SOURCE_REVISION must be a full commit hash');
  }
  parseForcePublish(env);
  requestTimeoutMs(env);
  if (env.DEPLOY_HOOK_URL !== undefined && env.DEPLOY_HOOK_URL !== '') {
    validateHttpsUrl(env.DEPLOY_HOOK_URL, 'DEPLOY_HOOK_URL');
  } else if (options.requireHook === true) {
    throw new PollerError('DEPLOY_HOOK_URL is required for hook publishing');
  }
  if (env.PUBLISH_BASE_URL !== undefined && env.PUBLISH_BASE_URL !== '') {
    validateHttpsUrl(env.PUBLISH_BASE_URL, 'PUBLISH_BASE_URL', { allowPath: false });
  }
  return {
    repository: repo,
    siteId: expected.siteId,
    project: expected.project,
    accountId: expected.accountId,
    databaseId: expected.databaseId,
    targetRef: ref,
    defaultBranch,
    sourceRevision,
    forcePublish: parseForcePublish(env),
  };
}

function publicBaseUrl(env) {
  if (env.PUBLISH_BASE_URL) return new URL(env.PUBLISH_BASE_URL).origin;
  return `https://${env.PAGES_PROJECT_NAME}.pages.dev`;
}

function d1Endpoint(env) {
  return `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${env.CLOUDFLARE_D1_DATABASE_ID}/query`;
}

function safeFailureDetail(error) {
  if (error instanceof PollerError) return error.message;
  return 'transport failure';
}

export async function d1Request(env, sql, params = [], fetchImpl = fetch) {
  const result = await fetchD1QueryBounded({
    env,
    sql,
    params,
    fetchImpl,
    timeoutMs: requestTimeoutMs(env),
    maxBytes: ORDINARY_D1_MAX_BYTES,
    label: 'D1 response',
    errorFactory: (message) => new PollerError(message),
  });
  return { rows: result.rows, changes: result.changes, meta: result.meta };
}

export async function queryD1(env, sql, params = [], fetchImpl = fetch) {
  return (await d1Request(env, sql, params, fetchImpl)).rows;
}

// Every caller writes one row chosen by its key. D1's count also includes rows written by triggers
// (claim, reserve, finalize), so zero means the write was lost and anything above zero means it happened.
export async function mutateD1(env, sql, params = [], fetchImpl = fetch) {
  const result = await d1Request(env, sql, params, fetchImpl);
  if (!(result.changes >= 1)) throw new ConflictError('D1 mutation changed an unexpected row count');
  return result;
}

function requireInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new PollerError(`invalid ${label}`);
  return value;
}

function normalizeMode(value) {
  if (typeof value !== 'string' || !MODES.has(value)) throw new PollerError('invalid publish mode');
  return value;
}

function validateDateOnly(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new PollerError(`invalid ${label}`);
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) throw new PollerError(`invalid ${label}`);
  return value;
}

function normalizeStateRow(row, siteId) {
  if (!isRecord(row) || row.site_id !== siteId) throw new PollerError('publish state is missing for this site');
  const state = {
    siteId: row.site_id,
    publishMode: normalizeMode(row.publish_mode),
    isEnabled: requireInteger(row.is_enabled, 'enabled flag', { max: 1 }),
    dailyDate: validateDateOnly(row.daily_publish_date, 'daily publish date'),
    dailyCount: requireInteger(row.daily_publish_count, 'daily publish count'),
    dailyLimit: requireInteger(row.daily_publish_limit, 'daily publish limit'),
    minInterval: requireInteger(row.min_publish_interval_minutes, 'minimum publish interval'),
    staleQueuedAfterMinutes: requireInteger(row.stale_queued_after_minutes, 'stale queued threshold'),
    lastTriggeredAt: row.last_publish_triggered_at ?? null,
    lastPublishedAt: row.last_published_at ?? null,
    dirtySince: row.dirty_since ?? null,
    pendingCount: requireInteger(row.pending_count, 'pending count'),
    queuedCount: requireInteger(row.queued_count, 'queued count'),
    updatedAt: row.updated_at ?? null,
  };
  state.lastTriggeredMs = parseTimestamp(state.lastTriggeredAt, 'last triggered');
  state.lastPublishedMs = parseTimestamp(state.lastPublishedAt, 'last published');
  return state;
}

async function resolveState(env, cfg, fetchImpl) {
  const rows = await queryD1(
    env,
    `SELECT site_id, publish_mode, is_enabled, daily_publish_date, daily_publish_count,
            daily_publish_limit, min_publish_interval_minutes, stale_queued_after_minutes,
            last_publish_triggered_at, last_published_at, dirty_since, pending_count, queued_count, updated_at
       FROM site_publish_state
      WHERE site_id = ?
      LIMIT 2`,
    [cfg.siteId],
    fetchImpl,
  );
  if (rows.length !== 1) throw new PollerError('publish state is missing or duplicated for this site');
  return normalizeStateRow(rows[0], cfg.siteId);
}

function parseJsonObjectMetadata(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 16384 || hasControl(value)) throw new PollerError(`invalid ${label} metadata`);
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new PollerError(`invalid ${label} metadata`);
  }
  if (!isRecord(parsed)) throw new PollerError(`invalid ${label} metadata`);
  return value;
}

function normalizeQueueRow(row, allowedStatuses) {
  if (!isRecord(row) || typeof row.id !== 'string' || !row.id || row.id.length > 128 || hasControl(row.id)) {
    throw new PollerError('invalid rebuild request identity');
  }
  if (!allowedStatuses.has(row.status)) throw new PollerError('invalid rebuild request status');
  parseTimestamp(row.created_at, 'request created');
  const metadata = parseJsonObjectMetadata(row.metadata, 'request');
  return { id: row.id, status: row.status, created_at: row.created_at, metadata };
}

async function readQueue(env, siteId, fetchImpl) {
  const queuedRows = await queryD1(
    env,
    `SELECT id, site_id, status, created_at, metadata
       FROM site_rebuild_requests
      WHERE site_id = ? AND status = 'queued'
      ORDER BY created_at ASC, id ASC
      LIMIT 201`,
    [siteId],
    fetchImpl,
  );
  if (queuedRows.length > MAX_SNAPSHOT_REQUESTS) throw new PollerError('queued publish work exceeds the bounded snapshot limit');
  const eligibleRows = await queryD1(
    env,
    `SELECT id, site_id, status, created_at, metadata
       FROM site_rebuild_requests
      WHERE site_id = ? AND status IN ('pending', 'failed_retryable')
      ORDER BY created_at ASC, id ASC
      LIMIT ${MAX_ATTEMPT_REQUESTS}`,
    [siteId],
    fetchImpl,
  );
  const result = [];
  const ids = new Set();
  for (const row of [...queuedRows, ...eligibleRows]) {
    if (!isRecord(row) || row.site_id !== siteId) throw new PollerError('rebuild request belongs to another site');
    const normalized = normalizeQueueRow(row, new Set(['pending', 'queued', 'failed_retryable']));
    if (ids.has(normalized.id)) throw new PollerError('duplicate rebuild request identity');
    ids.add(normalized.id);
    result.push(normalized);
  }
  return result;
}

function parseSnapshot(raw, expectedDigest, requestCount) {
  if (typeof raw !== 'string' || raw.length > MAX_SNAPSHOT_BYTES) throw new PollerError('invalid attempt snapshot');
  if (expectedDigest !== sha256(raw)) throw new PollerError('attempt snapshot digest does not match');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PollerError('attempt snapshot is not JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_SNAPSHOT_REQUESTS || parsed.length !== requestCount) {
    throw new PollerError('attempt snapshot size is invalid');
  }
  const ids = new Set();
  return parsed.map((item) => {
    if (!exactKeys(item, ['id', 'status', 'created_at', 'metadata'])) throw new PollerError('attempt snapshot entry is invalid');
    if (!allowedSnapshotStatuses.has(item.status)) throw new PollerError('attempt snapshot entry status is invalid');
    const normalized = normalizeQueueRow(item, allowedSnapshotStatuses);
    if (ids.has(normalized.id)) throw new PollerError('attempt snapshot contains duplicate requests');
    ids.add(normalized.id);
    return normalized;
  });
}

const allowedEligibleStatuses = new Set(['pending', 'failed_retryable']);
const allowedSnapshotStatuses = new Set(['pending', 'failed_retryable', 'queued']);

function normalizeAttemptRow(row, cfg) {
  if (!isRecord(row) || typeof row.id !== 'string' || !/^pub_[A-Za-z0-9-]{8,100}$/.test(row.id) || row.site_id !== cfg.siteId) {
    throw new PollerError('publish attempt identity is invalid');
  }
  if (!ACTIVE_STATUSES.includes(row.status)) throw new PollerError('publish attempt status is invalid');
  if (row.mode !== 'cloudflare_deploy_hook' && row.mode !== 'github_direct_deploy') throw new PollerError('publish attempt mode is invalid');
  if (row.target_ref !== cfg.targetRef) throw new PollerError('publish attempt target ref does not match configuration');
  if (row.source !== 'poller' && row.source !== 'recovery') throw new PollerError('publish attempt source is invalid');
  if (row.bypass_interval !== 0 && row.bypass_interval !== 1) throw new PollerError('publish attempt bypass flag is invalid');
  const snapshot = parseSnapshot(row.snapshot_json, row.snapshot_digest, row.request_count);
  parseTimestamp(row.created_at, 'attempt created');
  parseTimestamp(row.updated_at, 'attempt updated');
  parseTimestamp(row.reserved_at, 'attempt reserved');
  parseTimestamp(row.dispatched_at, 'attempt dispatched');
  parseTimestamp(row.verified_at, 'attempt verified');
  parseTimestamp(row.failed_at, 'attempt failed');
  validateDateOnly(row.reservation_date, 'attempt reservation date');
  if (row.source_revision !== undefined && row.source_revision !== null && row.source_revision !== '') {
    if (typeof row.source_revision !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(row.source_revision)) {
      throw new PollerError('publish attempt source revision is invalid');
    }
  }
  return {
    id: row.id,
    siteId: row.site_id,
    mode: row.mode,
    status: row.status,
    snapshotDigest: row.snapshot_digest,
    snapshotJson: row.snapshot_json,
    requests: snapshot,
    requestCount: row.request_count,
    bypassInterval: row.bypass_interval === 1,
    targetRef: row.target_ref,
    source: row.source,
    sourceRevision: row.source_revision ?? null,
    reservedAt: row.reserved_at ?? null,
    reservationDate: row.reservation_date ?? null,
    dispatchedAt: row.dispatched_at ?? null,
    verifiedAt: row.verified_at ?? null,
    failedAt: row.failed_at ?? null,
    lastError: row.last_error ?? null,
    receiptDigest: row.receipt_digest ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const ATTEMPT_COLUMNS = `id, site_id, mode, status, snapshot_digest, snapshot_json, request_count,
  bypass_interval, target_ref, source, source_revision, reserved_at, reservation_date, dispatched_at,
  verified_at, failed_at, last_error, receipt_digest, created_at, updated_at`;

async function readActiveAttempt(env, cfg, fetchImpl) {
  const rows = await queryD1(
    env,
    `SELECT ${ATTEMPT_COLUMNS}
       FROM site_publish_attempts
      WHERE site_id = ? AND status IN ('claimed', 'reserved', 'dispatched', 'unconfirmed')
      ORDER BY created_at ASC, id ASC
      LIMIT 2`,
    [cfg.siteId],
    fetchImpl,
  );
  if (rows.length > 1) throw new PollerError('multiple active publish attempts exist for this site');
  return rows.length === 0 ? null : normalizeAttemptRow(rows[0], cfg);
}

async function readQueuedForAttempt(env, attempt, fetchImpl) {
  const rows = await queryD1(
    env,
    `SELECT id, site_id, status, created_at, metadata
       FROM site_rebuild_requests
      WHERE site_id = ? AND status = 'queued'
        AND json_extract(metadata, '$.publish_attempt_id') = ?
      ORDER BY created_at ASC, id ASC
      LIMIT 202`,
    [attempt.siteId, attempt.id],
    fetchImpl,
  );
  if (rows.length > MAX_SNAPSHOT_REQUESTS) throw new PollerError('queued attempt rows exceed the snapshot limit');
  return rows.map((row) => {
    if (row.site_id !== attempt.siteId) throw new PollerError('queued attempt row belongs to another site');
    return normalizeQueueRow(row, new Set(['queued']));
  });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function metadataWithoutAttempt(raw) {
  if (raw === null || raw === undefined) return '{}';
  const parsed = JSON.parse(raw);
  const copy = { ...parsed };
  delete copy.publish_attempt_id;
  return canonicalJson(copy);
}

function assertExactQueuedSet(attempt, queued) {
  if (queued.length !== attempt.requests.length) throw new PollerError('queued rows do not match the attempt snapshot');
  const expected = new Map(attempt.requests.map((item) => [item.id, item]));
  for (const row of queued) {
    const source = expected.get(row.id);
    if (!source || row.created_at !== source.created_at) throw new PollerError('queued rows do not match the attempt snapshot');
    if (metadataWithoutAttempt(row.metadata) !== metadataWithoutAttempt(source.metadata)) {
      throw new PollerError('queued row metadata changed after the attempt snapshot');
    }
    expected.delete(row.id);
  }
  if (expected.size !== 0) throw new PollerError('queued rows do not match the attempt snapshot');
}

function safeErrorText(value) {
  const text = typeof value === 'string' ? value : '';
  const scrubbed = text.replace(/https?:\/\/[^\s]+/gi, '[url]').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return (scrubbed || 'publish attempt could not be confirmed').slice(0, 300);
}

async function releaseAttempt(env, cfg, attempt, message, nowIso, fetchImpl) {
  await mutateD1(
    env,
    `UPDATE site_publish_attempts
        SET status = 'failed_retryable', failed_at = ?, updated_at = ?, last_error = ?
      WHERE id = ? AND site_id = ? AND status IN ('claimed', 'reserved')`,
    [nowIso, nowIso, safeErrorText(message), attempt.id, cfg.siteId],
    fetchImpl,
  );
  return { status: 'failed_retryable', attemptId: attempt.id };
}

// File names may hold spaces and accented letters (old uploads do). Used for assets and version-1 receipts;
// HTML paths of current receipts use page-address.
function relativePathSafe(value, label, { allowRoot = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || hasControl(value) || value.includes('\\') || value.includes('?') || value.includes('#') || value.startsWith('/')) {
    throw new PollerError(`invalid ${label}`);
  }
  const segments = value.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || segment === '.' || segment === '..') {
      throw new PollerError(`invalid ${label}`);
    }
    let segmentLimit = 200;
    if (segments.length === 2 && segments[0] === 'peluang-usaha' && index === 1 && segment.endsWith('.html')) {
      if (isValidListingSlug(segment.slice(0, -5))) segmentLimit = 205;
    }
    if (segment.length > segmentLimit) {
      throw new PollerError(`invalid ${label}`);
    }
    if (/%(?:2e|2f|5c)/i.test(segment)) throw new PollerError(`invalid ${label}`);
  }
  if (!allowRoot && value === '__root__') throw new PollerError(`invalid ${label}`);
  return value;
}

// Route grammar only, as in v1 receipts; every HTML artifact path is round-tripped by parseArtifact.
function normalizeRoute(value, label) {
  try {
    routeKey(value, label);
  } catch {
    throw new PollerError(`invalid ${label}`);
  }
  return value;
}

function normalizeRoutes(value, label, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || value.length > MAX_MANIFEST_FILES || (!allowEmpty && value.length === 0)) {
    throw new PollerError(`invalid ${label} list`);
  }
  const routes = value.map((route) => normalizeRoute(route, `${label} route`));
  const unique = new Set(routes);
  if (unique.size !== routes.length) throw new PollerError(`duplicate ${label} route`);
  return routes;
}

function listingRouteSlug(route) {
  const match = /^\/peluang-usaha\/([^/]+)\/?$/.exec(route);
  if (!match || !isValidListingSlug(match[1])) return null;
  return match[1];
}

function normalizeListingBindings(value, routes) {
  if (!Array.isArray(value) || value.length > MAX_MANIFEST_FILES) throw new PollerError('invalid receipt listing bindings');
  const bindings = new Map();
  let previous = '';
  for (const entry of value) {
    if (!isRecord(entry) || !exactKeys(entry, ['route', 'franchise_id', 'content_digest'])) {
      throw new PollerError('invalid receipt listing binding');
    }
    const route = normalizeRoute(entry.route, 'receipt listing binding route');
    if (!listingRouteSlug(route)) throw new PollerError('invalid receipt listing binding route');
    if (typeof entry.franchise_id !== 'string' || !entry.franchise_id || entry.franchise_id.length > 200 || hasControl(entry.franchise_id)) {
      throw new PollerError('invalid receipt listing binding id');
    }
    if (typeof entry.content_digest !== 'string' || !/^[0-9a-f]{64}$/.test(entry.content_digest)) {
      throw new PollerError('invalid receipt listing binding content digest');
    }
    if (previous && route <= previous) throw new PollerError('receipt listing bindings must be sorted and unique');
    previous = route;
    bindings.set(route, { route, franchise_id: entry.franchise_id, content_digest: entry.content_digest });
  }
  for (const route of routes) {
    if (listingRouteSlug(route) && !bindings.has(route)) throw new PollerError('receipt listing route is missing its binding');
  }
  for (const route of bindings.keys()) {
    if (!routes.includes(route)) throw new PollerError('receipt listing binding route is not declared');
  }
  return bindings;
}

function normalizeManifestEntry(value, { legacy }) {
  if (!exactKeys(value, ['path', 'sha256', 'size'])) throw new PollerError('invalid artifact manifest entry');
  let filePath;
  try {
    filePath = !legacy && /\.html?$/i.test(value.path)
      ? parseArtifact(value.path, 'artifact path').path
      : relativePathSafe(value.path, 'artifact path');
  } catch (error) {
    throw new PollerError(error instanceof Error ? error.message : 'invalid artifact path');
  }
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) throw new PollerError('invalid artifact digest');
  const size = requireInteger(value.size, 'artifact size', { max: MAX_FILE_BYTES });
  return { path: filePath, sha256: value.sha256, size };
}

function normalizeManifest(value, { legacy = false } = {}) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MANIFEST_FILES) throw new PollerError('invalid artifact manifest');
  const manifest = value.map((entry) => normalizeManifestEntry(entry, { legacy }));
  let previous = '';
  let total = 0;
  for (const entry of manifest) {
    if (previous && entry.path <= previous) throw new PollerError('artifact manifest must be sorted and unique');
    previous = entry.path;
    total += entry.size;
    if (total > MAX_TOTAL_BYTES) throw new PollerError('artifact set is too large');
  }
  return manifest;
}

function bindRoutesAndManifest(routes, stubRoutes, removedRoutes, manifest) {
  const byPath = new Map(manifest.map((entry) => [entry.path, entry]));
  for (const route of routes) {
    const artifact = artifactForRoute(route);
    const entry = byPath.get(artifact);
    if (!entry || !/\.html?$/i.test(artifact)) throw new PollerError('declared route has no matching artifact');
    byPath.delete(artifact);
  }
  for (const route of stubRoutes) {
    if (routes.includes(route)) throw new PollerError('a route cannot be both present and a removed-listing stub');
    const artifact = artifactForRoute(route);
    const entry = byPath.get(artifact);
    if (!entry || !/\.html?$/i.test(artifact)) throw new PollerError('declared removed-listing stub has no matching artifact');
    if (entry.sha256 !== REMOVED_LISTING_STUB_SHA256 || entry.size !== REMOVED_LISTING_STUB_SIZE) {
      throw new PollerError('declared removed-listing stub artifact does not match the canonical stub');
    }
    byPath.delete(artifact);
  }
  for (const route of removedRoutes) {
    if (routes.includes(route) || stubRoutes.includes(route)) throw new PollerError('a route cannot be both present and removed');
    const artifact = artifactForRoute(route);
    if (byPath.has(artifact)) throw new PollerError('removed route artifact is still present');
    byPath.delete(artifact);
  }
  for (const entry of byPath.values()) {
    if (/\.html?$/i.test(entry.path)) throw new PollerError('artifact manifest contains an undeclared HTML page');
  }
  if (!manifest.some((entry) => artifactForRoute(routes[0]) === entry.path)) throw new PollerError('root artifact is missing');
}

function canonicalReceiptBody(receipt) {
  if (!isRecord(receipt) || !Array.isArray(receipt.artifact_manifest)) throw new PollerError('receipt body is invalid');
  const manifest = receipt.artifact_manifest.map((entry) => {
    if (!isRecord(entry)) throw new PollerError('receipt manifest entry is invalid');
    return { path: entry.path, sha256: entry.sha256, size: entry.size };
  });
  const body = {
    schema_version: receipt.schema_version,
    attempt_id: receipt.attempt_id,
    site_id: receipt.site_id,
    mode: receipt.mode,
    target_ref: receipt.target_ref,
    snapshot_digest: receipt.snapshot_digest,
    source_revision: receipt.source_revision,
    generated_at: receipt.generated_at,
    routes: receipt.routes,
    ...(receipt.schema_version === RECEIPT_VERSION_V1 ? {} : {
      listing_bindings: Array.isArray(receipt.listing_bindings)
        ? receipt.listing_bindings.map((entry) => (isRecord(entry)
          ? { route: entry.route, franchise_id: entry.franchise_id, content_digest: entry.content_digest }
          : entry))
        : receipt.listing_bindings,
      stub_routes: receipt.stub_routes,
    }),
    removed_routes: receipt.removed_routes,
    artifact_manifest: manifest,
  };
  return body;
}

export function computeReceiptDigest(receipt) {
  return sha256(JSON.stringify(canonicalReceiptBody(receipt)));
}

export function validateReceipt(receipt, expected, { template = false } = {}) {
  const schemaVersion = isRecord(receipt) ? receipt.schema_version : undefined;
  if (schemaVersion !== RECEIPT_VERSION_V1 && schemaVersion !== RECEIPT_VERSION) throw new PollerError('receipt schema version is unsupported');
  if (!exactKeys(receipt, schemaVersion === RECEIPT_VERSION_V1 ? RECEIPT_KEYS_V1 : RECEIPT_KEYS)) throw new PollerError('receipt fields are invalid');
  if (typeof expected?.attemptId !== 'string' || receipt.attempt_id !== expected.attemptId) throw new PollerError('receipt attempt binding does not match');
  if (typeof expected?.siteId !== 'string' || receipt.site_id !== expected.siteId) throw new PollerError('receipt site binding does not match');
  if (receipt.mode !== expected?.mode || !MODES.has(receipt.mode)) throw new PollerError('receipt mode binding does not match');
  if (receipt.target_ref !== expected?.targetRef) throw new PollerError('receipt target ref binding does not match');
  if (receipt.snapshot_digest !== expected?.snapshotDigest) throw new PollerError('receipt snapshot binding does not match');
  if (receipt.source_revision !== expected?.sourceRevision || typeof receipt.source_revision !== 'string') {
    throw new PollerError('receipt source revision does not match');
  }
  parseTimestamp(receipt.generated_at, 'receipt generated');
  const routes = normalizeRoutes(receipt.routes, 'receipt route');
  const listingBindings = schemaVersion === RECEIPT_VERSION_V1
    ? new Map()
    : normalizeListingBindings(receipt.listing_bindings, routes);
  const stubRoutes = schemaVersion === RECEIPT_VERSION_V1
    ? []
    : normalizeRoutes(receipt.stub_routes, 'receipt stub route', { allowEmpty: true });
  const removedRoutes = normalizeRoutes(receipt.removed_routes, 'receipt removed route', { allowEmpty: true });
  for (const route of stubRoutes) {
    if (routes.includes(route) || removedRoutes.includes(route)) throw new PollerError('receipt route sets conflict');
  }
  for (const route of removedRoutes) {
    if (routes.includes(route)) throw new PollerError('receipt route sets conflict');
  }
  let manifest;
  if (template) {
    if (!Array.isArray(receipt.artifact_manifest) || receipt.artifact_manifest.length !== 0) {
      throw new PollerError('receipt template must not declare artifacts');
    }
    manifest = [];
  } else {
    manifest = normalizeManifest(receipt.artifact_manifest, { legacy: schemaVersion === RECEIPT_VERSION_V1 });
    bindRoutesAndManifest(routes, stubRoutes, removedRoutes, manifest);
  }
  const receiptBytes = Buffer.byteLength(JSON.stringify({ ...canonicalReceiptBody(receipt), artifact_digest: receipt.artifact_digest }), 'utf8');
  if (receiptBytes > MAX_RECEIPT_BYTES) {
    throw new PollerError(template ? 'receipt template is too large' : 'receipt is too large');
  }
  const digest = computeReceiptDigest(receipt);
  if (receipt.artifact_digest !== digest) throw new PollerError('receipt digest does not match');
  return { schemaVersion, routes, listingBindings, stubRoutes, removedRoutes, manifest, digest };
}

function expectedFromAttempt(attempt, cfg) {
  if (typeof attempt.sourceRevision !== 'string' || !attempt.sourceRevision) {
    throw new PollerError('publish attempt has no pinned source revision');
  }
  return {
    attemptId: attempt.id,
    siteId: cfg.siteId,
    mode: attempt.mode,
    targetRef: cfg.targetRef,
    snapshotDigest: attempt.snapshotDigest,
    sourceRevision: attempt.sourceRevision,
  };
}

async function readResponseBytesBounded(response, limit) {
  try {
    return await readStreamBytesBounded(response, limit, 'published artifact');
  } catch (error) {
    throw new PollerError(error instanceof Error ? error.message : 'published artifact could not be read');
  }
}

async function readResponseText(response, limit) {
  const text = await response.text();
  if (typeof text !== 'string') throw new PollerError('response body is unreadable');
  if (Buffer.byteLength(text) > limit) throw new PollerError('response body exceeds limit');
  return text;
}

function verificationTimeoutMs(env) {
  const raw = env?.PUBLISH_VERIFY_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 10 * 60 * 1000;
  if (typeof raw !== 'string' || !/^\d{2,7}$/.test(raw)) throw new PollerError('invalid publish verification timeout');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 5000 || value > 60 * 60 * 1000) throw new PollerError('invalid publish verification timeout');
  return value;
}

// A page now and then takes far longer than usual to answer. One such page must not leave a finished
// publication unconfirmed, so a request that gets no answer is tried again. Any answer is final.
const FETCH_TRIES = 4;

async function fetchBounded(env, fetchImpl, url, deadlineMs, label) {
  for (let tried = 1; ; tried += 1) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) throw new PollerError('public verification deadline exceeded');
    const timeoutMs = Math.max(1, Math.min(requestTimeoutMs(env), remaining));
    try {
      return await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: '*/*' },
      });
    } catch {
      if (tried >= FETCH_TRIES) throw new PollerError(label + ' could not be fetched');
    }
  }
}

// Cloudflare adds its visit counter to every HTML page it serves. Only that exact block is set aside
// before a placeholder page is compared with the one the build wrote.
const INJECTED_ANALYTICS = /<!-- Cloudflare Pages Analytics --><script defer src='https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js' data-cf-beacon='\{"token": "[0-9a-f]+"\}'><\/script><!-- Cloudflare Pages Analytics -->/;

export function withoutInjectedAnalytics(bytes) {
  return Buffer.from(bytes.toString('utf8').replace(INJECTED_ANALYTICS, ''), 'utf8');
}

async function fetchProductionReceipt(env, cfg, attempt, expected, fetchImpl) {
  const base = publicBaseUrl(env);
  const deadlineMs = Date.now() + verificationTimeoutMs(env);
  const url = new URL('/publish-receipt.json', `${base}/`);
  url.searchParams.set('attempt', attempt.id);
  url.searchParams.set('snapshot', attempt.snapshotDigest);
  const response = await fetchBounded(env, fetchImpl, url.href, deadlineMs, 'publication receipt');
  if (!response || response.status !== 200 || response.ok !== true || response.redirected || response.type === 'opaqueredirect') {
    throw new PollerError(`publication receipt is unavailable (${response?.status ?? 'invalid'})`);
  }
  const declaredReceiptLength = response.headers?.get?.('content-length');
  if (declaredReceiptLength !== null && declaredReceiptLength !== undefined) {
    const parsedLength = Number(declaredReceiptLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0 || parsedLength > MAX_RECEIPT_BYTES) {
      throw new PollerError('publication receipt exceeds size limit');
    }
  }
  let text;
  try {
    const bytes = await readResponseBytesBounded(response, MAX_RECEIPT_BYTES);
    text = bytes.toString('utf8');
  } catch (error) {
    if (error instanceof PollerError) throw error;
    throw new PollerError('publication receipt could not be read');
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    throw new PollerError('publication receipt is not JSON');
  }
  const normalized = validateReceipt(receipt, expected);
  // Pages switches a whole deployment live at once, so the receipt above proves the build is live.
  // Pages are not compared byte for byte: Cloudflare rewrites some of them while serving (email hiding, analytics).
  const jobs = normalized.routes.filter((route) => route === '/' || /^\/peluang-usaha(\/|$)/.test(route));
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      if (Date.now() > deadlineMs) throw new PollerError('public verification deadline exceeded');
      const index = nextIndex;
      nextIndex += 1;
      if (index >= jobs.length) return;
      const route = jobs[index];
      const page = await fetchBounded(env, fetchImpl, new URL(route, `${base}/`).href, deadlineMs, 'published page');
      if (!page || page.status !== 200 || page.ok !== true || page.redirected || page.type === 'opaqueredirect') {
        throw new PollerError(`published page is unavailable (${page?.status ?? 'invalid'}) at ${route}`);
      }
      const slug = /^\/peluang-usaha\/([^/]+)\/?$/.exec(route)?.[1];
      if (!slug || RESERVED_LISTING_SLUGS.includes(slug)) continue;
      let html;
      try {
        html = (await readResponseBytesBounded(page, MAX_FILE_BYTES)).toString('utf8');
      } catch (error) {
        if (error instanceof PollerError) throw error;
        throw new PollerError('published page could not be read');
      }
      const binding = normalized.listingBindings.get(route);
      const marker = binding
        ? new RegExp(`<!--\\s*(?:astro-generated:d1-franchisee\\.id|d1-generated:franchisee\\.id):v1 slug=${escapeRegexLiteral(slug)} franchise_id=${escapeRegexLiteral(binding.franchise_id)} content_digest=${escapeRegexLiteral(binding.content_digest)} -->`)
        : new RegExp(`<!--\\s*(?:astro-generated:d1-franchisee\\.id|d1-generated:franchisee\\.id):v1 slug=${escapeRegexLiteral(slug)} franchise_id=`);
      if (!marker.test(html)) throw new PollerError(`published page does not show its listing at ${route}`);
    }
  };
  const workers = [];
  for (let index = 0; index < Math.min(8, jobs.length); index += 1) workers.push(worker());
  await Promise.all(workers);
  for (const route of normalized.stubRoutes) {
    if (Date.now() > deadlineMs) throw new PollerError('public verification deadline exceeded');
    const responseStub = await fetchBounded(env, fetchImpl, new URL(route, `${base}/`).href, deadlineMs, 'removed listing stub');
    if (!responseStub || responseStub.status !== 200 || responseStub.ok !== true || responseStub.redirected || responseStub.type === 'opaqueredirect') {
      throw new PollerError(`removed listing stub is unavailable (${responseStub?.status ?? 'invalid'}) at ${route}`);
    }
    let stubBytes;
    try {
      stubBytes = await readResponseBytesBounded(responseStub, MAX_FILE_BYTES);
    } catch (error) {
      if (error instanceof PollerError) throw error;
      throw new PollerError('removed listing stub could not be read');
    }
    if (!withoutInjectedAnalytics(stubBytes).equals(REMOVED_LISTING_STUB_BYTES)) throw new PollerError(`removed listing stub is invalid at ${route}`);
  }
  for (const route of normalized.removedRoutes) {
    if (Date.now() > deadlineMs) throw new PollerError('public verification deadline exceeded');
    const removedUrl = new URL(route, `${base}/`);
    const responseRemoved = await fetchBounded(env, fetchImpl, removedUrl.href, deadlineMs, 'removed route');
    if (responseRemoved?.redirected || responseRemoved?.type === 'opaqueredirect') {
      throw new PollerError('removed route redirects instead of disappearing');
    }
    if (![404, 410].includes(responseRemoved?.status)) throw new PollerError('removed route is still available');
  }
  return normalized;
}

async function verifyAndFinalize(env, cfg, attempt, nowIso, fetchImpl) {
  if (attempt.mode === 'cloudflare_deploy_hook') validateConfiguration(env, { requireHook: true });
  const expected = expectedFromAttempt(attempt, cfg);
  const verified = await fetchProductionReceipt(env, cfg, attempt, expected, fetchImpl);
  await mutateD1(
    env,
    `UPDATE site_publish_attempts
        SET status = 'verified', verified_at = ?, updated_at = ?, receipt_digest = ?
      WHERE id = ? AND site_id = ? AND status = 'dispatched'`,
    [nowIso, nowIso, verified.digest, attempt.id, cfg.siteId],
    fetchImpl,
  );
  return { verified: true, attemptId: attempt.id, routes: verified.routes.length, artifactDigest: verified.digest };
}

function outputForSkip(mode, skipReason, extra = {}) {
  return {
    should_publish: false,
    should_direct_deploy: false,
    should_call_deploy_hook: false,
    publish_mode: mode,
    attempt_id: '',
    claimed_request_ids: [],
    bypass_interval: false,
    skip_reason: skipReason,
    ...extra,
  };
}

function outputForAttempt(attempt, state, extra = {}) {
  const direct = state.publishMode === 'github_direct_deploy';
  return {
    should_publish: true,
    should_direct_deploy: direct,
    should_call_deploy_hook: !direct,
    publish_mode: state.publishMode,
    attempt_id: attempt.id,
    claimed_request_ids: attempt.requests.map((item) => item.id),
    bypass_interval: attempt.bypassInterval,
    skip_reason: '',
    snapshot_digest: attempt.snapshotDigest,
    ...extra,
  };
}

// A Pages build ends within 20 minutes, so a dispatch still unproven after two hours failed or was replaced.
const STALE_DISPATCH_MS = 2 * 60 * 60 * 1000;
const NO_RECEIPT_ERROR = 'no publication receipt within two hours';

// Retries such a dispatch once. A second in a row stays held, so a broken build cannot use up the free builds.
async function releaseStaleDispatch(env, cfg, attempt, nowIso, fetchImpl) {
  const previous = await queryD1(
    env,
    `SELECT last_error FROM site_publish_attempts
      WHERE site_id = ? AND id <> ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    [cfg.siteId, attempt.id],
    fetchImpl,
  );
  if (previous[0]?.last_error === NO_RECEIPT_ERROR) {
    throw new PollerError('two publications in a row produced no receipt; check the last Cloudflare build before retrying');
  }
  await mutateD1(
    env,
    `UPDATE site_publish_attempts
        SET status = 'failed_retryable', failed_at = ?, updated_at = ?, last_error = ?
      WHERE id = ? AND site_id = ? AND status = 'dispatched'`,
    [nowIso, nowIso, NO_RECEIPT_ERROR, attempt.id, cfg.siteId],
    fetchImpl,
  );
}

async function reconcileActive(env, cfg, state, attempt, nowIso, fetchImpl) {
  if (attempt.mode !== state.publishMode) {
    if (attempt.status === 'claimed' || attempt.status === 'reserved') {
      await releaseAttempt(env, cfg, attempt, 'publish mode changed before dispatch', nowIso, fetchImpl);
      return outputForSkip(state.publishMode, 'attempt_released', { attempt_id: attempt.id });
    }
    if (attempt.status === 'unconfirmed') return outputForSkip(state.publishMode, 'unconfirmed', { attempt_id: attempt.id });
    return outputForSkip(state.publishMode, 'receipt_unconfirmed', { attempt_id: attempt.id });
  }
  if (attempt.status === 'unconfirmed') return outputForSkip(state.publishMode, 'unconfirmed', { attempt_id: attempt.id });
  if (attempt.status === 'claimed' || attempt.status === 'reserved') {
    let queued;
    try {
      queued = await readQueuedForAttempt(env, attempt, fetchImpl);
      assertExactQueuedSet(attempt, queued);
    } catch {
      await releaseAttempt(env, cfg, attempt, 'publish attempt queue no longer matches snapshot', nowIso, fetchImpl);
      return outputForSkip(state.publishMode, 'attempt_released', { attempt_id: attempt.id });
    }
    // The host builds the newest commit and refuses one claimed against older code.
    if (attempt.sourceRevision && attempt.sourceRevision !== cfg.sourceRevision) {
      await releaseAttempt(env, cfg, attempt, 'code changed since the claim', nowIso, fetchImpl);
      return outputForSkip(state.publishMode, 'attempt_released', { attempt_id: attempt.id });
    }
    if (attempt.status === 'reserved') {
      await releaseAttempt(env, cfg, attempt, 'reservation released before dispatch', nowIso, fetchImpl);
      return outputForSkip(state.publishMode, 'attempt_released', { attempt_id: attempt.id });
    }
    return outputForAttempt(attempt, state, { existing_attempt: true });
  }
  try {
    const finalized = await verifyAndFinalize(env, cfg, attempt, nowIso, fetchImpl);
    return outputForSkip(state.publishMode, 'receipt_verified', { attempt_id: attempt.id, verified: true, routes: finalized.routes });
  } catch (error) {
    const reason = error instanceof PollerError ? safeErrorText(error.message) : 'receipt verification failed';
    if (attempt.mode === 'cloudflare_deploy_hook' && attempt.status === 'dispatched'
      && Date.parse(nowIso) - Date.parse(attempt.dispatchedAt) > STALE_DISPATCH_MS) {
      await releaseStaleDispatch(env, cfg, attempt, nowIso, fetchImpl);
      return outputForSkip(state.publishMode, 'stale_dispatch_released', { attempt_id: attempt.id });
    }
    return outputForSkip(state.publishMode, 'receipt_unconfirmed', {
      attempt_id: attempt.id,
      verification_status: 'unconfirmed',
      verification_error: reason,
    });
  }
}

async function legacySettlementLedgerExists(env, fetchImpl) {
  const rows = await queryD1(
    env,
    `SELECT cohort_key FROM legacy_queue_settlements WHERE cohort_key = 'home_legacy_queued_2026' LIMIT 1`,
    [],
    fetchImpl,
  );
  return rows.length === 1;
}

async function legacyQueuedCohortCount(env, siteId, fetchImpl) {
  const rows = await queryD1(
    env,
    `SELECT COUNT(*) AS count FROM site_rebuild_requests
      WHERE site_id = ? AND status = 'queued'
        AND (
          (reason = 'proposal_media_migration' AND substr(replace(COALESCE(created_at, ''), 'T', ' '), 1, 10) = '2026-07-03')
          OR (reason = 'dashboard_listing_edit' AND substr(replace(COALESCE(created_at, ''), 'T', ' '), 1, 10) = '2026-07-06')
        )
        AND substr(replace(COALESCE(queued_at, ''), 'T', ' '), 1, 10) = '2026-08-14'`,
    [siteId],
    fetchImpl,
  );
  return Number(rows[0]?.count || 0);
}

export async function run(env, fetchImpl = fetch, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const state = await resolveState(env, cfg, fetchImpl);
  if (state.publishMode === 'cloudflare_deploy_hook') validateConfiguration(env, { requireHook: true });
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (active) {
    if (cfg.siteId === 'site_franchisee_id' && active.source === 'recovery' && active.status === 'unconfirmed') {
      const cohort = await legacyQueuedCohortCount(env, cfg.siteId, fetchImpl);
      if (cohort > 0 && !(await legacySettlementLedgerExists(env, fetchImpl))) {
        throw new PollerError('legacy_queue_settlement_recovery_exists: existing recovery attempt needs private reconciliation');
      }
    }
    return reconcileActive(env, cfg, state, active, now.iso, fetchImpl);
  }

  const queue = await readQueue(env, cfg.siteId, fetchImpl);
  const queued = queue.filter((row) => row.status === 'queued');
  if (queued.length > 0) {
    if (cfg.siteId === 'site_franchisee_id') {
      const cohort = await legacyQueuedCohortCount(env, cfg.siteId, fetchImpl);
      if (cohort > 0) {
        const ledger = await legacySettlementLedgerExists(env, fetchImpl);
        throw new PollerError(ledger ? 'legacy_queue_settlement_inconsistent' : 'legacy_queue_settlement_required');
      }
    }
    const snapshot = queued.map((row) => ({ id: row.id, status: row.status, created_at: row.created_at, metadata: row.metadata }));
    const snapshotJson = JSON.stringify(snapshot);
    if (Buffer.byteLength(snapshotJson) > MAX_SNAPSHOT_BYTES || queued.length > MAX_SNAPSHOT_REQUESTS) {
      throw new PollerError('queued recovery snapshot exceeds limits');
    }
    const id = `pub_${randomUUID()}`;
    await mutateD1(
      env,
      `INSERT INTO site_publish_attempts
        (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count,
         bypass_interval, target_ref, source, source_revision, last_error, created_at, updated_at)
       VALUES (?, ?, ?, 'unconfirmed', ?, ?, ?, 0, ?, 'recovery', ?, ?, ?, ?)`,
      [id, cfg.siteId, state.publishMode, sha256(snapshotJson), snapshotJson, snapshot.length, cfg.targetRef, null, 'queued rows require operator reconciliation', now.iso, now.iso],
      fetchImpl,
    );
    return outputForSkip(state.publishMode, 'orphan_queued', { attempt_id: id });
  }

  if (state.publishMode === 'cloudflare_deploy_hook') validateConfiguration(env, { requireHook: true });
  const eligible = queue.filter((row) => row.status === 'pending' || row.status === 'failed_retryable');
  if (eligible.length === 0) return outputForSkip(state.publishMode, 'no_changes');
  if (state.isEnabled !== 1) return outputForSkip(state.publishMode, 'disabled');
  const today = now.iso.slice(0, 10);
  const usedToday = state.dailyDate === today ? state.dailyCount : 0;
  if (state.dailyLimit < 1 || usedToday >= Math.min(state.dailyLimit, MAX_DAILY_PUBLISHES)) return outputForSkip(state.publishMode, 'daily_limit');
  if (!cfg.forcePublish) {
    const candidates = [state.lastTriggeredMs, state.lastPublishedMs].filter((value) => value !== null);
    const interval = Math.max(state.minInterval, MIN_PUBLISH_INTERVAL_MINUTES);
    if (candidates.length > 0) {
      const latest = Math.max(...candidates);
      if (now.ms - latest < interval * 60000) return outputForSkip(state.publishMode, 'interval_limit');
    }
  }
  const selected = eligible.slice(0, MAX_ATTEMPT_REQUESTS);
  const snapshot = selected.map((row) => ({ id: row.id, status: row.status, created_at: row.created_at, metadata: row.metadata }));
  const snapshotJson = JSON.stringify(snapshot);
  if (Buffer.byteLength(snapshotJson) > MAX_SNAPSHOT_BYTES) throw new PollerError('publish snapshot exceeds byte limit');
  const digest = sha256(snapshotJson);
  const id = `pub_${randomUUID()}`;
  const bypass = cfg.forcePublish ? 1 : 0;
  await mutateD1(
    env,
    `INSERT INTO site_publish_attempts
      (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count,
       bypass_interval, target_ref, source, source_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'claimed', ?, ?, ?, ?, ?, 'poller', ?, ?, ?)`,
    [id, cfg.siteId, state.publishMode, digest, snapshotJson, selected.length, bypass, cfg.targetRef, cfg.sourceRevision, now.iso, now.iso],
    fetchImpl,
  );
  const claimed = await readActiveAttempt(env, cfg, fetchImpl);
  if (!claimed || claimed.id !== id || claimed.status !== 'claimed') throw new ConflictError('publish claim was not established');
  const queuedCheck = await readQueuedForAttempt(env, claimed, fetchImpl);
  assertExactQueuedSet(claimed, queuedCheck);
  return outputForAttempt(claimed, state);
}

export async function reserveAttempt(env, fetchImpl = fetch, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const state = await resolveState(env, cfg, fetchImpl);
  if (state.publishMode === 'cloudflare_deploy_hook') validateConfiguration(env, { requireHook: true });
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!active) throw new PollerError('no active publish attempt to reserve');
  assertOptionAttemptId(options, active);
  if (active.mode !== state.publishMode) throw new PollerError('publish mode changed before reservation');
  if (active.status === 'reserved') return active;
  if (active.status !== 'claimed') throw new PollerError('publish attempt is not reservable');
  const queued = await readQueuedForAttempt(env, active, fetchImpl);
  assertExactQueuedSet(active, queued);
  const date = now.iso.slice(0, 10);
  await mutateD1(
    env,
    `UPDATE site_publish_attempts
        SET status = 'reserved', reserved_at = ?, reservation_date = ?, updated_at = ?
      WHERE id = ? AND site_id = ? AND status = 'claimed'`,
    [now.iso, date, now.iso, active.id, cfg.siteId],
    fetchImpl,
  );
  const reserved = await readActiveAttempt(env, cfg, fetchImpl);
  if (!reserved || reserved.id !== active.id || reserved.status !== 'reserved') throw new ConflictError('publish reservation was not established');
  return reserved;
}

function assertAttemptBinding(configuration, attempt) {
  if (attempt.targetRef !== configuration.targetRef) throw new PollerError('publish attempt target ref does not match');
}

function assertOptionAttemptId(options, attempt) {
  if (options.attemptId === undefined) return;
  if (typeof options.attemptId !== 'string' || !/^pub_[A-Za-z0-9-]{8,100}$/.test(options.attemptId)) {
    throw new PollerError('attempt identifier is invalid');
  }
  if (attempt.id !== options.attemptId) throw new ConflictError('attempt identifier does not match the active attempt');
}

export async function dispatchHook(env, fetchImpl = fetch, options = {}) {
  const cfg = validateConfiguration(env, { requireHook: true });
  const now = parseNow(options);
  let active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!active) {
    const state = await resolveState(env, cfg, fetchImpl);
    if (state.publishMode !== 'cloudflare_deploy_hook') throw new PollerError('active publish attempt is not a hook attempt');
    throw new PollerError('no active hook publish attempt');
  }
  if (active.mode !== 'cloudflare_deploy_hook') throw new PollerError('active publish attempt is not a hook attempt');
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  if (active.status === 'dispatched') return { accepted: false, already_dispatched: true, attempt_id: active.id, status: 'dispatched' };
  if (active.status === 'claimed') active = await reserveAttempt(env, fetchImpl, options);
  if (active.status !== 'reserved') throw new PollerError('publish attempt cannot be dispatched');
  await mutateD1(
    env,
    `UPDATE site_publish_attempts
        SET status = 'dispatched', dispatched_at = ?, updated_at = ?
      WHERE id = ? AND site_id = ? AND status = 'reserved'`,
    [now.iso, now.iso, active.id, cfg.siteId],
    fetchImpl,
  );
  let response;
  try {
    response = await fetchImpl(env.DEPLOY_HOOK_URL, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(requestTimeoutMs(env)),
      headers: { 'content-length': '0' },
      body: undefined,
    });
  } catch {
    await noteAttemptError(env, cfg, active.id, 'deploy hook outcome is unconfirmed (network)', now.iso, fetchImpl);
    throw new PollerError('deploy hook outcome is unconfirmed (network)');
  }
  const status = response?.status ?? 'invalid';
  if (!response || response.redirected || response.type === 'opaqueredirect') {
    await noteAttemptError(env, cfg, active.id, `deploy hook outcome is unconfirmed (${status})`, now.iso, fetchImpl);
    throw new PollerError(`deploy hook outcome is unconfirmed (${status})`);
  }
  if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
    await mutateD1(
      env,
      `UPDATE site_publish_attempts
          SET status = 'failed_retryable', failed_at = ?, updated_at = ?, last_error = ?
        WHERE id = ? AND site_id = ? AND status = 'dispatched'`,
      [now.iso, now.iso, safeErrorText(`deploy hook rejected (${status})`), active.id, cfg.siteId],
      fetchImpl,
    );
    throw new PollerError(`deploy hook rejected (${status})`);
  }
  if (response.status < 200 || response.status >= 300) {
    await noteAttemptError(env, cfg, active.id, `deploy hook outcome is unconfirmed (${status})`, now.iso, fetchImpl);
    throw new PollerError(`deploy hook outcome is unconfirmed (${status})`);
  }
  let acknowledgement;
  try {
    const text = await readResponseText(response, 65536);
    acknowledgement = JSON.parse(text);
  } catch {
    acknowledgement = null;
  }
  if (!isRecord(acknowledgement) || acknowledgement.success !== true) {
    await noteAttemptError(env, cfg, active.id, 'deploy hook acknowledgement was invalid', now.iso, fetchImpl);
    throw new PollerError('deploy hook acknowledgement was invalid');
  }
  const deploymentId = isRecord(acknowledgement.result) && typeof acknowledgement.result.id === 'string' && acknowledgement.result.id.length <= 200
    ? acknowledgement.result.id
    : null;
  return { accepted: true, already_dispatched: false, attempt_id: active.id, status: 'dispatched', deployment_id: deploymentId };
}

async function noteAttemptError(env, cfg, attemptId, message, nowIso, fetchImpl) {
  try {
    await mutateD1(
      env,
      `UPDATE site_publish_attempts
          SET last_error = ?, updated_at = ?
        WHERE id = ? AND site_id = ? AND status = 'dispatched'`,
      [safeErrorText(message), nowIso, attemptId, cfg.siteId],
      fetchImpl,
    );
  } catch {
    return;
  }
}

function listDistributionFiles(distDir) {
  if (typeof distDir !== 'string' || !distDir || !fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    throw new PollerError('distribution directory is missing');
  }
  const files = [];
  const walk = (directory, prefix) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new PollerError('distribution contains a symbolic link');
      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        if (relative !== 'publish-receipt.json' && relative !== '_headers' && relative !== '_redirects') files.push(relative);
      } else {
        throw new PollerError('distribution contains an unsupported entry');
      }
    }
  };
  walk(distDir, '');
  files.sort();
  if (files.length > MAX_MANIFEST_FILES) throw new PollerError('distribution contains too many files');
  return files;
}

function readReceiptFile(distDir) {
  const receiptPath = path.join(distDir, 'publish-receipt.json');
  if (!fs.existsSync(receiptPath)) throw new PollerError('distribution receipt is missing');
  const stat = fs.lstatSync(receiptPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_RECEIPT_BYTES) {
    throw new PollerError('distribution receipt is invalid');
  }
  let text;
  try {
    text = fs.readFileSync(receiptPath, 'utf8');
  } catch {
    throw new PollerError('distribution receipt could not be read');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new PollerError('distribution receipt is not JSON');
  }
}

function writeReceiptFileAtomic(distDir, receipt) {
  const target = path.join(distDir, 'publish-receipt.json');
  const temporary = path.join(distDir, `.publish-receipt-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(receipt), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function buildManifest(distDir, files) {
  let totalBytes = 0;
  return files.map((filePath) => {
    const absolute = path.join(distDir, ...filePath.split('/'));
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) throw new PollerError('distribution file is invalid');
    totalBytes += stat.size;
    if (totalBytes > MAX_TOTAL_BYTES) throw new PollerError('artifact set is too large');
    const bytes = fs.readFileSync(absolute);
    if (bytes.length !== stat.size) throw new PollerError('distribution file changed while sealing');
    return { path: filePath, sha256: sha256(bytes), size: bytes.length };
  });
}

function routesForManifest(manifest) {
  const routes = [];
  for (const entry of manifest) {
    if (!entry.path.endsWith('.html')) continue;
    try {
      routes.push(parseArtifact(entry.path, 'artifact path').route);
    } catch (error) {
      throw new PollerError(error instanceof Error ? error.message : 'invalid artifact path');
    }
  }
  return routes;
}

function listingRouteArtifacts(slug) {
  return [
    artifactForRoute(`/peluang-usaha/${slug}`),
    artifactForRoute(`/peluang-usaha/${slug}/`),
  ];
}

function decodeHtmlAttr(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseDirectoryCards(html) {
  const opening = /<div\b[^>]*\bdata-franchise-card\b[^>]*>/g;
  const tags = [];
  let match;
  while ((match = opening.exec(html)) !== null) {
    tags.push({ tag: match[0], index: match.index });
  }
  const cards = [];
  for (let index = 0; index < tags.length; index += 1) {
    const start = tags[index].index;
    const end = index + 1 < tags.length ? tags[index + 1].index : html.length;
    const chunk = html.slice(start, end);
    const tag = tags[index].tag;
    const id = decodeHtmlAttr(/\bdata-franchise-id="([^"]*)"/.exec(tag)?.[1] || '');
    const digest = decodeHtmlAttr(/\bdata-content-digest="([^"]*)"/.exec(tag)?.[1] || '');
    const imageLink =
      /<a\b[^>]*class="[^"]*uc_post_grid_style_one_image[^"]*"[^>]*href="([^"]+)"/.exec(chunk)
      || /<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*uc_post_grid_style_one_image[^"]*"/.exec(chunk)
      || /<a\b[^>]*href="([^"]+)"/.exec(chunk);
    const href = decodeHtmlAttr(imageLink ? imageLink[1] : '');
    const slugMatch = /^\/peluang-usaha\/([a-z0-9][a-z0-9_-]{0,199})$/.exec(href);
    cards.push({ id, digest, href, slug: slugMatch ? slugMatch[1] : '' });
  }
  return cards;
}

function assertDetailBinding(html, slug, franchiseId, contentDigest) {
  const markers = [...html.matchAll(/<!--\s*(?:astro-generated:d1-franchisee\.id|d1-generated:franchisee\.id)[^\n]*?-->/g)].map((match) => match[0]);
  if (markers.length !== 1) throw new PollerError(`detail marker mismatch for /peluang-usaha/${slug}`);
  const expected = [
    `<!-- astro-generated:d1-franchisee.id:v1 slug=${slug} franchise_id=${franchiseId} content_digest=${contentDigest} -->`,
    `<!-- d1-generated:franchisee.id:v1 slug=${slug} franchise_id=${franchiseId} content_digest=${contentDigest} -->`,
  ];
  if (!expected.includes(markers[0])) throw new PollerError(`detail marker binding mismatch for /peluang-usaha/${slug}`);
}

function receiptStatusAllowed(active) {
  if (!active) return false;
  return (active.mode === 'github_direct_deploy' && active.status === 'reserved')
    || (active.mode === 'cloudflare_deploy_hook' && active.status === 'dispatched');
}

export function normalizeAstroWrapper(bytes) {
  // Exact, measured wrapper check only: Astro `<Fragment set:html={html} />` emits the
  // rendered HTML verbatim without wrapping tags, attributes, prices, links, or text.
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
}

function defaultRenderExpected(exportFile, outDir, rootDir = REPO_ROOT_DIR) {
  const tsxBin = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const scriptPath = path.join(rootDir, 'scripts', 'render-expected-distribution.ts');
  const runnerScript = fs.existsSync(scriptPath) ? scriptPath : RENDER_EXPECTED_SCRIPT;
  const result = fs.existsSync(tsxBin)
    ? spawnSync(process.execPath, [tsxBin, runnerScript, '--export-file', exportFile, '--out-dir', outDir], {
        cwd: rootDir,
        encoding: 'utf8',
        timeout: RENDER_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
    : spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['exec', 'tsx', runnerScript, '--export-file', exportFile, '--out-dir', outDir], {
        cwd: rootDir,
        encoding: 'utf8',
        timeout: RENDER_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        shell: process.platform === 'win32',
      });
  if (result.error) throw new PollerError(`independent render failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new PollerError(`independent render failed (${result.status ?? 'unknown'}): ${safeErrorText(result.stderr || result.stdout || '')}`);
  }
  const manifestPath = path.join(outDir, 'expected-manifest.json');
  if (!fs.existsSync(manifestPath)) throw new PollerError('independent render manifest is missing');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function assertExpectedExportMatchesD1(stagedRows, publicSlugs) {
  if (!Array.isArray(stagedRows) || stagedRows.length !== publicSlugs.size) {
    throw new PollerError('staged public export row count does not match fresh D1 export');
  }
  const seenSlugs = new Set();
  const seenIds = new Set();
  for (const row of stagedRows) {
    if (!isRecord(row) || typeof row.slug !== 'string' || typeof row.id !== 'string') {
      throw new PollerError('staged public export row is invalid');
    }
    if (seenSlugs.has(row.slug) || seenIds.has(row.id)) {
      throw new PollerError('staged public export contains duplicate routes');
    }
    seenSlugs.add(row.slug);
    seenIds.add(row.id);
    const expected = publicSlugs.get(row.slug);
    if (!expected || expected.id !== row.id) {
      throw new PollerError(`staged public export does not match fresh D1 export for /peluang-usaha/${row.slug}`);
    }
    const digest = listingProjectionDigest(row);
    if (digest !== expected.digest) {
      throw new PollerError(`staged public export content digest mismatch for /peluang-usaha/${row.slug}`);
    }
  }
}

function parsePublicListingRows(rows, label = 'D1 public export rows') {
  if (!Array.isArray(rows)) throw new PollerError(`${label} are invalid`);
  if (rows.length > PUBLIC_EXPORT_MAX_ROWS) throw new PollerError('public listing set exceeds the verification bound');
  const publicSlugs = new Map();
  const publicIds = new Set();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,199}$/.test(row.slug) || RESERVED_LISTING_SLUGS.includes(row.slug)) {
      throw new PollerError('D1 returned an invalid public listing slug');
    }
    if (typeof row.id !== 'string' || !row.id || row.id.length > 200) throw new PollerError('D1 returned an invalid public listing id');
    if (row.publication_status !== 'published') throw new PollerError('D1 returned a non-public listing row');
    if (publicSlugs.has(row.slug) || publicIds.has(row.id)) throw new PollerError('D1 returned duplicate public listing routes');
    let digest;
    try {
      digest = listingProjectionDigest(row);
    } catch {
      throw new PollerError('D1 returned an invalid public listing projection');
    }
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new PollerError('public listing projection digest is invalid');
    publicSlugs.set(row.slug, { id: row.id, digest });
    publicIds.add(row.id);
  }
  return { publicSlugs, publicIds };
}

const MANAGED_PAGE_KINDS = new Set(['directory', 'category-index', 'city-index', 'capital-index', 'detail', 'category', 'city', 'capital']);

export function readStagedPublicExportRows(exportFile) {
  if (typeof exportFile !== 'string' || !exportFile) throw new PollerError('staged public export file is missing');
  const resolvedExport = path.resolve(exportFile);
  if (!fs.existsSync(resolvedExport)) throw new PollerError('staged public export file is missing');
  const exportStat = fs.lstatSync(resolvedExport);
  if (!exportStat.isFile() || exportStat.isSymbolicLink() || exportStat.size > PUBLIC_EXPORT_MAX_BYTES) {
    throw new PollerError('staged public export file is invalid');
  }
  try {
    return JSON.parse(fs.readFileSync(resolvedExport, 'utf8'));
  } catch {
    throw new PollerError('staged public export file is invalid');
  }
}

function parseExpectedManifest(manifest, publicSlugs) {
  if (!isRecord(manifest) || manifest.schema_version !== 1 || !Array.isArray(manifest.routes)) {
    throw new PollerError('independent render manifest is invalid');
  }
  if (manifest.row_count !== publicSlugs.size) {
    throw new PollerError('independent render row count does not match public listing set');
  }
  const expectedDigestPairs = [...publicSlugs.entries()]
    .map(([slug, info]) => ({ id: info.id, slug, digest: info.digest }))
    .sort((a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id));
  if (manifest.export_digest !== sha256(JSON.stringify(expectedDigestPairs))) {
    throw new PollerError('independent render export digest does not match fresh D1 export');
  }
  const expectedByKey = new Map();
  for (const entry of manifest.routes) {
    if (!isRecord(entry) || typeof entry.artifact !== 'string' || typeof entry.route !== 'string' || typeof entry.kind !== 'string' || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new PollerError('independent render manifest entry is invalid');
    }
    let address;
    try {
      address = parseArtifact(entry.artifact, 'independent render manifest artifact');
    } catch {
      throw new PollerError(`independent render manifest entry is invalid: ${entry.artifact}`);
    }
    if (address.route !== entry.route || address.kind !== entry.kind || !MANAGED_PAGE_KINDS.has(address.kind)) {
      throw new PollerError(`independent render manifest entry is invalid: ${entry.artifact}`);
    }
    if (expectedByKey.has(address.key)) throw new PollerError(`independent render manifest contains duplicate page: ${entry.artifact}`);
    if (address.kind === 'detail') {
      const expectedInfo = typeof entry.slug === 'string' ? publicSlugs.get(entry.slug) : null;
      if (!expectedInfo || entry.id !== expectedInfo.id || entry.content_digest !== expectedInfo.digest) {
        throw new PollerError(`independent render entry mismatch for /peluang-usaha/${entry.slug}`);
      }
      const expectedKey = parseArtifact(artifactForRoute(`/peluang-usaha/${entry.slug}`), 'render detail route').key;
      if (expectedKey !== address.key) throw new PollerError(`independent render entry mismatch for /peluang-usaha/${entry.slug}`);
    }
    expectedByKey.set(address.key, { entry, address });
  }
  for (const [slug, info] of publicSlugs) {
    const key = parseArtifact(artifactForRoute(`/peluang-usaha/${slug}`), 'render detail route').key;
    const found = expectedByKey.get(key);
    if (!found || found.address.kind !== 'detail' || found.entry.slug !== slug || found.entry.id !== info.id || found.entry.content_digest !== info.digest) {
      throw new PollerError(`independent render manifest is missing detail for /peluang-usaha/${slug}`);
    }
  }
  for (const kind of ['directory', 'category-index', 'city-index', 'capital-index']) {
    if (![...expectedByKey.values()].some(({ address }) => address.kind === kind)) {
      throw new PollerError(`independent render manifest is missing ${kind} page`);
    }
  }
  return { expectedByKey };
}

async function renderExpectedManifestForRows({ distDir, rows, publicSlugs, stagingParentDir, renderRootDir, renderExpected }) {
  const stagingParent = typeof stagingParentDir === 'string' && stagingParentDir
    ? path.resolve(stagingParentDir)
    : path.dirname(path.resolve(distDir));
  fs.mkdirSync(stagingParent, { recursive: true, mode: 0o700 });
  const renderStageDir = fs.mkdtempSync(path.join(stagingParent, '.publish-render-check-'));
  try {
    const exportFile = path.join(renderStageDir, 'public-export.json');
    fs.writeFileSync(exportFile, JSON.stringify(rows), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const expectedDir = path.join(renderStageDir, 'expected');
    const renderFn = typeof renderExpected === 'function' ? renderExpected : defaultRenderExpected;
    const manifest = await renderFn(exportFile, expectedDir, renderRootDir || REPO_ROOT_DIR);
    return parseExpectedManifest(manifest, publicSlugs);
  } finally {
    if (fs.existsSync(renderStageDir)) fs.rmSync(renderStageDir, { recursive: true, force: true });
  }
}

export async function prepareProductionDistribution({
  distDir,
  rows,
  cfg,
  fetchImpl = fetch,
  reserveReceiptFile = false,
  env = null,
  stagingParentDir,
  renderRootDir,
  renderExpected,
  log = null,
  timeoutMs,
  errorFactory,
} = {}) {
  if (!isRecord(cfg) || typeof cfg.siteId !== 'string') throw new PollerError('production distribution configuration is missing');
  const { publicSlugs } = parsePublicListingRows(rows, 'production public rows');
  const { expectedByKey } = await renderExpectedManifestForRows({
    distDir,
    rows,
    publicSlugs,
    stagingParentDir,
    renderRootDir,
    renderExpected,
  });
  let inventory;
  try {
    inventory = inventoryDistribution(distDir, { label: 'current public HTML' });
  } catch (error) {
    throw new PollerError(error instanceof Error ? error.message : 'distribution inventory failed');
  }
  const actualManaged = new Map();
  for (const item of inventory.htmlEntries) {
    if (item.isStub || item.isTechnical) continue;
    if (!MANAGED_PAGE_KINDS.has(item.address.kind)) continue;
    if (actualManaged.has(item.address.key)) {
      throw new PollerError(`built distribution contains duplicate managed pages for ${item.address.key}`);
    }
    actualManaged.set(item.address.key, item);
  }
  for (const [key, actual] of actualManaged) {
    if (!expectedByKey.has(key)) {
      if (actual.address.kind === 'detail') throw new PollerError(`distribution contains an undeclared listing page: ${actual.relative}`);
      throw new PollerError(`distribution contains an unexpected ${actual.address.kind} page: ${actual.relative}`);
    }
  }
  // Set equality and identity come before the byte comparison, so the error names what is wrong:
  // a missing listing page, then the directory cards, then any other missing page.
  for (const [key, { entry }] of expectedByKey) {
    if (entry.kind === 'detail' && !actualManaged.has(key)) throw new PollerError(`D1 public listing route is missing from the built distribution: ${entry.route}`);
  }
  const directoryArtifact = [...expectedByKey]
    .filter(([, { entry }]) => entry.kind === 'directory')
    .map(([key]) => actualManaged.get(key))[0];
  if (!directoryArtifact) throw new PollerError('directory page artifact is missing from the built distribution');
  const directoryHtml = fs.readFileSync(directoryArtifact.absolute, 'utf8');
  const cards = parseDirectoryCards(directoryHtml);
  if (cards.length !== publicSlugs.size) throw new PollerError('directory card set does not match the public listing set');
  const seenCardIds = new Set();
  const seenCardSlugs = new Set();
  for (const card of cards) {
    if (!card.id || !card.slug || !card.digest) throw new PollerError('directory card is missing its identity or content digest');
    if (seenCardIds.has(card.id) || seenCardSlugs.has(card.slug)) throw new PollerError('directory contains duplicate listing cards');
    seenCardIds.add(card.id);
    seenCardSlugs.add(card.slug);
    const expected = publicSlugs.get(card.slug);
    if (!expected || expected.id !== card.id) throw new PollerError(`directory card id/href pair does not match the public listing set for ${card.slug}`);
    if (expected.digest !== card.digest) throw new PollerError(`directory card content digest does not match the current export for /peluang-usaha/${card.slug}`);
    const expectedHref = `/peluang-usaha/${card.slug}`;
    if (card.href !== expectedHref) throw new PollerError(`directory card primary link does not match for /peluang-usaha/${card.slug}`);
  }
  for (const [slug, expected] of publicSlugs) {
    if (!seenCardIds.has(expected.id) || !seenCardSlugs.has(slug)) throw new PollerError(`directory card is missing for /peluang-usaha/${slug}`);
  }
  for (const [key, { entry }] of expectedByKey) {
    if (actualManaged.has(key)) continue;
    if (entry.kind.endsWith('-index')) throw new PollerError(`directory index artifact is missing from the built distribution: ${entry.route}`);
    throw new PollerError(`expected ${entry.kind} page is missing from the built distribution: ${entry.route}`);
  }
  const detailArtifacts = new Map();
  for (const [key, { entry }] of expectedByKey) {
    if (entry.kind !== 'detail') continue;
    const actual = actualManaged.get(key);
    const expectedInfo = publicSlugs.get(entry.slug);
    assertDetailBinding(fs.readFileSync(actual.absolute, 'utf8'), entry.slug, expectedInfo.id, expectedInfo.digest);
    detailArtifacts.set(entry.slug, actual);
  }
  for (const [key, { entry }] of expectedByKey) {
    const actual = actualManaged.get(key);
    const builtBytes = normalizeAstroWrapper(fs.readFileSync(actual.absolute));
    if (builtBytes.length !== entry.size || sha256(builtBytes) !== entry.sha256) {
      throw new PollerError(`rendered HTML does not match independent render for ${entry.route || actual.relative}`);
    }
  }

  const historyEnv = env || {
    CLOUDFLARE_ACCOUNT_ID: cfg.accountId,
    CLOUDFLARE_D1_DATABASE_ID: cfg.databaseId,
    CLOUDFLARE_API_TOKEN: cfg.apiToken,
  };
  const historyTimeoutMs = timeoutMs === undefined ? requestTimeoutMs(historyEnv) : timeoutMs;
  const historyErrorFactory = typeof errorFactory === 'function' ? errorFactory : (message) => new PollerError(message);
  let pageHistory;
  try {
    pageHistory = await reconcilePublicPageHistory({
      env: historyEnv,
      siteId: cfg.siteId,
      distDir,
      inventory,
      fetchImpl,
      timeoutMs: historyTimeoutMs,
      reserveReceiptFile,
      errorFactory: historyErrorFactory,
      log: typeof log === 'function' ? log : null,
    });
  } catch (error) {
    if (error instanceof PollerError) throw error;
    throw new PollerError(error instanceof Error ? error.message : 'page history reconciliation failed');
  }
  const publicRoutes = inventory.htmlEntries
    .filter((item) => !item.isStub)
    .map((item) => item.address.route)
    .sort();
  const publicKeys = new Set(inventory.htmlEntries.filter((item) => !item.isStub).map((item) => item.address.key));
  const stubRoutes = [...pageHistory.stubRoutes].sort();
  for (const route of stubRoutes) {
    if (publicKeys.has(routeKey(route, 'stub route'))) throw new PollerError(`removed-listing stub route conflicts with a public route: ${route}`);
    const artifact = artifactForRoute(route);
    const absolute = path.join(path.resolve(distDir), ...artifact.split('/'));
    if (!fs.existsSync(absolute)) throw new PollerError(`removed listing stub is missing from the built distribution: ${route}`);
    const bytes = fs.readFileSync(absolute);
    if (!bytes.equals(REMOVED_LISTING_STUB_BYTES)) throw new PollerError(`removed listing stub does not match the canonical stub: ${route}`);
  }
  const listingBindings = [...publicSlugs.entries()]
    .map(([slug, info]) => {
      const actual = detailArtifacts.get(slug);
      if (!actual) throw new PollerError(`D1 public listing route is missing from the built distribution: /peluang-usaha/${slug}`);
      return {
        route: actual.address.route,
        franchise_id: info.id,
        content_digest: info.digest,
      };
    })
    .sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
  const capacity = { fileCount: pageHistory.fileCount, remainingFileCapacity: pageHistory.remainingFileCapacity };
  return {
    publicRoutes,
    listingBindings,
    stubRoutes,
    capacity,
    fileCount: capacity.fileCount,
    remainingFileCapacity: capacity.remainingFileCapacity,
    pageHistory,
    inventory,
  };
}

export async function prepareReceiptTemplate(env, distDir, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const fetchImpl = fetchImplFromOptions(options);
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!receiptStatusAllowed(active)) throw new PollerError('no eligible publish attempt for receipt preparation');
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  return prepareReceiptForAttempt(env, cfg, active, distDir, now, fetchImpl, options);
}

async function prepareReceiptForAttempt(env, cfg, active, distDir, now, fetchImpl, options = {}) {
  const exportResult = await fetchPublicExportBounded({
    env,
    sql: buildListingSql(cfg.siteId),
    fetchImpl,
    timeoutMs: requestTimeoutMs(env),
    maxBytes: PUBLIC_EXPORT_MAX_BYTES,
    maxRows: PUBLIC_EXPORT_MAX_ROWS,
    errorFactory: (message) => new PollerError(message),
  });
  const publicRows = exportResult.rows;
  if (publicRows.length > PUBLIC_EXPORT_MAX_ROWS) throw new PollerError('public listing set exceeds the verification bound');
  const { publicSlugs } = parsePublicListingRows(publicRows, 'D1 public export rows');

  const snapshotIds = active.requests.map((item) => item.id);
  if (snapshotIds.length === 0 || snapshotIds.length > MAX_SNAPSHOT_REQUESTS) throw new PollerError('publish attempt snapshot is empty or too large');
  const requestById = new Map();
  for (let offset = 0; offset < snapshotIds.length; offset += D1_CHUNK_SIZE) {
    const chunk = snapshotIds.slice(offset, offset + D1_CHUNK_SIZE);
    const idPlaceholders = chunk.map(() => '?').join(', ');
    const chunkRows = await queryD1(
      env,
      `SELECT id, franchise_id, reason, entity_type, entity_id, metadata
         FROM site_rebuild_requests
        WHERE site_id = ? AND id IN (${idPlaceholders})
        ORDER BY created_at ASC, id ASC
        LIMIT ${chunk.length + 1}`,
      [cfg.siteId, ...chunk],
      fetchImpl,
    );
    for (const row of chunkRows) {
      if (!isRecord(row) || typeof row.id !== 'string') throw new PollerError('invalid claimed rebuild request');
      if (requestById.has(row.id)) throw new PollerError('duplicate claimed rebuild request');
      requestById.set(row.id, row);
    }
  }
  if (requestById.size > MAX_SNAPSHOT_REQUESTS) throw new PollerError('claimed rebuild requests exceed the snapshot limit');
  for (const id of snapshotIds) {
    if (!requestById.has(id)) throw new PollerError('a claimed rebuild request is missing from the queue');
  }
  const requestRows = snapshotIds.map((id) => requestById.get(id));

  const franchiseIds = [...new Set(requestRows.map((row) => row.franchise_id).filter((value) => typeof value === 'string' && value.length > 0))];
  const removedSlugs = new Set();
  const franchiseState = new Map();
  for (let offset = 0; offset < franchiseIds.length; offset += D1_CHUNK_SIZE) {
    const chunk = franchiseIds.slice(offset, offset + D1_CHUNK_SIZE);
    const franchisePlaceholders = chunk.map(() => '?').join(', ');
    const stateRows = await queryD1(
      env,
      `SELECT f.id, f.status, p.slug, p.publication_status,
              EXISTS (SELECT 1 FROM franchise_submission_reviews sr WHERE sr.franchise_id = f.id AND sr.status <> 'approved') AS review_blocked
         FROM franchises f
         LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
        WHERE f.id IN (${franchisePlaceholders})
        LIMIT 500`,
      [cfg.siteId, ...chunk],
      fetchImpl,
    );
    for (const row of stateRows) {
      if (!isRecord(row) || typeof row.id !== 'string') throw new PollerError('invalid claimed franchise state');
      franchiseState.set(row.id, row);
    }
  }
  for (const row of requestRows) {
    const metadata = parseJsonObjectMetadata(row.metadata, 'claimed request');
    const meta = metadata ? JSON.parse(metadata) : {};
    const validSlug = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,199}$/.test(value) && !RESERVED_LISTING_SLUGS.includes(value);
    const metadataSlug = validSlug(meta.slug) ? meta.slug : null;
    const previousSlug = validSlug(meta.previous_slug) ? meta.previous_slug : null;
    if (typeof row.franchise_id === 'string' && row.franchise_id.length > 0) {
      const state = franchiseState.get(row.franchise_id) || null;
      const publishable = Boolean(state && typeof state.slug === 'string' && publicSlugs.get(state.slug)?.id === row.franchise_id);
      if (publishable) {
        if (!publicSlugs.has(state.slug)) throw new PollerError('D1 public listing is missing from the public route query');
        for (const maybeOld of [metadataSlug, previousSlug]) {
          if (maybeOld && maybeOld !== state.slug) removedSlugs.add(maybeOld);
        }
        continue;
      }
      const removedSlug = (typeof state?.slug === 'string' && /^[a-z0-9][a-z0-9_-]{0,199}$/.test(state.slug)) ? state.slug : metadataSlug;
      if (removedSlug && !RESERVED_LISTING_SLUGS.includes(removedSlug)) removedSlugs.add(removedSlug);
      if (metadataSlug && metadataSlug !== removedSlug) removedSlugs.add(metadataSlug);
      if (previousSlug && previousSlug !== removedSlug) removedSlugs.add(previousSlug);
      if (!removedSlug && (meta.from === 'published' || row.reason === 'dashboard_publication_update' || meta.to === 'archived')) {
        throw new PollerError('cannot determine the removed route for a claimed request');
      }
    }
  }
  for (const slug of publicSlugs.keys()) removedSlugs.delete(slug);

  if (typeof options.exportStagingFile === 'string' && options.exportStagingFile) {
    const stagedRows = readStagedPublicExportRows(options.exportStagingFile);
    assertExpectedExportMatchesD1(stagedRows, publicSlugs);
  }
  const production = await prepareProductionDistribution({
    distDir,
    rows: publicRows,
    cfg,
    env,
    fetchImpl,
    reserveReceiptFile: true,
    stagingParentDir: options.stagingParentDir,
    renderRootDir: options.renderRootDir,
    renderExpected: options.renderExpected,
    log: typeof options.log === 'function' ? options.log : null,
    timeoutMs: requestTimeoutMs(env),
    errorFactory: (message) => new PollerError(message),
  });
  const sortedRoutes = [...production.publicRoutes].sort();
  const sortedStubRoutes = [...production.stubRoutes].sort();
  if (sortedRoutes.length === 0) throw new PollerError('distribution has no routes to publish');
  const publicKeys = new Set(sortedRoutes.map((route) => routeKey(route, 'public route')));
  const stubKeys = new Set([
    ...sortedStubRoutes.map((route) => routeKey(route, 'stub route')),
    ...production.inventory.existingStubs.map((stubPath) => parseArtifact(stubPath, 'stub path').key),
  ]);
  const removedRoutes = new Set();
  for (const slug of removedSlugs) {
    const addresses = listingRouteArtifacts(slug).map((artifact) => parseArtifact(artifact, 'removed listing path'));
    if (addresses.some((address) => publicKeys.has(address.key) || stubKeys.has(address.key))) continue;
    for (const address of addresses) removedRoutes.add(address.route);
  }
  const sortedRemoved = [...removedRoutes].sort();
  const body = {
    schema_version: RECEIPT_VERSION,
    attempt_id: active.id,
    site_id: cfg.siteId,
    mode: active.mode,
    target_ref: cfg.targetRef,
    snapshot_digest: active.snapshotDigest,
    source_revision: cfg.sourceRevision,
    generated_at: now.iso,
    routes: sortedRoutes,
    listing_bindings: production.listingBindings,
    stub_routes: sortedStubRoutes,
    removed_routes: sortedRemoved,
    artifact_manifest: [],
  };
  const template = { ...body, artifact_digest: computeReceiptDigest(body) };
  validateReceipt(template, expectedFromAttempt(active, cfg), { template: true });
  const target = path.join(distDir, 'publish-receipt.json');
  const temporary = path.join(distDir, `.publish-receipt-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(template), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
  return { prepared: true, attemptId: active.id, routes: sortedRoutes.length, stubRoutes: sortedStubRoutes.length, removedRoutes: sortedRemoved.length, digest: template.artifact_digest, pageHistory: production.capacity };
}

export async function sealDistribution(env, distDir, options = {}) {
  const cfg = validateConfiguration(env);
  parseNow(options);
  const active = await readActiveAttempt(env, cfg, fetchImplFromOptions(options));
  if (!receiptStatusAllowed(active)) throw new PollerError('no eligible publish attempt to seal');
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  return sealDistributionForAttempt(cfg, active, distDir);
}

function sealDistributionForAttempt(cfg, active, distDir) {
  try {
    assertDeploymentFileBudget(distDir, [], { maxFiles: MAX_MANIFEST_FILES });
  } catch (error) {
    throw new PollerError(error instanceof Error ? error.message : 'deployment file budget check failed');
  }
  const files = listDistributionFiles(distDir);
  const manifest = buildManifest(distDir, files);
  const actualRoutes = routesForManifest(manifest);
  if (!fs.existsSync(path.join(distDir, 'publish-receipt.json'))) {
    throw new PollerError('distribution receipt template is missing; run prepare-receipt before sealing');
  }
  const template = readReceiptFile(distDir);
  const templateKeys = isRecord(template) && template.schema_version === RECEIPT_VERSION_V1 ? RECEIPT_KEYS_V1 : RECEIPT_KEYS;
  if (!exactKeys(template, templateKeys)) throw new PollerError('distribution receipt template fields are invalid');
  if (template.artifact_manifest.length !== 0) throw new PollerError('distribution receipt template must not declare artifacts before sealing');
  const provisional = validateReceipt(template, expectedFromAttempt(active, cfg), { template: true });
  if (provisional.manifest.length !== 0) throw new PollerError('distribution receipt template must be empty');
  const declaredRouteFiles = new Set([...provisional.routes, ...provisional.stubRoutes, ...actualRoutes].map((route) => artifactForRoute(route)));
  for (const route of actualRoutes) {
    if (!provisional.routes.includes(route) && !provisional.stubRoutes.includes(route) && route !== '/404.html') {
      throw new PollerError(`distribution contains an undeclared page route: ${route}`);
    }
  }
  let routes = provisional.routes;
  for (const route of actualRoutes) {
    if (!routes.includes(route)) {
      if (route === '/404.html') routes = [...routes, route].sort();
    }
  }
  for (const route of routes) {
    if (!manifest.some((entry) => entry.path === artifactForRoute(route))) {
      throw new PollerError('declared distribution route is missing from built files');
    }
  }
  for (const route of provisional.stubRoutes) {
    if (!manifest.some((entry) => entry.path === artifactForRoute(route))) {
      throw new PollerError('declared removed-listing stub is missing from built files');
    }
  }
  for (const route of provisional.removedRoutes) {
    if (manifest.some((entry) => entry.path === artifactForRoute(route))) {
      throw new PollerError('removed route is still present in the built distribution');
    }
  }
  const declaredArtifacts = new Set(declaredRouteFiles);
  for (const route of [...routes, ...provisional.stubRoutes]) declaredArtifacts.add(artifactForRoute(route));
  for (const entry of manifest) {
    if (/\.html?$/i.test(entry.path) && !declaredArtifacts.has(entry.path) && !(entry.path === '404.html')) {
      throw new PollerError('distribution contains an undeclared HTML artifact');
    }
  }
  const body = {
    schema_version: RECEIPT_VERSION,
    attempt_id: template.attempt_id,
    site_id: template.site_id,
    mode: template.mode,
    target_ref: template.target_ref,
    snapshot_digest: template.snapshot_digest,
    source_revision: template.source_revision,
    generated_at: template.generated_at,
    routes,
    listing_bindings: template.listing_bindings ?? [],
    stub_routes: template.stub_routes ?? [],
    removed_routes: template.removed_routes,
    artifact_manifest: manifest,
  };
  const sealed = { ...body, artifact_digest: computeReceiptDigest(body) };
  validateReceipt(sealed, expectedFromAttempt(active, cfg));
  writeReceiptFileAtomic(distDir, sealed);
  return { sealed: true, attemptId: active.id, routes: sealed.routes.length, stubRoutes: sealed.stub_routes.length, files: sealed.artifact_manifest.length, digest: sealed.artifact_digest };
}

function fetchImplFromOptions(options) {
  return typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
}

export async function verifyBuiltReceipt(env, distDir, options = {}) {
  const cfg = validateConfiguration(env);
  parseNow(options);
  const active = await readActiveAttempt(env, cfg, fetchImplFromOptions(options));
  if (!active || active.status !== 'reserved') throw new PollerError('no reserved publish attempt for built receipt');
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  const receipt = readReceiptFile(distDir);
  const expected = expectedFromAttempt(active, cfg);
  const normalized = validateReceipt(receipt, expected);
  const files = listDistributionFiles(distDir);
  const manifest = buildManifest(distDir, files);
  if (files.length !== normalized.manifest.length) throw new PollerError('distribution contains unlisted files');
  for (let index = 0; index < files.length; index += 1) {
    const declared = normalized.manifest[index];
    const actual = manifest[index];
    if (!declared || declared.path !== files[index] || actual.path !== declared.path || actual.sha256 !== declared.sha256 || actual.size !== declared.size) {
      throw new PollerError('distribution file set does not match its sealed receipt');
    }
  }
  for (const route of normalized.routes) {
    const artifact = artifactForRoute(route);
    if (!files.includes(artifact)) throw new PollerError('route artifact is missing from distribution');
  }
  for (const route of normalized.stubRoutes) {
    const artifact = artifactForRoute(route);
    if (!files.includes(artifact)) throw new PollerError('removed-listing stub artifact is missing from distribution');
  }
  for (const route of normalized.removedRoutes) {
    if (files.includes(artifactForRoute(route))) throw new PollerError('removed route remains in distribution');
  }
  return { valid: true, attemptId: active.id, routes: normalized.routes.length, stubRoutes: normalized.stubRoutes.length, files: files.length, digest: normalized.digest };
}

export async function dispatchDirect(env, fetchImpl = fetch, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const state = await resolveState(env, cfg, fetchImpl);
  if (state.publishMode !== 'github_direct_deploy') throw new PollerError('site is not configured for direct deployment');
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!active || active.status !== 'reserved' || active.mode !== 'github_direct_deploy') {
    throw new PollerError('no reserved direct publish attempt');
  }
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  const distDir = options.distDir;
  if (typeof distDir !== 'string' || !distDir) throw new PollerError('distribution directory is required');
  const verified = await verifyBuiltReceipt(env, distDir, { fetchImpl });
  if (verified.attemptId !== active.id) throw new PollerError('built receipt does not match reserved attempt');
  await mutateD1(
    env,
    `UPDATE site_publish_attempts
        SET status = 'dispatched', dispatched_at = ?, updated_at = ?
      WHERE id = ? AND site_id = ? AND status = 'reserved'`,
    [now.iso, now.iso, active.id, cfg.siteId],
    fetchImpl,
  );
  return { dispatched: true, attempt_id: active.id, status: 'dispatched', routes: verified.routes };
}

export async function finalizeAttempt(env, fetchImpl = fetch, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const state = await resolveState(env, cfg, fetchImpl);
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!active) throw new PollerError('no active publish attempt to finalize');
  assertOptionAttemptId(options, active);
  if (active.mode !== state.publishMode) throw new PollerError('publish mode changed before finalization');
  if (active.status !== 'dispatched') throw new PollerError('publish attempt is not awaiting receipt verification');
  assertAttemptBinding(cfg, active);
  return verifyAndFinalize(env, cfg, active, now.iso, fetchImpl);
}

export async function markFailed(env, fetchImpl = fetch, message = '', options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!active) throw new PollerError('no active publish attempt to release');
  assertOptionAttemptId(options, active);
  if (active.status === 'dispatched') throw new PollerError('dispatched publication outcome is unknown and cannot be released');
  if (active.status === 'unconfirmed') throw new PollerError('unconfirmed publication requires operator reconciliation');
  if (active.status !== 'claimed' && active.status !== 'reserved') throw new PollerError('publish attempt cannot be released');
  await releaseAttempt(env, cfg, active, message, now.iso, fetchImpl);
  return { released: true, attemptId: active.id, status: 'failed_retryable' };
}

// The one fixed production identity: host builds export and record page history with exactly this.
export const HOST_PRODUCTION = Object.freeze({
  repository: 'cfpages-syamsulalam-net/Franchisee.id',
  ...REPOS['cfpages-syamsulalam-net/Franchisee.id'],
  targetRef: 'main',
});

// Cloudflare Pages sets CF_PAGES, CF_PAGES_BRANCH, CF_PAGES_COMMIT_SHA and CF_PAGES_URL, but no project name.
function otherPagesProject(env) {
  return Boolean(env.CF_PAGES_PROJECT_NAME) && env.CF_PAGES_PROJECT_NAME !== HOST_PRODUCTION.project;
}

function hostIdentity(env) {
  if (!isRecord(env) || env.CF_PAGES !== '1') throw new PollerError('not a Cloudflare Pages production host build');
  if (otherPagesProject(env)) throw new PollerError('host project does not match the production project');
  if (env.CF_PAGES_BRANCH !== HOST_PRODUCTION.targetRef) throw new PollerError('host branch does not match the production branch');
  const commit = env.CF_PAGES_COMMIT_SHA;
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) throw new PollerError('host commit sha is missing or malformed');
  return commit;
}

export function hostD1Env(env) {
  if (typeof env.CLOUDFLARE_API_TOKEN !== 'string' || env.CLOUDFLARE_API_TOKEN.length < 8 || env.CLOUDFLARE_API_TOKEN.length > 4096 || hasControl(env.CLOUDFLARE_API_TOKEN) || /\s/.test(env.CLOUDFLARE_API_TOKEN)) {
    throw new PollerError('Cloudflare API token is missing or malformed');
  }
  const d1Env = {
    CLOUDFLARE_ACCOUNT_ID: HOST_PRODUCTION.accountId,
    CLOUDFLARE_D1_DATABASE_ID: HOST_PRODUCTION.databaseId,
    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
  };
  if (env.PUBLISH_REQUEST_TIMEOUT_MS !== undefined && env.PUBLISH_REQUEST_TIMEOUT_MS !== '') {
    d1Env.PUBLISH_REQUEST_TIMEOUT_MS = env.PUBLISH_REQUEST_TIMEOUT_MS;
  }
  return d1Env;
}

function hostAttemptConfig(env) {
  const sourceRevision = hostIdentity(env);
  return {
    repository: HOST_PRODUCTION.repository,
    siteId: HOST_PRODUCTION.siteId,
    project: HOST_PRODUCTION.project,
    accountId: HOST_PRODUCTION.accountId,
    databaseId: HOST_PRODUCTION.databaseId,
    targetRef: HOST_PRODUCTION.targetRef,
    defaultBranch: HOST_PRODUCTION.targetRef,
    sourceRevision,
    forcePublish: false,
  };
}

export function classifyHostBuild(env) {
  if (!isRecord(env) || env.CF_PAGES !== '1') return 'normal';
  if (typeof env.CF_PAGES_BRANCH !== 'string' || env.CF_PAGES_BRANCH.length === 0) {
    throw new PollerError('host build identity is incomplete: CF_PAGES_BRANCH is required');
  }
  if (otherPagesProject(env) || env.CF_PAGES_BRANCH !== HOST_PRODUCTION.targetRef) {
    return 'preview';
  }
  hostIdentity(env);
  return 'production';
}

export function isProductionHostBuild(env) {
  try {
    return classifyHostBuild(env) === 'production';
  } catch {
    return false;
  }
}

export async function captureHostHookContext(env, fetchImpl = fetch) {
  const cfg = hostAttemptConfig(env);
  const d1Env = hostD1Env(env);
  const rows = await queryD1(
    d1Env,
    `SELECT ${ATTEMPT_COLUMNS}
       FROM site_publish_attempts
      WHERE site_id = ? AND mode = 'cloudflare_deploy_hook' AND status = 'dispatched'
      ORDER BY created_at ASC, id ASC
      LIMIT 2`,
    [cfg.siteId],
    fetchImpl,
  );
  if (rows.length === 0) return null;
  if (rows.length > 1) throw new PollerError('multiple dispatched hook attempts exist for this site');
  const attempt = normalizeAttemptRow(rows[0], cfg);
  if (attempt.mode !== 'cloudflare_deploy_hook' || attempt.status !== 'dispatched') {
    throw new PollerError('active hook attempt is not awaiting host build');
  }
  if (attempt.targetRef !== HOST_PRODUCTION.targetRef) throw new PollerError('hook attempt target ref does not match the production branch');
  if (!attempt.sourceRevision) throw new PollerError('publish attempt has no pinned source revision');
  if (attempt.sourceRevision !== cfg.sourceRevision) {
    throw new PollerError('host revision does not match the dispatched attempt pin; reconciliation required');
  }
  const queued = await readQueuedForAttempt(d1Env, attempt, fetchImpl);
  assertExactQueuedSet(attempt, queued);
  return {
    attemptId: attempt.id,
    snapshotDigest: attempt.snapshotDigest,
    targetRef: attempt.targetRef,
    sourceRevision: attempt.sourceRevision,
    requests: attempt.requests.map((item) => ({
      id: item.id,
      status: item.status,
      created_at: item.created_at,
      metadata: item.metadata,
    })),
  };
}

function validateHostContextShape(context) {
  if (!isRecord(context)) throw new PollerError('host publish context is invalid');
  if (typeof context.attemptId !== 'string' || !/^pub_[A-Za-z0-9-]{8,100}$/.test(context.attemptId)) {
    throw new PollerError('host publish context attempt id is invalid');
  }
  if (typeof context.snapshotDigest !== 'string' || !/^[0-9a-f]{64}$/.test(context.snapshotDigest)) {
    throw new PollerError('host publish context snapshot digest is invalid');
  }
  if (context.targetRef !== HOST_PRODUCTION.targetRef) throw new PollerError('host publish context ref is invalid');
  if (typeof context.sourceRevision !== 'string' || !/^[0-9a-f]{40}$/.test(context.sourceRevision)) {
    throw new PollerError('host publish context revision is invalid');
  }
  if (!Array.isArray(context.requests) || context.requests.length === 0 || context.requests.length > MAX_SNAPSHOT_REQUESTS) {
    throw new PollerError('host publish context snapshot is invalid');
  }
}

async function verifyHostContext(env, context, fetchImpl) {
  validateHostContextShape(context);
  const cfg = hostAttemptConfig(env);
  const d1Env = hostD1Env(env);
  if (context.sourceRevision !== cfg.sourceRevision) {
    throw new PollerError('host revision does not match the captured publish context');
  }
  const active = await readActiveAttempt(d1Env, cfg, fetchImpl);
  if (!active || active.id !== context.attemptId || active.mode !== 'cloudflare_deploy_hook' || active.status !== 'dispatched') {
    throw new PollerError('dispatched hook attempt is no longer active');
  }
  if (active.snapshotDigest !== context.snapshotDigest || active.sourceRevision !== context.sourceRevision || active.targetRef !== context.targetRef) {
    throw new PollerError('dispatched hook attempt binding changed after capture');
  }
  if (!active.sourceRevision || active.sourceRevision !== cfg.sourceRevision) {
    throw new PollerError('dispatched hook attempt source revision does not match the host');
  }
  const queued = await readQueuedForAttempt(d1Env, active, fetchImpl);
  assertExactQueuedSet(active, queued);
  if (queued.length !== context.requests.length) throw new PollerError('queued rows changed after capture');
  const expectedById = new Map(context.requests.map((item) => [item.id, item]));
  for (const row of queued) {
    const expected = expectedById.get(row.id);
    if (!expected || row.created_at !== expected.created_at) {
      throw new PollerError('queued rows changed after capture');
    }
    if (metadataWithoutAttempt(row.metadata) !== metadataWithoutAttempt(expected.metadata)) {
      throw new PollerError('queued rows changed after capture');
    }
    expectedById.delete(row.id);
  }
  if (expectedById.size !== 0) throw new PollerError('queued rows changed after capture');
  return { cfg, d1Env, active };
}

export async function prepareHostReceipt(env, context, distDir, options = {}) {
  const now = parseNow(options);
  const fetchImpl = fetchImplFromOptions(options);
  const { cfg, d1Env, active } = await verifyHostContext(env, context, fetchImpl);
  return prepareReceiptForAttempt(d1Env, cfg, active, distDir, now, fetchImpl, options);
}

export async function sealHostDistribution(env, context, distDir, options = {}) {
  const fetchImpl = fetchImplFromOptions(options);
  const { cfg, active } = await verifyHostContext(env, context, fetchImpl);
  return sealDistributionForAttempt(cfg, active, distDir);
}

function appendGithubOutputs(filePath, result) {
  if (!filePath) return;
  const allowed = [
    'should_publish', 'should_direct_deploy', 'should_call_deploy_hook', 'publish_mode',
    'attempt_id', 'snapshot_digest', 'skip_reason', 'bypass_interval',
    'verification_status', 'verification_error',
  ];
  const lines = [];
  for (const key of allowed) {
    const value = result[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') continue;
    lines.push(`${key}=${String(value).replace(/[\r\n]/g, ' ')}`);
  }
  lines.push(`claimed_request_ids=${Array.isArray(result.claimed_request_ids) ? result.claimed_request_ids.join(',') : ''}`);
  fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function writeResult(outputPath, result) {
  if (!outputPath) return;
  fs.writeFileSync(outputPath, `${JSON.stringify(result)}\n`, { encoding: 'utf8', flag: 'wx' });
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const values = {};
  while (args.length > 0) {
    const token = args.shift();
    if (!token.startsWith('--')) throw new PollerError('argument syntax is invalid');
    const value = args.shift();
    if (value === undefined || value.startsWith('--')) throw new PollerError('argument value is missing');
    values[token.slice(2)] = value;
  }
  return { command, values };
}

async function cli() {
  const { command, values } = parseArgs(process.argv.slice(2));
  const env = process.env;
  const options = { now: values.now, attemptId: values['attempt-id'] };
  let result;
  if (command === 'run') result = await run(env, fetch, options);
  else if (command === 'reserve') result = await reserveAttempt(env, fetch, options);
  else if (command === 'dispatch-hook') result = await dispatchHook(env, fetch, options);
  else if (command === 'prepare-receipt') result = await prepareReceiptTemplate(env, values['dist-dir'], {
    ...options,
    fetchImpl: fetch,
    exportStagingFile: values['export-file'],
    stagingParentDir: values['staging-parent-dir'],
  });
  else if (command === 'seal-dist') result = await sealDistribution(env, values['dist-dir'], { ...options, fetchImpl: fetch });
  else if (command === 'verify-built') result = await verifyBuiltReceipt(env, values['dist-dir'], { ...options, fetchImpl: fetch });
  else if (command === 'dispatch-direct') result = await dispatchDirect(env, fetch, { ...options, distDir: values['dist-dir'] });
  else if (command === 'finalize') result = await finalizeAttempt(env, fetch, options);
  else if (command === 'mark-failed') result = await markFailed(env, fetch, values.message || '', options);
  else throw new PollerError('unknown poller command');
  writeResult(values['result-file'], result);
  appendGithubOutputs(values['github-output'], result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cli().catch((error) => {
    const message = error instanceof PollerError ? error.message : 'publish poller failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
