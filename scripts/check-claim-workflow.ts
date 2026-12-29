import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { handleFranchisorSubmit } from '../functions/_form-submit-franchisor.js';
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { handleReviewClaim } from '../functions/_dashboard-actions.js';
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { findClaimSource } from '../functions/_form-submit-utils.js';
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { getPendingClaims } from '../functions/_dashboard-queries.js';
// @ts-expect-error -- plain JavaScript module without declarations
import { loadReviewDetail } from '../functions/_dashboard-review-detail.js';
// Lists carry summaries. A decision uses the selected record's detail and version, as the dashboard does.
const selected = async (db: unknown, kind: string, row: any): Promise<any> =>
  (await loadReviewDetail(db as never, { kind, id: row.id, version: row.version })).detail;
// @ts-ignore Node ESM helper without generated declarations.
import { makeD1, createTestDb, seedUser } from './db-fixtures.ts';

function checkClaimSuggestionEscaping() {
  const handlers: Record<string, (this: { value: string }) => void> = {};
  const input = {
    value: 'evil',
    style: {} as Record<string, string>,
    addEventListener(type: string, handler: (this: { value: string }) => void) {
      handlers[`claim-brand-search:${type}`] = handler;
    },
  };
  const results = {
    innerHTML: '',
    style: {} as Record<string, string>,
    addEventListener(type: string, handler: (event: { target: { closest(selector: string): null } }) => void) {
      handlers[`claim-search-results:${type}`] = handler as never;
    },
  };
  const window = {
    FranchiseForm: {
      state: {
        searchableClaimBrands: [{ __displayName: '<img src=x onerror=alert(1)> Evil', __idx: 0 }],
        unclaimedBrands: [],
      },
      utils: {},
    },
  };
  const document = {
    getElementById(id: string) {
      return id === 'claim-brand-search' ? input : id === 'claim-search-results' ? results : null;
    },
  };
  runInNewContext(readFileSync('js/form-02-claim-workflow.js', 'utf8'), { window, document, console, URLSearchParams });
  (window.FranchiseForm as typeof window.FranchiseForm & { initClaimSearchBindings(): void }).initClaimSearchBindings();
  handlers['claim-brand-search:input'].call(input);
  assert.match(results.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(results.innerHTML, /<img\b/i);
  assert.match(results.innerHTML, /<strong>Evil<\/strong>/);
}

async function response(value: Promise<Response>) {
  const r = await value;
  return { code: r.status, body: await r.json() as Record<string, unknown> };
}

async function main() {
  checkClaimSuggestionEscaping();
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    const admin = seedUser(sqlite, 'reviewer', ['admin']);
    const applicant = seedUser(sqlite, 'applicant', ['franchisor']);
    const rival = seedUser(sqlite, 'rival', ['franchisor']);
    sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id) VALUES ('listing-1', 'Sample Brand', 'sample-brand', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-1')").run();
    sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-1', 'listing-1', 'site_franchisee_id', 'sample-brand', 'published')").run();
    const data = { form_type: 'claim', unclaimed_id: 'legacy-1', brand_name: 'Sample Brand', email_contact: 'owner@example.test', whatsapp: '08123456789', company_name: 'PT Sample', pic_name: 'Person' };

    assert.equal((await findClaimSource(db as never, { unclaimed_id: 'listing-1', brand_name: 'Sample Brand' }))?.id, 'listing-1');
    assert.equal((await findClaimSource(db as never, { unclaimed_id: 'legacy-1', brand_name: 'Sample Brand' }))?.id, 'listing-1');
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...data, unclaimed_id: 'wrong' }, true, applicant as never))).code, 409);

    const submitted = await response(handleFranchisorSubmit(db as never, { ...data, unclaimed_id: 'listing-1' }, true, applicant as never));
    assert.equal(submitted.body.status, 'pending');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE franchise_id = 'listing-1' AND status = 'pending'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = 'listing-1'").get().owner_user_id, null);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests").get().n, 0);

    // Repeating the identical submission replays the receipt instead of creating a second claim/profile.
    const replay = await response(handleFranchisorSubmit(db as never, { ...data, unclaimed_id: 'listing-1' }, true, applicant as never));
    assert.equal(replay.body.status, 'pending');
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.claim_id, submitted.body.claim_id);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles").get().n, 1);

    // A second contestant is refused before creating any profile row.
    const second = await response(handleFranchisorSubmit(db as never, { ...data, email_contact: 'rival@example.test', whatsapp: '08129876543', unclaimed_id: 'listing-1' }, true, rival as never));
    assert.equal(second.code, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'rival'").get().n, 0);

    const queue = await getPendingClaims(db as never);
    assert.equal(queue.pending.length, 1);
    const claimVersion = (await selected(db, "claim", queue.pending[0])).version as string;
    assert.equal((await response(handleReviewClaim(db as never, admin as never, { claim_id: submitted.body.claim_id as string, decision: 'approve', notes: '', expected_version: claimVersion }))).code, 400);
    assert.equal((await response(handleReviewClaim(db as never, admin as never, { claim_id: submitted.body.claim_id as string, decision: 'reject', notes: 'Applicant could not prove authority', expected_version: claimVersion }))).body.status, 'rejected');
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = 'listing-1'").get().owner_user_id, null);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests").get().n, 0);

    // After rejection the rival can submit a fresh claim, which creates exactly one profile and claim.
    const rivalSubmit = await response(handleFranchisorSubmit(db as never, { ...data, email_contact: 'rival@example.test', whatsapp: '08129876543', unclaimed_id: 'listing-1' }, true, rival as never));
    assert.equal(rivalSubmit.body.status, 'pending');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'rival'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE status = 'pending'").get().n, 1);

    const rivalVersion = (await selected(db, "claim", (await getPendingClaims(db as never)).pending[0])).version as string;
    sqlite.prepare("UPDATE franchises SET status = 'suspended' WHERE id = 'listing-1'").run();
    const stale = await response(handleReviewClaim(db as never, admin as never, { claim_id: rivalSubmit.body.claim_id as string, decision: 'approve', notes: 'Verified independent channel', expected_version: rivalVersion }));
    assert.equal(stale.code, 409);
    assert.equal(sqlite.prepare("SELECT status FROM franchise_claims WHERE id = ?").get(rivalSubmit.body.claim_id).status, 'pending');
    sqlite.prepare("UPDATE franchises SET status = 'unclaimed' WHERE id = 'listing-1'").run();

    const freshVersion = (await selected(db, "claim", (await getPendingClaims(db as never)).pending[0])).version as string;
    const approved = await response(handleReviewClaim(db as never, admin as never, { claim_id: rivalSubmit.body.claim_id as string, decision: 'approve', notes: 'Verified independent channel', expected_version: freshVersion }));
    assert.equal(approved.body.status, 'approved');
    assert.equal(sqlite.prepare("SELECT owner_user_id, status, source_sheet FROM franchises WHERE id = 'listing-1'").get().owner_user_id, 'rival');
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'listing-1'").get().status, 'free');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests").get().n, 1);
    assert.equal((await response(handleReviewClaim(db as never, admin as never, { claim_id: rivalSubmit.body.claim_id as string, decision: 'approve', notes: 'Again', expected_version: freshVersion }))).code, 409);
    console.log('claim submission/review transitions passed against the real schema');
  } finally {
    sqlite.close();
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
