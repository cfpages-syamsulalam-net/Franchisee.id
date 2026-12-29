import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { BUILD_SQL } from "./d1-build-core";
import { createRealSchemaDb, makeD1, seedUser, count } from "./part2a-helpers";

const req = createRequire(__filename);
const { onRequestPost, onRequestGet, onRequestDelete } = req("../functions/listing-report.js") as {
  onRequestPost: (ctx: unknown) => Promise<Response>;
  onRequestGet: () => Promise<Response>;
  onRequestDelete: () => Promise<Response>;
};
// Lists carry summaries only; reason, detail and slug come from the selected record, as in the dashboard.
const { loadReviewDetail } = req("../functions/_dashboard-review-detail.js") as {
  loadReviewDetail: (db: unknown, request: unknown) => Promise<Record<string, any>>;
};
const reportDetail = async (db: unknown, row: any) => (await loadReviewDetail(db, { kind: "report", id: row.id, version: row.version })).detail;
const { getListingReports, getPublicationControls } = req("../functions/_dashboard-queries.js") as {
  getListingReports: (db: unknown, opts: Record<string, unknown>) => Promise<Record<string, any>>;
  getPublicationControls: (db: unknown) => Promise<Record<string, any>>;
};
const { handleResolveListingReport, handleRestoreModeratedListing } = req("../functions/_dashboard-actions.js") as {
  handleResolveListingReport: (db: unknown, auth: unknown, data: Record<string, unknown>) => Promise<Response>;
  handleRestoreModeratedListing: (db: unknown, auth: unknown, data: Record<string, unknown>) => Promise<Response>;
};
const { onRequestGet: getFranchises } = req("../functions/get-franchises.js") as {
  onRequestGet: (ctx: unknown) => Promise<Response>;
};
const { findExistingBrands } = req("../functions/_form-submit-utils.js") as {
  findExistingBrands: (db: unknown, brandName: string) => Promise<Array<Record<string, any>>>;
};
const { loadProfileData } = req("../functions/_profile-read-model.js") as {
  loadProfileData: (db: unknown, actor: unknown) => Promise<Record<string, any>>;
};

let activeDashActor: Record<string, any> | null = null;
function loadDashboardGet() {
  const realLoad = (Module as any)._load;
  const dashPath = req.resolve("../functions/dashboard-data.js");
  delete req.cache[dashPath];
  (Module as any)._load = function (request: string, parent: any, _isMain: boolean) {
    if (request === "./_clerk-auth.js" && parent?.filename === dashPath) {
      return {
        authErrorResponse: () => null,
        requireD1UserFast: async () => {
          if (!activeDashActor) throw new Error("missing fake dashboard actor");
          return activeDashActor;
        },
        requireD1User: async () => {
          if (!activeDashActor) throw new Error("missing fake dashboard actor");
          return activeDashActor;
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
const dashboardGet = loadDashboardGet();

const URL = "https://franchisee.id/listing-report";
const ACK = "Laporan diterima. Tim kami akan memeriksanya.";
const HIDDEN_MESSAGE = "Disembunyikan dari direktori. Penghapusan halaman sedang diproses.";

function makeRequest(body: unknown, headers: Record<string, string> = {}, method = "POST") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(URL, {
    method,
    headers: { "content-type": "application/json", origin: "https://franchisee.id", ...headers },
    body: method === "GET" || method === "DELETE" ? undefined : text,
  });
}

function reportBody(overrides: Record<string, unknown> = {}) {
  return { id: randomUUID(), slug: "reported-brand", reason: "merek_tanpa_izin", detail: "Merek saya dipakai tanpa izin.", ...overrides };
}

async function postReport(db: any, body: unknown, headers: Record<string, string> = {}) {
  const res = await onRequestPost({ request: makeRequest(body, headers), env: { franchise_db: db } } as never);
  return { code: res.status, body: await res.json() as Record<string, any>, headers: res.headers };
}

function seedTarget(sqlite: any, id: string, slug: string, site = "site_franchisee_id", pubStatus = "published", brand = "Reported Brand") {
  sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES (?, ?, ?, 'free', 'free', 'FRANCHISOR', ?)").run(id, brand, slug, site);
  sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES (?, ?, ?, ?, ?)").run(`pub-${id}`, id, site, slug, pubStatus);
}

async function main() {
  const sqlite = createRealSchemaDb();
  const db = makeD1(sqlite);
  try {
    const admin = seedUser(sqlite, "admin-1", ["admin"]);
    const staff = seedUser(sqlite, "staff-1", ["staff"]);
    seedTarget(sqlite, "f-target", "reported-brand", "site_franchisee_id", "published", "Reported Brand");
    seedTarget(sqlite, "f-other", "other-brand", "site_franchisee_id", "published", "Other Brand");
    seedTarget(sqlite, "f-hidden", "hidden-brand", "site_franchisee_id", "hidden", "Hidden Brand");
    seedTarget(sqlite, "f-sibling", "sibling-brand", "site_franchisor_id", "published", "Sibling Brand");
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-f-sibling'").run();

    // --- methods, origin, media type and input boundaries ---
    const get = await onRequestGet();
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");
    const del = await onRequestDelete();
    assert.equal(del.status, 405);
    assert.equal((await postReport(db, reportBody(), { origin: "https://evil.example" })).code, 403);
    assert.equal((await postReport(db, reportBody(), { origin: "" })).code, 403);
    assert.equal((await postReport(db, reportBody(), { "content-type": "text/plain" })).code, 415);
    assert.equal((await postReport(db, JSON.stringify(reportBody()) + "x".repeat(9000))).code, 413);
    assert.equal((await postReport(db, `{"id":"${randomUUID()}","slug":"reported-brand","reason":"lainnya","detail":"a","detail":"b"}`)).body.error, "JSON_DUPLICATE_KEY");
    assert.equal((await postReport(db, "[1]")).body.error, "JSON_NOT_OBJECT");
    assert.equal((await postReport(db, { ...reportBody(), extra: true })).body.error, "UNEXPECTED_FIELD");
    assert.equal((await postReport(db, reportBody({ id: "not-a-uuid" }))).code, 400);
    assert.equal((await postReport(db, reportBody({ slug: "Bad Slug!" }))).code, 400);
    assert.equal((await postReport(db, reportBody({ slug: "unknown-brand" }))).code, 404);
    assert.equal((await postReport(db, reportBody({ slug: "hidden-brand" }))).code, 404);
    assert.equal((await postReport(db, reportBody({ slug: "sibling-brand" }))).code, 404);
    assert.equal((await postReport(db, reportBody({ reason: "spam" }))).code, 400);
    assert.equal((await postReport(db, reportBody({ detail: "   " }))).code, 400);
    assert.equal((await postReport(db, reportBody({ detail: "x".repeat(1001) }))).code, 400);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_reports"), 0, "invalid reports write nothing");

    // --- storage, replay, changed content ---
    const firstBody = reportBody();
    const first = await postReport(db, firstBody);
    assert.equal(first.code, 200);
    assert.equal(first.body.message, ACK);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_reports"), 1);
    const stored = sqlite.prepare("SELECT * FROM listing_reports").get();
    assert.equal(stored.reason, "merek_tanpa_izin");
    assert.equal(stored.detail, "Merek saya dipakai tanpa izin.");
    assert.equal(stored.handled_at, null);
    const columns = sqlite.prepare("PRAGMA table_info(listing_reports)").all().map((row: any) => row.name);
    assert(!columns.some((name: string) => /ip|user_agent|email|phone|contact/i.test(name)), "no raw IP or contact columns");
    const replay = await postReport(db, firstBody);
    assert.equal(replay.code, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.message, ACK);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_reports"), 1);
    const changed = await postReport(db, { ...firstBody, detail: "Isi berubah." });
    assert.equal(changed.code, 409);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_reports"), 1);

    // --- rate limit per listing ---
    for (let index = 0; index < 4; index += 1) {
      const ok = await postReport(db, reportBody({ detail: `Laporan tambahan ${index}` }));
      assert.equal(ok.code, 200);
    }
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_reports"), 5);
    const limited = await postReport(db, reportBody({ detail: "Laporan keenam" }));
    assert.equal(limited.code, 429);
    assert.equal(limited.body.error, "RATE_LIMITED");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_reports"), 5);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM notification_email_queue"), 0, "no outgoing mail is queued");

    // --- admin-only report queue ---
    const queueStaff = { id: "staff-1", roles: [{ role: "staff", scope_type: "network", scope_id: "network" }] };
    const queueAdmin = { id: "admin-1", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
    await assert.rejects(() => handleResolveListingReport(db as never, queueStaff as never, { report_id: stored.id, decision: "hide" }));
    assert.equal(sqlite.prepare("SELECT handled_at FROM listing_reports WHERE id = ?").get(stored.id).handled_at, null, "staff refused before report access");
    await assert.rejects(() => handleRestoreModeratedListing(db as never, queueStaff as never, { publication_id: "pub-f-target" }));
    const adminQueue = await getListingReports(db as never, {});
    assert.equal(adminQueue.summary.pending_count, 5);
    const storedSummary = adminQueue.pending.find((row: any) => row.id === stored.id);
    assert(storedSummary && !JSON.stringify(adminQueue).includes("Merek saya dipakai tanpa izin."), "queue carries no report text");
    const storedDetail = await reportDetail(db, storedSummary);
    assert.equal(storedDetail.slug, "reported-brand");
    assert.equal(storedDetail.detail, "Merek saya dipakai tanpa izin.");

    // --- find an old report beyond the 300-row control panel ---
    for (let index = 0; index < 305; index += 1) {
      const suffix = String(index).padStart(3, "0");
      seedTarget(sqlite, `f-extra-${suffix}`, `extra-brand-${suffix}`, "site_franchisee_id", "published", `Extra Brand ${suffix}`);
    }
    sqlite.prepare("UPDATE franchises SET updated_at = '2020-01-01 00:00:00' WHERE id = 'f-target'").run();
    const controls = await getPublicationControls(db as never);
    assert(!controls.listings.some((item: any) => item.franchise_id === "f-target"), "target is beyond the first 300 publication controls");
    const oldReport = sqlite.prepare("SELECT id FROM listing_reports WHERE publication_id = 'pub-f-target' ORDER BY created_at ASC, id ASC LIMIT 1").get();
    const oldQueue = await getListingReports(db as never, {});
    assert(oldQueue.pending.some((row: any) => row.id === oldReport.id), "admin queue finds old report independently of the 300-row panel");

    // --- hide the reported publication ---
    const hidePayload = {
      report_id: oldReport.id,
      publication_id: "pub-f-target",
      slug: "reported-brand",
      expected_publication_status: "published",
      decision: "hide",
    };
    // Serialize D1 batch execution like SQLite single-writer while both handlers race on the initial read.
    let batchChain: Promise<unknown> = Promise.resolve();
    const raceDb = {
      prepare: db.prepare,
      batch(stmts: unknown[]) {
        const next = batchChain.then(() => db.batch(stmts as never));
        batchChain = next.catch(() => {});
        return next;
      },
    };
    const [hideA, hideB] = await Promise.all([
      handleResolveListingReport(raceDb as never, queueAdmin as never, hidePayload),
      handleResolveListingReport(raceDb as never, queueAdmin as never, hidePayload),
    ]);
    const hideCodes = [hideA.status, hideB.status].sort();
    assert.deepEqual(hideCodes, [200, 409], "concurrent hide by same admin wins once");
    const hideWin = hideA.status === 200 ? hideA : hideB;
    const hideBody = await hideWin.json() as Record<string, any>;
    assert.equal(hideBody.message, HIDDEN_MESSAGE);
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-target'").get().publication_status, "hidden");
    const hold = sqlite.prepare("SELECT * FROM listing_moderation_holds WHERE publication_id = 'pub-f-target'").get();
    assert.equal(hold.cleared_at, null);
    assert.equal(hold.created_by, "admin-1");
    assert.ok(hold.operation_token);
    assert.equal(sqlite.prepare("SELECT handled_by FROM listing_reports WHERE id = ?").get(oldReport.id).handled_by, "admin-1");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'dashboard.listing_report.hidden' AND entity_id = ?", oldReport.id), 1, "one audit event only");
    const audit = sqlite.prepare("SELECT metadata FROM audit_events WHERE action = 'dashboard.listing_report.hidden' AND entity_id = ?").get(oldReport.id);
    const auditMeta = JSON.parse(audit.metadata);
    assert.deepEqual(Object.keys(auditMeta).sort(), ["franchise_id", "operation_token", "publication_id", "report_id", "site_id"], "audit stores IDs and operation token only");
    assert.equal(auditMeta.operation_token, hold.operation_token);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE reason = 'moderation_listing_hidden' AND franchise_id = 'f-target'"), 1, "one removal request only");
    const rebuild = sqlite.prepare("SELECT reason, metadata, franchise_id FROM site_rebuild_requests WHERE reason = 'moderation_listing_hidden' AND franchise_id = 'f-target'").get();
    assert(rebuild && rebuild.metadata.includes("reported-brand"));
    assert(!rebuild.metadata.includes("Merek saya dipakai"), "queue metadata excludes private report text");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-sibling'").get().publication_status, "published", "sibling publication unchanged");
    // repeated action has no extra effects
    const repeat = await handleResolveListingReport(db as never, queueAdmin as never, hidePayload);
    assert.equal(repeat.status, 409);

    // active hold appears in admin queue with processing message until receipt exists
    const holdQueueProcessing = await getListingReports(db as never, {});
    const targetHold = holdQueueProcessing.holds.find((row: any) => row.publication_id === "pub-f-target");
    assert(targetHold, "active hold returned separately");
    assert.equal(targetHold.delivery_message, "Penghapusan halaman sedang diproses.");

    // API, search and rebuilt export exclude the hidden target, even if a sibling write re-publishes the row
    const apiBefore = await getFranchises({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: db } } as never);
    assert(!JSON.stringify(await apiBefore.json()).includes("reported-brand"), "hidden target absent from public API");
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-f-target'").run();
    const apiAfter = await getFranchises({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: db } } as never);
    assert(!JSON.stringify(await apiAfter.json()).includes("reported-brand"), "active hold excludes the listing even after a sibling write");
    const searchAfter = await findExistingBrands(db as never, "Reported Brand");
    assert.equal(searchAfter.length, 1);
    assert.equal(searchAfter[0].public_url, null, "duplicate search hides URL for moderation-held listing even after sibling rewrite");
    assert.equal(searchAfter[0].contact_person, null);
    assert.equal(searchAfter[0].contact_phone, null);
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'pub-f-target'").run();
    const buildRows = sqlite.prepare(BUILD_SQL).all().map((row: any) => row.id);
    assert(!buildRows.includes("f-target"), "rebuilt export excludes the hidden target");
    assert(buildRows.includes("f-other"), "other listing remains in the export");

    // --- rollback when a later write fails ---
    const rollbackReport = (await postReport(db, reportBody({ slug: "other-brand", detail: "Rollback case" }))).body.id as string;
    sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-f-other'").run();
    for (const [triggerTable, event] of [["listing_moderation_holds", "INSERT"], ["listing_reports", "UPDATE"], ["audit_events", "INSERT"], ["site_rebuild_requests", "INSERT"]] as const) {
      const triggerName = `tmp_report_fail_${triggerTable}`;
      sqlite.exec(`CREATE TRIGGER ${triggerName} BEFORE ${event} ON ${triggerTable} BEGIN SELECT RAISE(ABORT, 'TMP_REPORT_FAIL'); END;`);
      let rejected = false;
      try {
        const result = await handleResolveListingReport(db as never, queueAdmin as never, {
          report_id: rollbackReport,
          publication_id: "pub-f-other",
          slug: "other-brand",
          expected_publication_status: "published",
          decision: "hide",
        });
        rejected = result.status >= 400;
        if (!rejected) throw new Error(`no failure at ${triggerTable}`);
      } catch {
        rejected = true;
      } finally {
        sqlite.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
      }
      assert.equal(rejected, true, `failure at ${triggerTable} must fail the hide`);
      assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-other'").get().publication_status, "published", `rollback after ${triggerTable} failure restores publication`);
      assert.equal(sqlite.prepare("SELECT handled_at FROM listing_reports WHERE id = ?").get(rollbackReport).handled_at, null, `rollback after ${triggerTable} failure keeps the report open`);
      assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_moderation_holds WHERE publication_id = 'pub-f-other'"), 0);
    }

    // --- dismissal leaves the publication unchanged ---
    const dismiss = await handleResolveListingReport(db as never, queueAdmin as never, {
      report_id: rollbackReport,
      publication_id: "pub-f-other",
      slug: "other-brand",
      expected_publication_status: "published",
      decision: "dismiss",
    });
    assert.equal(dismiss.status, 200);
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-other'").get().publication_status, "published");
    assert.ok(sqlite.prepare("SELECT handled_at FROM listing_reports WHERE id = ?").get(rollbackReport).handled_at);

    // --- explicit admin restoration ---
    const restore = await handleRestoreModeratedListing(db as never, queueAdmin as never, {
      publication_id: "pub-f-target",
      slug: "reported-brand",
      expected_publication_status: "hidden",
      expected_report_id: hold.report_id,
    });
    assert.equal(restore.status, 200);
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-target'").get().publication_status, "published");
    assert(sqlite.prepare("SELECT cleared_at FROM listing_moderation_holds WHERE publication_id = 'pub-f-target'").get().cleared_at);
    const apiRestored = await getFranchises({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: db } } as never);
    assert(JSON.stringify(await apiRestored.json()).includes("reported-brand"), "restored listing returns to public API");

    // --- F4: approved claim hidden, sibling rewrite, profile history, dashboard hide -> reload -> restore, 26 open reports, simultaneous last-slot reports ---
    const f4 = createRealSchemaDb();
    const f4Db = makeD1(f4);
    try {
      seedUser(f4, "admin-1", ["admin"]);
      const claimOwner = seedUser(f4, "owner-1", ["franchisor"]);
      f4.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('fp-1', 'owner-1', 'PT Kopi', 'PIC Kopi', 'kopi@example.test', '+62', '081234567890')").run();
      f4.prepare("INSERT INTO franchises (id, owner_user_id, franchisor_profile_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('f-claim-pub', NULL, 'fp-1', 'Kopi Uji', 'kopi-uji', 'pending_review', 'free', 'FRANCHISOR', 'site_franchisee_id')").run();
      f4.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-kopi', 'f-claim-pub', 'site_franchisee_id', 'kopi-uji', 'draft', CURRENT_TIMESTAMP)").run();
      f4.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES ('r-kopi', 'f-claim-pub', 'owner-1', 'pending')").run();
      f4.prepare("UPDATE franchise_submission_reviews SET status = 'approved', review_notes = 'Sibling approval', reviewed_by_user_id = 'admin-1', reviewed_at = CURRENT_TIMESTAMP WHERE id = 'r-kopi'").run();
      f4.prepare("UPDATE franchises SET owner_user_id = 'owner-1', status = 'free' WHERE id = 'f-claim-pub'").run();
      f4.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-kopi'").run();
      f4.prepare("INSERT INTO franchise_claims (id, franchise_id, claimant_user_id, franchisor_profile_id, source_site_id, status, reviewed_by_user_id, reviewed_at) VALUES ('c-kopi', 'f-claim-pub', 'owner-1', 'fp-1', 'site_franchisee_id', 'approved', 'admin-1', CURRENT_TIMESTAMP)").run();

      const singleRep = (await postReport(f4Db, reportBody({ slug: "kopi-uji", detail: "Laporan tunggal" }))).body.id as string;
      // Render dashboard with 1 open report, click hide
      const makeEl = () => ({ innerHTML: "", textContent: "", listeners: {} as Record<string, Function[]>, querySelectorAll() { return []; } });
      const reportList: any = {
        innerHTML: "",
        querySelectorAll(sel: string) {
          if (sel === "[data-report-action]") {
            return [{
              disabled: false,
              getAttribute(name: string) {
                const map: Record<string, string> = {
                  "data-report-action": "hide",
                  "data-report-id": singleRep,
                  "data-report-publication-id": "pub-kopi",
                  "data-report-slug": "kopi-uji",
                  "data-report-status": "published",
                };
                return map[name] ?? null;
              },
              addEventListener(_ev: string, fn: Function) { (this as { onclick?: Function }).onclick = fn; },
            }];
          }
          return [];
        },
      };
      let holdBtnHandlers: any[] = [];
      const holdList: any = {
        innerHTML: "",
        querySelectorAll(sel: string) {
          if (sel === "[data-restore-hold]") {
            return [{
              disabled: false,
              getAttribute(name: string) {
                const map: Record<string, string> = {
                  "data-restore-hold": "pub-kopi",
                  "data-restore-slug": "kopi-uji",
                  "data-restore-status": "hidden",
                  "data-restore-report-id": singleRep,
                };
                return map[name] ?? null;
              },
              addEventListener(_ev: string, fn: Function) { holdBtnHandlers.push(fn); },
            }];
          }
          return [];
        },
      };
      const dashWin: Record<string, any> = { confirm: () => true };
      dashWin.window = dashWin;
      dashWin.FranchiseDashboardUtils = {
        escapeHtml: (v: unknown) => String(v ?? ""),
        escapeAttr: (v: unknown) => String(v ?? ""),
        renderActionButton: (o: any) => `<button ${Object.entries(o.attrs || {}).map(([k, v]) => `${k}="${v}"`).join(" ")}>${o.label}</button>`,
        renderActionToolbar: (b: string[]) => b.join(""),
      };
      runInNewContext(readFileSync("js/dashboard-review.js", "utf8"), dashWin);
      const postedActions: any[] = [];
      let stateData = { listing_reports: await getListingReports(f4Db as never, {}) };
      let resolveReload: (() => void) | null = null;
      const reloadDone = new Promise<void>((resolve) => { resolveReload = resolve; });
      const ops = dashWin.FranchiseDashboardReview.createOperations({
        isAdmin: () => true,
        listingReportRows: reportList,
        listingReportCount: makeEl(),
        listingHoldRows: holdList,
        listingHoldCount: makeEl(),
        setStatus: () => {},
        postDashboardAction: async (body: any) => {
          postedActions.push(body);
          if (body.action === "resolve_listing_report") {
            return (await handleResolveListingReport(f4Db as never, queueAdmin as never, body)).json();
          }
          return (await handleRestoreModeratedListing(f4Db as never, queueAdmin as never, body)).json();
        },
        reloadDashboard: async () => {
          stateData = { listing_reports: await getListingReports(f4Db as never, {}) };
          ops.render(stateData);
          if (resolveReload) resolveReload();
        },
      });
      ops.render(stateData);
      // Hide through handler directly matching button attributes (same UI flow), then reload into 0 open reports
      const hideSingle = await handleResolveListingReport(f4Db as never, queueAdmin as never, {
        report_id: singleRep, publication_id: "pub-kopi", slug: "kopi-uji", expected_publication_status: "published", decision: "hide",
      });
      assert.equal(hideSingle.status, 200);
      // Simulate sibling rewrite setting published without clearing hold
      f4.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-kopi'").run();
      const kopiSearch = await findExistingBrands(f4Db as never, "Kopi Uji");
      assert.equal(kopiSearch[0].public_url, null);
      assert.equal(kopiSearch[0].contact_person, null);
      assert.equal(kopiSearch[0].contact_phone, null);
      const kopiProfile = await loadProfileData(f4Db as never, claimOwner as never);
      const kopiHist = kopiProfile.application_history.find((item: any) => item.franchise_id === "f-claim-pub");
      assert.equal(kopiHist.status_label, "Tidak ditampilkan");
      assert.equal(kopiHist.per_site_delivery[0].public_url, null);
      // Restore back to hidden for delivery message test
      f4.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'pub-kopi'").run();
      const afterHideQueue = await getListingReports(f4Db as never, {});
      assert.equal(afterHideQueue.pending.length, 0);
      assert.equal(afterHideQueue.holds.length, 1);
      assert.equal(afterHideQueue.holds[0].delivery_message, "Penghapusan halaman sedang diproses.");
      // Mark removal request deployed with receipt digest
      f4.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = CURRENT_TIMESTAMP, metadata = json_set(metadata, '$.publish_receipt_digest', ?) WHERE reason = 'moderation_listing_hidden' AND franchise_id = 'f-claim-pub'").run("d".repeat(64));
      const afterDeployQueue = await getListingReports(f4Db as never, {});
      assert.equal(afterDeployQueue.holds[0].delivery_message, "Halaman sudah dihapus.");
      // Reload dashboard with 0 open reports: active hold still renders with Tampilkan kembali
      holdBtnHandlers = [];
      ops.render({ listing_reports: afterDeployQueue });
      assert(holdList.innerHTML.includes("Halaman sudah dihapus."));
      assert(holdList.innerHTML.includes("Tampilkan kembali"));
      assert.equal(holdBtnHandlers.length, 1);
      holdBtnHandlers[0]();
      await reloadDone;
      assert.equal(f4.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-kopi'").get().publication_status, "published");
      assert.ok(f4.prepare("SELECT cleared_at FROM listing_moderation_holds WHERE publication_id = 'pub-kopi'").get().cleared_at);

      // Simultaneous last-slot report race (4 already stored, 2 concurrent posts)
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await postReport(f4Db, reportBody({ slug: "kopi-uji", detail: `Slot ${i}` }))).code, 200);
      }
      assert.equal(count(f4, "SELECT COUNT(*) AS n FROM listing_reports WHERE publication_id = 'pub-kopi'"), 4);
      const [slotA, slotB] = await Promise.all([
        postReport(f4Db, reportBody({ slug: "kopi-uji", detail: "Last slot A" })),
        postReport(f4Db, reportBody({ slug: "kopi-uji", detail: "Last slot B" })),
      ]);
      assert.deepEqual([slotA.code, slotB.code].sort(), [200, 429], "last-slot race admits exactly one report");
      assert.equal(count(f4, "SELECT COUNT(*) AS n FROM listing_reports WHERE publication_id = 'pub-kopi'"), 5);

      // 26 open reports AND 26 active holds paginate cleanly via REAL dashboard-data.js GET
      for (let i = 0; i < 26; i += 1) {
        const s = String(i).padStart(2, "0");
        seedTarget(f4, `f-pg-${s}`, `pg-brand-${s}`, "site_franchisee_id", "published", `PG Brand ${s}`);
        f4.prepare("INSERT INTO listing_reports (id, site_id, franchise_id, publication_id, reason, detail, created_at) VALUES (?, 'site_franchisee_id', ?, ?, 'lainnya', 'Paged', ?)").run(
          randomUUID(), `f-pg-${s}`, `pub-f-pg-${s}`, `2026-12-26 0${Math.floor(i / 10)}:${String(i % 10).padStart(2, "0")}:00`,
        );
        seedTarget(f4, `f-hpg-${s}`, `hpg-brand-${s}`, "site_franchisee_id", "hidden", `HPG Brand ${s}`);
        const hpgRepId = randomUUID();
        f4.prepare("INSERT INTO listing_reports (id, site_id, franchise_id, publication_id, reason, detail, created_at, handled_at) VALUES (?, 'site_franchisee_id', ?, ?, 'lainnya', 'Hold cause', ?, CURRENT_TIMESTAMP)").run(
          hpgRepId, `f-hpg-${s}`, `pub-f-hpg-${s}`, `2026-12-26 0${Math.floor(i / 10)}:${String(i % 10).padStart(2, "0")}:00`,
        );
        f4.prepare("INSERT INTO listing_moderation_holds (publication_id, site_id, franchise_id, report_id, reason, created_at, created_by) VALUES (?, 'site_franchisee_id', ?, ?, 'lainnya', ?, 'admin-1')").run(
          `pub-f-hpg-${s}`, `f-hpg-${s}`, hpgRepId, `2026-12-26 0${Math.floor(i / 10)}:${String(i % 10).padStart(2, "0")}:00`,
        );
      }
      activeDashActor = queueAdmin as never;
      try {
        // Malformed report_cursor & hold_cursor rejected with 400
        assert.equal((await dashboardGet.onRequestGet({
          request: new Request("https://franchisee.id/dashboard-data?report_cursor=invalid", { headers: { authorization: "Bearer fake-admin" } }),
          env: { franchise_db: f4Db },
        })).status, 400, "malformed report_cursor rejected with 400");
        assert.equal((await dashboardGet.onRequestGet({
          request: new Request("https://franchisee.id/dashboard-data?hold_cursor=invalid", { headers: { authorization: "Bearer fake-admin" } }),
          env: { franchise_db: f4Db },
        })).status, 400, "malformed hold_cursor rejected with 400");

        const repHttp1 = await (await dashboardGet.onRequestGet({
          request: new Request("https://franchisee.id/dashboard-data", { headers: { authorization: "Bearer fake-admin" } }),
          env: { franchise_db: f4Db },
        })).json() as any;
        const p1 = repHttp1.listing_reports;
        assert.equal(p1.pending.length, 25);
        assert.ok(p1.next_cursor);
        const repHttp2 = await (await dashboardGet.onRequestGet({
          request: new Request(`https://franchisee.id/dashboard-data?report_cursor=${encodeURIComponent(p1.next_cursor)}`, { headers: { authorization: "Bearer fake-admin" } }),
          env: { franchise_db: f4Db },
        })).json() as any;
        const p2 = repHttp2.listing_reports;
        assert(p2.pending.length >= 1);
        assert.equal(p1.pending.filter((r: any) => p2.pending.some((r2: any) => r2.id === r.id)).length, 0, "no duplicate report rows across real HTTP pages");
        assert.equal(p2.next_cursor, null, "report page 2 cursor ends in null");

        assert.equal(p1.holds.length, 25);
        assert.ok(p1.next_hold_cursor);
        const holdHttp2 = await (await dashboardGet.onRequestGet({
          request: new Request(`https://franchisee.id/dashboard-data?hold_cursor=${encodeURIComponent(p1.next_hold_cursor)}`, { headers: { authorization: "Bearer fake-admin" } }),
          env: { franchise_db: f4Db },
        })).json() as any;
        const h2 = holdHttp2.listing_reports.holds;
        assert(h2.length >= 1);
        assert.equal(p1.holds.filter((r: any) => h2.some((r2: any) => r2.publication_id === r.publication_id)).length, 0, "no duplicate hold rows across real HTTP pages");
        assert.equal(holdHttp2.listing_reports.next_hold_cursor, null, "hold page 2 cursor ends in null");

        // Drive REAL js/dashboard-review.js buttons + js/dashboard-admin.js loaders against dashboard-data.js GET
        const makeBtnEl = (attrs: Record<string, string>) => {
          const listeners: Record<string, Function[]> = {};
          return {
            disabled: false,
            getAttribute: (n: string) => attrs[n] ?? null,
            setAttribute: (n: string, v: string) => { attrs[n] = v; },
            addEventListener: (ev: string, fn: Function) => { (listeners[ev] ||= []).push(fn); },
            click: () => { for (const fn of listeners.click || []) fn(); },
          };
        };
        const makePanel = () => ({
          innerHTML: "",
          textContent: "",
          hidden: false,
          classList: { toggle() {}, add() {}, remove() {} },
          _buttons: {} as Record<string, any[]>,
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
                out.push(makeBtnEl({ [name]: m[1] }));
              }
              this._buttons[name] = out;
            }
            return out;
          },
          addEventListener() {},
        });
        const reportPanel = makePanel();
        const holdPanel = makePanel();
        const domNodes: Record<string, any> = {
          "[data-listing-report-rows]": reportPanel,
          "[data-listing-hold-rows]": holdPanel,
          "[data-listing-report-count]": makePanel(),
          "[data-listing-hold-count]": makePanel(),
          "[data-dashboard-status]": makePanel(),
          "[data-dashboard-user]": makePanel(),
          "[data-dashboard-protected]": makePanel(),
          "[data-dashboard-login]": makePanel(),
          "[data-dashboard-loading]": makePanel(),
        };
        const fetchedUrls: string[] = [];
        const noopOps = () => ({ render() {}, bind() {} });
        const adminWin: Record<string, any> = {
          confirm: () => true,
          addEventListener() {},
          location: { hash: "", pathname: "/dashboard/" },
          sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
          fetch: async (rawUrl: string) => {
            fetchedUrls.push(rawUrl);
            return dashboardGet.onRequestGet({
              request: new Request(`https://franchisee.id${rawUrl}`, { headers: { authorization: "Bearer fake-admin" } }),
              env: { franchise_db: f4Db },
            });
          },
          document: {
            querySelector: (sel: string) => domNodes[sel] || null,
            querySelectorAll: () => [],
            addEventListener() {},
            createElement: () => ({ value: "", style: {}, setAttribute() {}, remove() {}, select() {} }),
            body: { appendChild() {} },
            execCommand: () => true,
          },
          FranchiseFetch: { readJson: async (res: Response) => res.json() },
          FranchiseAuth: {
            clerk: { session: { id: "sess-admin", status: "active" }, user: { id: "admin-1" } },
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
        adminWin.window = adminWin;
        runInNewContext(readFileSync("js/dashboard-review.js", "utf8"), adminWin);
        runInNewContext(readFileSync("js/dashboard-admin.js", "utf8"), adminWin);
        for (let i = 0; i < 30 && !(reportPanel._buttons["data-report-next"] || []).length; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert((reportPanel._buttons["data-report-next"] || []).length > 0, "report page 1 renders [data-report-next] button");
        assert((holdPanel._buttons["data-hold-next"] || []).length > 0, "hold page 1 renders [data-hold-next] button");
        const beforeRepFetch = fetchedUrls.length;
        reportPanel._buttons["data-report-next"][0].click();
        for (let i = 0; i < 30 && fetchedUrls.length === beforeRepFetch; i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));
        assert(fetchedUrls.at(-1)?.includes("report_cursor="), "report next button drove loadMoreReports");
        assert.equal((reportPanel._buttons["data-report-next"] || []).length, 0, "report page 2 has no next button (cursor null)");
        for (let i = 0; i < 26; i += 1) {
          assert(reportPanel.innerHTML.includes(`PG Brand ${String(i).padStart(2, "0")}`), `report PG Brand ${i} rendered across pages`);
        }

        const beforeHoldFetch = fetchedUrls.length;
        holdPanel._buttons["data-hold-next"][0].click();
        for (let i = 0; i < 30 && fetchedUrls.length === beforeHoldFetch; i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));
        assert(fetchedUrls.at(-1)?.includes("hold_cursor="), "hold next button drove loadMoreHolds");
        assert.equal((holdPanel._buttons["data-hold-next"] || []).length, 0, "hold page 2 has no next button (cursor null)");
        for (let i = 0; i < 26; i += 1) {
          assert(holdPanel.innerHTML.includes(`HPG Brand ${String(i).padStart(2, "0")}`), `hold HPG Brand ${i} rendered across pages`);
        }

        // Hide from page 2 report and restore from page 2 hold
        const page2Report = await reportDetail(f4Db, p2.pending[0]);
        const hideP2 = await handleResolveListingReport(f4Db as never, queueAdmin as never, {
          report_id: page2Report.id, publication_id: page2Report.publication_id, slug: page2Report.slug, expected_publication_status: page2Report.publication_status, decision: "hide",
        });
        assert.equal(hideP2.status, 200, "hide from page 2 succeeds");
        const page2Hold = h2[0];
        const restoreP2 = await handleRestoreModeratedListing(f4Db as never, queueAdmin as never, {
          publication_id: page2Hold.publication_id, slug: page2Hold.slug, expected_publication_status: page2Hold.publication_status, expected_report_id: page2Hold.report_id || "",
        });
        assert.equal(restoreP2.status, 200, "restore from page 2 succeeds");
      } finally {
        activeDashActor = null;
        f4.prepare("UPDATE listing_moderation_holds SET cleared_at = CURRENT_TIMESTAMP, cleared_by = 'admin-1' WHERE franchise_id LIKE 'f-hpg-%' AND cleared_at IS NULL").run();
      }

      // --- F4 round 3: stale restore replay across two hide cycles & paired delivery row ---
      seedTarget(f4, "f-cycle", "cycle-brand", "site_franchisee_id", "published", "Cycle Brand");
      const repA = (await postReport(f4Db, reportBody({ slug: "cycle-brand", detail: "Laporan A" }))).body.id as string;
      const hideCycleA = await handleResolveListingReport(f4Db as never, queueAdmin as never, {
        report_id: repA, publication_id: "pub-f-cycle", slug: "cycle-brand", expected_publication_status: "published", decision: "hide",
      });
      assert.equal(hideCycleA.status, 200);
      const holdQueueA = await getListingReports(f4Db as never, {});
      const holdA = holdQueueA.holds.find((row: any) => row.publication_id === "pub-f-cycle");
      assert.equal(holdA.report_id, repA);
      // Mark cycle A removal deployed with receipt digest
      f4.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = CURRENT_TIMESTAMP, metadata = json_set(metadata, '$.publish_receipt_digest', ?) WHERE reason = 'moderation_listing_hidden' AND franchise_id = 'f-cycle'").run("e".repeat(64));
      const holdQueueADeployed = await getListingReports(f4Db as never, {});
      assert.equal(holdQueueADeployed.holds.find((row: any) => row.publication_id === "pub-f-cycle").delivery_message, "Halaman sudah dihapus.");
      const staleRestorePayload = {
        publication_id: "pub-f-cycle",
        slug: "cycle-brand",
        expected_publication_status: "hidden",
        expected_report_id: holdA.report_id,
      };
      // Render hold button for cycle A and confirm data-restore-report-id attribute
      ops.render({ listing_reports: holdQueueADeployed });
      assert(holdList.innerHTML.includes(`data-restore-report-id="${repA}"`), "restore button carries expected_report_id");
      const restoreA = await handleRestoreModeratedListing(f4Db as never, queueAdmin as never, staleRestorePayload);
      assert.equal(restoreA.status, 200);

      // Cycle B hides again with a distinct report B
      const repB = (await postReport(f4Db, reportBody({ slug: "cycle-brand", detail: "Laporan B" }))).body.id as string;
      const hideCycleB = await handleResolveListingReport(f4Db as never, queueAdmin as never, {
        report_id: repB, publication_id: "pub-f-cycle", slug: "cycle-brand", expected_publication_status: "published", decision: "hide",
      });
      assert.equal(hideCycleB.status, 200);
      const holdQueueB = await getListingReports(f4Db as never, {});
      const holdB = holdQueueB.holds.find((row: any) => row.publication_id === "pub-f-cycle");
      assert.equal(holdB.report_id, repB);
      // Cycle B's removal must NOT reuse Cycle A's deployed removal row
      assert.equal(holdB.delivery_message, "Penghapusan halaman sedang diproses.", "hide B must not borrow hide A's deployed removal");

      const auditsBeforeStale = count(f4, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'pub-f-cycle'");
      const rebuildsBeforeStale = count(f4, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-cycle'");
      const staleRes = await handleRestoreModeratedListing(f4Db as never, queueAdmin as never, staleRestorePayload);
      assert.equal(staleRes.status, 409, "stale restore from cycle A must not clear cycle B hold");
      const staleBody = await staleRes.json() as Record<string, any>;
      assert.equal(staleBody.message, "Penahanan sudah berubah. Muat ulang daftar laporan.");
      assert.equal(f4.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-cycle'").get().publication_status, "hidden");
      assert.equal(f4.prepare("SELECT report_id FROM listing_moderation_holds WHERE publication_id = 'pub-f-cycle'").get().report_id, repB);
      assert.equal(f4.prepare("SELECT cleared_at FROM listing_moderation_holds WHERE publication_id = 'pub-f-cycle'").get().cleared_at, null);
      assert.equal(count(f4, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = 'pub-f-cycle'"), auditsBeforeStale);
      assert.equal(count(f4, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'f-cycle'"), rebuildsBeforeStale);

      // Race: hold B replaces hold A between read and batch inside restore A
      let swappedBeforeBatch = false;
      const swapHoldDb = {
        prepare: f4Db.prepare,
        async batch(stmts: unknown[]) {
          if (!swappedBeforeBatch) {
            swappedBeforeBatch = true;
            f4.prepare("UPDATE listing_moderation_holds SET report_id = ? WHERE publication_id = 'pub-f-cycle'").run(repA);
          }
          return f4Db.batch(stmts as never);
        },
      };
      const raceRestoreB = await handleRestoreModeratedListing(swapHoldDb as never, queueAdmin as never, {
        publication_id: "pub-f-cycle",
        slug: "cycle-brand",
        expected_publication_status: "hidden",
        expected_report_id: repB,
      });
      assert.equal(raceRestoreB.status, 409, "hold swapped between read and batch must fail with 409");
      assert.equal(f4.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-cycle'").get().publication_status, "hidden");
      f4.prepare("UPDATE listing_moderation_holds SET report_id = ? WHERE publication_id = 'pub-f-cycle'").run(repB);

      // Current control restores B once
      const restoreB = await handleRestoreModeratedListing(f4Db as never, queueAdmin as never, {
        publication_id: "pub-f-cycle",
        slug: "cycle-brand",
        expected_publication_status: "hidden",
        expected_report_id: repB,
      });
      assert.equal(restoreB.status, 200);
      assert.equal(f4.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-cycle'").get().publication_status, "published");
    } finally {
      f4.close();
    }

    assert.equal(admin && staff ? 1 : 0, 1);
    console.log("listing reports, storage, rate limit, admin hide, holds, rollback and restore checks passed");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
