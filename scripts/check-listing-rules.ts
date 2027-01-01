import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { RULES_ANCHORS, RULES_COPY, RULES_SOURCE_URL, BUYER_TIP } from "../src/lib/listing-rules.js";
import { renderDetailPage, renderListingPage } from "../src/lib/franchise-static";
import { detailRow } from "./part2a-helpers";

const ANCHORS = [...RULES_ANCHORS];

function hrefsOf(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
}

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").replace(/\s+([.,])/g, "$1").trim();
}

function checkRulesLinks(html: string, label: string) {
  const rulesLinks = hrefsOf(html).filter((href) => href.startsWith("/peraturan-waralaba/"));
  assert(rulesLinks.length > 0, `${label} must link to /peraturan-waralaba/`);
  for (const href of rulesLinks) {
    const fragment = href.split("#")[1] || "";
    assert(ANCHORS.includes(fragment), `${label} links to unknown rules anchor: ${href}`);
    assert(href.startsWith("/peraturan-waralaba/#"), `${label} must use the full prefix for fragment links: ${href}`);
  }
}

function main() {
  // --- /peraturan-waralaba/ page copy and ids ---
  const rulesHtml = readFileSync("peraturan-waralaba/index.html", "utf8");
  for (const anchor of ANCHORS) {
    const count = (rulesHtml.match(new RegExp(`id="${anchor}"`, "g")) || []).length;
    assert.equal(count, 1, `rules page must have exactly one element with id="${anchor}"`);
    for (const paragraph of [RULES_COPY[anchor]].flat()) {
      assert(rulesHtml.includes(`<p>${paragraph}</p>`), `rules page must contain the exact copy for ${anchor}`);
    }
  }
  assert(rulesHtml.includes(RULES_SOURCE_URL), "rules page must cite the supplied PP 35/2024 source link");
  assert(!rulesHtml.includes("Franchise.id"), "rules page must not use the old Franchise.id brand");
  assert(rulesHtml.includes("Franchisee.id"), "rules page must name Franchisee.id");
  for (const obsolete of ["Permendag", "PP No. 42", "PP 42/2007", "2006", "2014", "20+", "50.000+", "500+", "15 Tahun"]) {
    assert(!rulesHtml.includes(obsolete), `rules page still contains obsolete content or counters: ${obsolete}`);
  }
  assert(/<title>[^<]*Franchisee\.id/.test(rulesHtml), "rules page title uses Franchisee.id");
  assert(rulesHtml.includes('property="og:site_name" content="Franchisee.id"'), "rules social metadata uses Franchisee.id");
  assert(rulesHtml.includes("application/ld+json"), "rules page carries structured data");

  // --- form requirements on daftar ---
  const formHtml = readFileSync("daftar/index.html", "utf8");
  assert(formHtml.includes("Tawarkan kemitraan Anda"), "franchisor heading uses Tawarkan kemitraan Anda");
  assert(formHtml.includes('name="declare_authority"') && formHtml.includes('name="declare_truth"'), "both declaration controls exist");
  assert(/<input type="checkbox" name="declare_authority"[^>]*required/.test(formHtml), "authority declaration is initially unchecked and required");
  assert(/<input type="checkbox" name="declare_truth"[^>]*required/.test(formHtml), "truth declaration is initially unchecked and required");
  assert(!/name="declare_authority"[^>]*checked/.test(formHtml), "declaration must not be pre-checked");
  assert(formHtml.includes('name="wording_version" value="id-2026-12-26-v1"'), "displayed wording version is posted");
  assert(formHtml.includes("Nomor STPW (opsional)") && formHtml.includes('name="stpw_number"'), "optional STPW field exists");
  assert(formHtml.includes("Centang kedua pernyataan") === false || formHtml.includes("declare_authority"), "declaration controls present");
  checkRulesLinks(formHtml, "daftar form");
  assert(formHtml.includes("/peraturan-waralaba/#pernyataan-franchisor"), "form links listing requirements to declarations section");
  assert(formHtml.includes("/peraturan-waralaba/#data-merek"), "trademark fields link to #data-merek");
  assert(formHtml.includes("/peraturan-waralaba/#waralaba-dan-stpw"), "STPW field links to #waralaba-dan-stpw");

  // --- rendered card and detail (Astro path) ---
  const row = detailRow({ id: "f-rules", slug: "kopi-uji", brand_name: "Kopi Uji" });
  const detail = renderDetailPage(row as never);
  const listing = renderListingPage([row as never]);
  for (const [label, html] of [["detail", detail], ["listing", listing]] as const) {
    checkRulesLinks(html, label);
    const text = textOf(html);
    assert(text.includes(BUYER_TIP), `${label} shows the buyer tip`);
    assert(html.includes('href="/peraturan-waralaba/#waralaba-dan-stpw"'), `${label} links STPW to rules anchor`);
    assert(html.includes('href="/peraturan-waralaba/#prospektus"'), `${label} links prospectus/timing to rules anchor`);
    assert(html.includes('href="/laporkan/?slug=kopi-uji"'), `${label} carries the report link with encoded slug`);
    assert(html.includes('href="/peraturan-waralaba/#lapor"'), `${label} links Cara laporan ditangani to #lapor`);
    assert(html.includes('href="/peraturan-waralaba/#yang-kami-periksa"'), `${label} links disclosure items to #yang-kami-periksa`);
    assert(html.includes('href="/peraturan-waralaba/#data-merek"'), `${label} links ownership to #data-merek`);
    assert(!/Brand terverifikasi|Terverifikasi langsung/i.test(html), `${label} has no blanket verification label`);
  }
  for (const expected of [
    "Informasi usaha", "Kepemilikan merek", "Masa berlaku merek", "Modal dan investasi", "Omzet dan laba",
    "Belum diverifikasi",
  ]) {
    assert(textOf(detail).includes(expected), `detail disclosure list contains ${expected}`);
  }

  // --- profile target after async render ---
  windowRun();
}

// The profile's brand section as it stands with the name check open or closed.
function profilePanel(open: boolean): string {
  const window: Record<string, any> = {};
  runInNewContext(readFileSync("js/profile-applicant.js", "utf8"), { window });
  const renderer = window.FranchiseProfileApplicant.createRenderer({
    data: {
      brand_proof_auto_enabled: open,
      applicant_notices: [{
        review_id: null,
        brand_name: "Kopi Uji",
        message: "Penawaran Anda bisa tayang tanpa bukti merek. Bila Anda sendiri pemegang mereknya, unggah sertifikat merek dari DJKI lalu surat yang ditandatangani dengan VIDA atas nama pribadi untuk mendapatkan tanda bahwa nama penanda tangan sesuai dengan nama pemegang merek.",
        link: { href: "/peraturan-waralaba/#data-merek", label: "Mengapa bukti diperlukan?" },
        fix_link: { href: "/profil/#bukti-merek", label: "Lihat cara melengkapi bukti" },
      }],
      application_history: [{
        review_id: "review-old",
        franchise_id: "f-old",
        brand_name: "Brand Lama",
        status: "pending",
        status_label: "Menunggu pernyataan pemohon",
        submitted_at: "2026-11-03 00:00:00",
        awaiting_declaration: true,
        has_declaration: false,
        receipt: "PUBLIC1",
        per_site_delivery: [],
      }],
    },
  }, {
    attr: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;"),
    escapeHtml: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  });
  return renderer.noticesPanel();
}

function windowRun() {
  const html = profilePanel(true);
  const closed = profilePanel(false);
  assert(!closed.includes("data-applicant-notice"), "no invitation while the check is closed");
  assert(html.includes('id="bukti-merek"'), "profile proof destination exists");
  assert(html.includes('href="/profil/#bukti-merek"'), "profile notice points to the working fix target");
  assert(html.includes('href="/peraturan-waralaba/#data-merek"'), "profile notice links why proof is needed");
  assert(html.includes('id="brand-proof-form"'), "profile destination renders the brand proof form");
  assert(html.includes("certificate_pdf") && html.includes("signed_letter_pdf"), "profile proof form includes both PDF upload inputs");
  assert(closed.includes("Jangan kirim sertifikat lewat kolom foto atau brosur"), "profile destination warns about photo/brochure fields");
  assert(closed.includes("email@franchisee.id"), "profile destination names the current contact option");
  assert(html.includes("Lengkapi pernyataan") || html.includes("Kirim pernyataan"), "profile offers the declaration completion action");
  assert(html.includes("declare_authority") && html.includes("declare_truth"), "profile completion includes both declaration controls");
  assert(html.includes('href="/peraturan-waralaba/#pernyataan-franchisor"'), "profile declaration links to the rules section");
  console.log("listing rules page, form, card, detail and profile target checks passed");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
