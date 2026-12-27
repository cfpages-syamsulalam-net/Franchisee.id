import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PUBLIC_LISTING_PREDICATE, RESERVED_LISTING_SLUGS } from '../src/lib/public-predicate.mjs';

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
const RECEIPT_VERSION = 1;
const MAX_ATTEMPT_REQUESTS = 50;
// Cloudflare Pages free plan: 500 builds a month for the whole account. A database setting may be stricter, never looser.
export const MAX_DAILY_PUBLISHES = 4;
export const MIN_PUBLISH_INTERVAL_MINUTES = 180;
const MAX_SNAPSHOT_REQUESTS = 200;
const MAX_SNAPSHOT_BYTES = 200000;
const MAX_RECEIPT_BYTES = 1000000;
const MAX_MANIFEST_FILES = 5000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const RECEIPT_KEYS = [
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
  if (!isRecord(env)) throw new PollerError('D1 configuration is required');
  if (typeof env.CLOUDFLARE_ACCOUNT_ID !== 'string' || !/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID)) {
    throw new PollerError('invalid Cloudflare account');
  }
  if (typeof env.CLOUDFLARE_D1_DATABASE_ID !== 'string' || !/^[a-f0-9-]{36}$/i.test(env.CLOUDFLARE_D1_DATABASE_ID)) {
    throw new PollerError('invalid D1 database');
  }
  if (typeof env.CLOUDFLARE_API_TOKEN !== 'string' || env.CLOUDFLARE_API_TOKEN.length < 8 || hasControl(env.CLOUDFLARE_API_TOKEN) || /\s/.test(env.CLOUDFLARE_API_TOKEN)) {
    throw new PollerError('invalid Cloudflare API token');
  }
  if (typeof fetchImpl !== 'function') throw new PollerError('fetch implementation is required');
  if (typeof sql !== 'string' || !sql.trim() || !Array.isArray(params) || params.length > 200) throw new PollerError('invalid D1 request');
  const timeoutMs = requestTimeoutMs(env);
  let response;
  try {
    response = await fetchImpl(d1Endpoint(env), {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    });
  } catch {
    throw new PollerError('D1 request failed (network)');
  }
  if (!response || response.status !== 200 || response.ok !== true || response.redirected || response.type === 'opaqueredirect') {
    throw new PollerError(`D1 request failed (${response?.status ?? 'invalid'})`);
  }
  let text;
  try {
    text = await response.text();
  } catch {
    throw new PollerError('D1 response could not be read');
  }
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text) > 2 * 1024 * 1024) {
    throw new PollerError('D1 response is invalid or too large');
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new PollerError('D1 response is not JSON');
  }
  if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.result) || payload.result.length !== 1) {
    throw new PollerError('D1 response envelope is invalid');
  }
  const first = payload.result[0];
  if (!isRecord(first) || first.success !== true || !Array.isArray(first.results) || !isRecord(first.meta)) {
    throw new PollerError('D1 statement response is invalid');
  }
  const changes = first.meta.changes;
  if (!Number.isSafeInteger(changes) || changes < 0) throw new PollerError('D1 mutation metadata is invalid');
  return { rows: first.results, changes, meta: first.meta };
}

export async function queryD1(env, sql, params = [], fetchImpl = fetch) {
  return (await d1Request(env, sql, params, fetchImpl)).rows;
}

export async function mutateD1(env, sql, params = [], fetchImpl = fetch, expectedChanges = 1) {
  const result = await d1Request(env, sql, params, fetchImpl);
  if (result.changes !== expectedChanges) throw new ConflictError('D1 mutation changed an unexpected row count');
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
  bypass_interval, target_ref, source, reserved_at, reservation_date, dispatched_at,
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
    1,
  );
  return { status: 'failed_retryable', attemptId: attempt.id };
}

function relativePathSafe(value, label, { allowRoot = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || hasControl(value) || value.includes('\\') || value.includes('?') || value.includes('#') || value.startsWith('/')) {
    throw new PollerError(`invalid ${label}`);
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.length > 200 || !/^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(segment)) {
      throw new PollerError(`invalid ${label}`);
    }
    if (/%(?:2e|2f|5c)/i.test(segment)) throw new PollerError(`invalid ${label}`);
  }
  if (!allowRoot && value === '__root__') throw new PollerError(`invalid ${label}`);
  return value;
}

function normalizeRoute(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || hasControl(value) || value.includes('\\') || value.includes('?') || value.includes('#') || !value.startsWith('/')) {
    throw new PollerError(`invalid ${label}`);
  }
  const trailing = value.endsWith('/');
  const inner = value.slice(1, trailing ? -1 : undefined);
  if (inner === '') return '/';
  const segments = inner.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.length > 200 || !/^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(segment)) {
      throw new PollerError(`invalid ${label}`);
    }
    if (/%(?:2e|2f|5c)/i.test(segment)) throw new PollerError(`invalid ${label}`);
  }
  if (!trailing && !/\.html?$/i.test(inner)) throw new PollerError(`invalid ${label}`);
  return value;
}

function routeArtifactPath(route) {
  return route.endsWith('/') ? `${route.slice(1)}index.html` : route.slice(1);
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

function normalizeManifestEntry(value) {
  if (!exactKeys(value, ['path', 'sha256', 'size'])) throw new PollerError('invalid artifact manifest entry');
  const filePath = relativePathSafe(value.path, 'artifact path');
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) throw new PollerError('invalid artifact digest');
  const size = requireInteger(value.size, 'artifact size', { max: MAX_FILE_BYTES });
  return { path: filePath, sha256: value.sha256, size };
}

function normalizeManifest(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MANIFEST_FILES) throw new PollerError('invalid artifact manifest');
  const manifest = value.map(normalizeManifestEntry);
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

function bindRoutesAndManifest(routes, removedRoutes, manifest) {
  const byPath = new Map(manifest.map((entry) => [entry.path, entry]));
  for (const route of routes) {
    const artifact = routeArtifactPath(route);
    const entry = byPath.get(artifact);
    if (!entry || !/\.html?$/i.test(artifact)) throw new PollerError('declared route has no matching artifact');
    byPath.delete(artifact);
  }
  for (const route of removedRoutes) {
    if (routes.includes(route)) throw new PollerError('a route cannot be both present and removed');
    const artifact = routeArtifactPath(route);
    if (byPath.has(artifact)) throw new PollerError('removed route artifact is still present');
    byPath.delete(artifact);
  }
  for (const entry of byPath.values()) {
    if (/\.html?$/i.test(entry.path)) throw new PollerError('artifact manifest contains an undeclared HTML page');
  }
  if (!manifest.some((entry) => routeArtifactPath(routes[0]) === entry.path)) throw new PollerError('root artifact is missing');
}

function canonicalReceiptBody(receipt) {
  if (!isRecord(receipt) || !Array.isArray(receipt.artifact_manifest)) throw new PollerError('receipt body is invalid');
  const manifest = receipt.artifact_manifest.map((entry) => {
    if (!isRecord(entry)) throw new PollerError('receipt manifest entry is invalid');
    return { path: entry.path, sha256: entry.sha256, size: entry.size };
  });
  return {
    schema_version: receipt.schema_version,
    attempt_id: receipt.attempt_id,
    site_id: receipt.site_id,
    mode: receipt.mode,
    target_ref: receipt.target_ref,
    snapshot_digest: receipt.snapshot_digest,
    source_revision: receipt.source_revision,
    generated_at: receipt.generated_at,
    routes: receipt.routes,
    removed_routes: receipt.removed_routes,
    artifact_manifest: manifest,
  };
}

export function computeReceiptDigest(receipt) {
  return sha256(JSON.stringify(canonicalReceiptBody(receipt)));
}

export function validateReceipt(receipt, expected, { template = false } = {}) {
  if (!exactKeys(receipt, RECEIPT_KEYS)) throw new PollerError('receipt fields are invalid');
  if (receipt.schema_version !== RECEIPT_VERSION) throw new PollerError('receipt schema version is unsupported');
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
  const removedRoutes = normalizeRoutes(receipt.removed_routes, 'receipt removed route', { allowEmpty: true });
  for (const route of removedRoutes) {
    if (routes.includes(route)) throw new PollerError('receipt route sets conflict');
  }
  let manifest;
  if (template) {
    if (!Array.isArray(receipt.artifact_manifest) || receipt.artifact_manifest.length !== 0) {
      throw new PollerError('receipt template must not declare artifacts');
    }
    manifest = [];
    const provisionalBytes = JSON.stringify(canonicalReceiptBody(receipt));
    if (Buffer.byteLength(provisionalBytes) > MAX_RECEIPT_BYTES) throw new PollerError('receipt template is too large');
  } else {
    manifest = normalizeManifest(receipt.artifact_manifest);
    bindRoutesAndManifest(routes, removedRoutes, manifest);
  }
  const digest = computeReceiptDigest(receipt);
  if (receipt.artifact_digest !== digest) throw new PollerError('receipt digest does not match');
  return { routes, removedRoutes, manifest, digest };
}

function expectedFromAttempt(attempt, cfg) {
  return {
    attemptId: attempt.id,
    siteId: cfg.siteId,
    mode: attempt.mode,
    targetRef: cfg.targetRef,
    snapshotDigest: attempt.snapshotDigest,
    sourceRevision: cfg.sourceRevision,
  };
}

async function readResponseText(response, limit) {
  const text = await response.text();
  if (typeof text !== 'string') throw new PollerError('response body is unreadable');
  if (Buffer.byteLength(text) > limit) throw new PollerError('response body exceeds limit');
  return text;
}

async function fetchProductionReceipt(env, cfg, attempt, expected, fetchImpl) {
  const base = publicBaseUrl(env);
  const url = new URL('/publish-receipt.json', `${base}/`);
  url.searchParams.set('attempt', attempt.id);
  url.searchParams.set('snapshot', attempt.snapshotDigest);
  let response;
  try {
    response = await fetchImpl(url.href, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(requestTimeoutMs(env)),
      headers: { accept: 'application/json' },
    });
  } catch {
    throw new PollerError('publication receipt could not be fetched');
  }
  if (!response || response.status !== 200 || response.ok !== true || response.redirected || response.type === 'opaqueredirect') {
    throw new PollerError(`publication receipt is unavailable (${response?.status ?? 'invalid'})`);
  }
  let text;
  try {
    text = await readResponseText(response, MAX_RECEIPT_BYTES);
  } catch {
    throw new PollerError('publication receipt could not be read');
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    throw new PollerError('publication receipt is not JSON');
  }
  const normalized = validateReceipt(receipt, expected);
  let verifiedBytes = 0;
  for (const entry of normalized.manifest) {
    const artifactUrl = new URL(`/${entry.path}`, `${base}/`);
    artifactUrl.searchParams.set('attempt', attempt.id);
    artifactUrl.searchParams.set('sha256', entry.sha256.slice(0, 16));
    let artifactResponse;
    try {
      artifactResponse = await fetchImpl(artifactUrl.href, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(requestTimeoutMs(env)),
        headers: { accept: '*/*' },
      });
    } catch {
      throw new PollerError('published artifact could not be fetched');
    }
    if (!artifactResponse || artifactResponse.status !== 200 || artifactResponse.ok !== true || artifactResponse.redirected || artifactResponse.type === 'opaqueredirect') {
      throw new PollerError(`published artifact is unavailable (${artifactResponse?.status ?? 'invalid'})`);
    }
    let bytes;
    try {
      const declaredLength = artifactResponse.headers?.get?.('content-length');
      if (declaredLength !== null && declaredLength !== undefined && Number(declaredLength) !== entry.size) {
        throw new PollerError('published artifact size does not match');
      }
      bytes = Buffer.from(await artifactResponse.arrayBuffer());
    } catch (error) {
      if (error instanceof PollerError) throw error;
      throw new PollerError('published artifact could not be read');
    }
    if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) throw new PollerError('published artifact digest does not match');
    verifiedBytes += bytes.length;
    if (verifiedBytes > MAX_TOTAL_BYTES) throw new PollerError('published artifact set exceeds limits');
  }
  for (const route of normalized.removedRoutes) {
    const removedUrl = new URL(route, `${base}/`);
    removedUrl.searchParams.set('attempt', attempt.id);
    let responseRemoved;
    try {
      responseRemoved = await fetchImpl(removedUrl.href, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(requestTimeoutMs(env)),
      });
    } catch {
      throw new PollerError('removed route could not be checked');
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
    1,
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
    if (error instanceof ConflictError) return outputForSkip(state.publishMode, 'receipt_unconfirmed', { attempt_id: attempt.id });
    return outputForSkip(state.publishMode, 'receipt_unconfirmed', { attempt_id: attempt.id });
  }
}

export async function run(env, fetchImpl = fetch, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const state = await resolveState(env, cfg, fetchImpl);
  if (state.publishMode === 'cloudflare_deploy_hook') validateConfiguration(env, { requireHook: true });
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (active) return reconcileActive(env, cfg, state, active, now.iso, fetchImpl);

  const queue = await readQueue(env, cfg.siteId, fetchImpl);
  const queued = queue.filter((row) => row.status === 'queued');
  if (queued.length > 0) {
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
         bypass_interval, target_ref, source, last_error, created_at, updated_at)
       VALUES (?, ?, ?, 'unconfirmed', ?, ?, ?, 0, ?, 'recovery', ?, ?, ?)`,
      [id, cfg.siteId, state.publishMode, sha256(snapshotJson), snapshotJson, snapshot.length, cfg.targetRef, 'queued rows require operator reconciliation', now.iso, now.iso],
      fetchImpl,
      1,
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
       bypass_interval, target_ref, source, created_at, updated_at)
     VALUES (?, ?, ?, 'claimed', ?, ?, ?, ?, ?, 'poller', ?, ?)`,
    [id, cfg.siteId, state.publishMode, digest, snapshotJson, selected.length, bypass, cfg.targetRef, now.iso, now.iso],
    fetchImpl,
    1,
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
    1,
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
    1,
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
      1,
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
      1,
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
        if (relative !== 'publish-receipt.json') files.push(relative);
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
  return files.map((filePath) => {
    const absolute = path.join(distDir, ...filePath.split('/'));
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) throw new PollerError('distribution file is invalid');
    const bytes = fs.readFileSync(absolute);
    if (bytes.length !== stat.size) throw new PollerError('distribution file changed while sealing');
    return { path: filePath, sha256: sha256(bytes), size: bytes.length };
  });
}

function routesForManifest(manifest) {
  const routes = [];
  for (const entry of manifest) {
    if (!entry.path.endsWith('.html')) continue;
    if (entry.path === 'index.html') routes.push('/');
    else if (entry.path.endsWith('/index.html')) routes.push(`/${entry.path.slice(0, -'index.html'.length)}`);
    else routes.push(`/${entry.path}`);
  }
  return routes;
}


function artifactRouteForFile(filePath) {
  if (filePath === 'index.html') return '/';
  if (filePath.endsWith('/index.html')) return `/${filePath.slice(0, -'index.html'.length)}`;
  return `/${filePath}`;
}

function listingRouteCandidates(slug) {
  return [`peluang-usaha/${slug}.html`, `peluang-usaha/${slug}/index.html`];
}

export async function prepareReceiptTemplate(env, distDir, options = {}) {
  const cfg = validateConfiguration(env);
  const now = parseNow(options);
  const fetchImpl = fetchImplFromOptions(options);
  const active = await readActiveAttempt(env, cfg, fetchImpl);
  if (!active || active.status !== 'reserved') throw new PollerError('no reserved publish attempt for receipt preparation');
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  const files = listDistributionFiles(distDir);
  const fileSet = new Set(files);
  const htmlFiles = files.filter((file) => /\.html$/i.test(file));

  const publicRows = await queryD1(
    env,
    `SELECT p.slug, f.id AS franchise_id
       FROM franchise_site_publications p
       JOIN franchises f ON f.id = p.franchise_id
      WHERE p.site_id = ? AND ${PUBLIC_LISTING_PREDICATE}
      ORDER BY p.slug ASC
      LIMIT 5000`,
    [cfg.siteId],
    fetchImpl,
  );
  const publicSlugs = new Map();
  for (const row of publicRows) {
    if (!isRecord(row) || typeof row.slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,199}$/.test(row.slug) || RESERVED_LISTING_SLUGS.includes(row.slug)) {
      throw new PollerError('D1 returned an invalid public listing slug');
    }
    if (publicSlugs.has(row.slug)) throw new PollerError('D1 returned duplicate public listing routes');
    publicSlugs.set(row.slug, row.franchise_id);
  }

  const snapshotIds = active.requests.map((item) => item.id);
  if (snapshotIds.length === 0 || snapshotIds.length > MAX_SNAPSHOT_REQUESTS) throw new PollerError('publish attempt snapshot is empty or too large');
  const requestById = new Map();
  for (let offset = 0; offset < snapshotIds.length; offset += 100) {
    const chunk = snapshotIds.slice(offset, offset + 100);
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
  for (let offset = 0; offset < franchiseIds.length; offset += 100) {
    const chunk = franchiseIds.slice(offset, offset + 100);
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
      const publishable = state
        && state.publication_status === 'published'
        && ['unclaimed', 'free', 'verified', 'premium'].includes(String(state.status || '').toLowerCase())
        && Number(state.review_blocked || 0) === 0;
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
  for (const slug of publicSlugs.keys()) {
    if (removedSlugs.has(slug)) throw new PollerError('a claimed removal route is still publicly eligible');
  }

  const routes = new Set();
  for (const slug of publicSlugs.keys()) {
    const candidates = listingRouteCandidates(slug);
    const present = candidates.filter((candidate) => fileSet.has(candidate));
    if (present.length === 0) throw new PollerError(`D1 public listing route is missing from the built distribution: /peluang-usaha/${slug}`);
    if (present.length > 1) throw new PollerError(`D1 public listing route has multiple artifacts: /peluang-usaha/${slug}`);
    routes.add(artifactRouteForFile(present[0]));
  }
  const removedRoutes = new Set();
  for (const slug of removedSlugs) {
    for (const candidate of listingRouteCandidates(slug)) {
      if (fileSet.has(candidate)) throw new PollerError(`removed listing route is still present in the built distribution: /peluang-usaha/${slug}`);
    }
    for (const candidate of listingRouteCandidates(slug)) removedRoutes.add(artifactRouteForFile(candidate));
  }
  for (const file of htmlFiles) {
    if (file.startsWith('peluang-usaha/')) {
      const flat = /^peluang-usaha\/([^/]+)\.html$/.exec(file);
      const index = /^peluang-usaha\/([^/]+)\/index\.html$/.exec(file);
      const slug = flat ? flat[1] : index ? index[1] : null;
      if (slug && !RESERVED_LISTING_SLUGS.includes(slug) && !publicSlugs.has(slug)) {
        throw new PollerError(`distribution contains an undeclared listing page: ${file}`);
      }
    }
    const route = artifactRouteForFile(file);
    if (removedRoutes.has(route)) throw new PollerError('removed route is still present in the built distribution');
    routes.add(route);
  }
  const sortedRoutes = [...routes].sort();
  const sortedRemoved = [...removedRoutes].sort();
  if (sortedRoutes.length === 0) throw new PollerError('distribution has no routes to publish');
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
  return { prepared: true, attemptId: active.id, routes: sortedRoutes.length, removedRoutes: sortedRemoved.length, digest: template.artifact_digest };
}

export async function sealDistribution(env, distDir, options = {}) {
  const cfg = validateConfiguration(env);
  parseNow(options);
  const active = await readActiveAttempt(env, cfg, fetchImplFromOptions(options));
  if (!active || active.status !== 'reserved') throw new PollerError('no reserved publish attempt to seal');
  assertAttemptBinding(cfg, active);
  assertOptionAttemptId(options, active);
  const files = listDistributionFiles(distDir);
  const manifest = buildManifest(distDir, files);
  const actualRoutes = routesForManifest(manifest);
  if (!fs.existsSync(path.join(distDir, 'publish-receipt.json'))) {
    throw new PollerError('distribution receipt template is missing; run prepare-receipt before sealing');
  }
  const template = readReceiptFile(distDir);
  if (!exactKeys(template, RECEIPT_KEYS)) throw new PollerError('distribution receipt template fields are invalid');
  if (template.artifact_manifest.length !== 0) throw new PollerError('distribution receipt template must not declare artifacts before sealing');
  const provisional = validateReceipt(template, expectedFromAttempt(active, cfg), { template: true });
  if (provisional.manifest.length !== 0) throw new PollerError('distribution receipt template must be empty');
  const declaredRouteFiles = new Set([...provisional.routes, ...actualRoutes].map(routeArtifactPath));
  for (const route of actualRoutes) {
    if (!provisional.routes.includes(route) && route !== '/404.html') {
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
    if (!manifest.some((entry) => entry.path === routeArtifactPath(route))) {
      throw new PollerError('declared distribution route is missing from built files');
    }
  }
  for (const route of provisional.removedRoutes) {
    if (manifest.some((entry) => entry.path === routeArtifactPath(route))) {
      throw new PollerError('removed route is still present in the built distribution');
    }
  }
  for (const entry of manifest) {
    if (/\.html?$/i.test(entry.path) && !routes.some((route) => routeArtifactPath(route) === entry.path) && !(entry.path === '404.html')) {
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
    removed_routes: template.removed_routes,
    artifact_manifest: manifest,
  };
  const sealed = { ...body, artifact_digest: computeReceiptDigest(body) };
  validateReceipt(sealed, expectedFromAttempt(active, cfg));
  writeReceiptFileAtomic(distDir, sealed);
  return { sealed: true, attemptId: active.id, routes: sealed.routes.length, files: sealed.artifact_manifest.length, digest: sealed.artifact_digest };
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
    const artifact = routeArtifactPath(route);
    if (!files.includes(artifact)) throw new PollerError('route artifact is missing from distribution');
  }
  for (const route of normalized.removedRoutes) {
    if (files.includes(routeArtifactPath(route))) throw new PollerError('removed route remains in distribution');
  }
  return { valid: true, attemptId: active.id, routes: normalized.routes.length, files: files.length, digest: normalized.digest };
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
    1,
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

function appendGithubOutputs(filePath, result) {
  if (!filePath) return;
  const allowed = [
    'should_publish', 'should_direct_deploy', 'should_call_deploy_hook', 'publish_mode',
    'attempt_id', 'snapshot_digest', 'skip_reason', 'bypass_interval',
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
  else if (command === 'prepare-receipt') result = await prepareReceiptTemplate(env, values['dist-dir'], { ...options, fetchImpl: fetch });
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
