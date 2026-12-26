import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore Node ESM helper without generated declarations.
import { onRequestGet } from "../functions/get-franchises.js";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { uniqueSlug } from "../functions/_form-submit-utils.js";
// @ts-ignore Node ESM helper without generated declarations.
import { BUILD_SQL, stageAndPromote, validateBuildOutputs, validateD1HttpPayload, validateRowsForBuild } from "./d1-build-core.ts";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { renderDetailPage as renderAstroDetail } from "../src/lib/franchise-static.ts";
// @ts-ignore Node ESM helper without generated declarations.
import { renderDetailPage as renderBridgeDetail } from "./d1-page-renderer.ts";

const requireHelper = createRequire(import.meta.url);
const { DatabaseSync } = requireHelper("node:sqlite");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const workspaceTmp = path.resolve(root, "..", "jobs", "part1-publish", "tmp");

function createDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const name of fs.readdirSync(path.join(root, "migrations")).filter((entry) => entry.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
  }
  return db;
}

function seed(db: any) {
  db.prepare("INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('owner-1', 'clerk-1', 'owner@example.invalid', 'Owner', 'active')").run();
  const insertFranchise = db.prepare(`INSERT INTO franchises (id, owner_user_id, brand_name, slug, category, status, verification_tier, source_sheet, short_desc)
    VALUES (?, ?, ?, ?, 'Makanan', ?, ?, ?, 'Deskripsi untuk pengujian')`);
  const insertPublication = db.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status, is_primary)
    VALUES (?, ?, 'site_franchisee_id', ?, ?, 1)`);
  const users = [null, "owner-1"];
  const fixtures = [
    ["f-free", "owner-1", "Free Brand", "free-brand", "free", "free", "FRANCHISOR", "published"],
    ["f-unclaimed", null, "Unclaimed Brand", "unclaimed-brand", "unclaimed", "unclaimed", "UNCLAIMED", "published"],
    ["f-suspended", "owner-1", "Suspended Brand", "suspended-brand", "suspended", "free", "FRANCHISOR", "published"],
    ["f-hidden", "owner-1", "Hidden Brand", "hidden-brand", "free", "free", "FRANCHISOR", "hidden"],
    ["f-archived", "owner-1", "Archived Brand", "archived-brand", "archived", "free", "FRANCHISOR", "published"],
    ["f-draft", null, "Draft Brand", "draft-brand", "pending_review", "free", "FRANCHISOR", "draft"],
  ];
  for (const [id, owner, brand, slug, status, tier, sheet, pub] of fixtures) {
    insertFranchise.run(id, owner, brand, slug, status, tier, sheet);
    insertPublication.run(`pub-${id}`, id, slug, pub);
  }
  db.prepare("INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id, status, review_notes, reviewed_by_user_id) VALUES ('rev-draft', 'f-draft', 'owner-1', 'pending', '', NULL)").run();
  assert(users.length > 0);
}

function makeD1(db: any) {
  return {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async all() {
              return { results: db.prepare(sql).all(...values) };
            },
            async first() {
              return db.prepare(sql).get(...values) ?? null;
            },
          };
        },
      };
    },
  };
}

async function publicSlugs(db: any) {
  const env = { franchise_db: makeD1(db) };
  const slugs: string[] = [];
  for (const tab of ["FRANCHISOR", "UNCLAIMED"]) {
    const response = await onRequestGet({ request: new Request(`https://franchisee.id/get-franchises?tab=${tab}&source=d1&limit=100&offset=0`), env } as never);
    assert.equal(response.status, 200, `public tab ${tab}`);
    const body = await response.json() as { data: Array<{ slug: string }> };
    for (const row of body.data) slugs.push(row.slug);
  }
  return new Set(slugs);
}

function baseFetchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "f-free", brand_name: "Free Brand", slug: "free-brand", category: "Makanan",
    status: "free", verification_tier: "free", source_sheet: "FRANCHISOR",
    publication_status: "published", ...overrides,
  };
}

async function main() {
  const db = createDb();
  try {
    seed(db);
    const builderRows = db.prepare(BUILD_SQL.replace(/;\s*$/, "")).all() as Array<Record<string, any>>;
    validateRowsForBuild(builderRows);
    const builderSlugs = new Set(builderRows.map((row) => row.slug));
    assert.deepEqual([...builderSlugs].sort(), ["free-brand", "unclaimed-brand"]);
    const apiSlugs = await publicSlugs(db);
    assert.deepEqual([...apiSlugs].sort(), [...builderSlugs].sort(), "builder and public API must agree on visible listings");
    assert(builderRows.find((row) => row.slug === "unclaimed-brand"), "legitimate unclaimed listing stays public");
    assert(builderRows.every((row) => row.slug !== "suspended-brand" && row.slug !== "hidden-brand"));
    assert(builderRows.every((row) => row.publish_slug !== "suspended-brand"));

    // Suspending a previously published listing removes it from both reads.
    db.prepare("UPDATE franchises SET status = 'suspended' WHERE id = 'f-free'").run();
    const afterSuspend = db.prepare(BUILD_SQL.replace(/;\s*$/, "")).all() as Array<Record<string, any>>;
    assert.deepEqual(afterSuspend.map((row) => row.slug), ["unclaimed-brand"]);
    assert.deepEqual([...(await publicSlugs(db))], ["unclaimed-brand"]);

    // Inert script-context rendering on both renderers.
    const harmful = {
      ...builderRows[0],
      id: "f-evil",
      brand_name: "Evil </script><script>alert(1)</script> & Co",
      slug: "evil-brand",
      short_desc: "Deskripsi <img src=x onerror=alert(2)>",
      full_desc: "Deskripsi <img src=x onerror=alert(2)>",
    };
    for (const render of [renderAstroDetail, renderBridgeDetail]) {
      let html: string;
      if (render === renderBridgeDetail) {
        html = renderBridgeDetail(harmful as never, fs.readFileSync(path.join(root, "templates", "detail-franchise-tpl.html"), "utf8"));
      } else {
        html = renderAstroDetail(harmful as never);
      }
      assert(!/<script>alert\(1\)<\/script>/i.test(html), "serialized JSON must not break out of the script context");
      assert(!/<img src=x onerror=alert\(2\)>/i.test(html), "listing text must be HTML-escaped");
      assert(html.includes("\\u003c/script\\u003e") || html.includes("&lt;/script&gt;"), "script delimiters are escaped");
      const jsonLd = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      if (jsonLd) assert.doesNotThrow(() => JSON.parse(jsonLd[1]), "escaped JSON-LD stays valid JSON");
    }

    // Reserved route names, duplicates and invalid slugs fail closed before any writes.
    assert.throws(() => validateRowsForBuild([baseFetchRow({ slug: "kategori" })]), /reserved route/);
    assert.throws(() => validateRowsForBuild([baseFetchRow(), baseFetchRow({ id: "f-free-2" })]), /duplicate listing route/);
    assert.throws(() => validateRowsForBuild([baseFetchRow({ slug: "Bad Slug" })]), /invalid listing slug/);
    assert.throws(() => validateRowsForBuild([baseFetchRow({ status: "suspended" })]), /ineligible listing status/);
    assert.doesNotThrow(() => validateRowsForBuild([]));
    assert.throws(() => validateBuildOutputs([baseFetchRow() as never], new Map(), ""), /cover every listing route/);

    // Reserved route names cannot be produced by uniqueSlug either.
    const reservedSlugDb = { prepare() { return { bind() { return { async first() { return null; } }; } }; } };
    assert.equal(await uniqueSlug(reservedSlugDb, "Kategori", "ABCD1234"), "kategori-2");

    // D1 response validation: reject malformed/incomplete/truncated answers; allow confirmed empty scans.
    const okRow = baseFetchRow();
    const validPayload = { success: true, result: [{ success: true, results: [okRow], meta: { changes: 0, rows_read: 1 } }] };
    assert.equal(validateD1HttpPayload(validPayload, { status: 200, ok: true, redirected: false }).length, 1);
    const emptyOk = { success: true, result: [{ success: true, results: [], meta: { changes: 0, rows_read: 0 } }] };
    assert.deepEqual(validateD1HttpPayload(emptyOk, { status: 200, ok: true, redirected: false }), []);
    // SQLite/D1 reports scanned rows, so a legitimate empty build can have rows_read > 0.
    const emptyScanned = { success: true, result: [{ success: true, results: [], meta: { changes: 0, rows_read: 5 } }] };
    assert.deepEqual(validateD1HttpPayload(emptyScanned, { status: 200, ok: true, redirected: false }), []);
    const badPayloads = [
      {},
      { success: false, result: [] },
      { success: true, result: [] },
      { success: true, result: [{ success: false, results: [okRow], meta: { changes: 0, rows_read: 1 } }] },
      { success: true, result: [{ success: true, results: [okRow] }] },
      { success: true, result: [{ success: true, results: [], meta: { changes: 0 } }] },
      { success: true, result: [{ success: true, results: [okRow], meta: { changes: 0, rows_read: 1, truncated: true } }] },
      { success: true, result: [{ success: true, results: [{ id: 5 }], meta: { changes: 0, rows_read: 1 } }] },
    ];
    for (const payload of badPayloads) {
      assert.throws(() => validateD1HttpPayload(payload, { status: 200, ok: true, redirected: false }));
    }
    assert.throws(() => validateD1HttpPayload(validPayload, { status: 302, ok: false, redirected: true }));
    assert.throws(() => validateD1HttpPayload(validPayload, { status: 429, ok: false, redirected: false }));

    // Failed staging preserves the last good output and leaves no temp directory behind.
    fs.mkdirSync(workspaceTmp, { recursive: true });
    const stageRoot = fs.mkdtempSync(path.join(workspaceTmp, "build-stage-"));
    try {
      fs.mkdirSync(path.join(stageRoot, "peluang-usaha"), { recursive: true });
      fs.mkdirSync(path.join(stageRoot, "json"), { recursive: true });
      const existingPage = path.join(stageRoot, "peluang-usaha", "free-brand.html");
      fs.writeFileSync(existingPage, "<!-- d1-generated:franchisee.id: old good -->");
      const existingIndex = path.join(stageRoot, "peluang-usaha", "index.html");
      fs.writeFileSync(existingIndex, "old index");
      const generatedToRemove = path.join(stageRoot, "peluang-usaha", "gone.html");
      fs.writeFileSync(generatedToRemove, "<!-- d1-generated:franchisee.id: gone -->");
      assert.throws(() => stageAndPromote(stageRoot, [
        { path: "peluang-usaha/index.html", content: "new index" },
        { path: "peluang-usaha/free-brand.html", content: "new page" },
      ], [], { simulateFailureAt: "write:1" }), /simulated promotion failure/);
      assert.equal(fs.readFileSync(existingPage, "utf8"), "<!-- d1-generated:franchisee.id: old good -->");
      assert.equal(fs.readFileSync(existingIndex, "utf8"), "old index");
      assert.equal(fs.existsSync(generatedToRemove), true);
      assert.deepEqual(fs.readdirSync(stageRoot).filter((name) => name.startsWith(".d1-build-")), []);

      const promoted = stageAndPromote(stageRoot, [
        { path: "peluang-usaha/index.html", content: "new index" },
        { path: "peluang-usaha/free-brand.html", content: "new page" },
      ], [{ path: "peluang-usaha/gone.html", marker: "<!-- d1-generated:franchisee.id" }]);
      assert.equal(promoted.written, 2);
      assert.equal(promoted.removed, 1);
      assert.equal(fs.readFileSync(existingPage, "utf8"), "new page");
      assert.equal(fs.existsSync(generatedToRemove), false);
      assert.deepEqual(fs.readdirSync(stageRoot).filter((name) => name.startsWith(".d1-build-")), []);

      const outside = fs.mkdtempSync(path.join(workspaceTmp, "build-outside-"));
      const linked = path.join(stageRoot, "linked");
      try {
        fs.writeFileSync(path.join(outside, "safe.txt"), "outside");
        fs.symlinkSync(outside, linked, "junction");
        assert.throws(() => stageAndPromote(stageRoot, [{ path: "linked/safe.txt", content: "overwritten" }], []), /symlink or junction/);
        assert.equal(fs.readFileSync(path.join(outside, "safe.txt"), "utf8"), "outside");
      } finally {
        try { fs.rmSync(linked, { recursive: true, force: true }); } catch (_error) { /* junction cleanup */ }
        fs.rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
    console.log("public franchise visibility checks passed: builder and APIs agree, script JSON is inert, staging preserves last good output.");
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
