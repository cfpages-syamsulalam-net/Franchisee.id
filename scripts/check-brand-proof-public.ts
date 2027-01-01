// What a personal name match shows to the public and when it disappears (DESIGN acceptance tests 131-138, 140,
// 141 and 145): one real grant through the shipped handlers, then the shipped projection, renderers and pages.
// 146-149 are the round 17 follow-ups: the Jakarta day, the stored qualification, the invitation and the lookup.
//   pnpm exec tsx scripts/check-brand-proof-public.ts [test number ...]
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

import { SITE, letterResult, makeWorld, toLetterLease, type World } from "./check-brand-proof-round6";
import { listingDisclosure, renderDisclosureJson, renderDisclosureList } from "../src/lib/listing-disclosure.js";
import { RULES_COPY } from "../src/lib/listing-rules.js";
import { buildListingSql } from "../src/lib/listing-projection-sql.mjs";

const req = createRequire(__filename);
const { onRequestGet: getFranchises } = req("../functions/get-franchises.js");
const { handleListBrandProofs } = req("../functions/_dashboard-actions.js");
const { applicantNotice } = req("../functions/_trademark-notice.js");

const LABEL = "Nama penanda tangan sesuai dengan nama pemegang merek";
const HREF = "/peraturan-waralaba/#data-merek";
const LINK = `<a href="${HREF}">${LABEL}</a>`;
const SLUG = "kopi-sintetis";
// Anything a name match must never be turned into.
const CLAIMS = /Sudah diperiksa|Terverifikasi|Pemilik merek terdaftar|dengan izin pemilik|brand terverifikasi/i;

let w: World;
const buildRows = (allowTestPolicy = true) =>
  w.rows(buildListingSql(SITE, { allowTestPolicy })).filter((row: any) => row.slug === SLUG);
function buildRow() {
  const rows = buildRows();
  assert.equal(rows.length, 1, "one row for the listing");
  return rows[0];
}
async function apiRows(db: any = w.db) {
  const response = await getFranchises({
    request: new Request(`https://franchisee.id/get-franchises?slug=${SLUG}&limit=5`),
    env: { franchise_db: db },
  });
  const json: any = await response.json();
  assert.equal(response.status, 200, JSON.stringify(json));
  return { json, rows: (json.data || []).filter((row: any) => row.slug === SLUG) };
}
// The API reads the same rows as the build but never accepts a test policy.
async function asProductionPolicy<T>(run: () => Promise<T>): Promise<T> {
  w.run("UPDATE brand_proof_policies SET is_test_policy = 0");
  try {
    return await run();
  } finally {
    w.run("UPDATE brand_proof_policies SET is_test_policy = 1");
  }
}

function comparisonHtml(row: any) {
  const table = { innerHTML: "", addEventListener() {} };
  const item = { id: row.id, brand: row.brand_name, disclosure: renderDisclosureJson(row) };
  const nodes: Record<string, unknown> = {
    "[data-compare-select]": { value: "", addEventListener() {} },
    "[data-compare-add]": { addEventListener() {} },
    "[data-compare-table]": table,
    "[data-compare-empty]": { hidden: false },
  };
  const window = { location: { search: `?ids=${encodeURIComponent(item.id)}` } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, "..", "js", "franchise-compare.js"), "utf8"), {
    window,
    URLSearchParams,
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      getElementById: (id: string) => (id === "franchise-compare-data" ? { textContent: JSON.stringify([item]) } : null),
      querySelector: (selector: string) => nodes[selector] || null,
      querySelectorAll: () => [],
      addEventListener() {},
      dispatchEvent() {},
    },
    CustomEvent: class {},
  }, { timeout: 2000 });
  return table.innerHTML;
}

// Renders /profil with the shipped scripts.
async function profile(search: string, data: Record<string, unknown>) {
  const { renderProfile } = await import("./lib/render-profile.mjs" as string);
  return renderProfile({ roles: ["franchisor"] }, {
    search,
    data: {
      owned_franchises: [{ id: "fr_1", slug: SLUG, brand_name: "Kopi Sintetis", publication_id: "pub_1" }],
      ...data,
    },
  }) as Promise<string>;
}
const proofSection = (html: string) => html.slice(html.indexOf('id="bukti-merek"'), html.indexOf("Riwayat Pengajuan"));
const visibleText = (html: string) => html.replace(/<[^>]*>/g, " ");
const control = (html: string, pattern: RegExp) => html.match(pattern)?.[0] || "";

// Runs `change` with no trigger to retire the grant, so a projection must decide by itself, then undoes it all.
async function undone(change: () => Promise<void>) {
  w.run("SAVEPOINT undone");
  try {
    for (const trigger of w.rows("SELECT name FROM sqlite_master WHERE type = 'trigger'")) w.run(`DROP TRIGGER "${trigger.name}"`);
    await change();
  } finally {
    w.run("ROLLBACK TO undone");
    w.run("RELEASE undone");
  }
}

const tests: Record<string, () => Promise<void>> = {
  async "131"() {
    const row = buildRow();
    assert.equal(row.brand_name_match, 1);
    const detail = renderDisclosureList(row);
    assert.ok(detail.includes(LINK), "detail page: the whole label is the link");
    const day = row.brand_name_match_checked_at.split("-").map(Number);
    const month = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"][day[1] - 1];
    assert.ok(detail.includes(`Nama dicocokkan pada ${day[2]} ${month} ${day[0]}.`), "the actual decision date");
    assert.ok(detail.includes("Nomor merek IDM000123456 · Kelas 43"), "the verified registration fields");
    assert.ok(detail.includes(`<a href="${HREF}">Lihat arti pemeriksaan ini</a>`));
    const card = renderDisclosureList(row, { compact: true });
    assert.ok(card.includes(LINK), "directory card");
    assert.ok(!card.includes("Nomor merek"), "the card carries the label only");
    assert.ok(comparisonHtml(row).includes(LINK), "comparison view");
    const { rows } = await asProductionPolicy(apiRows);
    assert.equal(rows[0].disclosure.brand_name_match.label, LABEL);
    assert.equal(rows[0].brand_name_match_url, HREF);
    // Without a match nothing of it appears anywhere.
    const plain = { ...row, brand_name_match: 0 };
    for (const html of [renderDisclosureList(plain), renderDisclosureList(plain, { compact: true }), comparisonHtml(plain)]) {
      assert.ok(!html.includes(LABEL) && !html.includes("Nama dicocokkan"));
    }
  },
  async "132"() {
    const row = buildRow();
    const item = listingDisclosure(row).items.find((entry) => entry.key === "kepemilikan_merek")!;
    assert.deepEqual([item.status, item.status_label], ["unverified", "Belum diverifikasi"]);
    assert.ok(renderDisclosureList(row).includes(`Kepemilikan merek</span>: <a href="${HREF}">Belum diverifikasi</a>`));
  },
  async "133"() {
    const row = buildRow();
    const json = renderDisclosureJson(row);
    assert.equal(json.overall_summary, "Belum diverifikasi");
    for (const html of [renderDisclosureList(row), renderDisclosureList(row, { compact: true }), comparisonHtml(row), JSON.stringify(json)]) {
      assert.doesNotMatch(html, CLAIMS);
    }
    const { rows } = await asProductionPolicy(apiRows);
    assert.equal(rows[0].is_verified, "FALSE");
    assert.equal(row.verification_tier, w.one("SELECT verification_tier AS t FROM franchises WHERE id = 'fr_1'").t);
    assert.notEqual(row.verification_tier, "verified");
    assert.doesNotMatch(JSON.stringify(rows), CLAIMS);
  },
  async "134"() {
    const proof = w.one("SELECT * FROM brand_proofs WHERE state = 'granted'");
    assert.ok(proof.holder_display_name, "the fixture proof holds a private name to look for");
    const secrets = [proof.holder_display_name, proof.certificate_sha256, proof.signed_letter_sha256, proof.requester_identity_id, proof.id]
      .filter(Boolean).map(String);
    assert.ok(secrets.length >= 3);
    const { json } = await asProductionPolicy(apiRows);
    const published = [JSON.stringify(json), JSON.stringify(buildRows()), renderDisclosureList(buildRow()), comparisonHtml(buildRow())];
    for (const text of published) {
      for (const secret of secrets) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `private value published: ${secret}`);
      assert.doesNotMatch(text, /holder|signer|address_of_holder|brand_proof_/i);
    }
  },
  async "135"() {
    const page = fs.readFileSync(path.resolve(__dirname, "..", "peraturan-waralaba", "index.html"), "utf8");
    const paragraphs = [RULES_COPY["data-merek"]].flat();
    const section = page.slice(page.indexOf('id="data-merek"'), page.indexOf('id="lapor"'));
    assert.deepEqual([...section.matchAll(/<p>([^<]*)<\/p>/g)].map((m) => m[1]), paragraphs, "page and shared copy, paragraph by paragraph");
    assert.ok(section.includes(">Apa arti kecocokan nama?</h2>"));
    assert.ok(!paragraphs.some((paragraph) => paragraph.includes("belum dibuka")), "the check is open");
  },
  async "135b"() {
    const section = proofSection(await profile("?tab=listing", { brand_proof_auto_enabled: true, owned_franchises: [] }));
    assert.ok(section.includes("Buat halaman brand Anda dulu"), "with no brand page it says what comes first");
  },
  async "136"() {
    const html = await profile("?tab=listing", { brand_proof_auto_enabled: false });
    const section = proofSection(html);
    assert.ok(section.includes("Pemeriksaan nama pemegang merek belum dibuka."));
    for (const name of ["certificate_pdf", "signed_letter_pdf"]) {
      assert.match(control(section, new RegExp(`<input [^>]*name="${name}"[^>]*>`)), / disabled\b/, name);
    }
    assert.match(control(section, /<button type="submit"[^>]*>/), / disabled\b/);
    assert.doesNotMatch(section, /data-proof-inspect|licensee|permission_end|takedown|Ajukan pemeriksaan|Ajukan penyembunyian/);
  },
  async "137"() {
    const before = w.one("SELECT (SELECT COUNT(*) FROM brand_proofs) AS proofs, (SELECT COUNT(*) FROM audit_events) AS audits");
    const html = await profile("?tab=listing&takedown=merek-impostor", { brand_proof_auto_enabled: true, brand_proof_hides_enabled: true });
    const section = proofSection(html);
    assert.ok(section.includes('name="purpose" value="badge"'), "the ordinary form");
    assert.doesNotMatch(section, /merek-impostor|value="takedown"|keberatan/i);
    const res = await w.applicant("user_owner", {
      action: "start", purpose: "takedown", slug: "merek-impostor", claimed_registration_number: "IDM000999888", claimed_class: "43",
    });
    assert.deepEqual([res.status, res.json.error], [403, "TAKEDOWN_DISABLED"]);
    assert.deepEqual(w.one("SELECT (SELECT COUNT(*) FROM brand_proofs) AS proofs, (SELECT COUNT(*) FROM audit_events) AS audits"), before);
  },
  async "138"() {
    const { REASON_USER_MESSAGES } = req("../functions/_brand-proof-core.js");
    const states = ["started", "certificate_check", "awaiting_signature", "letter_check", "granted", "unverified",
      "cancelled", "superseded", "expired", "withdrawn", "invalidated", "hidden", "erased"];
    // One row per state and one per refusal reason, as the profile read model sends them.
    const rows = [
      ...states.map((state, i) => ({ id: `bp_s${i}`, purpose: "badge", franchise_id: "fr_1", target_slug: SLUG, state, evidence_mode: "personal_name_match_v1" })),
      ...Object.keys(REASON_USER_MESSAGES).map((reason_code, i) => ({
        id: `bp_r${i}`, purpose: "badge", franchise_id: "fr_1", target_slug: SLUG, state: "unverified",
        reason_code, reason_message: REASON_USER_MESSAGES[reason_code],
      })),
    ];
    const text = visibleText(await profile("?tab=listing", { brand_proof_auto_enabled: true, brand_proofs: rows }));
    for (const code of Object.keys(REASON_USER_MESSAGES).filter((key) => key.includes("_"))) {
      assert.ok(!text.includes(code), `code shown: ${code}`);
    }
    for (const state of states.filter((name) => name !== "started")) {
      assert.ok(!new RegExp(`\\b${state}\\b`).test(text), `state shown: ${state}`);
    }
    assert.doesNotMatch(text, /started\b|manual|kepemilikan merek sudah|admin|verifier/i);
    assert.ok(text.includes("Nama penanda tangan sesuai dengan nama pemegang merek."));
    for (const sentence of new Set(Object.values(REASON_USER_MESSAGES) as string[])) {
      assert.doesNotMatch(sentence, /[a-z]+_[a-z_]+|manual|otomatis dihapus/i, sentence);
    }
    // A revision of the old kind is never announced as a name match.
    const old = visibleText(await profile("?tab=listing", {
      brand_proofs: [{ id: "bp_old", purpose: "badge", franchise_id: "fr_1", target_slug: SLUG, state: "granted" }],
    }));
    assert.ok(old.includes("Tidak berlaku lagi.") && !old.includes("Nama penanda tangan sesuai dengan nama pemegang merek."));
  },
  async "140"() {
    // The fixture owner holds a network role and a site role: still one listing row everywhere.
    assert.equal(w.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id = 'user_owner' AND role = 'franchisor'").n, 2);
    {
      const built = buildRow();
      const { rows } = await asProductionPolicy(apiRows);
      assert.equal(rows.length, 1, "one API row");
      for (const key of ["brand_name_match", "brand_name_match_checked_at", "brand_name_match_registration",
        "brand_name_match_class", "brand_name_match_expiry", "brand_name_match_url"]) {
        assert.equal(rows[0][key], built[key], key);
        assert.notEqual(built[key], null, key);
      }
      assert.deepEqual(rows[0].disclosure, renderDisclosureJson(built));
    }
    // A test policy never reaches the public API or a production build.
    assert.equal((await apiRows()).rows[0].brand_name_match, 0);
    assert.equal(buildRows(false)[0].brand_name_match, 0);
  },
  async "141"() {
    const set = (sql: string) => () => { w.run(sql); };
    const onProof = (assignment: string) => set(`UPDATE brand_proofs SET ${assignment} WHERE state = 'granted'`);
    const suppressors: Record<string, () => void> = {
      "near expiry": onProof("effective_end_at = datetime('now', '+2 hours')"),
      expired: onProof("effective_end_at = datetime('now', '-1 minute')"),
      "no end date": onProof("effective_end_at = NULL"),
      "not yet protected": onProof("protection_start = date('now', '+2 days')"),
      withdrawn: onProof("state = 'withdrawn'"),
      invalidated: onProof("state = 'invalidated'"),
      "another purpose": onProof("purpose = 'takedown'"),
      "old evidence": onProof("evidence_mode = NULL"),
      "another holder kind": onProof("holder_kind = 'organization'"),
      "another linkage": onProof("linkage_method = NULL"),
      "another letter profile": onProof("letter_profile = NULL"),
      "another requester": onProof("requester_user_id = 'user_owner2'"),
      "owner changed": set("UPDATE franchises SET owner_user_id = 'user_owner2' WHERE id = 'fr_1'"),
      // Each of the next three leaves every other condition true, so only its own condition can suppress.
      "decided for another owner": onProof("target_owner_user_id = 'user_owner2'"),
      "requested by another account": onProof("requester_user_id = 'user_owner2', requester_identity_id = 'ident_owner2'"),
      "another active policy": () => {
        w.run("UPDATE brand_proof_policies SET enabled = 1, is_test_policy = 1 WHERE policy_version = 'bp-vida-personal-name-v2'");
        w.run("UPDATE brand_proof_control SET active_policy_version = 'bp-vida-personal-name-v2'");
      },
      "listing changed": set("UPDATE brand_proof_generations SET generation = generation + 1 WHERE publication_id = 'pub_1'"),
      "no control row": set("DELETE FROM brand_proof_control"),
      "no policy row": set("UPDATE brand_proof_control SET active_policy_version = 'pol-missing'"),
      "new activation": set("UPDATE brand_proof_control SET activation_version = activation_version + 1"),
      "policy disabled": set("UPDATE brand_proof_policies SET enabled = 0"),
      "policy suspended": set("UPDATE brand_proof_policies SET suspended_at = datetime('now')"),
      "policy on the suspended list": set("UPDATE brand_proof_control SET suspended_policy_versions_json = '[\"bp-vida-personal-name-v1\"]'"),
      "other verifier": set("UPDATE brand_proof_policies SET verifier_version = 'pyhanko-0.38.2-v1'"),
      "other template": set("UPDATE brand_proof_policies SET template_version = 'bp-letter-1.0'"),
      "owner suspended": set("UPDATE users SET status = 'suspended' WHERE id = 'user_owner'"),
      "role removed": set("DELETE FROM user_roles WHERE user_id = 'user_owner' AND role = 'franchisor'"),
      "another role only": set("UPDATE user_roles SET role = 'franchisee' WHERE user_id = 'user_owner'"),
      "identity revoked": set("UPDATE user_identities SET revoked_at = datetime('now') WHERE user_id = 'user_owner'"),
      "account blocked": set("INSERT INTO user_blocks (id, user_id, email_hash, acknowledged_at, acknowledgement_version) VALUES ('blk_1', 'user_owner', 'dummy-hash', datetime('now'), 'dummy-v1')"),
    };
    assert.equal(buildRow().brand_name_match, 1);
    for (const [label, suppress] of Object.entries(suppressors)) {
      w.run("SAVEPOINT suppression");
      try {
        // The projection must suppress by itself: without the triggers that would also retire the grant.
        for (const trigger of w.rows("SELECT name FROM sqlite_master WHERE type = 'trigger'")) w.run(`DROP TRIGGER "${trigger.name}"`);
        assert.equal(buildRow().brand_name_match, 1, `${label}: still shown before the change`);
        suppress();
        for (const row of buildRows()) {
          assert.equal(row.brand_name_match, 0, `${label}: the label is gone`);
          for (const key of ["brand_name_match_registration", "brand_name_match_class", "brand_name_match_expiry", "brand_name_match_url", "brand_name_match_checked_at"]) {
            assert.equal(row[key], null, `${label}: ${key}`);
          }
        }
      } finally {
        w.run("ROLLBACK TO suppression");
        w.run("RELEASE suppression");
      }
      assert.equal(buildRow().brand_name_match, 1, `${label}: the change was undone`);
    }
  },
  async "145"() {
    const plan = w.rows(`EXPLAIN QUERY PLAN ${buildListingSql(SITE)}`).map((row: any) => String(row.detail));
    const proofSteps = plan.filter((detail) => /\b(bp|bpg|bpc|bpp|bpu|bpr|bpui|bpub)\b/.test(detail));
    assert.ok(proofSteps.length >= 8, plan.join("\n"));
    for (const detail of proofSteps) {
      assert.match(detail, /^SEARCH .* USING (COVERING INDEX|INDEX|INTEGER PRIMARY KEY|PRIMARY KEY)/, detail);
    }
  },
  // 16:59 and 17:00 UTC are the last and first minutes of two Jakarta days, in the build and in the API.
  async "146"() {
    for (const [instant, day, shown] of [["2026-12-31 16:59:00", "2026-12-31", 0], ["2026-12-31 17:00:00", "2027-01-01", 1]] as const) {
      await undone(async () => {
        const at = (sql: string) => sql.replaceAll("'now'", `'${instant}'`);
        const db = { ...w.db, prepare: (sql: string) => w.db.prepare(at(sql)), batch: w.db.batch?.bind(w.db) };
        const built = () => w.rows(at(buildListingSql(SITE, { allowTestPolicy: true }))).filter((row: any) => row.slug === SLUG)[0];
        const served = async () => (await asProductionPolicy(() => apiRows(db))).rows[0];
        w.run(`UPDATE brand_proofs SET decision_at = '${instant}' WHERE state = 'granted'`);
        assert.equal(built().brand_name_match_checked_at, day, `${instant}: shown day in the build`);
        assert.equal((await served()).brand_name_match_checked_at, day, `${instant}: shown day in the API`);
        w.run("UPDATE brand_proofs SET protection_start = '2027-01-01' WHERE state = 'granted'");
        assert.equal(built().brand_name_match, shown, `${instant}: protection start in the build`);
        assert.equal((await served()).brand_name_match, shown, `${instant}: protection start in the API`);
      });
    }
  },
  // The stored letter profile alone qualifies or suppresses, in the build and in the API alike.
  async "147"() {
    for (const [label, value] of [
      ["no profile", "json_remove(provider_policy_json, '$.letter_profile')"],
      ["another profile", "json_set(provider_policy_json, '$.letter_profile', 'other-v1')"],
    ]) {
      await undone(async () => {
        assert.equal(buildRow().brand_name_match, 1, label);
        assert.equal((await asProductionPolicy(apiRows)).rows[0].brand_name_match, 1, label);
        w.run(`UPDATE brand_proof_policies SET provider_policy_json = ${value}`);
        assert.equal(buildRow().brand_name_match, 0, `${label}: build`);
        assert.equal((await asProductionPolicy(apiRows)).rows[0].brand_name_match, 0, `${label}: API`);
      });
    }
  },
  // The invitation names only the two real documents, and is not shown while the check is closed.
  async "148"() {
    const notice = { review_id: "rv_1", franchise_id: "fr_1", brand_name: "Kopi Sintetis", ...applicantNotice(null, { franchiseId: "fr_1" }) };
    assert.match(notice.message, /sertifikat merek dari DJKI/);
    assert.match(notice.message, /VIDA atas nama pribadi/);
    assert.doesNotMatch(notice.message, /lisensi|kuasa|Unggah bukti/i);
    const history = [{ review_id: "rv_2", franchise_id: "fr_1", brand_name: "Brand Lama", status: "pending", status_label: "Menunggu", submitted_at: "2026-11-03 00:00:00", per_site_delivery: [] }];
    const open = await profile("?tab=listing", { brand_proof_auto_enabled: true, applicant_notices: [notice], application_history: history });
    assert.ok(open.includes("data-applicant-notice") && open.includes(notice.message), "open: the invitation");
    const closed = await profile("?tab=listing", { brand_proof_auto_enabled: false, applicant_notices: [notice], application_history: history });
    assert.ok(!closed.includes("data-applicant-notice") && !closed.includes(notice.message), "closed: no invitation");
    assert.ok(!closed.includes("menunggu bukti merek"), "closed: nothing is said to be waited for");
    assert.ok(closed.includes("Pemeriksaan nama pemegang merek belum dibuka.") && closed.includes("Brand Lama"), "the rest stays");
  },
  // A whole registration number is found by key in both fields; a part of one is still searched page by page.
  async "149"() {
    const admin = { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] };
    const ask = async (query: string, state = "") => {
      const seen: string[] = [];
      const db = { ...w.db, prepare: (sql: string) => { seen.push(sql); return w.db.prepare(sql); } };
      const json: any = await (await handleListBrandProofs(db, admin, { query, state, limit: 20, offset: 0 })).json();
      const plans = seen.filter((sql) => sql.includes("FROM brand_proofs")).map((sql) => w.rows(`EXPLAIN QUERY PLAN ${sql}`,
        ...Array.from({ length: sql.split("?").length - 1 }, () => "x")).map((row: any) => String(row.detail)).join("\n"));
      assert.equal(plans.length, 2, "the count and the page");
      return { json, plans };
    };
    await undone(async () => {
      const id = w.one("SELECT id FROM brand_proofs WHERE state = 'granted'").id;
      for (const state of ["", "granted"]) {
        const exact = await ask("idm000123456", state);
        assert.deepEqual(exact.json.items.map((item: any) => item.id), [id]);
        for (const plan of exact.plans) {
          assert.match(plan, /idx_brand_proofs_site_registration/, plan);
          assert.match(plan, /idx_brand_proofs_name_match_reg/, plan);
          assert.doesNotMatch(plan, /SCAN brand_proofs/, plan);
        }
      }
      assert.equal((await ask("0012345")).json.total, 1, "a part of a number");
      assert.equal((await ask("IDM000999999")).json.total, 0);
      w.run("UPDATE brand_proofs SET registration_canonical = 'IDM000999999', name_match_registration = NULL, evidence_mode = NULL WHERE state = 'granted'");
      assert.equal((await ask("IDM000999999")).json.total, 1, "a revision of the old kind");
    });
  },
};

async function main() {
  const only = process.argv.slice(2);
  const unknown = only.filter((name) => !Object.hasOwn(tests, name));
  if (unknown.length) throw new Error(`no such public check: ${unknown.join(", ")}`);
  w = await makeWorld();
  const flow = await toLetterLease(w);
  const letter = await letterResult(w, flow.lease);
  const granted = await w.worker(letter.body);
  assert.equal(granted.status, 200, `grant: ${JSON.stringify(granted.json)}`);

  let passed = 0;
  const failed: string[] = [];
  for (const [name, test] of Object.entries(tests)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await test();
      passed += 1;
      console.log(`  ok ${name}`);
    } catch (error: any) {
      failed.push(name);
      console.error(`  FAIL ${name}: ${error?.message || error}`);
    }
  }
  console.log(`brand-proof public: ${passed} passed, ${failed.length} failed`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
