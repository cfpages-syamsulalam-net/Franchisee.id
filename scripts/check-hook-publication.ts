import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const req = createRequire(__filename);
const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (filename: string) => any };
import {
  dispatchDirect,
  dispatchHook,
  finalizeAttempt,
  run,
  captureHostHookContext,
  prepareHostReceipt,
  prepareReceiptTemplate,
  sealDistribution,
  classifyHostBuild,
} from "./d1-static-publish-poller.mjs";
import { runHostPublishBuild } from "./host-publish-build.mjs";
import { fetchPublicExportBounded, ORDINARY_D1_MAX_BYTES, PUBLIC_EXPORT_MAX_BYTES } from "./d1-public-export.mjs";
import { BUILD_SQL } from "./d1-build-core";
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
import { renderRemovedListingPage } from "../src/lib/listing-removed-stub.mjs";
import { D1FranchiseRowSchema } from "../src/lib/shared-schemas";
import { createRealSchemaDb } from "./part2a-helpers";

const home = "site_franchisee_id";
const revision = "a".repeat(40);
const laterRevision = "c".repeat(40);
const tmpRoot = path.join(os.tmpdir(), "franchisee-hook-check");
fs.mkdirSync(tmpRoot, { recursive: true });

const pollerEnv: Record<string, string> = {
  GITHUB_REPOSITORY: "cfpages-syamsulalam-net/Franchisee.id",
  SITE_ID: home,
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
const hostEnv: Record<string, string> = {
  CF_PAGES: "1",
  CF_PAGES_PROJECT_NAME: "franchisee-id",
  CF_PAGES_BRANCH: "main",
  CF_PAGES_COMMIT_SHA: revision,
  CLOUDFLARE_API_TOKEN: "opaque-token",
};

function seedSite(db: any) {
  db.prepare("UPDATE site_publish_state SET publish_mode = 'cloudflare_deploy_hook', is_enabled = 1, daily_publish_limit = 12, min_publish_interval_minutes = 30, stale_queued_after_minutes = 120, last_publish_triggered_at = NULL, last_published_at = NULL, daily_publish_date = NULL, daily_publish_count = 0, pending_count = 0, queued_count = 0, dirty_since = NULL WHERE site_id = ?").run(home);
  db.prepare("INSERT OR IGNORE INTO site_page_history (site_id, paths) VALUES (?, ?)").run(home, JSON.stringify(["peluang-usaha/index.html"]));
  db.prepare("INSERT OR IGNORE INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('f-a', 'Brand A', 'brand-a', 'free', 'free', 'FRANCHISOR', ?)").run(home);
  db.prepare("INSERT OR IGNORE INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('f-b', 'Brand B', 'brand-b', 'free', 'free', 'FRANCHISOR', ?)").run(home);
  db.prepare("INSERT OR IGNORE INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, is_primary) VALUES ('pub-a-home', 'f-a', ?, 'brand-a', 'published', 1)").run(home);
  db.prepare("INSERT OR IGNORE INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, is_primary) VALUES ('pub-a-sibling', 'f-a', 'site_franchisor_id', 'brand-a', 'published', 0)").run();
  db.prepare("INSERT OR IGNORE INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, is_primary) VALUES ('pub-b-home', 'f-b', ?, 'brand-b', 'draft', 1)").run(home);
}

function seedRequest(db: any, id: string, franchiseId: string, slug: string, createdAt: string, metadata: Record<string, unknown> = {}) {
  db.prepare(
    `INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, metadata, created_at, updated_at)
     VALUES (?, ?, ?, 'brand_self_published', 'pending', ?, ?, ?)`,
  ).run(id, home, franchiseId, JSON.stringify({ slug, ...metadata }), createdAt, createdAt);
  db.prepare("UPDATE site_publish_state SET pending_count = (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status IN ('pending','failed_retryable')), queued_count = (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status = 'queued'), dirty_since = COALESCE(dirty_since, CURRENT_TIMESTAMP) WHERE site_id = ?").run(home, home, home);
}

function writeRealDist(db: any, dir: string, options: { overrideRows?: any[]; breakCard?: boolean; breakDetail?: boolean; swappedCards?: boolean; staleDetail?: boolean; extraStaleCard?: boolean } = {}) {
  fs.mkdirSync(path.join(dir, "peluang-usaha"), { recursive: true });
  fs.mkdirSync(path.join(dir, "css"), { recursive: true });
  fs.writeFileSync(path.join(dir, "_headers"), "/*\n  X-Test: 1\n");
  fs.writeFileSync(path.join(dir, "_redirects"), "/old /peluang-usaha 301\n");
  const rawRows = options.overrideRows || db.prepare(BUILD_SQL).all();
  const rows = rawRows.map((row: any) => D1FranchiseRowSchema.parse(row));
  let listingHtml = renderListingPage(rows);
  if (options.breakCard) {
    listingHtml = listingHtml.replace(/<div[^>]*data-franchise-id="f-a"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>\s*<\/div>/, "");
    // Fallback: remove card container by replacing its marker
    listingHtml = listingHtml.replace('data-franchise-id="f-a"', 'data-broken="f-a"');
  }
  if (options.swappedCards) {
    listingHtml = `<!doctype html><title>Directory</title><div data-franchise-card data-franchise-id="f-a" data-content-digest="${"0".repeat(64)}"><a class="uc_post_grid_style_one_image" href="/peluang-usaha/wrong">x</a></div><div data-franchise-card data-franchise-id="wrong" data-content-digest="${"0".repeat(64)}"><a class="uc_post_grid_style_one_image" href="/peluang-usaha/brand-a">x</a></div>`;
  }
  if (options.extraStaleCard) {
    listingHtml = `<!doctype html><title>Directory</title><div data-franchise-card data-franchise-id="f-stale" data-content-digest="${"0".repeat(64)}"><a class="uc_post_grid_style_one_image" href="/peluang-usaha/brand-stale">x</a></div>`;
  }
  fs.writeFileSync(path.join(dir, "peluang-usaha", "index.html"), listingHtml);
  for (const row of rows) {
    let detailHtml = renderDetailPage(row);
    if (options.breakDetail && row.slug === "brand-a") {
      detailHtml = detailHtml.replace(/<!-- astro-generated:d1-franchisee\.id:v1[^>]*-->/, "");
    }
    if (options.staleDetail && row.slug === "brand-a") {
      detailHtml = "<!doctype html><!-- astro-generated:d1-franchisee.id:v1 slug=brand-a-old --><title>Different business</title>";
    }
    fs.writeFileSync(path.join(dir, "peluang-usaha", `${row.slug}.html`), detailHtml);
  }
  const writeLanding = (canonicalPath: string, html: string) => {
    const artifact = canonicalPath.replace(/^\/+/, "");
    const outPath = canonicalPath.endsWith("/")
      ? path.join(dir, ...artifact.split("/"), "index.html")
      : path.join(dir, `${artifact}.html`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, html);
  };
  writeLanding("/peluang-usaha/kategori/", renderCategoryIndexPage(rows));
  writeLanding("/peluang-usaha/kota/", renderCityIndexPage(rows));
  writeLanding("/peluang-usaha/modal/", renderCapitalIndexPage(rows));
  for (const entry of getCategoryRouteEntries(rows)) writeLanding(entry.canonicalPath, renderCategoryLandingPage(entry, rows));
  for (const entry of getCityRouteEntries(rows)) writeLanding(entry.canonicalPath, renderCityLandingPage(entry, rows));
  for (const entry of getCapitalRouteEntries(rows)) writeLanding(entry.canonicalPath, renderCapitalLandingPage(entry, rows));
  fs.writeFileSync(path.join(dir, "404.html"), "<!doctype html><title>404</title>");
  fs.writeFileSync(path.join(dir, "css", "x.css"), "body{color:black}");
}

function filesOf(dir: string, prefix = ""): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, filesOf(absolute, rel));
    else if (entry.isFile()) out[rel] = fs.readFileSync(absolute);
  }
  return out;
}

function productionPathToArtifact(pathname: string): string {
  if (pathname === "/") return "index.html";
  const raw = pathname.slice(1);
  if (raw.endsWith("/")) return `${raw}index.html`;
  if (raw === "publish-receipt.json") return raw;
  if (raw.endsWith(".html") || /\.[a-z0-9]+$/i.test(raw)) return raw;
  return `${raw}.html`;
}

function makeFetch(db: any) {
  const state: {
    hookCalls: number;
    distFiles: Record<string, Buffer> | null;
    redirectPath: string | null;
    tamperPath: string | null;
    d1Truncated: boolean;
  } = { hookCalls: 0, distFiles: null, redirectPath: null, tamperPath: null, d1Truncated: false };
  const fetchImpl = async (url: any, init: any = {}) => {
    const textUrl = String(url);
    if (textUrl.startsWith("https://api.cloudflare.com/")) {
      const body = JSON.parse(String(init.body || "{}"));
      const sql = String(body.sql);
      const params = Array.isArray(body.params) ? body.params : [];
      const select = /^\s*(select|with)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
      const stmt = db.prepare(sql);
      let rows: any[] = [];
      let changes = 0;
      if (select) rows = stmt.all(...params);
      else {
        const before = Number(db.prepare('SELECT total_changes() AS n').get().n);
        stmt.run(...params);
        changes = Number(db.prepare('SELECT total_changes() AS n').get().n) - before;
      }
      const meta: Record<string, unknown> = { changes, rows_read: rows.length };
      if (state.d1Truncated) meta.truncated = true;
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta }] }), { status: 200 });
    }
    if (textUrl.startsWith(pollerEnv.DEPLOY_HOOK_URL)) {
      state.hookCalls += 1;
      return new Response(JSON.stringify({ success: true, result: { id: "deployment-1" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (textUrl.startsWith("https://franchisee.id/") || textUrl === "https://franchisee.id") {
      const parsed = new URL(textUrl);
      if (state.redirectPath && parsed.pathname === state.redirectPath) {
        return new Response("", { status: 302, headers: { location: "https://elsewhere.example/" } });
      }
      const artifact = productionPathToArtifact(parsed.pathname);
      const files = state.distFiles || {};
      const content = Object.hasOwn(files, artifact) ? files[artifact] : null;
      if (!content) return new Response("missing", { status: 404 });
      const isStub = Buffer.from(content).equals(Buffer.from(renderRemovedListingPage(), "utf8"));
      const isDetail = Buffer.from(content).includes(Buffer.from("astro-generated:d1-franchisee.id", "utf8"));
      const bytes = state.tamperPath === parsed.pathname ? Buffer.from("<!doctype html><title>another page</title>")
        : parsed.pathname.startsWith("/peluang-usaha") && isDetail && !isStub ? Buffer.concat([content, Buffer.from('<script src="/cdn-cgi/scripts/email-decode.min.js"></script>')])
        : content;
      const body = new ArrayBuffer(bytes.length);
      new Uint8Array(body).set(bytes);
      return new Response(body, { status: 200, headers: { "content-type": artifact.endsWith(".json") ? "application/json" : "application/octet-stream" } });
    }
    throw new Error(`unexpected fetch ${textUrl.slice(0, 80)}`);
  };
  return { fetchImpl, state };
}

async function main() {
  // --- host build classification refuses incomplete production identity ---
  assert.equal(classifyHostBuild({}), "normal");
  assert.equal(classifyHostBuild({ CF_PAGES: "1", CF_PAGES_PROJECT_NAME: "franchisee-id", CF_PAGES_BRANCH: "preview-1", CF_PAGES_COMMIT_SHA: revision }), "preview");
  assert.equal(classifyHostBuild(hostEnv), "production");
  // Exactly what Cloudflare Pages provides: there is no project name variable.
  assert.equal(classifyHostBuild({ CF_PAGES: "1", CF_PAGES_BRANCH: "main", CF_PAGES_COMMIT_SHA: revision, CF_PAGES_URL: "https://x.franchisee-id.pages.dev" }), "production");
  assert.equal(classifyHostBuild({ CF_PAGES: "1", CF_PAGES_BRANCH: "part-2", CF_PAGES_COMMIT_SHA: revision }), "preview");
  assert.equal(classifyHostBuild({ CF_PAGES: "1", CF_PAGES_PROJECT_NAME: "another-project", CF_PAGES_BRANCH: "main", CF_PAGES_COMMIT_SHA: revision }), "preview");
  assert.throws(() => classifyHostBuild({ CF_PAGES: "1", CF_PAGES_PROJECT_NAME: "franchisee-id", CF_PAGES_COMMIT_SHA: revision }), /incomplete/);
  assert.throws(() => classifyHostBuild({ CF_PAGES: "1", CF_PAGES_PROJECT_NAME: "franchisee-id", CF_PAGES_BRANCH: "main" }), /commit sha/);

  // --- production host config mapping ---
  const db = createRealSchemaDb();
  try {
    seedSite(db);
    seedRequest(db, "req-a", "f-a", "brand-a", "2026-12-26 09:00:00");
    const { fetchImpl, state } = makeFetch(db);

    // no attempt yet: an ordinary build refreshes the site and never fabricates a receipt
    const ordinaryDir = fs.mkdtempSync(path.join(tmpRoot, "host-ordinary-"));
    try {
      let ran = false;
      const ordinary = await runHostPublishBuild({
        env: hostEnv,
        fetchImpl: fetchImpl as never,
        distDir: ordinaryDir,
        log: () => {},
        runSiteBuild: async (buildEnv) => {
          ran = true;
          writeRealDist(db, ordinaryDir);
          if (buildEnv?.PUBLISH_EXPORT_STAGING_FILE) {
            fs.writeFileSync(buildEnv.PUBLISH_EXPORT_STAGING_FILE, JSON.stringify(db.prepare(BUILD_SQL).all()), "utf8");
          }
        },
      });
      assert.equal(ran, true);
      assert.equal(ordinary.mode, "normal");
      assert.equal(ordinary.receipt, null);
      assert.equal(fs.existsSync(path.join(ordinaryDir, "publish-receipt.json")), false, "ordinary build writes no receipt");
    } finally {
      fs.rmSync(ordinaryDir, { recursive: true, force: true });
    }

    // poll, acknowledge one hook, then host build
    const poll = await run(pollerEnv, fetchImpl as never, { now: "2026-12-26T10:00:00.000Z" });
    assert.equal(poll.should_publish, true);
    assert.equal(poll.should_call_deploy_hook, true);
    assert.equal(poll.should_direct_deploy, false);
    const dispatch = await dispatchHook(pollerEnv, fetchImpl as never, { now: "2026-12-26T10:00:01.000Z", attemptId: poll.attempt_id });
    assert.equal(dispatch.accepted, true);
    assert.equal(state.hookCalls, 1);
    const attemptRow = db.prepare("SELECT * FROM site_publish_attempts WHERE id = ?").get(poll.attempt_id);
    assert.equal(attemptRow.status, "dispatched");
    assert.equal(attemptRow.source_revision, revision, "claim pins the production SHA");

    // wrong host revision refuses reconciliation
    await assert.rejects(() => captureHostHookContext({ ...hostEnv, CF_PAGES_COMMIT_SHA: "d".repeat(40) }, fetchImpl as never), /host revision does not match/);
    // a truncated D1 response refuses capture
    state.d1Truncated = true;
    await assert.rejects(() => captureHostHookContext(hostEnv, fetchImpl as never), /truncated/);
    state.d1Truncated = false;

    const context = await captureHostHookContext(hostEnv, fetchImpl as never);
    assert.equal(context.attemptId, poll.attempt_id);
    assert.equal(context.sourceRevision, revision);
    assert.equal(context.requests.length, 1);

    // a build already underway cannot pick up a later attempt: context stays bound to this attempt
    const badCardDir = fs.mkdtempSync(path.join(tmpRoot, "host-badcard-"));
    const badDetailDir = fs.mkdtempSync(path.join(tmpRoot, "host-baddetail-"));
    const swappedDir = fs.mkdtempSync(path.join(tmpRoot, "host-swapped-"));
    const staleContentDir = fs.mkdtempSync(path.join(tmpRoot, "host-stale-"));
    const distDir = fs.mkdtempSync(path.join(tmpRoot, "host-hook-"));
    try {
      writeRealDist(db, badCardDir, { breakCard: true });
      await assert.rejects(() => prepareHostReceipt(hostEnv, context, badCardDir, { fetchImpl: fetchImpl as never }), /directory card/);
      writeRealDist(db, badDetailDir, { breakDetail: true });
      await assert.rejects(() => prepareHostReceipt(hostEnv, context, badDetailDir, { fetchImpl: fetchImpl as never }), /detail marker mismatch/);
      writeRealDist(db, swappedDir, { swappedCards: true, staleDetail: true });
      await assert.rejects(() => prepareHostReceipt(hostEnv, context, swappedDir, { fetchImpl: fetchImpl as never }), /directory card/);
      // stale same-slug data (price changed in DB after render)
      writeRealDist(db, staleContentDir);
      db.prepare("UPDATE franchises SET min_investment_idr = 99999999 WHERE id = 'f-a'").run();
      await assert.rejects(() => prepareHostReceipt(hostEnv, context, staleContentDir, { fetchImpl: fetchImpl as never }), /content digest/);
      db.prepare("UPDATE franchises SET min_investment_idr = NULL WHERE id = 'f-a'").run();

      // F6: wrong visible business name OR price with intact slug, ID, projection digest and marker MUST fail!
      const wrongTextDir = fs.mkdtempSync(path.join(tmpRoot, "host-wrongtext-"));
      const wrongPriceDir = fs.mkdtempSync(path.join(tmpRoot, "host-wrongprice-"));
      const rollbackDir = fs.mkdtempSync(path.join(tmpRoot, "host-rollback-"));
      try {
        writeRealDist(db, wrongTextDir);
        const dirPath = path.join(wrongTextDir, "peluang-usaha", "index.html");
        const detPath = path.join(wrongTextDir, "peluang-usaha", "brand-a.html");
        fs.writeFileSync(dirPath, fs.readFileSync(dirPath, "utf8").replaceAll("Brand A", "Other Business"));
        fs.writeFileSync(detPath, fs.readFileSync(detPath, "utf8").replaceAll("Brand A", "Other Business"));
        await assert.rejects(
          () => prepareHostReceipt(hostEnv, context, wrongTextDir, { fetchImpl: fetchImpl as never, stagingParentDir: tmpRoot }),
          /does not match independent render/,
        );
        assert.equal(fs.existsSync(path.join(wrongTextDir, "publish-receipt.json")), false, "no receipt on wrong visible text");
        assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-a'").get().status, "queued");

        // Wrong price with intact markers/digests
        db.prepare("UPDATE franchises SET min_investment_idr = 15000000, total_investment_idr = 15000000 WHERE id = 'f-a'").run();
        writeRealDist(db, wrongPriceDir);
        const detPricePath = path.join(wrongPriceDir, "peluang-usaha", "brand-a.html");
        const origPriceHtml = fs.readFileSync(detPricePath, "utf8");
        const mutatedPriceHtml = origPriceHtml.replaceAll("15 Juta", "99 Juta");
        assert.notEqual(mutatedPriceHtml, origPriceHtml, "price mutation must actually change rendered HTML");
        fs.writeFileSync(detPricePath, mutatedPriceHtml);
        await assert.rejects(
          () => prepareHostReceipt(hostEnv, context, wrongPriceDir, { fetchImpl: fetchImpl as never, stagingParentDir: tmpRoot }),
          /does not match independent render/,
        );
        db.prepare("UPDATE franchises SET min_investment_idr = NULL, total_investment_idr = NULL WHERE id = 'f-a'").run();

        // Failed build/prepare restores previous good dist/ byte-identically and cleans staging
        fs.writeFileSync(path.join(rollbackDir, "sentinel.html"), "<!doctype html><title>Good Previous</title>");
        const prevBytes = fs.readFileSync(path.join(rollbackDir, "sentinel.html"));
        await assert.rejects(
          () => runHostPublishBuild({
            env: hostEnv,
            fetchImpl: fetchImpl as never,
            distDir: rollbackDir,
            stagingParentDir: tmpRoot,
            log: () => {},
            runSiteBuild: () => {
              writeRealDist(db, rollbackDir);
              fs.writeFileSync(path.join(rollbackDir, "sentinel.html"), "bad");
              const det = path.join(rollbackDir, "peluang-usaha", "brand-a.html");
              fs.writeFileSync(det, fs.readFileSync(det, "utf8").replaceAll("Brand A", "Tampered"));
            },
          }),
          /does not match independent render/,
        );
        assert.deepEqual(fs.readFileSync(path.join(rollbackDir, "sentinel.html")), prevBytes, "previous good output restored");
        assert.equal(fs.existsSync(path.join(rollbackDir, "publish-receipt.json")), false, "no receipt written on failed build");
        assert.equal(fs.readdirSync(tmpRoot).filter((n) => n.startsWith(".host-publish-")).length, 0, "staging cleaned up on failure");
      } finally {
        fs.rmSync(wrongTextDir, { recursive: true, force: true });
        fs.rmSync(wrongPriceDir, { recursive: true, force: true });
        fs.rmSync(rollbackDir, { recursive: true, force: true });
      }

      // Overlapping poll while attempt is dispatched does not dispatch a second hook
      const overlap = await run(pollerEnv, fetchImpl as never, { now: "2026-12-26T10:05:00.000Z" });
      assert.equal(overlap.should_publish, false);
      assert.equal(overlap.skip_reason, "receipt_unconfirmed");
      assert.equal(state.hookCalls, 1, "overlapping poll never sends a second hook POST");

      const built = await runHostPublishBuild({
        env: hostEnv,
        fetchImpl: fetchImpl as never,
        distDir,
        stagingParentDir: tmpRoot,
        log: () => {},
        runSiteBuild: () => {
          writeRealDist(db, distDir);
          // The real site has about 6,800 files; the Pages free plan allows 20,000.
          fs.mkdirSync(path.join(distDir, "many"), { recursive: true });
          fs.writeFileSync(path.join(distDir, "many", "beer bar – menu.png"), "x");
          for (let i = 0; i < 6000; i += 1) fs.writeFileSync(path.join(distDir, "many", `f${i}.css`), "a{}");
        },
      });
      assert.equal(built.mode, "hook");
      const receipt = JSON.parse(fs.readFileSync(path.join(distDir, "publish-receipt.json"), "utf8"));
      assert.equal(receipt.attempt_id, poll.attempt_id);
      assert.equal(receipt.source_revision, revision);
      assert.equal(receipt.snapshot_digest, context.snapshotDigest);
      assert.equal(receipt.routes.includes("/peluang-usaha/"), true);
      assert.equal(receipt.routes.includes("/peluang-usaha/brand-a"), true, "HTML files map to served routes");
      assert(!receipt.artifact_manifest.some((entry: any) => entry.path === "_headers" || entry.path === "_redirects"), "control files are not public artifacts");
      assert(receipt.artifact_manifest.some((entry: any) => entry.path === "css/x.css"));

      state.distFiles = filesOf(distDir);
      // pages rewritten by the host still verify (below); a wrong page or a redirect refuses; attempt stays dispatched
      state.tamperPath = "/peluang-usaha/brand-a";
      await assert.rejects(() => finalizeAttempt({ ...pollerEnv, SOURCE_REVISION: laterRevision }, fetchImpl as never, { now: "2026-12-26T10:10:00.000Z", attemptId: poll.attempt_id }), /does not show its listing/);
      assert.equal(db.prepare("SELECT status FROM site_publish_attempts WHERE id = ?").get(poll.attempt_id).status, "dispatched");
      state.tamperPath = null;
      state.redirectPath = "/peluang-usaha/brand-a";
      await assert.rejects(() => finalizeAttempt(pollerEnv, fetchImpl as never, { now: "2026-12-26T10:10:00.000Z", attemptId: poll.attempt_id }), /unavailable/);
      assert.equal(db.prepare("SELECT status FROM site_publish_attempts WHERE id = ?").get(poll.attempt_id).status, "dispatched");
      state.redirectPath = null;

      // oversized streamed receipt without content-length is refused before buffering
      const oversizedFetch: typeof fetchImpl = async (url: any, init: any = {}) => {
        if (new URL(String(url)).pathname === "/publish-receipt.json") {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(6 * 1024 * 1024));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        }
        return fetchImpl(url, init);
      };
      await assert.rejects(() => finalizeAttempt(pollerEnv, oversizedFetch as never, { now: "2026-12-26T10:10:30.000Z", attemptId: poll.attempt_id }), /exceeds size limit/);

      // a later runner SHA still verifies against the stored pinned revision
      const finalized = await finalizeAttempt({ ...pollerEnv, SOURCE_REVISION: laterRevision }, fetchImpl as never, { now: "2026-12-26T10:11:00.000Z", attemptId: poll.attempt_id });
      assert.equal(finalized.verified, true);
      assert.equal(db.prepare("SELECT status FROM site_publish_attempts WHERE id = ?").get(poll.attempt_id).status, "verified");
      assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-a'").get().status, "deployed");
      const stored = db.prepare("SELECT metadata FROM site_rebuild_requests WHERE id = 'req-a'").get();
      assert(stored.metadata.includes(receipt.artifact_digest));
      assert.equal(db.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-a-sibling'").get().publication_status, "published", "sibling publication untouched");
    } finally {
      fs.rmSync(badCardDir, { recursive: true, force: true });
      fs.rmSync(badDetailDir, { recursive: true, force: true });
      fs.rmSync(swappedDir, { recursive: true, force: true });
      fs.rmSync(staleContentDir, { recursive: true, force: true });
      fs.rmSync(distDir, { recursive: true, force: true });
    }

    // --- second batch: publish B and hide/remove A ---
    db.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'pub-a-home'").run();
    db.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-b-home'").run();
    seedRequest(db, "req-b", "f-b", "brand-b", "2026-12-26 13:00:00");
    seedRequest(db, "req-hide-a", "f-a", "brand-a", "2026-12-26 13:00:01", { from: "published", to: "hidden" });
    const pollB = await run(pollerEnv, fetchImpl as never, { now: "2026-12-26T14:00:00.000Z" });
    assert.equal(pollB.should_publish, true);
    assert.deepEqual([...pollB.claimed_request_ids].sort(), ["req-b", "req-hide-a"]);
    await dispatchHook(pollerEnv, fetchImpl as never, { now: "2026-12-26T14:00:01.000Z", attemptId: pollB.attempt_id });
    const contextB = await captureHostHookContext(hostEnv, fetchImpl as never);
    const distB = fs.mkdtempSync(path.join(tmpRoot, "host-hook-b-"));
    try {
      const builtB = await runHostPublishBuild({
        env: hostEnv,
        fetchImpl: fetchImpl as never,
        distDir: distB,
        log: () => {},
        runSiteBuild: () => writeRealDist(db, distB),
      });
      assert.equal(builtB.mode, "hook");
      assert.equal(contextB.requests.length, 2);
      const receiptB = JSON.parse(fs.readFileSync(path.join(distB, "publish-receipt.json"), "utf8"));
      assert(receiptB.routes.includes("/peluang-usaha/brand-b"));
      assert(!receiptB.routes.some((route: string) => route.startsWith("/peluang-usaha/brand-a")));
      assert(receiptB.stub_routes.includes("/peluang-usaha/brand-a"), "historical route is returned as a stub route");
      assert(!receiptB.removed_routes.includes("/peluang-usaha/brand-a"), "stubbed historical route is not also absent");
      assert.ok(fs.readFileSync(path.join(distB, "peluang-usaha", "brand-a.html")).equals(Buffer.from(renderRemovedListingPage(), "utf8")), "historical route receives the exact canonical stub");
      state.distFiles = filesOf(distB);
      const finalizedB = await finalizeAttempt(pollerEnv, fetchImpl as never, { now: "2026-12-26T14:05:00.000Z", attemptId: pollB.attempt_id });
      assert.equal(finalizedB.verified, true);
      assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-b'").get().status, "deployed");
      assert.equal(db.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-hide-a'").get().status, "deployed");
      assert.equal(db.prepare("SELECT publication_status FROM franchise_site_publications WHERE id = 'pub-a-home'").get().publication_status, "hidden");
      assert.equal(db.prepare("SELECT status FROM site_publish_attempts WHERE id = ?").get(pollB.attempt_id).status, "verified");
    } finally {
      fs.rmSync(distB, { recursive: true, force: true });
    }

    // --- writes during build make sealing fail closed ---
    seedRequest(db, "req-c", "f-b", "brand-b", "2026-12-26 17:00:00");
    const pollC = await run(pollerEnv, fetchImpl as never, { now: "2026-12-26T18:00:00.000Z" });
    await dispatchHook(pollerEnv, fetchImpl as never, { now: "2026-12-26T18:00:01.000Z", attemptId: pollC.attempt_id });
    const contextC = await captureHostHookContext(hostEnv, fetchImpl as never);
    const distC = fs.mkdtempSync(path.join(tmpRoot, "host-hook-c-"));
    try {
      writeRealDist(db, distC);
      db.prepare("UPDATE site_rebuild_requests SET metadata = json_set(metadata, '$.changed', 1) WHERE id = 'req-c'").run();
      await assert.rejects(() => prepareHostReceipt(hostEnv, contextC, distC, { fetchImpl: fetchImpl as never }), /queued row metadata changed|changed after capture|queued rows/);
      db.prepare("UPDATE site_rebuild_requests SET metadata = json_remove(metadata, '$.changed') WHERE id = 'req-c'").run();
    } finally {
      fs.rmSync(distC, { recursive: true, force: true });
    }

    // --- direct mode uses the exact same independent render check ---
    const directDb = createRealSchemaDb();
    const directDist = fs.mkdtempSync(path.join(tmpRoot, "host-direct-"));
    try {
      seedSite(directDb);
      directDb.prepare("UPDATE site_publish_state SET publish_mode = 'github_direct_deploy' WHERE site_id = ?").run(home);
      directDb.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-b-home'").run();
      seedRequest(directDb, "req-d", "f-b", "brand-b", "2026-12-26 21:00:00");
      const directFetchObj = makeFetch(directDb);
      const directPoll = await run(pollerEnv, directFetchObj.fetchImpl as never, { now: "2026-12-26T22:00:00.000Z" });
      assert.equal(directPoll.should_direct_deploy, true);
      const { reserveAttempt } = await import("./d1-static-publish-poller.mjs");
      await reserveAttempt(pollerEnv, directFetchObj.fetchImpl as never, { now: "2026-12-26T22:00:01.000Z", attemptId: directPoll.attempt_id });
      writeRealDist(directDb, directDist);
      // Tamper visible text with intact stamps -> direct mode rejects too
      const dirB = path.join(directDist, "peluang-usaha", "brand-b.html");
      const origB = fs.readFileSync(dirB, "utf8");
      fs.writeFileSync(dirB, origB.replaceAll("Brand B", "Wrong Direct Business"));
      await assert.rejects(
        () => prepareReceiptTemplate(pollerEnv, directDist, { fetchImpl: directFetchObj.fetchImpl as never, attemptId: directPoll.attempt_id, stagingParentDir: tmpRoot }),
        /does not match independent render/,
      );
      fs.writeFileSync(dirB, origB);
      const prepD = await prepareReceiptTemplate(pollerEnv, directDist, { fetchImpl: directFetchObj.fetchImpl as never, attemptId: directPoll.attempt_id, stagingParentDir: tmpRoot });
      assert.equal(prepD.prepared, true);
      await sealDistribution(pollerEnv, directDist, { fetchImpl: directFetchObj.fetchImpl as never, attemptId: directPoll.attempt_id });
      await dispatchDirect(pollerEnv, directFetchObj.fetchImpl as never, { now: "2026-12-26T22:01:00.000Z", attemptId: directPoll.attempt_id, distDir: directDist });
      directFetchObj.state.distFiles = filesOf(directDist);
      const finD = await finalizeAttempt(pollerEnv, directFetchObj.fetchImpl as never, { now: "2026-12-26T22:02:00.000Z", attemptId: directPoll.attempt_id });
      assert.equal(finD.verified, true);
      assert.equal(directDb.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-d'").get().status, "deployed");
    } finally {
      fs.rmSync(directDist, { recursive: true, force: true });
      directDb.close();
    }

    // --- F6: 602-row (> 2 MiB) public export accepted by shared reader, sealed under 384 MiB, served-byte verified, next batch proceeds; 1 byte over budget rejected ---
    {
      const bigDb = createRealSchemaDb();
      const bigDist = fs.mkdtempSync(path.join(tmpRoot, "host-big602-"));
      try {
        seedSite(bigDb);
        const longDesc = "Deskripsi lengkap panjang ".repeat(85); // > 2000 chars
        for (let i = 0; i < 600; i += 1) {
          const s = String(i).padStart(4, "0");
          bigDb.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, source_site_id, full_desc) VALUES (?, ?, ?, 'free', 'free', 'FRANCHISOR', ?, ?)").run(`f-big-${s}`, `Big Brand ${s}`, `big-brand-${s}`, home, longDesc);
          bigDb.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, is_primary) VALUES (?, ?, ?, ?, 'published', 1)").run(`pub-big-${s}`, `f-big-${s}`, home, `big-brand-${s}`);
        }
        bigDb.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-b-home'").run();
        seedRequest(bigDb, "req-big-a", "f-a", "brand-a", "2026-12-26 09:00:00");
        const { fetchImpl: bigFetch, state: bigState } = makeFetch(bigDb);
        const bigRes = await fetchPublicExportBounded({ env: pollerEnv, sql: BUILD_SQL, fetchImpl: bigFetch as never });
        assert.equal(bigRes.rows.length, 602, "602-row fixture loads cleanly");
        assert(bigRes.bytesRead > ORDINARY_D1_MAX_BYTES, "602-row fixture exceeds ordinary 2 MiB reader bound");
        assert(bigRes.bytesRead < PUBLIC_EXPORT_MAX_BYTES, "602-row fixture stays under 50 MiB public export bound");

        // Poll, dispatch, runHostPublishBuild with real 602-row writeRealDist, seal, verify served bytes, then confirm next batch can proceed
        const bigPoll = await run(pollerEnv, bigFetch as never, { now: "2026-12-26T10:00:00.000Z" });
        assert.equal(bigPoll.should_publish, true);
        await dispatchHook(pollerEnv, bigFetch as never, { now: "2026-12-26T10:00:01.000Z", attemptId: bigPoll.attempt_id });
        const bigBuild = await runHostPublishBuild({
          env: hostEnv,
          fetchImpl: bigFetch as never,
          distDir: bigDist,
          stagingParentDir: tmpRoot,
          log: () => {},
          runSiteBuild: (buildEnv) => {
            if (buildEnv.PUBLISH_EXPORT_STAGING_FILE) {
              fs.writeFileSync(buildEnv.PUBLISH_EXPORT_STAGING_FILE, `${JSON.stringify(bigRes.rows)}\n`, "utf8");
            }
            writeRealDist(bigDb, bigDist, { overrideRows: bigRes.rows });
          },
        });
        assert.equal(bigBuild.mode, "hook");
        bigState.distFiles = filesOf(bigDist);
        const bigTotalBytes = Object.values(bigState.distFiles).reduce((sum, buf) => sum + buf.length, 0);
        assert(bigTotalBytes > 200 * 1024 * 1024, `expected 602-row fixture > 200 MiB, got ${bigTotalBytes}`);
        assert(bigTotalBytes <= 384 * 1024 * 1024, `expected 602-row fixture <= 384 MiB, got ${bigTotalBytes}`);
        const bigFin = await finalizeAttempt(pollerEnv, bigFetch as never, { now: "2026-12-26T10:15:00.000Z", attemptId: bigPoll.attempt_id });
        assert.equal(bigFin.verified, true, "602-row distribution sealed and served-byte verified under 384 MiB budget");
        assert.equal(bigDb.prepare("SELECT status FROM site_rebuild_requests WHERE id = 'req-big-a'").get().status, "deployed");

        // Next batch can proceed cleanly after 602-row completion
        seedRequest(bigDb, "req-big-next", "f-b", "brand-b", "2026-12-26 13:00:00");
        const nextPoll = await run(pollerEnv, bigFetch as never, { now: "2026-12-26T14:00:00.000Z" });
        assert.equal(nextPoll.should_publish, true, "next batch proceeds after 602-row attempt finalizes");

        // Exactly 1 byte over 1 GiB aggregate budget is rejected BEFORE reading/sealing with no receipt written
        const overBudgetDist = fs.mkdtempSync(path.join(tmpRoot, "host-over1g-"));
        try {
          const idxContent = Buffer.from("<!doctype html><title>x</title>");
          fs.mkdirSync(path.join(overBudgetDist, "peluang-usaha"), { recursive: true });
          fs.writeFileSync(path.join(overBudgetDist, "peluang-usaha", "index.html"), idxContent);
          const chunkSize = 48 * 1024 * 1024;
          const sized = (name: string, size: number) => {
            fs.writeFileSync(path.join(overBudgetDist, name), "");
            fs.truncateSync(path.join(overBudgetDist, name), size);
          };
          for (let i = 0; i < 21; i += 1) sized(`blob-${i}.bin`, chunkSize);
          // Total = 1 GiB + 1 byte exactly (including peluang-usaha/index.html)
          sized("blob-final.bin", 1024 * 1024 * 1024 - 21 * chunkSize - idxContent.length + 1);
          const overDispatch = await dispatchHook(pollerEnv, bigFetch as never, { now: "2026-12-26T14:00:01.000Z", attemptId: nextPoll.attempt_id });
          assert.equal(overDispatch.accepted, true);
          await assert.rejects(() => sealDistribution(pollerEnv, overBudgetDist, { fetchImpl: bigFetch as never }), /artifact set is too large/);
          assert.equal(fs.existsSync(path.join(overBudgetDist, "publish-receipt.json")), false, "no sealed receipt over 1 GiB");
          assert.equal(bigDb.prepare("SELECT status FROM site_publish_attempts WHERE id = ?").get(nextPoll.attempt_id).status, "dispatched", "attempt stays dispatched with no deployment claim");
        } finally {
          fs.rmSync(overBudgetDist, { recursive: true, force: true });
        }

        // 5,001-row overflow probe rejected
        const overflowFetch: typeof fetch = async () => new Response(
          JSON.stringify({ success: true, result: [{ success: true, results: Array.from({ length: 5001 }, (_, i) => ({ id: `r-${i}` })), meta: { changes: 0, rows_read: 5001 } }] }),
          { status: 200 },
        );
        await assert.rejects(() => fetchPublicExportBounded({ env: pollerEnv, sql: BUILD_SQL, fetchImpl: overflowFetch }), /exceeds the verification bound/);

        // Over-limit stream without content-length cancels & rejects before buffering
        let cancelled = false;
        const streamOverFetch: typeof fetch = async () => {
          let emitted = 0;
          const stream = new ReadableStream({
            pull(controller) {
              if (emitted >= 10) { controller.close(); return; }
              emitted += 1;
              controller.enqueue(new Uint8Array(1024 * 1024));
            },
            cancel() { cancelled = true; },
          });
          return new Response(stream, { status: 200 });
        };
        await assert.rejects(() => fetchPublicExportBounded({ env: pollerEnv, sql: BUILD_SQL, fetchImpl: streamOverFetch, maxBytes: ORDINARY_D1_MAX_BYTES }), /exceeds size limit/);
        assert.equal(cancelled, true, "stream reader cancelled at bound before buffering");
      } finally {
        fs.rmSync(bigDist, { recursive: true, force: true });
        bigDb.close();
      }
    }

    // --- F6 round 4: rename-based backup safety (before backup, during build, at receipt write, during restore, ordinary branch) ---
    {
      const bakDb = createRealSchemaDb();
      const bakDist = fs.mkdtempSync(path.join(tmpRoot, "host-bak-"));
      const sentinelFile = path.join(bakDist, "sentinel.txt");
      const sentinelBytes = Buffer.from("GOOD-PREVIOUS-BUILD-SENTINEL-R4");
      try {
        seedSite(bakDb);
        seedRequest(bakDb, "req-bak-1", "f-a", "brand-a", "2026-12-26 09:00:00");
        const { fetchImpl: bakFetch } = makeFetch(bakDb);
        fs.writeFileSync(sentinelFile, sentinelBytes);

        // 1) Ordinary production branch (no active attempt): backup rename fails -> original untouched
        const origRename = fs.renameSync;
        try {
          (fs as any).renameSync = (src: fs.PathLike, dest: fs.PathLike) => {
            if (path.resolve(String(src)) === path.resolve(bakDist)) throw new Error("INJECTED_ORDINARY_BACKUP_FAIL");
            return origRename(src, dest);
          };
          let ordRan = false;
          await assert.rejects(
            () => runHostPublishBuild({ env: hostEnv, fetchImpl: bakFetch as never, distDir: bakDist, log: () => {}, runSiteBuild: () => { ordRan = true; } }),
            /INJECTED_ORDINARY_BACKUP_FAIL/,
          );
          assert.equal(ordRan, false, "ordinary build did not run after failed backup");
          assert.deepEqual(fs.readFileSync(sentinelFile), sentinelBytes, "original sentinel untouched after ordinary backup fail");
        } finally {
          (fs as any).renameSync = origRename;
        }

        // Poll & dispatch hook attempt
        const bakPoll = await run(pollerEnv, bakFetch as never, { now: "2026-12-26T10:00:00.000Z" });
        await dispatchHook(pollerEnv, bakFetch as never, { now: "2026-12-26T10:00:01.000Z", attemptId: bakPoll.attempt_id });

        // 2) Hook branch: backup rename fails BEFORE build -> build never runs, original sentinel untouched!
        try {
          (fs as any).renameSync = (src: fs.PathLike, dest: fs.PathLike) => {
            if (path.resolve(String(src)) === path.resolve(bakDist)) throw new Error("INJECTED_BACKUP_RENAME_FAIL");
            return origRename(src, dest);
          };
          let built = false;
          await assert.rejects(
            () => runHostPublishBuild({ env: hostEnv, fetchImpl: bakFetch as never, distDir: bakDist, stagingParentDir: tmpRoot, log: () => {}, runSiteBuild: () => { built = true; } }),
            /INJECTED_BACKUP_RENAME_FAIL/,
          );
          assert.equal(built, false, "build callback never ran when backup rename failed");
          assert.deepEqual(fs.readFileSync(sentinelFile), sentinelBytes, "original sentinel untouched when backup rename threw");
        } finally {
          (fs as any).renameSync = origRename;
        }

        // 3) Failure during build -> previous tree restored byte-for-byte
        await assert.rejects(
          () => runHostPublishBuild({
            env: hostEnv, fetchImpl: bakFetch as never, distDir: bakDist, stagingParentDir: tmpRoot, log: () => {},
            runSiteBuild: () => {
              fs.mkdirSync(bakDist, { recursive: true });
              fs.writeFileSync(path.join(bakDist, "partial.txt"), "PARTIAL");
              throw new Error("INJECTED_BUILD_FAIL");
            },
          }),
          /INJECTED_BUILD_FAIL/,
        );
        assert.deepEqual(fs.readFileSync(sentinelFile), sentinelBytes, "previous tree restored after build failure");
        assert.equal(fs.existsSync(path.join(bakDist, "partial.txt")), false, "partial new output removed");

        // 4) Failure at receipt write (invalid dist triggers prepare failure) -> previous tree restored byte-for-byte
        await assert.rejects(
          () => runHostPublishBuild({
            env: hostEnv, fetchImpl: bakFetch as never, distDir: bakDist, stagingParentDir: tmpRoot, log: () => {},
            runSiteBuild: () => { writeRealDist(bakDb, bakDist, { breakCard: true }); },
          }),
          /directory card/,
        );
        assert.deepEqual(fs.readFileSync(sentinelFile), sentinelBytes, "previous tree restored after prepare/receipt failure");

        // 5) Failure during restore -> backup preserved and recovery_path reported
        const logged: string[] = [];
        let backupHit = false;
        let savedRecoveryPath = "";
        try {
          (fs as any).renameSync = (src: fs.PathLike, dest: fs.PathLike) => {
            if (!backupHit && path.resolve(String(src)) === path.resolve(bakDist)) {
              backupHit = true;
              return origRename(src, dest);
            }
            if (backupHit && path.resolve(String(dest)) === path.resolve(bakDist)) {
              throw new Error("INJECTED_RESTORE_FAIL");
            }
            return origRename(src, dest);
          };
          await assert.rejects(
            () => runHostPublishBuild({
              env: hostEnv, fetchImpl: bakFetch as never, distDir: bakDist, stagingParentDir: tmpRoot,
              log: (line) => logged.push(line),
              runSiteBuild: () => {
                fs.mkdirSync(bakDist, { recursive: true });
                fs.writeFileSync(path.join(bakDist, "bad.txt"), "BAD");
                throw new Error("INJECTED_BUILD_FOR_RESTORE_TEST");
              },
            }),
            /INJECTED_BUILD_FOR_RESTORE_TEST/,
          );
          const restoreLine = logged.find((line) => line.includes("host_publish_restore_failed recovery_path="));
          assert(restoreLine, "restore failure logs recovery_path");
          savedRecoveryPath = restoreLine.split("recovery_path=")[1].split(" ")[0];
          assert(fs.existsSync(path.join(savedRecoveryPath, "sentinel.txt")), "recoverable backup preserved when restore fails");
          assert.deepEqual(fs.readFileSync(path.join(savedRecoveryPath, "sentinel.txt")), sentinelBytes);
        } finally {
          (fs as any).renameSync = origRename;
          if (savedRecoveryPath) {
            fs.rmSync(path.dirname(savedRecoveryPath), { recursive: true, force: true });
          }
        }
      } finally {
        fs.rmSync(bakDist, { recursive: true, force: true });
        bakDb.close();
      }
    }

    // --- F6: real offline gated build:astro integration (A, B, and removal through wrapper + fake D1 from before capture) ---
    {
      const appRoot = path.resolve(__dirname, "..");
      const fxRoot = fs.mkdtempSync(path.join(tmpRoot, "astro-integration-"));
      let fxSqlite: any = null;
      try {
        const fxDbPath = path.join(fxRoot, "fixture.sqlite");
        const seedMem = createRealSchemaDb();
        try {
          seedSite(seedMem);
          seedMem.prepare("UPDATE franchises SET full_desc = 'Deskripsi integrasi Brand A.', min_investment_idr = 12000000, total_investment_idr = 12000000, logo_url = 'https://example.test/a.png' WHERE id = 'f-a'").run();
          seedMem.prepare("UPDATE franchises SET full_desc = 'Deskripsi integrasi Brand B.', min_investment_idr = 15000000, total_investment_idr = 15000000, logo_url = 'https://example.test/b.png' WHERE id = 'f-b'").run();
          seedMem.exec(`VACUUM INTO '${fxDbPath.replace(/'/g, "''")}'`);
        } finally {
          seedMem.close();
        }

        // Build minimal disposable copy of app (including functions/ and migrations/ for build:astro gates)
        for (const dir of ["src", "templates", "scripts", "public", "js", "css", "data", "functions", "migrations", "peraturan-waralaba"]) {
          const srcDir = path.join(appRoot, dir);
          if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(fxRoot, dir), { recursive: true });
        }
        for (const file of ["package.json", "astro.config.mjs", "tsconfig.json", "wrangler.toml"]) {
          const srcFile = path.join(appRoot, file);
          if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(fxRoot, file));
        }
        fs.symlinkSync(path.join(appRoot, "node_modules"), path.join(fxRoot, "node_modules"), "junction");
        fs.mkdirSync(path.join(fxRoot, "json"), { recursive: true });
        // Synthetic stale starting snapshot containing an obsolete brand
        fs.writeFileSync(path.join(fxRoot, "json", "d1-franchise-static-data.json"), JSON.stringify([{
          id: "f-stale-start", brand_name: "Stale Brand Old", slug: "stale-brand-old", status: "free",
          verification_tier: "free", source_sheet: "FRANCHISOR", publication_status: "published",
          full_desc: "Stale starting snapshot.", structured_locations: "[]",
        }]));

        // Preload interceptor routing ONLY api.cloudflare.com D1 queries to fixture.sqlite; rejects any other network URL!
        const preloadPath = path.join(fxRoot, "offline-preload.mjs");
        fs.writeFileSync(preloadPath, `
          import { DatabaseSync } from 'node:sqlite';
          const db = new DatabaseSync(${JSON.stringify(fxDbPath)});
          globalThis.fetch = async (url, init = {}) => {
            const u = String(url);
            if (u.startsWith('https://api.cloudflare.com/')) {
              const body = JSON.parse(String(init.body || '{}'));
              const sql = String(body.sql || '');
              const params = Array.isArray(body.params) ? body.params : [];
              const isSel = /^\\s*(select|with)\\b/i.test(sql) || /\\bRETURNING\\b/i.test(sql);
              const stmt = db.prepare(sql);
              let rows = []; let changes = 0;
              const before = Number(db.prepare('SELECT total_changes() AS n').get().n);
              if (isSel) rows = stmt.all(...params);
              else stmt.run(...params);
              changes = Number(db.prepare('SELECT total_changes() AS n').get().n) - before;
              return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta: { changes, rows_read: rows.length } }] }), { status: 200 });
            }
            throw new Error('UNPLANNED_NETWORK_TRANSPORT: ' + u.slice(0, 120));
          };
        `);
        const emptyProfileDir = path.join(fxRoot, ".empty-profile");
        fs.mkdirSync(emptyProfileDir, { recursive: true, mode: 0o700 });
        const intEnv = {
          ...process.env,
          ...hostEnv,
          HOME: emptyProfileDir,
          APPDATA: emptyProfileDir,
          USERPROFILE: emptyProfileDir,
          NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
        };
        const fxDist = path.join(fxRoot, "dist");

        const runGatedStep = async (label: string, setup: (dbConn: any) => void, reqId: string, pollNow: string, dispNow: string, finNow: string) => {
          fxSqlite = new DatabaseSync(fxDbPath);
          fxSqlite.exec("PRAGMA foreign_keys = ON;");
          let attemptId = "";
          try {
            setup(fxSqlite);
            const fxFetch = makeFetch(fxSqlite);
            const polled = await run(pollerEnv, fxFetch.fetchImpl as never, { now: pollNow });
            assert.equal(polled.should_publish, true, `${label}: poll should publish`);
            attemptId = polled.attempt_id;
            const dispatched = await dispatchHook(pollerEnv, fxFetch.fetchImpl as never, { now: dispNow, attemptId });
            assert.equal(dispatched.accepted, true, `${label}: dispatch accepted`);
          } finally {
            fxSqlite.close();
            fxSqlite = null;
          }
          const buildRes = spawnSync(
            process.platform === "win32" ? "pnpm.cmd" : "pnpm",
            ["run", "build:astro"],
            { cwd: fxRoot, env: intEnv, encoding: "utf8", windowsHide: true, shell: process.platform === "win32", timeout: 180000 },
          );
          assert.equal(buildRes.status, 0, `${label}: gated build:astro failed:\n${buildRes.stderr}\n${buildRes.stdout}`);
          assert(fs.existsSync(path.join(fxDist, "publish-receipt.json")), `${label}: host-publish-build sealed receipt`);
          // No leftover host-publish staging directory inside fxRoot
          assert.equal(fs.readdirSync(fxRoot).some((name) => name.startsWith(".host-publish-")), false, `${label}: staging dir cleaned up`);
          fxSqlite = new DatabaseSync(fxDbPath);
          fxSqlite.exec("PRAGMA foreign_keys = ON;");
          try {
            const fxFetch = makeFetch(fxSqlite);
            fxFetch.state.distFiles = filesOf(fxDist);
            const fin = await finalizeAttempt(pollerEnv, fxFetch.fetchImpl as never, { now: finNow, attemptId });
            assert.equal(fin.verified, true, `${label}: production receipt verified`);
            assert.equal(fxSqlite.prepare("SELECT status FROM site_rebuild_requests WHERE id = ?").get(reqId).status, "deployed", `${label}: request deployed`);
          } finally {
            fxSqlite.close();
            fxSqlite = null;
          }
        };

        // Step 1: Publish Brand A (replacing synthetic stale starting snapshot)
        await runGatedStep(
          "publish-A",
          (conn) => { seedRequest(conn, "req-int-a", "f-a", "brand-a", "2026-12-26 09:00:00"); },
          "req-int-a",
          "2026-12-26T10:00:00.000Z",
          "2026-12-26T10:00:01.000Z",
          "2026-12-26T10:15:00.000Z",
        );
        assert(!fs.existsSync(path.join(fxDist, "peluang-usaha", "stale-brand-old.html")), "stale starting snapshot removed");
        assert(fs.existsSync(path.join(fxDist, "peluang-usaha", "brand-a.html")), "fresh Brand A built by gated build:astro");

        // Step 2: Publish Brand B
        await runGatedStep(
          "publish-B",
          (conn) => {
            conn.prepare("UPDATE franchise_site_publications SET publication_status = 'published' WHERE id = 'pub-b-home'").run();
            seedRequest(conn, "req-int-b", "f-b", "brand-b", "2026-12-26 13:00:00");
          },
          "req-int-b",
          "2026-12-26T14:00:00.000Z",
          "2026-12-26T14:00:01.000Z",
          "2026-12-26T14:15:00.000Z",
        );
        assert(fs.existsSync(path.join(fxDist, "peluang-usaha", "brand-a.html")), "Brand A retained after publishing B");
        assert(fs.existsSync(path.join(fxDist, "peluang-usaha", "brand-b.html")), "Brand B built by gated build:astro");

        // Step 3: Remove Brand A (hide in D1, verify removed from dist & removed_routes returns 404)
        await runGatedStep(
          "remove-A",
          (conn) => {
            conn.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'pub-a-home'").run();
            seedRequest(conn, "req-int-rm-a", "f-a", "brand-a", "2026-12-26 17:00:00");
          },
          "req-int-rm-a",
          "2026-12-26T18:00:00.000Z",
          "2026-12-26T18:00:01.000Z",
          "2026-12-26T18:15:00.000Z",
        );
        assert.ok(fs.readFileSync(path.join(fxDist, "peluang-usaha", "brand-a.html")).equals(Buffer.from(renderRemovedListingPage(), "utf8")), "Brand A replaced by the exact canonical stub after hide");
        assert(fs.existsSync(path.join(fxDist, "peluang-usaha", "brand-b.html")), "Brand B retained after removing A");
        const rmReceipt = JSON.parse(fs.readFileSync(path.join(fxDist, "publish-receipt.json"), "utf8"));
        assert(rmReceipt.stub_routes.includes("/peluang-usaha/brand-a"), "historical removal recorded in sealed receipt stub_routes");
        assert(!rmReceipt.removed_routes.includes("/peluang-usaha/brand-a"), "historical removal is not also a removed_routes entry");
      } finally {
        try { fxSqlite?.close(); } catch { /* already closed */ }
        try {
          const nmLink = path.join(fxRoot, "node_modules");
          if (fs.existsSync(nmLink) && fs.lstatSync(nmLink).isSymbolicLink()) fs.unlinkSync(nmLink);
        } catch { /* ignore junction cleanup */ }
        try {
          fs.rmSync(fxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch { /* preserve primary test error on Windows handle delay */ }
      }
    }

    console.log("hook publication context, host build receipt, verification, hide/removal, ordinary build, direct mode, 602-row reader, offline Astro integration and failure checks passed");
  } finally {
    db.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
