import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildListingSql, listingProjectionDigest } from '../src/lib/listing-build-projection.mjs';
import { renderRemovedListingPage } from '../src/lib/listing-removed-stub.mjs';
import { runHostPublishBuild } from './host-publish-build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const renderScript = path.join(here, 'render-expected-distribution.ts');
const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function renderFixturePages(targetDir, rows) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-render-fx-'));
  try {
    const exportFile = path.join(stage, 'export.json');
    const outDir = path.join(stage, 'out');
    fs.writeFileSync(exportFile, JSON.stringify(rows), 'utf8');
    const res = spawnSync(process.execPath, [tsxCli, renderScript, '--export-file', exportFile, '--out-dir', outDir], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    if (res.status !== 0) throw new Error(`renderFixturePages failed: ${res.stderr || res.stdout}`);
    fs.cpSync(path.join(outDir, 'peluang-usaha'), path.join(targetDir, 'peluang-usaha'), { recursive: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function collectFiles(dir, prefix = '') {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, collectFiles(absolute, rel));
    else if (entry.isFile()) out[rel] = fs.readFileSync(absolute, 'utf8');
  }
  return out;
}
const {
  PollerError,
  ConflictError,
  validateConfiguration,
  d1Request,
  run,
  reserveAttempt,
  dispatchHook,
  sealDistribution,
  prepareReceiptTemplate,
  verifyBuiltReceipt,
  dispatchDirect,
  finalizeAttempt,
  markFailed,
  computeReceiptDigest,
  validateReceipt,
} = await import('./d1-static-publish-poller.mjs');

const LIVE_SCHEMA_CANDIDATES = [
  process.env.FRANCHISEE_LIVE_SCHEMA,
  path.resolve(root, '..', 'jobs', 'part1-publish', 'real', 'live-schema.sql'),
  path.resolve(root, 'fixtures', 'live-schema.sql'),
].filter(Boolean);
const LIVE_SCHEMA_PATH = LIVE_SCHEMA_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!LIVE_SCHEMA_PATH) {
  console.error('release gate requires the supplied live schema fixture (live-schema.sql)');
  process.exit(1);
}
const ADDITIVE_MIGRATIONS = fs.readdirSync(path.join(root, 'migrations'))
  .filter((name) => name.endsWith('.sql') && name >= '0048')
  .sort()
  .map((name) => path.join(root, 'migrations', name));
if (ADDITIVE_MIGRATIONS.length === 0 || !ADDITIVE_MIGRATIONS.some((name) => name.endsWith('0048_site_publish_attempts.sql'))) {
  console.error('release gate requires the additive publish-attempts migration');
  process.exit(1);
}

const repo = 'cfpages-syamsulalam-net/Franchisee.id';
const revision = 'a'.repeat(40);
const builtHtml = '<!doctype html><title>ok</title>';
const defaultFiles = () => ({ 'peluang-usaha/index.html': builtHtml });
const base = {
  GITHUB_REPOSITORY: repo,
  SITE_ID: 'site_franchisee_id',
  PAGES_PROJECT_NAME: 'franchisee-id',
  TARGET_REF: 'main',
  GITHUB_REF_TYPE: 'branch',
  GITHUB_REF_NAME: 'main',
  GITHUB_DEFAULT_BRANCH: 'main',
  CLOUDFLARE_ACCOUNT_ID: '0ba63b7f0096bc267a93fe5c80b1f571',
  CLOUDFLARE_D1_DATABASE_ID: '812cd8ac-edd0-45d9-981f-c9a15358317b',
  CLOUDFLARE_API_TOKEN: 'opaque-token',
  DEPLOY_HOOK_URL: 'https://hooks.example.test/opaque',
  SOURCE_REVISION: revision,
};
const siblingConfig = {
  ...base,
  GITHUB_REPOSITORY: 'cfpages-syamsulalam-net/Franchisor.id',
  SITE_ID: 'site_franchisor_id',
  PAGES_PROJECT_NAME: 'franchisor-id',
};
const hostEnv = {
  CF_PAGES: '1',
  CF_PAGES_PROJECT_NAME: 'franchisee-id',
  CF_PAGES_BRANCH: 'main',
  CF_PAGES_COMMIT_SHA: revision,
  CLOUDFLARE_API_TOKEN: 'opaque-token',
};

const DEFAULT_SITES = [
  ['site_franchisee_id', 'franchisee.id', 'Franchisee.id', 'franchisee'],
  ['site_franchisor_id', 'franchisor.id', 'Franchisor.id', 'franchisor'],
  ['site_franchise_id', 'franchise.id', 'Franchise.id', 'directory'],
  ['site_waralaba_id', 'waralaba.id', 'Waralaba.id', 'waralaba'],
  ['site_franchise_co_id', 'franchise.co.id', 'Franchise.co.id', 'directory'],
  ['site_waralaba_co_id', 'waralaba.co.id', 'Waralaba.co.id', 'waralaba'],
];

function createBaselineDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(fs.readFileSync(LIVE_SCHEMA_PATH, 'utf8'));
  for (const migration of ADDITIVE_MIGRATIONS) db.exec(fs.readFileSync(migration, 'utf8'));
  const insertSite = db.prepare('INSERT INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)');
  for (const site of DEFAULT_SITES) insertSite.run(...site);
  db.prepare(`INSERT INTO site_publish_state (site_id, publish_mode, daily_publish_limit, min_publish_interval_minutes, stale_queued_after_minutes)
    VALUES ('site_franchisee_id', 'cloudflare_deploy_hook', 12, 30, 120)`).run();
  return db;
}

function createReplayDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of fs.readdirSync(path.join(root, 'migrations')).filter((entry) => entry.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(root, 'migrations', name), 'utf8'));
  }
  return db;
}

function normalizeSql(sql) {
  return String(sql)
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/;\s*$/, '')
    .trim();
}

function schemaObjects(db) {
  return db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY type, name")
    .all()
    .map((row) => ({ ...row, sql: normalizeSql(row.sql) }));
}

function tableShape(db, table) {
  return {
    columns: db.prepare(`PRAGMA table_info("${table}")`).all(),
    indexes: db.prepare(`PRAGMA index_list("${table}")`).all().map((index) => ({
      name: index.name,
      unique: index.unique,
      origin: index.origin,
      partial: index.partial,
      columns: db.prepare(`PRAGMA index_info("${index.name}")`).all(),
    })).sort((a, b) => String(a.name).localeCompare(String(b.name))),
    foreignKeys: db.prepare(`PRAGMA foreign_key_list("${table}")`).all(),
  };
}

function createDb() {
  const db = createBaselineDb();
  const insert = db.prepare('INSERT OR IGNORE INTO site_page_history (site_id, paths) VALUES (?, ?)');
  for (const siteId of ['site_franchisee_id', 'site_franchisor_id']) insert.run(siteId, JSON.stringify(['peluang-usaha/index.html']));
  return db;
}

function seedState(db, overrides = {}, config = base) {
  const row = {
    publish_mode: 'cloudflare_deploy_hook',
    is_enabled: 1,
    daily_publish_limit: 12,
    daily_publish_count: 0,
    daily_publish_date: null,
    min_publish_interval_minutes: 30,
    stale_queued_after_minutes: 120,
    last_publish_triggered_at: null,
    last_published_at: null,
    dirty_since: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
  const exists = db.prepare('SELECT 1 AS present FROM site_publish_state WHERE site_id = ?').get(config.SITE_ID);
  if (!exists) {
    db.prepare(`INSERT INTO site_publish_state (site_id, publish_mode, is_enabled, daily_publish_limit, daily_publish_count,
      daily_publish_date, min_publish_interval_minutes, stale_queued_after_minutes, last_publish_triggered_at, last_published_at, dirty_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      config.SITE_ID, row.publish_mode, row.is_enabled, row.daily_publish_limit, row.daily_publish_count,
      row.daily_publish_date, row.min_publish_interval_minutes, row.stale_queued_after_minutes, row.last_publish_triggered_at,
      row.last_published_at, row.dirty_since,
    );
    return;
  }
  db.prepare(`UPDATE site_publish_state SET
    publish_mode = ?, is_enabled = ?, daily_publish_limit = ?, daily_publish_count = ?,
    daily_publish_date = ?, min_publish_interval_minutes = ?, stale_queued_after_minutes = ?,
    last_publish_triggered_at = ?, last_published_at = ?, dirty_since = ? WHERE site_id = ?`).run(
    row.publish_mode, row.is_enabled, row.daily_publish_limit, row.daily_publish_count,
    row.daily_publish_date, row.min_publish_interval_minutes, row.stale_queued_after_minutes,
    row.last_publish_triggered_at, row.last_published_at, row.dirty_since, config.SITE_ID,
  );
}

let sequence = 0;
function seedRequest(db, overrides = {}) {
  const id = overrides.id ?? `req-${String(++sequence).padStart(3, '0')}`;
  const status = overrides.status ?? 'pending';
  const createdAt = overrides.created_at ?? new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString();
  const metadata = overrides.metadata === undefined ? null : overrides.metadata;
  db.prepare(`INSERT INTO site_rebuild_requests
    (id, site_id, franchise_id, reason, status, metadata, created_at, updated_at, queued_at, error_message)
    VALUES (?, ?, ?, 'public-page', ?, ?, ?, ?, ?, ?)`).run(
    id, overrides.site_id ?? base.SITE_ID, overrides.franchise_id ?? null, status, metadata, createdAt, createdAt,
    status === 'queued' ? createdAt : null, overrides.error_message ?? null,
  );
  return { id, created_at: createdAt };
}

function makeFetch(db, holder = {}) {
  const state = {
    hookCalls: 0,
    hookStatus: holder.hookStatus ?? 200,
    hookCallsBodies: [],
    hookAck: holder.hookAck ?? { success: true, result: { id: 'deployment-1' } },
    hookThrows: holder.hookThrows ?? false,
    hookRedirect: holder.hookRedirect ?? false,
    receipt: holder.receipt ?? null,
    receiptOverride: holder.receiptOverride ?? null,
    files: holder.files ?? defaultFiles(),
    d1Mode: holder.d1Mode ?? 'ok',
    statements: holder.statements ?? [],
    d1Status: holder.d1Status ?? 200,
    fetchTimeout: holder.fetchTimeout ?? false,
  };
  async function fetchImpl(url, init = {}) {
    if (String(url).startsWith('https://api.cloudflare.com/')) {
      let body;
      try { body = JSON.parse(init.body); } catch { return new Response('not json', { status: 400 }); }
      state.statements.push(body.sql);
      if (Array.isArray(body.params) && body.params.length > 100) throw new Error('D1_ERROR: too many SQL variables');
      if (init.redirect !== 'manual') throw new Error('D1 request must reject redirects');
      if (!init.signal || typeof init.signal.aborted !== 'boolean') throw new Error('D1 request must carry a deadline signal');
      if (state.fetchTimeout) {
        return await new Promise((_, reject) => {
          const keepAlive = setTimeout(() => {}, 2000);
          init.signal.addEventListener('abort', () => {
            clearTimeout(keepAlive);
            reject(new Error('timeout'));
          });
        });
      }
      let rows = [];
      let changes = 0;
      try {
        const select = /^\s*(select|with)\b/i.test(body.sql) || /\bRETURNING\b/i.test(body.sql);
        const stmt = db.prepare(body.sql);
        const before = Number(db.prepare('SELECT total_changes() AS n').get().n);
        if (select) rows = stmt.all(...(body.params || []));
        else stmt.run(...(body.params || []));
        changes = Number(db.prepare('SELECT total_changes() AS n').get().n) - before;
      } catch (error) {
        if (state.d1Mode === 'throw') throw new Error('network');
        return new Response(JSON.stringify({ success: false, errors: [{ message: error.message }], result: [] }), { status: 400 });
      }
      const meta = { changes };
      if (state.d1Status !== 200) return new Response(JSON.stringify({ success: false, errors: [{ message: 'failed' }], result: [] }), { status: state.d1Status });
      if (state.d1Mode === 'outer-false') return new Response(JSON.stringify({ success: false, result: [{ success: true, results: rows, meta }] }), { status: 200 });
      if (state.d1Mode === 'inner-false') return new Response(JSON.stringify({ success: true, result: [{ success: false, results: rows, meta }] }), { status: 200 });
      if (state.d1Mode === 'missing-meta') return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows }] }), { status: 200 });
      if (state.d1Mode === 'missing-results') return new Response(JSON.stringify({ success: true, result: [{ success: true, meta }] }), { status: 200 });
      if (state.d1Mode === 'prefix') return new Response(JSON.stringify({ success: true, result: [{ success: true, results: [{ id: 1, status: 'queued' }], meta: {} }] }), { status: 200 });
      if (state.d1Mode === 'redirect') return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta }] }), { status: 302, headers: { location: 'https://elsewhere.test/' } });
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta }] }), { status: 200 });
    }
    if (String(url).startsWith(base.DEPLOY_HOOK_URL)) {
      state.hookCalls++;
      state.hookCallsBodies.push(init);
      if (init.redirect !== 'manual') throw new Error('hook request must reject redirects');
      if (!init.signal || typeof init.signal.aborted !== 'boolean') throw new Error('hook request must carry a deadline signal');
      if (state.hookThrows) throw new Error('connection lost');
      if (state.hookRedirect) return new Response('', { status: 302, headers: { location: 'https://elsewhere.test/' } });
      const body = typeof state.hookAck === 'string' ? state.hookAck : JSON.stringify(state.hookAck);
      return new Response(body, { status: state.hookStatus, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).startsWith('https://franchisee-id.pages.dev/')) {
      if (state.receiptOverride) return state.receiptOverride();
      const requested = new URL(url);
      if (requested.pathname === '/publish-receipt.json') {
        if (!state.receipt) return new Response('missing', { status: 404 });
        const body = JSON.stringify(state.receipt);
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } });
      }
      let artifactPath = requested.pathname === '/' ? 'index.html' : requested.pathname.slice(1);
      if (artifactPath.endsWith('/')) artifactPath += 'index.html';
      if (!Object.hasOwn(state.files, artifactPath) && Object.hasOwn(state.files, `${artifactPath}.html`)) artifactPath = `${artifactPath}.html`;
      if (!Object.hasOwn(state.files, artifactPath)) return new Response('missing', { status: 404 });
      const body = state.files[artifactPath];
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }
  return { fetch: fetchImpl, state };
}

function makeReceipt(attempt, overrides = {}) {
  const body = {
    schema_version: 2,
    attempt_id: attempt.id,
    site_id: attempt.site_id ?? attempt.siteId,
    mode: attempt.mode,
    target_ref: 'main',
    snapshot_digest: attempt.snapshot_digest ?? attempt.snapshotDigest,
    source_revision: revision,
    generated_at: '2026-01-02T00:00:00.000Z',
    routes: ['/peluang-usaha/'],
    listing_bindings: [],
    stub_routes: [],
    removed_routes: [],
    artifact_manifest: [{
      path: 'peluang-usaha/index.html',
      sha256: createHash('sha256').update(builtHtml).digest('hex'),
      size: Buffer.byteLength(builtHtml),
    }],
    ...overrides,
  };
  return { ...body, artifact_digest: computeReceiptDigest(body) };
}

function makeV1Receipt(attempt, overrides = {}) {
  const body = {
    schema_version: 1,
    attempt_id: attempt.id,
    site_id: attempt.site_id ?? attempt.siteId,
    mode: attempt.mode,
    target_ref: 'main',
    snapshot_digest: attempt.snapshot_digest ?? attempt.snapshotDigest,
    source_revision: revision,
    generated_at: '2026-01-02T00:00:00.000Z',
    routes: ['/peluang-usaha/'],
    removed_routes: [],
    artifact_manifest: [{
      path: 'peluang-usaha/index.html',
      sha256: createHash('sha256').update(builtHtml).digest('hex'),
      size: Buffer.byteLength(builtHtml),
    }],
    ...overrides,
  };
  return { ...body, artifact_digest: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}

function makeOversizedReceipt() {
  const targetBodyBytes = 4_999_999;
  const routes = Array.from({ length: 15800 }, (_, index) => `/r${String(index).padStart(6, '0')}/${'a'.repeat(150)}/${'b'.repeat(150)}`);
  const makeBody = () => ({
    schema_version: 2,
    attempt_id: 'pub_size000000',
    site_id: base.SITE_ID,
    mode: 'cloudflare_deploy_hook',
    target_ref: 'main',
    snapshot_digest: 'a'.repeat(64),
    source_revision: revision,
    generated_at: '2026-01-02T00:00:00.000Z',
    routes,
    listing_bindings: [],
    stub_routes: [],
    removed_routes: [],
    artifact_manifest: [],
  });
  let body = makeBody();
  let bodyLength = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bodyLength > targetBodyBytes) throw new Error(`oversized fixture base too large: ${bodyLength}`);
  let delta = targetBodyBytes - bodyLength;
  for (let index = routes.length - 1; index >= 0 && delta > 0; index -= 1) {
    const segments = routes[index].split('/');
    const last = segments[segments.length - 1];
    const room = Math.min(50, 200 - last.length, 512 - routes[index].length);
    const take = Math.min(delta, room);
    if (take <= 0) continue;
    segments[segments.length - 1] = `${last}${'c'.repeat(take)}`;
    routes[index] = segments.join('/');
    delta -= take;
  }
  if (delta !== 0) throw new Error('could not tune oversized receipt fixture');
  body = makeBody();
  bodyLength = Buffer.byteLength(JSON.stringify(body), 'utf8');
  const receipt = { ...body, artifact_digest: computeReceiptDigest(body) };
  return { receipt, bodyLength, fullLength: Buffer.byteLength(JSON.stringify(receipt), 'utf8') };
}

function getAttempt(db) {
  return db.prepare('SELECT * FROM site_publish_attempts ORDER BY created_at DESC, id DESC LIMIT 1').get();
}

function assertSingleActive(db) {
  const row = db.prepare("SELECT COUNT(*) AS n FROM site_publish_attempts WHERE site_id = ? AND status IN ('claimed','reserved','dispatched','unconfirmed')").get(base.SITE_ID);
  assert.equal(row.n, 1);
}

let passed = 0;
async function test(name, fn) {
  const db = createDb();
  try {
    await fn(db);
    passed++;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  } finally {
    db.close();
  }
}

await test('supplied live schema plus additive migration matches the full migration replay', () => {
  const baseline = createBaselineDb();
  const replay = createReplayDb();
  try {
    const liveObjects = schemaObjects(baseline);
    const replayObjects = schemaObjects(replay);
    assert.deepEqual(liveObjects.map((item) => `${item.type}:${item.name}`), replayObjects.map((item) => `${item.type}:${item.name}`));
    for (let index = 0; index < liveObjects.length; index += 1) {
      assert.equal(liveObjects[index].sql, replayObjects[index].sql, `definition differs for ${liveObjects[index].type}:${liveObjects[index].name}`);
    }
    const tables = baseline.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY name").all().map((row) => row.name);
    for (const table of tables) {
      assert.deepEqual(tableShape(baseline, table), tableShape(replay, table), `table shape differs for ${table}`);
    }
  } finally {
    baseline.close();
    replay.close();
  }
});

await test('configuration rejects missing identity, unknown repo, unsafe values and non-branch refs', async () => {
  assert.throws(() => validateConfiguration({ ...base, SOURCE_REVISION: '' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, GITHUB_REPOSITORY: 'evil/repo' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, CLOUDFLARE_D1_DATABASE_ID: 'other' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, GITHUB_REF_TYPE: 'tag' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, GITHUB_REF_NAME: 'feature' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, TARGET_REF: 'feature' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, GITHUB_DEFAULT_BRANCH: 'develop' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, DEPLOY_HOOK_URL: 'http://hooks.example.test/x' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, DEPLOY_HOOK_URL: 'https://hooks.example.test/x\nInjected: 1' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, FORCE_PUBLISH: 'maybe' }), PollerError);
  assert.throws(() => validateConfiguration({ ...base, PUBLISH_REQUEST_TIMEOUT_MS: '0' }), PollerError);
  assert.doesNotThrow(() => validateConfiguration(base));
  assert.doesNotThrow(() => validateConfiguration(siblingConfig));
  const direct = { ...base, DEPLOY_HOOK_URL: '' };
  assert.doesNotThrow(() => validateConfiguration(direct));
  assert.throws(() => validateConfiguration(direct, { requireHook: true }), PollerError);
});

await test('D1 reader rejects missing/redirected/inner-failed/prefix/429/timeout responses without a mutation', async () => {
  const db = createDb();
  const holder = {};
  const made = makeFetch(db, holder);
  const first = await made.fetch(`https://api.cloudflare.com/client/v4/accounts/${base.CLOUDFLARE_ACCOUNT_ID}/d1/database/${base.CLOUDFLARE_D1_DATABASE_ID}/query`, { method: 'POST', redirect: 'manual', signal: new AbortController().signal, body: JSON.stringify({ sql: 'SELECT 1 AS n', params: [] }) });
  assert.equal(first.status, 200);
  for (const mode of ['outer-false', 'inner-false', 'missing-meta', 'missing-results', 'prefix', 'redirect']) {
    made.state.d1Mode = mode;
    await assert.rejects(() => d1Request(base, 'SELECT 1', [], made.fetch), PollerError, mode);
  }
  made.state.d1Mode = 'ok';
  made.state.d1Status = 400;
  await assert.rejects(() => d1Request(base, 'SELECT 1', [], made.fetch), PollerError, '400');
  made.state.d1Status = 429;
  await assert.rejects(() => d1Request(base, 'SELECT 1', [], made.fetch), /429/, '429');
  made.state.d1Status = 200;
  made.state.fetchTimeout = true;
  const started = Date.now();
  await assert.rejects(() => d1Request({ ...base, PUBLISH_REQUEST_TIMEOUT_MS: '60' }, 'SELECT 1', [], made.fetch), PollerError, 'timeout');
  assert.ok(Date.now() - started < 5000, 'request must be cancelled at its deadline');
  made.state.fetchTimeout = false;
  await assert.rejects(() => d1Request({ ...base, CLOUDFLARE_API_TOKEN: '' }, 'SELECT 1', [], made.fetch), PollerError);
  await assert.rejects(() => d1Request(base, 'SELECT 1', 'nope', made.fetch), PollerError);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM site_publish_attempts').get().n, 0);
});

await test('run refuses absent site state and malformed state instead of inventing defaults', async () => {
  const db = createDb();
  db.prepare('DELETE FROM site_publish_state').run();
  const made = makeFetch(db);
  await assert.rejects(() => run(base, made.fetch), PollerError);
  assert.equal(made.state.hookCalls, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM site_publish_attempts').get().n, 0);

  const malformed = createBaselineDb();
  try {
    malformed.prepare("UPDATE site_publish_state SET pending_count = -1 WHERE site_id = ?").run(base.SITE_ID);
    await assert.rejects(() => run(base, makeFetch(malformed).fetch), PollerError);
    malformed.prepare("UPDATE site_publish_state SET pending_count = 0, stale_queued_after_minutes = -5 WHERE site_id = ?").run(base.SITE_ID);
    await assert.rejects(() => run(base, makeFetch(malformed).fetch), PollerError);
  } finally {
    malformed.close();
  }
});

await test('disabled site and daily budget are enforced even with force; force only bypasses interval and UTC rollover resets count', async () => {
  const db = createDb();
  seedState(db, { is_enabled: 0 });
  seedRequest(db);
  let made = makeFetch(db);
  let result = await run({ ...base, FORCE_PUBLISH: 'true' }, made.fetch);
  assert.equal(result.should_publish, false);
  assert.equal(result.skip_reason, 'disabled');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM site_publish_attempts').get().n, 0);

  seedState(db, { daily_publish_limit: 2, daily_publish_count: 2, daily_publish_date: '2026-01-02' });
  made = makeFetch(db);
  result = await run({ ...base, FORCE_PUBLISH: 'true' }, made.fetch, { now: '2026-01-02T12:00:00.000Z' });
  assert.equal(result.skip_reason, 'daily_limit');
  assert.equal(made.state.hookCalls, 0);

  seedState(db, { daily_publish_limit: 0, daily_publish_count: 0, daily_publish_date: null, min_publish_interval_minutes: 0 });
  result = await run({ ...base, FORCE_PUBLISH: 'true' }, makeFetch(db).fetch);
  assert.equal(result.skip_reason, 'daily_limit');

  // The free-plan ceiling holds even when the database allows far more.
  seedState(db, { daily_publish_limit: 100, daily_publish_count: 4, daily_publish_date: '2026-01-02', min_publish_interval_minutes: 0 });
  result = await run({ ...base, FORCE_PUBLISH: 'true' }, makeFetch(db).fetch, { now: '2026-01-02T12:00:00.000Z' });
  assert.equal(result.skip_reason, 'daily_limit');

  seedState(db, {
    daily_publish_limit: 12, daily_publish_count: 1, daily_publish_date: '2026-01-02',
    min_publish_interval_minutes: 30, last_publish_triggered_at: '2026-01-02T11:55:00.000Z',
  });
  result = await run(base, makeFetch(db).fetch, { now: '2026-01-02T12:00:00.000Z' });
  assert.equal(result.skip_reason, 'interval_limit');
  result = await run({ ...base, FORCE_PUBLISH: 'true' }, makeFetch(db).fetch, { now: '2026-01-02T12:00:00.000Z' });
  assert.equal(result.should_publish, true);
  assert.equal(result.bypass_interval, true);

  const rollover = createDb();
  try {
    seedState(rollover, { daily_publish_limit: 1, daily_publish_count: 1, daily_publish_date: '2026-01-01', min_publish_interval_minutes: 0 });
    seedRequest(rollover);
    const nextDay = await run(base, makeFetch(rollover).fetch, { now: '2026-01-02T00:00:01.000Z' });
    assert.equal(nextDay.should_publish, true);
  } finally {
    rollover.close();
  }
});

await test('hook publication reserves one budget unit, sends once, verifies receipt and finalizes exact rows with exact counts', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 3 });
  const newest = seedRequest(db, { id: 'req-z', created_at: '2026-01-01T00:00:03.000Z' });
  const oldest = seedRequest(db, { id: 'req-a', created_at: '2026-01-01T00:00:01.000Z' });
  const middle = seedRequest(db, { id: 'req-m', status: 'failed_retryable', created_at: '2026-01-01T00:00:02.000Z' });
  const tiedB = seedRequest(db, { id: 'req-b', created_at: '2026-01-01T00:00:03.000Z' });
  const made = makeFetch(db);
  const result = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  assert.equal(result.should_publish, true);
  assert.equal(result.publish_mode, 'cloudflare_deploy_hook');
  assert.deepEqual(result.claimed_request_ids, [oldest.id, middle.id, tiedB.id, newest.id]);
  assert.equal(result.attempt_id.startsWith('pub_'), true);
  const claimed = getAttempt(db);
  assert.equal(claimed.status, 'claimed');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'queued' AND json_extract(metadata, '$.publish_attempt_id') = ?").get(claimed.id).n, 4);
  let state = db.prepare('SELECT * FROM site_publish_state WHERE site_id = ?').get(base.SITE_ID);
  assert.equal(state.daily_publish_count, 0);
  assert.equal(state.pending_count, 0);
  assert.equal(state.queued_count, 4);
  assert.ok(made.state.statements.every((sql) => !/site_publish_requests/.test(sql)));
  assert.ok(made.state.statements.filter((sql) => /site_rebuild_requests/.test(sql)).every((sql) => !/\blast_error\b/.test(sql)));

  const dispatched = await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: claimed.id });
  assert.equal(dispatched.accepted, true);
  assert.equal(dispatched.deployment_id, 'deployment-1');
  assert.equal(made.state.hookCalls, 1);
  state = db.prepare('SELECT * FROM site_publish_state WHERE site_id = ?').get(base.SITE_ID);
  assert.equal(state.daily_publish_count, 1);
  assert.equal(state.daily_publish_date, '2026-01-02');
  assert.equal(state.last_publish_triggered_at, '2026-01-02T10:00:01.000Z');
  assert.equal(getAttempt(db).status, 'dispatched');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'queued'").get().n, 4);

  const dispatchedAttempt = getAttempt(db);
  made.state.receipt = makeReceipt(dispatchedAttempt);
  const finalized = await finalizeAttempt(base, made.fetch, { now: '2026-01-02T10:00:30.000Z', attemptId: claimed.id });
  assert.equal(finalized.verified, true);
  assert.equal(getAttempt(db).status, 'verified');
  state = db.prepare('SELECT * FROM site_publish_state WHERE site_id = ?').get(base.SITE_ID);
  assert.equal(state.pending_count, 0);
  assert.equal(state.queued_count, 0);
  assert.equal(state.dirty_since, null);
  assert.equal(state.last_published_at, '2026-01-02T10:00:30.000Z');
  for (const item of [oldest, middle, tiedB, newest]) {
    const row = db.prepare('SELECT status, deployed_at, error_message, metadata FROM site_rebuild_requests WHERE id = ?').get(item.id);
    assert.equal(row.status, 'deployed');
    assert.equal(row.deployed_at, '2026-01-02T10:00:30.000Z');
    assert.equal(row.error_message, null);
    assert.equal(JSON.parse(row.metadata).publish_attempt_id, claimed.id);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_publish_attempts WHERE status IN ('claimed','reserved','dispatched','unconfirmed')").get().n, 0);
});

await test('two pollers share one attempt and only one hook dispatch is sent', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 5 });
  seedRequest(db);
  const made = makeFetch(db);
  const first = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  const second = await run(base, made.fetch, { now: '2026-01-02T10:00:00.500Z' });
  assert.equal(first.attempt_id, second.attempt_id);
  assert.equal(second.existing_attempt, true);
  const one = await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: first.attempt_id });
  const two = await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:02.000Z', attemptId: first.attempt_id });
  assert.equal(one.accepted, true);
  assert.equal(two.already_dispatched, true);
  assert.equal(made.state.hookCalls, 1);
  assert.equal(db.prepare('SELECT daily_publish_count FROM site_publish_state').get().daily_publish_count, 1);
});

await test('failed hook acknowledgement is unknown; confirmed 4xx rejection releases rows for retry; redirect is unknown', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 5 });
  seedRequest(db);
  let made = makeFetch(db, { hookStatus: 500 });
  const started = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await assert.rejects(() => dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z' }), PollerError);
  assert.equal(getAttempt(db).status, 'dispatched');
  await assert.rejects(() => markFailed(base, made.fetch, 'provider 500'), PollerError);
  assert.equal(getAttempt(db).status, 'dispatched');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'queued'").get().n, 1);
  const after = await run(base, made.fetch, { now: '2026-01-02T10:05:00.000Z' });
  assert.equal(after.should_publish, false);
  assert.equal(after.skip_reason, 'receipt_unconfirmed');
  assert.equal(made.state.hookCalls, 1);
  assert.equal(getAttempt(db).id, started.attempt_id);
  assert.equal(db.prepare('SELECT daily_publish_count FROM site_publish_state').get().daily_publish_count, 1);

  const invalidAck = createDb();
  try {
    seedState(invalidAck, { daily_publish_limit: 5 });
    seedRequest(invalidAck);
    const madeAck = makeFetch(invalidAck, { hookAck: { success: false } });
    await run(base, madeAck.fetch, { now: '2026-01-02T10:00:00.000Z' });
    await assert.rejects(() => dispatchHook(base, madeAck.fetch, { now: '2026-01-02T10:00:01.000Z' }), /acknowledgement/);
    assert.equal(getAttempt(invalidAck).status, 'dispatched');
    assert.equal(madeAck.state.hookCalls, 1);
  } finally {
    invalidAck.close();
  }

  const redirect = createDb();
  try {
    seedState(redirect, { daily_publish_limit: 5 });
    seedRequest(redirect);
    const madeRedirect = makeFetch(redirect, { hookRedirect: true });
    await run(base, madeRedirect.fetch, { now: '2026-01-02T10:00:00.000Z' });
    await assert.rejects(() => dispatchHook(base, madeRedirect.fetch, { now: '2026-01-02T10:00:01.000Z' }), /unconfirmed/);
    assert.equal(getAttempt(redirect).status, 'dispatched');
  } finally {
    redirect.close();
  }

  const rejected = createDb();
  try {
    seedState(rejected, { daily_publish_limit: 5 });
    seedRequest(rejected);
    const madeReject = makeFetch(rejected, { hookStatus: 403, hookAck: { success: false } });
    await run(base, madeReject.fetch, { now: '2026-01-02T10:00:00.000Z' });
    await assert.rejects(() => dispatchHook(base, madeReject.fetch, { now: '2026-01-02T10:00:01.000Z' }), /rejected/);
    const attempt = getAttempt(rejected);
    assert.equal(attempt.status, 'failed_retryable');
    assert.ok(attempt.failed_at);
    const row = rejected.prepare('SELECT status, error_message, metadata FROM site_rebuild_requests LIMIT 1').get();
    assert.equal(row.status, 'failed_retryable');
    assert.ok(row.error_message.includes('rejected'));
    assert.equal(JSON.parse(row.metadata).publish_attempt_id, undefined);
    const state = rejected.prepare('SELECT * FROM site_publish_state WHERE site_id = ?').get(base.SITE_ID);
    assert.equal(state.pending_count, 1);
    assert.equal(state.queued_count, 0);
    const intervalBlocked = await run(base, madeReject.fetch, { now: '2026-01-02T10:05:00.000Z' });
    assert.equal(intervalBlocked.skip_reason, 'interval_limit');
    // A database interval of 30 minutes cannot loosen the three-hour floor.
    const stillBlocked = await run(base, madeReject.fetch, { now: '2026-01-02T12:59:00.000Z' });
    assert.equal(stillBlocked.skip_reason, 'interval_limit');
    const retried = await run(base, madeReject.fetch, { now: '2026-01-02T13:05:00.000Z' });
    assert.equal(retried.should_publish, true);
    assert.notEqual(retried.attempt_id, attempt.id);
  } finally {
    rejected.close();
  }
});

await test('network failure during hook send leaves dispatched evidence instead of releasing rows', async () => {
  const db = createDb();
  seedRequest(db);
  const made = makeFetch(db, { hookThrows: true });
  await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await assert.rejects(() => dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z' }), PollerError);
  assert.equal(getAttempt(db).status, 'dispatched');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'queued'").get().n, 1);
});

await test('malformed or mismatched publication receipts never finalize; CAS races conflict', async () => {
  const db = createDb();
  seedRequest(db);
  const made = makeFetch(db);
  await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z' });
  const attempt = getAttempt(db);
  const variants = [
    makeReceipt(attempt, { attempt_id: 'pub_other' }),
    makeReceipt(attempt, { site_id: 'site_franchisor_id' }),
    makeReceipt(attempt, { snapshot_digest: '0'.repeat(64) }),
    makeReceipt(attempt, { source_revision: 'b'.repeat(40) }),
    makeReceipt(attempt, { routes: ['/peluang-usaha/../secret'] }),
    makeReceipt(attempt, { routes: [] }),
    { ...makeReceipt(attempt), artifact_digest: 'f'.repeat(64) },
    { ...makeReceipt(attempt), unexpected: true },
  ];
  for (const receipt of variants) {
    made.state.receipt = receipt;
    await assert.rejects(() => finalizeAttempt(base, made.fetch, { now: '2026-01-02T10:01:00.000Z' }), PollerError);
    assert.equal(getAttempt(db).status, 'dispatched');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'queued'").get().n, 1);
  }
  made.state.receipt = makeReceipt(attempt);
  made.state.d1Mode = 'prefix';
  await assert.rejects(() => finalizeAttempt(base, made.fetch, { now: '2026-01-02T10:01:00.000Z' }), PollerError);
  assert.equal(getAttempt(db).status, 'dispatched');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'queued'").get().n, 1);
});

await test('v1 receipts stay finalizable with their original digest and malformed v1 receipts still fail', async () => {
  const db = createDb();
  seedState(db);
  seedRequest(db);
  const made = makeFetch(db);
  const started = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const attempt = getAttempt(db);
  const v1 = makeV1Receipt(attempt);
  const expected = {
    attemptId: attempt.id,
    siteId: base.SITE_ID,
    mode: attempt.mode,
    targetRef: 'main',
    snapshotDigest: attempt.snapshot_digest,
    sourceRevision: attempt.source_revision,
  };
  assert.doesNotThrow(() => validateReceipt(v1, expected));
  assert.throws(() => validateReceipt({ ...v1, stub_routes: [] }, expected), PollerError);
  assert.throws(() => validateReceipt({ ...v1, artifact_digest: 'f'.repeat(64) }, expected), PollerError);
  // A version-1 receipt may name a file that current receipts refuse, and must still finalize.
  const page = (file) => ({ path: file, sha256: createHash('sha256').update(builtHtml).digest('hex'), size: Buffer.byteLength(builtHtml) });
  const reserved = {
    routes: ['/peluang-usaha/', '/peluang-usaha/kategori'],
    artifact_manifest: [page('peluang-usaha/index.html'), page('peluang-usaha/kategori.html')],
  };
  const v1Reserved = makeV1Receipt(attempt, reserved);
  assert.doesNotThrow(() => validateReceipt(v1Reserved, expected));
  assert.throws(() => validateReceipt(makeReceipt(attempt, reserved), expected), /reserved listing slug/);
  made.state.receipt = v1Reserved;
  made.state.files['peluang-usaha/kategori.html'] = builtHtml;
  const finalized = await finalizeAttempt(base, made.fetch, { now: '2026-01-02T10:00:30.000Z', attemptId: attempt.id });
  assert.equal(finalized.verified, true);
  assert.equal(getAttempt(db).status, 'verified');
});

await test('reservation checks current queued set in SQL, matches attempt id and cannot overspend after a changed row', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 1 });
  const req = seedRequest(db);
  const made = makeFetch(db);
  const started = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await assert.rejects(() => reserveAttempt(base, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: 'pub_wrong00000' }), ConflictError);
  assert.equal(getAttempt(db).status, 'claimed');
  db.prepare("UPDATE site_rebuild_requests SET metadata = json_set(metadata, '$.changed', 1) WHERE id = ?").run(req.id);
  await assert.rejects(() => reserveAttempt(base, made.fetch, { now: '2026-01-02T10:00:01.000Z' }), PollerError);
  assert.equal(getAttempt(db).status, 'claimed');
  assert.equal(db.prepare('SELECT daily_publish_count FROM site_publish_state').get().daily_publish_count, 0);
  assert.equal(made.state.hookCalls, 0);
  assert.equal(started.attempt_id, getAttempt(db).id);
});

await test('a claim made against older code is released and claimed again', async () => {
  const db = createDb();
  seedRequest(db);
  const made = makeFetch(db);
  await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  const newer = { ...base, SOURCE_REVISION: 'b'.repeat(40) };
  const released = await run(newer, made.fetch, { now: '2026-01-02T10:01:00.000Z' });
  assert.equal(released.skip_reason, 'attempt_released');
  const again = await run(newer, made.fetch, { now: '2026-01-02T10:02:00.000Z' });
  assert.equal(again.should_publish, true);
  assert.equal(getAttempt(db).source_revision, newer.SOURCE_REVISION);
});

await test('an unproven dispatch is retried once after two hours, then held', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 5 });
  seedRequest(db);
  const made = makeFetch(db);
  const force = { ...base, FORCE_PUBLISH: 'true' };
  await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z' });
  const early = await run(base, made.fetch, { now: '2026-01-02T11:00:00.000Z' });
  assert.equal(early.skip_reason, 'receipt_unconfirmed');
  const released = await run(base, made.fetch, { now: '2026-01-02T12:00:02.000Z' });
  assert.equal(released.skip_reason, 'stale_dispatch_released');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'failed_retryable'").get().n, 1);
  const retried = await run(force, made.fetch, { now: '2026-01-02T12:00:03.000Z' });
  assert.equal(retried.should_publish, true);
  await dispatchHook(force, made.fetch, { now: '2026-01-02T12:00:04.000Z' });
  await assert.rejects(() => run(base, made.fetch, { now: '2026-01-02T15:00:00.000Z' }), /two publications in a row/);
  assert.equal(getAttempt(db).status, 'dispatched');
});

await test('crashed claimed/reserved work is reconciled twice, stale queued work is not blindly re-dispatched', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 5 });
  seedRequest(db, { id: 'req-1', created_at: '2026-01-01T00:00:01.000Z' });
  const made = makeFetch(db);
  const started = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await assert.rejects(() => reserveAttempt(base, made.fetch, { now: '2026-01-02T10:00:01.000Z' }).then(() => { throw new Error('stop before dispatch'); }), /stop before dispatch/);
  assert.equal(getAttempt(db).status, 'reserved');
  assert.equal(db.prepare('SELECT daily_publish_count FROM site_publish_state').get().daily_publish_count, 1);

  const reconciled = await run(base, made.fetch, { now: '2026-01-02T10:05:00.000Z' });
  assert.equal(reconciled.should_publish, false);
  assert.equal(reconciled.skip_reason, 'attempt_released');
  assert.equal(getAttempt(db).status, 'failed_retryable');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'failed_retryable'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_publish_attempts WHERE status IN ('claimed','reserved','dispatched','unconfirmed')").get().n, 0);
  const intervalBlocked = await run(base, made.fetch, { now: '2026-01-02T10:05:00.500Z' });
  assert.equal(intervalBlocked.skip_reason, 'interval_limit');
  const reconciledAgain = await run({ ...base, FORCE_PUBLISH: 'true' }, made.fetch, { now: '2026-01-02T10:05:00.500Z' });
  assert.equal(reconciledAgain.should_publish, true);
  assert.notEqual(reconciledAgain.attempt_id, started.attempt_id);
  assert.equal(getAttempt(db).status, 'claimed');

  const retried = await run({ ...base, FORCE_PUBLISH: 'true' }, made.fetch, { now: '2026-01-02T10:05:01.000Z' });
  assert.equal(retried.should_publish, true);
  assert.equal(getAttempt(db).status, 'claimed');

  db.prepare('DELETE FROM site_publish_attempts').run();
  db.prepare("UPDATE site_rebuild_requests SET status = 'queued', queued_at = '2026-01-02T09:00:00.000Z', metadata = '{}'").run();
  const orphan = await run(base, made.fetch, { now: '2026-01-02T10:06:00.000Z' });
  assert.equal(orphan.should_publish, false);
  assert.equal(orphan.skip_reason, 'orphan_queued');
  const unconfirmed = getAttempt(db);
  assert.equal(unconfirmed.status, 'unconfirmed');
  assert.equal(unconfirmed.source, 'recovery');
  assert.equal(made.state.hookCalls, 0);
  const blocked = await run(base, made.fetch, { now: '2026-01-02T10:07:00.000Z' });
  assert.equal(blocked.skip_reason, 'unconfirmed');
  const blockedAgain = await run(base, made.fetch, { now: '2026-01-02T10:08:00.000Z' });
  assert.equal(blockedAgain.skip_reason, 'unconfirmed');
});

await test('35 queued plus one pending on the home site does not dispatch or touch the sibling site', async () => {
  const db = createDb();
  seedState(db, { daily_publish_limit: 12 });
  seedState(db, {}, siblingConfig);
  for (let index = 0; index < 35; index += 1) {
    seedRequest(db, {
      id: `stuck-${String(index + 1).padStart(2, '0')}`,
      status: 'queued',
      created_at: `2026-07-${String(1 + (index % 28)).padStart(2, '0')}T00:00:${String(index).padStart(2, '0')}.000Z`,
      metadata: index % 2 === 0 ? '{"source":"legacy"}' : '{}',
    });
  }
  const pending = seedRequest(db, { id: 'pending-media', status: 'pending', created_at: '2026-11-03T00:00:00.000Z' });
  const siblingRequest = seedRequest(db, { id: 'sibling-pending', site_id: 'site_franchisor_id', status: 'pending' });
  const made = makeFetch(db);
  const result = await run(base, made.fetch, { now: '2026-12-26T00:00:00.000Z' });
  assert.equal(result.should_publish, false);
  assert.equal(result.skip_reason, 'orphan_queued');
  assert.equal(made.state.hookCalls, 0);
  const attempt = getAttempt(db);
  assert.equal(attempt.status, 'unconfirmed');
  assert.equal(attempt.source, 'recovery');
  assert.equal(attempt.request_count, 35);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE site_id = ? AND status = 'queued'").get(base.SITE_ID).n, 35);
  assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = ?").get(pending.id).status, 'pending');
  assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = ?").get(siblingRequest.id).status, 'pending');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_publish_attempts WHERE site_id = 'site_franchisor_id'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE site_id = 'site_franchisor_id' AND status = 'queued'").get().n, 0);
});

await test('sibling repository configuration publishes its own site rows only', async () => {
  const db = createDb();
  seedState(db, {}, siblingConfig);
  seedState(db, {});
  seedRequest(db, { id: 'home-pending' });
  seedRequest(db, { id: 'sibling-pending', site_id: 'site_franchisor_id' });
  const made = makeFetch(db);
  const result = await run(siblingConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  assert.equal(result.should_publish, true);
  assert.deepEqual(result.claimed_request_ids, ['sibling-pending']);
  assert.equal(getAttempt(db).site_id, 'site_franchisor_id');
  assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'home-pending'").get().status, 'pending');
  assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'sibling-pending'").get().status, 'queued');
});

await test('direct deploy works without hook config, reserves before build, validates receipt and artifact set, then finalizes from production', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  seedRequest(db);
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const result = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  assert.equal(result.should_direct_deploy, true);
  assert.equal(result.publish_mode, 'github_direct_deploy');
  const attempt = await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: result.attempt_id });
  assert.equal(attempt.status, 'reserved');
  assert.equal(db.prepare('SELECT daily_publish_count FROM site_publish_state').get().daily_publish_count, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-direct-'));
  let sealedReceipt;
  try {
    fs.mkdirSync(path.join(dir, 'peluang-usaha'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'peluang-usaha', 'index.html'), builtHtml);
    fs.mkdirSync(path.join(dir, 'old'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'old', 'index.html'), 'stale');
    const template = makeReceipt(attempt, { removed_routes: ['/old/'], artifact_manifest: [] });
    fs.writeFileSync(path.join(dir, 'publish-receipt.json'), JSON.stringify(template));
    await assert.rejects(() => sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z' }), PollerError);
    assert.equal(getAttempt(db).status, 'reserved');

    fs.rmSync(path.join(dir, 'old'), { recursive: true, force: true });
    const sealed = await sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: result.attempt_id });
    assert.equal(sealed.sealed, true);
    assert.equal(sealed.files, 1);
    sealedReceipt = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert.equal(sealedReceipt.artifact_manifest.length, 1);
    assert.equal(sealedReceipt.artifact_manifest[0].path, 'peluang-usaha/index.html');
    const verified = await verifyBuiltReceipt(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z' });
    assert.equal(verified.valid, true);
    assert.equal(verified.routes, 1);

    fs.mkdirSync(path.join(dir, 'old'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'old', 'index.html'), 'stale');
    await assert.rejects(() => dispatchDirect(directConfig, made.fetch, { distDir: dir, now: '2026-01-02T10:00:02.000Z' }), PollerError);
    assert.equal(getAttempt(db).status, 'reserved');
    fs.rmSync(path.join(dir, 'old'), { recursive: true, force: true });

    fs.writeFileSync(path.join(dir, 'stale-unlisted.html'), 'must be removed by builder before promotion');
    await assert.rejects(() => dispatchDirect(directConfig, made.fetch, { distDir: dir, now: '2026-01-02T10:00:02.000Z' }), PollerError);
    assert.equal(getAttempt(db).status, 'reserved');
    fs.rmSync(path.join(dir, 'stale-unlisted.html'));
    await assert.rejects(() => dispatchDirect(directConfig, made.fetch, { distDir: dir, attemptId: 'pub_wrong00000', now: '2026-01-02T10:00:02.000Z' }), ConflictError);
    await dispatchDirect(directConfig, made.fetch, { distDir: dir, attemptId: result.attempt_id, now: '2026-01-02T10:00:02.000Z' });
    assert.equal(getAttempt(db).status, 'dispatched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  made.state.receipt = sealedReceipt;
  made.state.files = defaultFiles();
  const finalized = await finalizeAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:30.000Z' });
  assert.equal(finalized.verified, true);
  assert.equal(getAttempt(db).status, 'verified');
  assert.equal(db.prepare("SELECT status FROM site_rebuild_requests LIMIT 1").get().status, 'deployed');

  const noTemplate = createDb();
  try {
    seedState(noTemplate, { publish_mode: 'github_direct_deploy' });
    seedRequest(noTemplate);
    const madeNoTemplate = makeFetch(noTemplate);
    await run(directConfig, madeNoTemplate.fetch, { now: '2026-01-02T10:00:00.000Z' });
    await reserveAttempt(directConfig, madeNoTemplate.fetch, { now: '2026-01-02T10:00:01.000Z' });
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-direct-auto-'));
    try {
      renderFixturePages(dir2, []);
      await assert.rejects(() => sealDistribution(directConfig, dir2, { fetchImpl: madeNoTemplate.fetch, now: '2026-01-02T10:00:02.000Z' }), /receipt template is missing/);
      assert.equal(fs.existsSync(path.join(dir2, 'publish-receipt.json')), false);
      const prepared = await prepareReceiptTemplate(directConfig, dir2, { fetchImpl: madeNoTemplate.fetch, now: '2026-01-02T10:00:02.000Z' });
      assert.equal(prepared.prepared, true);
      assert.equal(prepared.removedRoutes, 0);
      const sealed = await sealDistribution(directConfig, dir2, { fetchImpl: madeNoTemplate.fetch, now: '2026-01-02T10:00:02.000Z' });
      assert.equal(sealed.sealed, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir2, 'publish-receipt.json'), 'utf8')).routes, [
        '/peluang-usaha/',
        '/peluang-usaha/kategori/',
        '/peluang-usaha/kota/',
        '/peluang-usaha/modal/',
      ]);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    noTemplate.close();
  }
});

await test('prepare-receipt derives expected and removed routes from D1 and the claimed snapshot; missing or stale artifacts fail closed', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-pub', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-1', 'f-pub', ?, 'public-brand', 'published')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-gone', 'Gone Brand', 'gone-brand', 'suspended', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-2', 'f-gone', ?, 'gone-brand', 'published')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-renamed', 'Renamed Brand', 'new-slug', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-3', 'f-renamed', ?, 'new-slug', 'published')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-live', 'Live Brand', 'live-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-4', 'f-live', ?, 'live-brand', 'published')").run(base.SITE_ID);
  seedRequest(db, { id: 'req-pub', franchise_id: 'f-pub', created_at: '2026-01-01T00:00:01.000Z' });
  seedRequest(db, { id: 'req-gone', franchise_id: 'f-gone', created_at: '2026-01-01T00:00:02.000Z' });
  seedRequest(db, { id: 'req-renamed', franchise_id: 'f-renamed', metadata: JSON.stringify({ slug: 'old-slug' }), created_at: '2026-01-01T00:00:03.000Z' });
  seedRequest(db, { id: 'req-site', franchise_id: null, metadata: JSON.stringify({ slug: 'live-brand' }), created_at: '2026-01-01T00:00:04.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const digestBySlug = new Map(projectedRows.map((row) => [row.slug, { id: row.id, digest: listingProjectionDigest(row) }]));
  const detailFixture = (slug) => {
    const info = digestBySlug.get(slug) || { id: 'f-stale', digest: '0'.repeat(64) };
    return `<!-- d1-generated:franchisee.id:v1 slug=${slug} franchise_id=${info.id} content_digest=${info.digest} --><html>${slug}</html>`;
  };
  const directoryFixture = `<html>${['public-brand', 'new-slug', 'live-brand'].map((slug) => {
    const info = digestBySlug.get(slug);
    return `<div data-franchise-card data-franchise-id="${info.id}" data-content-digest="${info.digest}"><a class="uc_post_grid_style_one_image" href="/peluang-usaha/${slug}">x</a></div>`;
  }).join('')}</html>`;
  const makeDist = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-receipt-'));
    fs.mkdirSync(path.join(dir, 'peluang-usaha'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'peluang-usaha', 'index.html'), directoryFixture);
    return dir;
  };
  const dir = makeDist();
  try {
    renderFixturePages(dir, projectedRows);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.removedRoutes, 4);
    const template = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert(template.routes.includes('/peluang-usaha/'));
    assert(template.routes.includes('/peluang-usaha/public-brand'));
    assert(template.routes.includes('/peluang-usaha/new-slug'));
    assert(template.routes.includes('/peluang-usaha/live-brand'));
    assert(template.removed_routes.includes('/peluang-usaha/gone-brand'));
    assert(template.removed_routes.includes('/peluang-usaha/gone-brand/'));
    assert(template.removed_routes.includes('/peluang-usaha/old-slug'));
    assert(!template.removed_routes.some((route) => route.includes('live-brand')));
    assert.equal(template.generated_at, '2026-01-02T10:00:02.000Z');
    // Re-running prepare over an existing template replaces it atomically.
    const preparedAgain = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(preparedAgain.prepared, true);
    const sealed = await sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(sealed.sealed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const missingDir = makeDist();
  try {
    await assert.rejects(() => prepareReceiptTemplate(directConfig, missingDir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z' }), /missing from the built distribution/);
    assert.equal(fs.existsSync(path.join(missingDir, 'publish-receipt.json')), false);
  } finally {
    fs.rmSync(missingDir, { recursive: true, force: true });
  }
  const staleDir = makeDist();
  try {
    renderFixturePages(staleDir, projectedRows);
    fs.writeFileSync(path.join(staleDir, 'peluang-usaha', 'gone-brand.html'), detailFixture('gone-brand'));
    await assert.rejects(() => prepareReceiptTemplate(directConfig, staleDir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z' }), /undeclared listing page|removed listing route is still present/);
  } finally {
    fs.rmSync(staleDir, { recursive: true, force: true });
  }
});

await test('prepare-receipt requires an exact noindex stub for each previously published removed listing', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  const insertFranchise = db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES (?, ?, ?, ?, ?, 'FRANCHISOR')");
  insertFranchise.run('f-public', 'Public Brand', 'public-brand', 'free', 'free');
  insertFranchise.run('f-gone', 'Gone Brand', 'gone-brand', 'free', 'free');
  insertFranchise.run('f-draft', 'Draft Brand', 'draft-brand', 'free', 'free');
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-gone', 'f-gone', ?, 'gone-brand', 'hidden', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-draft', 'f-draft', ?, 'draft-brand', 'draft', NULL)").run(base.SITE_ID);
  db.prepare("UPDATE site_page_history SET paths = ? WHERE site_id = ?").run(JSON.stringify(['peluang-usaha/gone-brand.html']), base.SITE_ID);
  seedRequest(db, { id: 'req-gone', franchise_id: 'f-gone', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-stub-'));
  try {
    renderFixturePages(dir, projectedRows);
    const stubPath = path.join(dir, 'peluang-usaha', 'gone-brand.html');
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.stubRoutes, 1);
    assert.ok(fs.readFileSync(stubPath).equals(Buffer.from(renderRemovedListingPage(), 'utf8')), 'history stub writer creates the exact canonical stub');
    const template = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert.equal(template.schema_version, 2);
    assert.deepEqual(template.stub_routes, ['/peluang-usaha/gone-brand']);
    assert(template.routes.includes('/peluang-usaha/'));
    assert(template.routes.includes('/peluang-usaha/public-brand'));
    assert(!template.routes.includes('/peluang-usaha/gone-brand'));
    assert.deepEqual(template.removed_routes, []);
    assert.equal(template.listing_bindings.length, 1);
    assert.equal(template.listing_bindings[0].route, '/peluang-usaha/public-brand');
    assert.equal(template.listing_bindings[0].franchise_id, 'f-public');
    assert.match(template.listing_bindings[0].content_digest, /^[0-9a-f]{64}$/);
    assert(!template.stub_routes.some((route) => route.includes('draft-brand')));
    fs.writeFileSync(stubPath, `${renderRemovedListingPage()}<script>alert(1)</script>`, 'utf8');
    await assert.rejects(() => sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id }), /canonical stub/);
    fs.writeFileSync(stubPath, renderRemovedListingPage(), 'utf8');
    const sealed = await sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(sealed.sealed, true);
    assert.equal(sealed.stubRoutes, 1);
    const verified = await verifyBuiltReceipt(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z' });
    assert.equal(verified.valid, true);
    assert.equal(verified.stubRoutes, 1);
    const sealedReceipt = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    const distFiles = collectFiles(dir);
    made.state.receipt = sealedReceipt;
    made.state.files = distFiles;
    await dispatchDirect(directConfig, made.fetch, { distDir: dir, attemptId: started.attempt_id, now: '2026-01-02T10:00:03.000Z' });
    made.state.files['peluang-usaha/gone-brand.html'] = '<!doctype html><title>Gone Brand still here</title>';
    await assert.rejects(() => finalizeAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:04.000Z' }), /removed listing stub is invalid/);
    made.state.files['peluang-usaha/gone-brand.html'] = `${renderRemovedListingPage()}\n<p>Extra listing text</p><script>alert(1)</script>`;
    await assert.rejects(() => finalizeAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:04.500Z' }), /removed listing stub is invalid/);
    // The placeholder as Cloudflare serves it, with its visit counter added.
    const counter = `<!-- Cloudflare Pages Analytics --><script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "0123abc"}'></script><!-- Cloudflare Pages Analytics -->`;
    made.state.files['peluang-usaha/gone-brand.html'] = renderRemovedListingPage().replace('</body>', `${counter}</body>`);
    const isStub = (url) => String(url).endsWith('/peluang-usaha/gone-brand');
    const silent = async (url, init) => {
      if (isStub(url)) throw new TypeError('no answer');
      return made.fetch(url, init);
    };
    await assert.rejects(() => finalizeAttempt(directConfig, silent, { now: '2026-01-02T10:00:04.800Z' }), /could not be fetched/);
    let dropped = 0;
    const slowOnce = async (url, init) => {
      if (isStub(url) && dropped === 0) {
        dropped += 1;
        throw new TypeError('no answer');
      }
      return made.fetch(url, init);
    };
    const finalized = await finalizeAttempt(directConfig, slowOnce, { now: '2026-01-02T10:00:05.000Z' });
    assert.equal(finalized.verified, true);
    assert.equal(dropped, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('v2 receipts bind the public listing id and content digest and reject a reused-slug page from another listing', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  seedRequest(db, { id: 'req-public', franchise_id: 'f-public', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-reused-slug-'));
  try {
    renderFixturePages(dir, projectedRows);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.prepared, true);
    const template = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert.equal(template.listing_bindings.length, 1);
    assert.equal(template.listing_bindings[0].route, '/peluang-usaha/public-brand');
    assert.equal(template.listing_bindings[0].franchise_id, 'f-public');
    assert.equal(template.listing_bindings[0].content_digest, listingProjectionDigest(projectedRows[0]));
    await sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    const sealedReceipt = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    const distFiles = collectFiles(dir);
    const genuinePage = distFiles['peluang-usaha/public-brand.html'];
    made.state.receipt = sealedReceipt;
    made.state.files = distFiles;
    await dispatchDirect(directConfig, made.fetch, { distDir: dir, attemptId: started.attempt_id, now: '2026-01-02T10:00:03.000Z' });
    made.state.files['peluang-usaha/public-brand.html'] = `<!doctype html><!-- astro-generated:d1-franchisee.id:v1 slug=public-brand franchise_id=f-old content_digest=${'0'.repeat(64)} -->\n<html>Previous listing at the reused slug</html>`;
    await assert.rejects(() => finalizeAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:04.000Z' }), /does not show its listing/);
    assert.equal(getAttempt(db).status, 'dispatched', 'a mismatched served listing must not finalize the attempt');
    assert.notEqual(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-public'").get().status, 'deployed');
    made.state.files['peluang-usaha/public-brand.html'] = genuinePage;
    const finalized = await finalizeAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:05.000Z' });
    assert.equal(finalized.verified, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('a newly public listing keeps its slug when an old removal request references it', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-old', 'Old Brand', 'old-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-old', 'f-old', ?, 'old-brand', 'hidden', NULL)").run(base.SITE_ID);
  seedRequest(db, { id: 'req-old', franchise_id: 'f-old', metadata: JSON.stringify({ slug: 'public-brand' }), created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  assert.equal(projectedRows.length, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-public-slug-'));
  try {
    renderFixturePages(dir, projectedRows);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.prepared, true);
    const template = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert(template.routes.includes('/peluang-usaha/public-brand'));
    assert(!template.removed_routes.includes('/peluang-usaha/public-brand'));
    assert(template.removed_routes.includes('/peluang-usaha/old-brand'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('prepare-receipt runs one page-history statement and no removed-slug query', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("UPDATE site_page_history SET paths = ? WHERE site_id = ?").run(JSON.stringify(['peluang-usaha/gone-brand.html']), base.SITE_ID);
  seedRequest(db, { id: 'req-public', franchise_id: 'f-public', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-history-'));
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-export-stage-'));
  try {
    renderFixturePages(dir, projectedRows);
    const exportFile = path.join(stageDir, 'public-export.json');
    fs.writeFileSync(exportFile, JSON.stringify(projectedRows), 'utf8');
    made.state.statements.length = 0;
    const prepared = await prepareReceiptTemplate(directConfig, dir, {
      fetchImpl: made.fetch,
      now: '2026-01-02T10:00:02.000Z',
      attemptId: started.attempt_id,
      exportStagingFile: exportFile,
    });
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.stubRoutes, 1);
    assert.ok(fs.readFileSync(path.join(dir, 'peluang-usaha', 'gone-brand.html')).equals(Buffer.from(renderRemovedListingPage(), 'utf8')));
    assert.equal(made.state.statements.filter((sql) => /UPDATE site_page_history/.test(sql)).length, 1, 'one page-history statement');
    assert(!made.state.statements.some((sql) => /p\.first_published_at IS NOT NULL/.test(sql)), 'no removed-slug query');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
});

await test('receipt validation accepts a 200-character listing slug with the html extension', () => {
  const longSlug = 'a'.repeat(200);
  const attemptId = 'pub_long000000';
  const snapshotDigest = 'a'.repeat(64);
  const stubBytes = Buffer.from(renderRemovedListingPage(), 'utf8');
  const stubEntry = {
    path: `peluang-usaha/${longSlug}.html`,
    sha256: createHash('sha256').update(stubBytes).digest('hex'),
    size: stubBytes.length,
  };
  const indexEntry = {
    path: 'peluang-usaha/index.html',
    sha256: createHash('sha256').update(builtHtml).digest('hex'),
    size: Buffer.byteLength(builtHtml),
  };
  const body = {
    schema_version: 2,
    attempt_id: attemptId,
    site_id: base.SITE_ID,
    mode: 'cloudflare_deploy_hook',
    target_ref: 'main',
    snapshot_digest: snapshotDigest,
    source_revision: revision,
    generated_at: '2026-01-02T00:00:00.000Z',
    routes: ['/peluang-usaha/'],
    listing_bindings: [],
    stub_routes: [`/peluang-usaha/${longSlug}`],
    removed_routes: [],
    artifact_manifest: [stubEntry, indexEntry],
  };
  const expected = {
    attemptId,
    siteId: base.SITE_ID,
    mode: 'cloudflare_deploy_hook',
    targetRef: 'main',
    snapshotDigest,
    sourceRevision: revision,
  };
  const normalized = validateReceipt({ ...body, artifact_digest: computeReceiptDigest(body) }, expected);
  assert.equal(normalized.stubRoutes.length, 1);
  const longInvalidPath = `peluang-usaha/${'a'.repeat(205)}.html`;
  const invalidBody = {
    ...body,
    artifact_manifest: [{ ...indexEntry, path: longInvalidPath }, indexEntry].sort((a, b) => a.path.localeCompare(b.path)),
  };
  const invalidReceipt = { ...invalidBody, artifact_digest: computeReceiptDigest(invalidBody) };
  assert.throws(() => validateReceipt(invalidReceipt, expected), PollerError);
});

await test('A9 kopi-susu, kopi_susu and a 200-character slug prepare, seal and finalize with ordinal bindings', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  const longSlug = 'a'.repeat(200);
  const rowsToSeed = [
    ['f-susu-dash', 'Kopi Susu Dash', 'kopi-susu'],
    ['f-susu-under', 'Kopi Susu Under', 'kopi_susu'],
    ['f-long', 'Long Slug', longSlug],
  ];
  for (const [id, brand, slug] of rowsToSeed) {
    db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES (?, ?, ?, 'free', 'free', 'FRANCHISOR')").run(id, brand, slug);
    db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES (?, ?, ?, ?, 'published', '2026-01-01 00:00:00')").run(`pub-${id}`, id, base.SITE_ID, slug);
  }
  seedRequest(db, { id: 'req-a9', franchise_id: 'f-susu-dash', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a9-'));
  try {
    renderFixturePages(dir, projectedRows);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.routes > 4, true);
    const template = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert.deepEqual(template.listing_bindings.map((entry) => entry.route), [
      `/peluang-usaha/${longSlug}`,
      '/peluang-usaha/kopi-susu',
      '/peluang-usaha/kopi_susu',
    ]);
    const sealed = await sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(sealed.sealed, true);
    made.state.receipt = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    made.state.files = collectFiles(dir);
    await dispatchDirect(directConfig, made.fetch, { distDir: dir, attemptId: started.attempt_id, now: '2026-01-02T10:00:03.000Z' });
    const finalized = await finalizeAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:04.000Z' });
    assert.equal(finalized.verified, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('A11 removing an expected public landing artifact fails before history stubs can conceal it', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("UPDATE site_page_history SET paths = ? WHERE site_id = ?").run(JSON.stringify(['peluang-usaha/gone-brand.html']), base.SITE_ID);
  seedRequest(db, { id: 'req-public', franchise_id: 'f-public', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const projectedRows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a11-'));
  try {
    renderFixturePages(dir, projectedRows);
    fs.rmSync(path.join(dir, 'peluang-usaha', 'modal', 'index.html'));
    await assert.rejects(() => prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id }), /built artifact missing|rendered HTML does not match|missing from the built distribution/);
    assert.equal(fs.existsSync(path.join(dir, 'peluang-usaha', 'gone-brand.html')), false, 'no stub is written after a broken build');
    assert.equal(fs.existsSync(path.join(dir, 'publish-receipt.json')), false);
    assert.deepEqual(JSON.parse(db.prepare("SELECT paths FROM site_page_history WHERE site_id = ?").get(base.SITE_ID).paths), ['peluang-usaha/gone-brand.html']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('ordinary production build validates staged export before history and rejects missing listing or landing output', async () => {
  for (const missingArtifact of ['peluang-usaha/public-brand.html', 'peluang-usaha/modal/index.html']) {
    const db = createDb();
    seedState(db);
    db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
    db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
    const rows = db.prepare(buildListingSql(base.SITE_ID)).all();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ordinary-missing-'));
    try {
      const made = makeFetch(db);
      await assert.rejects(() => runHostPublishBuild({
        env: hostEnv,
        fetchImpl: made.fetch,
        distDir: dir,
        log: () => {},
        runSiteBuild: (buildEnv) => {
          renderFixturePages(dir, rows);
          if (buildEnv.PUBLISH_EXPORT_STAGING_FILE) fs.writeFileSync(buildEnv.PUBLISH_EXPORT_STAGING_FILE, JSON.stringify(rows), 'utf8');
          fs.rmSync(path.join(dir, ...missingArtifact.split('/')));
        },
      }), /missing from the built distribution|built artifact missing|rendered HTML does not match/);
      assert(!made.state.statements.some((sql) => /UPDATE site_page_history/.test(sql)), 'history must not be reconciled after failed render validation');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test('ordinary production build fixes site identity and D1 configuration to franchisee even when SITE_ID differs', async () => {
  const db = createDb();
  seedState(db);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("UPDATE site_page_history SET paths = ? WHERE site_id = ?").run(JSON.stringify(['peluang-usaha/sibling-only.html']), 'site_franchisor_id');
  const rows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ordinary-site-'));
  try {
    const made = makeFetch(db);
    let seenBuildEnv;
    await runHostPublishBuild({
      env: {
        ...hostEnv,
        SITE_ID: 'site_franchisor_id',
        CLOUDFLARE_ACCOUNT_ID: 'c'.repeat(32),
        CLOUDFLARE_D1_DATABASE_ID: 'd'.repeat(36),
      },
      fetchImpl: made.fetch,
      distDir: dir,
      log: () => {},
      runSiteBuild: (buildEnv) => {
        seenBuildEnv = buildEnv;
        renderFixturePages(dir, rows);
        if (buildEnv.PUBLISH_EXPORT_STAGING_FILE) fs.writeFileSync(buildEnv.PUBLISH_EXPORT_STAGING_FILE, JSON.stringify(rows), 'utf8');
      },
    });
    assert.equal(seenBuildEnv.CLOUDFLARE_ACCOUNT_ID, '0ba63b7f0096bc267a93fe5c80b1f571', 'site build receives the fixed production account id');
    assert.equal(seenBuildEnv.CLOUDFLARE_D1_DATABASE_ID, '812cd8ac-edd0-45d9-981f-c9a15358317b', 'site build receives the fixed production database id');
    const franchisee = JSON.parse(db.prepare("SELECT paths FROM site_page_history WHERE site_id = ?").get('site_franchisee_id').paths);
    const sibling = JSON.parse(db.prepare("SELECT paths FROM site_page_history WHERE site_id = ?").get('site_franchisor_id').paths);
    assert(franchisee.includes('peluang-usaha/public-brand.html'), 'franchisee history receives the built paths');
    assert.deepEqual(sibling, ['peluang-usaha/sibling-only.html'], 'sibling site history is untouched even when env SITE_ID differs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('hook production build passes fixed production D1 identity into the site build', async () => {
  const db = createDb();
  seedState(db);
  seedRequest(db, { id: 'req-hook-env', created_at: '2026-01-01T00:00:01.000Z' });
  const made = makeFetch(db);
  const started = await run(base, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await dispatchHook(base, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-hook-env-'));
  try {
    let seenBuildEnv;
    await assert.rejects(() => runHostPublishBuild({
      env: {
        ...hostEnv,
        CLOUDFLARE_ACCOUNT_ID: 'c'.repeat(32),
        CLOUDFLARE_D1_DATABASE_ID: 'd'.repeat(36),
      },
      fetchImpl: made.fetch,
      distDir: dir,
      log: () => {},
      runSiteBuild: (buildEnv) => {
        seenBuildEnv = buildEnv;
        throw new Error('stop-after-build-env');
      },
    }), /stop-after-build-env/);
    assert.equal(seenBuildEnv.CLOUDFLARE_ACCOUNT_ID, '0ba63b7f0096bc267a93fe5c80b1f571', 'hook site build receives the fixed production account id');
    assert.equal(seenBuildEnv.CLOUDFLARE_D1_DATABASE_ID, '812cd8ac-edd0-45d9-981f-c9a15358317b', 'hook site build receives the fixed production database id');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('A11 zero-public receipt preparation requires all four directory indexes and independent rendering before history registration', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  const historical = ['peluang-usaha/index.html', 'peluang-usaha/kategori/index.html', 'peluang-usaha/kategori/gone.html'];
  db.prepare('UPDATE site_page_history SET paths = ? WHERE site_id = ?').run(JSON.stringify(historical), base.SITE_ID);
  seedRequest(db, { id: 'req-zero', franchise_id: null, created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a11-zero-'));
  const caseDirs = [];
  try {
    renderFixturePages(baseDir, []);
    const assertHistoryUntouched = (label) => {
      assert(!made.state.statements.some((sql) => /UPDATE site_page_history/.test(sql)), `history must not be registered when ${label}`);
      assert.deepEqual(JSON.parse(db.prepare('SELECT paths FROM site_page_history WHERE site_id = ?').get(base.SITE_ID).paths), historical);
    };
    for (const missing of ['peluang-usaha/index.html', 'peluang-usaha/kategori/index.html', 'peluang-usaha/kota/index.html', 'peluang-usaha/modal/index.html']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a11-zero-case-'));
      caseDirs.push(dir);
      fs.cpSync(baseDir, dir, { recursive: true });
      fs.rmSync(path.join(dir, ...missing.split('/')));
      made.state.statements.length = 0;
      await assert.rejects(() => prepareReceiptTemplate(directConfig, dir, {
        fetchImpl: made.fetch,
        now: '2026-01-02T10:00:02.000Z',
        attemptId: started.attempt_id,
      }), /missing from the built distribution/);
      assertHistoryUntouched(missing);
      assert.equal(fs.existsSync(path.join(dir, 'peluang-usaha', 'kategori', 'gone.html')), false, 'historical directory path does not become a stub');
    }
    const tamperedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a11-zero-tamper-'));
    caseDirs.push(tamperedDir);
    fs.cpSync(baseDir, tamperedDir, { recursive: true });
    fs.writeFileSync(path.join(tamperedDir, 'peluang-usaha', 'kota', 'index.html'), '<html>stale city index</html>');
    made.state.statements.length = 0;
    await assert.rejects(() => prepareReceiptTemplate(directConfig, tamperedDir, {
      fetchImpl: made.fetch,
      now: '2026-01-02T10:00:02.000Z',
      attemptId: started.attempt_id,
    }), /rendered HTML does not match independent render/);
    assertHistoryUntouched('a zero-row directory index is tampered');
    assert.equal(fs.existsSync(path.join(tamperedDir, 'peluang-usaha', 'kategori', 'gone.html')), false, 'no stub is written after failed zero-row rendering');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    for (const dir of caseDirs) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('ordinary production build rejects a stale detail file for a hidden listing before history registration', async () => {
  const db = createDb();
  seedState(db);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-hidden', 'Hidden Brand', 'hidden-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-hidden', 'f-hidden', ?, 'hidden-brand', 'hidden', '2026-01-01 00:00:00')").run(base.SITE_ID);
  const rows = db.prepare(buildListingSql(base.SITE_ID)).all();
  assert.deepEqual(rows.map((row) => row.slug), ['public-brand']);
  const historyBefore = db.prepare('SELECT paths FROM site_page_history WHERE site_id = ?').get(base.SITE_ID).paths;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ordinary-stale-hidden-'));
  try {
    const made = makeFetch(db);
    await assert.rejects(() => runHostPublishBuild({
      env: hostEnv,
      fetchImpl: made.fetch,
      distDir: dir,
      log: () => {},
      runSiteBuild: (buildEnv) => {
        renderFixturePages(dir, rows);
        if (buildEnv.PUBLISH_EXPORT_STAGING_FILE) fs.writeFileSync(buildEnv.PUBLISH_EXPORT_STAGING_FILE, JSON.stringify(rows), 'utf8');
        fs.writeFileSync(path.join(dir, 'peluang-usaha', 'hidden-brand.html'), '<!doctype html><title>Hidden Brand stale detail</title>');
      },
    }), /undeclared listing page: peluang-usaha\/hidden-brand\.html/);
    assert(!made.state.statements.some((sql) => /UPDATE site_page_history/.test(sql)), 'ordinary history must not register a stale hidden listing page');
    assert.equal(db.prepare('SELECT paths FROM site_page_history WHERE site_id = ?').get(base.SITE_ID).paths, historyBefore);
    assert.equal(fs.existsSync(path.join(dir, 'peluang-usaha', 'hidden-brand', 'index.html')), false, 'no stub is written for the stale hidden listing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('complete receipt byte measurement includes artifact_digest and rejects a 4,999,999-byte body', () => {
  const { receipt, bodyLength, fullLength } = makeOversizedReceipt();
  assert.equal(bodyLength, 4_999_999);
  assert(fullLength > 5_000_000);
  const expected = {
    attemptId: receipt.attempt_id,
    siteId: receipt.site_id,
    mode: receipt.mode,
    targetRef: receipt.target_ref,
    snapshotDigest: receipt.snapshot_digest,
    sourceRevision: receipt.source_revision,
  };
  assert.throws(() => validateReceipt(receipt, expected, { template: true }), /too large/);
});

await test('A4 alternate historical route shape does not conflict with a flat current listing or its receipt binding', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("UPDATE site_page_history SET paths = ? WHERE site_id = ?").run(JSON.stringify(['peluang-usaha/public-brand/index.html']), base.SITE_ID);
  seedRequest(db, { id: 'req-public', franchise_id: 'f-public', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const rows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a4-alt-'));
  try {
    renderFixturePages(dir, rows);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.stubRoutes, 0, 'the alternate current flat form prevents a nested historical stub');
    assert.equal(fs.existsSync(path.join(dir, 'peluang-usaha', 'public-brand', 'index.html')), false);
    const template = JSON.parse(fs.readFileSync(path.join(dir, 'publish-receipt.json'), 'utf8'));
    assert.deepEqual(template.stub_routes, []);
    assert.equal(template.listing_bindings[0].route, '/peluang-usaha/public-brand');
    assert.equal(template.listing_bindings[0].franchise_id, 'f-public');
    assert.equal(template.listing_bindings[0].content_digest, listingProjectionDigest(rows[0]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('prepare-receipt handles the full 200-item snapshot without exceeding the D1 bind cap', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  const ids = Array.from({ length: 200 }, (_, index) => `big-${String(index).padStart(3, '0')}`);
  const createdAt = '2026-01-01T00:00:00.000Z';
  for (const [index, id] of ids.entries()) {
    db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES (?, ?, ?, 'free', 'free', 'FRANCHISOR')").run(`fr-${id}`, `Brand ${index}`, `slug-${index}`);
    db.prepare(`INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, metadata, created_at, updated_at, queued_at)
      VALUES (?, ?, ?, 'public-page', 'queued', ?, ?, ?, ?)`).run(id, base.SITE_ID, `fr-${id}`, '{"publish_attempt_id":"pub_bigtest01"}', createdAt, createdAt, createdAt);
  }
  const snapshot = ids.map((id) => ({ id, status: 'queued', created_at: createdAt, metadata: '{"publish_attempt_id":"pub_bigtest01"}' }));
  const snapshotJson = JSON.stringify(snapshot);
  db.prepare(`INSERT INTO site_publish_attempts
    (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count, bypass_interval, target_ref, source, source_revision, reserved_at, reservation_date, created_at, updated_at)
    VALUES ('pub_bigtest01', ?, 'github_direct_deploy', 'reserved', ?, ?, 200, 0, 'main', 'poller', ?, ?, '2026-01-02', ?, ?)`)
    .run(base.SITE_ID, createHash('sha256').update(snapshotJson).digest('hex'), snapshotJson, revision, '2026-01-02T10:00:01.000Z', '2026-01-02T10:00:00.000Z', '2026-01-02T10:00:01.000Z');
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-receipt-200-'));
  try {
    renderFixturePages(dir, []);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z' });
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.routes, 4);
    assert.equal(made.state.statements.every((sql) => typeof sql === 'string'), true);
    assert.equal(made.state.statements.filter((sql) => /UPDATE site_page_history/.test(sql)).length, 1, 'one page-history statement for the build');
    assert.equal(made.state.statements.filter((sql) => /FROM site_rebuild_requests[\s\S]*id IN \(/.test(sql)).length, 3, '200 request ids use three chunks of at most 99 bound values plus site_id');
    assert.equal(made.state.statements.filter((sql) => /LEFT JOIN franchise_site_publications[\s\S]*f\.id IN \(/.test(sql)).length, 3, '200 franchise ids use three chunks of at most 99 bound values plus site_id');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('A17 prepare and seal accept complete deployment at exactly 20,000 files and reject 20,001', async () => {
  const db = createDb();
  seedState(db, { publish_mode: 'github_direct_deploy' });
  db.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-public', 'Public Brand', 'public-brand', 'free', 'free', 'FRANCHISOR')").run();
  db.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-public', 'f-public', ?, 'public-brand', 'published', '2026-01-01 00:00:00')").run(base.SITE_ID);
  db.prepare("UPDATE site_page_history SET paths = ? WHERE site_id = ?").run(JSON.stringify(['peluang-usaha/historical-missing.html']), base.SITE_ID);
  seedRequest(db, { id: 'req-public', franchise_id: 'f-public', created_at: '2026-01-01T00:00:01.000Z' });
  const directConfig = { ...base, DEPLOY_HOOK_URL: '' };
  const made = makeFetch(db);
  const started = await run(directConfig, made.fetch, { now: '2026-01-02T10:00:00.000Z' });
  await reserveAttempt(directConfig, made.fetch, { now: '2026-01-02T10:00:01.000Z', attemptId: started.attempt_id });
  const rows = db.prepare(buildListingSql(base.SITE_ID)).all();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-a17-seal-'));
  try {
    renderFixturePages(dir, rows);
    const existingCount = Object.keys(collectFiles(dir)).length;
    const assetsNeeded = 20000 - existingCount - 2; // one historical stub + one receipt
    assert.ok(assetsNeeded > 0);
    fs.writeFileSync(path.join(dir, '_headers'), '/*\n  X-Test: 1\n');
    fs.writeFileSync(path.join(dir, '_redirects'), '/old /peluang-usaha 301\n');
    let remaining = assetsNeeded - 2;
    for (let group = 0; remaining > 0; group += 1) {
      const groupDir = path.join(dir, 'assets', `g${group}`);
      fs.mkdirSync(groupDir, { recursive: true });
      const count = Math.min(remaining, 200);
      for (let index = 0; index < count; index += 1) fs.writeFileSync(path.join(groupDir, `f${index}.txt`), '');
      remaining -= count;
    }
    assert.equal(Object.keys(collectFiles(dir)).length, 19998);
    const prepared = await prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(prepared.prepared, true);
    assert.ok(prepared.pageHistory.fileCount === 20000);
    assert.ok(fs.readFileSync(path.join(dir, 'peluang-usaha', 'historical-missing.html')).equals(Buffer.from(renderRemovedListingPage(), 'utf8')));
    const sealed = await sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id });
    assert.equal(sealed.sealed, true);
    assert.equal(Object.keys(collectFiles(dir)).length, 20000, 'assets, control files, stub and receipt total exactly 20,000');
    fs.mkdirSync(path.join(dir, 'assets', 'extra'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'assets', 'extra', 'one-too-many.txt'), '');
    // A failed publish must say why: both local checks report as PollerError, which the CLI prints.
    const explains = (pattern) => (error) => error instanceof PollerError && pattern.test(error.message);
    await assert.rejects(() => sealDistribution(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id }), explains(/limit is 20000/));
    fs.writeFileSync(path.join(dir, 'old page.html'), '<html>bad address</html>');
    await assert.rejects(() => prepareReceiptTemplate(directConfig, dir, { fetchImpl: made.fetch, now: '2026-01-02T10:00:02.000Z', attemptId: started.attempt_id }), explains(/invalid route segment/));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('two concurrent claims cannot both become active for one site', async () => {
  const db = createDb();
  seedRequest(db, { id: 'req-a', created_at: '2026-01-01T00:00:01.000Z' });
  const snapshotA = JSON.stringify([{ id: 'req-a', status: 'pending', created_at: '2026-01-01T00:00:01.000Z', metadata: null }]);
  db.prepare(`INSERT INTO site_publish_attempts
    (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count, bypass_interval, target_ref, source, created_at, updated_at)
    VALUES ('pub_a', ?, 'cloudflare_deploy_hook', 'claimed', ?, ?, 1, 0, 'main', 'poller', '2026-01-02T10:00:00.000Z', '2026-01-02T10:00:00.000Z')`)
    .run(base.SITE_ID, createHash('sha256').update(snapshotA).digest('hex'), snapshotA);
  seedRequest(db, { id: 'req-b', created_at: '2026-01-01T00:00:02.000Z' });
  const snapshotB = JSON.stringify([{ id: 'req-b', status: 'pending', created_at: '2026-01-01T00:00:02.000Z', metadata: null }]);
  assert.throws(() => db.prepare(`INSERT INTO site_publish_attempts
    (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count, bypass_interval, target_ref, source, created_at, updated_at)
    VALUES ('pub_b', ?, 'cloudflare_deploy_hook', 'claimed', ?, ?, 1, 0, 'main', 'poller', '2026-01-02T10:00:01.000Z', '2026-01-02T10:00:01.000Z')`)
    .run(base.SITE_ID, createHash('sha256').update(snapshotB).digest('hex'), snapshotB), /UNIQUE|constraint/i);
  assertSingleActive(db);
});

await test('CLI entry runs on the local module and exits nonzero on a rejected command or missing configuration', () => {
  const script = path.join(root, 'scripts', 'd1-static-publish-poller.mjs');
  const bad = spawnSync(process.execPath, [script, 'unknown-command'], { cwd: root, encoding: 'utf8', env: { ...process.env } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown poller command/);
  const missing = spawnSync(process.execPath, [script, 'run'], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH || '' } });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /configuration is required|unsupported repository/);
});

console.log(`poller tests passed (${passed})`);
