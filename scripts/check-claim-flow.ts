// Offline check for Flow A: public brand page "claim" link -> form -> staff approval -> public listing.
// Run with: pnpm exec tsx scripts/check-claim-flow.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

// @ts-ignore Pages Functions are plain JavaScript modules.
import { buildUnclaimedItems, renderDetailPage } from "./d1-page-renderer";
// @ts-ignore Plain JavaScript module without declarations.
import { BUILD_SQL } from "./d1-build-core";
import { makeD1, createTestDb, seedUser } from "./db-fixtures";

async function json(response: Response) {
  return { code: response.status, body: (await response.json()) as Record<string, any> };
}

function seedSites(sqlite: any) {
  sqlite
    .prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)")
    .run("site_franchisee_id", "franchisee.id", "Franchisee.id", "franchisee");
  sqlite
    .prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)")
    .run("site_franchisor_id", "franchisor.id", "Franchisor.id", "franchisor");
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO site_publish_state (site_id, publish_mode, daily_publish_limit, min_publish_interval_minutes, stale_queued_after_minutes)
       VALUES ('site_franchisee_id', 'cloudflare_deploy_hook', 12, 30, 120)`,
    )
    .run();
}

// A1: duplicate brand names stay in the claim list, claim links match by slug, and the fallback API keeps both rows.
async function checkDuplicateBrandClaimLink() {
  const staticRows = JSON.parse(fs.readFileSync("json/d1-franchise-static-data.json", "utf8"));
  const items = buildUnclaimedItems(staticRows);
  const slugs = items.map((item: any) => item.slug);
  assert.ok(slugs.includes("ayam-geprek-juara"), "first Ayam Geprek Juara listing should be listed");
  assert.ok(slugs.includes("ayam-geprek-juara-c7f572"), "second Ayam Geprek Juara listing must not be dropped");

  const windowObj: any = {
    location: { search: "?claim=ayam-geprek-juara-c7f572", pathname: "/daftar", hash: "", origin: "https://franchisee.id" },
    FranchiseFetch: { readJson: async (response: any) => response.json() },
  };
  const sandbox: any = {
    console,
    URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => items }),
    window: windowObj,
  };
  runInNewContext(fs.readFileSync("js/form-01-state-helpers.js", "utf8"), sandbox);
  runInNewContext(fs.readFileSync("js/form-02-claim-workflow.js", "utf8"), sandbox);
  const FF = windowObj.FranchiseForm;
  const searchable = FF.buildSearchableClaimBrands(items);
  assert.equal(searchable.length, items.length, "no listing is dropped by name");
  assert.ok(searchable.some((brand: any) => brand.id === "franchise_54f82cfa3e9fa927"), "second duplicate-name listing stays searchable");
  const filled: any[] = [];
  FF.fillMainFranchisorForm = (brand: any) => filled.push(brand);
  await FF.fetchUnclaimedBrands();
  assert.equal(filled.length, 1);
  assert.equal(filled[0].id, "franchise_54f82cfa3e9fa927", "claim link selects the second listing by its slug");

  // Fallback API path used when the static JSON is unavailable.
  // @ts-ignore Plain JavaScript module without declarations.
  const { onRequestGet } = require("../functions/get-franchises.js");
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    seedSites(sqlite);
    sqlite.exec(`
      INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id, full_desc)
      VALUES ('dup-1', 'Ayam Geprek Juara', 'ayam-geprek-juara', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-dup-1', 'Ayam geprek pertama'),
             ('dup-2', 'Ayam Geprek Juara', 'ayam-geprek-juara-c7f572', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-dup-2', 'Ayam geprek kedua');
      INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
      VALUES ('pub-dup-1', 'dup-1', 'site_franchisee_id', 'ayam-geprek-juara', 'published'),
             ('pub-dup-2', 'dup-2', 'site_franchisee_id', 'ayam-geprek-juara-c7f572', 'published');
    `);
    const response = await onRequestGet({
      request: new Request("https://local.invalid/get-franchises?tab=UNCLAIMED&purpose=claim-search"),
      env: { franchise_db: db },
    });
    const body = (await response.json()) as any;
    assert.equal(response.status, 200);
    assert.equal(body.data.length, 2, "fallback claim-search API must keep both duplicate-name listings");
    assert.deepEqual(body.data.map((row: any) => row.slug).sort(), ["ayam-geprek-juara", "ayam-geprek-juara-c7f572"]);
  } finally {
    sqlite.close();
  }
  console.log("OK Flow A duplicate-brand claim link and fallback API");
}

// A2: an explicit ?claim= link wins over a saved claim state from an earlier brand.
async function checkUrlClaimBeatsSavedState() {
  const store = new Map<string, string>();
  const now = Date.now();
  store.set(
    "franchise_claim_state",
    JSON.stringify({
      active: true,
      brand: { id: "franchise_old", brand_name: "Old Brand", category: "", min_capital: "" },
      saved_at: new Date(now).toISOString(),
      expires_at: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    }),
  );
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  };
  const domListeners: Record<string, Function> = {};
  const documentObj: any = {
    addEventListener(type: string, cb: Function) {
      domListeners[type] = cb;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, setAttribute() {}, addEventListener() {}, replaceChildren() {} }),
    body: { appendChild() {} },
  };
  const openedTabs: string[] = [];
  const filled: any[] = [];
  const items = [
    { id: "franchise_new", brand_name: "New Brand", slug: "new-brand-slug", category: "Makanan & Minuman", min_capital: 1000 },
  ];
  const windowObj: any = {
    location: { search: "?claim=new-brand-slug", pathname: "/daftar", hash: "", origin: "https://franchisee.id", href: "" },
    addEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    FranchiseFetch: { readJson: async (response: any) => response.json() },
  };
  const sandbox: any = {
    console,
    URLSearchParams,
    localStorage,
    document: documentObj,
    window: windowObj,
    fetch: async () => ({ ok: true, json: async () => items }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb: Function) => cb(),
  };
  runInNewContext(fs.readFileSync("js/form-01-state-helpers.js", "utf8"), sandbox);
  runInNewContext(fs.readFileSync("js/form-02-claim-workflow.js", "utf8"), sandbox);
  runInNewContext(fs.readFileSync("js/form-03-navigation-steps.js", "utf8"), sandbox);
  windowObj.openTab = (name: string) => openedTabs.push(name);
  const FF = windowObj.FranchiseForm;
  FF.fillMainFranchisorForm = (brand: any, options: any) => filled.push({ brand, options });
  runInNewContext(fs.readFileSync("js/form-07-init.js", "utf8"), sandbox);
  await domListeners["DOMContentLoaded"]();

  assert.equal(filled.length, 1, "only the URL brand may prefill");
  assert.equal(filled[0].brand.id, "franchise_new", "URL brand is prefilled");
  assert.equal(store.has("franchise_claim_state"), false, "stale saved claim state is cleared");
  console.log("OK Flow A URL claim link beats saved claim state");
}

// A1 fallback: name-based matching only for records without a canonical slug; API fallback matches franchise_id too.
async function lookupClaim(items: any[], search: string) {
  const filled: any[] = [];
  const windowObj: any = {
    location: { search, pathname: "/daftar", hash: "", origin: "https://franchisee.id" },
    FranchiseFetch: { readJson: async (response: any) => response.json() },
  };
  const sandbox: any = {
    console,
    URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => items }),
    window: windowObj,
  };
  runInNewContext(fs.readFileSync("js/form-01-state-helpers.js", "utf8"), sandbox);
  runInNewContext(fs.readFileSync("js/form-02-claim-workflow.js", "utf8"), sandbox);
  const FF = windowObj.FranchiseForm;
  FF.fillMainFranchisorForm = (brand: any) => filled.push(brand);
  await FF.fetchUnclaimedBrands();
  return filled;
}

async function checkClaimLookupFallbacks() {
  const remaining = await lookupClaim(
    [{ id: "franchise_54f82cfa3e9fa927", brand_name: "Ayam Geprek Juara", slug: "ayam-geprek-juara-c7f572", category: "", min_capital: "" }],
    "?claim=ayam-geprek-juara",
  );
  assert.equal(remaining.length, 0, "old link for the claimed first listing must not select the other listing by name");

  const legacyNoSlug = await lookupClaim(
    [{ id: "legacy-old", brand_name: "Legacy Brand", slug: "", category: "", min_capital: "" }],
    "?claim=legacy-brand",
  );
  assert.equal(legacyNoSlug.length, 1, "name fallback still works for a record without a canonical slug");
  assert.equal(legacyNoSlug[0].id, "legacy-old");

  const apiFallback = await lookupClaim(
    [{ id: "legacy-api-1", franchise_id: "franchise_canonical_1", brand_name: "Api Brand", slug: "api-brand", category: "", min_capital: "" }],
    "?claim_id=franchise_canonical_1",
  );
  assert.equal(apiFallback.length, 1, "API fallback claim_id matches franchise_id as well as id");
  assert.equal(apiFallback[0].id, "legacy-api-1");
  console.log("OK Flow A claim lookup: slug-only fallback and franchise_id match");
}

// A2 draft: URL claim target resolves before draft restore, and only a matching claim draft + step restores.
function makeDraftVm(search: string, storageSeed: Record<string, string>, items: any[]) {
  const store = new Map<string, string>(Object.entries(storageSeed));
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  };
  const makeClassList = () => {
    const set = new Set<string>();
    return { add: (...c: string[]) => c.forEach((x) => set.add(x)), remove: (...c: string[]) => c.forEach((x) => set.delete(x)), contains: (c: string) => set.has(c) };
  };
  const makeField = (name: string, value = "", type = "text", tagName = "INPUT") => ({
    name, value, type, tagName, readOnly: false, disabled: false, checked: false,
    classList: makeClassList(), style: {} as Record<string, string>, dataset: {} as Record<string, string>,
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    closest() { return null; }, focus() {}, scrollIntoView() {}, dispatchEvent() {},
  });
  const fields: Record<string, any> = {
    unclaimed_id: makeField("unclaimed_id", "", "hidden"),
    brand_name: makeField("brand_name", ""),
    company_name: makeField("company_name", ""),
    pic_name: makeField("pic_name", ""),
    email_contact: makeField("email_contact", ""),
    country_code: makeField("country_code", ""),
    whatsapp: makeField("whatsapp", ""),
    nib_number: makeField("nib_number", ""),
    haki_status: makeField("haki_status", ""),
    haki_number: makeField("haki_number", ""),
    declare_authority: makeField("declare_authority", "", "checkbox"),
    declare_truth: makeField("declare_truth", "", "checkbox"),
  };
  const fieldList = Object.values(fields);
  const form: any = {
    noValidate: false, dataset: {}, style: {}, classList: makeClassList(),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    querySelector(selector: string) {
      const m = /(?:input|select)?\[name="([^"]+)"\]/.exec(selector);
      return m ? fields[m[1]] || null : null;
    },
    querySelectorAll(selector: string) {
      if (selector === "input, select, textarea") return fieldList;
      if (selector.includes('input[name="declare_authority"]')) return [];
      const m = /^\[name="([^"]+)"\]$/.exec(selector);
      return m && fields[m[1]] ? [fields[m[1]]] : [];
    },
  };
  const steps: Record<string, any> = {};
  for (let i = 1; i <= 5; i += 1) steps[`step-${i}`] = { style: { display: i === 1 ? "block" : "none" }, classList: makeClassList() };
  const openedTabs: string[] = [];
  const progress: number[] = [];
  const listeners: Record<string, Function> = {};
  const documentObj: any = {
    addEventListener(type: string, cb: Function) { listeners[type] = cb; },
    getElementById(id: string) {
      if (id === "franchiseListingForm") return form;
      if (id === "main_unclaimed_id") return fields.unclaimed_id;
      if (id === "claim-mode-alert") return { style: {} as Record<string, string> };
      if (id === "claiming-brand-display") return { innerText: "" };
      if (steps[id]) return steps[id];
      return null;
    },
    querySelector(selector: string) {
      const m = /input\[name="([^"]+)"\]/.exec(selector);
      return m ? fields[m[1]] || null : null;
    },
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, classList: makeClassList(), appendChild() {}, setAttribute() {}, addEventListener() {}, replaceChildren() {} }),
    body: { appendChild() {} },
  };
  const windowObj: any = {
    location: { search, pathname: "/daftar", hash: "", origin: "https://franchisee.id", href: "" },
    addEventListener() {},
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    openTab: (name: string) => openedTabs.push(name),
    updateProgressBar: (n: number) => progress.push(n),
    scrollToTopForm() {},
    formatRupiah: (v: any) => String(v),
    renderPackageInputs() {},
    FranchiseFetch: { readJson: async (response: any) => response.json() },
  };
  class FakeFormData {
    form: any;
    constructor(f: any) { this.form = f; }
    entries() { return (this.form?.__fields || fieldList).map((f: any) => [f.name, f.value]); }
  }
  const sandbox: any = {
    console, URLSearchParams, localStorage, document: documentObj, window: windowObj,
    fetch: async () => ({ ok: true, json: async () => items }),
    FormData: FakeFormData, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
  };
  for (const script of ["js/form-01-state-helpers.js", "js/form-02-claim-workflow.js", "js/form-03-navigation-steps.js", "js/form-06-submit-validation.js", "js/form-07-init.js"]) {
    runInNewContext(fs.readFileSync(script, "utf8"), sandbox);
  }
  return { FF: windowObj.FranchiseForm, fields, store, steps, openedTabs, progress, listeners, windowObj };
}

async function checkClaimDraftMatchingAndStep() {
  const now = Date.now();
  const brandB = { id: "franchise_b", brand_name: "Brand B", slug: "brand-b", category: "", min_capital: "" };
  const draftA = {
    fields: { brand_name: "Brand A", company_name: "PT Brand A", nib_number: "NIB-A", haki_status: "registered", haki_number: "HAKI-A" },
    saved_at: now, schema_version: 2, page_url: "/daftar?claim=brand-a", claim_brand_id: "franchise_a",
  };
  const mismatch = makeDraftVm("?claim=brand-b", {
    franchisor_form_draft: JSON.stringify(draftA),
    franchise_form_step: "3",
  }, [brandB]);
  await mismatch.listeners["DOMContentLoaded"]();
  assert.equal(mismatch.fields.unclaimed_id.value, "franchise_b");
  assert.equal(mismatch.fields.brand_name.value, "Brand B");
  assert.equal(mismatch.fields.company_name.value, "", "other brand's draft fields must not restore");
  assert.equal(mismatch.fields.nib_number.value, "");
  assert.equal(mismatch.fields.haki_status.value, "");
  assert.equal(mismatch.fields.haki_number.value, "");
  assert.equal(mismatch.store.has("franchise_form_step"), false, "saved step from another draft is cleared");
  assert.equal(mismatch.FF.state.currentStep, 1);

  const draftB = {
    fields: { brand_name: "Brand B", company_name: "PT Brand B", nib_number: "NIB-B", haki_status: "registered", haki_number: "HAKI-B" },
    saved_at: now, schema_version: 2, page_url: "/daftar?claim=brand-b", claim_brand_id: "franchise_b",
  };
  const matching = makeDraftVm("?claim=brand-b", {
    franchisor_form_draft: JSON.stringify(draftB),
    franchise_form_step: "3",
  }, [brandB]);
  await matching.listeners["DOMContentLoaded"]();
  assert.equal(matching.fields.unclaimed_id.value, "franchise_b");
  assert.equal(matching.fields.brand_name.value, "Brand B");
  assert.equal(matching.fields.company_name.value, "PT Brand B");
  assert.equal(matching.fields.nib_number.value, "NIB-B");
  assert.equal(matching.fields.haki_status.value, "registered");
  assert.equal(matching.fields.haki_number.value, "HAKI-B");
  assert.equal(matching.FF.state.currentStep, 3, "matching draft restores its saved step");
  assert.equal(matching.steps["step-3"].style.display, "block");

  // An older draft of the same claim never renames the brand; the listing id wins over a legacy row id.
  const renamed = makeDraftVm("?claim=brand-b", {
    franchisor_form_draft: JSON.stringify({ ...draftB, fields: { ...draftB.fields, brand_name: "Nama Lama", unclaimed_id: "legacy_b" } }),
  }, [{ ...brandB, id: "legacy_b", franchise_id: "franchise_b" }]);
  await renamed.listeners["DOMContentLoaded"]();
  assert.equal(renamed.fields.brand_name.value, "Brand B");
  assert.equal(renamed.fields.unclaimed_id.value, "franchise_b");
  assert.equal(renamed.fields.company_name.value, "PT Brand B");
  console.log("OK Flow A claim draft/step restores only for the resolved URL brand");
}

// A3 sibling: typed whitespace is normalized before it is matched or stored, and the lookup stays indexed.
async function checkBrandMatchWhitespaceAndIndex() {
  // @ts-ignore Plain JavaScript module without declarations.
  const { onRequestGet } = require("../functions/brand-match.js");
  // @ts-ignore Plain JavaScript module without declarations.
  const { handleFranchisorSubmit } = require("../functions/_form-submit-franchisor.js");
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    seedSites(sqlite);
    const applicant = seedUser(sqlite, "applicant", ["franchisor"]);
    sqlite.exec(`
      INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id)
      VALUES ('kopi-ws', 'Kopi Kenangan', 'kopi-kenangan', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-kopi');
      INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
      VALUES ('pub-kopi-ws', 'kopi-ws', 'site_franchisee_id', 'kopi-kenangan', 'published');
    `);
    const captured: Array<{ sql: string; args: any[] }> = [];
    const proxy = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        const originalBind = statement.bind.bind(statement);
        statement.bind = (...args: any[]) => {
          captured.push({ sql, args });
          return originalBind(...args);
        };
        return statement;
      },
    };
    const response = await onRequestGet({
      request: new Request("https://franchisee.id/brand-match?name=" + encodeURIComponent("  Kopi   Kenangan  ")),
      env: { franchise_db: proxy },
    });
    const body = (await response.json()) as any;
    assert.equal(response.status, 200);
    assert.equal(body.matches.length, 1, "/brand-match finds a name typed with extra spaces");
    assert.equal(body.matches[0].brand_name, "Kopi Kenangan");
    assert.equal(body.matches[0].claim_id, "kopi-ws");
    assert.equal(body.matches[0].state, "unclaimed");

    const lookup = captured.find((entry) => /FROM franchises f/.test(entry.sql));
    assert.ok(lookup, "findExistingBrands query was not captured");
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${lookup.sql}`).all(...lookup.args) as any[];
    const details = plan.map((row) => String(row.detail)).join(" | ");
    assert.match(details, /USING INDEX idx_franchises_brand_match/, `brand-match lookup must use index: ${details}`);
    assert.ok(!/SCAN (f|franchises)\b/.test(details), `brand-match lookup must not scan the whole table: ${details}`);

    const VERSION = "id-2026-12-26-v1";
    const fresh = {
      form_type: "FRANCHISOR",
      brand_name: "Kopi Kenangan",
      company_name: "PT Kopi Baru",
      pic_name: "PIC Baru",
      email_contact: "baru@example.test",
      whatsapp: "081299990001",
      country_code: "+62",
      category: "Makanan & Minuman",
      year_established: 2020,
      haki_status: "registered",
      haki_number: "IDM0001",
      min_capital: "1.000.000",
      total_investment_value: "10.000.000",
      pkg_name_1: "Paket Standard",
      pkg_price_1: "10.000.000",
      short_desc: "Deskripsi singkat",
      full_desc: "Deskripsi lengkap kedai kopi.",
      logo_url: "https://example.test/logo.png",
      declare_authority: true,
      declare_truth: true,
      wording_version: VERSION,
    };
    const duplicate = await json(await handleFranchisorSubmit(db as never, fresh, false, applicant as never));
    assert.equal(duplicate.code, 409, `registration duplicate guard must see the stored name: ${JSON.stringify(duplicate)}`);
    assert.equal(duplicate.body.error, "BRAND_ALREADY_LISTED");

    const added = await json(await handleFranchisorSubmit(db as never, {
      ...fresh, brand_name: "  Teh   Baru  ",
    }, false, applicant as never));
    assert.equal(added.code, 200, JSON.stringify(added));
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Teh Baru'").get().n, 1, "the stored name is normalized");
  } finally {
    sqlite.close();
  }
  console.log("OK Flow A brand-match/registration normalize typed whitespace and use the expression index");
}

// A3: stored brand names with extra whitespace can still be claimed from their public page.
async function checkClaimSourceWhitespace() {
  // @ts-ignore Plain JavaScript module without declarations.
  const { handleFranchisorSubmit } = require("../functions/_form-submit-franchisor.js");
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    seedSites(sqlite);
    const applicant = seedUser(sqlite, "applicant", ["franchisor"]);
    sqlite
      .prepare(
        `INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id)
         VALUES ('f-ws', 'Kopi  Kenangan', 'kopi-kenangan', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-ws')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
         VALUES ('pub-ws', 'f-ws', 'site_franchisee_id', 'kopi-kenangan', 'published')`,
      )
      .run();
    const item = buildUnclaimedItems([
      {
        id: "f-ws",
        brand_name: "Kopi  Kenangan",
        category: "Makanan & Minuman",
        status: "unclaimed",
        verification_tier: "unclaimed",
        min_investment_idr: 1000,
        package_min_capital_idr: null,
        slug: "kopi-kenangan",
      } as any,
    ])[0];
    assert.equal(item.brand_name, "Kopi Kenangan");
    const base = {
      form_type: "claim",
      unclaimed_id: "f-ws",
      brand_name: item.brand_name,
      email_contact: "owner@example.test",
      whatsapp: "08123456789",
      company_name: "PT Kopi",
      pic_name: "Person",
    };
    const normalized = await json(await handleFranchisorSubmit(db as never, base, true, applicant as never));
    assert.equal(normalized.code, 200);
    assert.equal(normalized.body.status, "pending", "normalized public brand name must match the stored double-space name");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE franchise_id = 'f-ws' AND status = 'pending'").get().n, 1);
  } finally {
    sqlite.close();
  }
  console.log("OK Flow A whitespace stored brand name is claimable");
}

// Happy path: claim -> approve -> public build and owner profile show the listing as theirs.
async function checkHappyPathAndPublish() {
  // @ts-ignore Plain JavaScript module without declarations.
  const { handleFranchisorSubmit } = require("../functions/_form-submit-franchisor.js");
  // @ts-ignore Plain JavaScript module without declarations.
  const { handleReviewClaim } = require("../functions/_dashboard-actions.js");
  // @ts-ignore Plain JavaScript module without declarations.
  const { getPendingClaims } = require("../functions/_dashboard-queries.js");
  // @ts-ignore Plain JavaScript module without declarations.
  const { loadReviewDetail } = require("../functions/_dashboard-review-detail.js");
  // @ts-ignore Plain JavaScript module without declarations.
  const { loadProfileData } = require("../functions/_profile-read-model.js");

  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    seedSites(sqlite);
    const admin = seedUser(sqlite, "reviewer", ["admin"]);
    const applicant = seedUser(sqlite, "applicant", ["franchisor"]);
    sqlite
      .prepare(
        `INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id)
         VALUES ('listing-2', 'Sample Brand', 'sample-brand', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-2')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, canonical_url, publication_status, is_primary)
         VALUES ('pub-2', 'listing-2', 'site_franchisee_id', 'sample-brand', 'https://franchisee.id/peluang-usaha/sample-brand', 'published', 1)`,
      )
      .run();
    const data = {
      form_type: "claim",
      unclaimed_id: "listing-2",
      brand_name: "Sample Brand",
      email_contact: "owner@example.test",
      whatsapp: "08123456789",
      company_name: "PT Sample",
      pic_name: "Claimant Person",
    };
    const submitted = await json(await handleFranchisorSubmit(db as never, data, true, applicant as never));
    assert.equal(submitted.body.status, "pending");
    const replay = await json(await handleFranchisorSubmit(db as never, data, true, applicant as never));
    assert.equal(replay.body.replayed, true);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims").get().n, 1);

    const queue = await getPendingClaims(db as never);
    const summary = queue.pending[0];
    const detail = (await loadReviewDetail(db as never, { kind: "claim", id: summary.id, version: summary.version })).detail;
    const approved = await json(
      await handleReviewClaim(db as never, admin as never, {
        claim_id: submitted.body.claim_id,
        decision: "approve",
        notes: "Verified independent channel",
        expected_version: detail.version,
      }),
    );
    assert.equal(approved.body.status, "approved");
    const row = sqlite.prepare("SELECT owner_user_id, status, verification_tier, source_sheet FROM franchises WHERE id = 'listing-2'").get() as any;
    assert.equal(row.owner_user_id, "applicant");
    assert.equal(row.status, "free");
    assert.equal(row.verification_tier, "free");
    assert.equal(row.source_sheet, "FRANCHISOR");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = 'listing-2' AND reason = 'dashboard_claim_approved'").get().n, 1);

    const built = sqlite.prepare(BUILD_SQL).all() as any[];
    const builtRow = built.find((item) => item.id === "listing-2");
    assert.ok(builtRow, "claimed listing must still be in the public build");
    assert.equal(builtRow.company_name, "PT Sample");
    assert.equal(builtRow.pic_name, "Claimant Person");
    assert.equal(builtRow.email_contact, "owner@example.test");
    const template = fs.readFileSync("templates/detail-franchise-tpl.html", "utf8");
    const detailHtml = renderDetailPage(builtRow, template);
    assert.ok(!detailHtml.includes('id="claim-sticky-bar"'));
    assert.ok(detailHtml.includes("owner@example.test"));

    const profile = await loadProfileData(db as never, {
      id: "applicant",
      primary_email: "applicant@example.invalid",
      display_name: "applicant",
      status: "active",
      roles: [{ role: "franchisor" }],
    } as never);
    const owned = profile.owned_franchises.find((item: any) => item.id === "listing-2");
    assert.ok(owned);
    assert.equal(owned.can_edit, true);
    assert.equal(profile.completion.franchisor, true);
    console.log("OK Flow A happy path claim -> approve -> public build + owner profile");
  } finally {
    sqlite.close();
  }
}

// Ownership guards, double submit and the browser form contract.
async function checkOwnershipGuardsAndDoubleSubmit() {
  // @ts-ignore Plain JavaScript module without declarations.
  const { handleFranchisorSubmit } = require("../functions/_form-submit-franchisor.js");
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    seedSites(sqlite);
    const applicant = seedUser(sqlite, "applicant", ["franchisor"]);
    const rival = seedUser(sqlite, "rival", ["franchisor"]);
    sqlite.exec(`
      INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, owner_user_id)
      VALUES ('owned', 'Owned Brand', 'owned-brand', 'free', 'free', 'FRANCHISOR', 'rival');
      INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
      VALUES ('pub-owned', 'owned', 'site_franchisee_id', 'owned-brand', 'published');
      INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id)
      VALUES ('pending-listing', 'Pending Brand', 'pending-brand', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-pending'),
             ('double-listing', 'Double Brand', 'double-brand', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-double');
      INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
      VALUES ('pub-pending', 'pending-listing', 'site_franchisee_id', 'pending-brand', 'published'),
             ('pub-double', 'double-listing', 'site_franchisee_id', 'double-brand', 'published');
    `);
    const base = { form_type: "claim", email_contact: "x@example.test", whatsapp: "08123456789", company_name: "PT X", pic_name: "X" };
    const ownedAttempt = await json(await handleFranchisorSubmit(db as never, { ...base, unclaimed_id: "owned", brand_name: "Owned Brand" }, true, applicant as never));
    assert.equal(ownedAttempt.code, 409);
    assert.equal(ownedAttempt.body.error, "CLAIM_NOT_AVAILABLE");

    const rivalSubmit = await json(await handleFranchisorSubmit(db as never, { ...base, unclaimed_id: "pending-listing", brand_name: "Pending Brand" }, true, rival as never));
    assert.equal(rivalSubmit.body.status, "pending");
    const second = await json(await handleFranchisorSubmit(db as never, { ...base, unclaimed_id: "pending-listing", brand_name: "Pending Brand" }, true, applicant as never));
    assert.equal(second.code, 409);
    assert.equal(second.body.error, "CLAIM_PENDING");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant'").get().n, 0);

    const doubleData = { ...base, unclaimed_id: "double-listing", brand_name: "Double Brand" };
    const [first, secondDouble] = await Promise.all([
      handleFranchisorSubmit(db as never, doubleData, true, applicant as never).then(json),
      handleFranchisorSubmit(db as never, doubleData, true, applicant as never).then(json),
    ]);
    assert.equal(first.body.status, "pending");
    assert.equal(secondDouble.body.status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE franchise_id = 'double-listing'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant'").get().n, 1);

    console.log("OK Flow A ownership guards and double submit");
  } finally {
    sqlite.close();
  }
}

// Route boundary: signed out, wrong role, franchisor claim through /form-submit.
async function checkRouteBoundary() {
  const authPath = require.resolve("../functions/_clerk-auth.js");
  const realAuth = require(authPath);
  let routeActor: any = null;
  const fakeRequireD1User = async (_request: any, _env: any, _db: any, options: any = {}) => {
    if (!routeActor) throw new realAuth.AuthError("Silakan login terlebih dahulu.", 401, "AUTH_REQUIRED");
    const roles = new Set((routeActor.roles || []).map((role: any) => role.role));
    if (options.requiredRole && !roles.has(options.requiredRole) && !roles.has("admin")) {
      throw new realAuth.AuthError("Akun Anda tidak memiliki izin untuk aksi ini.", 403, "ROLE_FORBIDDEN");
    }
    return routeActor;
  };
  require.cache[authPath]!.exports = { ...realAuth, requireD1User: fakeRequireD1User, requireD1UserFast: fakeRequireD1User };
  const { onRequestPost } = require("../functions/form-submit.js");

  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  try {
    seedSites(sqlite);
    sqlite
      .prepare(
        `INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id)
         VALUES ('listing-3', 'Route Brand', 'route-brand', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-3')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status)
         VALUES ('pub-3', 'listing-3', 'site_franchisee_id', 'route-brand', 'published')`,
      )
      .run();
    const applicant = seedUser(sqlite, "applicant", ["franchisor"]);
    const franchisee = seedUser(sqlite, "franchisee_only", ["franchisee"]);
    const payload = {
      form_type: "claim",
      unclaimed_id: "listing-3",
      brand_name: "Route Brand",
      email_contact: "route@example.test",
      whatsapp: "08129876543",
      company_name: "PT Route",
      pic_name: "Route Person",
    };
    const post = () =>
      onRequestPost({
        request: new Request("https://local.invalid/form-submit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }),
        env: { franchise_db: db },
      });

    routeActor = null;
    assert.equal((await post()).status, 401);
    routeActor = franchisee;
    assert.equal((await post()).status, 403);
    routeActor = applicant;
    const allowed = await post();
    const allowedBody = (await allowed.json()) as any;
    assert.equal(allowed.status, 200);
    assert.equal(allowedBody.status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM franchise_claims WHERE franchise_id = 'listing-3' AND status = 'pending'").get().n, 1);
    console.log("OK Flow A route boundary signed out 401, franchisee 403, franchisor claim accepted");
  } finally {
    sqlite.close();
    require.cache[authPath]!.exports = realAuth;
  }
}

async function main() {
  await checkDuplicateBrandClaimLink();
  await checkUrlClaimBeatsSavedState();
  await checkClaimLookupFallbacks();
  await checkClaimDraftMatchingAndStep();
  await checkBrandMatchWhitespaceAndIndex();
  await checkClaimSourceWhitespace();
  await checkHappyPathAndPublish();
  await checkOwnershipGuardsAndDoubleSubmit();
  await checkRouteBoundary();
  console.log("claim flow checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
