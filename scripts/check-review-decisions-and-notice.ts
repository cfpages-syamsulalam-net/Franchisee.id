import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { handleFranchisorSubmit } from "../functions/_form-submit-franchisor.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import {
  handleClearTrademarkProof,
  handleRequestTrademarkProof,
  handleReviewBrandSubmission,
  handleReviewClaim,
  handleReviewEditSuggestion,
  handleUpdatePublication,
} from "../functions/_dashboard-actions.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { getEditSuggestions, getPendingBrandSubmissions, getPendingClaims } from "../functions/_dashboard-queries.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { loadProfileData } from "../functions/_profile-read-model.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { queueOwnerReview } from "../functions/_profile-owner-review.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { brandReviewVersion, editReviewVersion } from "../functions/_review-guards.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { onRequestGet } from "../functions/get-franchises.js";
// @ts-ignore Node ESM helper without generated declarations.
import { makeD1, createTestDb, seedUser } from "./db-fixtures.ts";

async function response(promise: Promise<Response>) {
  const result = await promise;
  return { code: result.status, body: await result.json() as Record<string, any> };
}

function profileHelpers() {
  return {
    attr: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    escapeHtml: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
  };
}

function renderApplicantPanel(profileData: Record<string, any>) {
  const window: Record<string, any> = {};
  runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), { window });
  const renderer = window.FranchiseProfileApplicant.createRenderer({ data: profileData }, profileHelpers());
  return renderer.noticesPanel();
}

const baseSubmission = {
  form_type: "FRANCHISOR",
  brand_name: "Kopi Uji",
  company_name: "PT Uji",
  pic_name: "PIC Uji",
  email_contact: "kopi@example.test",
  whatsapp: "081234500001",
  country_code: "+62",
  category: "Makanan",
  short_desc: "Deskripsi singkat",
  full_desc: "Deskripsi lengkap",
  pkg_name_1: "Paket Standard",
  pkg_price_1: "10000000",
};

async function main() {
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    const admin = seedUser(sqlite, "admin-1", ["admin"]);
    const staff = seedUser(sqlite, "staff-1", ["staff"]);
    const applicantA = seedUser(sqlite, "applicant-a", ["franchisor"]);
    const applicantB = seedUser(sqlite, "applicant-b", ["franchisor"]);
    const applicantC = seedUser(sqlite, "applicant-c", ["franchisor"]);
    const applicantD = seedUser(sqlite, "applicant-d", ["franchisor"]);

    // --- B21: submission, idempotent replay and collisions ---
    const first = await response(handleFranchisorSubmit(db as never, { ...baseSubmission }, false, applicantA as never));
    assert.equal(first.body.status, "pending");
    assert.ok(first.body.attempt_id);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_submission_reviews").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_site_publications WHERE publication_status = 'draft'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_submission_attempts WHERE status = 'pending'").get().n, 1);
    assert.ok(sqlite.prepare("SELECT payload_json FROM franchisor_submission_attempts").get().payload_json.includes("Kopi Uji"));

    const replay = await response(handleFranchisorSubmit(db as never, { ...baseSubmission }, false, applicantA as never));
    assert.equal(replay.body.status, "pending");
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.attempt_id, first.body.attempt_id);
    assert.equal(replay.body.franchise_id, first.body.franchise_id);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchises").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_submission_reviews").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-a'").get().n, 1);

    const sameName = await response(handleFranchisorSubmit(db as never, { ...baseSubmission, email_contact: "other@example.test", whatsapp: "081234500099" }, false, applicantB as never));
    assert.equal(sameName.body.error, "BRAND_ALREADY_LISTED");
    const sameContact = await response(handleFranchisorSubmit(db as never, { ...baseSubmission, brand_name: "Brand Lain" }, false, applicantB as never));
    assert.equal(sameContact.body.error, "DUPLICATE_ENTRY");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-b'").get().n, 0);

    // --- B22: pending draft is not owned, history and receipt are actor-only ---
    const pendingProfile = await loadProfileData(db as never, applicantA as never);
    assert.equal(pendingProfile.completion.franchisor, false, "pending draft must not count as a complete franchisor profile");
    assert.equal(pendingProfile.owned_franchises.length, 0, "pending draft must not count as an owned listing");
    assert.equal(pendingProfile.application_history.length, 1);
    assert.equal(pendingProfile.application_history[0].status, "pending");
    assert.equal(pendingProfile.application_history[0].status_label, "Diterima, menunggu verifikasi");
    assert.ok(pendingProfile.application_history[0].receipt);
    assert.equal(pendingProfile.application_history[0].correction_url, null);
    assert.deepEqual(pendingProfile.applicant_notices, []);

    const queue = await getPendingBrandSubmissions(db as never);
    assert.equal(queue.summary.pending_count, 1);
    assert.equal(queue.pending.length, 1);
    const pendingVersion = queue.pending[0].version as string;
    assert.ok(queue.summary.oldest_age_minutes !== null);

    // --- Owner requirement: persistent trademark-proof notice ---
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, expected_version: "rv1_wrong" }))).code, 409);
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, notice: "x".repeat(2001), expected_version: pendingVersion }))).code, 400);
    const markerNotice = "Untuk memverifikasi kepemilikan merek Anda, kami memerlukan bukti hubungan dengan pemilik merek: surat lisensi atau surat kuasa. Tanda khusus NOTICE-MARKER-ONLY-123.";
    const setNotice = await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, notice: markerNotice, expected_version: pendingVersion }));
    assert.equal(setNotice.body.success, true);
    const profileAfterNotice = await loadProfileData(db as never, applicantA as never);
    const repeatedNotice = await loadProfileData(db as never, applicantA as never);
    assert.equal(profileAfterNotice.applicant_notices.length, 1);
    assert.equal(repeatedNotice.applicant_notices.length, 1, "notice stays on every visit");
    assert.equal(profileAfterNotice.applicant_notices[0].message, markerNotice);
    assert.equal(profileAfterNotice.applicant_notices[0].link.href, "/profil/#bukti-merek");
    assert.ok(profileAfterNotice.applicant_notices[0].missing.includes("merek"));
    assert.ok(profileAfterNotice.applicant_notices[0].contact_channel.includes("email@franchisee.id"));
    const otherProfile = await loadProfileData(db as never, applicantB as never);
    const staffProfile = await loadProfileData(db as never, staff as never);
    assert.equal(otherProfile.applicant_notices.length, 0, "another user must not read the notice");
    assert.equal(staffProfile.applicant_notices.length, 0, "staff must not read the notice");
    assert(!JSON.stringify(otherProfile).includes("NOTICE-MARKER-ONLY-123"));
    assert(!JSON.stringify(staffProfile).includes("NOTICE-MARKER-ONLY-123"));
    const publicResponse = await onRequestGet({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: db } } as never);
    const publicText = await publicResponse.text();
    assert(!publicText.includes("NOTICE-MARKER-ONLY-123"), "notice must never appear in public JSON");

    const panelHtml = renderApplicantPanel(profileAfterNotice as never);
    assert.match(panelHtml, /id="bukti-merek"/, "profile notice target section must exist");
    assert.match(panelHtml, /href="\/profil\/#bukti-merek"/, "notice must link directly to the fixing section");
    assert.match(panelHtml, /NOTICE-MARKER-ONLY-123/);
    assert.match(readFileSync("src/pages/profil/index.astro", "utf8"), /profile-applicant\.js/);
    assert.match(readFileSync("js/profile-page.js", "utf8"), /applicantNoticesPanel\(\)/);
    const harmfulProfile = JSON.parse(JSON.stringify(profileAfterNotice));
    harmfulProfile.applicant_notices[0].message = "Untuk menayangkan listing: <img src=x onerror=alert(1)>";
    const harmfulHtml = renderApplicantPanel(harmfulProfile);
    assert(!/<img src=x onerror=alert\(1\)>/.test(harmfulHtml));
    assert.match(harmfulHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

    // Clear notice with a fresh version.
    const queueAfterNotice = await getPendingBrandSubmissions(db as never);
    const noticeVersion = queueAfterNotice.pending[0].version as string;
    const cleared = await response(handleClearTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, expected_version: noticeVersion }));
    assert.equal(cleared.body.success, true);
    assert.equal((await loadProfileData(db as never, applicantA as never)).applicant_notices.length, 0);

    // Set again, then approve: approval clears the notice and assigns ownership/publication in one batch.
    const queueAgain = await getPendingBrandSubmissions(db as never);
    const noticeVersion2 = queueAgain.pending[0].version as string;
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, notice: markerNotice, expected_version: noticeVersion2 }))).body.success, true);
    const queueBeforeApprove = await getPendingBrandSubmissions(db as never);
    const approveVersion = queueBeforeApprove.pending[0].version as string;
    const approved = await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: first.body.review_id, decision: "approve", notes: "Verified on brand-controlled channel", expected_version: approveVersion }));
    assert.equal(approved.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT owner_user_id, status FROM franchises WHERE id = ?").get(first.body.franchise_id).owner_user_id, "applicant-a");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = ?").get(first.body.franchise_id).publication_status, "published");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ? AND status = 'pending'").get(first.body.franchise_id).n, 1);
    assert.equal(sqlite.prepare("SELECT status FROM franchisor_submission_attempts WHERE id = ?").get(first.body.attempt_id).status, "approved");
    assert.equal(sqlite.prepare("SELECT trademark_notice FROM franchise_submission_reviews WHERE id = ?").get(first.body.review_id).trademark_notice, null);
    assert.equal((await loadProfileData(db as never, applicantA as never)).applicant_notices.length, 0, "approval removes the notice");
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, notice: markerNotice, expected_version: approveVersion }))).code, 409);
    assert.equal((await response(handleClearTrademarkProof(db as never, admin as never, { review_id: first.body.review_id, expected_version: approveVersion }))).code, 409);

    // Approved listing appears as owned, and delivery is not claimed before a deployed receipt.
    const approvedProfile = await loadProfileData(db as never, applicantA as never);
    assert.equal(approvedProfile.completion.franchisor, true);
    assert.equal(approvedProfile.owned_franchises.length, 1);
    assert.equal(approvedProfile.application_history[0].status, "approved");
    assert.equal(approvedProfile.application_history[0].delivery_state, "delivery_unresolved");
    assert.equal(approvedProfile.application_history[0].per_site_delivery[0].verified, false);
    assert.equal(approvedProfile.application_history[0].per_site_delivery[0].public_url, null);
    assert.equal(approvedProfile.application_history[0].status_label, "Disetujui, menunggu penerbitan");
    sqlite.prepare("UPDATE site_rebuild_requests SET metadata = json_set(COALESCE(metadata, '{}'), '$.publish_receipt_digest', ?) WHERE franchise_id = ?").run("a".repeat(64), first.body.franchise_id);
    const noReceiptProfile = await loadProfileData(db as never, applicantA as never);
    assert.equal(noReceiptProfile.application_history[0].delivery_state, "delivery_unresolved", "deployed without a receipt digest is not verified");
    sqlite.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = '2026-12-26T10:00:00.000Z' WHERE franchise_id = ?").run(first.body.franchise_id);
    const verifiedProfile = await loadProfileData(db as never, applicantA as never);
    assert.equal(verifiedProfile.application_history[0].delivery_state, "verified");
    assert.equal(verifiedProfile.application_history[0].status_label, "Sudah tayang");
    assert.equal(verifiedProfile.application_history[0].per_site_delivery[0].verified, true);
    assert.match(verifiedProfile.application_history[0].per_site_delivery[0].public_url, /\/peluang-usaha\/kopi-uji/);
    // F5: a newer open rebuild with the same second timestamp must override an older deployed row regardless of id order.
    sqlite.prepare("UPDATE site_rebuild_requests SET id = 'rebuild_z', created_at = '2026-12-26 10:00:00', updated_at = '2026-12-26 10:00:00' WHERE franchise_id = ?").run(first.body.franchise_id);
    sqlite.prepare("INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, created_at, updated_at) VALUES ('rebuild_a', 'site_franchisee_id', ?, 'owner_listing_update', 'pending', '2026-12-26 10:00:00', '2026-12-26 10:00:00')").run(first.body.franchise_id);
    const pendingOverrides = await loadProfileData(db as never, applicantA as never);
    assert.equal(pendingOverrides.application_history[0].delivery_state, "delivery_unresolved");
    assert.equal(pendingOverrides.application_history[0].status_label, "Disetujui, menunggu penerbitan");
    assert.equal(pendingOverrides.application_history[0].per_site_delivery[0].delivery_status, "pending");
    assert.equal(pendingOverrides.application_history[0].per_site_delivery[0].verified, false);
    sqlite.prepare("DELETE FROM site_rebuild_requests WHERE id = 'rebuild_a'").run();

    // --- B21: rejected applicant can correct; prior decision intact; profile reused ---
    const rejectedSubmit = await response(handleFranchisorSubmit(db as never, {
      ...baseSubmission, brand_name: "Brand Ditolak", email_contact: "b@example.test", whatsapp: "081234500002",
    }, false, applicantB as never));
    assert.equal(rejectedSubmit.body.status, "pending");
    const bQueue = await getPendingBrandSubmissions(db as never);
    const bPending = bQueue.pending.find((row: any) => row.id === rejectedSubmit.body.review_id);
    // Generic publication changes are refused while the application is unresolved.
    assert.equal((await response(handleUpdatePublication(db as never, admin as never, { franchise_id: rejectedSubmit.body.franchise_id, site_id: "site_franchisee_id", publication_status: "hidden" }))).body.error, "BRAND_REVIEW_REQUIRED");
    // Setting then rejecting clears the notice.
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: rejectedSubmit.body.review_id, notice: markerNotice, expected_version: bPending.version }))).body.success, true);
    const bQueue2 = await getPendingBrandSubmissions(db as never);
    const bPending2 = bQueue2.pending.find((row: any) => row.id === rejectedSubmit.body.review_id);
    const rejected = await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: rejectedSubmit.body.review_id, decision: "reject", notes: "No independent proof", expected_version: bPending2.version }));
    assert.equal(rejected.body.status, "rejected");
    const bAfterReject = await loadProfileData(db as never, applicantB as never);
    assert.equal(bAfterReject.applicant_notices.length, 0);
    assert.equal(bAfterReject.completion.franchisor, false);
    assert.equal(bAfterReject.application_history[0].status, "rejected");
    assert.match(bAfterReject.application_history[0].correction_url, /role=franchisor/);
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: rejectedSubmit.body.review_id, decision: "approve", notes: "late", expected_version: bPending2.version }))).code, 409);

    const corrected = await response(handleFranchisorSubmit(db as never, {
      ...baseSubmission, brand_name: "Brand Ditolak", email_contact: "b@example.test", whatsapp: "081234500002",
    }, false, applicantB as never));
    assert.equal(corrected.body.status, "pending");
    assert.notEqual(corrected.body.franchise_id, rejectedSubmit.body.franchise_id);
    assert.notEqual(corrected.body.review_id, rejectedSubmit.body.review_id);
    assert.notEqual(corrected.body.attempt_id, rejectedSubmit.body.attempt_id);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-b'").get().n, 1, "profile is reused on resubmission");
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = ?").get(rejectedSubmit.body.review_id).status, "rejected");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_submission_attempts WHERE user_id = 'applicant-b'").get().n, 2);

    // --- B14: stale evidence/hidden draft race leaves zero additional effects ---
    const cQueue = await getPendingBrandSubmissions(db as never);
    const correctedPending = cQueue.pending.find((row: any) => row.id === corrected.body.review_id);
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE franchise_id = ?").run(corrected.body.franchise_id);
    const staleApprove = await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: corrected.body.review_id, decision: "approve", notes: "Verified", expected_version: correctedPending.version }));
    assert.equal(staleApprove.code, 409);
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = ?").get(corrected.body.review_id).status, "pending");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = ?").get(corrected.body.franchise_id).status, "pending_review");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ?").get(corrected.body.franchise_id).n, 0);
    const cQueueHidden = await getPendingBrandSubmissions(db as never);
    const hiddenPending = cQueueHidden.pending.find((row: any) => row.id === corrected.body.review_id);
    const rejectHidden = await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: corrected.body.review_id, decision: "reject", notes: "Hidden draft rejected safely", expected_version: hiddenPending.version }));
    assert.equal(rejectHidden.body.status, "rejected");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = ?").get(corrected.body.franchise_id).publication_status, "hidden");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = ?").get(corrected.body.franchise_id).owner_user_id, null);

    // --- B21: claim race leaves no orphan profile ---
    sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id) VALUES ('f-claim', 'Klaim Uji', 'klaim-uji', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-claim')").run();
    sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-claim', 'f-claim', 'site_franchisee_id', 'klaim-uji', 'published')").run();
    const claimData = { form_type: "claim", unclaimed_id: "legacy-claim", brand_name: "Klaim Uji", email_contact: "c@example.test", whatsapp: "081234500003", company_name: "PT C", pic_name: "C" };
    const cClaim = await response(handleFranchisorSubmit(db as never, claimData, true, applicantC as never));
    assert.equal(cClaim.body.status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-c'").get().n, 1);
    const dBlocked = await response(handleFranchisorSubmit(db as never, { ...claimData, email_contact: "d@example.test", whatsapp: "081234500004" }, true, applicantD as never));
    assert.equal(dBlocked.code, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-d'").get().n, 0);

    // Simulate the rival arriving after the precheck: the claim trigger aborts the whole batch.
    const racingDb = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.includes("SELECT id FROM franchise_claims WHERE franchise_id = ? AND status = 'pending' LIMIT 1")) {
          return {
            bind() { return { first: async () => null }; },
          };
        }
        return statement;
      },
      batch: db.batch,
    };
    const race = await response(handleFranchisorSubmit(racingDb as never, { ...claimData, email_contact: "d@example.test", whatsapp: "081234500004" }, true, applicantD as never));
    assert.equal(race.code, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-d'").get().n, 0, "losing claim must not leave an orphan profile");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE franchise_id = 'f-claim' AND status = 'pending'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_submission_attempts WHERE user_id = 'applicant-d'").get().n, 0);

    // Claim notes/evidence stay private in profile data.
    const cProfile = await loadProfileData(db as never, applicantC as never);
    assert.equal(cProfile.claims.length, 1);
    assert.equal("evidence_text" in cProfile.claims[0], false);
    assert.equal("review_notes" in cProfile.claims[0], false);

    const claimQueue = await getPendingClaims(db as never);
    assert.equal(claimQueue.pending.length, 1);
    const claimVersion = claimQueue.pending[0].version as string;
    sqlite.prepare("UPDATE franchises SET status = 'suspended' WHERE id = 'f-claim'").run();
    assert.equal((await response(handleReviewClaim(db as never, admin as never, { claim_id: cClaim.body.claim_id, decision: "approve", notes: "Independent proof", expected_version: claimVersion }))).code, 409);
    assert.equal(sqlite.prepare("SELECT status FROM franchise_claims WHERE id = ?").get(cClaim.body.claim_id).status, "pending");
    sqlite.prepare("UPDATE franchises SET status = 'unclaimed' WHERE id = 'f-claim'").run();
    const freshClaimVersion = (await getPendingClaims(db as never)).pending[0].version as string;
    const approvedClaim = await response(handleReviewClaim(db as never, admin as never, { claim_id: cClaim.body.claim_id, decision: "approve", notes: "Independent proof", expected_version: freshClaimVersion }));
    assert.equal(approvedClaim.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = 'f-claim'").get().owner_user_id, "applicant-c");

    // --- B14: edit review staleness and guarded apply ---
    const listing = sqlite.prepare("SELECT id, owner_user_id, phone, franchisor_profile_id FROM franchises WHERE id = ?").get(first.body.franchise_id);
    sqlite.prepare("UPDATE franchises SET phone = '081200000001' WHERE id = ?").run(listing.id);
    const queued = await queueOwnerReview(db as never, applicantA as never, listing.id, { phone: "081299990000" }, { phone: "081200000001" }, "json_diff");
    assert.equal(queued.pending, true);
    const suggestions = await getEditSuggestions(db as never, true);
    const row = suggestions.pending.find((item: any) => item.id === queued.suggestion_id);
    assert.ok(row.version);
    sqlite.prepare("UPDATE franchises SET phone = '081277770000' WHERE id = ?").run(listing.id);
    assert.equal((await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: row.id, decision: "approve", notes: "Owner verified", approved_fields: ["phone"], expected_version: row.version }))).code, 409);
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(listing.id).phone, "081277770000");
    assert.equal(sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(row.id).status, "pending");
    sqlite.prepare("UPDATE franchises SET phone = '081200000001' WHERE id = ?").run(listing.id);
    const refreshed = (await getEditSuggestions(db as never, true)).pending.find((item: any) => item.id === queued.suggestion_id);
    const applied = await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: row.id, decision: "approve", notes: "Owner verified", approved_fields: ["phone"], expected_version: refreshed.version }));
    assert.equal(applied.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(listing.id).phone, "081299990000");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?").get(row.id).n, 1);
    assert.equal((await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: row.id, decision: "approve", notes: "Again", approved_fields: ["phone"], expected_version: refreshed.version }))).code, 409);

    // Profile-field review uses the same guarded decision token path.
    const profileRow = sqlite.prepare("SELECT id, whatsapp FROM franchisor_profiles WHERE user_id = 'applicant-a'").get();
    const profileQueued = await queueOwnerReview(db as never, applicantA as never, listing.id, { profile_whatsapp: "081288880000" }, { profile_whatsapp: profileRow.whatsapp }, "franchisor_profile");
    assert.equal(profileQueued.pending, true);
    const profileSuggestion = (await getEditSuggestions(db as never, true)).pending.find((item: any) => item.id === profileQueued.suggestion_id);
    const profileApplied = await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: profileSuggestion.id, decision: "approve", notes: "Owner contact verified", expected_version: profileSuggestion.version }));
    assert.equal(profileApplied.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM franchisor_profiles WHERE id = ?").get(profileRow.id).whatsapp, "081288880000");

    // --- B22: leads belong only to owned/approved listings ---
    sqlite.prepare("INSERT INTO franchise_leads (id, franchise_id, franchisee_user_id, source_site_id, name, status) VALUES ('lead-approved', ?, 'applicant-c', 'site_franchisee_id', 'Buyer', 'new')").run(first.body.franchise_id);
    const leadProfile = await loadProfileData(db as never, applicantA as never);
    assert(leadProfile.franchisor_leads.some((lead: any) => lead.id === "lead-approved"));
    const otherLeads = await loadProfileData(db as never, applicantC as never);
    assert.equal(otherLeads.franchisor_leads.some((lead: any) => lead.id === "lead-approved"), false);

    // F1: a same-second trademark notice set after the admin read must block approval over it.
    const raceSubmit = await response(handleFranchisorSubmit(db as never, {
      ...baseSubmission, brand_name: "Race Guard Brand", email_contact: "race@example.test", whatsapp: "081234500010",
    }, false, applicantD as never));
    assert.equal(raceSubmit.body.status, "pending");
    const raceQueue = await getPendingBrandSubmissions(db as never);
    const raceRow = raceQueue.pending.find((item: any) => item.id === raceSubmit.body.review_id);
    const raceUpdatedAt = sqlite.prepare("SELECT updated_at FROM franchise_submission_reviews WHERE id = ?").get(raceSubmit.body.review_id).updated_at;
    sqlite.prepare("UPDATE franchise_submission_reviews SET trademark_notice = ?, trademark_notice_set_at = ?, trademark_notice_set_by = ?, updated_at = ? WHERE id = ?")
      .run("Proof required before publish.", raceUpdatedAt, "admin-2", raceUpdatedAt, raceSubmit.body.review_id);
    const raceDb = {
      prepare(sql: string) {
        if (sql.trim().startsWith("SELECT") && sql.includes("r.trademark_notice") && sql.includes("FROM franchise_submission_reviews r")) {
          return { bind() { return { first: async () => ({ ...raceRow }) }; } };
        }
        return db.prepare(sql);
      },
      batch: db.batch,
    };
    const raced = await response(handleReviewBrandSubmission(raceDb as never, admin as never, {
      review_id: raceSubmit.body.review_id, decision: "approve", notes: "Verified", expected_version: raceRow.version,
    }));
    assert.equal(raced.code, 409);
    assert.equal(sqlite.prepare("SELECT status, trademark_notice FROM franchise_submission_reviews WHERE id = ?").get(raceSubmit.body.review_id).status, "pending");
    assert.equal(sqlite.prepare("SELECT trademark_notice FROM franchise_submission_reviews WHERE id = ?").get(raceSubmit.body.review_id).trademark_notice, "Proof required before publish.");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = ?").get(raceSubmit.body.franchise_id).owner_user_id, null);
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = ?").get(raceSubmit.body.franchise_id).publication_status, "draft");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ?").get(raceSubmit.body.franchise_id).n, 0);

    // F2: concurrent trademark-proof edits/clears with the same updated_at must refuse instead of overwriting.
    const staleNoticeRow = { ...(await getPendingBrandSubmissions(db as never)).pending.find((item: any) => item.id === raceSubmit.body.review_id) };
    const raceUpdatedAt2 = sqlite.prepare("SELECT updated_at FROM franchise_submission_reviews WHERE id = ?").get(raceSubmit.body.review_id).updated_at;
    sqlite.prepare("UPDATE franchise_submission_reviews SET trademark_notice = ?, trademark_notice_set_at = ?, trademark_notice_set_by = ?, updated_at = ? WHERE id = ?")
      .run("Admin 1 notice saved earlier.", raceUpdatedAt2, "admin-2", raceUpdatedAt2, raceSubmit.body.review_id);
    const staleNoticeDb = {
      prepare(sql: string) {
        if (sql.trim().startsWith("SELECT") && sql.includes("r.trademark_notice") && sql.includes("FROM franchise_submission_reviews r")) {
          return { bind() { return { first: async () => ({ ...staleNoticeRow }) }; } };
        }
        return db.prepare(sql);
      },
      batch: db.batch,
    };
    const overwrite = await response(handleRequestTrademarkProof(staleNoticeDb as never, admin as never, {
      review_id: raceSubmit.body.review_id, notice: "Admin 2 overwrote notice silently.", expected_version: staleNoticeRow.version,
    }));
    assert.equal(overwrite.code, 409);
    assert.equal(sqlite.prepare("SELECT trademark_notice FROM franchise_submission_reviews WHERE id = ?").get(raceSubmit.body.review_id).trademark_notice, "Admin 1 notice saved earlier.");
    const clearStale = await response(handleClearTrademarkProof(staleNoticeDb as never, admin as never, {
      review_id: raceSubmit.body.review_id, expected_version: staleNoticeRow.version,
    }));
    assert.equal(clearStale.code, 409);
    assert.equal(sqlite.prepare("SELECT trademark_notice FROM franchise_submission_reviews WHERE id = ?").get(raceSubmit.body.review_id).trademark_notice, "Admin 1 notice saved earlier.");

    // L4: a rejected application's draft publication may still be changed to hidden.
    const rejectedDraftSubmit = await response(handleFranchisorSubmit(db as never, {
      ...baseSubmission, brand_name: "Rejected Draft Brand", email_contact: "rejected@example.test", whatsapp: "081234500011",
    }, false, applicantB as never));
    const rejectedDraftRow = (await getPendingBrandSubmissions(db as never)).pending.find((item: any) => item.id === rejectedDraftSubmit.body.review_id);
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: rejectedDraftSubmit.body.review_id, decision: "reject", notes: "Rejected", expected_version: rejectedDraftRow.version }))).body.status, "rejected");
    const hideRejected = await response(handleUpdatePublication(db as never, admin as never, { franchise_id: rejectedDraftSubmit.body.franchise_id, site_id: "site_franchisee_id", publication_status: "hidden" }));
    assert.equal(hideRejected.code, 200);
    assert.equal(hideRejected.body.publication_status, "hidden");

    // L5: unaliased rows use their updated_at field for versioning.
    assert.notEqual(
      brandReviewVersion({ id: "r", updated_at: "2026-12-26 10:00:00" }),
      brandReviewVersion({ id: "r", updated_at: "2026-12-26 10:00:01" }),
    );
    assert.notEqual(
      editReviewVersion({ id: "s", updated_at: "2026-12-26 10:00:00" }),
      editReviewVersion({ id: "s", updated_at: "2026-12-26 10:00:01" }),
    );

    // L14: a later-suspended approved listing must not report "Sudah tayang".
    sqlite.prepare("UPDATE franchises SET status = 'suspended' WHERE id = ?").run(first.body.franchise_id);
    const suspendedProfile = await loadProfileData(db as never, applicantA as never);
    assert.equal(suspendedProfile.application_history[0].delivery_state, "delivery_unresolved");
    assert.notEqual(suspendedProfile.application_history[0].status_label, "Sudah tayang");
    assert.equal(suspendedProfile.application_history[0].per_site_delivery[0].verified, false);
    assert.equal(suspendedProfile.application_history[0].per_site_delivery[0].public_url, null);
    sqlite.prepare("UPDATE franchises SET status = 'free' WHERE id = ?").run(first.body.franchise_id);

    console.log("review decisions, submission attempts, notice and ownership checks passed");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
