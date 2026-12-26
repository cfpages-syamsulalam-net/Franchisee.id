import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { siteRebuildStatements } from '../functions/_site-publish-queue.js';

const requireHelper = createRequire(import.meta.url);
const { DatabaseSync } = requireHelper('node:sqlite');
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const liveSchema = [
  process.env.FRANCHISEE_LIVE_SCHEMA,
  resolve(root, '..', 'jobs', 'part1-publish', 'real', 'live-schema.sql'),
  resolve(root, 'fixtures', 'live-schema.sql'),
].filter(Boolean).find((candidate) => existsSync(candidate));
if (!liveSchema) {
  console.error('release gate requires the supplied live schema fixture (live-schema.sql)');
  process.exit(1);
}

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=ON');
db.exec(readFileSync(liveSchema, 'utf8'));
db.exec(readFileSync(join(root, 'migrations', '0048_site_publish_attempts.sql'), 'utf8'));
for (const site of [
  ['site_franchisee_id', 'franchisee.id', 'Franchisee.id', 'franchisee'],
  ['site_franchisor_id', 'franchisor.id', 'Franchisor.id', 'franchisor'],
]) {
  db.prepare('INSERT INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)').run(...site);
}
db.prepare(`INSERT INTO site_publish_state (site_id, publish_mode, daily_publish_limit, min_publish_interval_minutes, stale_queued_after_minutes)
  VALUES ('site_franchisee_id', 'cloudflare_deploy_hook', 12, 30, 120)`).run();
db.prepare("INSERT INTO franchises (id, brand_name, slug) VALUES ('f-1', 'Sample Brand', 'sample-brand')").run();

const statementDb = {
  prepare(sql: string) {
    return {
      bind(...values: unknown[]) {
        return { sql, values };
      },
    };
  },
};

function runStatements() {
  const prepared = siteRebuildStatements(statementDb as never, {
    siteId: 'site_franchisee_id',
    franchiseId: 'f-1',
    reason: 'brand_submission_approved',
    entityType: 'franchises',
    entityId: 'f-1',
    source: 'dashboard',
    metadata: { brand_name: 'Sample' },
  }) as Array<{ sql: string; values: unknown[] }>;
  assert.equal(prepared.length, 3);
  for (const item of prepared) db.prepare(item.sql).run(...item.values);
}

runStatements();
let rows = db.prepare('SELECT id, status, metadata FROM site_rebuild_requests').all() as any[];
assert.equal(rows.length, 1);
assert.equal(rows[0].status, 'pending');
assert.ok(JSON.parse(rows[0].metadata).source === 'dashboard');
runStatements();
rows = db.prepare('SELECT id, status, metadata FROM site_rebuild_requests').all() as any[];
assert.equal(rows.length, 1, 'pending work coalesces on the same semantic key');
let state = db.prepare('SELECT pending_count, queued_count, dirty_since FROM site_publish_state WHERE site_id = ?').get('site_franchisee_id') as any;
assert.equal(state.pending_count, 1);
assert.equal(state.queued_count, 0);
assert.ok(state.dirty_since);

db.prepare("UPDATE site_rebuild_requests SET status = 'queued', metadata = json_set(metadata, '$.publish_attempt_id', 'pub_test')").run();
runStatements();
rows = db.prepare('SELECT id, status, metadata FROM site_rebuild_requests').all() as any[];
assert.equal(rows.length, 2, 'queued work is never mutated or coalesced');
assert.equal(rows.filter((row) => row.status === 'queued').length, 1);
state = db.prepare('SELECT pending_count, queued_count FROM site_publish_state WHERE site_id = ?').get('site_franchisee_id') as any;
assert.equal(state.pending_count, 1);
assert.equal(state.queued_count, 1);

const sibling = db.prepare('SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE site_id = ?').get('site_franchisor_id') as any;
assert.equal(sibling.n, 0);
console.log('site publish queue producer statements passed');
