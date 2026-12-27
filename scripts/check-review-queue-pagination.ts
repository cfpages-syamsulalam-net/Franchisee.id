import assert from "node:assert/strict";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { getPendingBrandSubmissions, getPendingClaims } from "../functions/_dashboard-queries.js";
// @ts-ignore Node ESM helper without generated declarations.
import { makeD1, createTestDb, seedUser } from "./db-fixtures.ts";

async function main() {
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    const admin = seedUser(sqlite, "admin-1", ["admin"]);
    const applicant = seedUser(sqlite, "applicant-1", ["franchisor"]);
    assert(admin && applicant);
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name) VALUES ('profile-1', 'applicant-1', 'PT Uji')").run();
    const insertFranchise = sqlite.prepare("INSERT INTO franchises (id, franchisor_profile_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES (?, 'profile-1', ?, ?, 'pending_review', 'free', 'FRANCHISOR', 'site_franchisee_id')");
    const insertReview = sqlite.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status, created_at, updated_at) VALUES (?, ?, 'applicant-1', 'pending', '2026-12-01 00:00:00', '2026-12-01 00:00:00')");
    for (let index = 0; index < 251; index += 1) {
      const suffix = String(index).padStart(3, "0");
      insertFranchise.run(`f-${suffix}`, `Queue Brand ${suffix}`, `queue-brand-${suffix}`);
      insertReview.run(`r-${suffix}`, `f-${suffix}`);
    }
    // A decided application belongs to history, never to the pending page.
    sqlite.prepare("INSERT INTO franchises (id, franchisor_profile_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('f-hist', 'profile-1', 'History Brand', 'history-brand', 'pending_review', 'free', 'FRANCHISOR', 'site_franchisee_id')").run();
    sqlite.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES ('r-hist', 'f-hist', 'applicant-1', 'pending')").run();
    sqlite.prepare("UPDATE franchise_submission_reviews SET status = 'rejected', review_notes = 'No proof', reviewed_by_user_id = 'admin-1', reviewed_at = '2026-12-02 00:00:00', decision_token = 'hist_token' WHERE id = 'r-hist'").run();
    sqlite.prepare("UPDATE franchises SET status = 'archived' WHERE id = 'f-hist'").run();

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let firstSummary: { pending_count: number; oldest_pending_at: string | null; oldest_age_minutes: number | null } | null = null;
    do {
      const page: {
        summary: { pending_count: number; oldest_pending_at: string | null; oldest_age_minutes: number | null };
        pending: Array<{ id: string }>;
        history: Array<{ id: string }>;
        next_cursor: string | null;
      } = await getPendingBrandSubmissions(db as never, { cursor });
      pages += 1;
      if (!firstSummary) firstSummary = page.summary;
      for (const row of page.pending) seen.push(row.id);
      cursor = page.next_cursor;
    } while (cursor && pages < 10);
    assert.equal(pages, 6, "251 applications page by 50 oldest-first");
    assert.equal(seen.length, 251);
    assert.equal(new Set(seen).size, 251, "every pending application appears exactly once");
    assert.equal(seen[0], "r-000", "oldest application is reachable on the first page");
    assert.equal(seen[250], "r-250");
    assert.deepEqual([...seen].sort(), seen, "tied timestamps stay ordered by id");
    assert.equal(firstSummary.pending_count, 251);
    assert.notEqual(firstSummary.oldest_age_minutes, null);
    const history = await getPendingBrandSubmissions(db as never, { cursor: null });
    assert.equal(history.history.some((row: any) => row.id === "r-hist"), true);
    assert.equal(history.pending.some((row: any) => row.id === "r-hist"), false);

    // Claims: 26 pending rows must all be reachable through the cursor window.
    const insertClaimFranchise = sqlite.prepare("INSERT INTO franchise_claims (id, franchise_id, claimant_user_id, franchisor_profile_id, source_site_id, status, created_at, updated_at) VALUES (?, ?, 'applicant-1', 'profile-1', 'site_franchisee_id', 'pending', '2026-12-01 00:00:00', '2026-12-01 00:00:00')");
    const insertClaimTarget = sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES (?, ?, ?, 'unclaimed', 'unclaimed', 'UNCLAIMED', 'site_franchisee_id')");
    for (let index = 0; index < 26; index += 1) {
      const suffix = String(index).padStart(3, "0");
      insertClaimTarget.run(`claim-target-${suffix}`, `Claim Target ${suffix}`, `claim-target-${suffix}`);
      insertClaimFranchise.run(`c-${suffix}`, `claim-target-${suffix}`);
    }
    const claimSeen: string[] = [];
    let claimCursor: string | null = null;
    let claimPages = 0;
    let claimSummary: { pending_count: number; oldest_pending_at: string | null; oldest_age_minutes: number | null } | null = null;
    do {
      const page: {
        summary: { pending_count: number; oldest_pending_at: string | null; oldest_age_minutes: number | null };
        pending: Array<{ id: string }>;
        history: Array<{ id: string }>;
        next_cursor: string | null;
      } = await getPendingClaims(db as never, { cursor: claimCursor });
      claimPages += 1;
      if (!claimSummary) claimSummary = page.summary;
      for (const row of page.pending) claimSeen.push(row.id);
      claimCursor = page.next_cursor;
    } while (claimCursor && claimPages < 5);
    assert.equal(claimPages, 2, "26 claims page by 25");
    assert.equal(claimSeen.length, 26);
    assert.equal(new Set(claimSeen).size, 26);
    assert.deepEqual([...claimSeen].sort(), claimSeen);
    assert.equal(claimSummary.pending_count, 26);
    console.log("review queue pagination passed: 251 tied applications and 26 claims reachable oldest-first");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
