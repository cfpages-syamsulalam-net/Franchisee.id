// Round 7 reproductions (findings-7: F07, F11, F13, F14) through the shipped handlers, browser scripts, pyHanko
// verifier and publisher. Offline only.
// Run from app/:  pnpm exec tsx scripts/check-brand-proof-round7.ts [finding ...]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { BUILD_LISTING_SQL } from "../src/lib/listing-projection-sql.mjs";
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
import { buildSyntheticDjkiCertPdf, generateRsa2048KeyPair, issueSyntheticCert, OID } from "./brand-proof-fixtures";
import { PY_BIN, PY_VERIFIER, b64, hexSha, runPyVerifierBatch } from "./brand-proof-harness";
import { createUpstreamDouble, LANE_HEADER } from "./brand-proof-upstream-double";
import { captureHostHookContext, dispatchHook, finalizeAttempt, run as pollerRun } from "./d1-static-publish-poller.mjs";
import { runHostPublishBuild } from "./host-publish-build.mjs";
import {
  APP_DIR, NO_EFFECT, ORIGIN, SITE, actorFor, budiCert, certificateResult, delivery, letterResult, makeWorld,
  oidc, openProfile, pki, publicEffects, route, signLetter, startProof, starts, stateOf, takedownOpts,
  toCertificateLease, toLetterLease, uploads, type World,
} from "./check-brand-proof-round6";
import { erasureInputs } from "./_review-fixture";

const req = createRequire(__filename);
const core = req("../functions/_brand-proof-core.js");
const getFranchises = req("../functions/get-franchises.js");
const { handleSuspendBrandProofPolicy } = req("../functions/_dashboard-actions.js");

const badge = { user: "user_owner", opts: () => ({}), search: "", slug: "kopi-sintetis" };
const complaint = { user: "user_complainant", opts: takedownOpts, search: "?takedown=merek-impostor", slug: "merek-impostor" };
const soleListing = (w: World) => {
  w.run("DELETE FROM legacy_declaration_holds");
  w.run("UPDATE franchises SET owner_user_id = 'user_owner2' WHERE id = 'fr_hold'");
};
const challenges = (w: World) => w.one("SELECT COUNT(*) AS n FROM brand_proof_challenges").n;
const today = () => new Date().toISOString().slice(0, 10);
const setBucket = (w: World, column: string, value: number) => {
  w.run("INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'global_day')", `global:${today()}`, today());
  w.run(`UPDATE brand_proof_quota_buckets SET ${column} = ? WHERE bucket_key = ?`, value, `global:${today()}`);
};

// ═══ F07 — the certificate facts that issue the letter are the ones the verifier read ═══
async function f07() {
  const OTHER = { brand_name: "Merek Lain", trademark_class: "35", goods_services: "Jasa periklanan", protection_end: "2036-01-01" };
  for (const flow of [badge, complaint]) {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w, flow.opts());
    const cert = await certificateResult(w, lease);
    const fields = cert.body.fields;
    const otherRegistration = fields.registration_number === "IDM000999888" ? "IDM000123456" : "IDM000999888";
    const contradictions: Array<[string, Record<string, unknown>]> = [
      ["registration", { fields: { ...fields, registration_number: otherRegistration, registration_canonical: otherRegistration } }],
      ["brand", { fields: { ...fields, brand_name: OTHER.brand_name } }],
      ["class", { fields: { ...fields, trademark_class: OTHER.trademark_class } }],
      ["service", { fields: { ...fields, goods_services: "Jasa kafe" } }],
      ["holder", { fields: { ...fields, holder_display_name: "Orang Lain" } }],
      ["start date", { fields: { ...fields, protection_start: "2021-01-01" } }],
      ["expiry", { fields: { ...fields, protection_end: OTHER.protection_end } }],
      ["brand, class, service and expiry", { fields: { ...fields, ...OTHER } }],
      ["statement", { statement_digest: "f".repeat(64) }],
      ["challenge", { challenge_hash: "e".repeat(64) }],
    ];
    for (const [label, change] of contradictions) {
      const res = await w.worker({ ...cert.body, ...change });
      assert.equal(res.status, 409, `F07 ${flow.slug} changed ${label}: ${res.status} ${JSON.stringify(res.json)}`);
      assert.match(res.json.error, /^CERTIFICATE_(FACTS|RECEIPT)_MISMATCH$/, `F07 changed ${label}`);
      assert.equal(stateOf(w, proofId), "certificate_check", `F07 changed ${label}: nothing issued`);
      assert.equal(challenges(w), 0, `F07 changed ${label}: no challenge`);
      assert.deepEqual(publicEffects(w), NO_EFFECT, `F07 changed ${label}: no effect`);
    }
    // The persisted number and class are compared too: here the receipt matches, the applicant's claim does not.
    const claimed = w.one("SELECT claimed_registration_number AS reg, claimed_class AS cls FROM brand_proofs WHERE id = ?", proofId);
    const claim = (reg: string, cls: string) => w.run("UPDATE brand_proofs SET claimed_registration_number = ?, claimed_class = ? WHERE id = ?", reg, cls, proofId);
    const claimRefused = async (body: unknown, state: string, label: string) => {
      for (const [reg, cls] of [["IDM000000001", claimed.cls], [claimed.reg, "35"]]) {
        claim(reg, cls);
        const res = await w.worker(body);
        assert.equal(res.json.error, "CERTIFICATE_FACTS_MISMATCH", `F07 ${flow.slug} ${label}: ${res.status} ${JSON.stringify(res.json)}`);
        assert.equal(stateOf(w, proofId), state);
        assert.deepEqual(publicEffects(w), NO_EFFECT);
      }
      claim(claimed.reg, claimed.cls);
    };
    await claimRefused(cert.body, "certificate_check", "claim at issuance");

    // The unchanged result still issues.
    const issued = await w.worker(cert.body);
    assert.equal(issued.status, 200, `F07 unchanged: ${JSON.stringify(issued.json)}`);

    // The decision consumes the same facts: a stored fact that no longer matches the receipt decides nothing.
    const up = await w.upload(flow.user, "upload_signed_letter", proofId, signLetter(cert.base, flow === badge ? "budi" : "asli"));
    assert.equal(up.status, 202);
    const letter = await letterResult(w, (await w.worker({ action: "claim_lease", worker_id: "round7" })).json.lease);
    await claimRefused(letter.body, "letter_check", "claim at decision");
    w.run("UPDATE brand_proofs SET protection_end = '2036-01-01' WHERE id = ?", proofId);
    const refused = await w.worker(letter.body);
    assert.equal(refused.status, 409, `F07 ${flow.slug} decision after a stored fact changed: ${JSON.stringify(refused.json)}`);
    assert.equal(refused.json.error, "CERTIFICATE_RECEIPT_MISMATCH");
    assert.deepEqual(publicEffects(w), NO_EFFECT);
    w.run("UPDATE brand_proofs SET protection_end = '2035-01-01' WHERE id = ?", proofId);
    const done = await w.worker(letter.body);
    assert.equal(done.status, 200, `F07 unchanged decision: ${JSON.stringify(done.json)}`);
    assert.equal(stateOf(w, proofId), flow === badge ? "granted" : "hidden");
  }
  {
    // The receipt is required, immutable, and a second upload cannot replace it.
    const w = await makeWorld();
    const { lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    const receipt = cert.ver.receipt_sha256;
    assert.equal((await w.workerUploadBase(lease.proof_id, lease.lease_token, cert.base)).status, 400, "F07: upload without a receipt");
    assert.equal((await w.workerUploadBase(lease.proof_id, lease.lease_token, cert.base, "0".repeat(64))).status, 409, "F07: a different receipt is refused");
    assert.equal((await w.workerUploadBase(lease.proof_id, lease.lease_token, cert.base, receipt)).json.replayed, true);
    assert.throws(() => w.run("UPDATE brand_proof_files SET receipt_sha256 = ? WHERE role = 'base_letter'", "0".repeat(64)), /RECEIPT_IMMUTABLE/);
    assert.equal(await core.certificateReceipt(cert.body), receipt, "F07: server and verifier compute the same receipt");

    // Only declared members are accepted, inherited names included.
    for (const extra of ["constructor", "toString", "__proto__"]) {
      const nested = JSON.parse(JSON.stringify(cert.body).replace('"fields":{', `"fields":{"${extra}":"x",`));
      assert.equal(core.isValidLeaseResult(nested), false, `F07: nested ${extra}`);
      const top = JSON.parse(JSON.stringify(cert.body).replace("{", `{"${extra}":"x",`));
      assert.equal(core.isValidLeaseResult(top), false, `F07: top-level ${extra}`);
    }
    assert.equal(core.isValidLeaseResult(cert.body), true);
  }
  // Both implementations hash the same bytes for awkward text.
  const sample = {
    certificate_sha256: "a".repeat(64), base_pdf_sha256: "b".repeat(64), statement_digest: "c".repeat(64), challenge_hash: "d".repeat(64),
    fields: {
      registration_number: "IDM000123456", registration_canonical: "IDM000123456", brand_name: "Kopi \"É\\é\" \u2028 \t",
      trademark_class: "43", goods_services: "kafe, résto – 中文", holder_display_name: "Budi \u007f Sintetis",
      protection_start: "2020-01-01", protection_end: "2035-01-01",
    },
  };
  const py = execFileSync(PY_BIN, ["-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bpv', r'${PY_VERIFIER}')
m = importlib.util.module_from_spec(spec); sys.modules['bpv'] = m; spec.loader.exec_module(m)
s = json.loads(sys.stdin.buffer.read().decode('utf-8'))
print(m.certificate_receipt(s['certificate_sha256'], s['base_pdf_sha256'], s['statement_digest'], s['challenge_hash'], s['fields']))
`], { input: Buffer.from(JSON.stringify(sample), "utf8"), timeout: 30000, windowsHide: true, encoding: "utf8" }).trim();
  assert.equal(py, await core.certificateReceipt(sample), "F07: receipt parity");
}

// ═══ F11 — a revision the profile history does not carry resumes with all its controls ═══
async function awaitingSignature(flow: typeof badge) {
  const w = await makeWorld();
  soleListing(w);
  const { proofId, lease } = await toCertificateLease(w, flow.opts());
  const cert = await certificateResult(w, lease);
  assert.equal((await w.worker(cert.body)).status, 200);
  return { w, proofId, cert };
}
const count = (html: string, needle: string) => html.split(needle).length - 1;

async function f11() {
  for (const flow of [badge, complaint]) {
    const { w, proofId, cert } = await awaitingSignature(flow);
    const page = await openProfile(w, flow.user, flow.search, (p) => { p.brand_proofs = []; });
    const label = `F11 ${flow.slug}, truncated history`;
    const html = page.history();
    for (const part of [`data-proof-preview="${proofId}"`, `data-proof-cancel="${proofId}"`, `data-proof-replace="${proofId}"`, "Budi", "IDM000"]) {
      if (part === "Budi" && flow !== badge) continue;
      assert.ok(html.includes(part), `${label}: ${part} missing`);
    }
    await page.click("data-proof-download", proofId);
    assert.equal(page.downloads.length, 1, `${label}: one download`);
    assert.equal(hexSha(page.downloads[0]), hexSha(cert.base), `${label}: the exact letter`);
    page.form.fields.signed_letter_pdf.files = [{ name: "signed.pdf", bytes: signLetter(page.downloads[0], flow === badge ? "budi" : "asli") }];
    assert.equal(await page.submit(), true, `${label}: form submits`);
    assert.equal(uploads(page.calls).length, 1, `${label}: one upload (${page.form.fields.status.textContent})`);
    assert.ok(uploads(page.calls)[0].includes(`proof_id=${proofId}`), `${label}: same revision`);
    assert.equal(starts(page.calls).length, 0, `${label}: no extra start`);
    assert.equal(stateOf(w, proofId), "letter_check", label);
  }
  {
    // A stale local row is replaced, not duplicated.
    const { w, proofId, cert } = await awaitingSignature(badge);
    const page = await openProfile(w, "user_owner", "", (p) => { for (const item of p.brand_proofs) item.state = "certificate_check"; });
    assert.equal(count(page.history(), `data-proof-row="${proofId}"`), 1, "F11: one row per revision");
    assert.equal(count(page.history(), `data-proof-download="${proofId}"`), 1, "F11: stale row refreshed");
    page.form.fields.signed_letter_pdf.files = [{ name: "signed.pdf", bytes: signLetter(cert.base, "budi") }];
    assert.equal(await page.submit(), true);
    assert.ok(uploads(page.calls)[0]?.includes(`proof_id=${proofId}`), `F11: stale row keeps the binding (${page.form.fields.status.textContent})`);
    assert.equal(starts(page.calls).length, 0, "F11: stale row starts nothing");
  }
  {
    // Switching targets removes the old controls and files; a late answer for the old target is dropped.
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    assert.equal((await w.worker(cert.body)).status, 200);
    const truncated = (p: any) => { p.brand_proofs = []; };
    const page = await openProfile(w, "user_owner", "?listing=kopi-sintetis", truncated);
    page.form.fields.signed_letter_pdf.files = [{ name: "signed.pdf", bytes: cert.base }];
    page.form.fields.signed_letter_pdf.value = "signed.pdf";
    await page.pick("merek-ditahan");
    assert.ok(!page.history().includes(proofId), "F11: old controls removed on switch");
    assert.equal(page.form.fields.signed_letter_pdf.value, "", "F11: old file removed on switch");
    assert.equal(page.form.getAttribute("data-resume-proof-id"), "");
    await page.pick("kopi-sintetis");
    assert.ok(page.history().includes(`data-proof-download="${proofId}"`), "F11: controls return with the target");

    const late = await openProfile(w, "user_owner", "?listing=merek-ditahan", truncated);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    late.gate.hold = (url) => (url.searchParams.get("publication_id") === "pub_1" ? held : null);
    await late.pick("kopi-sintetis");
    await late.pick("merek-ditahan");
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!late.history().includes(proofId), "F11: late answer for the old target is discarded");
    assert.equal(late.form.getAttribute("data-resume-proof-id"), "");
  }
  // A capacity refusal says what to do next and links the rules.
  for (const stage of ["start", "upload"]) {
    const w = await makeWorld();
    soleListing(w);
    if (stage === "upload") assert.equal((await startProof(w)).status, 201);
    w.run("UPDATE brand_proof_control SET capacity_confirmed_until = NULL");
    const page = await openProfile(w, "user_owner", "");
    const f = page.form.fields;
    f.claimed_registration_number.value = "IDM000123456";
    f.claimed_class.value = "43";
    f.certificate_pdf.files = [{ name: "cert.pdf", bytes: budiCert() }];
    f.certificate_pdf.value = "cert.pdf";
    assert.equal(await page.submit(), true);
    const refusal = page.form.querySelector("[data-proof-refusal]");
    assert.ok(refusal && refusal.hidden === false, `F11 capacity ${stage}: retry and rules shown`);
    assert.match(page.form.querySelector("[data-proof-retry]").getAttribute("href"), /listing=fr_1#bukti-merek$/, `F11 capacity ${stage}: retry link`);
    assert.match(f.status.textContent, /coba lagi/i, `F11 capacity ${stage}: ${f.status.textContent}`);
  }
  {
    const w = await makeWorld();
    soleListing(w);
    w.env.BRAND_PROOF_AUTO_ENABLED = "0";
    const page = await openProfile(w, "user_owner", "");
    assert.equal(page.form.fields.submit.disabled, true, "F11: disabled stays disabled");
    assert.equal(page.form.fields.certificate_pdf.disabled, true);
    assert.equal(await page.submit(), false);
    const source = readFileSync(path.join(APP_DIR, "js", "profile-applicant.js"), "utf8");
    assert.match(source, /data-proof-refusal[^>]*hidden[\s\S]{0,400}peraturan-waralaba\/#data-merek/, "F11: rules link sits in the refusal block");
  }
}

// ═══ F13 — a maintenance floor, a real confirmation instant, and no lookup for a disabled profile ═══
async function f13() {
  const cap = core.BUDGET.REQUESTS_GLOBAL_DAY;
  const reserve = core.BUDGET.REQUESTS_RESERVE_DAY;
  const used = (w: World) => w.one("SELECT requests_used AS n FROM brand_proof_quota_buckets WHERE bucket_key = ?", `global:${today()}`).n;
  const dueFile = async (w: World) => {
    const start = await startProof(w);
    assert.equal(start.status, 201, JSON.stringify(start.json));
    const id = start.json.proof.id as string;
    assert.equal((await w.upload("user_owner", "upload_certificate", id, budiCert())).status, 202);
    assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: id })).status, 200);
    assert.equal(w.bucket.store.size, 1);
  };
  {
    const w = await makeWorld();
    await dueFile(w);
    setBucket(w, "requests_used", cap - reserve);
    const statuses: number[] = [];
    for (let i = 0; i < 100; i += 1) statuses.push((await w.applicant("user_owner", { action: "cancel", proof_id: "missing" })).status);
    const reached = statuses.filter((s) => s === 409).length;
    assert.ok(reached > 0 && reached < reserve, `F13: cancellations are bounded separately (${reached} reached the handler)`);
    assert.ok(statuses.slice(reached).every((s) => s === 429), "F13: then refused");
    const floor = cap - used(w);
    assert.ok(floor >= 48, `F13: at least one scheduled tick per half hour is kept (${floor})`);
    const tick = await w.worker({ action: "maintenance_tick" });
    assert.equal(tick.status, 200, "F13: maintenance after sustained refused cancellations");
    assert.equal(tick.json.deleted_files, 1, "F13: and it cleans the due file");
    assert.equal(w.bucket.store.size, 0);
    for (let i = 0; i < floor + 5; i += 1) await w.worker({ action: "maintenance_tick" });
    assert.equal(used(w), cap, "F13: hard ceiling holds");
  }
  {
    // D1 headroom: intake and cancellation stop below the maintenance floor.
    const w = await makeWorld();
    await dueFile(w);
    for (const column of ["d1_writes_used", "d1_reads_used"] as const) {
      const full = column === "d1_writes_used" ? core.BUDGET.D1_WRITES_DAY : core.BUDGET.D1_READS_DAY;
      const floor = column === "d1_writes_used" ? core.BUDGET.RESERVE_CLEANUP_WRITES : core.BUDGET.RESERVE_MAINT_READS;
      assert.ok(floor > 0, `F13: ${column} floor exists`);
      setBucket(w, column, full - floor);
      assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: "missing" })).status, 429, `F13 ${column}: cancellation stops at the floor`);
      assert.equal((await w.applicant("user_owner", { action: "request_inspection", proof_id: "missing" })).status, 429);
      assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200, `F13 ${column}: maintenance still runs`);
      setBucket(w, column, 0);
    }
  }
  {
    // Only a real UTC instant in the future is a confirmation.
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const proofId = (await startProof(w)).json.proof.id;
    for (const value of ["2099-99-99 25:61:61", "2099-02-30 00:00:00", "2099-01-01 24:00:00", "2099-13-01 00:00:00", "2099-01-01T00:00:00", "2099-01-01", "2099-01-01 00:00:00 ", "now"]) {
      w.run("UPDATE brand_proof_control SET capacity_confirmed_until = ?", value);
      assert.equal((await core.loadActiveProofControl(w.db, w.env)).capacityConfirmed, false, `F13 ${value}: not a confirmation`);
      assert.equal((await startProof(w, { slug: "merek-ditahan" })).status, 503, `F13 ${value}: start`);
      assert.equal((await w.upload("user_owner", "upload_certificate", proofId, budiCert())).status, 503, `F13 ${value}: upload`);
      assert.equal((await core.reserveStartQuota(w.db, "user_owner2")).ok, false, `F13 ${value}: reservation`);
    }
    w.run("UPDATE brand_proof_control SET capacity_confirmed_until = '2099-01-01 00:00:00'");
    assert.equal((await core.loadActiveProofControl(w.db, w.env)).capacityConfirmed, true);
  }
  // The confirmation is rechecked when space is reserved and when the stored file is attached.
  for (const stage of ["certificate", "signed_letter"]) {
    for (const [when, expire] of [["before reservation", "batch"], ["during the put", "put"]] as const) {
      const w = await makeWorld();
      let proofId: string;
      let bytes: Uint8Array;
      if (stage === "certificate") {
        proofId = (await startProof(w)).json.proof.id;
        bytes = budiCert();
      } else {
        const c = await toCertificateLease(w);
        const cert = await certificateResult(w, c.lease);
        assert.equal((await w.worker(cert.body)).status, 200);
        proofId = c.proofId;
        bytes = signLetter(cert.base, "budi");
      }
      const state = stateOf(w, proofId);
      const lapse = () => w.run("UPDATE brand_proof_control SET capacity_confirmed_until = '2000-01-01 00:00:00'");
      const realBatch = w.db.batch;
      if (expire === "put") w.bucket.setPutHook(async () => { w.bucket.setPutHook(null); lapse(); });
      else {
        w.db.batch = async (stmts: any[]) => {
          if (stmts.some((s) => /INSERT INTO brand_proof_files/.test(s.sql))) { w.db.batch = realBatch; lapse(); }
          return realBatch.call(w.db, stmts);
        };
      }
      const puts = w.bucket.counters.puts;
      const res = await w.upload("user_owner", `upload_${stage}`, proofId, bytes);
      w.db.batch = realBatch;
      const label = `F13 ${stage}, expiry ${when}`;
      assert.equal(res.status, 503, `${label}: ${res.status} ${JSON.stringify(res.json)}`);
      assert.equal(res.json.error, "CAPACITY_UNCONFIRMED", label);
      assert.equal(stateOf(w, proofId), state, `${label}: nothing attached`);
      assert.equal(w.bucket.counters.puts - puts, expire === "put" ? 1 : 0, `${label}: stale work refused`);
      if (expire === "put") {
        assert.equal(w.one("SELECT state FROM brand_proof_files WHERE proof_id = ? AND role = ?", proofId, stage).state, "delete_pending", `${label}: completed write tracked`);
      }
    }
  }
  // The worker's base letter is a private write too: no certificate work is leased or stored after a lapse.
  for (const [when, expire] of [["before the claim", "claim"], ["before reservation", "lease"], ["during the put", "put"]] as const) {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease, { upload: false });
    const lapse = () => w.run("UPDATE brand_proof_control SET capacity_confirmed_until = '2000-01-01 00:00:00'");
    const label = `F13 worker letter, expiry ${when}`;
    if (expire === "claim") {
      w.run("UPDATE brand_proofs SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = '2000-01-01 00:00:00' WHERE id = ?", proofId);
      lapse();
      assert.equal((await w.worker({ action: "claim_lease", worker_id: "round7" })).json.leased, false, `${label}: nothing leased`);
      continue;
    }
    if (expire === "put") w.bucket.setPutHook(async () => { w.bucket.setPutHook(null); lapse(); });
    else lapse();
    const puts = w.bucket.counters.puts;
    const res = await w.workerUploadBase(lease.proof_id, lease.lease_token, cert.base, cert.ver.receipt_sha256);
    assert.equal(res.status, 503, `${label}: ${res.status} ${JSON.stringify(res.json)}`);
    assert.equal(res.json.error, "CAPACITY_UNCONFIRMED", label);
    assert.equal(w.bucket.counters.puts - puts, expire === "put" ? 1 : 0, label);
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_files WHERE role = 'base_letter' AND state = 'stored'").n, 0, label);
  }
  {
    // A queued decision writes no private file and is still leased.
    const w = await makeWorld();
    const { proofId } = await toLetterLease(w);
    w.run("UPDATE brand_proofs SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = '2000-01-01 00:00:00' WHERE id = ?", proofId);
    w.run("UPDATE brand_proof_control SET capacity_confirmed_until = NULL");
    assert.equal((await w.worker({ action: "claim_lease", worker_id: "round7" })).json.leased, true, "F13: queued decisions continue");
  }
  {
    const w = await makeWorld();
    soleListing(w);
    w.env.BRAND_PROOF_AUTO_ENABLED = "0";
    const before = w.one("SELECT COALESCE(SUM(requests_used),0) AS n FROM brand_proof_quota_buckets").n;
    const page = await openProfile(w, "user_owner", "");
    assert.deepEqual(page.calls.filter((c) => c.startsWith("/trademark-proof")), [], "F13: disabled profile makes no proof request");
    assert.equal(w.one("SELECT COALESCE(SUM(requests_used),0) AS n FROM brand_proof_quota_buckets").n, before);
  }
  await upstream();
}

// The edge rule's model in front of the real route: aliases, methods and refusals all count.
async function upstream() {
  const w = await makeWorld();
  const start = await startProof(w);
  const id = start.json.proof.id as string;
  assert.equal((await w.upload("user_owner", "upload_certificate", id, budiCert())).status, 202);
  assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: id })).status, 200);
  setBucket(w, "requests_used", 0);
  let originSeen = 0;
  const lane = "lane-test-value";
  const edge = createUpstreamDouble(async (request) => {
    originSeen += 1;
    if (request.method === "POST") return route.onRequestPost({ request, env: w.env });
    if (request.method === "GET") return route.onRequestGet({ request, env: w.env });
    return new Response("method not allowed", { status: 405 });
  }, { laneKey: lane });
  const hosts = ["https://franchisee.id", "https://www.franchisee.id", "https://franchisee-id.pages.dev", "https://abc123.franchisee-id.pages.dev"];
  const paths = ["/trademark-proof", "/trademark-proof/", "/Trademark-Proof"];
  const shapes: Array<[string, Record<string, string>, string | undefined]> = [
    ["GET", {}, undefined],
    ["GET", { "x-test-user": "user_owner" }, undefined],
    ["HEAD", {}, undefined],
    ["OPTIONS", {}, undefined],
    ["PUT", {}, "x"],
    ["DELETE", {}, undefined],
    ["POST", { "Content-Type": "application/json", Origin: ORIGIN }, "{not json"],
    ["POST", { "Content-Type": "application/json", Origin: "https://evil.example" }, "{}"],
    ["POST", { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: "Bearer junk" }, "{\"action\":\"maintenance_tick\"}"],
    ["POST", { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", [LANE_HEADER]: "guess" }, "{}"],
  ];
  const statuses = new Set<number>();
  for (let i = 0; i < 1500; i += 1) {
    const [method, headers, body] = shapes[i % shapes.length];
    const url = hosts[i % hosts.length] + paths[i % paths.length];
    statuses.add((await edge.handle(new Request(url, { method, headers, body }))).status);
  }
  assert.equal(originSeen, 1000 - 60, "F13 upstream: public traffic stops below the maintenance floor");
  assert.ok(statuses.has(429) && statuses.has(403), "F13 upstream: refusals at both layers");
  const tick = () => edge.handle(new Request(`${ORIGIN}/trademark-proof`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: `Bearer ${oidc.signJwt()}`, [LANE_HEADER]: lane },
    body: JSON.stringify({ action: "maintenance_tick" }),
  }));
  const first = await tick();
  assert.equal(first.status, 200, "F13 upstream: maintenance passes under load");
  assert.equal((await first.json() as any).deleted_files, 1);
  for (let i = 0; i < 80; i += 1) await tick();
  assert.equal(originSeen, 1000, "F13 upstream: never more than the daily cap at the origin");
  assert.equal(edge.counts.forwarded, originSeen);
}

// ═══ F14 — public outcomes asserted through the real feed and the real publisher ═══
const revision = "a".repeat(40);
const pollerEnv: Record<string, string> = {
  GITHUB_REPOSITORY: "cfpages-syamsulalam-net/Franchisee.id", SITE_ID: SITE, PAGES_PROJECT_NAME: "franchisee-id", TARGET_REF: "main",
  GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main", GITHUB_DEFAULT_BRANCH: "main", CLOUDFLARE_ACCOUNT_ID: "0ba63b7f0096bc267a93fe5c80b1f571",
  CLOUDFLARE_D1_DATABASE_ID: "812cd8ac-edd0-45d9-981f-c9a15358317b", CLOUDFLARE_API_TOKEN: "opaque-token",
  DEPLOY_HOOK_URL: "https://hooks.example.test/opaque", SOURCE_REVISION: revision, PUBLISH_BASE_URL: "https://franchisee.id",
};
const hostEnv = { CF_PAGES: "1", CF_PAGES_PROJECT_NAME: "franchisee-id", CF_PAGES_BRANCH: "main", CF_PAGES_COMMIT_SHA: revision, CLOUDFLARE_API_TOKEN: "opaque-token" };

function files(dir: string, prefix = ""): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, files(path.join(dir, entry.name), rel));
    else out[rel] = readFileSync(path.join(dir, entry.name));
  }
  return out;
}
const buildRows = (w: World) => w.rows(BUILD_LISTING_SQL).map((row: any) => D1FranchiseRowSchema.parse(row));
function writeDist(dir: string, rows: any[]) {
  mkdirSync(path.join(dir, "peluang-usaha"), { recursive: true });
  writeFileSync(path.join(dir, "peluang-usaha", "index.html"), renderListingPage(rows));
  for (const row of rows) writeFileSync(path.join(dir, "peluang-usaha", `${row.slug}.html`), renderDetailPage(row));
  const writeLanding = (canonicalPath: string, html: string) => {
    const artifact = canonicalPath.replace(/^\/+/, "");
    const outPath = canonicalPath.endsWith("/")
      ? path.join(dir, ...artifact.split("/"), "index.html")
      : path.join(dir, `${artifact}.html`);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, html);
  };
  writeLanding("/peluang-usaha/kategori/", renderCategoryIndexPage(rows));
  writeLanding("/peluang-usaha/kota/", renderCityIndexPage(rows));
  writeLanding("/peluang-usaha/modal/", renderCapitalIndexPage(rows));
  for (const entry of getCategoryRouteEntries(rows)) writeLanding(entry.canonicalPath, renderCategoryLandingPage(entry, rows));
  for (const entry of getCityRouteEntries(rows)) writeLanding(entry.canonicalPath, renderCityLandingPage(entry, rows));
  for (const entry of getCapitalRouteEntries(rows)) writeLanding(entry.canonicalPath, renderCapitalLandingPage(entry, rows));
  writeFileSync(path.join(dir, "404.html"), "<!doctype html><title>404</title>");
}

// The publisher's own claim → hook → host build → sealed receipt → served-bytes verification.
function publisher(w: World) {
  const site: { served: Record<string, Buffer> } = { served: {} };
  const fetchImpl = async (url: any, init: any = {}) => {
    const text = String(url);
    if (text.startsWith("https://api.cloudflare.com/")) {
      const { sql, params = [] } = JSON.parse(String(init.body));
      const select = /^\s*(select|with)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
      const stmt = w.db.raw.prepare(sql);
      const total = () => Number(w.db.raw.prepare("SELECT total_changes() AS n").get().n);
      const before = total();
      const rows = select ? stmt.all(...params) : (stmt.run(...params), []);
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta: { changes: total() - before, rows_read: rows.length } }] }));
    }
    if (text.startsWith(pollerEnv.DEPLOY_HOOK_URL)) {
      return new Response(JSON.stringify({ success: true, result: { id: "deployment" } }), { headers: { "content-type": "application/json" } });
    }
    const name = new URL(text).pathname.slice(1);
    const artifact = name.endsWith("/") || !name ? `${name}index.html` : (/\.[a-z0-9]+$/i.test(name) ? name : `${name}.html`);
    const content = site.served[artifact];
    if (!content) return new Response("missing", { status: 404 });
    return new Response(new Uint8Array(content), { headers: { "content-type": artifact.endsWith(".json") ? "application/json" : "text/html" } });
  };
  const staging = mkdtempSync(path.join(tmpdir(), "bp-publish-"));
  let builds = 0;
  return {
    site,
    staging,
    async claim(now: string) {
      const poll: any = await pollerRun(pollerEnv, fetchImpl as never, { now });
      assert.equal(poll.should_publish, true, `poll: ${JSON.stringify(poll)}`);
      await dispatchHook(pollerEnv, fetchImpl as never, { now, attemptId: poll.attempt_id });
      await captureHostHookContext(hostEnv, fetchImpl as never);
      return poll.attempt_id as string;
    },
    async build(write: (dir: string) => void) {
      builds += 1;
      const dist = path.join(staging, `dist-${builds}`);
      await runHostPublishBuild({ env: hostEnv, fetchImpl: fetchImpl as never, distDir: dist, stagingParentDir: staging, log: () => {}, runSiteBuild: () => write(dist) });
      return files(dist);
    },
    finalize: (attemptId: string, now: string) => finalizeAttempt(pollerEnv, fetchImpl as never, { now, attemptId }),
  };
}

async function f14() {
  const later = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
  {
    // The public feed: nothing for a test policy, a dated check once qualified, nothing after invalidation.
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    assert.equal((await w.worker((await letterResult(w, lease)).body)).status, 200);
    const feed = async () => {
      const res = await getFranchises.onRequestGet({ request: new Request(`${ORIGIN}/get-franchises?slug=kopi-sintetis&limit=1`), env: { franchise_db: w.db } });
      return (await res.json() as any).data[0].disclosure.brand_proof;
    };
    assert.equal(await feed(), null, "F14: a test policy shows no checked proof");
    w.run("UPDATE brand_proof_policies SET is_test_policy = 0");
    const shown = await feed();
    assert.equal(shown.registration_number, "IDM000123456");
    assert.equal(shown.checked_at, w.one("SELECT substr(decision_at, 1, 10) AS d FROM brand_proofs WHERE id = ?", proofId).d);
    w.run("UPDATE franchises SET phone = '08999999999' WHERE id = 'fr_1'");
    assert.equal(await feed(), null, "F14: invalidation removes the check");
  }
  {
    // Signature gap: a validly signed file whose excluded range is wider than the /Contents token is refused.
    const caKey = generateRsa2048KeyPair();
    const leafKey = generateRsa2048KeyPair();
    const issuer: Array<[string, string]> = [[OID.COMMON_NAME, "OSD LU Kelas 2"], [OID.COUNTRY, "ID"]];
    const signerCert = issueSyntheticCert({
      subject: [[OID.COMMON_NAME, "e Administrasi Permohonan Kl"]], issuer, issuerPrivateKey: caKey.privateKey,
      subjectPublicKeyDer: leafKey.publicKeyDer, serial: 1, notBefore: new Date("2019-09-17T00:00:00Z"),
      notAfter: new Date("2035-09-16T23:59:59Z"), hashAlg: "sha1", keyUsageByte: 0x80,
    });
    const cases = [[0, 0], [1, 0], [0, 1]].map(([before, after]) => ({
      op: "verify_certificate",
      certificate_b64: b64(buildSyntheticDjkiCertPdf({
        signerKey: leafKey.privateKey, signerCert, extraCerts: [], brandName: "Kopi Sintetis", registrationNumber: "IDM000123456",
        trademarkClass: "43", goodsServices: "kafe", holderLines: ["1. Budi", "Sintetis"], addressLines: ["Jl. Sintetis 1"],
        startDate: "2020-01-01", endDate: "2035-01-01", gapPadding: { before, after },
      })),
      pinned_fingerprints: [signerCert.fingerprintSha256.replace(/:/g, "").toLowerCase()],
      now_iso: new Date().toISOString(),
    }));
    const [exact, wideBefore, wideAfter] = runPyVerifierBatch(cases);
    assert.equal(exact.ok, true, `F14 gap control: ${JSON.stringify(exact)}`);
    for (const [label, res] of [["before", wideBefore], ["after", wideAfter]] as const) {
      assert.equal(res.ok, false, `F14 gap widened ${label}`);
      assert.equal(res.reason_code, "pdf_contents_gap_mismatch", `F14 gap widened ${label}`);
    }
  }
  // Shutdown rehearsal, confirmed only by what the publisher actually verified as served.
  const w = await makeWorld();
  w.run("UPDATE brand_proof_policies SET is_test_policy = 0");
  w.run(
    `INSERT INTO site_publish_state (site_id, publish_mode, is_enabled, daily_publish_limit, min_publish_interval_minutes)
     VALUES (?, 'cloudflare_deploy_hook', 1, 4, 180)`, SITE,
  );
  w.run("INSERT INTO site_page_history (site_id, paths) VALUES (?, ?)", SITE, JSON.stringify(["peluang-usaha/merek-impostor.html"]));
  const hide = await toLetterLease(w, takedownOpts());
  assert.equal((await w.worker((await letterResult(w, hide.lease)).body)).status, 200);
  const granted = await toLetterLease(w);
  assert.equal((await w.worker((await letterResult(w, granted.lease)).body)).status, 200);
  const press = publisher(w);
  try {
    const detail = (site: Record<string, Buffer>) => site["peluang-usaha/kopi-sintetis.html"].toString("utf8");
    const first = await press.claim(later(1));
    const before = buildRows(w);
    press.site.served = await press.build((dir) => writeDist(dir, buildRows(w)));
    assert.equal((await press.finalize(first, later(1))).verified, true);
    assert.equal(await delivery(w, granted.proofId), "confirmed", "F14: grant confirmed by served bytes");
    const grantedSite = press.site.served;
    assert.ok(detail(grantedSite).includes("IDM000123456"), "F14: badge published");
    assert.ok(grantedSite["peluang-usaha/merek-impostor.html"]?.equals(Buffer.from(renderRemovedListingPage(), "utf8")), "F14: held listing shows the exact removed stub");

    const open = await toLetterLease(w, {
      user: "user_owner2", slug: "kopi-sintetis-dua",
      cert: pki().certPdf({ brand: "Kopi Sintetis Dua", reg: "IDM000123456", goods: "kafe", holderLines: ["1. Budi", "Sintetis"] }),
    });
    const letter = await letterResult(w, open.lease);
    w.run("UPDATE brand_proof_control SET auto_enabled = 0, hides_enabled = 0, activation_version = activation_version + 1");
    w.env.BRAND_PROOF_AUTO_ENABLED = "0";
    assert.equal((await w.worker(letter.body)).status, 409, "F14: outstanding lease cannot commit");
    const suspended = await handleSuspendBrandProofPolicy(w.db, actorFor("user_admin"), { policy_version: "pol-test-v1", reason: "rehearsal" });
    assert.equal(suspended.status, 200);
    assert.equal(await delivery(w, granted.proofId), "pending");

    const removal = await press.claim(later(5));
    await assert.rejects(() => press.build((dir) => writeDist(dir, before)), /does not match|render|digest/i, "F14: stale build refused");
    await assert.rejects(() => press.finalize(removal, later(5)), "F14: the old receipt cannot confirm the removal");
    assert.equal(await delivery(w, granted.proofId), "pending", "F14: pending after a stale build");
    await assert.rejects(() => press.build(() => { throw new Error("BUILD_FAILED"); }), /BUILD_FAILED/);
    assert.equal(await delivery(w, granted.proofId), "pending", "F14: pending after a failed build");
    press.site.served = await press.build((dir) => writeDist(dir, buildRows(w)));
    assert.equal((await press.finalize(removal, later(5))).verified, true);
    assert.equal(await delivery(w, granted.proofId), "confirmed", "F14: removal confirmed by served bytes");
    assert.ok(!detail(press.site.served).includes("IDM000123456"), "F14: badge gone from the served page");
    assert.ok(press.site.served["peluang-usaha/merek-impostor.html"]?.equals(Buffer.from(renderRemovedListingPage(), "utf8")), "F14: held route stays the exact removed stub");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM listing_moderation_holds WHERE cleared_at IS NULL").n, 1);
    assert.ok(press.site.served["peluang-usaha/kopi-sintetis-dua.html"], "F14: a declaration-only listing still publishes");

    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200);
    while (w.one("SELECT COUNT(*) AS n FROM brand_proof_files WHERE state <> 'deleted'").n > 0) {
      assert.ok((await core.drainBrandProofFileCleanup(w.db, w.bucket, { limit: 25 })).deleted > 0, "F14: cleanup drains");
    }
    assert.equal(w.bucket.store.size, 0);
  } finally {
    rmSync(press.staging, { recursive: true, force: true });
  }
}

// LISTED item from findings-7: a put that settles after erasure keeps no object version.
async function listed() {
  const w = await makeWorld();
  const proofId = (await startProof(w)).json.proof.id;
  const { eraseAccount } = req("../functions/_account-erasure.js");
  w.bucket.setFailDelete(true);
  let erased: any;
  w.bucket.setPutHook(async () => { w.bucket.setPutHook(null); erased = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt")); });
  await w.upload("user_owner", "upload_certificate", proofId, budiCert());
  assert.equal(erased?.state, "committed", `listed: ${JSON.stringify(erased)}`);
  const row = w.one("SELECT state, sha256, object_version FROM brand_proof_files WHERE proof_id = ?", proofId);
  assert.equal(row.object_version, null, `listed: ${JSON.stringify(row)}`);
  w.bucket.setFailDelete(false);
  w.run("UPDATE brand_proof_files SET purge_due_at = '2000-01-01 00:00:00'");
  await core.drainBrandProofFileCleanup(w.db, w.bucket, { limit: 5 });
  assert.equal(w.bucket.store.size, 0);
}

const FINDINGS: Record<string, () => Promise<void>> = { f07, f11, f13, f14, listed };

export async function runRound7(only: string[] = []) {
  const failed: string[] = [];
  for (const [name, test] of Object.entries(FINDINGS)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await test();
      console.log(`ok   ${name.toUpperCase()}`);
    } catch (err: any) {
      failed.push(name);
      console.log(`FAIL ${name.toUpperCase()}: ${String(err?.message || err).slice(0, 900)}`);
    }
  }
  if (failed.length) throw new Error(`Round 7 findings failing: ${failed.join(", ")}`);
  console.log("PASS: Part 2b round 7 reproductions");
}

if (require.main === module) {
  runRound7(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
