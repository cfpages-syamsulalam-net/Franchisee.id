import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createTestDb, makeD1, seedUser } from "./db-fixtures";
import { detailRow } from "./part2a-helpers";
import { validateBuildOutputs, validateRemovedListingSlugRows } from "./d1-build-core";
import { fetchRemovedListingSlugsBounded, stagedRemovedListingSlugsPath } from "./d1-public-export.mjs";
import {
  buildListingDetailRoutes,
  getCategoryRouteEntries,
  renderCategoryLandingPage,
  renderDetailPage,
  renderListingPage,
} from "../src/lib/franchise-static";
import {
  REMOVED_LISTING_STUB_HTML,
  parseRemovedListingSlugRows,
  renderRemovedListingPage,
  resolveRemovedListingStubSlugs,
} from "../src/lib/listing-removed-stub.mjs";
import {
  buildRemovedListingSlugsSql,
  REMOVED_LISTING_SLUGS_SQL,
} from "../src/lib/listing-build-projection.mjs";
import {
  RESERVED_LISTING_SLUGS,
  isReservedListingSlug,
  isValidListingSlug,
} from "../src/lib/listing-slug-rules.mjs";

async function main() {
const root = path.resolve(__dirname, "..");
const siteId = "site_franchisee_id";

const db = createTestDb();
try {
  const insertSite = db.prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)");
  insertSite.run(siteId, "franchisee.id", "Franchisee.id", "franchisee");
  insertSite.run("site_franchisor_id", "franchisor.id", "Franchisor.id", "franchisor");
  db.prepare("INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('u-mod', 'clerk-mod', 'mod@example.invalid', 'Mod', 'active')").run();

  const insertFranchise = db.prepare(
    "INSERT INTO franchises (id, brand_name, slug, category, status, verification_tier, source_sheet, short_desc, full_desc, phone, logo_url) VALUES (?, ?, ?, 'Makanan & Minuman', ?, ?, 'FRANCHISOR', 'Deskripsi rahasia.', 'Deskripsi lengkap rahasia.', '08123456789', 'https://example.test/logo.png')",
  );
  const insertPublication = db.prepare(
    "INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES (?, ?, ?, ?, ?, ?)",
  );

  insertFranchise.run("f-public", "Brand Rahasia XYZ", "kopi-publik", "free", "free");
  insertPublication.run("pub-public", "f-public", siteId, "kopi-publik", "published", "2026-01-01 00:00:00");

  insertFranchise.run("f-kembali", "Kembali Brand", "kopi-kembali", "free", "free");
  insertPublication.run("pub-kembali", "f-kembali", siteId, "kopi-kembali", "published", "2026-01-01 00:00:00");

  insertFranchise.run("f-hidden", "Tersembunyi Brand", "kopi-tersembunyi", "free", "free");
  insertPublication.run("pub-hidden", "f-hidden", siteId, "kopi-tersembunyi", "hidden", "2026-01-01 00:00:00");

  insertFranchise.run("f-hold", "Ditahan Brand", "kopi-ditahan", "free", "free");
  insertPublication.run("pub-hold", "f-hold", siteId, "kopi-ditahan", "published", "2026-01-01 00:00:00");
  db.prepare("INSERT INTO listing_moderation_holds (publication_id, site_id, franchise_id, reason, created_by) VALUES ('pub-hold', ?, 'f-hold', 'uji', 'u-mod')").run(siteId);

  insertFranchise.run("f-draft", "Draf Brand", "kopi-draf", "free", "free");
  insertPublication.run("pub-draft", "f-draft", siteId, "kopi-draf", "draft", null);

  insertFranchise.run("f-reserved", "Kategori Brand", "kategori", "free", "free");
  insertPublication.run("pub-reserved", "f-reserved", siteId, "kategori", "hidden", "2026-01-01 00:00:00");

  insertFranchise.run("f-invalid", "Slug Invalid", "Bad Slug", "free", "free");
  insertPublication.run("pub-invalid", "f-invalid", siteId, "Bad Slug", "hidden", "2026-01-01 00:00:00");

  insertFranchise.run("f-othersite", "Situs Lain", "kopi-situs-lain", "free", "free");
  insertPublication.run("pub-othersite", "f-othersite", "site_franchisor_id", "kopi-situs-lain", "hidden", "2026-01-01 00:00:00");

  const sql = buildRemovedListingSlugsSql(siteId);
  assert.equal(sql, REMOVED_LISTING_SLUGS_SQL, "default removed-slug SQL must match the Builder query");
  assert.match(sql, /^SELECT p\.slug AS slug FROM /);
  assert.ok(!sql.includes("*"), "removed-slug SQL must not select every column");
  assert.ok(!sql.includes("brand_name"), "removed-slug SQL must not select listing data");
  assert.ok(sql.includes("first_published_at IS NOT NULL"), "removed-slug SQL must only select previously published listings");
  assert.ok(sql.includes("NOT ("), "removed-slug SQL must exclude listings that are still public");

  const removedRows = db.prepare(sql).all();
  for (const row of removedRows) {
    assert.deepEqual(Object.keys(row), ["slug"], "only the slug leaves the database");
  }
  const removedSlugs = removedRows.map((row: any) => row.slug).sort();
  assert.deepEqual(
    removedSlugs,
    ["Bad Slug", "kategori", "kopi-ditahan", "kopi-tersembunyi"],
    "query must return previously published listings that are not public now, and nothing else",
  );
  assert.ok(!removedSlugs.includes("kopi-publik"), "a public listing is not a removed listing");
  assert.ok(!removedSlugs.includes("kopi-draf"), "a never-published draft is not a removed listing");
  assert.ok(!removedSlugs.includes("kopi-situs-lain"), "another site's listing is not a removed listing here");
  assert.deepEqual(validateRemovedListingSlugRows(removedRows), removedSlugs);

  assert.throws(() => parseRemovedListingSlugRows({ slug: "x" }), /not an array/);
  assert.throws(() => parseRemovedListingSlugRows([{ slug: "x", brand_name: "Secret" }]), /only the slug/);
  assert.throws(() => parseRemovedListingSlugRows([{ slug: 42 }]), /not a string/);

  const env = {
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_D1_DATABASE_ID: "b".repeat(36),
    CLOUDFLARE_API_TOKEN: "test-token-value",
  };
  await assert.rejects(
    () => fetchRemovedListingSlugsBounded({ env, sql, fetchImpl: async () => new Response("no", { status: 500 }) }),
    /D1 request failed/,
    "a failed removed-slug read must reject the build",
  );
  await assert.rejects(
    () => fetchRemovedListingSlugsBounded({
      env,
      sql,
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        result: [{ success: true, results: [{ slug: "kopi-tersembunyi", brand_name: "Secret" }], meta: { changes: 0, rows_read: 1 } }],
      }), { status: 200 }),
    }),
    /only the slug/,
    "extra listing data from the removed-slug query must fail closed",
  );
} finally {
  db.close();
}

const { handleUpdatePublication } = createRequire(__filename)("../functions/_dashboard-actions.js") as {
  handleUpdatePublication: (db: unknown, auth: unknown, data: Record<string, unknown>) => Promise<Response>;
};
const legacyDb = createTestDb();
try {
  const legacyD1 = makeD1(legacyDb);
  const admin = seedUser(legacyDb, "admin-legacy", ["admin"]);
  legacyDb.prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)").run(siteId, "franchisee.id", "Franchisee.id", "franchisee");
  legacyDb.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-legacy-hidden', 'Legacy Hidden', 'legacy-hidden', 'free', 'free', 'FRANCHISOR')").run();
  legacyDb.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-legacy-hidden', 'f-legacy-hidden', ?, 'legacy-hidden', 'published', NULL)").run(siteId);
  const hiddenResponse = await handleUpdatePublication(legacyD1 as never, admin as never, { franchise_id: "f-legacy-hidden", site_id: siteId, publication_status: "hidden" });
  assert.equal(hiddenResponse.status, 200, "published legacy row can still be hidden");
  const hiddenRow = legacyDb.prepare("SELECT publication_status, first_published_at FROM franchise_site_publications WHERE id = 'pub-legacy-hidden'").get() as any;
  assert.equal(hiddenRow.publication_status, "hidden");
  assert.ok(hiddenRow.first_published_at, "hiding a legacy published row preserves publication evidence");
  const legacyRemoved = legacyDb.prepare(buildRemovedListingSlugsSql(siteId)).all().map((row: any) => row.slug);
  assert.ok(legacyRemoved.includes("legacy-hidden"), "hiding a legacy published row must produce a removed-listing stub");

  legacyDb.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet) VALUES ('f-never-pub', 'Never Published', 'never-published', 'free', 'free', 'FRANCHISOR')").run();
  legacyDb.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, first_published_at) VALUES ('pub-never-pub', 'f-never-pub', ?, 'never-published', 'draft', NULL)").run(siteId);
  const draftHide = await handleUpdatePublication(legacyD1 as never, admin as never, { franchise_id: "f-never-pub", site_id: siteId, publication_status: "hidden" });
  assert.equal(draftHide.status, 200, "a draft can still be hidden");
  const neverRow = legacyDb.prepare("SELECT publication_status, first_published_at FROM franchise_site_publications WHERE id = 'pub-never-pub'").get() as any;
  assert.equal(neverRow.publication_status, "hidden");
  assert.equal(neverRow.first_published_at, null, "hiding a never-published draft must not invent publication evidence");
  const neverRemoved = legacyDb.prepare(buildRemovedListingSlugsSql(siteId)).all().map((row: any) => row.slug);
  assert.ok(!neverRemoved.includes("never-published"), "a never-published draft must stay excluded from removed-listing stubs");
} finally {
  legacyDb.close();
}

const publicationCodeFiles = [
  "functions/_dashboard-actions.js",
  "functions/_account-erasure.js",
  "functions/_brand-proof-core.js",
  "functions/_premium-lifecycle.js",
  "functions/_profile-declare-pending.js",
  "functions/_form-submit-franchisor.js",
  "functions/_form-submit-test-actions.js",
  "scripts/import-csv-utils.ts",
];
for (const file of publicationCodeFiles) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  for (const match of source.matchAll(/UPDATE\s+franchise_site_publications[\s\S]*?`/g)) {
    assert.ok(/first_published_at\s*=/.test(match[0]), `${file} publication update must set or preserve first_published_at`);
  }
  for (const match of source.matchAll(/INSERT INTO\s+franchise_site_publications[\s\S]*?`/g)) {
    if (match[0].includes("'published'")) {
      assert.ok(/first_published_at/.test(match[0]), `${file} published insert must set first_published_at`);
    }
  }
}

const publicRows: any[] = [
  detailRow({ id: "f-public", brand_name: "Brand Rahasia XYZ", slug: "kopi-publik", status: "free", verification_tier: "free" }),
  detailRow({ id: "f-kembali", brand_name: "Kembali Brand", slug: "kopi-kembali", status: "free", verification_tier: "free" }),
];
const removedForRoutes = ["kopi-tersembunyi", "kopi-publik", "kopi-kembali", "kopi-ditahan", "kategori", "Bad Slug", ...RESERVED_LISTING_SLUGS, "", "A", "a/b", "x".repeat(201)];

const resolvedStubs = resolveRemovedListingStubSlugs(removedForRoutes, publicRows.map((row) => row.slug));
assert.deepEqual(resolvedStubs, ["kopi-ditahan", "kopi-tersembunyi"], "public slugs win and reserved or invalid slugs never become stubs");
for (const slug of RESERVED_LISTING_SLUGS) {
  assert.equal(isReservedListingSlug(slug), true);
  assert.equal(isValidListingSlug(slug), false);
  assert.ok(!resolvedStubs.includes(slug));
}
for (const slug of ["", "A", "Bad Slug", "a/b", "x".repeat(201), "../x", "kopi publik"]) {
  assert.equal(isValidListingSlug(slug), false, `invalid slug must be rejected: ${slug}`);
  assert.ok(!resolvedStubs.includes(slug));
}

const routes = buildListingDetailRoutes(publicRows as never, removedForRoutes);
const routeBySlug = new Map(routes.map((route) => [route.params.slug, route]));
assert.equal(routes.length, new Set(routes.map((route) => route.params.slug)).size, "detail and stub routes must not collide");
assert.equal(routeBySlug.get("kopi-publik")?.props.kind, "listing", "a removed slug that is public again gets the normal page");
assert.equal(routeBySlug.get("kopi-kembali")?.props.kind, "listing", "a slug that now belongs to another public listing gets the normal page");
assert.equal(routeBySlug.get("kopi-tersembunyi")?.props.kind, "stub");
assert.equal(routeBySlug.get("kopi-ditahan")?.props.kind, "stub");
assert.ok(!routeBySlug.has("kategori"), "reserved slugs never become stub routes");
assert.ok(!routeBySlug.has("Bad Slug"), "invalid slugs never become stub routes");
assert.equal(routes.filter((route) => route.props.kind === "stub").length, 2);

const stubHtml = renderRemovedListingPage();
assert.equal(stubHtml, REMOVED_LISTING_STUB_HTML);
assert.ok(stubHtml.includes('lang="id"'));
assert.ok(stubHtml.includes('<meta name="robots" content="noindex">'), "stub must carry robots noindex");
assert.equal((stubHtml.match(/Penawaran ini sudah tidak tersedia\./g) || []).length, 1, "stub must carry exactly the short sentence");
assert.ok(stubHtml.includes('href="/peluang-usaha/"'), "stub must link to the directory");
assert.ok(!/<script\b/i.test(stubHtml), "stub must not contain scripts");
assert.ok(!/\bsrc\s*=/i.test(stubHtml), "stub must not load assets");
assert.ok(!/https?:\/\//i.test(stubHtml), "stub must not reference third-party resources");
for (const leaked of ["Brand Rahasia XYZ", "kopi-tersembunyi", "08123456789", "example.test", "Deskripsi rahasia", "data-franchise-card", "logo"]) {
  assert.ok(!stubHtml.includes(leaked), `stub must not leak listing data: ${leaked}`);
}
const astroSource = fs.readFileSync(path.join(root, "src/pages/peluang-usaha/[slug].astro"), "utf8");
assert.ok(astroSource.includes("loadListingDetailRoutes"), "detail route must load stub routes");
assert.ok(astroSource.includes("renderRemovedListingPage"), "detail route must render the stub");

const detailMap = new Map(publicRows.map((row) => [row.slug, `<!-- detail slug=${row.slug} -->`]));
const indexHtml = publicRows.map((row) => `/peluang-usaha/${row.slug}`).join(" ");
const validOutputs = validateBuildOutputs(publicRows as never, detailMap, indexHtml, new Map([["kopi-tersembunyi", stubHtml]]));
assert.equal(validOutputs.stubCount, 1);
assert.throws(
  () => validateBuildOutputs(publicRows as never, detailMap, indexHtml, new Map([["kopi-publik", stubHtml]])),
  /collides with a public listing/, "a public slug can never receive a stub output",
);
assert.throws(
  () => validateBuildOutputs(publicRows as never, detailMap, indexHtml, new Map([["kategori", stubHtml]])),
  /reserved route/, "a reserved slug can never receive a stub output",
);
assert.throws(
  () => validateBuildOutputs(publicRows as never, detailMap, indexHtml, new Map([["kopi-tersembunyi", "<h1>Penawaran</h1>"]])),
  /stub output mismatch/, "a stub output must be the exact minimal stub",
);

const directoryHtml = renderListingPage(publicRows as never);
assert.ok(directoryHtml.includes("/peluang-usaha/kopi-publik"));
assert.ok(directoryHtml.includes("/peluang-usaha/kopi-kembali"));
assert.ok(!directoryHtml.includes("kopi-tersembunyi"), "stubs must not appear in the directory");
assert.ok(!directoryHtml.includes("kopi-ditahan"), "stubs must not appear in the directory");
assert.ok(!directoryHtml.includes("Tersembunyi Brand"), "removed listing data must not appear in the directory");
assert.equal((directoryHtml.match(/\bdata-franchise-id="/g) || []).length, publicRows.length, "directory cards must count public rows only");
assert.ok(directoryHtml.includes(`${publicRows.length} peluang franchise`), "directory counts must exclude stubs");

const categoryEntries = getCategoryRouteEntries(publicRows as never);
assert.ok(categoryEntries.length > 0, "public category entry must exist");
assert.equal(categoryEntries.reduce((total, entry) => total + entry.rows.length, 0), publicRows.length, "category counts must exclude stubs");
const categoryHtml = renderCategoryLandingPage(categoryEntries[0], publicRows as never);
assert.ok(!categoryHtml.includes("kopi-tersembunyi"), "stubs must not appear in category pages");
assert.ok(!categoryHtml.includes("kopi-ditahan"), "stubs must not appear in category pages");
assert.ok(categoryHtml.includes("/peluang-usaha/kopi-publik"));

const buildSource = fs.readFileSync(path.join(root, "scripts/build-d1-franchise-pages.ts"), "utf8");
assert.match(buildSource, /outputs\.push\(\{ path: toRepoPath\(STATIC_DATA_PATH\), content: `\$\{JSON\.stringify\(sorted, null, 2\)\}\\n` \}\);/);
assert.match(buildSource, /outputs\.push\(\{ path: toRepoPath\(REMOVED_SLUGS_PATH\), content: `\$\{JSON\.stringify\(stubSlugs, null, 2\)\}\\n` \}\);/);
assert.ok(!/STATIC_DATA_PATH[^\n]*stubSlugs/.test(buildSource), "search JSON must only contain public rows");

const sitemapDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-listing-sitemap-"));
try {
  fs.mkdirSync(path.join(sitemapDir, "peluang-usaha"), { recursive: true });
  fs.writeFileSync(path.join(sitemapDir, "peluang-usaha", "index.html"), directoryHtml, "utf8");
  fs.writeFileSync(path.join(sitemapDir, "peluang-usaha", "kopi-publik.html"), renderDetailPage(publicRows[0] as never), "utf8");
  fs.writeFileSync(path.join(sitemapDir, "peluang-usaha", "kopi-tersembunyi.html"), stubHtml, "utf8");
  const sitemapScript = `import { buildSitemap } from ${JSON.stringify(pathToFileURL(path.join(root, "scripts", "build-sitemap.mjs")).href)}; const urls = await buildSitemap(process.argv[1]); console.log(JSON.stringify([...urls]));`;
  const sitemapRun = spawnSync(process.execPath, ["--input-type=module", "-e", sitemapScript, sitemapDir], { encoding: "utf8" });
  assert.equal(sitemapRun.status, 0, sitemapRun.stderr || sitemapRun.stdout);
  const urls = new Set<string>(JSON.parse(sitemapRun.stdout));
  assert.ok(urls.has("https://franchisee.id/peluang-usaha/kopi-publik"), "public detail page must be in the sitemap");
  assert.ok(!urls.has("https://franchisee.id/peluang-usaha/kopi-tersembunyi"), "removed listing stub must not be in the sitemap");
  const sitemapXml = fs.readFileSync(path.join(sitemapDir, "sitemap.xml"), "utf8");
  assert.ok(!sitemapXml.includes("kopi-tersembunyi"), "sitemap XML must not mention a stub");
} finally {
  fs.rmSync(sitemapDir, { recursive: true, force: true });
}

const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-listing-staging-"));
try {
  const removedFile = path.join(stagingDir, "removed-input.json");
  fs.writeFileSync(removedFile, JSON.stringify(["uji-stub-staging"]), "utf8");
  const exportFile = path.join(stagingDir, "public-export.json");
  const buildRun = spawnSync(process.execPath, [
    "node_modules/tsx/dist/cli.mjs",
    "scripts/build-d1-franchise-pages.ts",
    "--from-json",
    "json/d1-franchise-static-data.json",
    "--removed-slugs-from-json",
    removedFile,
    "--limit",
    "1",
    "--dry-run",
    "--export-staging-out",
    exportFile,
  ], { cwd: root, encoding: "utf8", timeout: 60000 });
  assert.equal(buildRun.status, 0, buildRun.stderr || buildRun.stdout);
  const stagedPublic = JSON.parse(fs.readFileSync(exportFile, "utf8"));
  assert.equal(stagedPublic.length, 1);
  const stagedRemovedPath = stagedRemovedListingSlugsPath(exportFile);
  assert.ok(fs.existsSync(stagedRemovedPath), "the build must stage removed slugs alongside the private public export");
  assert.deepEqual(JSON.parse(fs.readFileSync(stagedRemovedPath, "utf8")), ["uji-stub-staging"]);
} finally {
  fs.rmSync(stagingDir, { recursive: true, force: true });
}

console.log("Removed listing page checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
