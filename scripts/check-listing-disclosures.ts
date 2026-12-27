import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { z } from "zod";
import { BUILD_SQL, validateD1HttpPayload, validateRowsForBuild } from "./d1-build-core";
import { D1FranchiseRowSchema } from "../src/lib/shared-schemas";
import { renderDetailPage as renderAstroDetail, renderListingPage as renderAstroListing, renderCategoryLandingPage, getCategoryRouteEntries } from "../src/lib/franchise-static";
import { buildListingHtml, renderDetailPage as renderBridgeDetail } from "./d1-page-renderer";
import { renderComparisonPage, renderBuyerToolsPage } from "../src/lib/franchise-buyer-tools";
import { createRealSchemaDb, makeD1, detailRow, sha256Hex } from "./part2a-helpers";

const req = createRequire(__filename);
const { onRequestGet } = req("../functions/get-franchises.js") as {
  onRequestGet: (ctx: unknown) => Promise<Response>;
};

const MARKERS = ["SECRET_HAKI_MARK", "SECRET_NIB_MARK", "SECRET_EVIDENCE_MARK", "SECRET_NOTICE_MARK", "SECRET_REPORT_MARK", "SECRET_ADDR_MARK"];

function textOf(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,:])/g, "$1")
    .trim();
}

function insertListing(db: any, opts: {
  id: string; slug: string; brand: string; owner?: string | null; profileId?: string | null;
  status: string; tier: string; source: string; declared?: boolean; stpw?: string | null;
  short?: string; full?: string; premium?: boolean;
}) {
  db.prepare(
    `INSERT INTO franchises (id, owner_user_id, franchisor_profile_id, brand_name, slug, category, status, verification_tier, source_sheet, source_site_id, short_desc, full_desc, total_investment_idr, min_investment_idr, logo_url, raw_payload)
     VALUES (?, ?, ?, ?, ?, 'Makanan & Minuman', ?, ?, ?, 'site_franchisee_id', ?, ?, 10000000, 10000000, 'https://example.test/logo.png', ?)`,
  ).run(
    opts.id, opts.owner ?? null, opts.profileId ?? null, opts.brand, opts.slug, opts.status, opts.tier, opts.source,
    opts.short ?? "Deskripsi singkat.", opts.full ?? "Deskripsi lengkap usaha.", `{"private":"SECRET_EVIDENCE_MARK"}`,
  );
  db.prepare(
    `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, canonical_url, publication_status, is_primary, first_published_at)
     VALUES (?, ?, 'site_franchisee_id', ?, ?, 'published', 1, '2026-12-26 10:00:00')`,
  ).run(`pub-${opts.id}`, opts.id, opts.slug, `https://franchisee.id/peluang-usaha/${opts.slug}`);
  if (opts.declared) {
    const attemptId = `attempt-${opts.id}`;
    db.prepare(
      `INSERT INTO franchisor_submission_attempts (id, user_id, profile_id, franchise_id, public_id, kind, evidence_text, payload_json, fingerprint, status)
       VALUES (?, ?, ?, ?, ?, 'brand', ?, ?, ?, 'approved')`,
    ).run(attemptId, opts.owner, opts.profileId ?? null, opts.id, `PUB${opts.id}`, "SECRET_EVIDENCE_MARK", `{"private":"SECRET_EVIDENCE_MARK"}`, sha256Hex(opts.id));
    db.prepare(
      `INSERT INTO listing_declarations (attempt_id, franchise_id, site_id, user_id, authority, truth, wording_version, stpw_number)
       VALUES (?, ?, 'site_franchisee_id', ?, 1, 1, 'id-2026-12-26-v1', ?)`,
    ).run(attemptId, opts.id, opts.owner, opts.stpw ?? null);
  }
}

function brandSchemaOf(html: string) {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  for (const block of blocks) {
    try {
      const parsed = JSON.parse(block);
      if (parsed && parsed["@type"] === "Brand") return parsed;
    } catch {
      // ignore unrelated JSON-LD
    }
  }
  return null;
}

async function main() {
  const sqlite = createRealSchemaDb();
  try {
    const owner = "owner-1";
    sqlite.prepare("INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES (?, 'clerk-owner', 'owner@example.invalid', 'Owner', 'active')").run(owner);
    sqlite.prepare("INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('admin-1', 'clerk-admin', 'admin@example.invalid', 'Admin', 'active')").run();
    sqlite.prepare(
      `INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, whatsapp, nib_number, haki_status, haki_number)
       VALUES ('profile-1', ?, 'PT Uji', 'PIC Uji', 'uji@example.test', '628123456789', 'SECRET_NIB_MARK', 'registered', 'SECRET_HAKI_MARK')`,
    ).run(owner);
    // Another profile with a shared profile across two brands is tested by reusing profile-1.
    insertListing(sqlite, { id: "f-unclaimed", slug: "unclaimed-brand", brand: "Unclaimed Brand", status: "unclaimed", tier: "unclaimed", source: "UNCLAIMED" });
    insertListing(sqlite, { id: "f-old", slug: "older-owned", brand: "Older Owned", owner, profileId: "profile-1", status: "free", tier: "verified", source: "FRANCHISOR" });
    insertListing(sqlite, { id: "f-claim", slug: "approved-claim", brand: "Approved Claim", owner, profileId: "profile-1", status: "free", tier: "free", source: "FRANCHISOR" });
    sqlite.prepare("INSERT INTO franchise_claims (id, franchise_id, claimant_user_id, franchisor_profile_id, source_site_id, status, reviewed_by_user_id, reviewed_at) VALUES ('claim-1', 'f-claim', ?, 'profile-1', 'site_franchisee_id', 'approved', 'admin-1', CURRENT_TIMESTAMP)").run(owner);
    insertListing(sqlite, { id: "f-stpw", slug: "kopi-stpw", brand: "Kopi STPW", owner, profileId: "profile-1", status: "free", tier: "free", source: "FRANCHISOR", declared: true, stpw: "001/ABC/2026" });
    insertListing(sqlite, { id: "f-nostpw", slug: "kopi-tanpa", brand: "Kopi Tanpa", owner, profileId: "profile-1", status: "free", tier: "free", source: "FRANCHISOR", declared: true, stpw: null });
    insertListing(sqlite, { id: "f-premium", slug: "kopi-premium", brand: "Kopi Premium", owner, profileId: "profile-1", status: "premium", tier: "premium", source: "FRANCHISOR", declared: true, stpw: null });
    insertListing(sqlite, { id: "f-markup", slug: "kopi-markup", brand: "Kopi <b>Markup</b>", owner, profileId: "profile-1", status: "free", tier: "free", source: "FRANCHISOR", declared: true, stpw: null, short: "Deskripsi <script>alert(1)</script> kopi", full: "Deskripsi <script>alert(1)</script> lengkap" });

    // Build input rows via the real BUILD_SQL query.
    const rawRows = sqlite.prepare(BUILD_SQL).all();
    const rows = validateRowsForBuild(z.array(D1FranchiseRowSchema).parse(rawRows));
    assert.equal(rows.length, 7);

    // HTTP envelope validator accepts the real shape.
    const envelope = { success: true, result: [{ success: true, meta: { changes: 0, rows_read: rawRows.length }, results: rawRows }] };
    const parsedEnvelope = validateD1HttpPayload(envelope, { status: 200, ok: true, redirected: false });
    assert.equal(parsedEnvelope.length, 7);

    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    const rowFor = (slug: string) => {
      const row = bySlug.get(slug);
      assert(row, `build row exists for ${slug}`);
      return row;
    };
    assert.equal(rowFor("kopi-stpw").listing_declared, 1);
    assert.equal(rowFor("kopi-stpw").stpw_number, "001/ABC/2026");
    assert.equal(rowFor("kopi-tanpa").stpw_number, null);
    assert.equal(rowFor("older-owned").listing_declared, 0, "older owned listing without declaration stays legacy");
    assert.equal(rowFor("approved-claim").listing_declared, 0, "claim approval never creates declaration evidence");

    const templates = {
      detail: readFileSync("templates/detail-franchise-tpl.html", "utf8"),
      listing: readFileSync("templates/peluang-usaha-tpl.html", "utf8"),
    };
    const listed = rows.filter((row) => row.source_sheet !== "UNCLAIMED");

    for (const row of rows.filter((item) => item.slug !== "kopi-markup")) {
      const astroDetail = renderAstroDetail(row);
      const bridgeDetail = renderBridgeDetail(row, templates.detail);
      const disclosureExpected = row.listing_declared === 1 ? "Dinyatakan oleh franchisor" : "Belum diverifikasi";
      for (const [label, html] of [["astro-detail", astroDetail], ["bridge-detail", bridgeDetail]] as const) {
        const text = textOf(html);
        assert(text.includes(`Informasi usaha: ${disclosureExpected}`), `${label} ${row.slug} declares information correctly`);
        for (const item of ["Kepemilikan merek", "Masa berlaku merek", "Modal dan investasi", "Omzet dan laba"]) {
          assert(text.includes(`${item}: Belum diverifikasi`), `${label} ${row.slug} keeps ${item} unverified`);
        }
        assert(html.includes('href="/peraturan-waralaba/#yang-kami-periksa"'), `${label} links items to #yang-kami-periksa`);
        const itemRows = [...html.matchAll(/<li class="listing-disclosure-item">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
        assert.equal(itemRows.length, 5, `${label} renders five item rows`);
        for (const rowHtml of itemRows) {
          assert(rowHtml.includes('href="/peraturan-waralaba/#yang-kami-periksa"'), `${label} every disclosure row links to #yang-kami-periksa`);
        }
        assert(itemRows[1].includes('href="/peraturan-waralaba/#data-merek"'), `${label} ownership row links to #data-merek as well`);
        assert(html.includes('href="/peraturan-waralaba/#data-merek"'), `${label} links ownership to #data-merek`);
        assert(html.includes('href="/peraturan-waralaba/#waralaba-dan-stpw"'), `${label} links STPW to #waralaba-dan-stpw`);
        assert(html.includes("Premium · penempatan berbayar") === (row.verification_tier === "premium"), `${label} shows premium only as placement`);
        assert(!/Brand terverifikasi|Terverifikasi langsung|Profil resmi terverifikasi/i.test(html), `${label} has no blanket verification label`);
        for (const marker of MARKERS) assert(!html.includes(marker), `${label} leaks private marker ${marker}`);
      }
      if (row.stpw_number) {
        assert(textOf(astroDetail).includes(`Waralaba · Nomor STPW ${row.stpw_number} · Dinyatakan oleh franchisor, belum diverifikasi.`), "declared STPW sentence exact");
        assert((astroDetail.match(/<title>[^<]*Waralaba /) || []).length >= 1 || astroDetail.includes("Waralaba " + row.brand_name), "waralaba type in title metadata");
        assert.equal(brandSchemaOf(astroDetail)?.category, "Waralaba", "JSON-LD category uses Waralaba with STPW");
      } else {
        assert(textOf(astroDetail).includes("Kemitraan / peluang usaha · Nomor STPW belum dicantumkan."), "non-STPW offer sentence exact");
        assert.equal(brandSchemaOf(astroDetail)?.category, "Kemitraan / peluang usaha", "JSON-LD category uses Kemitraan / peluang usaha without STPW");
        assert(astroDetail.includes("Kemitraan / peluang usaha " + row.brand_name) || astroDetail.includes("Kemitraan / peluang usaha Kopi"), "non-STPW type in title metadata");
      }
    }

    // Cards and filtered routes.
    const astroListing = renderAstroListing(listed);
    const bridgeListing = buildListingHtml(listed, templates.listing);
    for (const [label, html] of [["astro-listing", astroListing], ["bridge-listing", bridgeListing]] as const) {
      assert(html.includes("listing-disclosure-compact"), `${label} carries compact card disclosure`);
      assert(html.includes("Kopi STPW"), `${label} contains STPW card`);
      assert(html.includes("Premium · penempatan berbayar"), `${label} shows premium placement label`);
      assert(!html.includes('value="verified"'), `${label} removed the verification filter`);
      assert(!html.includes("Terverifikasi"), `${label} has no verified label`);
      assert(textOf(html).includes("Minta STPW dan prospektus setidaknya 14 hari kalender sebelum Anda menandatangani perjanjian."), `${label} shows buyer tip`);
      assert(html.includes('href="/laporkan/?slug=kopi-stpw"'), `${label} card carries report link`);
      for (const marker of MARKERS) assert(!html.includes(marker), `${label} leaks private marker ${marker}`);
    }
    const categoryEntry = getCategoryRouteEntries(listed)[0];
    const categoryHtml = renderCategoryLandingPage(categoryEntry, listed);
    assert(categoryHtml.includes("listing-disclosure"), "category route uses the same disclosure output");
    assert(categoryHtml.includes('href="/laporkan/?slug=kopi-stpw"'), "category route carries report links");

    // Comparison and buyer tools data + actual renderer (F7).
    const compareHtml = renderComparisonPage(listed);
    assert(compareHtml.includes("Waralaba · Nomor STPW 001/ABC/2026 · Dinyatakan oleh franchisor, belum diverifikasi."), "comparison data carries STPW type sentence");
    assert(compareHtml.includes("Kemitraan / peluang usaha · Nomor STPW belum dicantumkan."), "comparison data carries non-STPW type sentence");
    assert(!compareHtml.includes("Terverifikasi"), "comparison has no verification label");
    const jsonMatch = compareHtml.match(/<script type="application\/json" id="franchise-compare-data">([\s\S]*?)<\/script>/);
    assert(jsonMatch, "comparison serialized JSON exists");
    const compareRows = JSON.parse(jsonMatch[1]) as Array<Record<string, any>>;
    const cmpStpw = compareRows.find((r) => r.slug === "kopi-stpw");
    const cmpLegacy = compareRows.find((r) => r.slug === "older-owned");
    assert(cmpStpw && cmpLegacy);
    const tableWrap = { innerHTML: "", addEventListener() {} };
    const cmpDoc = {
      getElementById: (id: string) => id === "franchise-compare-data" ? { textContent: JSON.stringify([cmpStpw, cmpLegacy]) } : null,
      querySelector: (sel: string) => {
        if (sel === "[data-compare-select]") return { value: "" };
        if (sel === "[data-compare-add]") return { addEventListener() {} };
        if (sel === "[data-compare-table]") return tableWrap;
        if (sel === "[data-compare-empty]") return { hidden: false };
        return null;
      },
    };
    const cmpWin: Record<string, any> = {
      document: cmpDoc,
      URLSearchParams,
      location: { search: `?ids=${cmpStpw.id},${cmpLegacy.id}` },
      localStorage: { getItem: () => null, setItem() {} },
    };
    cmpWin.window = cmpWin;
    runInNewContext(readFileSync("js/franchise-compare.js", "utf8"), cmpWin);
    assert(!tableWrap.innerHTML.includes("\uFFFD"), "comparison HTML has no corrupted UTF-8 chars");
    assert(tableWrap.innerHTML.includes('href="/peraturan-waralaba/#waralaba-dan-stpw"'), "comparison offer sentence links to #waralaba-dan-stpw");
    const cmpText = textOf(tableWrap.innerHTML);
    assert(cmpText.includes("Modal dan investasi — Belum diverifikasi"), "comparison shows unverified capital label");
    assert(cmpText.includes("Omzet dan laba — Belum diverifikasi"), "comparison shows unverified revenue/profit label");
    assert(cmpText.includes("Informasi usaha — Dinyatakan oleh franchisor"), "declared column keeps declared label");
    assert(cmpText.includes("Informasi usaha — Belum diverifikasi"), "legacy column keeps unverified label");
    const toolsHtml = renderBuyerToolsPage(listed);
    assert(toolsHtml.includes("Kemitraan / peluang usaha · Nomor STPW belum dicantumkan."), "buyer tools data uses the same classification");
    for (const marker of MARKERS) assert(!compareHtml.includes(marker) && !toolsHtml.includes(marker));

    // F8: no-STPW display rule applies to support, location, outlet, cost notes and package copy in tabs/summary/comparison.
    const rawWaralabaNoStpw = D1FranchiseRowSchema.parse(detailRow({
      id: "f-legacy-waralaba",
      slug: "legacy-waralaba",
      brand_name: "Kopi Netral",
      stpw_number: null,
      listing_declared: 0,
      support_system: "Paket waralaba resmi",
      location_requirement: "Ruko waralaba strategis",
      outlets_location: "10 gerai waralaba",
      additional_cost_notes: "Biaya waralaba tahunan",
      outlet_type: "Booth waralaba",
    }));
    const neutralHtml = renderAstroDetail(rawWaralabaNoStpw);
    const neutralText = textOf(neutralHtml);
    assert(!neutralText.includes("Paket waralaba resmi"), "support_system scrubbed without STPW");
    assert(!neutralText.includes("Ruko waralaba strategis"), "location_requirement scrubbed without STPW");
    assert(!neutralText.includes("10 gerai waralaba"), "outlets_location scrubbed without STPW");
    assert(!neutralText.includes("Biaya waralaba tahunan"), "additional_cost_notes scrubbed without STPW");
    assert(!neutralText.includes("Booth waralaba"), "outlet_type scrubbed without STPW");
    assert(neutralText.includes("Hubungi pengelola untuk keterangan lebih lanjut."));
    const rawWaralabaWithStpw = D1FranchiseRowSchema.parse(detailRow({
      id: "f-stpw-waralaba",
      slug: "stpw-waralaba",
      brand_name: "Kopi Resmi",
      stpw_number: "009/STPW/2026",
      listing_declared: 1,
      support_system: "Paket waralaba resmi",
      location_requirement: "Ruko waralaba strategis",
      outlets_location: "10 gerai waralaba",
      additional_cost_notes: "Biaya waralaba tahunan",
      outlet_type: "Booth waralaba",
    }));
    const stpwText = textOf(renderAstroDetail(rawWaralabaWithStpw));
    assert(stpwText.includes("Paket waralaba resmi"), "STPW listing keeps declared copy");
    assert(stpwText.includes("009/STPW/2026"));

    // Markup stays inert.
    const markupRow = rowFor("kopi-markup");
    const markupDetail = renderAstroDetail(markupRow);
    const markupListing = renderAstroListing([markupRow]);
    assert(!markupDetail.includes("<script>alert(1)</script>"), "markup in description stays inert on detail");
    assert(!markupListing.includes("<script>alert(1)</script>"), "markup in description stays inert on card");
    assert(markupDetail.includes("&lt;b&gt;Markup&lt;/b&gt;") || markupDetail.includes("&lt;b&gt;"), "markup in brand stays escaped");

    // Public API: explicit statuses, FALSE is_verified, no private markers, no-store.
    const sqliteD1 = makeD1(sqlite);
    const response = await onRequestGet({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: sqliteD1 } } as never);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json() as Record<string, any>;
    const apiRows = body.data as Array<Record<string, any>>;
    assert.equal(apiRows.length, 6);
    for (const item of apiRows) {
      assert.equal(item.is_verified, "FALSE", "API never maps placement to verification");
      assert.equal(typeof item.disclosure, "object");
      assert(item.disclosure.items.length === 5);
      assert.equal(item.disclosure.items.find((entry: any) => entry.key === "kepemilikan_merek").status, "unverified");
      assert(!("haki_number" in item) && !("nib_number" in item) && !("raw_payload" in item));
    }
    const apiRowFor = (slug: string) => {
      const row = apiRows.find((item) => item.slug === slug);
      assert(row, `API row exists for ${slug}`);
      return row;
    };
    const apiStpw = apiRowFor("kopi-stpw");
    assert.equal(apiStpw.stpw_number, "001/ABC/2026");
    assert.equal(apiStpw.disclosure.offer_sentence, "Waralaba · Nomor STPW 001/ABC/2026 · Dinyatakan oleh franchisor, belum diverifikasi.");
    assert.equal(apiStpw.disclosure.items[0].status_label, "Dinyatakan oleh franchisor");
    const apiNoStpw = apiRowFor("kopi-tanpa");
    assert.equal(apiNoStpw.disclosure.items[0].status_label, "Dinyatakan oleh franchisor");
    assert.equal(apiNoStpw.disclosure.offer_sentence, "Kemitraan / peluang usaha · Nomor STPW belum dicantumkan.");
    const apiLegacy = apiRowFor("older-owned");
    assert.equal(apiLegacy.disclosure.items.every((entry: any) => entry.status_label === "Belum diverifikasi"), true);
    const apiText = JSON.stringify(body);
    for (const marker of ["SECRET_HAKI_MARK", "SECRET_NIB_MARK", "SECRET_EVIDENCE_MARK", "SECRET_NOTICE_MARK", "SECRET_REPORT_MARK", "SECRET_ADDR_MARK"]) {
      assert(!apiText.includes(marker), `API leaks private marker ${marker}`);
    }

    const claimSearch = await onRequestGet({ request: new Request("https://franchisee.id/get-franchises?tab=UNCLAIMED&purpose=claim-search&source=d1"), env: { franchise_db: sqliteD1 } } as never);
    const claimBody = await claimSearch.json() as Record<string, any>;
    assert(claimBody.data.some((item: any) => item.slug === "unclaimed-brand"));
    assert(claimBody.data.every((item: any) => item.disclosure && item.is_verified === "FALSE"));
    assert(!JSON.stringify(claimBody).includes("SECRET_"));

    // Round 11: compact 00 international access prefix must not supply digit variety for display filtering on legacy listings
    const legacyDb = createRealSchemaDb();
    try {
      insertListing(legacyDb, { id: "r11", slug: "kopi-uji", brand: "Kopi Uji", status: "free", tier: "free", source: "FRANCHISOR" });
      const extractContactHrefs = (html: string) => [...new Set(Array.from(html.matchAll(/href="((?:https:\/\/wa\.me\/|tel:)[^"]+)"/g), (m) => m[1]))].sort();
      const displayCases = [
        { phone: "006565655656", astro: [], bridge: [] },
        { phone: "00919191919191", astro: [], bridge: [] },
        { phone: "6565655656", astro: [], bridge: [] },
        { phone: "+65 6565 5656", astro: [], bridge: [] },
        { phone: "0065 6565 5656", astro: [], bridge: [] },
        { phone: "006565655756", astro: ["https://wa.me/6565655756", "tel:+6565655756"], bridge: ["https://wa.me/6565655756"] },
      ];
      for (const tc of displayCases) {
        legacyDb.prepare("UPDATE franchises SET phone = ? WHERE id = 'r11'").run(tc.phone);
        const buildRow = legacyDb.prepare(BUILD_SQL).get();
        assert(buildRow, `r11 build row exists for ${tc.phone}`);
        const parsed = D1FranchiseRowSchema.parse(buildRow);
        assert.equal(parsed.listing_declared, 0, `r11 ${tc.phone}: must stay undeclared`);
        assert.equal(parsed.whatsapp ?? null, null, `r11 ${tc.phone}: whatsapp must stay null`);
        assert.equal(parsed.phone, tc.phone, `r11 ${tc.phone}: exact phone`);
        assert.deepEqual(extractContactHrefs(renderAstroDetail(parsed)), tc.astro, `r11 astro hrefs for ${tc.phone}`);
        assert.deepEqual(extractContactHrefs(renderBridgeDetail(parsed, templates.detail)), tc.bridge, `r11 bridge hrefs for ${tc.phone}`);
      }
      assert.equal(legacyDb.prepare("PRAGMA foreign_key_check").all().length, 0);
    } finally {
      legacyDb.close();
    }

    console.log("listing disclosure, STPW typing, API labels, private markers and markup checks passed");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
