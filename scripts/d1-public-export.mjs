import path from 'node:path';
import { parseRemovedListingSlugRows } from '../src/lib/listing-removed-stub.mjs';

export const ORDINARY_D1_MAX_BYTES = 2 * 1024 * 1024;
export const PUBLIC_EXPORT_MAX_BYTES = 50 * 1024 * 1024;
export const PUBLIC_EXPORT_MAX_ROWS = 5000;
export const PUBLIC_EXPORT_PROBE_LIMIT = PUBLIC_EXPORT_MAX_ROWS + 1;
export const REMOVED_LISTING_SLUGS_MAX_ROWS = PUBLIC_EXPORT_MAX_ROWS;
export const REMOVED_LISTING_SLUGS_STAGING_NAME = 'removed-listing-slugs.json';

export function stagedRemovedListingSlugsPath(exportFile) {
  if (typeof exportFile !== 'string' || !exportFile.trim()) throw new Error('staged export path is required');
  return path.join(path.dirname(path.resolve(exportFile)), REMOVED_LISTING_SLUGS_STAGING_NAME);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControl(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export async function readStreamBytesBounded(response, maxBytes, label = 'response body') {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`${label}: invalid byte limit`);
  }
  const declaredLength = response?.headers?.get?.('content-length');
  if (declaredLength !== null && declaredLength !== undefined && declaredLength !== '') {
    const parsedLength = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0 || parsedLength > maxBytes) {
      throw new Error(`${label} exceeds size limit`);
    }
  }
  if (!response || !response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new Error(`${label} exceeds size limit`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore cancel failure */ }
        throw new Error(`${label} exceeds size limit`);
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock?.(); } catch { /* ignore release failure */ }
  }
  return Buffer.concat(chunks, total);
}

export function validateD1SingleResultEnvelope(payload, label = 'D1 response') {
  if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.result) || payload.result.length !== 1) {
    throw new Error(`${label} envelope is invalid`);
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new Error(`${label} reported errors`);
  }
  const first = payload.result[0];
  if (!isRecord(first) || first.success !== true || !Array.isArray(first.results) || !isRecord(first.meta)) {
    throw new Error(`${label} statement response is invalid`);
  }
  if (first.meta.truncated === true) {
    throw new Error(`${label} statement response is truncated`);
  }
  const changes = first.meta.changes;
  if (!Number.isSafeInteger(changes) || changes < 0) {
    throw new Error(`${label} mutation metadata is invalid`);
  }
  return { rows: first.results, changes, meta: first.meta };
}

export async function fetchD1QueryBounded({
  env,
  sql,
  params = [],
  fetchImpl = fetch,
  timeoutMs = 15000,
  maxBytes = ORDINARY_D1_MAX_BYTES,
  label = 'D1 response',
  errorFactory = (message) => new Error(message),
}) {
  if (!isRecord(env)) throw errorFactory('D1 configuration is required');
  if (typeof env.CLOUDFLARE_ACCOUNT_ID !== 'string' || !/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID)) {
    throw errorFactory('invalid Cloudflare account');
  }
  if (typeof env.CLOUDFLARE_D1_DATABASE_ID !== 'string' || !/^[a-f0-9-]{36}$/i.test(env.CLOUDFLARE_D1_DATABASE_ID)) {
    throw errorFactory('invalid D1 database');
  }
  if (typeof env.CLOUDFLARE_API_TOKEN !== 'string' || env.CLOUDFLARE_API_TOKEN.length < 8 || hasControl(env.CLOUDFLARE_API_TOKEN) || /\s/.test(env.CLOUDFLARE_API_TOKEN)) {
    throw errorFactory('invalid Cloudflare API token');
  }
  if (typeof fetchImpl !== 'function') throw errorFactory('fetch implementation is required');
  if (typeof sql !== 'string' || !sql.trim() || !Array.isArray(params) || params.length > 200) {
    throw errorFactory('invalid D1 request');
  }
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${env.CLOUDFLARE_D1_DATABASE_ID}/query`;
  let response;
  try {
    response = await fetchImpl(endpoint, {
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
    throw errorFactory('D1 request failed (network)');
  }
  if (!response || response.status !== 200 || response.ok !== true || response.redirected || response.type === 'opaqueredirect') {
    throw errorFactory(`D1 request failed (${response?.status ?? 'invalid'})`);
  }
  let bytes;
  try {
    bytes = await readStreamBytesBounded(response, maxBytes, label);
  } catch (error) {
    const detail = error instanceof Error ? error.message : `${label} could not be read`;
    throw errorFactory(detail.includes('exceeds size limit') ? `${label} exceeds size limit` : `${label} could not be read`);
  }
  if (bytes.length === 0) {
    throw errorFactory(`${label} is invalid or empty`);
  }
  let payload;
  try {
    payload = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw errorFactory(`${label} is not JSON`);
  }
  let validated;
  try {
    validated = validateD1SingleResultEnvelope(payload, label);
  } catch (error) {
    throw errorFactory(error instanceof Error ? error.message : `${label} envelope is invalid`);
  }
  return { ...validated, payload, bytesRead: bytes.length };
}

export function withExportProbeLimit(sql, maxRows = PUBLIC_EXPORT_MAX_ROWS) {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('public export SQL is required');
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (/\bLIMIT\s+\d+\s*$/i.test(trimmed)) return trimmed;
  return `${trimmed} LIMIT ${maxRows + 1}`;
}

export async function fetchPublicExportBounded({
  env,
  sql,
  fetchImpl = fetch,
  timeoutMs = 30000,
  maxBytes = PUBLIC_EXPORT_MAX_BYTES,
  maxRows = PUBLIC_EXPORT_MAX_ROWS,
  errorFactory = (message) => new Error(message),
}) {
  const probedSql = withExportProbeLimit(sql, maxRows);
  const result = await fetchD1QueryBounded({
    env,
    sql: probedSql,
    params: [],
    fetchImpl,
    timeoutMs,
    maxBytes,
    label: 'D1 public export',
    errorFactory,
  });
  if (result.rows.length > maxRows) {
    throw errorFactory('public listing set exceeds the verification bound');
  }
  return result;
}

export async function fetchRemovedListingSlugsBounded({
  env,
  sql,
  fetchImpl = fetch,
  timeoutMs = 15000,
  maxBytes = ORDINARY_D1_MAX_BYTES,
  maxRows = REMOVED_LISTING_SLUGS_MAX_ROWS,
  errorFactory = (message) => new Error(message),
}) {
  const probedSql = withExportProbeLimit(sql, maxRows);
  const result = await fetchD1QueryBounded({
    env,
    sql: probedSql,
    params: [],
    fetchImpl,
    timeoutMs,
    maxBytes,
    label: 'D1 removed listing slugs',
    errorFactory,
  });
  if (result.rows.length > maxRows) {
    throw errorFactory('removed listing slug set exceeds the verification bound');
  }
  let slugs;
  try {
    slugs = parseRemovedListingSlugRows(result.rows, 'D1 removed listing slugs');
  } catch (error) {
    throw errorFactory(error instanceof Error ? error.message : 'D1 removed listing slugs are invalid');
  }
  return { ...result, slugs };
}
