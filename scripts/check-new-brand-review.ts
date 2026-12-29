import assert from "node:assert/strict";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { handleReviewBrandSubmission, handleUpdatePublication } from "../functions/_dashboard-actions.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { getPendingBrandSubmissions } from "../functions/_dashboard-queries.js";
// @ts-expect-error -- plain JavaScript module without declarations
import { loadReviewDetail } from "../functions/_dashboard-review-detail.js";
// Lists carry summaries. A decision uses the selected record's detail and version, as the dashboard does.
const selected = async (db: unknown, kind: string, row: any): Promise<any> =>
  (await loadReviewDetail(db as never, { kind, id: row.id, version: row.version })).detail;
// @ts-ignore Node ESM helper without generated declarations.
import { makeD1, createTestDb, seedUser } from "./db-fixtures.ts";

async function response(promise: Promise<Response>) {
  const result = await promise;
  return { code: result.status, body: await result.json() as Record<string, unknown> };
}

async function main() {
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    const admin = seedUser(sqlite, "admin-1", ["admin"]);
    const staff = seedUser(sqlite, "staff-1", ["staff"]);
    const applicant = seedUser(sqlite, "applicant-1", ["franchisor"]);
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, whatsapp, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-1', 'PT Sample', 'Person', 'applicant-1@example.invalid', '628123456789', 'NIB1', 'registered', 'HAKI1')").run();
    sqlite.prepare("INSERT INTO franchises (id, franchisor_profile_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('listing-1', 'profile-1', 'Sample Brand', 'sample-brand', 'pending_review', 'free', 'FRANCHISOR', 'site_franchisee_id')").run();
    sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('publication-1', 'listing-1', 'site_franchisee_id', 'sample-brand', 'draft')").run();
    sqlite.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES ('review-1', 'listing-1', 'applicant-1', 'pending')").run();

    const queue = await getPendingBrandSubmissions(db as never);
    assert.equal(queue.pending.length, 1);
    assert.equal(queue.summary.pending_count, 1);
    assert.equal(typeof queue.pending[0].version, "string");
    // Part 4, P1-03: the packed applicant profile is unpacked for the detail and never travels with the list.
    const listed = JSON.stringify(queue);
    assert.ok(!listed.includes("applicant_profile_json") && !listed.includes("NIB1") && !listed.includes("628123456789"), listed);
    const detail = await selected(db, "brand", queue.pending[0]);
    assert.ok(JSON.stringify(detail).includes("NIB1") && JSON.stringify(detail).includes("628123456789"), JSON.stringify(detail));
    assert.ok(!JSON.stringify(detail).includes("applicant_profile_json"));
    // A profile that is not the applicant's is reported as a mismatch, without its values.
    sqlite.prepare("UPDATE franchisor_profiles SET user_id = 'staff-1' WHERE id = 'profile-1'").run();
    const foreign: any = await getPendingBrandSubmissions(db as never);
    const exception = foreign.exceptions.items.find((item: any) => (item.review_id || item.id) === "review-1");
    assert.equal(exception?.reason, "profile_mismatch", JSON.stringify(foreign.exceptions));
    assert.ok(!JSON.stringify(foreign).includes("NIB1") && !JSON.stringify(foreign).includes("628123456789"), JSON.stringify(foreign));
    sqlite.prepare("UPDATE franchisor_profiles SET user_id = 'applicant-1' WHERE id = 'profile-1'").run();
    const version = (await selected(db, "brand", (await getPendingBrandSubmissions(db as never)).pending[0])).version as string;

    await assert.rejects(() => handleReviewBrandSubmission(db as never, staff as never, { review_id: "review-1", decision: "approve", notes: "claim", expected_version: version }));
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-1", decision: "approve", notes: "", expected_version: version }))).code, 400);
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-1", decision: "approve", notes: "ok", expected_version: "rv1_wrong" }))).body.error, "BRAND_REVIEW_STALE");
    assert.equal((await response(handleUpdatePublication(db as never, admin as never, { franchise_id: "listing-1", site_id: "site_franchisee_id", publication_status: "published" }))).body.error, "BRAND_REVIEW_REQUIRED");
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-1'").get().status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events").get().n, 0);

    // A hidden draft can still be safely rejected, but cannot be approved.
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'publication-1'").run();
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-1", decision: "approve", notes: "ok", expected_version: version }))).body.error, "BRAND_REVIEW_STALE");
    const hiddenQueue = await getPendingBrandSubmissions(db as never);
    const hiddenVersion = (await selected(db, "brand", hiddenQueue.pending[0])).version as string;
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-1", decision: "approve", notes: "ok", expected_version: hiddenVersion }))).body.error, "BRAND_REVIEW_CONFLICT");
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-1", decision: "reject", notes: "No independent proof", expected_version: hiddenVersion }))).body.status, "rejected");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'listing-1'").get().status, "archived");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = 'listing-1'").get().owner_user_id, null);
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'publication-1'").get().publication_status, "hidden");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests").get().n, 0);
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-1", decision: "approve", notes: "Late evidence", expected_version: hiddenVersion }))).code, 409);

    // Fresh submission for a successful approval.
    sqlite.prepare("INSERT INTO franchises (id, franchisor_profile_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('listing-2', 'profile-1', 'Second Brand', 'second-brand', 'pending_review', 'free', 'FRANCHISOR', 'site_franchisee_id')").run();
    sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('publication-2', 'listing-2', 'site_franchisee_id', 'second-brand', 'draft')").run();
    sqlite.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES ('review-2', 'listing-2', 'applicant-1', 'pending')").run();
    sqlite.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('attempt-2', 'applicant-1', 'profile-1', 'listing-2', 'PUB2', 'brand', '{}', ?, 'approved')").run("b".repeat(64));
    sqlite.prepare("INSERT INTO listing_declarations (attempt_id, franchise_id, site_id, user_id, authority, truth, wording_version) VALUES ('attempt-2', 'listing-2', 'site_franchisee_id', 'applicant-1', 1, 1, 'id-2026-12-26-v1')").run();
    const second = await selected(db, "brand", (await getPendingBrandSubmissions(db as never)).pending.find((row: any) => row.id === "review-2"));
    const approved = await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-2", decision: "approve", notes: "Verified on brand-controlled channel", expected_version: second.version }));
    assert.equal(approved.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT owner_user_id, status FROM franchises WHERE id = 'listing-2'").get().owner_user_id, "applicant-1");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'listing-2'").get().status, "free");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'publication-2'").get().publication_status, "published");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE site_id = 'site_franchisee_id' AND franchise_id = 'listing-2' AND status = 'pending'").get().n, 1);
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-2", decision: "reject", notes: "Try reversing", expected_version: second.version }))).code, 409);
    console.log("new-brand admin review transitions passed against the real schema");
  } finally {
    sqlite.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
