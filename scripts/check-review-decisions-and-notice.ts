import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { handleFranchisorSubmit } from "../functions/_form-submit-franchisor.js";

type DashboardActionHandler = (db: unknown, auth: unknown, data?: Record<string, unknown>) => Promise<Response>;
const dashboardActions = createRequire(__filename)("../functions/_dashboard-actions.js") as {
  handleClearTrademarkProof: DashboardActionHandler;
  handleRequestTrademarkProof: DashboardActionHandler;
  handleReviewBrandSubmission: DashboardActionHandler;
  handleReviewClaim: DashboardActionHandler;
  handleReviewEditSuggestion: DashboardActionHandler;
  handleUpdatePublication: DashboardActionHandler;
};
const {
  handleClearTrademarkProof,
  handleRequestTrademarkProof,
  handleReviewBrandSubmission,
  handleReviewClaim,
  handleReviewEditSuggestion,
  handleUpdatePublication,
} = dashboardActions;
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { getEditSuggestions, getPendingBrandSubmissions, getPendingClaims } from "../functions/_dashboard-queries.js";
// @ts-expect-error -- plain JavaScript module without declarations
import { loadReviewDetail } from "../functions/_dashboard-review-detail.js";
// Lists carry summaries. A decision uses the selected record's detail and version, as the dashboard does.
const selected = async (db: unknown, kind: string, row: any): Promise<any> =>
  (await loadReviewDetail(db as never, { kind, id: row.id, version: row.version })).detail;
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

const CANONICAL_NOTICE = "Penawaran Anda bisa tayang tanpa bukti merek. Bila Anda sendiri pemegang mereknya, unggah sertifikat merek dari DJKI lalu surat yang ditandatangani dengan VIDA atas nama pribadi untuk mendapatkan tanda bahwa nama penanda tangan sesuai dengan nama pemegang merek.";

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
  category: "Makanan & Minuman",
  year_established: 2020,
  haki_status: "registered",
  haki_number: "IDM0001",
  min_capital: "1000000",
  total_investment_value: "10000000",
  pkg_name_1: "Paket Standard",
  pkg_price_1: "10000000",
  short_desc: "Deskripsi singkat",
  full_desc: "Deskripsi lengkap",
  logo_url: "https://example.test/logo.png",
  declare_authority: true,
  declare_truth: true,
  wording_version: "id-2026-12-26-v1",
};

async function seedLegacyPending(sqlite: any, opts: { id: string; franchiseId: string; slug: string; brand: string; applicant: string; profileId: string }) {
  sqlite.prepare("INSERT INTO franchises (id, franchisor_profile_id, brand_name, slug, category, status, verification_tier, source_sheet, source_site_id, year_established, min_investment_idr, total_investment_idr, full_desc, logo_url) VALUES (?, ?, ?, ?, 'Makanan & Minuman', 'pending_review', 'free', 'FRANCHISOR', 'site_franchisee_id', 2020, 1000000, 10000000, 'Deskripsi lengkap', 'https://example.test/logo.png')").run(opts.franchiseId, opts.profileId, opts.brand, opts.slug);
  sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES (?, ?, 'site_franchisee_id', ?, 'draft')").run(`pub-${opts.id}`, opts.franchiseId, opts.slug);
  sqlite.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES (?, ?, ?, 'pending')").run(opts.id, opts.franchiseId, opts.applicant);
}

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
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, whatsapp, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-a', 'PT Sample', 'Person', 'applicant-a@example.invalid', '628123456789', 'NIB1', 'registered', 'HAKI1')").run();
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, whatsapp) VALUES ('profile-b', 'applicant-b', 'PT B', 'Person B', 'applicant-b@example.invalid', '628123456780')").run();

    // --- F2: a complete declared submission publishes by itself ---
    const first = await response(handleFranchisorSubmit(db as never, { ...baseSubmission }, false, applicantA as never));
    assert.equal(first.body.status, "published");
    assert.equal(first.body.delivery_status, "pending");
    assert.ok(first.body.franchise_id && first.body.attempt_id);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_submission_reviews").get().n, 0);
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = ?").get(first.body.franchise_id).status, "free");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = ?").get(first.body.franchise_id).owner_user_id, "applicant-a");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = ?").get(first.body.franchise_id).publication_status, "published");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = ?").get(first.body.franchise_id).n, 1);
    const decl = sqlite.prepare("SELECT * FROM listing_declarations WHERE franchise_id = ?").get(first.body.franchise_id);
    assert.equal(decl.user_id, "applicant-a");
    assert.equal(decl.wording_version, "id-2026-12-26-v1");
    assert.equal(decl.authority, 1);
    assert.equal(decl.truth, 1);
    assert.equal(sqlite.prepare("SELECT status FROM franchisor_submission_attempts WHERE id = ?").get(first.body.attempt_id).status, "approved");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'franchise.self_publish'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ? AND status = 'pending'").get(first.body.franchise_id).n, 1);

    const replay = await response(handleFranchisorSubmit(db as never, { ...baseSubmission }, false, applicantA as never));
    assert.equal(replay.body.status, "published");
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.franchise_id, first.body.franchise_id);
    assert.equal(replay.body.attempt_id, first.body.attempt_id);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchises").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests").get().n, 1);

    const sameName = await response(handleFranchisorSubmit(db as never, { ...baseSubmission, email_contact: "other@example.test", whatsapp: "081234500099" }, false, applicantB as never));
    assert.equal(sameName.body.error, "BRAND_ALREADY_LISTED");
    const sameContact = await response(handleFranchisorSubmit(db as never, { ...baseSubmission, brand_name: "Brand Lain" }, false, applicantB as never));
    assert.equal(sameContact.body.error, "DUPLICATE_ENTRY");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Brand Lain'").get().n, 0);

    const publishedProfile = await loadProfileData(db as never, applicantA as never);
    assert.equal(publishedProfile.completion.franchisor, true);
    assert.equal(publishedProfile.owned_franchises.length, 1);
    assert.equal(publishedProfile.application_history.length, 1);
    assert.equal(publishedProfile.application_history[0].review_id, null, "no invented review id");
    assert.equal(publishedProfile.application_history[0].self_published, true);
    assert.equal(publishedProfile.application_history[0].status_label, "Menunggu penerbitan");
    assert.equal(publishedProfile.application_history[0].delivery_state, "delivery_unresolved");
    sqlite.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = '2026-12-26T10:00:00.000Z', metadata = json_set(COALESCE(metadata, '{}'), '$.publish_receipt_digest', ?) WHERE franchise_id = ?").run("a".repeat(64), first.body.franchise_id);
    const delivered = await loadProfileData(db as never, applicantA as never);
    assert.equal(delivered.application_history[0].status_label, "Sudah tayang");
    assert.equal(delivered.application_history[0].per_site_delivery[0].verified, true);
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE franchise_id = ?").run(first.body.franchise_id);
    const hidden = await loadProfileData(db as never, applicantA as never);
    assert.equal(hidden.application_history[0].status_label, "Tidak ditampilkan");
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE franchise_id = ?").run(first.body.franchise_id);

    // --- F10: canonical applicant guidance is independent of stored text and review state ---
    const marker = "NOTICE-MARKER-ONLY-123";
    const customStored = "Untuk memverifikasi kepemilikan merek Anda, bukti khusus " + marker;
    assert.equal(publishedProfile.applicant_notices.length, 1, "self-published unproved listing carries the guidance");
    assert.equal(publishedProfile.applicant_notices[0].message, CANONICAL_NOTICE);
    assert.equal(publishedProfile.applicant_notices[0].link.href, "/peraturan-waralaba/#data-merek");
    assert.equal(publishedProfile.applicant_notices[0].fix_link.href, `/profil/?tab=summary&listing=${encodeURIComponent(first.body.franchise_id)}#bukti-merek`);

    await seedLegacyPending(sqlite, { id: "review-legacy", franchiseId: "listing-legacy", slug: "legacy-brand", brand: "Legacy Brand", applicant: "applicant-b", profileId: "profile-b" });
    sqlite.prepare("UPDATE franchise_submission_reviews SET trademark_notice = ?, trademark_notice_set_at = CURRENT_TIMESTAMP, trademark_notice_set_by = 'admin-1' WHERE id = 'review-legacy'").run(customStored);

    const queue = await getPendingBrandSubmissions(db as never);
    assert.equal(queue.summary.pending_count, 1);
    assert.equal(queue.pending.length, 1);
    assert.equal(queue.pending[0].has_declaration, 0);
    const pendingVersion = (await selected(db, "brand", queue.pending[0])).version as string;

    const blockedApprove = await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-legacy", decision: "approve", notes: "Manual", expected_version: pendingVersion }));
    assert.equal(blockedApprove.code, 409);
    assert.equal(blockedApprove.body.error, "DECLARATIONS_REQUIRED");
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-legacy'").get().status, "pending");
    assert.equal((await response(handleUpdatePublication(db as never, admin as never, { franchise_id: "listing-legacy", site_id: "site_franchisee_id", publication_status: "published" }))).body.error, "BRAND_REVIEW_REQUIRED");

    const profileB = await loadProfileData(db as never, applicantB as never);
    assert.equal(profileB.applicant_notices.length, 1);
    assert.equal(profileB.applicant_notices[0].message, CANONICAL_NOTICE, "stored blocking text is not shown");
    assert(!JSON.stringify(profileB).includes(marker), "old custom note stays private");
    assert.equal(profileB.application_history[0].status_label, "Menunggu pernyataan pemohon");
    assert.equal(profileB.application_history[0].awaiting_declaration, true);
    const profileC = await loadProfileData(db as never, applicantC as never);
    assert.equal(profileC.applicant_notices.length, 0, "another applicant never sees this notice");
    const staffProfile = await loadProfileData(db as never, staff as never);
    assert.equal(staffProfile.applicant_notices.length, 0, "staff never sees an applicant notice");
    const publicResponse = await onRequestGet({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: db } } as never);
    assert(!(await publicResponse.text()).includes(marker), "private stored note never appears in public JSON");

    // The invitation is shown only while the check is open.
    assert.doesNotMatch(renderApplicantPanel({ ...profileB, brand_proof_auto_enabled: false } as never), /data-applicant-notice|Penawaran Anda bisa tayang tanpa bukti merek/);
    const panelHtml = renderApplicantPanel({ ...profileB, brand_proof_auto_enabled: true } as never);
    assert.match(panelHtml, /id="bukti-merek"/);
    assert.match(panelHtml, /href="\/profil\/\?tab=summary&amp;listing=[^"]+#bukti-merek"/);
    assert.match(panelHtml, /href="\/peraturan-waralaba\/#data-merek"/);
    assert.match(panelHtml, /Penawaran Anda bisa tayang tanpa bukti merek/);
    assert.match(panelHtml, /id="brand-proof-form"/);
    assert.match(panelHtml, /Menunggu pernyataan pemohon|lengkapi|Lengkapi/i);
    assert.match(readFileSync("src/pages/profil/index.astro", "utf8"), /profile-applicant\.js/);
    assert.match(readFileSync("js/profile-page.js", "utf8"), /applicantNoticesPanel\(\)/);
    const harmful = JSON.parse(JSON.stringify({ ...profileB, brand_proof_auto_enabled: true }));
    harmful.applicant_notices[0].message = "Untuk menayangkan listing: <img src=x onerror=alert(1)>";
    const harmfulHtml = renderApplicantPanel(harmful);
    assert(!/<img src=x onerror=alert\(1\)>/.test(harmfulHtml));
    assert.match(harmfulHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

    // Legacy request/clear checks stay separate from the automatic guidance.
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: "review-legacy", notice: "custom prompt text should be ignored", expected_version: "rv1_wrong" }))).code, 409);
    assert.equal((await response(handleRequestTrademarkProof(db as never, admin as never, { review_id: "review-legacy", notice: "custom prompt text should be ignored", expected_version: pendingVersion }))).body.success, true);
    assert.equal(sqlite.prepare("SELECT trademark_notice FROM franchise_submission_reviews WHERE id = 'review-legacy'").get().trademark_notice, CANONICAL_NOTICE, "arbitrary prompt text is not stored");
    assert.equal((await loadProfileData(db as never, applicantB as never)).applicant_notices.length, 1);
    const queueNotice = await getPendingBrandSubmissions(db as never);
    const noticeVersion = (await selected(db, "brand", queueNotice.pending[0])).version as string;
    assert.equal((await response(handleClearTrademarkProof(db as never, admin as never, { review_id: "review-legacy", expected_version: noticeVersion }))).body.success, true);
    assert.equal((await loadProfileData(db as never, applicantB as never)).applicant_notices.length, 1, "automatic guidance stays after clearing the stored note");

    // Hidden draft cannot be approved; rejection still works and keeps the guidance applicable.
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'pub-review-legacy'").run();
    const hiddenQueue = await getPendingBrandSubmissions(db as never);
    const hiddenPending = await selected(db, "brand", hiddenQueue.pending.find((row: any) => row.id === "review-legacy"));
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-legacy", decision: "approve", notes: "ok", expected_version: hiddenPending.version }))).body.error, "BRAND_REVIEW_CONFLICT");
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-legacy", decision: "reject", notes: "No proof", expected_version: hiddenPending.version }))).body.status, "rejected");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'listing-legacy'").get().status, "archived");
    assert.equal((await loadProfileData(db as never, applicantB as never)).applicant_notices.length, 1, "guidance does not depend on review state");

    // --- Claims: race leaves no orphan profile and notes stay private ---
    sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id) VALUES ('f-claim', 'Klaim Uji', 'klaim-uji', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-claim')").run();
    sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-claim', 'f-claim', 'site_franchisee_id', 'klaim-uji', 'published')").run();
    const claimData = { form_type: "claim", unclaimed_id: "legacy-claim", brand_name: "Klaim Uji", email_contact: "c@example.test", whatsapp: "081234500003", company_name: "PT C", pic_name: "C" };
    const cClaim = await response(handleFranchisorSubmit(db as never, claimData, true, applicantC as never));
    assert.equal(cClaim.body.status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-c'").get().n, 1);
    const dBlocked = await response(handleFranchisorSubmit(db as never, { ...claimData, email_contact: "d@example.test", whatsapp: "081234500004" }, true, applicantD as never));
    assert.equal(dBlocked.code, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-d'").get().n, 0);
    const racingDb = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.includes("SELECT id FROM franchise_claims WHERE franchise_id = ? AND status = 'pending' LIMIT 1")) {
          return { bind() { return { first: async () => null }; } };
        }
        return statement;
      },
      batch: db.batch,
    };
    const race = await response(handleFranchisorSubmit(racingDb as never, { ...claimData, email_contact: "d@example.test", whatsapp: "081234500004" }, true, applicantD as never));
    assert.equal(race.code, 409);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-d'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE franchise_id = 'f-claim' AND status = 'pending'").get().n, 1);
    const cProfile = await loadProfileData(db as never, applicantC as never);
    assert.equal(cProfile.claims.length, 1);
    assert.equal("evidence_text" in cProfile.claims[0], false);
    assert.equal("review_notes" in cProfile.claims[0], false);
    const claimQueue = await getPendingClaims(db as never);
    const claimVersion = (await selected(db, "claim", claimQueue.pending[0])).version as string;
    sqlite.prepare("UPDATE franchises SET status = 'suspended' WHERE id = 'f-claim'").run();
    assert.equal((await response(handleReviewClaim(db as never, admin as never, { claim_id: cClaim.body.claim_id, decision: "approve", notes: "Independent proof", expected_version: claimVersion }))).code, 409);
    sqlite.prepare("UPDATE franchises SET status = 'unclaimed' WHERE id = 'f-claim'").run();
    const freshClaimVersion = (await selected(db, "claim", (await getPendingClaims(db as never)).pending[0])).version as string;
    const approvedClaim = await response(handleReviewClaim(db as never, admin as never, { claim_id: cClaim.body.claim_id, decision: "approve", notes: "Independent proof", expected_version: freshClaimVersion }));
    assert.equal(approvedClaim.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = 'f-claim'").get().owner_user_id, "applicant-c");

    // --- Edit review staleness, guarded apply and owner profile review ---
    const listing = sqlite.prepare("SELECT id, owner_user_id, phone, franchisor_profile_id FROM franchises WHERE id = ?").get(first.body.franchise_id);
    sqlite.prepare("UPDATE franchises SET phone = '081200000001' WHERE id = ?").run(listing.id);
    const queued = await queueOwnerReview(db as never, applicantA as never, listing.id, { phone: "081299990000" }, { phone: "081200000001" }, "json_diff");
    assert.equal(queued.pending, true);
    const suggestions = await getEditSuggestions(db as never, true);
    const row = await selected(db, "edit", suggestions.pending.find((item: any) => item.id === queued.suggestion_id));
    assert.ok(row.version);
    sqlite.prepare("UPDATE franchises SET phone = '081277770000' WHERE id = ?").run(listing.id);
    assert.equal((await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: row.id, decision: "approve", notes: "Owner verified", approved_fields: ["phone"], expected_version: row.version }))).code, 409);
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(listing.id).phone, "081277770000");
    sqlite.prepare("UPDATE franchises SET phone = '081200000001' WHERE id = ?").run(listing.id);
    const refreshed = await selected(db, "edit", (await getEditSuggestions(db as never, true)).pending.find((item: any) => item.id === queued.suggestion_id));
    const applied = await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: row.id, decision: "approve", notes: "Owner verified", approved_fields: ["phone"], expected_version: refreshed.version }));
    assert.equal(applied.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(listing.id).phone, "081299990000");
    assert.equal((await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: row.id, decision: "approve", notes: "Again", approved_fields: ["phone"], expected_version: refreshed.version }))).code, 409);
    const profileRow = sqlite.prepare("SELECT id, country_code, whatsapp FROM franchisor_profiles WHERE user_id = 'applicant-a'").get();
    const profileQueued = await queueOwnerReview(db as never, applicantA as never, listing.id, { profile_whatsapp: "081288880000" }, { profile_country_code: profileRow.country_code, profile_whatsapp: profileRow.whatsapp }, "franchisor_profile");
    assert.equal(profileQueued.pending, true);
    const profileSuggestion = await selected(db, "edit", (await getEditSuggestions(db as never, true)).pending.find((item: any) => item.id === profileQueued.suggestion_id));
    const profileApplied = await response(handleReviewEditSuggestion(db as never, admin as never, { suggestion_id: profileSuggestion.id, decision: "approve", notes: "Owner contact verified", expected_version: profileSuggestion.version }));
    assert.equal(profileApplied.body.status, "approved");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(listing.id).whatsapp, "6281288880000");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM franchisor_profiles WHERE id = ?").get(profileRow.id).whatsapp, profileRow.whatsapp, "shared profile remains untouched when listing_contacts snapshot exists");

    // --- Leads belong only to owned listings ---
    sqlite.prepare("INSERT INTO franchise_leads (id, franchise_id, franchisee_user_id, source_site_id, name, status) VALUES ('lead-approved', ?, 'applicant-c', 'site_franchisee_id', 'Buyer', 'new')").run(first.body.franchise_id);
    assert((await loadProfileData(db as never, applicantA as never)).franchisor_leads.some((lead: any) => lead.id === "lead-approved"));
    assert.equal((await loadProfileData(db as never, applicantC as never)).franchisor_leads.some((lead: any) => lead.id === "lead-approved"), false);

    // --- Concurrency: a same-second notice change blocks approval; stale notice edits refuse ---
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, whatsapp) VALUES ('profile-race', 'applicant-d', 'PT R', 'Person R', 'd-race@example.invalid', '628123456770')").run();
    await seedLegacyPending(sqlite, { id: "review-race", franchiseId: "listing-race", slug: "race-brand", brand: "Race Guard Brand", applicant: "applicant-d", profileId: "profile-race" });
    const raceRow = await selected(db, "brand", (await getPendingBrandSubmissions(db as never)).pending.find((item: any) => item.id === "review-race"));
    const raceUpdatedAt = sqlite.prepare("SELECT updated_at FROM franchise_submission_reviews WHERE id = 'review-race'").get().updated_at;
    sqlite.prepare("UPDATE franchise_submission_reviews SET trademark_notice = ?, trademark_notice_set_at = ?, trademark_notice_set_by = ?, updated_at = ? WHERE id = 'review-race'")
      .run("Proof required before publish.", raceUpdatedAt, "admin-2", raceUpdatedAt);
    const raceDb = {
      prepare(sql: string) {
        if (sql.trim().startsWith("SELECT") && sql.includes("r.trademark_notice") && sql.includes("FROM franchise_submission_reviews r")) {
          return { bind() { return { first: async () => ({ ...raceRow }) }; } };
        }
        return db.prepare(sql);
      },
      batch: db.batch,
    };
    const raced = await response(handleReviewBrandSubmission(raceDb as never, admin as never, { review_id: "review-race", decision: "approve", notes: "Verified", expected_version: raceRow.version }));
    assert.equal(raced.code, 409);
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-race'").get().status, "pending");
    const staleNoticeRow = await selected(db, "brand", (await getPendingBrandSubmissions(db as never)).pending.find((item: any) => item.id === "review-race"));
    const raceUpdatedAt2 = sqlite.prepare("SELECT updated_at FROM franchise_submission_reviews WHERE id = 'review-race'").get().updated_at;
    sqlite.prepare("UPDATE franchise_submission_reviews SET trademark_notice = ?, trademark_notice_set_at = ?, trademark_notice_set_by = ?, updated_at = ? WHERE id = 'review-race'")
      .run("Admin 1 notice saved earlier.", raceUpdatedAt2, "admin-2", raceUpdatedAt2);
    const staleNoticeDb = {
      prepare(sql: string) {
        if (sql.trim().startsWith("SELECT") && sql.includes("r.trademark_notice") && sql.includes("FROM franchise_submission_reviews r")) {
          return { bind() { return { first: async () => ({ ...staleNoticeRow }) }; } };
        }
        return db.prepare(sql);
      },
      batch: db.batch,
    };
    const overwrite = await response(handleRequestTrademarkProof(staleNoticeDb as never, admin as never, { review_id: "review-race", expected_version: staleNoticeRow.version }));
    assert.equal(overwrite.code, 409);
    assert.equal(sqlite.prepare("SELECT trademark_notice FROM franchise_submission_reviews WHERE id = 'review-race'").get().trademark_notice, "Admin 1 notice saved earlier.");
    const clearStale = await response(handleClearTrademarkProof(staleNoticeDb as never, admin as never, { review_id: "review-race", expected_version: staleNoticeRow.version }));
    assert.equal(clearStale.code, 409);

    // --- L4: rejected draft publication can still be hidden ---
    const rejectedRow = await selected(db, "brand", (await getPendingBrandSubmissions(db as never)).pending.find((item: any) => item.id === "review-race"));
    assert.equal((await response(handleReviewBrandSubmission(db as never, admin as never, { review_id: "review-race", decision: "reject", notes: "Rejected", expected_version: rejectedRow.version }))).body.status, "rejected");
    const hideRejected = await response(handleUpdatePublication(db as never, admin as never, { franchise_id: "listing-race", site_id: "site_franchisee_id", publication_status: "hidden" }));
    assert.equal(hideRejected.code, 200);

    // --- L5: unaliased rows use updated_at for versioning ---
    assert.notEqual(brandReviewVersion({ id: "r", updated_at: "2026-12-26 10:00:00" }), brandReviewVersion({ id: "r", updated_at: "2026-12-26 10:00:01" }));
    assert.notEqual(editReviewVersion({ id: "s", updated_at: "2026-12-26 10:00:00" }), editReviewVersion({ id: "s", updated_at: "2026-12-26 10:00:01" }));

    // --- L14: a later-suspended approved listing must not report "Sudah tayang" ---
    sqlite.prepare("UPDATE franchises SET status = 'suspended' WHERE id = ?").run(first.body.franchise_id);
    const suspendedProfile = await loadProfileData(db as never, applicantA as never);
    assert.notEqual(suspendedProfile.application_history[0].status_label, "Sudah tayang");
    assert.equal(suspendedProfile.application_history[0].status_label, "Tidak ditampilkan");
    assert.equal(suspendedProfile.application_history[0].per_site_delivery[0].verified, false);
    assert.equal(suspendedProfile.application_history[0].per_site_delivery[0].public_url, null);
    sqlite.prepare("UPDATE franchises SET status = 'free' WHERE id = ?").run(first.body.franchise_id);

    console.log("review decisions, submission attempts, notice and ownership checks passed");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
