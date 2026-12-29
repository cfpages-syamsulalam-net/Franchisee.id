// @ts-nocheck
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createTestDb, makeD1, seedUser } from "./db-fixtures";
import { detailRow } from "./part2a-helpers";
import { BUILD_SQL } from "./d1-build-core";
import {
  MAX_DEPLOYMENT_FILES,
  MAX_PAGE_HISTORY_BYTES,
  MAX_PAGE_HISTORY_PATHS,
  PUBLIC_PAGE_HISTORY_MERGE_SQL,
  PUBLIC_PAGE_HISTORY_SEED_SQL,
  assertDeploymentFileBudget,
  collectPublicHtmlPaths,
  computeMissingPaths,
  mergePageHistory,
  normalizePageHistoryPaths,
  reconcilePublicPageHistory,
  runSeedCli,
  seedHistory,
} from "./public-page-history.mjs";
import { artifactForRoute, parseArtifact } from "./page-address.mjs";
import { D1FranchiseRowSchema } from "../src/lib/shared-schemas";
import { compareFranchises } from "./d1-page-renderer";
import { renderRemovedListingPage } from "../src/lib/listing-removed-stub.mjs";
import {
  captureHostHookContext,
  dispatchHook,
  finalizeAttempt,
  HOST_PRODUCTION,
  prepareProductionDistribution,
  run as pollerRun,
} from "./d1-static-publish-poller.mjs";
import { runHostPublishBuild } from "./host-publish-build.mjs";
import {
  getCapitalRouteEntries,
  getCategoryRouteEntries,
  getCityRouteEntries,
  renderCapitalIndexPage,
  renderCapitalLandingPage,
  renderCategoryIndexPage,
  renderCategoryLandingPage,
  renderCityIndexPage,
  renderCityLandingPage,
  renderDetailPage,
  renderListingPage,
} from "../src/lib/franchise-static";
import { RESERVED_LISTING_SLUGS, isReservedListingSlug, isValidListingSlug } from "../src/lib/listing-slug-rules.mjs";

const req = createRequire(__filename);
const { handleUpdatePublication, handleResolveListingReport } = req("../functions/_dashboard-actions.js") as {
  handleUpdatePublication: (db: unknown, auth: unknown, data: Record<string, unknown>) => Promise<Response>;
  handleResolveListingReport: (db: unknown, auth: unknown, data: Record<string, unknown>) => Promise<Response>;
};
const { handleCreateUnclaimed, handleClearTestData } = req("../functions/_form-submit-test-actions.js") as {
  handleCreateUnclaimed: (db: unknown, data: Record<string, unknown>, actor: unknown) => Promise<Response>;
  handleClearTestData: (db: unknown, actor: unknown) => Promise<Response>;
};
const { eraseAccount } = req("../functions/_account-erasure.js") as {
  eraseAccount: (db: unknown, userId: string, options?: Record<string, unknown>) => Promise<Record<string, any>>;
};
const { erasureInputs } = req("./_review-fixture.ts") as {
  erasureInputs: (db: unknown, userId: string, salt: string) => Promise<Record<string, unknown>>;
};
const { handleFranchisorSubmit } = req("../functions/_form-submit-franchisor.js") as {
  handleFranchisorSubmit: (db: unknown, data: Record<string, unknown>, isClaim: boolean, actor: unknown) => Promise<Response>;
};

const A8_SUBMISSION = {
  form_type: "FRANCHISOR",
  brand_name: "Kopi A8 Uji",
  company_name: "PT Kopi A8",
  pic_name: "PIC A8",
  email_contact: "kopi-a8@example.test",
  whatsapp: "081234500099",
  country_code: "+62",
  category: "Makanan & Minuman",
  year_established: 2020,
  haki_status: "registered",
  haki_number: "IDM0008",
  min_capital: "1000000",
  total_investment_value: "10000000",
  pkg_name_1: "Paket A8",
  pkg_price_1: "10000000",
  short_desc: "Kopi A8 singkat",
  full_desc: "Kopi A8 lengkap",
  logo_url: "https://example.test/logo.png",
  declare_authority: true,
  declare_truth: true,
  wording_version: "id-2026-12-26-v1",
};

const root = path.resolve(__dirname, "..");
const siteId = "site_franchisee_id";
const STUB_BYTES = Buffer.from(renderRemovedListingPage(), "utf8");
const D1_ENV = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_D1_DATABASE_ID: "b".repeat(36),
  CLOUDFLARE_API_TOKEN: "test-token-value",
};

function makeD1Fetch(db, behavior = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    if (!String(url).startsWith("https://api.cloudflare.com/")) throw new Error("UNEXPECTED_NETWORK");
    const body = JSON.parse(String(init.body || "{}"));
    calls.push({ sql: body.sql, params: Array.isArray(body.params) ? body.params : [] });
    if (behavior.onCall) {
      const custom = await behavior.onCall(calls.length, body, calls);
      if (custom) return custom;
    }
    if (behavior.httpStatus) return new Response("failed", { status: behavior.httpStatus });
    try {
      const stmt = db.prepare(body.sql);
      const params = body.params || [];
      const before = Number(db.prepare("SELECT total_changes() AS n").get().n);
      const rows = /^\s*(select|with)\b/i.test(body.sql) || /\bRETURNING\b/i.test(body.sql)
        ? stmt.all(...params)
        : (stmt.run(...params), []);
      const changes = Number(db.prepare("SELECT total_changes() AS n").get().n) - before;
      const meta = { changes, rows_read: rows.length };
      if (behavior.truncated) meta.truncated = true;
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta }] }), { status: 200 });
    } catch (error) {
      return new Response(JSON.stringify({ success: false, errors: [{ message: error instanceof Error ? error.message : "sql error" }], result: [] }), { status: 400 });
    }
  };
  return { fetchImpl, calls };
}

function makeHistoryDb() {
  const db = createTestDb();
  db.prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)").run(siteId, "franchisee.id", "Franchisee.id", "franchisee");
  db.prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)").run("site_franchisor_id", "franchisor.id", "Franchisor.id", "franchisor");
  return db;
}

function seedHistoryRow(db, site = siteId, paths = []) {
  db.prepare("INSERT INTO site_page_history (site_id, paths) VALUES (?, ?) ON CONFLICT(site_id) DO UPDATE SET paths = excluded.paths").run(site, JSON.stringify(paths));
}

function historyPaths(db, site = siteId) {
  const row = db.prepare("SELECT paths FROM site_page_history WHERE site_id = ?").get(site);
  return row ? JSON.parse(row.paths) : null;
}

function writePages(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const absolute = path.join(dir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, "utf8");
  }
}

function assertStub(dir, relPath) {
  const absolute = path.join(dir, ...relPath.split("/"));
  assert.ok(fs.existsSync(absolute), `expected stub at ${relPath}`);
  assert.ok(fs.readFileSync(absolute).equals(STUB_BYTES), `expected exact canonical stub at ${relPath}`);
}

function seedListing(db, opts) {
  db.prepare(
    `INSERT INTO franchises (id, owner_user_id, brand_name, slug, category, status, verification_tier, source_sheet, city_origin, total_investment_idr, min_investment_idr, short_desc, full_desc)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'FRANCHISOR', ?, ?, ?, ?, ?)`,
  ).run(
    opts.id, opts.owner ?? null, opts.brand, opts.slug, opts.category ?? null, opts.status ?? "free", opts.tier ?? "free",
    opts.city ?? null, opts.total ?? 10_000_000, opts.min ?? 10_000_000, `Deskripsi ${opts.brand}.`, `Deskripsi lengkap ${opts.brand}.`,
  );
  db.prepare(
    `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, canonical_url, publication_status, is_primary, first_published_at)
     VALUES (?, ?, ?, ?, ?, 'published', 1, CURRENT_TIMESTAMP)`,
  ).run(`pub-${opts.id}`, opts.id, siteId, opts.slug, `https://franchisee.id/peluang-usaha/${opts.slug}`);
}

function projectedRows(db) {
  return db.prepare(BUILD_SQL).all();
}

function landingArtifact(canonicalPath) {
  const clean = canonicalPath.replace(/^\/+/, "");
  return canonicalPath.endsWith("/") ? `${clean}index.html` : `${clean}.html`;
}

function writeProjectedDistribution(dir, rows) {
  const files = {
    "peluang-usaha/index.html": renderListingPage(rows as never),
    "peluang-usaha/kategori/index.html": renderCategoryIndexPage(rows as never),
    "peluang-usaha/kota/index.html": renderCityIndexPage(rows as never),
    "peluang-usaha/modal/index.html": renderCapitalIndexPage(rows as never),
  };
  for (const row of rows) files[`peluang-usaha/${row.slug}.html`] = renderDetailPage(row as never);
  for (const entry of getCategoryRouteEntries(rows as never)) {
    files[landingArtifact(entry.canonicalPath)] = renderCategoryLandingPage(entry, rows as never);
  }
  for (const entry of getCityRouteEntries(rows as never)) {
    files[landingArtifact(entry.canonicalPath)] = renderCityLandingPage(entry, rows as never);
  }
  for (const entry of getCapitalRouteEntries(rows as never)) {
    files[landingArtifact(entry.canonicalPath)] = renderCapitalLandingPage(entry, rows as never);
  }
  writePages(dir, files);
}

function buildDistributionFromProjection(db, dir) {
  const rows = projectedRows(db);
  writeProjectedDistribution(dir, rows);
  return rows;
}

function collectDistFiles(dir, prefix = "") {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, collectDistFiles(absolute, rel));
    else if (entry.isFile()) out[rel] = fs.readFileSync(absolute);
  }
  return out;
}

function makeRuntimeFetch(db, state) {
  const d1 = makeD1Fetch(db);
  return async (url, init = {}) => {
    const textUrl = String(url);
    if (textUrl.startsWith("https://api.cloudflare.com/")) return d1.fetchImpl(url, init);
    if (textUrl.startsWith("https://hooks.example.test/opaque")) {
      return new Response(JSON.stringify({ success: true, result: { id: "dep-a8" } }), { status: 200 });
    }
    if (textUrl.startsWith("https://franchisee.id")) {
      const parsed = new URL(textUrl);
      if (parsed.pathname === "/publish-receipt.json") return new Response(JSON.stringify(state.receipt), { status: 200 });
      const artifact = parsed.pathname === "/"
        ? "index.html"
        : parsed.pathname.endsWith("/")
          ? `${parsed.pathname.slice(1)}index.html`
          : /\.[a-z0-9]+$/i.test(parsed.pathname)
            ? parsed.pathname.slice(1)
            : `${parsed.pathname.slice(1)}.html`;
      const content = state.files[artifact];
      if (!content) return new Response("missing", { status: 404 });
      return new Response(content, { status: 200, headers: { "content-type": artifact.endsWith(".json") ? "application/json" : "text/html" } });
    }
    throw new Error(`unexpected fetch ${textUrl}`);
  };
}

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBuildFixture() {
  const fixture = fs.mkdtempSync(path.join(root, ".tmp-history-fixture-"));
  for (const dir of ["scripts", "src", "templates", "json"]) {
    fs.cpSync(path.join(root, dir), path.join(fixture, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(fixture, "peluang-usaha"), { recursive: true });
  return fixture;
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

async function main() {
  await test("A1 actual moderation, takedown, erasure and visibility handlers produce projected distributions whose disappearing pages become exact stubs", async () => {
    const db = makeHistoryDb();
    const dist1 = makeTemp("history-a1-one-");
    const dist2 = makeTemp("history-a1-two-");
    try {
      const adminBase = seedUser(db, "admin-a1", ["admin"]);
      const admin = { ...adminBase, roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
      const owner = seedUser(db, "owner-a1", ["franchisor"]);
      const applicant = seedUser(db, "applicant-a1", ["franchisor"]);
      seedListing(db, { id: "f-vis", brand: "Visibility Brand", slug: "visibility-listing" });
      seedListing(db, { id: "f-report", brand: "Reported Brand", slug: "report-listing" });
      seedListing(db, { id: "f-hold", brand: "Hold Brand", slug: "hold-listing" });
      seedListing(db, { id: "f-era", brand: "Erasure Brand", slug: "erasure-listing", owner: owner.id });
      seedListing(db, { id: "f-status", brand: "Status Brand", slug: "status-listing" });
      seedListing(db, { id: "f-review", brand: "Review Brand", slug: "review-listing" });
      seedListing(db, { id: "f-legacy", brand: "Legacy Hold Brand", slug: "legacy-listing" });
      db.prepare("INSERT INTO franchise_claims (id, franchise_id, claimant_user_id, status, evidence_text, reviewed_by_user_id) VALUES ('claim-era', 'f-era', ?, 'approved', 'bukti', ?)").run(owner.id, admin.id);
      const beforeRows = buildDistributionFromProjection(db, dist1);
      assert.equal(beforeRows.length, 7, "seven public listings exist before the mechanisms run");
      seedHistoryRow(db, siteId, collectPublicHtmlPaths(dist1));

      const d1 = makeD1(db);
      const visibility = await handleUpdatePublication(d1 as never, admin as never, { franchise_id: "f-vis", site_id: siteId, publication_status: "hidden" });
      assert.equal(visibility.status, 200, "visibility hide handler succeeds");

      db.prepare("INSERT INTO listing_reports (id, site_id, franchise_id, publication_id, reason, detail) VALUES (?, ?, ?, ?, ?, ?)").run("report-a1", siteId, "f-report", "pub-f-report", "informasi_menyesatkan", "Uji mekanisme");
      const reportResult = await handleResolveListingReport(d1 as never, admin as never, {
        report_id: "report-a1", publication_id: "pub-f-report", slug: "report-listing", expected_publication_status: "published", decision: "hide",
      });
      assert.equal(reportResult.status, 200, "report mechanism hides report-listing");

      db.prepare("INSERT INTO listing_moderation_holds (publication_id, site_id, franchise_id, report_id, reason, created_by, created_at, cleared_at) VALUES (?, ?, ?, NULL, ?, ?, CURRENT_TIMESTAMP, NULL)")
        .run("pub-f-hold", siteId, "f-hold", "manual_review_hold", admin.id);
      const holdState = db.prepare("SELECT p.publication_status, (SELECT COUNT(*) FROM listing_moderation_holds mh WHERE mh.publication_id = p.id AND mh.cleared_at IS NULL) AS active_holds FROM franchise_site_publications p WHERE p.id = 'pub-f-hold'").get();
      assert.equal(holdState.publication_status, "published", "active moderation hold keeps publication status published");
      assert.equal(holdState.active_holds, 1, "active moderation hold alone exists");

      db.prepare("UPDATE franchises SET status = 'suspended', updated_at = CURRENT_TIMESTAMP WHERE id = 'f-status'").run();
      const statusState = db.prepare("SELECT p.publication_status FROM franchise_site_publications p WHERE p.id = 'pub-f-status'").get();
      assert.equal(statusState.publication_status, "published", "status exclusion leaves publication published");

      db.prepare("INSERT INTO legacy_declaration_holds (franchise_id, review_id, site_id) VALUES (?, ?, ?)").run("f-legacy", "legacy-review-a1", siteId);
      assert.equal(db.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-f-legacy'").get().publication_status, "published", "legacy declaration hold leaves publication published");

      db.prepare("UPDATE franchises SET status = 'pending_review', updated_at = CURRENT_TIMESTAMP WHERE id = 'f-review'").run();
      db.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status) VALUES (?, ?, ?, 'pending')").run("review-a1", "f-review", applicant.id);
      db.prepare("UPDATE franchises SET status = 'unclaimed', updated_at = CURRENT_TIMESTAMP WHERE id = 'f-review'").run();
      const reviewState = db.prepare("SELECT f.status, p.publication_status, (SELECT status FROM franchise_submission_reviews sr WHERE sr.franchise_id = f.id) AS review_status FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = 'f-review'").get();
      assert.equal(reviewState.status, "unclaimed", "review exclusion keeps franchise status in the public set");
      assert.equal(reviewState.publication_status, "published", "review exclusion keeps publication published");
      assert.equal(reviewState.review_status, "pending", "pending submission review independently excludes the listing");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM listing_moderation_holds WHERE publication_id = 'pub-f-hold' AND cleared_at IS NULL").get().n, 1);

      const eraseD1 = makeD1(db);
      const erased = await eraseAccount(eraseD1 as never, owner.id, await erasureInputs(eraseD1 as never, owner.id, "salt-a1"));
      assert.equal(erased.state, "committed", JSON.stringify(erased));
      assert.ok(erased.brandsRemoved.includes("f-era"));
      assert.equal(projectedRows(db).length, 0, "real public projection is empty after all mechanisms");

      buildDistributionFromProjection(db, dist2);
      const result = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist2, fetchImpl: makeD1Fetch(db).fetchImpl });
      for (const slug of ["visibility-listing", "report-listing", "hold-listing", "erasure-listing", "status-listing", "review-listing", "legacy-listing"]) {
        assert.ok(result.stubPaths.includes(`peluang-usaha/${slug}.html`), `disappearing ${slug} receives a stub`);
        assertStub(dist2, `peluang-usaha/${slug}.html`);
      }
    } finally {
      fs.rmSync(dist1, { recursive: true, force: true });
      fs.rmSync(dist2, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A2 real test-data handlers and real public projection give both deleted test listings stubs", async () => {
    const db = makeHistoryDb();
    const dist1 = makeTemp("history-a2-one-");
    const dist2 = makeTemp("history-a2-two-");
    try {
      const actor = seedUser(db, "admin-clear", ["admin"]);
      const d1 = makeD1(db);
      for (const brand of ["Test Satu", "Test Dua"]) {
        const created = await handleCreateUnclaimed(d1 as never, { brand_name: brand, category: "Makanan & Minuman", min_capital: "1000000", city: "Ponorogo" }, actor as never);
        assert.equal(created.status, 200, `test listing ${brand} created through handler`);
      }
      const rowsBefore = buildDistributionFromProjection(db, dist1);
      assert.equal(rowsBefore.length, 2, "real public SQL projection publishes both test listings");
      const testSlugs = rowsBefore.map((row) => row.slug).sort();
      seedHistoryRow(db, siteId, collectPublicHtmlPaths(dist1));
      const cleared = await handleClearTestData(d1 as never, actor as never);
      assert.equal(cleared.status, 200);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM franchise_site_publications WHERE slug IN (?, ?)").get(...testSlugs).n, 0, "publication rows were deleted by the real handler");
      const rowsAfter = buildDistributionFromProjection(db, dist2);
      assert.equal(rowsAfter.length, 0, "real projection is empty after test-data clear");
      const result = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist2, fetchImpl: makeD1Fetch(db).fetchImpl });
      for (const slug of testSlugs) {
        assert.ok(result.stubPaths.includes(`peluang-usaha/${slug}.html`));
        assertStub(dist2, `peluang-usaha/${slug}.html`);
      }
    } finally {
      fs.rmSync(dist1, { recursive: true, force: true });
      fs.rmSync(dist2, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A3 renaming the publication twice with projected builds gives both previous addresses stubs while newest remains public", async () => {
    const db = makeHistoryDb();
    const d1 = makeTemp("history-a3-one-");
    const d2 = makeTemp("history-a3-two-");
    const d3 = makeTemp("history-a3-three-");
    try {
      seedListing(db, { id: "f-a", brand: "Name One", slug: "name-one" });
      buildDistributionFromProjection(db, d1);
      seedHistoryRow(db, siteId, collectPublicHtmlPaths(d1));
      const rename = (slug, brand) => {
        db.prepare("UPDATE franchise_site_publications SET slug = ?, canonical_url = ? WHERE id = 'pub-f-a'").run(slug, `https://franchisee.id/peluang-usaha/${slug}`);
        db.prepare("UPDATE franchises SET slug = ?, brand_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 'f-a'").run(slug, brand);
      };
      rename("name-two", "Name Two");
      const rows2 = buildDistributionFromProjection(db, d2);
      assert.equal(rows2[0].slug, "name-two", "projection reflects the renamed publication");
      const second = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d2, fetchImpl: makeD1Fetch(db).fetchImpl });
      assert.ok(second.stubPaths.includes("peluang-usaha/name-one.html"));
      assertStub(d2, "peluang-usaha/name-one.html");
      assert.equal(fs.readFileSync(path.join(d2, "peluang-usaha", "name-two.html"), "utf8"), renderDetailPage(rows2[0] as never));
      rename("name-three", "Name Three");
      const rows3 = buildDistributionFromProjection(db, d3);
      assert.equal(rows3[0].slug, "name-three");
      const third = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d3, fetchImpl: makeD1Fetch(db).fetchImpl });
      assertStub(d3, "peluang-usaha/name-one.html");
      assertStub(d3, "peluang-usaha/name-two.html");
      assert.equal(fs.readFileSync(path.join(d3, "peluang-usaha", "name-three.html"), "utf8"), renderDetailPage(rows3[0] as never));
      assert.ok(!third.stubPaths.includes("peluang-usaha/name-three.html"));
    } finally {
      fs.rmSync(d1, { recursive: true, force: true });
      fs.rmSync(d2, { recursive: true, force: true });
      fs.rmSync(d3, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A4 republished and reassigned real rendered listings work in both filename shapes with current bytes and no stub collision", async () => {
    const db = makeHistoryDb();
    const d1 = makeTemp("history-a4-flat-");
    try {
      seedListing(db, { id: "f-republished", brand: "Republished Brand", slug: "kopi-a" });
      buildDistributionFromProjection(db, d1);
      const rows = projectedRows(db);
      assert.equal(rows.length, 1);
      seedHistoryRow(db, siteId, ["peluang-usaha/kopi-a/index.html"]);
      const republished = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d1, fetchImpl: makeD1Fetch(db).fetchImpl });
      assert.deepEqual(republished.stubPaths, [], "nested historical shape is not stubbed when flat current listing exists");
      assert.equal(fs.readFileSync(path.join(d1, "peluang-usaha", "kopi-a.html"), "utf8"), renderDetailPage(rows[0] as never));
      assert.ok(!fs.existsSync(path.join(d1, "peluang-usaha", "kopi-a", "index.html")));
      assert.ok(fs.readFileSync(path.join(d1, "peluang-usaha", "kopi-a.html"), "utf8").includes("franchise_id=f-republished"));
    } finally {
      fs.rmSync(d1, { recursive: true, force: true });
      db.close();
    }

    const dbNested = makeHistoryDb();
    const dNested = makeTemp("history-a4-nested-");
    try {
      seedListing(dbNested, { id: "f-reassigned", brand: "Reassigned Brand", slug: "kopi-b" });
      const rows = projectedRows(dbNested);
      const rendered = renderDetailPage(rows[0] as never);
      writePages(dNested, {
        "peluang-usaha/kopi-b/index.html": rendered,
        "peluang-usaha/index.html": renderListingPage(rows as never),
      });
      seedHistoryRow(dbNested, siteId, ["peluang-usaha/kopi-b.html"]);
      const reassigned = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dNested, fetchImpl: makeD1Fetch(dbNested).fetchImpl });
      assert.deepEqual(reassigned.stubPaths, [], "flat historical shape is not stubbed when nested current listing exists");
      assert.ok(!fs.existsSync(path.join(dNested, "peluang-usaha", "kopi-b.html")));
      assert.equal(fs.readFileSync(path.join(dNested, "peluang-usaha", "kopi-b", "index.html"), "utf8"), rendered);
    } finally {
      fs.rmSync(dNested, { recursive: true, force: true });
      dbNested.close();
    }
  });

  await test("A5 real route helpers and projected rows give disappearing Ponorogo, category and capital pages stubs while survivors carry current IDs only", async () => {
    const db = makeHistoryDb();
    const d1 = makeTemp("history-a5-one-");
    const d2 = makeTemp("history-a5-two-");
    try {
      const adminBase = seedUser(db, "admin-a5", ["admin"]);
      const admin = { ...adminBase, roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
      seedListing(db, { id: "f-a", brand: "Ponorogo Cantik", slug: "ponorogo-cantik", category: "Kesehatan & Kecantikan", city: "Ponorogo", total: 10_000_000, min: 10_000_000 });
      seedListing(db, { id: "f-b", brand: "Ponorogo Kuliner", slug: "ponorogo-kuliner", category: "Makanan & Minuman", city: "Ponorogo", total: 30_000_000, min: 30_000_000 });
      const rowsBefore = buildDistributionFromProjection(db, d1);
      const cityBefore = getCityRouteEntries(rowsBefore as never).find((entry) => entry.slug === "ponorogo");
      assert.ok(cityBefore && cityBefore.rows.length === 2, "Ponorogo city landing exists with two listings");
      const categoryBefore = getCategoryRouteEntries(rowsBefore as never).find((entry) => entry.slug === "kesehatan-kecantikan");
      assert.ok(categoryBefore, "Kesehatan Kecantikan landing exists");
      const capitalBefore = getCapitalRouteEntries(rowsBefore as never).map((entry) => entry.slug);
      assert.ok(capitalBefore.includes("10-25-juta") && capitalBefore.includes("25-50-juta"), "both capital ranges exist before removal");
      seedHistoryRow(db, siteId, collectPublicHtmlPaths(d1));

      const hidden = await handleUpdatePublication(makeD1(db) as never, admin as never, { franchise_id: "f-a", site_id: siteId, publication_status: "hidden" });
      assert.equal(hidden.status, 200);
      const rowsAfter = buildDistributionFromProjection(db, d2);
      assert.equal(rowsAfter.length, 1, "one Ponorogo listing remains public");
      assert.ok(!getCityRouteEntries(rowsAfter as never).some((entry) => entry.slug === "ponorogo"), "Ponorogo city route disappears below threshold");
      assert.ok(!getCategoryRouteEntries(rowsAfter as never).some((entry) => entry.slug === "kesehatan-kecantikan"), "Kesehatan Kecantikan route disappears");
      const survivingCapital = getCapitalRouteEntries(rowsAfter as never);
      assert.ok(!survivingCapital.some((entry) => entry.slug === "10-25-juta"), "10-25 juta range disappears");
      assert.ok(survivingCapital.some((entry) => entry.slug === "25-50-juta"));
      assert.ok(survivingCapital.every((entry) => entry.rows.every((row) => row.id === "f-b")), "surviving capital rows contain only current listing IDs");

      const result = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d2, fetchImpl: makeD1Fetch(db).fetchImpl });
      for (const relPath of [
        "peluang-usaha/kategori/kesehatan-kecantikan.html",
        "peluang-usaha/kota/ponorogo.html",
        "peluang-usaha/modal/10-25-juta.html",
      ]) {
        assert.ok(result.stubPaths.includes(relPath), `${relPath} receives a stub`);
        assertStub(d2, relPath);
      }
      const survivingCategory = getCategoryRouteEntries(rowsAfter as never).find((entry) => entry.slug === "makanan-minuman");
      assert.ok(survivingCategory);
      assert.ok(survivingCategory.rows.every((row) => row.id === "f-b"));
      const categoryHtml = fs.readFileSync(path.join(d2, ...landingArtifact(survivingCategory.canonicalPath).split("/")), "utf8");
      assert.ok(categoryHtml.includes('data-franchise-id="f-b"') && !categoryHtml.includes('data-franchise-id="f-a"'));
      assert.ok(categoryHtml.includes("Ponorogo Kuliner") && !categoryHtml.includes("Ponorogo Cantik"));
      const modalHtml = fs.readFileSync(path.join(d2, "peluang-usaha", "modal", "25-50-juta.html"), "utf8");
      assert.ok(modalHtml.includes("Ponorogo Kuliner") && !modalHtml.includes("Ponorogo Cantik"));
    } finally {
      fs.rmSync(d1, { recursive: true, force: true });
      fs.rmSync(d2, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A6 an unknown additional public HTML route receives a stub without a route-specific rule", async () => {
    const db = makeHistoryDb();
    try {
      seedHistoryRow(db, siteId, ["index.html"]);
      const { fetchImpl } = makeD1Fetch(db);
      const d1 = makeTemp("history-a6-one-");
      const d2 = makeTemp("history-a6-two-");
      try {
        writePages(d1, {
          "resep-kopi/index.html": "<html>Unknown public route</html>",
          "promo/spesial.html": "<html>Second unknown route</html>",
          "index.html": "<html>home</html>",
        });
        await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d1, fetchImpl });
        writePages(d2, { "index.html": "<html>home</html>" });
        const result = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d2, fetchImpl });
        assert.deepEqual(result.stubPaths, ["promo/spesial.html", "resep-kopi/index.html"]);
        assertStub(d2, "promo/spesial.html");
        assertStub(d2, "resep-kopi/index.html");
      } finally {
        fs.rmSync(d1, { recursive: true, force: true });
        fs.rmSync(d2, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  await test("A7 independent empty working directories persist historical stubs from D1 only", async () => {
    const db = makeHistoryDb();
    try {
      seedHistoryRow(db, siteId, ["index.html"]);
      const { fetchImpl } = makeD1Fetch(db);
      const d1 = makeTemp("history-a7-one-");
      const d2 = makeTemp("history-a7-two-");
      try {
        writePages(d1, { "peluang-usaha/persisted.html": "<html>Published once</html>", "index.html": "<html>home</html>" });
        await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d1, fetchImpl });
        fs.rmSync(d1, { recursive: true, force: true });
        writePages(d2, { "peluang-usaha/current.html": "<html>Current page</html>" });
        const result = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: d2, fetchImpl });
        assert.deepEqual(result.stubPaths, ["index.html", "peluang-usaha/persisted.html"]);
        assertStub(d2, "peluang-usaha/persisted.html");
        assertStub(d2, "index.html");
        assert.equal(fs.readFileSync(path.join(d2, "peluang-usaha", "current.html"), "utf8"), "<html>Current page</html>");
      } finally {
        if (fs.existsSync(d1)) fs.rmSync(d1, { recursive: true, force: true });
        fs.rmSync(d2, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  await test("A8 handleFranchisorSubmit and real hide handler drive their own queued requests through poller and host build fixture", async () => {
    const db = makeHistoryDb();
    const dirs = [];
    try {
      const applicant = seedUser(db, "applicant-a8", ["franchisor"]);
      const adminBase = seedUser(db, "admin-a8", ["admin"]);
      const admin = { ...adminBase, roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
      seedHistoryRow(db, siteId, ["peluang-usaha/index.html"]);
      const d1 = makeD1(db);
      const submitted = await handleFranchisorSubmit(d1 as never, { ...A8_SUBMISSION }, false, applicant as never);
      const submittedBody = await submitted.json() as Record<string, any>;
      assert.equal(submitted.status, 200, JSON.stringify(submittedBody));
      assert.equal(submittedBody.status, "published");
      const franchiseId = String(submittedBody.franchise_id);
      assert.ok(franchiseId);
      const slug = db.prepare("SELECT slug FROM franchise_site_publications WHERE franchise_id = ?").get(franchiseId).slug;
      assert.ok(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ? AND status IN ('pending','failed_retryable')").get(franchiseId).n >= 1, "submission enqueued its own rebuild request");

      const revision = "a".repeat(40);
      const pollerEnv = {
        GITHUB_REPOSITORY: "cfpages-syamsulalam-net/Franchisee.id",
        SITE_ID: siteId,
        PAGES_PROJECT_NAME: "franchisee-id",
        TARGET_REF: "main",
        GITHUB_REF_TYPE: "branch",
        GITHUB_REF_NAME: "main",
        GITHUB_DEFAULT_BRANCH: "main",
        CLOUDFLARE_ACCOUNT_ID: "0ba63b7f0096bc267a93fe5c80b1f571",
        CLOUDFLARE_D1_DATABASE_ID: "812cd8ac-edd0-45d9-981f-c9a15358317b",
        CLOUDFLARE_API_TOKEN: "opaque-token",
        DEPLOY_HOOK_URL: "https://hooks.example.test/opaque",
        SOURCE_REVISION: revision,
        PUBLISH_BASE_URL: "https://franchisee.id",
      };
      const hostEnv = {
        CF_PAGES: "1",
        CF_PAGES_PROJECT_NAME: "franchisee-id",
        CF_PAGES_BRANCH: "main",
        CF_PAGES_COMMIT_SHA: revision,
        CLOUDFLARE_API_TOKEN: "opaque-token",
      };
      const runtimeState = { files: {}, receipt: null as any };
      const runtimeFetch = makeRuntimeFetch(db, runtimeState);
      const siteBuild = (distDir) => (buildEnv) => {
        const rows = projectedRows(db);
        writeProjectedDistribution(distDir, rows);
        if (buildEnv.PUBLISH_EXPORT_STAGING_FILE) fs.writeFileSync(buildEnv.PUBLISH_EXPORT_STAGING_FILE, JSON.stringify(rows), "utf8");
      };

      const publishDir = makeTemp("history-a8-publish-");
      dirs.push(publishDir);
      const poll1 = await pollerRun(pollerEnv, runtimeFetch as never, { now: "2026-01-02T10:00:00.000Z" });
      assert.equal(poll1.should_publish, true, JSON.stringify(poll1));
      await dispatchHook(pollerEnv, runtimeFetch as never, { now: "2026-01-02T10:00:01.000Z", attemptId: poll1.attempt_id });
      await captureHostHookContext(hostEnv, runtimeFetch as never);
      await runHostPublishBuild({
        env: hostEnv, fetchImpl: runtimeFetch as never, distDir: publishDir, stagingParentDir: dirs[0] ? path.dirname(publishDir) : undefined,
        log: () => {}, runSiteBuild: siteBuild(publishDir),
      });
      assert.ok(fs.existsSync(path.join(publishDir, "peluang-usaha", `${slug}.html`)));
      runtimeState.receipt = JSON.parse(fs.readFileSync(path.join(publishDir, "publish-receipt.json"), "utf8"));
      runtimeState.files = collectDistFiles(publishDir);
      const finalized1 = await finalizeAttempt(pollerEnv, runtimeFetch as never, { now: "2026-01-02T10:00:10.000Z", attemptId: poll1.attempt_id });
      assert.equal(finalized1.verified, true);

      const hidden = await handleUpdatePublication(makeD1(db) as never, admin as never, { franchise_id: franchiseId, site_id: siteId, publication_status: "hidden" });
      assert.equal(hidden.status, 200, "real publication handler hides the listing");
      assert.ok(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ? AND status IN ('pending','failed_retryable')").get(franchiseId).n >= 1, "hide handler enqueued its own rebuild request");

      const removeDir = makeTemp("history-a8-remove-");
      dirs.push(removeDir);
      const poll2 = await pollerRun(pollerEnv, runtimeFetch as never, { now: "2026-01-03T10:00:00.000Z" });
      assert.equal(poll2.should_publish, true, JSON.stringify(poll2));
      await dispatchHook(pollerEnv, runtimeFetch as never, { now: "2026-01-03T10:00:01.000Z", attemptId: poll2.attempt_id });
      await captureHostHookContext(hostEnv, runtimeFetch as never);
      await runHostPublishBuild({
        env: hostEnv, fetchImpl: runtimeFetch as never, distDir: removeDir, stagingParentDir: path.dirname(removeDir),
        log: () => {}, runSiteBuild: siteBuild(removeDir),
      });
      const receipt2 = JSON.parse(fs.readFileSync(path.join(removeDir, "publish-receipt.json"), "utf8"));
      assert.ok(receipt2.stub_routes.includes(`/peluang-usaha/${slug}`), "removal host build returns the generated stub route");
      assertStub(removeDir, `peluang-usaha/${slug}.html`);
      runtimeState.receipt = receipt2;
      runtimeState.files = collectDistFiles(removeDir);
      const finalized2 = await finalizeAttempt(pollerEnv, runtimeFetch as never, { now: "2026-01-03T10:00:10.000Z", attemptId: poll2.attempt_id });
      assert.equal(finalized2.verified, true);
    } finally {
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A4/A9/A13 one address module: both filename shapes, a 200-character slug and every malformed review path", async () => {
    const long = "a".repeat(200);
    for (const [artifact, route] of [
      ["index.html", "/"],
      ["promo/old.html", "/promo/old"],
      ["promo/old/index.html", "/promo/old/"],
      ["peluang-usaha/kopi-susu.html", "/peluang-usaha/kopi-susu"],
      ["peluang-usaha/kopi_susu/index.html", "/peluang-usaha/kopi_susu/"],
      [`peluang-usaha/${long}.html`, `/peluang-usaha/${long}`],
    ]) {
      assert.equal(parseArtifact(artifact).route, route);
      assert.equal(artifactForRoute(route), artifact);
    }
    assert.equal(parseArtifact("promo/old.html").key, parseArtifact("promo/old/index.html").key);

    const db = makeHistoryDb();
    try {
      seedHistoryRow(db, siteId, ["index.html"]);
      for (const bad of ["promo/..html", "promo/...html", "promo/.html", "promo/old.html.html"]) {
        assert.throws(() => parseArtifact(bad), undefined, `address module rejects ${bad}`);
        assert.throws(() => normalizePageHistoryPaths([bad]), undefined, `history rejects ${bad}`);
        const folder = makeTemp("history-bad-path-");
        try {
          writePages(folder, { [bad]: "<html>bad</html>", "index.html": "<html>home</html>" });
          assert.throws(() => collectPublicHtmlPaths(folder), undefined, `inventory rejects ${bad}`);
          const { fetchImpl, calls } = makeD1Fetch(db);
          await assert.rejects(() => seedHistory({ env: D1_ENV, siteId, folder, fetchImpl }));
          await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: folder, fetchImpl }));
          assert.equal(calls.length, 0, `${bad} never reaches D1`);
        } finally {
          fs.rmSync(folder, { recursive: true, force: true });
        }
      }
      assert.deepEqual(historyPaths(db), ["index.html"]);
    } finally {
      db.close();
    }
  });

  // step 3: two-way comparison of the real projected distribution, before any history statement
  await test("A5/A11 each restored obsolete artifact and each missing page aborts before registration; exact retry stubs stay valid", async () => {
    const db = makeHistoryDb();
    const before = makeTemp("history-set-before-");
    const after = makeTemp("history-set-after-");
    try {
      seedListing(db, { id: "f-keep", brand: "Keep Brand", slug: "keep-brand", category: "Makanan & Minuman", city: "Ponorogo" });
      seedListing(db, { id: "f-gone", brand: "Gone Brand", slug: "gone-brand", category: "Kesehatan & Kecantikan", city: "Ponorogo", min: 600_000_000, total: 600_000_000 });
      for (const n of [1, 2, 3]) seedListing(db, { id: `f-m${n}`, brand: `Madiun Brand ${n}`, slug: `madiun-brand-${n}`, category: "Makanan & Minuman", city: "Madiun" });
      const renderRows = () => projectedRows(db).map((row) => D1FranchiseRowSchema.parse(row)).sort(compareFranchises);
      writeProjectedDistribution(before, renderRows());
      seedHistoryRow(db, siteId, collectPublicHtmlPaths(before));
      db.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE franchise_id IN ('f-gone', 'f-m3')").run();
      const rows = renderRows();
      writeProjectedDistribution(after, rows);

      const oldFiles = collectDistFiles(before);
      const newFiles = collectDistFiles(after);
      const obsolete = Object.keys(oldFiles).filter((name) => !newFiles[name]).sort();
      for (const family of ["peluang-usaha/kategori/", "peluang-usaha/kota/", "peluang-usaha/modal/"]) {
        assert.ok(obsolete.some((name) => name.startsWith(family)), `fixture removes a ${family} page`);
      }
      assert.ok(obsolete.includes("peluang-usaha/gone-brand.html"));

      const { fetchImpl, calls } = makeD1Fetch(db);
      const prepare = () => prepareProductionDistribution({ distDir: after, rows, cfg: HOST_PRODUCTION, env: D1_ENV, fetchImpl, renderRootDir: root });
      const restore = (name, bytes) => {
        const target = path.join(after, ...name.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
        return target;
      };
      for (const name of obsolete) {
        const target = restore(name, oldFiles[name]);
        await assert.rejects(prepare, /undeclared listing page|unexpected (category|city|capital) page/, name);
        fs.rmSync(target);
      }
      assert.ok(obsolete.includes("peluang-usaha/kota/ponorogo.html"), "Ponorogo drops from two listings to one");
      const survivor = "peluang-usaha/kota/madiun.html";
      assert.ok(oldFiles[survivor] && newFiles[survivor] && !oldFiles[survivor].equals(newFiles[survivor]), "Madiun drops from three listings to two");
      restore(survivor, oldFiles[survivor]);
      await assert.rejects(prepare, /does not match independent render/);
      fs.rmSync(path.join(after, ...survivor.split("/")));
      await assert.rejects(prepare, /expected city page is missing/);
      restore(survivor, newFiles[survivor]);
      assert.equal(calls.length, 0, "no rejected distribution reaches history");

      const first = await prepare();
      assert.deepEqual(first.pageHistory.stubPaths, obsolete);
      for (const name of obsolete) assertStub(after, name);
      const retry = await prepare();
      assert.deepEqual(retry.stubRoutes, first.stubRoutes);
      assert.equal(calls.length, 2, "one history statement per accepted preparation");
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
      fs.rmSync(after, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A10 --limit 1 --write-bridge-pages in a disposable fixture leaves abo-meatshop bytes unchanged with no stub, pruning or history mutation", async () => {
    const fixture = makeBuildFixture();
    const stageDir = makeTemp("history-a10-stage-");
    try {
      const aboPath = path.join(fixture, "peluang-usaha", "abo-meatshop.html");
      const aboBytes = Buffer.from('<!-- d1-generated:franchisee.id:v1 slug=abo-meatshop -->\n<html>ABO MEATSHOP PREVIOUS BYTES</html>\n', "utf8");
      fs.writeFileSync(aboPath, aboBytes);
      fs.writeFileSync(path.join(fixture, "json", "d1-generated-pages-manifest.json"), JSON.stringify({
        generator: "d1-franchise-pages",
        site_id: "site_franchisee_id",
        generated_at: "2026-01-01T00:00:00.000Z",
        pages: {
          "abo-meatshop": {
            franchise_id: "f-abo",
            slug: "abo-meatshop",
            path: "peluang-usaha/abo-meatshop.html",
            hash: "a".repeat(64),
            data_hash: "b".repeat(64),
            generated_at: "2026-01-01T00:00:00.000Z",
          },
        },
      }));
      const env = { ...process.env, CLOUDFLARE_API_TOKEN: "", APPDATA: stageDir, HOME: stageDir, USERPROFILE: stageDir };
      const rejected = spawnSync(process.execPath, [
        path.join(root, "node_modules/tsx/dist/cli.mjs"),
        "scripts/build-d1-franchise-pages.ts",
        "--from-json",
        "json/d1-franchise-static-data.json",
        "--limit",
        "1",
        "--dry-run",
        "--export-staging-out",
        path.join(stageDir, "public-export.json"),
      ], { cwd: fixture, env, encoding: "utf8", timeout: 60000 });
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr + rejected.stdout, /--limit cannot be used with production export staging/);

      const db = makeHistoryDb();
      const dbFile = path.join(stageDir, "d1.sqlite");
      try {
        seedListing(db, { id: "f-first", brand: "Aaa First", slug: "aaa-first" });
        seedListing(db, { id: "f-abo", brand: "Zzz Meatshop", slug: "abo-meatshop" });
        seedHistoryRow(db, siteId, ["peluang-usaha/abo-meatshop.html"]);
        assert.equal(projectedRows(db)[0].slug, "aaa-first", "abo-meatshop is outside the first row");
        db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);
      } finally {
        db.close();
      }
      const logPath = path.join(stageDir, "d1-sql.log");
      const preloadPath = path.join(stageDir, "offline-d1.mjs");
      fs.writeFileSync(preloadPath, `
        import { appendFileSync } from 'node:fs';
        import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(${JSON.stringify(dbFile)});
        globalThis.fetch = async (url, init = {}) => {
          if (!String(url).startsWith('https://api.cloudflare.com/')) throw new Error('UNPLANNED_NETWORK_TRANSPORT');
          const body = JSON.parse(String(init.body || '{}'));
          appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(body.sql) + '\\n');
          const rows = db.prepare(body.sql).all(...(body.params || []));
          return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta: { changes: 0, rows_read: rows.length } }] }), { status: 200 });
        };
      `);
      const builderEnv = { ...env, CLOUDFLARE_API_TOKEN: "test-token-value", NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}` };
      delete builderEnv.PUBLISH_EXPORT_STAGING_FILE;
      const built = spawnSync(process.execPath, [
        path.join(root, "node_modules/tsx/dist/cli.mjs"),
        "scripts/build-d1-franchise-pages.ts",
        "--limit",
        "1",
        "--write-bridge-pages",
      ], { cwd: fixture, env: builderEnv, encoding: "utf8", timeout: 60000 });
      assert.equal(built.status, 0, built.stderr || built.stdout);
      assert.deepEqual(fs.readFileSync(aboPath), aboBytes, "abo-meatshop outside --limit selection keeps its exact bytes");
      assert.ok(fs.existsSync(path.join(fixture, "peluang-usaha", "aaa-first.html")), "selected first listing is written");
      for (const name of fs.readdirSync(path.join(fixture, "peluang-usaha")).filter((entry) => entry.endsWith(".html"))) {
        assert.ok(!fs.readFileSync(path.join(fixture, "peluang-usaha", name)).equals(STUB_BYTES), `partial build must not generate stubs: ${name}`);
      }
      const statements = fs.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(statements.length, 1, "the partial build runs only the public export");
      assert.ok(!statements.some((sql) => /site_page_history/i.test(sql)), "zero history statements");
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  });

  await test("A12 real build outputs after removal: exact stub, clean directory/search datasets/counts and all three sitemaps", async () => {
    const db = makeHistoryDb();
    const distBefore = makeTemp("history-a12-before-");
    const dist = makeTemp("history-a12-dist-");
    const fixture = makeBuildFixture();
    try {
      const adminBase = seedUser(db, "admin-a12", ["admin"]);
      const admin = { ...adminBase, roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
      seedListing(db, { id: "f-public", brand: "Public Brand", slug: "public-brand", category: "Makanan & Minuman", status: "unclaimed", tier: "unclaimed" });
      seedListing(db, { id: "f-removed", brand: "Removed Secret Brand", slug: "removed-secret-brand", category: "Makanan & Minuman", status: "unclaimed", tier: "unclaimed" });
      buildDistributionFromProjection(db, distBefore);
      seedHistoryRow(db, siteId, collectPublicHtmlPaths(distBefore));
      const hidden = await handleUpdatePublication(makeD1(db) as never, admin as never, { franchise_id: "f-removed", site_id: siteId, publication_status: "hidden" });
      assert.equal(hidden.status, 200);
      const rowsAfter = projectedRows(db);
      assert.deepEqual(rowsAfter.map((row) => row.id), ["f-public"]);
      fs.writeFileSync(path.join(fixture, "rows-after.json"), JSON.stringify(rowsAfter), "utf8");
      const env = { ...process.env, CLOUDFLARE_API_TOKEN: "", APPDATA: distBefore, HOME: distBefore, USERPROFILE: distBefore };
      const built = spawnSync(process.execPath, [
        path.join(root, "node_modules/tsx/dist/cli.mjs"),
        "scripts/build-d1-franchise-pages.ts",
        "--from-json",
        "rows-after.json",
        "--write-bridge-pages",
      ], { cwd: fixture, env, encoding: "utf8", timeout: 60000 });
      assert.equal(built.status, 0, built.stderr || built.stdout);
      const staticData = JSON.parse(fs.readFileSync(path.join(fixture, "json", "d1-franchise-static-data.json"), "utf8"));
      assert.deepEqual(staticData.map((row) => row.id), ["f-public"], "search dataset after removal contains only current public rows");
      assert.ok(!JSON.stringify(staticData).includes("removed-secret-brand"));
      const unclaimedData = JSON.parse(fs.readFileSync(path.join(fixture, "json", "unclaimed-brands.json"), "utf8"));
      assert.deepEqual(unclaimedData.map((row) => row.slug), ["public-brand"], "unclaimed search dataset count is current only");
      const builtDirectoryHtml = fs.readFileSync(path.join(fixture, "peluang-usaha", "index.html"), "utf8");
      assert.ok(builtDirectoryHtml.includes("public-brand") && !builtDirectoryHtml.includes("removed-secret-brand"));
      assert.equal((builtDirectoryHtml.match(/\bdata-franchise-id="/g) || []).length, 1, "directory card count reflects only current public listings");

      writeProjectedDistribution(dist, rowsAfter);
      const projectedDirectoryHtml = fs.readFileSync(path.join(dist, "peluang-usaha", "index.html"), "utf8");
      assert.ok(projectedDirectoryHtml.includes("1 peluang franchise"), "directory description count excludes removed listing");
      assert.ok(projectedDirectoryHtml.includes("public-brand") && !projectedDirectoryHtml.includes("removed-secret-brand"));
      assert.equal((projectedDirectoryHtml.match(/\bdata-franchise-id="/g) || []).length, 1, "projected directory card count excludes removed listing");
      const result = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl: makeD1Fetch(db).fetchImpl });
      assert.ok(result.stubPaths.includes("peluang-usaha/removed-secret-brand.html"));
      assertStub(dist, "peluang-usaha/removed-secret-brand.html");
      const stub = fs.readFileSync(path.join(dist, "peluang-usaha", "removed-secret-brand.html"), "utf8");
      assert.equal(stub, renderRemovedListingPage());
      assert.ok(stub.includes('<meta name="robots" content="noindex">'));
      assert.ok(stub.includes("Penawaran ini sudah tidak tersedia."));
      assert.ok(stub.includes('href="/peluang-usaha/"'));
      assert.ok(!/<script\b/i.test(stub) && !/\bsrc\s*=/i.test(stub) && !/https?:\/\//i.test(stub));
      for (const leaked of ["Removed Secret Brand", "public-brand", "data-franchise-card", "logo"]) assert.ok(!stub.includes(leaked));
      const categoryRows = getCategoryRouteEntries(rowsAfter as never).reduce((total, entry) => total + entry.rows.length, 0);
      assert.equal(categoryRows, 1, "category counts exclude removed listing");
      assert.ok(!fs.readFileSync(path.join(dist, "peluang-usaha", "kategori", "makanan-minuman.html"), "utf8").includes("removed-secret-brand"));

      const sitemapScript = `import { buildSitemap } from ${JSON.stringify(pathToFileURL(path.join(root, "scripts", "build-sitemap.mjs")).href)}; const urls = await buildSitemap(process.argv[1]); console.log(JSON.stringify([...urls]));`;
      const sitemapRun = spawnSync(process.execPath, ["--input-type=module", "-e", sitemapScript, dist], { encoding: "utf8" });
      assert.equal(sitemapRun.status, 0, sitemapRun.stderr || sitemapRun.stdout);
      for (const name of ["sitemap.xml", "sitemap_index.xml", "sitemap-complete.xml"]) {
        const xml = fs.readFileSync(path.join(dist, name), "utf8");
        assert.ok(!xml.includes("removed-secret-brand"), `${name} must not contain a stub or removed listing`);
      }
      const stored = historyPaths(db);
      assert.ok(stored.includes("peluang-usaha/removed-secret-brand.html"));
      assert.ok(!JSON.stringify(stored).includes("Removed Secret Brand"));

      const hiddenLast = await handleUpdatePublication(makeD1(db) as never, admin as never, { franchise_id: "f-public", site_id: siteId, publication_status: "hidden" });
      assert.equal(hiddenLast.status, 200, "last public listing can be hidden");
      const rowsEmpty = projectedRows(db);
      assert.equal(rowsEmpty.length, 0, "real projection is empty after the last listing is hidden");
      fs.writeFileSync(path.join(fixture, "rows-empty.json"), JSON.stringify(rowsEmpty), "utf8");
      const builtEmpty = spawnSync(process.execPath, [
        path.join(root, "node_modules/tsx/dist/cli.mjs"),
        "scripts/build-d1-franchise-pages.ts",
        "--from-json",
        "rows-empty.json",
        "--write-bridge-pages",
      ], { cwd: fixture, env, encoding: "utf8", timeout: 60000 });
      assert.equal(builtEmpty.status, 0, builtEmpty.stderr || builtEmpty.stdout);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture, "json", "d1-franchise-static-data.json"), "utf8")), [], "empty snapshot is written as an array");
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture, "json", "unclaimed-brands.json"), "utf8")), []);
      const emptyDirectoryHtml = fs.readFileSync(path.join(fixture, "peluang-usaha", "index.html"), "utf8");
      assert.equal((emptyDirectoryHtml.match(/\bdata-franchise-id="/g) || []).length, 0, "empty directory has zero listing cards");
      fs.copyFileSync(path.join(root, "index.html"), path.join(fixture, "index.html"));
      fs.mkdirSync(path.join(fixture, "dist"), { recursive: true });
      const legacyCopy = spawnSync(process.execPath, [path.join(fixture, "scripts", "copy-legacy-static.mjs")], { cwd: fixture, env, encoding: "utf8", timeout: 60000 });
      assert.equal(legacyCopy.status, 0, legacyCopy.stderr || legacyCopy.stdout);
      const copiedHome = fs.readFileSync(path.join(fixture, "dist", "index.html"), "utf8");
      assert.match(copiedHome, /<span data-fr-count="brand">0<\/span>/, "copied homepage emits zero brands for an empty snapshot");
      assert.match(copiedHome, /<span data-fr-count="category">0<\/span>/, "copied homepage emits zero categories for an empty snapshot");
    } finally {
      fs.rmSync(distBefore, { recursive: true, force: true });
      fs.rmSync(dist, { recursive: true, force: true });
      fs.rmSync(fixture, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A13 malformed history, missing seed, D1 failure, truncation, invalid paths, site isolation and excess files fail safely", async () => {
    const db = makeHistoryDb();
    try {
      const dist = makeTemp("history-a13-");
      try {
        writePages(dist, { "index.html": "<html>intact</html>" });
        const before = fs.readFileSync(path.join(dist, "index.html"), "utf8");
        const { fetchImpl } = makeD1Fetch(db);
        await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl }), /seed is missing/);
        assert.equal(fs.readFileSync(path.join(dist, "index.html"), "utf8"), before);
        seedHistoryRow(db, siteId, ["index.html"]);
        const malformed = async () => new Response(JSON.stringify({ success: true, result: [{ success: true, results: [{ paths: '{"bad":1}' }], meta: { changes: 1, rows_read: 1 } }] }), { status: 200 });
        await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl: malformed }), /not an array|invalid/);
        const failure = makeD1Fetch(db, { httpStatus: 500 });
        await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl: failure.fetchImpl }), /D1 request failed/);
        const truncated = makeD1Fetch(db, { truncated: true });
        await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl: truncated.fetchImpl }), /truncated/);
        for (const bad of ["../x.html", "a/../x.html", "/abs.html", "a\\x.html", "peluang-usaha/kategori.html", "peluang-usaha/Bad Slug.html", "promo/old sale.html", "x.txt", "foo?x=1.html"]) {
          assert.throws(() => parseArtifact(bad), undefined, `must reject ${bad}`);
        }
        assert.throws(() => parseArtifact("promo/old sale.html"), /invalid route segment/);
        const badFolder = makeTemp("history-a13-bad-route-");
        try {
          writePages(badFolder, { "promo/old sale.html": "<html>bad route</html>", "index.html": "<html>home</html>" });
          assert.throws(() => collectPublicHtmlPaths(badFolder), /invalid route segment/);
          await assert.rejects(() => seedHistory({ env: D1_ENV, siteId, folder: badFolder, fetchImpl }), /invalid route segment/);
        } finally {
          fs.rmSync(badFolder, { recursive: true, force: true });
        }
        seedHistoryRow(db, siteId, ["promo/old sale.html"]);
        await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl: makeD1Fetch(db).fetchImpl }), /invalid route segment/);
        assert.ok(historyPaths(db).includes("promo/old sale.html"));
        assert.equal(fs.existsSync(path.join(dist, "promo", "old sale.html")), false);
        seedHistoryRow(db, siteId, ["index.html"]);
        seedHistoryRow(db, "site_franchisor_id", ["peluang-usaha/other-site.html"]);
        fs.rmSync(path.join(dist, "index.html"));
        writePages(dist, { "index.html": "<html>intact</html>" });
        const isolated = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl: makeD1Fetch(db).fetchImpl });
        assert.ok(!isolated.stubPaths.includes("peluang-usaha/other-site.html"));
        assert.deepEqual(historyPaths(db, "site_franchisor_id"), ["peluang-usaha/other-site.html"]);
        seedHistoryRow(db, siteId, ["peluang-usaha/excess.html"]);
        assert.throws(() => assertDeploymentFileBudget(dist, ["peluang-usaha/excess.html"], { maxFiles: 1 }), /exceeding|limit is 1/);
        assert.ok(!fs.existsSync(path.join(dist, "peluang-usaha", "excess.html")));
        assert.equal(fs.readFileSync(path.join(dist, "index.html"), "utf8"), before);
        try {
          const outside = makeTemp("history-a13-outside-");
          fs.symlinkSync(outside, path.join(dist, "linked"), "junction");
          assert.throws(() => collectPublicHtmlPaths(dist), /symlink/);
          fs.rmSync(path.join(dist, "linked"), { recursive: true, force: true });
          fs.rmSync(outside, { recursive: true, force: true });
        } catch (error) {
          if (!/EPERM|privilege|admin/i.test(String(error))) throw error;
        }
      } finally {
        fs.rmSync(dist, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  await test("A14 failed registration retry and overlapping registrations are additive and duplicate-free", async () => {
    const db = makeHistoryDb();
    try {
      seedHistoryRow(db, siteId, ["peluang-usaha/keep-a.html"]);
      const dist1 = makeTemp("history-a14-one-");
      const dist2 = makeTemp("history-a14-two-");
      try {
        writePages(dist1, { "peluang-usaha/keep-a.html": "<html>A</html>", "foo/bar.html": "<html>B</html>" });
        await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist1, fetchImpl: makeD1Fetch(db).fetchImpl });
        writePages(dist2, { "peluang-usaha/keep-a.html": "<html>A</html>", "foo": "parent blocker" });
        await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist2, fetchImpl: makeD1Fetch(db).fetchImpl }), /parent is not a directory/);
        const afterFailure = historyPaths(db);
        assert.ok(afterFailure.includes("foo/bar.html"), "recorded paths are not erased by a failed build");
        assert.equal(new Set(afterFailure).size, afterFailure.length);
        fs.rmSync(path.join(dist2, "foo"));
        const retried = await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist2, fetchImpl: makeD1Fetch(db).fetchImpl });
        assert.deepEqual(retried.stubPaths, ["foo/bar.html"]);
        assertStub(dist2, "foo/bar.html");
        const afterRetry = historyPaths(db);
        assert.equal(new Set(afterRetry).size, afterRetry.length);
        const { fetchImpl } = makeD1Fetch(db);
        await Promise.all([
          mergePageHistory({ env: D1_ENV, siteId, currentPaths: ["peluang-usaha/overlap-one.html"], fetchImpl }),
          mergePageHistory({ env: D1_ENV, siteId, currentPaths: ["peluang-usaha/overlap-two.html"], fetchImpl }),
        ]);
        const finalPaths = historyPaths(db);
        assert.equal(new Set(finalPaths).size, finalPaths.length);
        for (const expected of ["foo/bar.html", "peluang-usaha/keep-a.html", "peluang-usaha/overlap-one.html", "peluang-usaha/overlap-two.html"]) {
          assert.ok(finalPaths.includes(expected), `history retains ${expected}`);
        }
      } finally {
        fs.rmSync(dist1, { recursive: true, force: true });
        fs.rmSync(dist2, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  await test("A17 one history statement, two bound parameters, indexed lookup, and reconciliation with assets, control files, missing history and receipt at 20,000 then 20,001", async () => {
    const db = makeHistoryDb();
    const dbBoundary = makeHistoryDb();
    const dist = makeTemp("history-a17-query-");
    const boundary = makeTemp("history-a17-boundary-");
    try {
      seedHistoryRow(db, siteId, ["index.html"]);
      writePages(dist, { "peluang-usaha/current.html": "<html>current</html>", "index.html": "<html>home</html>" });
      const { fetchImpl, calls } = makeD1Fetch(db);
      await reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: dist, fetchImpl });
      assert.equal(calls.length, 1, "exactly one additional D1 statement per production build");
      assert.equal(calls[0].sql, PUBLIC_PAGE_HISTORY_MERGE_SQL);
      assert.equal(calls[0].params.length, 2);
      assert.equal(calls[0].params[1], siteId);
      assert.equal(calls[0].params[0], JSON.stringify(["index.html", "peluang-usaha/current.html"]));
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${PUBLIC_PAGE_HISTORY_MERGE_SQL}`).all(calls[0].params[0], siteId);
      const planText = plan.map((row) => String(row.detail || "")).join(" | ");
      assert.match(planText, /SEARCH site_page_history USING INDEX/);
      assert.match(planText, /\(site_id=\?\)/);

      seedHistoryRow(dbBoundary, siteId, ["peluang-usaha/historical-missing.html"]);
      fs.writeFileSync(path.join(boundary, "_headers"), "/*\n  X-Test: 1\n");
      fs.writeFileSync(path.join(boundary, "_redirects"), "/old /peluang-usaha 301\n");
      for (let group = 0; group < 100; group += 1) {
        const dir = path.join(boundary, "assets", `g${group}`);
        fs.mkdirSync(dir, { recursive: true });
        const filesInGroup = group === 99 ? 196 : 200;
        for (let index = 0; index < filesInGroup; index += 1) fs.writeFileSync(path.join(dir, `f${index}.txt`), "");
      }
      const accepted = await reconcilePublicPageHistory({
        env: D1_ENV,
        siteId,
        distDir: boundary,
        fetchImpl: makeD1Fetch(dbBoundary).fetchImpl,
        reserveReceiptFile: true,
      });
      assert.equal(accepted.stubPaths.length, 1, "missing historical page receives its stub");
      assert.equal(accepted.fileCount, 20000, "assets + control files + stub + reserved receipt = 20,000");
      assert.equal(accepted.remainingFileCapacity, 0);
      assertStub(boundary, "peluang-usaha/historical-missing.html");
      assert.ok(fs.existsSync(path.join(boundary, "_headers")) && fs.existsSync(path.join(boundary, "_redirects")));

      fs.rmSync(path.join(boundary, "peluang-usaha", "historical-missing.html"));
      fs.mkdirSync(path.join(boundary, "assets", "extra"), { recursive: true });
      fs.writeFileSync(path.join(boundary, "assets", "extra", "one-too-many.txt"), "");
      await assert.rejects(() => reconcilePublicPageHistory({
        env: D1_ENV,
        siteId,
        distDir: boundary,
        fetchImpl: makeD1Fetch(dbBoundary).fetchImpl,
        reserveReceiptFile: true,
      }), /limit is 20000/);
      assert.ok(!fs.existsSync(path.join(boundary, "peluang-usaha", "historical-missing.html")), "20,001 case aborts before writing the stub");
    } finally {
      fs.rmSync(dist, { recursive: true, force: true });
      fs.rmSync(boundary, { recursive: true, force: true });
      db.close();
      dbBoundary.close();
    }
  });

  await test("A13 first-release seed: offline by default, --apply is atomic, populated rows are preserved and checked", async () => {
    const seedDir = makeTemp("history-seed-folder-");
    const db = makeHistoryDb();
    try {
      writePages(seedDir, {
        "index.html": "<html>home</html>",
        "peluang-usaha/old-listing.html": "<html>old</html>",
        "peluang-usaha/kategori/makanan-minuman.html": "<html>category</html>",
        "404.html": "<html>technical</html>",
        "login/index.html": "<html>technical</html>",
      });
      fs.writeFileSync(path.join(seedDir, "peluang-usaha", "stub-existing.html"), STUB_BYTES);
      const seededPaths = ["index.html", "peluang-usaha/kategori/makanan-minuman.html", "peluang-usaha/old-listing.html"];
      const args = ["seed", "--site-id", siteId, "--root", seedDir];
      const lines: string[] = [];
      const stdout = { write: (value: string) => lines.push(value) };

      const offline = spawnSync(process.execPath, ["scripts/public-page-history.mjs", ...args], { cwd: root, encoding: "utf8", timeout: 60000 });
      assert.equal(offline.status, 0, offline.stderr || offline.stdout);
      assert.match(offline.stdout, /seed inventory valid paths=3 /);

      const { fetchImpl, calls } = makeD1Fetch(db);
      await runSeedCli(args, { stdout, env: D1_ENV, fetchImpl });
      assert.equal(calls.length, 0, "without --apply nothing reaches D1");
      await assert.rejects(() => reconcilePublicPageHistory({ env: D1_ENV, siteId, distDir: seedDir, fetchImpl }), /seed is missing/);

      seedHistoryRow(db, siteId, []);
      calls.length = 0;
      const applied = await runSeedCli([...args, "--apply"], { stdout, env: D1_ENV, fetchImpl });
      assert.equal(applied.applied, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].sql, PUBLIC_PAGE_HISTORY_SEED_SQL);
      assert.deepEqual(historyPaths(db), seededPaths, "seed initializes an empty row");

      const rerun = await runSeedCli([...args, "--apply"], { stdout, env: D1_ENV, fetchImpl });
      assert.equal(rerun.preserved, true, "a rerun preserves and verifies the row");
      seedHistoryRow(db, siteId, ["peluang-usaha/existing-only.html"]);
      lines.length = 0;
      await assert.rejects(() => runSeedCli([...args, "--apply"], { stdout, env: D1_ENV, fetchImpl }), /lacks 3 of 3 inventory paths/);
      assert.deepEqual(historyPaths(db), ["peluang-usaha/existing-only.html"], "seed never overwrites a populated row");
      assert.deepEqual(lines, [], "no success text");

      db.prepare("DELETE FROM site_page_history WHERE site_id = ?").run(siteId);
      const incomplete = async () => new Response(JSON.stringify({ success: true, result: [{ success: true, results: [{ paths: '["index.html"]' }], meta: { changes: 1, rows_read: 1 } }] }), { status: 200 });
      await assert.rejects(() => seedHistory({ env: D1_ENV, siteId, folder: seedDir, fetchImpl: incomplete }), /missing submitted path/);
      seedHistoryRow(db, siteId, ["index.html"]);
      await assert.rejects(() => mergePageHistory({ env: D1_ENV, siteId, currentPaths: ["index.html", "peluang-usaha/new.html"], fetchImpl: incomplete }), /missing submitted path: peluang-usaha\/new.html/);
    } finally {
      fs.rmSync(seedDir, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A17 the complete seed operation accepts exactly 20,000 paths and exactly 1,048,576 bytes, and nothing above", async () => {
    const maxDir = makeTemp("hs-max-");
    const exactDir = makeTemp("hs-bytes-");
    const dbPaths = makeHistoryDb();
    const dbBytes = makeHistoryDb();
    const quiet = { write: () => true };
    try {
      for (let index = 0; index < MAX_PAGE_HISTORY_PATHS; index += 1) {
        const dir = path.join(maxDir, `s${String(Math.floor(index / 200)).padStart(3, "0")}`);
        if (index % 200 === 0) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `p${String(index).padStart(5, "0")}.html`), "<html>x</html>");
      }
      // 5,401 paths: brackets, quotes and commas take 16,204 bytes; the rest is 781 names of 192 and 4,620 of 191.
      const exact = Array.from({ length: 5401 }, (_, index) => `p${String(index).padStart(5, "0")}${"x".repeat((index < 781 ? 192 : 191) - 11)}.html`);
      assert.equal(Buffer.byteLength(JSON.stringify(exact), "utf8"), MAX_PAGE_HISTORY_BYTES);
      for (const name of exact) fs.writeFileSync(path.join(exactDir, name), "<html>x</html>");

      for (const [db, folder, count] of [[dbPaths, maxDir, MAX_PAGE_HISTORY_PATHS], [dbBytes, exactDir, exact.length]] as const) {
        const { fetchImpl, calls } = makeD1Fetch(db);
        await runSeedCli(["seed", "--site-id", siteId, "--root", folder, "--apply"], { stdout: quiet, env: D1_ENV, fetchImpl });
        assert.equal(calls.length, 1, "one atomic statement, no intermediate state");
        const stored = historyPaths(db);
        assert.equal(stored.length, count);
        const merged = await mergePageHistory({ env: D1_ENV, siteId, currentPaths: [stored[0]], fetchImpl });
        assert.equal(merged.historicalPaths.length, count, "a build at the limit still merges");
        await assert.rejects(() => mergePageHistory({ env: D1_ENV, siteId, currentPaths: ["one-more.html"], fetchImpl }), /D1/);
        assert.equal(historyPaths(db).length, count, "an overflowing build leaves the row unchanged");
      }

      const over = Array.from({ length: MAX_PAGE_HISTORY_PATHS + 1 }, (_, index) => `o${index}.html`);
      const overBytes = [...exact.slice(1), `${exact[0].slice(0, -5)}y.html`];
      const { fetchImpl, calls } = makeD1Fetch(dbBytes);
      await assert.rejects(() => seedHistory({ env: D1_ENV, siteId, paths: over, fetchImpl }), /too many paths/);
      await assert.rejects(() => seedHistory({ env: D1_ENV, siteId, paths: overBytes, fetchImpl }), /exceeds byte limit/);
      assert.equal(calls.length, 0);
    } finally {
      fs.rmSync(maxDir, { recursive: true, force: true });
      fs.rmSync(exactDir, { recursive: true, force: true });
      dbPaths.close();
      dbBytes.close();
    }
  });

  await test("A8/A13 the seed rejects every address public/_redirects redirects, read from the file itself", async () => {
    const db = makeHistoryDb();
    const folder = makeTemp("history-seed-redirects-");
    const quiet = { write: () => true };
    try {
      seedHistoryRow(db, siteId, []);
      const { fetchImpl, calls } = makeD1Fetch(db);
      const sources = fs.readFileSync(path.join(root, "public", "_redirects"), "utf8")
        .split("\n").map((line) => line.trim().split(/\s+/)[0]).filter((source) => source.startsWith("/") && !source.includes("*"));
      const exact = sources.map((source) => artifactForRoute(source)).filter((artifact) => parseArtifact(artifact).kind !== "technical");
      assert.ok(exact.includes("category/lainnya/index.html") && exact.length > 50, "fixture reads the real rules");
      // The last two match only a wildcard rule.
      for (const artifact of [...exact, "category/apa-saja.html", "kategori/apa-saja/index.html"]) {
        await assert.rejects(() => seedHistory({ env: D1_ENV, siteId, paths: ["index.html", artifact], fetchImpl }), /public\/_redirects redirects/, artifact);
      }
      writePages(folder, { "index.html": "<html>home</html>", "category/lainnya/index.html": "<html>old</html>" });
      for (const extra of [[], ["--apply"]]) {
        await assert.rejects(() => runSeedCli(["seed", "--site-id", siteId, "--root", folder, ...extra], { stdout: quiet, env: D1_ENV, fetchImpl }), /category\/lainnya\/index\.html/);
      }
      assert.equal(calls.length, 0, "nothing reaches D1");
      assert.deepEqual(historyPaths(db), []);
      const allowed = await seedHistory({ env: D1_ENV, siteId, paths: ["index.html", "category-guide/index.html", "peluang-usaha/kategori/makanan-minuman.html"], fetchImpl });
      assert.equal(allowed.applied, true, "similar addresses without a rule are still seeded");
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
      db.close();
    }
  });

  await test("A4/A12 visible slug rules stay reserved and invalid ones never become detail routes", async () => {
    for (const slug of RESERVED_LISTING_SLUGS) {
      assert.equal(isReservedListingSlug(slug), true);
      assert.equal(isValidListingSlug(slug), false);
      if (slug === "index") {
        assert.equal(parseArtifact("peluang-usaha/index.html").kind, "directory", "directory index is a landing page, not a listing detail");
      } else {
        assert.throws(() => parseArtifact(`peluang-usaha/${slug}.html`), /reserved listing slug/);
      }
    }
    assert.equal(isValidListingSlug("a".repeat(200)), true);
    assert.equal(parseArtifact(`peluang-usaha/${"a".repeat(200)}.html`).kind, "detail");
    assert.throws(() => parseArtifact(`peluang-usaha/${"a".repeat(205)}.html`), /invalid listing slug|too long/);
    assert.equal(computeMissingPaths(["peluang-usaha/a.html"], ["peluang-usaha/a/index.html"]).length, 0);
  });

  console.log(`Removed listing page checks passed (${passed} tests).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
