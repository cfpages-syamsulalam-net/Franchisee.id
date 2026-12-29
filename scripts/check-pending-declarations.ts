import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { BUILD_SQL } from "./d1-build-core";
import { createRealSchemaDb, makeD1, seedUser, count } from "./part2a-helpers";

const req = createRequire(__filename);
const { findExistingBrands } = req("../functions/_form-submit-utils.js") as {
  findExistingBrands: (db: unknown, brandName: string) => Promise<Array<Record<string, any>>>;
};
const { loadProfileData } = req("../functions/_profile-read-model.js") as {
  loadProfileData: (db: unknown, actor: unknown) => Promise<Record<string, any>>;
};
const { getPendingBrandSubmissions } = req("../functions/_dashboard-queries.js") as {
  getPendingBrandSubmissions: (db: unknown, opts: Record<string, unknown>) => Promise<Record<string, any>>;
};
const { declarePendingBrand, AUTO_PUBLISH_NOTE } = req("../functions/_profile-declare-pending.js") as {
  declarePendingBrand: (db: unknown, actor: unknown, data: Record<string, unknown>) => Promise<Response>;
  AUTO_PUBLISH_NOTE: string;
};
const { readPendingReview, pendingSnapshotVersion, PENDING_DATA_CHANGED_MESSAGE } = req("../functions/_pending-declaration.js") as {
  readPendingReview: (db: unknown, reviewId: string, actorId: string) => Promise<Record<string, any> | null>;
  pendingSnapshotVersion: (row: Record<string, any>) => Promise<string>;
  PENDING_DATA_CHANGED_MESSAGE: string;
};
const { assertDeclarationFields, isTypedFormError } = req("../functions/_listing-declarations.js") as {
  assertDeclarationFields: (data: Record<string, unknown>) => Record<string, unknown>;
  isTypedFormError: (error: unknown) => boolean;
};
const { queueOwnerReview } = req("../functions/_profile-owner-review.js") as {
  queueOwnerReview: (db: unknown, actor: unknown, franchiseId: string, changes: Record<string, unknown>, previous: Record<string, unknown>, fieldName: string) => Promise<Record<string, any>>;
};
const { MutationSchema } = req("../functions/_profile-schemas.js") as {
  MutationSchema: { safeParse: (value: unknown) => { success: boolean } };
};
const { parseStrictJsonObject } = req("../functions/_strict-json.js") as {
  parseStrictJsonObject: (raw: string, opts?: { maxBytes?: number }) => Record<string, unknown>;
};

let activeFakeActor: Record<string, any> | null = null;
function loadProfileHandlers() {
  const realLoad = (Module as any)._load;
  const profilePath = req.resolve("../functions/profile-data.js");
  delete req.cache[profilePath];
  (Module as any)._load = function (request: string, parent: any, _isMain: boolean) {
    if (request === "./_clerk-auth.js" && parent?.filename === profilePath) {
      return {
        authErrorResponse: () => null,
        requireD1User: async () => {
          if (!activeFakeActor) throw new Error("missing fake actor");
          return activeFakeActor;
        },
      };
    }
    return realLoad.apply(this, arguments);
  };
  try {
    return req("../functions/profile-data.js") as {
      onRequestGet: (ctx: unknown) => Promise<Response>;
      onRequestPost: (ctx: unknown) => Promise<Response>;
    };
  } finally {
    (Module as any)._load = realLoad;
  }
}
const profileHandlers = loadProfileHandlers();

let activeFakeDashboardActor: Record<string, any> | null = null;
function loadDashboardHandlers() {
  const realLoad = (Module as any)._load;
  const dashPath = req.resolve("../functions/dashboard-data.js");
  delete req.cache[dashPath];
  (Module as any)._load = function (request: string, parent: any, _isMain: boolean) {
    if (request === "./_clerk-auth.js" && parent?.filename === dashPath) {
      return {
        authErrorResponse: () => null,
        requireD1UserFast: async () => {
          if (!activeFakeDashboardActor) throw new Error("missing fake dashboard actor");
          return activeFakeDashboardActor;
        },
        requireD1User: async () => {
          if (!activeFakeDashboardActor) throw new Error("missing fake dashboard actor");
          return activeFakeDashboardActor;
        },
      };
    }
    return realLoad.apply(this, arguments);
  };
  try {
    return req("../functions/dashboard-data.js") as {
      onRequestGet: (ctx: unknown) => Promise<Response>;
    };
  } finally {
    (Module as any)._load = realLoad;
  }
}
const dashboardHandlers = loadDashboardHandlers();

const VERSION = "id-2026-12-26-v1";

async function response(promise: Promise<Response>) {
  const res = await promise;
  return { code: res.status, body: await res.json() as Record<string, any> };
}

function seedPending(sqlite: any, opts: {
  id: string; franchiseId: string; slug: string; brand: string; applicant: string; profileId: string;
  publicationStatus?: string; siteId?: string; sourceSiteId?: string; logoUrl?: string | null; ownerUserId?: string | null;
}) {
  const site = opts.siteId || "site_franchisee_id";
  const sourceSite = opts.sourceSiteId || "site_franchisee_id";
  sqlite.prepare(
    `INSERT INTO franchises (id, owner_user_id, franchisor_profile_id, brand_name, slug, category, status, verification_tier, source_sheet, source_site_id, year_established, min_investment_idr, total_investment_idr, full_desc, logo_url)
     VALUES (?, ?, ?, ?, ?, 'Makanan & Minuman', ?, 'free', 'FRANCHISOR', ?, 2020, 1000000, 10000000, 'Deskripsi lengkap untuk penayangan.', ?)`,
  ).run(
    opts.franchiseId,
    opts.ownerUserId ?? null,
    opts.profileId,
    opts.brand,
    opts.slug,
    opts.ownerUserId ? "free" : opts.publicationStatus === "hidden" ? "pending_review" : "pending_review",
    sourceSite,
    opts.logoUrl === undefined ? "https://example.test/logo.png" : opts.logoUrl,
  );
  if (opts.publicationStatus !== "missing") {
    sqlite.prepare(
      `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(`pub-${opts.id}`, opts.franchiseId, site, opts.slug, opts.publicationStatus || "draft");
  }
  sqlite.prepare(
    "INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES (?, ?, ?, 'pending')",
  ).run(opts.id, opts.franchiseId, opts.applicant);
}

async function main() {
  const sqlite = createRealSchemaDb();
  const db = makeD1(sqlite);
  try {
    const admin = seedUser(sqlite, "admin-1", ["admin"]);
    const applicant = seedUser(sqlite, "applicant-1", ["franchisor"]);
    const other = seedUser(sqlite, "applicant-2", ["franchisor"]);
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-1', 'PT Uji', 'PIC Uji', 'kopi@example.test', '+62', '081234500001', 'NIB1', 'registered', 'IDM0001')").run();
    sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('profile-2', 'applicant-2', 'PT Lain', 'PIC Lain', 'lain@example.test', '+62', '081234500002')").run();

    // 51 pending applications so the admin queue needs more than one page.
    for (let index = 0; index < 51; index += 1) {
      const suffix = String(index).padStart(2, "0");
      seedPending(sqlite, {
        id: `legacy-${suffix}`,
        franchiseId: `f-legacy-${suffix}`,
        slug: `legacy-brand-${suffix}`,
        brand: `Legacy Brand ${suffix}`,
        applicant: "applicant-1",
        profileId: "profile-1",
      });
    }
    // The November case without an attempt, with a complete listing.
    seedPending(sqlite, { id: "review-nov", franchiseId: "f-nov", slug: "brand-november", brand: "Brand November", applicant: "applicant-1", profileId: "profile-1" });
    // A case that already has a pending brand attempt.
    seedPending(sqlite, { id: "review-attempt", franchiseId: "f-attempt", slug: "brand-attempt", brand: "Brand Attempt", applicant: "applicant-1", profileId: "profile-1" });
    sqlite.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('attempt-existing', 'applicant-1', 'profile-1', 'f-attempt', 'PUBEXIST', 'brand', '{}', ?, 'pending')").run("a".repeat(64));
    // Separate read-only exceptions: missing publication and mismatched owner.
    seedPending(sqlite, { id: "review-ex-missing-pub", franchiseId: "f-ex-missing", slug: "exception-missing", brand: "Exception Missing", applicant: "applicant-1", profileId: "profile-1", publicationStatus: "missing" });
    seedPending(sqlite, { id: "review-ex-state", franchiseId: "f-ex-state", slug: "exception-state", brand: "Exception State", applicant: "applicant-1", profileId: "profile-1" });
    sqlite.prepare("UPDATE franchises SET status = 'suspended' WHERE id = 'f-ex-state'").run();
    // Sibling site application, must stay out of home reads and home actions.
    seedPending(sqlite, { id: "review-sibling", franchiseId: "f-sibling", slug: "sibling-brand", brand: "Sibling Brand", applicant: "applicant-1", profileId: "profile-1", siteId: "site_franchisor_id", sourceSiteId: "site_franchisor_id" });

    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations"), 0);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE status = 'pending_review'"), 55, "migrations alone publish none of the waiting applications");

    // --- queue pagination, declaration flags and exceptions ---
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let queue: any = null;
    do {
      queue = await getPendingBrandSubmissions(db as never, { cursor });
      pages += 1;
      for (const row of queue.pending) {
        seen.push(row.id);
        assert.equal(row.has_declaration, 0);
      }
      cursor = queue.next_cursor;
    } while (cursor && pages < 10);
    assert(pages >= 2, "queue paginates beyond one page");
    assert.equal(seen.length, 54, "all home pending applications enumerated oldest-first");
    assert.equal(new Set(seen).size, 54);
    assert(!seen.includes("review-ex-state"));
    assert(!seen.includes("review-sibling"));
    const exceptionIds = queue.exceptions.items.map((row: any) => row.id);
    assert(exceptionIds.includes("review-ex-missing-pub"));
    assert(exceptionIds.includes("review-ex-state"));
    assert.equal(queue.exceptions.items.find((row: any) => row.id === "review-ex-missing-pub").reason, "publication_missing");
    assert.equal(queue.exceptions.items.find((row: any) => row.id === "review-ex-state").reason, "franchise_not_pending");
    assert.equal(queue.summary.pending_count, 54);

    // The walk that classifies exceptions reads no account identity of the applicant.
    const returned: any[] = [];
    const recording = {
      prepare(sql: string) {
        const wrap = (statement: any): any => ({
          bind: (...values: unknown[]) => wrap(statement.bind(...values)),
          first: () => statement.first(),
          run: () => statement.run(),
          all: async () => {
            const result = await statement.all();
            returned.push(...(result.results || []));
            return result;
          },
        });
        return wrap((db as any).prepare(sql));
      },
    };
    const reread = await getPendingBrandSubmissions(recording as never, { cursor: null });
    const candidates = returned.filter((row) => "publication_site_id" in row);
    assert(candidates.length > 0, "classification rows were read");
    assert(candidates.every((row) => !("applicant_email" in row) && !("applicant_name" in row)), "no applicant identity is read to classify");
    assert.equal(reread.exceptions.count, queue.exceptions.count);

    // --- declaration validation boundary ---
    assert.throws(() => assertDeclarationFields({ declare_authority: true, declare_truth: true, wording_version: "old" }), (error: any) => isTypedFormError(error) && error.status === 409 && error.code === "WORDING_VERSION_CHANGED");
    assert.throws(() => assertDeclarationFields({ declare_authority: false, declare_truth: true, wording_version: VERSION }), (error: any) => isTypedFormError(error) && error.status === 400);
    assert.throws(() => assertDeclarationFields({ declare_authority: true, declare_truth: "true", wording_version: VERSION }), (error: any) => isTypedFormError(error) && error.status === 400);

    const versionFor = async (reviewId: string, actorId = "applicant-1") => {
      const row = await readPendingReview(db as never, reviewId, actorId);
      return row ? pendingSnapshotVersion(row) : "0".repeat(64);
    };

    // profile-data strict JSON and schema require exact fields including declaration_version
    assert.throws(() => parseStrictJsonObject('{"action":"declare_pending_brand","action":"declare_pending_brand"}'), /ganda|duplicate/i);
    assert.equal(MutationSchema.safeParse({
      action: "declare_pending_brand",
      review_id: "review-nov",
      declare_authority: true,
      declare_truth: true,
      wording_version: VERSION,
    }).success, false, "missing declaration_version rejected by schema");
    assert.equal(MutationSchema.safeParse({
      action: "declare_pending_brand",
      review_id: "review-nov",
      declare_authority: true,
      declare_truth: true,
      wording_version: VERSION,
      declaration_version: "a".repeat(64),
      extra: true,
    }).success, false, "extra field rejected by strict schema");

    // wrong applicant / different site
    assert.equal((await response(declarePendingBrand(db as never, other as never, { review_id: "review-nov", declaration_version: "0".repeat(64) }))).code, 404);
    assert.equal((await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-sibling", declaration_version: "0".repeat(64) }))).code, 404);
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-nov'").get().status, "pending");

    // incomplete listing stays on the owner list with missing fields
    seedPending(sqlite, { id: "review-incomplete", franchiseId: "f-incomplete", slug: "brand-incomplete", brand: "Brand Incomplete", applicant: "applicant-1", profileId: "profile-1", logoUrl: null });
    const incompleteVer = await versionFor("review-incomplete");
    const incomplete = await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-incomplete", declaration_version: incompleteVer }));
    assert.equal(incomplete.code, 400);
    assert.equal(incomplete.body.field, "logo_url");
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-incomplete'").get().status, "pending");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'f-incomplete'").get().status, "pending_review");

    // hidden publication and already rejected requests are refused
    seedPending(sqlite, { id: "review-hidden", franchiseId: "f-hidden", slug: "brand-hidden", brand: "Brand Hidden", applicant: "applicant-1", profileId: "profile-1", publicationStatus: "hidden" });
    assert.equal((await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-hidden", declaration_version: await versionFor("review-hidden") }))).code, 409);
    seedPending(sqlite, { id: "review-rejected", franchiseId: "f-rejected", slug: "brand-rejected", brand: "Brand Rejected", applicant: "applicant-1", profileId: "profile-1" });
    sqlite.prepare("UPDATE franchise_submission_reviews SET status = 'rejected', review_notes = 'No', reviewed_by_user_id = 'admin-1', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'review-rejected'").run();
    assert.equal((await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-rejected", declaration_version: await versionFor("review-rejected") }))).code, 409);

    // profile prefilled summary and inline form (F3)
    const preProfile = await loadProfileData(db as never, applicant as never);
    const novHistory = preProfile.application_history.find((item: any) => item.review_id === "review-nov");
    assert(novHistory && novHistory.declaration_summary && novHistory.declaration_version === await versionFor("review-nov"));
    const vmWin: Record<string, any> = {};
    vmWin.window = vmWin;
    runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), vmWin);
    const applicantHtml = vmWin.FranchiseProfileApplicant.createRenderer(
      { data: { applicant_notices: [], application_history: [novHistory] } },
      { attr: (v: unknown) => String(v ?? ""), escapeHtml: (v: unknown) => String(v ?? "") },
    ).noticesPanel();
    assert(applicantHtml.includes("Periksa data pengajuan"));
    assert(applicantHtml.includes("Lengkapi pernyataan"));
    assert(applicantHtml.includes(`name="declaration_version" value="${novHistory.declaration_version}"`));
    assert(!applicantHtml.includes("/daftar/?role=franchisor&continue=1&declaration=1"), "generic registration link removed");

    // stale declaration_version before POST is refused with exact Indonesian message and zero writes
    const staleVersionRes = await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-nov", declaration_version: "f".repeat(64) }));
    assert.equal(staleVersionRes.code, 409);
    assert.equal(staleVersionRes.body.message, PENDING_DATA_CHANGED_MESSAGE);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-nov'"), 0);

    // same-second min_investment_idr=0 drift right BEFORE batch runs is rolled back
    const novVer = await versionFor("review-nov");
    const origMin = sqlite.prepare("SELECT min_investment_idr FROM franchises WHERE id = 'f-nov'").get().min_investment_idr;
    let driftedBeforeBatch = false;
    const batchDriftDb = {
      prepare: db.prepare,
      async batch(statements: unknown[]) {
        if (!driftedBeforeBatch) {
          driftedBeforeBatch = true;
          sqlite.prepare("UPDATE franchises SET min_investment_idr = 0 WHERE id = 'f-nov'").run();
        }
        return db.batch(statements as never);
      },
    };
    const driftRes = await response(declarePendingBrand(batchDriftDb as never, applicant as never, { review_id: "review-nov", declaration_version: novVer }));
    assert.equal(driftRes.code, 409);
    assert.equal(driftRes.body.message, PENDING_DATA_CHANGED_MESSAGE);
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'f-nov'").get().status, "pending_review");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-nov'"), 0);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'f-nov'"), 0);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-nov'"), 0);
    sqlite.prepare("UPDATE franchises SET min_investment_idr = ? WHERE id = 'f-nov'").run(origMin);

    // --- valid completion for the November case ---
    const nov = await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-nov", declaration_version: await versionFor("review-nov") }));
    assert.equal(nov.code, 200);
    assert.equal(nov.body.status, "published");
    assert.equal(nov.body.delivery_status, "pending");
    assert.equal(nov.body.automatic, true);
    const novReview = sqlite.prepare("SELECT * FROM franchise_submission_reviews WHERE id = 'review-nov'").get();
    assert.equal(novReview.status, "approved");
    assert.equal(novReview.review_notes, AUTO_PUBLISH_NOTE);
    assert.equal(novReview.reviewed_by_user_id, "applicant-1", "applicant is the actual deciding actor");
    assert.equal(novReview.trademark_notice, null, "old notice cleared in the same update");
    assert.ok(novReview.decision_token);
    const novFranchise = sqlite.prepare("SELECT * FROM franchises WHERE id = 'f-nov'").get();
    assert.equal(novFranchise.status, "free");
    assert.equal(novFranchise.owner_user_id, "applicant-1");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = 'f-nov' AND site_id = 'site_franchisee_id'").get().publication_status, "published");
    const novAttempt = sqlite.prepare("SELECT * FROM franchisor_submission_attempts WHERE franchise_id = 'f-nov'").get();
    assert.equal(novAttempt.status, "approved");
    assert.equal(novAttempt.kind, "brand");
    assert.equal(novAttempt.user_id, "applicant-1");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-nov' AND attempt_id = ?", novAttempt.id), 1);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-nov' AND reason = 'brand_self_published' AND status = 'pending'"), 1);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'f-nov' AND action = 'franchise.self_publish'"), 1);
    const novReplay = await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-nov", declaration_version: "0".repeat(64) }));
    assert.equal(novReplay.body.replayed, true);
    assert.equal(novReplay.body.franchise_id, "f-nov");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-nov'"), 1);

    // existing pending attempt is reused and finalized
    const withAttempt = await response(declarePendingBrand(db as never, applicant as never, { review_id: "review-attempt", declaration_version: await versionFor("review-attempt") }));
    assert.equal(withAttempt.code, 200);
    assert.equal(withAttempt.body.attempt_id, "attempt-existing");
    assert.equal(withAttempt.body.id, "PUBEXIST");
    assert.equal(sqlite.prepare("SELECT status FROM franchisor_submission_attempts WHERE id = 'attempt-existing'").get().status, "approved");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchisor_submission_attempts WHERE franchise_id = 'f-attempt'"), 1, "succeeded through the original attempt");

    // same-second content edit between read and batch is rejected with no writes
    seedPending(sqlite, { id: "review-race-edit", franchiseId: "f-race-edit", slug: "brand-race-edit", brand: "Brand Race Edit", applicant: "applicant-1", profileId: "profile-1" });
    const raceEditVer = await versionFor("review-race-edit");
    let mutated = false;
    const raceEditDb = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.trim().startsWith("SELECT r.id AS review_id") && sql.includes("FROM franchise_submission_reviews r")) {
          return {
            bind(...params: unknown[]) {
              const real = statement.bind(...params);
              return {
                async first() {
                  const row = await real.first();
                  if (row && !mutated) {
                    mutated = true;
                    sqlite.prepare("UPDATE franchises SET brand_name = 'Brand Race Edited' WHERE id = 'f-race-edit'").run();
                  }
                  return row;
                },
              };
            },
          };
        }
        return statement;
      },
      batch: db.batch,
    };
    const edited = await response(declarePendingBrand(raceEditDb as never, applicant as never, { review_id: "review-race-edit", declaration_version: raceEditVer }));
    assert.equal(edited.code, 409);
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'f-race-edit'").get().status, "pending_review");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-race-edit'"), 0);

    // racing sibling decision (rejected) wins; the auto-publish handler refuses to overwrite it
    seedPending(sqlite, { id: "review-race-sibling", franchiseId: "f-race-sibling", slug: "brand-race-sibling", brand: "Brand Race Sibling", applicant: "applicant-1", profileId: "profile-1" });
    const raceSiblingVer = await versionFor("review-race-sibling");
    let raced = false;
    const raceSiblingDb = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.trim().startsWith("SELECT r.id AS review_id") && sql.includes("FROM franchise_submission_reviews r")) {
          return {
            bind(...params: unknown[]) {
              const real = statement.bind(...params);
              return {
                async first() {
                  const row = await real.first();
                  if (row && !raced) {
                    raced = true;
                    sqlite.prepare("UPDATE franchise_submission_reviews SET status = 'rejected', review_notes = 'Sibling admin', reviewed_by_user_id = 'admin-1', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'review-race-sibling'").run();
                  }
                  return row;
                },
              };
            },
          };
        }
        return statement;
      },
      batch: db.batch,
    };
    const siblingRace = await response(declarePendingBrand(raceSiblingDb as never, applicant as never, { review_id: "review-race-sibling", declaration_version: raceSiblingVer }));
    assert.equal(siblingRace.code, 409);
    assert.equal(sqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-race-sibling'").get().status, "rejected", "sibling decision retained");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'f-race-sibling'").get().status, "pending_review");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-race-sibling'"), 0);

    // --- shared tables still accept valid sibling status changes without decision tokens ---
    seedPending(sqlite, { id: "review-shared", franchiseId: "f-shared", slug: "brand-shared", brand: "Brand Shared", applicant: "applicant-1", profileId: "profile-1" });
    const reviewRes = sqlite.prepare("UPDATE franchise_submission_reviews SET status = 'rejected', review_notes = 'Shared update', reviewed_by_user_id = 'admin-1', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'review-shared'").run();
    assert.equal(Number(reviewRes.changes), 1);
    assert.equal(sqlite.prepare("SELECT decision_token FROM franchise_submission_reviews WHERE id = 'review-shared'").get().decision_token, null);

    sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id) VALUES ('f-claim-shared', 'Klaim Shared', 'klaim-shared', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-shared')").run();
    sqlite.prepare("INSERT INTO franchise_claims (id, franchise_id, claimant_user_id, franchisor_profile_id, source_site_id, status) VALUES ('claim-shared', 'f-claim-shared', 'applicant-2', 'profile-2', 'site_franchisee_id', 'pending')").run();
    const claimRes = sqlite.prepare("UPDATE franchise_claims SET status = 'approved', reviewed_by_user_id = 'admin-1', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'claim-shared'").run();
    assert.equal(Number(claimRes.changes), 1);
    assert.equal(sqlite.prepare("SELECT decision_token FROM franchise_claims WHERE id = 'claim-shared'").get().decision_token, null);

    sqlite.prepare("UPDATE franchises SET phone = '081200000001' WHERE id = 'f-nov'").run();
    const queuedEdit = await queueOwnerReview(db as never, applicant as never, "f-nov", { phone: "081299990000" }, { phone: "081200000001" }, "json_diff");
    assert.equal(queuedEdit.pending, true);
    const editRes = sqlite.prepare("UPDATE listing_edit_suggestions SET status = 'approved', review_notes = 'Shared edit', reviewed_by_user_id = 'admin-1', reviewed_at = CURRENT_TIMESTAMP WHERE id = ?").run(queuedEdit.suggestion_id);
    assert.equal(Number(editRes.changes), 1);
    assert.equal(sqlite.prepare("SELECT decision_token FROM listing_edit_suggestions WHERE id = ?").get(queuedEdit.suggestion_id).decision_token, null);

    // retained historical decisions stay in history
    const history = await getPendingBrandSubmissions(db as never, { cursor: null });
    assert(history.history.some((row: any) => row.id === "review-rejected"));
    assert(!history.pending.some((row: any) => row.id === "review-nov"));

    // --- 201 exceptions paginate cleanly beyond 200 (F3) ---
    const exSqlite = createRealSchemaDb();
    const exDb = makeD1(exSqlite);
    try {
      seedUser(exSqlite, "ex-applicant", ["franchisor"]);
      exSqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('ex-profile', 'ex-applicant', 'PT Ex', 'PIC Ex', 'ex@example.test', '+62', '081234500099', 'none')").run();
      for (let i = 0; i < 201; i += 1) {
        const s = String(i).padStart(3, "0");
        seedPending(exSqlite, {
          id: `ex-rev-${s}`,
          franchiseId: `f-ex-${s}`,
          slug: `ex-brand-${s}`,
          brand: `Ex Brand ${s}`,
          applicant: "ex-applicant",
          profileId: "ex-profile",
          publicationStatus: "missing",
        });
      }
      const seenEx: string[] = [];
      let exCursor: string | null = null;
      let exPages = 0;
      let exRes: any = null;
      do {
        exRes = await getPendingBrandSubmissions(exDb as never, { cursor: null, exceptionCursor: exCursor });
        exPages += 1;
        for (const item of exRes.exceptions.items) seenEx.push(item.id);
        exCursor = exRes.exceptions.next_cursor;
      } while (exCursor && exPages < 10);
      assert.equal(exRes.exceptions.count, 201);
      assert.equal(seenEx.length, 201);
      assert.equal(new Set(seenEx).size, 201, "exceptions paginate without duplicates");
      assert(exPages >= 4);
    } finally {
      exSqlite.close();
    }

    // --- legacy hold capture and exclusion on public reads ---
    const holdSqlite = createRealSchemaDb();
    const holdDb = makeD1(holdSqlite);
    try {
      const heldApplicant = seedUser(holdSqlite, "held-applicant", ["franchisor"]);
      seedUser(holdSqlite, "sibling-admin", ["admin"]);
      holdSqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('held-profile', 'held-applicant', 'PT Tahan', 'PIC Tahan', 'tahan@example.test', '+62', '081234500010')").run();
      seedPending(holdSqlite, {
        id: "review-held",
        franchiseId: "f-held",
        slug: "held-brand",
        brand: "Held Brand",
        applicant: "held-applicant",
        profileId: "held-profile",
      });
      // Run the capture migration after the rows exist, as it does before rollout.
      holdSqlite.exec(readFileSync("migrations/0054_capture_legacy_declaration_holds.sql", "utf8"));
      assert.equal(count(holdSqlite, "SELECT COUNT(*) AS n FROM legacy_declaration_holds WHERE franchise_id = 'f-held' AND review_id = 'review-held' AND site_id = 'site_franchisee_id'"), 1, "capture records the home pending application without touching its review");
      assert.equal(holdSqlite.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-held'").get().status, "pending", "capture leaves review rows unchanged");

      // A sibling decision approves and publishes the held row without any declaration.
      holdSqlite.prepare("UPDATE franchise_submission_reviews SET status = 'approved', review_notes = 'Sibling admin', reviewed_by_user_id = 'sibling-admin', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'review-held'").run();
      holdSqlite.prepare("UPDATE franchises SET status = 'free', owner_user_id = 'held-applicant', verification_tier = 'free', source_sheet = 'FRANCHISOR' WHERE id = 'f-held'").run();
      holdSqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'published', first_published_at = CURRENT_TIMESTAMP WHERE franchise_id = 'f-held' AND site_id = 'site_franchisee_id'").run();

      assert(!holdSqlite.prepare(BUILD_SQL).all().some((row: any) => row.id === "f-held"), "held listing without declaration is excluded from the public build export");
      const heldQueue = await getPendingBrandSubmissions(holdDb as never, { cursor: null });
      const heldEx = heldQueue.exceptions.items.find((row: any) => row.id === "review-held");
      assert(heldEx, "sibling-decided held row stays visible in exceptions");
      assert.equal(heldEx.exception_source, "hold");
      const matches = await findExistingBrands(holdDb as never, "Held Brand");
      assert.equal(matches.length, 1);
      assert.equal(matches[0].public_url, null, "brand match never exposes the held public URL");
      assert.equal(matches[0].ownership_confirmed, false);
      const heldProfile = await loadProfileData(holdDb as never, heldApplicant as never);
      const heldHistory = heldProfile.application_history.find((item: any) => item.franchise_id === "f-held");
      assert.equal(heldHistory.status_label, "Tidak ditampilkan", "profile history does not claim a held listing is published");
      assert.equal(heldHistory.delivery_state, "not_displayed");
      assert.equal(heldHistory.per_site_delivery[0].verified, false);
      assert.equal(heldHistory.per_site_delivery[0].public_url, null);

      // Once the declaration evidence exists the hold stops excluding the listing.
      holdSqlite.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('held-attempt', 'held-applicant', 'held-profile', 'f-held', 'PUBHELD', 'brand', '{}', ?, 'approved')").run("b".repeat(64));
      holdSqlite.prepare("INSERT INTO listing_declarations (attempt_id, franchise_id, site_id, user_id, authority, truth, wording_version) VALUES ('held-attempt', 'f-held', 'site_franchisee_id', 'held-applicant', 1, 1, ?)").run(VERSION);
      assert(holdSqlite.prepare(BUILD_SQL).all().some((row: any) => row.id === "f-held"), "held listing with its own declaration returns to public reads");
      const clearedProfile = await loadProfileData(holdDb as never, heldApplicant as never);
      const clearedHistory = clearedProfile.application_history.find((item: any) => item.franchise_id === "f-held");
      assert.notEqual(clearedHistory.status_label, "Tidak ditampilkan");
    } finally {
      holdSqlite.close();
    }

    // --- F3 round 3: foreign profile privacy via profile GET/POST & HTML ---
    const privSqlite = createRealSchemaDb();
    const privDb = makeD1(privSqlite);
    try {
      const privA = seedUser(privSqlite, "applicant-1", ["franchisor"]);
      const privB = seedUser(privSqlite, "applicant-2", ["franchisor"]);
      const foreignEmail = "foreign-secret-marker@example.test";
      const foreignPic = "PIC_FOREIGN_MARKER";
      const foreignWa = "081234599999";
      privSqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('profile-1', 'applicant-1', 'PT Uji', 'PIC Uji', 'kopi@example.test', '+62', '081234500001', 'registered')").run();
      privSqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('profile-2', 'applicant-2', 'PT Foreign Secret', ?, ?, '+62', ?, 'registered')").run(foreignPic, foreignEmail, foreignWa);
      seedPending(privSqlite, { id: "review-foreign", franchiseId: "f-foreign", slug: "brand-foreign", brand: "Brand Foreign", applicant: "applicant-1", profileId: "profile-2" });
      seedPending(privSqlite, { id: "review-good", franchiseId: "f-good", slug: "brand-good", brand: "Brand Good", applicant: "applicant-1", profileId: "profile-1" });

      activeFakeActor = privA;
      const getRes = await response(profileHandlers.onRequestGet({
        request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-a" } }),
        env: { franchise_db: privDb },
      }));
      assert.equal(getRes.code, 200);
      const getText = JSON.stringify(getRes.body);
      assert(!getText.includes(foreignEmail), "foreign email must never appear in profile GET JSON");
      assert(!getText.includes(foreignPic), "foreign pic must never appear in profile GET JSON");
      assert(!getText.includes(foreignWa), "foreign whatsapp must never appear in profile GET JSON");
      const foreignHist = getRes.body.application_history.find((item: any) => item.review_id === "review-foreign");
      assert(foreignHist, "history row preserved for mismatched profile");
      assert.equal(foreignHist.declaration_summary, null, "no declaration_summary for mismatched profile");
      assert.equal(foreignHist.declaration_version, null, "no declaration_version for mismatched profile");
      assert.equal(foreignHist.awaiting_declaration, false, "no inline form for mismatched profile");
      assert.equal(foreignHist.status_label, "Data pengajuan perlu diperiksa pengelola.");
      const privVmWin: Record<string, any> = {};
      privVmWin.window = privVmWin;
      runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), privVmWin);
      const renderedPrivHtml = privVmWin.FranchiseProfileApplicant.createRenderer(
        { data: { applicant_notices: [], application_history: getRes.body.application_history } },
        { attr: (v: unknown) => String(v ?? ""), escapeHtml: (v: unknown) => String(v ?? "") },
      ).noticesPanel();
      assert(!renderedPrivHtml.includes(foreignEmail));
      assert(!renderedPrivHtml.includes(foreignPic));
      assert(!renderedPrivHtml.includes(foreignWa));
      assert(renderedPrivHtml.includes("Data pengajuan perlu diperiksa pengelola."));

      // POST on mismatched and dangling profiles must 409 without creating a profile
      const foreignPost = await response(profileHandlers.onRequestPost({
        request: new Request("https://franchisee.id/profile-data", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer fake-a" },
          body: JSON.stringify({
            action: "declare_pending_brand",
            review_id: "review-foreign",
            declare_authority: true,
            declare_truth: true,
            wording_version: VERSION,
            declaration_version: "0".repeat(64),
          }),
        }),
        env: { franchise_db: privDb },
      }));
      assert.equal(foreignPost.code, 409);
      assert.equal(foreignPost.body.message, "Profil tidak sesuai dengan akun pemohon");
      assert.equal(count(privSqlite, "SELECT COUNT(*) AS n FROM franchisor_profiles"), 2, "mismatched profile must not auto-create a profile");

      // Reassign profile-1 to applicant-3 (who has no profile yet) after read -> GET omits summary, POST returns 409
      seedUser(privSqlite, "applicant-3", ["franchisor"]);
      const goodRow = await readPendingReview(privDb as never, "review-good", "applicant-1");
      const goodVer = goodRow ? await pendingSnapshotVersion(goodRow) : "0".repeat(64);
      privSqlite.prepare("UPDATE franchisor_profiles SET user_id = 'applicant-3' WHERE id = 'profile-1'").run();
      const reassignedGet = await response(profileHandlers.onRequestGet({
        request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-a" } }),
        env: { franchise_db: privDb },
      }));
      const goodHistAfter = reassignedGet.body.application_history.find((item: any) => item.review_id === "review-good");
      assert.equal(goodHistAfter.declaration_summary, null);
      assert.equal(goodHistAfter.declaration_version, null);
      assert.equal(goodHistAfter.status_label, "Data pengajuan perlu diperiksa pengelola.");
      assert(!JSON.stringify(reassignedGet.body.application_history).includes("kopi@example.test"));
      const reassignedPost = await response(profileHandlers.onRequestPost({
        request: new Request("https://franchisee.id/profile-data", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer fake-a" },
          body: JSON.stringify({
            action: "declare_pending_brand",
            review_id: "review-good",
            declare_authority: true,
            declare_truth: true,
            wording_version: VERSION,
            declaration_version: goodVer,
          }),
        }),
        env: { franchise_db: privDb },
      }));
      assert.equal(reassignedPost.code, 409);
      assert.equal(count(privSqlite, "SELECT COUNT(*) AS n FROM listing_declarations"), 0);
      assert.equal(count(privSqlite, "SELECT COUNT(*) AS n FROM audit_events"), 0);
      assert.equal(count(privSqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests"), 0);

      // Admin exception list includes profile mismatch with Indonesian label
      const adminEx = await getPendingBrandSubmissions(privDb as never, { cursor: null });
      const foreignEx = adminEx.exceptions.items.find((item: any) => item.id === "review-foreign");
      assert(foreignEx, "mismatched profile appears in admin exceptions");
      assert.equal(foreignEx.reason_label, "Profil tidak sesuai dengan akun pemohon");
      assert(privB);
    } finally {
      activeFakeActor = null;
      privSqlite.close();
    }

    // --- F3 round 3: package consent guard (new, deactivated, replaced, reprioritized) ---
    const pkgSqlite = createRealSchemaDb();
    const pkgDb = makeD1(pkgSqlite);
    try {
      const pkgActor = seedUser(pkgSqlite, "pkg-applicant", ["franchisor"]);
      pkgSqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('pkg-prof', 'pkg-applicant', 'PT Pkg', 'PIC Pkg', 'pkg@example.test', '+62', '081234500077', 'registered')").run();
      seedPending(pkgSqlite, { id: "review-pkg", franchiseId: "f-pkg", slug: "brand-pkg", brand: "Brand Pkg", applicant: "pkg-applicant", profileId: "pkg-prof" });
      const verNoPkg = await pendingSnapshotVersion((await readPendingReview(pkgDb as never, "review-pkg", "pkg-applicant"))!);

      // 1) New active package inserted right before batch
      let insertedNewPkg = false;
      const newPkgBatchDb = {
        prepare: pkgDb.prepare,
        async batch(stmts: unknown[]) {
          if (!insertedNewPkg) {
            insertedNewPkg = true;
            pkgSqlite.prepare("INSERT INTO franchise_packages (id, franchise_id, package_name, price_idr, display_order, is_active, created_at) VALUES ('pkg-new', 'f-pkg', 'Paket Baru', 987654321, 1, 1, '2026-12-26 10:00:00')").run();
          }
          return pkgDb.batch(stmts as never);
        },
      };
      const newPkgRes = await response(declarePendingBrand(newPkgBatchDb as never, pkgActor as never, { review_id: "review-pkg", declaration_version: verNoPkg }));
      assert.equal(newPkgRes.code, 409, "new active package before batch must fail with 409");
      assert.equal(newPkgRes.body.message, PENDING_DATA_CHANGED_MESSAGE);
      assert.equal(count(pkgSqlite, "SELECT COUNT(*) AS n FROM listing_declarations"), 0);
      assert.equal(count(pkgSqlite, "SELECT COUNT(*) AS n FROM audit_events"), 0);
      assert.equal(count(pkgSqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests"), 0);

      // 2) Active package deactivated before POST and before batch
      const verWithPkg1 = await pendingSnapshotVersion((await readPendingReview(pkgDb as never, "review-pkg", "pkg-applicant"))!);
      pkgSqlite.prepare("UPDATE franchise_packages SET is_active = 0 WHERE id = 'pkg-new'").run();
      assert.equal((await response(declarePendingBrand(pkgDb as never, pkgActor as never, { review_id: "review-pkg", declaration_version: verWithPkg1 }))).code, 409);
      pkgSqlite.prepare("UPDATE franchise_packages SET is_active = 1 WHERE id = 'pkg-new'").run();
      let deactivated = false;
      const deactDb = {
        prepare: pkgDb.prepare,
        async batch(stmts: unknown[]) {
          if (!deactivated) {
            deactivated = true;
            pkgSqlite.prepare("UPDATE franchise_packages SET is_active = 0 WHERE id = 'pkg-new'").run();
          }
          return pkgDb.batch(stmts as never);
        },
      };
      assert.equal((await response(declarePendingBrand(deactDb as never, pkgActor as never, { review_id: "review-pkg", declaration_version: verWithPkg1 }))).code, 409);
      pkgSqlite.prepare("UPDATE franchise_packages SET is_active = 1 WHERE id = 'pkg-new'").run();

      // 3) Active package replaced before batch
      let replaced = false;
      const replaceDb = {
        prepare: pkgDb.prepare,
        async batch(stmts: unknown[]) {
          if (!replaced) {
            replaced = true;
            pkgSqlite.prepare("UPDATE franchise_packages SET is_active = 0 WHERE id = 'pkg-new'").run();
            pkgSqlite.prepare("INSERT INTO franchise_packages (id, franchise_id, package_name, price_idr, display_order, is_active, created_at) VALUES ('pkg-rep', 'f-pkg', 'Paket Pengganti', 555000000, 1, 1, '2026-12-26 10:01:00')").run();
          }
          return pkgDb.batch(stmts as never);
        },
      };
      assert.equal((await response(declarePendingBrand(replaceDb as never, pkgActor as never, { review_id: "review-pkg", declaration_version: verWithPkg1 }))).code, 409);

      // 4) Reprioritized active package (same tie order as export: display_order ASC, created_at ASC, id ASC)
      const verWithRep = await pendingSnapshotVersion((await readPendingReview(pkgDb as never, "review-pkg", "pkg-applicant"))!);
      pkgSqlite.prepare("UPDATE franchise_packages SET is_active = 1, display_order = 2 WHERE id = 'pkg-new'").run();
      pkgSqlite.prepare("UPDATE franchise_packages SET display_order = 1 WHERE id = 'pkg-rep'").run();
      // Currently pkg-rep wins; swap display_order right before batch
      const verOrdered = await pendingSnapshotVersion((await readPendingReview(pkgDb as never, "review-pkg", "pkg-applicant"))!);
      let reprioritized = false;
      const reprioDb = {
        prepare: pkgDb.prepare,
        async batch(stmts: unknown[]) {
          if (!reprioritized) {
            reprioritized = true;
            pkgSqlite.prepare("UPDATE franchise_packages SET display_order = 0 WHERE id = 'pkg-new'").run();
          }
          return pkgDb.batch(stmts as never);
        },
      };
      assert.equal(verOrdered, verWithRep, "adding a lower-priority active package keeps the winning version unchanged");
      assert.equal((await response(declarePendingBrand(reprioDb as never, pkgActor as never, { review_id: "review-pkg", declaration_version: verOrdered }))).code, 409);
      const verAfterReprio = await pendingSnapshotVersion((await readPendingReview(pkgDb as never, "review-pkg", "pkg-applicant"))!);
      assert.notEqual(verAfterReprio, verOrdered, "reprioritizing active packages changes the declaration version");
      assert.equal(count(pkgSqlite, "SELECT COUNT(*) AS n FROM listing_declarations"), 0);
      assert.equal(count(pkgSqlite, "SELECT COUNT(*) AS n FROM audit_events"), 0);
      assert.equal(count(pkgSqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests"), 0);

      // Confirm selector parity with BUILD_SQL when display_order and created_at tie (id ASC tie-breaker)
      seedUser(pkgSqlite, "pkg-admin", ["admin"]);
      pkgSqlite.prepare("UPDATE franchise_packages SET display_order = 1, created_at = '2026-12-26 10:00:00' WHERE franchise_id = 'f-pkg'").run();
      pkgSqlite.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('pkg-att', 'pkg-applicant', 'pkg-prof', 'f-pkg', 'PUBPKG01', 'brand', '{}', ?, 'approved')").run("c".repeat(64));
      pkgSqlite.prepare("INSERT INTO listing_declarations (attempt_id, franchise_id, site_id, user_id, authority, truth, wording_version) VALUES ('pkg-att', 'f-pkg', 'site_franchisee_id', 'pkg-applicant', 1, 1, ?)").run(VERSION);
      pkgSqlite.prepare("UPDATE franchise_submission_reviews SET status = 'approved', review_notes = 'Tie test', reviewed_by_user_id = 'pkg-admin', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'review-pkg'").run();
      pkgSqlite.prepare("UPDATE franchises SET status = 'free', owner_user_id = 'pkg-applicant' WHERE id = 'f-pkg'").run();
      pkgSqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE franchise_id = 'f-pkg'").run();
      const pendingWinner = await readPendingReview(pkgDb as never, "review-pkg", "pkg-applicant");
      const exportWinner = pkgSqlite.prepare(BUILD_SQL).all().find((row: any) => row.id === "f-pkg");
      assert.equal(pendingWinner?.package_name, exportWinner?.package_name, "active package selector matches export on tie");
    } finally {
      pkgSqlite.close();
    }

    // --- F3 round 4: office_address, contract_duration_months, location-only drift without timestamp change, and future year exception ---
    {
      const r4Sqlite = createRealSchemaDb();
      const r4Db = makeD1(r4Sqlite);
      try {
        const r4Admin = seedUser(r4Sqlite, "r4-admin", ["admin"]);
        const r4Applicant = seedUser(r4Sqlite, "r4-app", ["franchisor"]);
        r4Sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('r4-prof', 'r4-app', 'PT R4', 'PIC R4', 'r4@example.test', '+62', '081234509001', 'none')").run();
        seedPending(r4Sqlite, { id: "review-r4", franchiseId: "f-r4", slug: "brand-r4", brand: "Brand R4", applicant: "r4-app", profileId: "r4-prof" });
        r4Sqlite.prepare("UPDATE franchises SET office_address = 'Jl. Awal No. 1', contract_duration_months = 24 WHERE id = 'f-r4'").run();
        r4Sqlite.prepare("INSERT OR IGNORE INTO locations (id, city, slug, province) VALUES ('loc-bdg', 'Bandung', 'bandung', 'Jawa Barat')").run();
        r4Sqlite.prepare("INSERT OR IGNORE INTO locations (id, city, slug, province) VALUES ('loc-sby', 'Surabaya', 'surabaya', 'Jawa Timur')").run();
        r4Sqlite.prepare("INSERT INTO franchise_locations (id, franchise_id, location_id, location_type, location_text, source_field) VALUES ('fl-1', 'f-r4', 'loc-bdg', 'origin', 'Bandung', 'import')").run();

        // Future year_established = 2099 must appear in admin exceptions with Indonesian label 'Tahun berdiri'
        seedPending(r4Sqlite, { id: "review-r4-future", franchiseId: "f-r4-future", slug: "brand-r4-future", brand: "Brand R4 Future", applicant: "r4-app", profileId: "r4-prof" });
        r4Sqlite.prepare("UPDATE franchises SET year_established = 2099 WHERE id = 'f-r4-future'").run();
        const r4Queue = await getPendingBrandSubmissions(r4Db as never, {});
        assert(r4Queue.exceptions.count >= 1, "future year row counted in exceptions");
        const futureEx = r4Queue.exceptions.items.find((row: any) => row.id === "review-r4-future");
        assert(futureEx, "future year row present in exceptions.items");
        assert(futureEx.reason_label.includes("Tahun berdiri"), `expected Tahun berdiri label, got: ${futureEx.reason_label}`);

        // Applicant summary displays Alamat kantor and Durasi kontrak
        activeFakeActor = r4Applicant as never;
        const r4Get1 = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-r4" } }),
          env: { franchise_db: r4Db },
        }));
        const r4Hist = r4Get1.body.application_history.find((item: any) => item.review_id === "review-r4");
        assert.equal(r4Hist.declaration_summary.contact.office_address, "Jl. Awal No. 1");
        assert.equal(r4Hist.declaration_summary.descriptions.contract_duration_months, 24);
        const vmR4: Record<string, any> = {};
        vmR4.window = vmR4;
        runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), vmR4);
        const r4Html = vmR4.FranchiseProfileApplicant.createRenderer(
          { data: { applicant_notices: [], application_history: [r4Hist] } },
          { attr: (v: unknown) => String(v ?? ""), escapeHtml: (v: unknown) => String(v ?? "") },
        ).noticesPanel();
        assert(r4Html.includes("Alamat kantor") && r4Html.includes("Jl. Awal No. 1"));
        assert(r4Html.includes("Durasi kontrak") && r4Html.includes("24 bulan"));

        // Drift office_address + contract_duration_months right BEFORE batch WITHOUT changing updated_at -> 409, zero writes
        const ver1 = r4Hist.declaration_version as string;
        const origUpdated = r4Sqlite.prepare("SELECT updated_at FROM franchises WHERE id = 'f-r4'").get().updated_at;
        let driftedOffice = false;
        const officeDriftDb = {
          prepare: r4Db.prepare,
          async batch(stmts: unknown[]) {
            if (!driftedOffice) {
              driftedOffice = true;
              r4Sqlite.prepare("UPDATE franchises SET office_address = 'Jl. Berubah Marker', contract_duration_months = 72, updated_at = ? WHERE id = 'f-r4'").run(origUpdated);
            }
            return r4Db.batch(stmts as never);
          },
        };
        const officeRes = await response(profileHandlers.onRequestPost({
          request: new Request("https://franchisee.id/profile-data", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer fake-r4" },
            body: JSON.stringify({
              action: "declare_pending_brand",
              review_id: "review-r4",
              declare_authority: true,
              declare_truth: true,
              wording_version: VERSION,
              declaration_version: ver1,
            }),
          }),
          env: { franchise_db: officeDriftDb },
        }));
        assert.equal(officeRes.code, 409, "office_address/contract_duration_months drift before batch must fail with 409");
        assert.equal(officeRes.body.message, PENDING_DATA_CHANGED_MESSAGE);
        assert.equal(count(r4Sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-r4'"), 0);
        assert.equal(count(r4Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'f-r4'"), 0);
        assert.equal(count(r4Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-r4'"), 0);

        // Fresh version reflects the changed office_address + contract_duration_months
        const r4Get2 = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-r4" } }),
          env: { franchise_db: r4Db },
        }));
        const ver2 = r4Get2.body.application_history.find((item: any) => item.review_id === "review-r4").declaration_version as string;
        assert.notEqual(ver2, ver1, "office/contract change rotates declaration_version without updated_at change");

        // Location-only drift right before batch WITHOUT touching franchises.updated_at -> 409, zero writes
        let driftedLoc = false;
        const locDriftDb = {
          prepare: r4Db.prepare,
          async batch(stmts: unknown[]) {
            if (!driftedLoc) {
              driftedLoc = true;
              r4Sqlite.prepare("INSERT INTO franchise_locations (id, franchise_id, location_id, location_type, location_text, source_field) VALUES ('fl-2', 'f-r4', 'loc-sby', 'outlet', 'Surabaya', 'import')").run();
            }
            return r4Db.batch(stmts as never);
          },
        };
        const locRes = await response(declarePendingBrand(locDriftDb as never, r4Applicant as never, { review_id: "review-r4", declaration_version: ver2 }));
        assert.equal(locRes.code, 409, "location-only drift before batch must fail with 409");
        assert.equal(count(r4Sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-r4'"), 0);

        // Fresh consent with latest version succeeds!
        const r4Get3 = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-r4" } }),
          env: { franchise_db: r4Db },
        }));
        const ver3 = r4Get3.body.application_history.find((item: any) => item.review_id === "review-r4").declaration_version as string;
        assert.notEqual(ver3, ver2, "location-only change rotates declaration_version");
        const okR4 = await response(declarePendingBrand(r4Db as never, r4Applicant as never, { review_id: "review-r4", declaration_version: ver3 }));
        assert.equal(okR4.code, 200);
        assert.equal(okR4.body.status, "published");
        assert(r4Admin);
      } finally {
        activeFakeActor = null;
        r4Sqlite.close();
      }
    }

    // --- F3 round 3 & 4: real dashboard-data.js onRequestGet + rendered button pagination for 201 exceptions ---
    const dashExSqlite = createRealSchemaDb();
    const dashExDb = makeD1(dashExSqlite);
    try {
      const deAdmin = seedUser(dashExSqlite, "de-admin", ["admin"]);
      seedUser(dashExSqlite, "de-applicant", ["franchisor"]);
      dashExSqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('de-prof', 'de-applicant', 'PT DE', 'PIC DE', 'de@example.test', '+62', '081234500088', 'none')").run();
      for (let i = 0; i < 201; i += 1) {
        const s = String(i).padStart(3, "0");
        seedPending(dashExSqlite, {
          id: `dex-rev-${s}`,
          franchiseId: `f-dex-${s}`,
          slug: `dex-brand-${s}`,
          brand: `Dex Brand ${s}`,
          applicant: "de-applicant",
          profileId: "de-prof",
          publicationStatus: "missing",
        });
      }
      activeFakeDashboardActor = { ...(deAdmin as any), roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] } as never;

      // Malformed cursor rejected at HTTP boundary with 400
      const badCursorRes = await dashboardHandlers.onRequestGet({
        request: new Request("https://franchisee.id/dashboard-data?exception_cursor=bad-cursor", { headers: { authorization: "Bearer fake-admin" } }),
        env: { franchise_db: dashExDb },
      });
      assert.equal(badCursorRes.status, 400, "malformed exception_cursor rejected with 400");

      const firstHttp = await response(dashboardHandlers.onRequestGet({
        request: new Request("https://franchisee.id/dashboard-data", { headers: { authorization: "Bearer fake-admin" } }),
        env: { franchise_db: dashExDb },
      }));
      assert.equal(firstHttp.code, 200);
      const firstDashPage = firstHttp.body.pending_brand_submissions;
      assert.equal(firstDashPage.exceptions.count, 201);
      assert.equal(firstDashPage.exceptions.items.length, 50);
      assert.ok(firstDashPage.exceptions.next_cursor);

      // Drive REAL dashboard-data.js onRequestGet + js/dashboard-review.js + js/dashboard-admin.js buttons/loaders
      // Assert all 201 unique exceptions AND both brand pages retained (50 + 5 = 55 brands -> 2 brand pages, 201 exceptions unchanged? No, 201 missing-pub brands already in pending!)
      const flushMicrotasks = async () => { for (let k = 0; k < 12; k += 1) await Promise.resolve(); };
      const makeBtnElement = (attrs: Record<string, string>) => {
        const listeners: Record<string, Function[]> = {};
        return {
          disabled: false,
          getAttribute: (n: string) => attrs[n] ?? null,
          setAttribute: (n: string, v: string) => { attrs[n] = v; },
          addEventListener: (ev: string, fn: Function) => { (listeners[ev] ||= []).push(fn); },
          click: () => { for (const fn of listeners.click || []) fn(); },
        };
      };
      const makeContainer = () => ({
        innerHTML: "",
        textContent: "",
        hidden: false,
        classList: { toggle() {}, add() {}, remove() {} },
        setAttribute() {},
        querySelector() { return null; },
        querySelectorAll(sel: string) {
          const out: any[] = [];
          const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(sel);
          if (attrMatch) {
            const name = attrMatch[1];
            const re = new RegExp(`${name}="([^"]*)"`, "g");
            let m;
            while ((m = re.exec(this.innerHTML)) !== null) {
              out.push(makeBtnElement({ [name]: m[1] }));
            }
          }
          return out;
        },
        addEventListener() {},
      });
      const brandListEl: any = {
        ...makeContainer(),
        _buttons: {} as Record<string, any[]>,
        querySelectorAll(sel: string) {
          const out: any[] = [];
          const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(sel);
          if (attrMatch) {
            const name = attrMatch[1];
            const re = new RegExp(`${name}="([^"]*)"`, "g");
            let m;
            while ((m = re.exec(this.innerHTML)) !== null) {
              out.push(makeBtnElement({ [name]: m[1] }));
            }
            this._buttons[name] = out;
          }
          return out;
        },
      };
      const domMap: Record<string, any> = {
        "[data-brand-submission-rows]": brandListEl,
        "[data-dashboard-status]": makeContainer(),
        "[data-dashboard-user]": makeContainer(),
        "[data-dashboard-protected]": makeContainer(),
        "[data-dashboard-login]": makeContainer(),
        "[data-dashboard-loading]": makeContainer(),
      };
      const noopOps = () => ({ render() {}, bind() {} });
      const fetchedUrls: string[] = [];
      const dashWin: Record<string, any> = {
        confirm: () => true,
        addEventListener() {},
        location: { hash: "", pathname: "/dashboard/" },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        fetch: async (rawUrl: string) => {
          fetchedUrls.push(rawUrl);
          return dashboardHandlers.onRequestGet({
            request: new Request(`https://franchisee.id${rawUrl}`, { headers: { authorization: "Bearer fake-admin" } }),
            env: { franchise_db: dashExDb },
          });
        },
        document: {
          querySelector: (sel: string) => domMap[sel] || null,
          querySelectorAll: () => [],
          addEventListener() {},
          createElement: () => ({ value: "", style: {}, setAttribute() {}, remove() {}, select() {} }),
          body: { appendChild() {} },
          execCommand: () => true,
        },
        FranchiseFetch: { readJson: async (res: Response) => res.json() },
        FranchiseAuth: {
          clerk: { session: { id: "sess-1", status: "active" }, user: { id: "admin-1" } },
          init: async () => {},
          getAuthHeaders: async () => ({ Authorization: "Bearer fake-admin" }),
        },
        FranchiseDashboardAccount: { setSession() {}, configure() {} },
        FranchiseDashboardOperations: { createOperations: noopOps },
        FranchiseDashboardPremium: { createOperations: noopOps },
        FranchiseDashboardOcr: { createOperations: noopOps },
        FranchiseDashboardUtils: {
          escapeHtml: (v: unknown) => String(v ?? ""),
          escapeAttr: (v: unknown) => String(v ?? ""),
          renderActionButton: (o: any) => `<button>${o.label}</button>`,
          renderPillActionButton: (o: any) => `<button>${o.label}</button>`,
          renderActionToolbar: (b: string[]) => b.join(""),
        },
        setTimeout,
        clearTimeout,
        console,
        URLSearchParams,
        Date,
      };
      dashWin.window = dashWin;
      runInNewContext(readFileSync("js/dashboard-review.js", "utf8"), dashWin);
      runInNewContext(readFileSync("js/dashboard-admin.js", "utf8"), dashWin);
      // Let boot() complete
      for (let i = 0; i < 20 && !brandListEl.innerHTML.includes("Pengecualian: 201"); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert(brandListEl.innerHTML.includes("Pengecualian: 201"), "dashboard-admin boot rendered 201 exceptions count");
      assert(brandListEl.innerHTML.includes("dex-rev-000"), "dashboard-admin rendered first exception item.id");
      assert(brandListEl.innerHTML.includes("Muat pengecualian berikutnya"), "dashboard-admin rendered exception next button");

      // Click [data-exception-next] until exhausted (5 pages total: 50+50+50+50+1 = 201)
      let exClicks = 0;
      while ((brandListEl._buttons["data-exception-next"] || []).length > 0 && exClicks < 10) {
        const btn = brandListEl._buttons["data-exception-next"][0];
        const cur = btn.getAttribute("data-exception-next");
        const beforeCount = fetchedUrls.length;
        btn.click();
        for (let i = 0; i < 30 && fetchedUrls.length === beforeCount; i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await flushMicrotasks();
        await new Promise((r) => setTimeout(r, 10));
        assert(fetchedUrls.at(-1)?.includes(`exception_cursor=${encodeURIComponent(cur)}`), "clicked exception next used cursor");
        exClicks += 1;
      }
      assert.equal(exClicks, 4, "clicked exception next button 4 times through real dashboard-admin.js + dashboard-data.js");
      assert.equal((brandListEl._buttons["data-exception-next"] || []).length, 0, "final exception page has no next button (cursor null)");
      for (let i = 0; i < 201; i += 1) {
        const id = `dex-rev-${String(i).padStart(3, "0")}`;
        assert(brandListEl.innerHTML.includes(id), `exception ${id} retained in rendered dashboard DOM`);
      }

      // Click [data-brand-next] to load brand page 2 and assert BOTH brand pages and all 201 exceptions remain retained!
      assert((brandListEl._buttons["data-brand-next"] || []).length > 0, "brand page 1 has next button");
      const bBtn = brandListEl._buttons["data-brand-next"][0];
      const beforeBrandFetch = fetchedUrls.length;
      bBtn.click();
      for (let i = 0; i < 30 && fetchedUrls.length === beforeBrandFetch; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 10));
      assert(fetchedUrls.at(-1)?.includes("brand_cursor="), "clicked brand next used brand_cursor");
      assert(brandListEl.innerHTML.includes("Dex Brand 000"), "brand page 1 item retained after loadMoreBrands");
      assert(brandListEl.innerHTML.includes("Dex Brand 050"), "brand page 2 item loaded via real loadMoreBrands");
      assert(brandListEl.innerHTML.includes("dex-rev-200"), "all 201 exceptions preserved after loadMoreBrands");
    } finally {
      activeFakeDashboardActor = null;
      dashExSqlite.close();
    }

    // --- F3 round 5: unexpected listing_contacts on ownerless draft + full buyer-facing Indonesian summary labels ---
    {
      const f3r5 = createRealSchemaDb();
      const f3r5Db = makeD1(f3r5);
      try {
        const app1 = seedUser(f3r5, "applicant-1", ["franchisor"]);
        f3r5.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-1', 'PT Kopi', 'PIC Kopi', 'kopi@example.test', '+62', '081234500001', 'https://example.test/insta-marker', 'https://example.test/fb-marker', 'https://example.test/tt-marker', 'https://example.test/yt-marker', 'https://example.test/li-marker', 'SECRET-NIB-R5', 'registered', 'SECRET-HAKI-R5')").run();
        seedPending(f3r5, { id: "review-clean", franchiseId: "f-clean", slug: "brand-clean", brand: "Brand Clean", applicant: "applicant-1", profileId: "profile-1" });
        f3r5.prepare("UPDATE franchises SET omzet_monthly_idr = 50000000, royalty_percent = 5, hpp_percent = 40, net_profit_percent = 20 WHERE id = 'f-clean'").run();
        f3r5.prepare("UPDATE franchise_submission_reviews SET review_notes = 'SECRET-NOTE-R5' WHERE id = 'review-clean'").run();

        const escHtml = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c));
        const renderApplicant = (hist: any) => {
          const vm: Record<string, any> = {};
          vm.window = vm;
          runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), vm);
          return vm.FranchiseProfileApplicant.createRenderer(
            { data: { applicant_notices: [], application_history: [hist] } },
            { attr: escHtml, escapeHtml: escHtml },
          ).noticesPanel();
        };

        // 4) Clean draft renders Instagram, Perkiraan omzet bulanan, Royalti, all socials/figures, and keeps notes/HAKI/NIB private
        activeFakeActor = app1 as never;
        const cleanGet1 = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-f3r5" } }),
          env: { franchise_db: f3r5Db },
        }));
        const cleanHist1 = cleanGet1.body.application_history.find((item: any) => item.review_id === "review-clean");
        const cleanHtml1 = renderApplicant(cleanHist1);
        assert(cleanHtml1.includes("Instagram") && cleanHtml1.includes("https://example.test/insta-marker"), "Instagram rendered in declaration form");
        assert(cleanHtml1.includes("Facebook") && cleanHtml1.includes("https://example.test/fb-marker"), "Facebook rendered");
        assert(cleanHtml1.includes("TikTok") && cleanHtml1.includes("https://example.test/tt-marker"), "TikTok rendered");
        assert(cleanHtml1.includes("YouTube") && cleanHtml1.includes("https://example.test/yt-marker"), "YouTube rendered");
        assert(cleanHtml1.includes("LinkedIn") && cleanHtml1.includes("https://example.test/li-marker"), "LinkedIn rendered");
        assert(cleanHtml1.includes("Perkiraan omzet bulanan") && cleanHtml1.includes("50000000"), "Perkiraan omzet bulanan rendered");
        assert(cleanHtml1.includes("Royalti") && cleanHtml1.includes("5"), "Royalti rendered");
        assert(!cleanHtml1.includes("SECRET-NOTE-R5") && !cleanHtml1.includes("SECRET-HAKI-R5") && !cleanHtml1.includes("SECRET-NIB-R5"), "review notes, HAKI and NIB kept private");

        // Changing only instagram_url produces 409 conflict and rotates version
        f3r5.prepare("UPDATE franchisor_profiles SET instagram_url = 'https://example.test/insta-updated' WHERE id = 'profile-1'").run();
        const staleSocialPost = await response(profileHandlers.onRequestPost({
          request: new Request("https://franchisee.id/profile-data", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer fake-f3r5" },
            body: JSON.stringify({
              action: "declare_pending_brand",
              review_id: "review-clean",
              declare_authority: true,
              declare_truth: true,
              wording_version: VERSION,
              declaration_version: cleanHist1.declaration_version,
            }),
          }),
          env: { franchise_db: f3r5Db },
        }));
        assert.equal(staleSocialPost.code, 409, "changing instagram_url invalidates old declaration version");
        const cleanGet2 = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-f3r5" } }),
          env: { franchise_db: f3r5Db },
        }));
        const cleanHist2 = cleanGet2.body.application_history.find((item: any) => item.review_id === "review-clean");
        assert.notEqual(cleanHist2.declaration_version, cleanHist1.declaration_version);
        assert(renderApplicant(cleanHist2).includes("https://example.test/insta-updated"));

        // 1) Unexpected listing_contacts inserted BEFORE GET -> private owner exception, no declaration form, unseen contact hidden
        seedPending(f3r5, { id: "review-before-get", franchiseId: "f-before-get", slug: "brand-before-get", brand: "Brand Before Get", applicant: "applicant-1", profileId: "profile-1" });
        f3r5.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, email_contact, whatsapp, country_code) VALUES ('f-before-get', 'applicant-1', 'PT Other', 'unseen-before@example.test', '081298761234', '+62')").run();
        const dashEx = await getPendingBrandSubmissions(f3r5Db as never, {});
        const beforeEx = dashEx.exceptions.items.find((row: any) => row.id === "review-before-get");
        assert(beforeEx, "unexpected listing_contacts must appear in private owner exceptions");
        assert.equal(beforeEx.reason_label, "Kontak pengajuan perlu diperiksa pengelola");
        assert(!JSON.stringify(beforeEx).includes("unseen-before@example.test"), "unexpected contact must not be exposed in exception");
        const beforeGet = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-f3r5" } }),
          env: { franchise_db: f3r5Db },
        }));
        const beforeHist = beforeGet.body.application_history.find((item: any) => item.review_id === "review-before-get");
        assert.equal(beforeHist.awaiting_declaration, false, "no declaration form for unexpected contact draft");
        assert.equal(beforeHist.status_label, "Kontak pengajuan perlu diperiksa pengelola");
        assert.equal(beforeHist.declaration_summary, null);
        assert(!JSON.stringify(beforeHist).includes("unseen-before@example.test"));
        assert(!renderApplicant(beforeHist).includes("data-declare-pending-form"));

        // 2) Unexpected listing_contacts inserted BETWEEN GET and POST -> 409, zero writes, draft & review untouched
        seedPending(f3r5, { id: "review-mid", franchiseId: "f-mid", slug: "brand-mid", brand: "Brand Mid", applicant: "applicant-1", profileId: "profile-1" });
        const midGet = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-f3r5" } }),
          env: { franchise_db: f3r5Db },
        }));
        const midHist = midGet.body.application_history.find((item: any) => item.review_id === "review-mid");
        assert.equal(midHist.awaiting_declaration, true);
        f3r5.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, email_contact, whatsapp, country_code) VALUES ('f-mid', 'applicant-1', 'PT Mid', 'unseen-mid@example.test', '081298761235', '+62')").run();
        const midPost = await response(profileHandlers.onRequestPost({
          request: new Request("https://franchisee.id/profile-data", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer fake-f3r5" },
            body: JSON.stringify({
              action: "declare_pending_brand",
              review_id: "review-mid",
              declare_authority: true,
              declare_truth: true,
              wording_version: VERSION,
              declaration_version: midHist.declaration_version,
            }),
          }),
          env: { franchise_db: f3r5Db },
        }));
        assert.equal(midPost.code, 409, "late listing_contacts between GET and POST must return 409");
        assert.equal(midPost.body.message, PENDING_DATA_CHANGED_MESSAGE);
        assert.equal(count(f3r5, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-mid'"), 0);
        assert.equal(count(f3r5, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'f-mid'"), 0);
        assert.equal(count(f3r5, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-mid'"), 0);
        assert.equal(f3r5.prepare("SELECT status FROM franchises WHERE id = 'f-mid'").get().status, "pending_review");
        assert.equal(f3r5.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-mid'").get().status, "pending");

        // 3) Unexpected listing_contacts inserted IMMEDIATELY BEFORE db.batch -> 409, zero writes, draft & review untouched
        seedPending(f3r5, { id: "review-batch", franchiseId: "f-batch", slug: "brand-batch", brand: "Brand Batch", applicant: "applicant-1", profileId: "profile-1" });
        const batchGet = await response(profileHandlers.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-f3r5" } }),
          env: { franchise_db: f3r5Db },
        }));
        const batchHist = batchGet.body.application_history.find((item: any) => item.review_id === "review-batch");
        let injectedBatch = false;
        const batchRaceDb = {
          prepare: f3r5Db.prepare,
          async batch(stmts: unknown[]) {
            if (!injectedBatch) {
              injectedBatch = true;
              f3r5.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, email_contact, whatsapp, country_code) VALUES ('f-batch', 'applicant-1', 'PT Batch', 'unseen-batch@example.test', '081298761236', '+62')").run();
            }
            return f3r5Db.batch(stmts as never);
          },
        };
        const batchPost = await response(profileHandlers.onRequestPost({
          request: new Request("https://franchisee.id/profile-data", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer fake-f3r5" },
            body: JSON.stringify({
              action: "declare_pending_brand",
              review_id: "review-batch",
              declare_authority: true,
              declare_truth: true,
              wording_version: VERSION,
              declaration_version: batchHist.declaration_version,
            }),
          }),
          env: { franchise_db: batchRaceDb },
        }));
        assert.equal(batchPost.code, 409, "late listing_contacts immediately before batch must return 409");
        assert.equal(batchPost.body.message, PENDING_DATA_CHANGED_MESSAGE);
        assert.equal(count(f3r5, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-batch'"), 0);
        assert.equal(count(f3r5, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'f-batch'"), 0);
        assert.equal(count(f3r5, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-batch'"), 0);
        assert.equal(f3r5.prepare("SELECT status FROM franchises WHERE id = 'f-batch'").get().status, "pending_review");
        assert.equal(f3r5.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-batch'").get().status, "pending");
      } finally {
        activeFakeActor = null;
        f3r5.close();
      }
    }

    // --- F3 round 6 redesign: materialize confirmed pending contact (+91 08123456789 -> 918123456789) ---
    {
      const { renderDetailPage } = req("../src/lib/franchise-static") as {
        renderDetailPage: (row: Record<string, any>) => string;
      };
      const { D1FranchiseRowSchema } = req("../src/lib/shared-schemas") as {
        D1FranchiseRowSchema: { parse: (row: Record<string, any>) => Record<string, any> };
      };
      const { onRequestGet: getFranchises } = req("../functions/get-franchises.js") as {
        onRequestGet: (ctx: unknown) => Promise<Response>;
      };

      const runPendingMaterializeCase = async (label: string, opts: {
        withAttempt?: boolean;
        phone?: string | null;
        expectedPhoneAfter?: string | null;
        failContactInsert?: boolean;
        lateContactBeforeBatch?: boolean;
      }) => {
        const s = createRealSchemaDb();
        const d = makeD1(s);
        try {
          const app1 = seedUser(s, "applicant-1", ["franchisor"]);
          seedUser(s, "applicant-2", ["franchisor"]);
          s.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-1', 'PT Uji', 'PIC Uji', 'kopi@example.test', '+91', '08123456789', 'NIB1', 'registered', 'IDM0001')").run();
          s.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('profile-2', 'applicant-2', 'PT Lain', 'PIC Lain', 'lain@example.test', '+62', '081234500002')").run();
          seedPending(s, { id: "review-nov", franchiseId: "f-nov", slug: "brand-november", brand: "Brand November", applicant: "applicant-1", profileId: "profile-1" });
          if (opts.phone !== undefined) {
            s.prepare("UPDATE franchises SET phone = ? WHERE id = 'f-nov'").run(opts.phone);
          }
          if (opts.withAttempt) {
            s.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('att-nov-exist', 'applicant-1', 'profile-1', 'f-nov', 'PUBNOVEX', 'brand', '{}', ?, 'pending')").run("c".repeat(64));
          }
          if (opts.failContactInsert) {
            s.exec("CREATE TRIGGER fail_lc_insert BEFORE INSERT ON listing_contacts BEGIN SELECT RAISE(ABORT, 'CONSTRAINT_INJECTED_LC_FAIL'); END;");
          }

          activeFakeActor = app1 as never;
          const getRes = await response(profileHandlers.onRequestGet({
            request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-r6" } }),
            env: { franchise_db: d },
          }));
          const hist = getRes.body.application_history.find((item: any) => item.review_id === "review-nov");
          assert.equal(hist.declaration_summary.contact.country_code, "+91", `${label}: form summary country_code`);
          assert.equal(hist.declaration_summary.contact.whatsapp, "08123456789", `${label}: form summary whatsapp`);
          const vmWin: Record<string, any> = {};
          vmWin.window = vmWin;
          runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), vmWin);
          const formHtml = vmWin.FranchiseProfileApplicant.createRenderer(
            { data: { applicant_notices: [], application_history: [hist] } },
            { attr: (v: unknown) => String(v ?? ""), escapeHtml: (v: unknown) => String(v ?? "") },
          ).noticesPanel();
          assert(formHtml.includes("+91") && formHtml.includes("08123456789"), `${label}: rendered applicant form shows +91 and 08123456789`);

          let injected = false;
          const targetDb = opts.lateContactBeforeBatch
            ? {
              prepare: d.prepare,
              async batch(stmts: unknown[]) {
                if (!injected) {
                  injected = true;
                  s.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-nov', 'applicant-2', 'PT Unexpected', 'PIC Unexpected', 'unexpected@example.test', '+62', '6281999999999')").run();
                }
                return d.batch(stmts as never);
              },
            }
            : d;

          const postRes = await response(profileHandlers.onRequestPost({
            request: new Request("https://franchisee.id/profile-data", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer fake-r6" },
              body: JSON.stringify({
                action: "declare_pending_brand",
                review_id: "review-nov",
                declare_authority: true,
                declare_truth: true,
                wording_version: VERSION,
                declaration_version: hist.declaration_version,
              }),
            }),
            env: { franchise_db: targetDb },
          }));

          if (opts.failContactInsert || opts.lateContactBeforeBatch) {
            assert.equal(postRes.code, 409, `${label}: expected 409 rollback`);
            assert.equal(s.prepare("SELECT status FROM franchises WHERE id = 'f-nov'").get().status, "pending_review");
            assert.equal(s.prepare("SELECT owner_user_id FROM franchises WHERE id = 'f-nov'").get().owner_user_id, null);
            assert.equal(s.prepare("SELECT status FROM franchise_submission_reviews WHERE id = 'review-nov'").get().status, "pending");
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-nov'"), 0);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-nov'"), 0);
            if (opts.failContactInsert) {
              assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_contacts WHERE franchise_id = 'f-nov'"), 0);
            }
            if (opts.lateContactBeforeBatch) {
              assert.equal(s.prepare("SELECT email_contact FROM listing_contacts WHERE franchise_id = 'f-nov'").get().email_contact, "unexpected@example.test", "unexpected row must never be overwritten");
            }
            return;
          }

          assert.equal(postRes.code, 200, `${label}: declare_pending_brand succeeded`);
          // Shared profile untouched
          const profAfter = s.prepare("SELECT country_code, whatsapp FROM franchisor_profiles WHERE id = 'profile-1'").get();
          assert.equal(profAfter.country_code, "+91", `${label}: shared profile country_code untouched`);
          assert.equal(profAfter.whatsapp, "08123456789", `${label}: shared profile whatsapp untouched`);

          // Materialized listing_contacts row has normalized pair and owner
          const lc = s.prepare("SELECT * FROM listing_contacts WHERE franchise_id = 'f-nov'").get();
          assert(lc, `${label}: listing_contacts row must be materialized`);
          assert.equal(lc.owner_user_id, "applicant-1");
          assert.equal(lc.country_code, "+91");
          assert.equal(lc.whatsapp, "918123456789");
          assert.equal(lc.email_contact, "kopi@example.test");
          assert.equal(lc.company_name, "PT Uji");
          assert.equal(lc.pic_name, "PIC Uji");

          // Attempt has normalized digits
          const att = s.prepare("SELECT * FROM franchisor_submission_attempts WHERE franchise_id = 'f-nov'").get();
          assert.equal(att.whatsapp, "918123456789");
          if (opts.withAttempt) assert.equal(att.id, "att-nov-exist");

          // Copied phone sync / NULL / landline preservation
          assert.equal(s.prepare("SELECT phone FROM franchises WHERE id = 'f-nov'").get().phone, opts.expectedPhoneAfter ?? null, `${label}: franchises.phone expectation`);

          // BUILD_SQL export + get-franchises API + both rendered detail hrefs agree on +91 8123456789
          const buildRow = s.prepare(BUILD_SQL).all().find((r: any) => r.id === "f-nov");
          assert(buildRow, `${label}: BUILD_SQL must include f-nov`);
          assert.equal(buildRow.whatsapp, "918123456789", `${label}: BUILD_SQL whatsapp`);
          const apiRes = await response(getFranchises({
            request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
            env: { franchise_db: d },
          } as never));
          const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === "f-nov");
          assert(apiRow, `${label}: API must include f-nov`);
          assert.equal(apiRow.phone ?? null, opts.expectedPhoneAfter ?? null, `${label}: API phone`);
          assert(!JSON.stringify(apiRow).includes("08123456789") && !JSON.stringify(apiRow).includes("628123456789"), `${label}: API must not expose unnormalized or +62 phone`);
          const html = renderDetailPage(D1FranchiseRowSchema.parse(buildRow));
          const hrefs = Array.from(html.matchAll(/href="((?:https:\/\/wa\.me\/|tel:)[^"]+)"/g), (m) => m[1]);
          assert(hrefs.includes("https://wa.me/918123456789"), `${label}: floating wa.me/918123456789 missing, got ${JSON.stringify(hrefs)}`);
          assert(hrefs.includes("tel:+918123456789"), `${label}: tel:+918123456789 missing, got ${JSON.stringify(hrefs)}`);
          assert(!html.includes("wa.me/628123456789") && !html.includes("tel:+628123456789"), `${label}: must not emit +62 link`);
          if (opts.expectedPhoneAfter === "0215551234") {
            assert(hrefs.includes("tel:+62215551234"), `${label}: independent landline link preserved`);
          }

          // One declaration, one rebuild, one listing_contacts row, exact replay
          assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-nov'"), 1);
          assert.equal(count(s, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-nov'"), 1);
          assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_contacts WHERE franchise_id = 'f-nov'"), 1);
          const replayRes = await response(profileHandlers.onRequestPost({
            request: new Request("https://franchisee.id/profile-data", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer fake-r6" },
              body: JSON.stringify({
                action: "declare_pending_brand",
                review_id: "review-nov",
                declare_authority: true,
                declare_truth: true,
                wording_version: VERSION,
                declaration_version: "0".repeat(64),
              }),
            }),
            env: { franchise_db: d },
          }));
          assert.equal(replayRes.code, 200);
          assert.equal(replayRes.body.replayed, true);
          assert.equal(replayRes.body.attempt_id, postRes.body.attempt_id);
          assert.equal(replayRes.body.id, postRes.body.id);
          assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_contacts WHERE franchise_id = 'f-nov'"), 1);
          assert.equal(count(s, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-nov'"), 1);
        } finally {
          activeFakeActor = null;
          s.close();
        }
      };

      await runPendingMaterializeCase("nov-no-attempt-null-phone", { withAttempt: false, phone: null, expectedPhoneAfter: null });
      await runPendingMaterializeCase("nov-with-attempt-null-phone", { withAttempt: true, phone: null, expectedPhoneAfter: null });
      await runPendingMaterializeCase("nov-copied-phone", { withAttempt: false, phone: "08123456789", expectedPhoneAfter: "918123456789" });
      await runPendingMaterializeCase("nov-independent-landline", { withAttempt: false, phone: "0215551234", expectedPhoneAfter: "0215551234" });
      await runPendingMaterializeCase("nov-failed-contact-insert", { withAttempt: false, failContactInsert: true });
      await runPendingMaterializeCase("nov-late-contact-before-batch", { withAttempt: false, lateContactBeforeBatch: true });

      // --- Round 7 F3 acceptance tests ---
      const runR7PendingCase = async (label: string, opts: {
        cc: string;
        profileWa: string;
        phone: string | null;
        withAttempt?: boolean;
        expectCode: number;
        expectedDest?: string;
        expectedPhoneAfter?: string | null;
        expectError?: string;
        expectField?: string;
      }) => {
        const s = createRealSchemaDb();
        const d = makeD1(s);
        try {
          const app1 = seedUser(s, "applicant-1", ["franchisor"]);
          seedUser(s, "admin-1", ["admin"]);
          s.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-1', 'PT Uji', 'PIC Uji', 'kopi@example.test', ?, ?, 'NIB1', 'registered', 'IDM0001')").run(opts.cc, opts.profileWa);
          seedPending(s, { id: "review-nov", franchiseId: "f-nov", slug: "brand-november", brand: "Brand November", applicant: "applicant-1", profileId: "profile-1" });
          s.prepare("UPDATE franchises SET phone = ? WHERE id = 'f-nov'").run(opts.phone);
          if (opts.withAttempt) {
            s.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('att-r7-exist', 'applicant-1', 'profile-1', 'f-nov', 'PUBR7EX', 'brand', '{}', ?, 'pending')").run("d".repeat(64));
          }

          activeFakeActor = app1 as never;
          const getRes = await response(profileHandlers.onRequestGet({
            request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-r7" } }),
            env: { franchise_db: d },
          }));
          const hist = getRes.body.application_history.find((item: any) => item.review_id === "review-nov");
          assert(hist, `${label}: history entry missing`);
          assert.equal(hist.declaration_summary.contact.country_code, opts.cc);
          assert.equal(hist.declaration_summary.contact.whatsapp, opts.profileWa);
          assert.equal(hist.declaration_summary.contact.phone, opts.phone);

          if (opts.expectCode !== 200) {
            assert(hist.declaration_summary.missing_fields.includes("whatsapp"), `${label}: summary must mark whatsapp incomplete, got ${JSON.stringify(hist.declaration_summary.missing_fields)}`);
            const dash = await getPendingBrandSubmissions(d as never, { status: "exceptions" });
            assert(dash.exceptions.items.some((row: any) => row.review_id === "review-nov" && (row.missing_fields || []).includes("whatsapp")), `${label}: ambiguous draft must appear in dashboard incomplete-contact exceptions`);
          }

          const postRes = await response(profileHandlers.onRequestPost({
            request: new Request("https://franchisee.id/profile-data", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer fake-r7" },
              body: JSON.stringify({
                action: "declare_pending_brand",
                review_id: "review-nov",
                declare_authority: true,
                declare_truth: true,
                wording_version: VERSION,
                declaration_version: hist.declaration_version,
              }),
            }),
            env: { franchise_db: d },
          }));
          assert.equal(postRes.code, opts.expectCode, `${label}: expected HTTP ${opts.expectCode}, got ${postRes.code} (${JSON.stringify(postRes.body)})`);
          if (opts.expectCode !== 200) {
            assert.equal(postRes.body.error, opts.expectError || "VALIDATION_ERROR");
            assert.equal(postRes.body.field, opts.expectField || "whatsapp");
            assert.equal(postRes.body.message, "Periksa nomor WhatsApp dan kode negara.");
            assert.equal(s.prepare("SELECT status FROM franchises WHERE id = 'f-nov'").get().status, "pending_review");
            assert.equal(s.prepare("SELECT owner_user_id FROM franchises WHERE id = 'f-nov'").get().owner_user_id, null);
            assert.equal(s.prepare("SELECT phone FROM franchises WHERE id = 'f-nov'").get().phone, opts.phone);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_contacts WHERE franchise_id = 'f-nov'"), 0);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = 'f-nov'"), 0);
            return;
          }

          const dest = opts.expectedDest!;
          const lc = s.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = 'f-nov'").get();
          assert.equal(lc.country_code, opts.cc, `${label}: listing_contacts country_code`);
          assert.equal(lc.whatsapp, dest, `${label}: listing_contacts whatsapp`);
          const att = s.prepare("SELECT id, whatsapp FROM franchisor_submission_attempts WHERE franchise_id = 'f-nov'").get();
          assert.equal(att.whatsapp, dest, `${label}: attempt whatsapp`);
          if (opts.withAttempt) assert.equal(att.id, "att-r7-exist");
          assert.equal(s.prepare("SELECT phone FROM franchises WHERE id = 'f-nov'").get().phone, opts.expectedPhoneAfter ?? null, `${label}: copied phone`);
          // Shared profile untouched
          const prof = s.prepare("SELECT country_code, whatsapp FROM franchisor_profiles WHERE id = 'profile-1'").get();
          assert.equal(prof.country_code, opts.cc);
          assert.equal(prof.whatsapp, opts.profileWa);
          // Export + API + both rendered links
          const buildRow = s.prepare(BUILD_SQL).all().find((r: any) => r.id === "f-nov");
          assert.equal(buildRow.whatsapp, dest, `${label}: BUILD_SQL whatsapp`);
          assert.equal(buildRow.phone ?? null, opts.expectedPhoneAfter ?? null, `${label}: BUILD_SQL phone`);
          const apiRes = await response(getFranchises({
            request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
            env: { franchise_db: d },
          } as never));
          const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === "f-nov");
          assert.equal(apiRow.phone ?? null, opts.expectedPhoneAfter ?? null, `${label}: API phone`);
          const html = renderDetailPage(D1FranchiseRowSchema.parse(buildRow));
          const hrefs = Array.from(html.matchAll(/href="((?:https:\/\/wa\.me\/|tel:)[^"]+)"/g), (m) => m[1]);
          assert.deepEqual(hrefs.sort(), [`https://wa.me/${dest}`, `tel:+${dest}`].sort(), `${label}: rendered hrefs mismatch: ${JSON.stringify(hrefs)}`);
          assert.equal(s.prepare("PRAGMA foreign_key_check").all().length, 0);
        } finally {
          activeFakeActor = null;
          s.close();
        }
      };

      // Corroborated Myanmar pair with and without existing attempt
      await runR7PendingCase("r7-mm-corroborated-no-att", { cc: "+95", profileWa: "9591234567", phone: "+9591234567", withAttempt: false, expectCode: 200, expectedDest: "9591234567", expectedPhoneAfter: "9591234567" });
      await runR7PendingCase("r7-mm-corroborated-with-att", { cc: "+95", profileWa: "9591234567", phone: "+9591234567", withAttempt: true, expectCode: 200, expectedDest: "9591234567", expectedPhoneAfter: "9591234567" });
      // India trunk-prefixed copy with and without existing attempt
      await runR7PendingCase("r7-in-trunk-no-att", { cc: "+91", profileWa: "9123456789", phone: "09123456789", withAttempt: false, expectCode: 200, expectedDest: "919123456789", expectedPhoneAfter: "919123456789" });
      await runR7PendingCase("r7-in-trunk-with-att", { cc: "+91", profileWa: "9123456789", phone: "09123456789", withAttempt: true, expectCode: 200, expectedDest: "919123456789", expectedPhoneAfter: "919123456789" });
      // Ambiguous bare Myanmar without corroboration -> incomplete-contact exception & 400 refusal
      await runR7PendingCase("r7-mm-ambiguous-no-phone", { cc: "+95", profileWa: "9591234567", phone: null, expectCode: 400, expectError: "VALIDATION_ERROR", expectField: "whatsapp" });
      // Ambiguous bare Myanmar with conflicting explicit phone -> stays ambiguous & phone untouched
      await runR7PendingCase("r7-mm-ambiguous-conflict-phone", { cc: "+95", profileWa: "9591234567", phone: "+9599999999", expectCode: 400, expectError: "VALIDATION_ERROR", expectField: "whatsapp" });

      // --- Round 8 F3 acceptance tests ---
      const runR8PendingCase = async (label: string, opts: {
        cc: string;
        profileWa: string;
        phone: string | null;
        withAttempt?: boolean;
        expectCode: number;
        expectedDest?: string;
        expectedPhoneAfter?: string | null;
        expectedHrefs?: string[];
        exactHrefs?: boolean;
        forbiddenHrefs?: string[];
        expectError?: string;
        expectField?: string;
      }) => {
        const s = createRealSchemaDb();
        const d = makeD1(s);
        try {
          const app1 = seedUser(s, "applicant-1", ["franchisor"]);
          seedUser(s, "admin-1", ["admin"]);
          s.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, nib_number, haki_status, haki_number) VALUES ('profile-1', 'applicant-1', 'PT Uji', 'PIC Uji', 'kopi@example.test', ?, ?, 'NIB1', 'registered', 'IDM0001')").run(opts.cc, opts.profileWa);
          seedPending(s, { id: "review-nov", franchiseId: "f-nov", slug: "brand-november", brand: "Brand November", applicant: "applicant-1", profileId: "profile-1" });
          s.prepare("UPDATE franchises SET phone = ? WHERE id = 'f-nov'").run(opts.phone);
          if (opts.withAttempt) {
            s.prepare("INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, payload_json, fingerprint, status) VALUES ('att-r8-exist', 'applicant-1', 'profile-1', 'f-nov', 'PUBR8EX', 'brand', '{}', ?, 'pending')").run("e".repeat(64));
          }

          activeFakeActor = app1 as never;
          const beforeFranchise = s.prepare("SELECT * FROM franchises WHERE id = 'f-nov'").get();
          const beforeReview = s.prepare("SELECT * FROM franchise_submission_reviews WHERE id = 'review-nov'").get();
          const beforeAudits = count(s, "SELECT COUNT(*) AS n FROM audit_events");
          const beforeRebuilds = count(s, "SELECT COUNT(*) AS n FROM site_rebuild_requests");
          const beforeDecls = count(s, "SELECT COUNT(*) AS n FROM listing_declarations");
          const beforeContacts = count(s, "SELECT COUNT(*) AS n FROM listing_contacts");

          const getRes = await response(profileHandlers.onRequestGet({
            request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-r8" } }),
            env: { franchise_db: d },
          }));
          const hist = getRes.body.application_history.find((item: any) => item.review_id === "review-nov");
          assert(hist, `${label}: history entry missing`);
          // Summary must retain raw stored values
          assert.equal(hist.declaration_summary.contact.country_code, opts.cc);
          assert.equal(hist.declaration_summary.contact.whatsapp, opts.profileWa);
          assert.equal(hist.declaration_summary.contact.phone, opts.phone);

          if (opts.expectCode !== 200) {
            assert(hist.declaration_summary.missing_fields.includes("whatsapp"), `${label}: summary must mark whatsapp incomplete, got ${JSON.stringify(hist.declaration_summary.missing_fields)}`);
            const dash = await getPendingBrandSubmissions(d as never, { status: "exceptions" });
            assert(dash.exceptions.items.some((row: any) => row.review_id === "review-nov" && (row.missing_fields || []).includes("whatsapp")), `${label}: unresolved draft must appear in dashboard incomplete-contact exceptions`);
          } else {
            assert(!hist.declaration_summary.missing_fields.includes("whatsapp"), `${label}: successful draft must not mark whatsapp incomplete, got ${JSON.stringify(hist.declaration_summary.missing_fields)}`);
            const dash = await getPendingBrandSubmissions(d as never, { status: "exceptions" });
            assert(!dash.exceptions.items.some((row: any) => row.review_id === "review-nov"), `${label}: successful draft must be absent from exceptions`);
          }

          const postRes = await response(profileHandlers.onRequestPost({
            request: new Request("https://franchisee.id/profile-data", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer fake-r8" },
              body: JSON.stringify({
                action: "declare_pending_brand",
                review_id: "review-nov",
                declare_authority: true,
                declare_truth: true,
                wording_version: VERSION,
                declaration_version: hist.declaration_version,
              }),
            }),
            env: { franchise_db: d },
          }));
          assert.equal(postRes.code, opts.expectCode, `${label}: expected HTTP ${opts.expectCode}, got ${postRes.code} (${JSON.stringify(postRes.body)})`);
          if (opts.expectCode !== 200) {
            assert.equal(postRes.body.error, opts.expectError || "VALIDATION_ERROR");
            assert.equal(postRes.body.field, opts.expectField || "whatsapp");
            assert.equal(postRes.body.message, "Periksa nomor WhatsApp dan kode negara.");
            assert.deepEqual(s.prepare("SELECT * FROM franchises WHERE id = 'f-nov'").get(), beforeFranchise);
            assert.deepEqual(s.prepare("SELECT * FROM franchise_submission_reviews WHERE id = 'review-nov'").get(), beforeReview);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM audit_events"), beforeAudits);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM site_rebuild_requests"), beforeRebuilds);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_declarations"), beforeDecls);
            assert.equal(count(s, "SELECT COUNT(*) AS n FROM listing_contacts"), beforeContacts);
            return;
          }

          const dest = opts.expectedDest!;
          const lc = s.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = 'f-nov'").get();
          assert.equal(lc.country_code, opts.cc, `${label}: listing_contacts country_code`);
          assert.equal(lc.whatsapp, dest, `${label}: listing_contacts whatsapp`);
          const att = s.prepare("SELECT id, whatsapp FROM franchisor_submission_attempts WHERE franchise_id = 'f-nov'").get();
          assert.equal(att.whatsapp, dest, `${label}: attempt whatsapp`);
          if (opts.withAttempt) assert.equal(att.id, "att-r8-exist");
          assert.equal(s.prepare("SELECT phone FROM franchises WHERE id = 'f-nov'").get().phone, opts.expectedPhoneAfter ?? null, `${label}: phone after`);
          // Shared profile untouched
          const prof = s.prepare("SELECT country_code, whatsapp FROM franchisor_profiles WHERE id = 'profile-1'").get();
          assert.equal(prof.country_code, opts.cc);
          assert.equal(prof.whatsapp, opts.profileWa);
          // Export + API + rendered links
          const buildRow = s.prepare(BUILD_SQL).all().find((r: any) => r.id === "f-nov");
          assert.equal(buildRow.whatsapp, dest, `${label}: BUILD_SQL whatsapp`);
          assert.equal(buildRow.phone ?? null, opts.expectedPhoneAfter ?? null, `${label}: BUILD_SQL phone`);
          const apiRes = await response(getFranchises({
            request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
            env: { franchise_db: d },
          } as never));
          const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === "f-nov");
          assert.equal(apiRow.phone ?? null, opts.expectedPhoneAfter ?? null, `${label}: API phone`);
          const html = renderDetailPage(D1FranchiseRowSchema.parse(buildRow));
          const hrefs = Array.from(html.matchAll(/href="((?:https:\/\/wa\.me\/|tel:)[^"]+)"/g), (m) => m[1]);
          const expectedHrefs = opts.expectedHrefs || [`https://wa.me/${dest}`, `tel:+${dest}`];
          for (const reqHref of expectedHrefs) {
            assert(hrefs.includes(reqHref), `${label}: missing href ${reqHref} in ${JSON.stringify(hrefs)}`);
          }
          for (const badHref of opts.forbiddenHrefs || ["tel:+628123456789"]) {
            assert(!hrefs.includes(badHref), `${label}: forbidden href ${badHref} found in ${JSON.stringify(hrefs)}`);
          }
          if (!opts.expectedHrefs || opts.exactHrefs) {
            assert.deepEqual([...new Set(hrefs)].sort(), [...new Set(expectedHrefs)].sort(), `${label}: exact hrefs mismatch: ${JSON.stringify(hrefs)}`);
          }
          assert.equal(s.prepare("PRAGMA foreign_key_check").all().length, 0);
        } finally {
          activeFakeActor = null;
          s.close();
        }
      };

      // Both labeled India forms with and without a prior attempt
      await runR8PendingCase("r8-in-prefix-no-att", { cc: "+91", profileWa: "08123456789", phone: "WA: 0812 3456 789", withAttempt: false, expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "918123456789" });
      await runR8PendingCase("r8-in-prefix-with-att", { cc: "+91", profileWa: "08123456789", phone: "WA: 0812 3456 789", withAttempt: true, expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "918123456789" });
      await runR8PendingCase("r8-in-suffix-no-att", { cc: "+91", profileWa: "08123456789", phone: "08123456789 (WhatsApp)", withAttempt: false, expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "918123456789" });
      await runR8PendingCase("r8-in-suffix-with-att", { cc: "+91", profileWa: "08123456789", phone: "08123456789 (WhatsApp)", withAttempt: true, expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "918123456789" });
      // Unlabelled control
      await runR8PendingCase("r8-in-unlabelled", { cc: "+91", profileWa: "08123456789", phone: "08123456789", expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "918123456789" });
      // Independent landline preserved
      await runR8PendingCase("r8-in-landline", { cc: "+91", profileWa: "08123456789", phone: "0215551234", expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "0215551234", expectedHrefs: ["https://wa.me/918123456789", "tel:+918123456789", "tel:+62215551234"] });
      // Conflicting explicit international phone preserved
      await runR8PendingCase("r8-in-explicit-id", { cc: "+91", profileWa: "08123456789", phone: "+62 8123456789", expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "+62 8123456789", expectedHrefs: ["https://wa.me/918123456789", "tel:+918123456789", "tel:+628123456789"], forbiddenHrefs: [] });
      // Labeled copy followed by / 0215551234 -> copy synced, landline & delimiter preserved
      await runR8PendingCase("r8-in-list-copy-landline", { cc: "+91", profileWa: "08123456789", phone: "WA: 0812 3456 789 / 0215551234", expectCode: 200, expectedDest: "918123456789", expectedPhoneAfter: "918123456789 / 0215551234", expectedHrefs: ["https://wa.me/918123456789", "tel:+918123456789", "tel:+62215551234"] });
      // Unresolved input (adjacent numbers without delimiter / unrecognized label around copy) -> exception + 400 + zero writes
      await runR8PendingCase("r8-in-unresolved-adjacent", { cc: "+91", profileWa: "08123456789", phone: "08123456789 0215551234", expectCode: 400, expectError: "VALIDATION_ERROR", expectField: "whatsapp" });
      await runR8PendingCase("r8-in-unresolved-nocolon", { cc: "+91", profileWa: "08123456789", phone: "WA 08123456789", expectCode: 400, expectError: "VALIDATION_ERROR", expectField: "whatsapp" });

      // --- Round 9 pending declaration acceptance tests (Findings 2 & 3) ---
      for (const withAttempt of [false, true]) {
        await runR8PendingCase(`r9-office-${withAttempt ? "att" : "noatt"}`, {
          withAttempt, cc: "+855", profileWa: "+855215551234",
          phone: "0215551234 (Kantor)", expectCode: 200,
          expectedDest: "855215551234", expectedPhoneAfter: "0215551234 (Kantor)",
          expectedHrefs: ["https://wa.me/855215551234", "tel:+855215551234", "tel:+62215551234"],
        });
        for (const prefix of ["", "WA: 0812 3456 789 / "]) {
          const separate = "+62 (0)812 3456 7800";
          await runR8PendingCase(`r9-other-country-${withAttempt ? "att" : "noatt"}-${prefix ? "list" : "solo"}`, {
            withAttempt, cc: "+91", profileWa: "08123456789",
            phone: prefix + separate, expectCode: 200, expectedDest: "918123456789",
            expectedPhoneAfter: (prefix ? "918123456789 / " : "") + separate,
            expectedHrefs: ["https://wa.me/918123456789", "tel:+918123456789", "tel:+6281234567800"],
          });
        }
        // Round 10: low-variety Singapore phone must stay independent of Indian WA (display filter must not decide persistence)
        for (const phone of ["6565655656", "+65 6565 5656", "0065 6565 5656"]) {
          await runR8PendingCase(`r10-sg-in-${withAttempt ? "att" : "noatt"}-${phone.replace(/\W+/g, "_")}`, {
            withAttempt,
            cc: "+91",
            profileWa: "+916565655656",
            phone,
            expectCode: 200,
            expectedDest: "916565655656",
            expectedPhoneAfter: phone,
            expectedHrefs: ["https://wa.me/916565655656", "tel:+916565655656"],
          });
        }
        // Round 11: compact 00 prefix must not bypass display variety filter on static detail page
        await runR8PendingCase(`r11-sg-00-compact-${withAttempt ? "att" : "noatt"}`, {
          withAttempt,
          cc: "+91",
          profileWa: "+916565655656",
          phone: "006565655656",
          expectCode: 200,
          expectedDest: "916565655656",
          expectedPhoneAfter: "006565655656",
          expectedHrefs: ["https://wa.me/916565655656", "tel:+916565655656"],
          exactHrefs: true,
        });
        // One-digit control (three distinct digits)
        await runR8PendingCase(`r10-sg-ctrl-${withAttempt ? "att" : "noatt"}`, {
          withAttempt,
          cc: "+91",
          profileWa: "+916565655656",
          phone: "+65 6565 5756",
          expectCode: 200,
          expectedDest: "916565655656",
          expectedPhoneAfter: "+65 6565 5756",
          expectedHrefs: ["https://wa.me/916565655656", "tel:+916565655656", "tel:+6565655756"],
        });
      }
    }

    console.log("pending declarations, pagination, exceptions, completion, races, legacy holds and shared-table checks passed");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
