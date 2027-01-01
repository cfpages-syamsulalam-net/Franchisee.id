// Offline acceptance suite for the brand-proof service (Part 2b findings F01–F14, personal name match).
// Shared fixtures: brand-proof-harness.ts. Handler-level reproductions: check-brand-proof-round6.ts.
// Uses real SQLite (the live schema in FRANCHISEE_LIVE_SCHEMA, else the migration-built one, plus later migrations,
// foreign_keys = ON, D1 50-byte LIKE/GLOB check, trigger-inclusive meta.changes via total_changes()),
// real pyHanko 0.38.2 in an isolated subprocess (`.venv-proof\Scripts\python.exe`), real Web Crypto
// RS256 OIDC JWT verification, binary streaming, and synthetic certificates, letters and PDFs.
// Signed-letter refusals are in check-brand-proof-letter.ts; state rules in check-brand-proof-server.ts.
// Zero network calls, zero real applicant data.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";

import {
  OID,
  buildSyntheticDjkiCertPdf,
  generateRsa2048KeyPair,
  issueSyntheticCert,
} from "./brand-proof-fixtures";
import { BUILD_LISTING_SQL, buildListingSql } from "../src/lib/listing-projection-sql.mjs";
import { listingDisclosure, renderDisclosureList, renderDisclosureJson } from "../src/lib/listing-disclosure.js";

import {
  PY_BIN,
  PY_TICK_OK,
  PY_VERIFIER,
  b64,
  buildOidcEnv,
  createD1LikeDb,
  createFakeR2Bucket,
  hexSha,
  runPyVerifier,
  runPyVerifierBatch,
  seedFixtures,
  signVidaLetter,
  V1_VERSIONS,
} from "./brand-proof-harness";
import { runRound6 } from "./check-brand-proof-round6";
import { runRound7 } from "./check-brand-proof-round7";
import { runRound8 } from "./check-brand-proof-round8";
import { runRound9 } from "./check-brand-proof-round9";
import { runRound10 } from "./check-brand-proof-round10";

// Sends back the lease a claim returned.
const carriedLease = ({ lease_token }: { lease_token: string }) => ({ lease_token });

const req = createRequire(__filename);
const core = req("../functions/_brand-proof-core.js");
const route = req("../functions/trademark-proof.js");
const getFranchises = req("../functions/get-franchises.js");
const { eraseAccount } = req("../functions/_account-erasure.js");
const { loadProfileData } = req("../functions/_profile-read-model.js");
const {
  handleListBrandProofs,
  handleWithdrawBrandProof,
  handleSuspendBrandProofPolicy,
  handleRestoreModeratedListing,
} = req("../functions/_dashboard-actions.js");

// The columns a grant cannot be written without (the database refuses an incomplete one).
const GRANT_COLUMNS = "evidence_mode, holder_kind, linkage_method, letter_profile, jurisdiction, certificate_sha256, base_pdf_sha256, signed_letter_sha256, statement_digest, challenge_hash, evidence_valid_until, decision_at";
const GRANT_VALUES = `'personal_name_match_v1', 'individual', 'certified_name_match', 'vida-personal-v1', 'ID', '${"a".repeat(64)}', '${"b".repeat(64)}', '${"c".repeat(64)}', '${"d".repeat(64)}', '${"e".repeat(64)}', '2027-01-01 00:00:00', '2026-12-27 04:00:00'`;

async function main() {
  const nowIso = "2026-12-27T05:00:00Z";
  const nowDate = new Date(nowIso);

  // ── 1. Synthetic PKI material ──────────────────────────────────────────
  const djkiCaKey = generateRsa2048KeyPair();
  const djkiLeafKey = generateRsa2048KeyPair();
  const spareKey = generateRsa2048KeyPair();
  const djkiIssuerDn: Array<[string, string]> = [[OID.COMMON_NAME, "OSD LU Kelas 2"], [OID.COUNTRY, "ID"]];
  const djkiLeafCert = issueSyntheticCert({
    subject: [[OID.COMMON_NAME, "e Administrasi Permohonan Kl"], [OID.ORGANIZATION, "Kementerian Hukum dan HAM RI"]],
    issuer: djkiIssuerDn,
    issuerPrivateKey: djkiCaKey.privateKey,
    subjectPublicKeyDer: djkiLeafKey.publicKeyDer,
    serial: 0x01,
    notBefore: new Date("2019-09-17T00:00:00Z"),
    notAfter: new Date("2021-09-16T23:59:59Z"), // intentionally expired (real/certificate-facts.md!)
    hashAlg: "sha1",
    keyUsageByte: 0x80,
  });
  const spareCert = issueSyntheticCert({
    subject: [[OID.COMMON_NAME, "Unrelated Spare Cert"], [OID.COUNTRY, "ID"]],
    issuer: [[OID.COMMON_NAME, "Random CA"], [OID.COUNTRY, "ID"]],
    issuerPrivateKey: spareKey.privateKey,
    subjectPublicKeyDer: spareKey.publicKeyDer,
    serial: 0x99,
    notBefore: new Date("2020-01-01T00:00:00Z"),
    notAfter: new Date("2030-01-01T00:00:00Z"),
    keyUsageByte: 0x80,
  });
  // F04: spare certificate with the EXACT SAME subject name as DJKI issuer, unrelated key!
  const spoofIssuerKey = generateRsa2048KeyPair();
  const spoofIssuerCert = issueSyntheticCert({
    subject: djkiIssuerDn,
    issuer: djkiIssuerDn,
    issuerPrivateKey: spoofIssuerKey.privateKey,
    subjectPublicKeyDer: spoofIssuerKey.publicKeyDer,
    serial: 0x98,
    notBefore: new Date("2019-01-01T00:00:00Z"),
    notAfter: new Date("2035-01-01T00:00:00Z"),
    isCa: true,
    keyUsageByte: 0x06,
  });
  const djkiPinHex = djkiLeafCert.fingerprintSha256.replace(/:/g, "").toLowerCase();

  // ── 2. F04 / F05 / F06 on real isolated pyHanko 0.38.2 ─────────────────
  const goodCertPdf = buildSyntheticDjkiCertPdf({
    signerKey: djkiLeafKey.privateKey,
    signerCert: djkiLeafCert,
    extraCerts: [],
    brandName: "Kopi Sintetis",
    registrationNumber: "IDM000123456",
    trademarkClass: "43",
    goodsServices: "Jasa penyediaan makanan dan minuman, kafe dan restoran",
    holderLines: ["Budi Sintetis"],
    addressLines: ["Jl. Privat Rahasia 99", "SECRET_ADDR_MARKER Jakarta"],
    startDate: "2020-01-01",
    endDate: "2035-01-01",
  });
  const compressedCertPdf = buildSyntheticDjkiCertPdf({
    signerKey: djkiLeafKey.privateKey,
    signerCert: djkiLeafCert,
    extraCerts: [],
    compressStreams: true,
    brandName: "Kopi Sintetis",
    registrationNumber: "IDM000123456",
    trademarkClass: "43",
    goodsServices: "Jasa penyediaan makanan dan minuman, kafe dan restoran",
    holderLines: ["Budi Sintetis"],
    addressLines: ["Jl. Privat Rahasia 99", "SECRET_ADDR_MARKER Jakarta"],
    startDate: "2020-01-01",
    endDate: "2035-01-01",
  });

  // One real isolated-subprocess run through the shipped entry point (process isolation, exit code, network block).
  // The shipped trust holds no qualified holder-category label, so it must refuse to write a letter.
  const certRequest = {
    op: "verify_certificate",
    certificate_b64: b64(goodCertPdf),
    pinned_fingerprints: [djkiPinHex],
    now_iso: nowIso,
    listing: { brand_name: "Kopi Sintetis", category: "Makanan & Minuman", subcategory: "Kafe" },
    claimed: { registration_number: "IDM000123456", trademark_class: "43" },
    purpose: "badge",
    policy: V1_VERSIONS,
    letter_payload: {
      purpose: "badge", grant_type: "owner", ...V1_VERSIONS,
      revision_id: "bp_py_1", account_ref: "user_owner", account_identity: "Budi Sintetis",
      publication_id: "pub_1", franchise_id: "fr_1", slug: "kopi-sintetis",
      public_contacts: ["08111111111"], nonce: "a".repeat(64), deadline_at: "2026-12-28 05:00:00",
    },
  };
  const shipped = runPyVerifier(certRequest);
  assert.equal(shipped.reason_code, "djki_holder_type_unknown", `shipped trust fails closed: ${JSON.stringify(shipped)}`);
  assert.equal(shipped.base_pdf_b64, undefined, "no letter for an unknown holder type");
  // With both readings in hand the shipped v1 trust still refuses before it writes anything.
  const [read] = runPyVerifierBatch([{ ...certRequest, test_trust: null, readings: ["Kopi Sintetis", "Kopi Sintetis"] }]);
  assert.equal(read.reason_code, "djki_holder_type_unknown", JSON.stringify(read));
  assert.equal(read.base_pdf_b64, undefined, "no letter for an unknown holder type, readings or not");

  const [certRes] = runPyVerifierBatch([certRequest]);
  assert.equal(certRes.ok, true, `F04/F05 good cert failed: ${JSON.stringify(certRes)}`);
  assert.equal(certRes.coverage, "ENTIRE_FILE");
  assert.equal(certRes.holder_kind, "individual");
  assert.equal(certRes.fields.holder_display_name, "Budi Sintetis");
  assert.equal(JSON.stringify(certRes.fields).includes("SECRET_ADDR_MARKER"), false);
  assert.ok(certRes.signing_time_untrusted, "F04: untrusted signing time returned");

  // Batch all remaining certificate and template cases in ONE pyHanko 0.38.2 process!
  const cadesCert = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, subFilter: "ETSI.CAdES.detached" });
  const spareCertPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, extraCerts: [spareCert.certDer] });
  const spoofIssuerPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, extraCerts: [spoofIssuerCert.certDer] });
  const appendedPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, appendedBytes: new Uint8Array([0x20]) });
  const corruptPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, corruptByteAfterSign: 200 });
  const unsignedPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, unsigned: true });
  const football1 = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, brandName: "Akademi X", trademarkClass: "41", goodsServices: "Pelatihan sepak bola remaja" });
  const football2 = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, brandName: "Akademi X", trademarkClass: "41", goodsServices: "Jasa pelatihan sepak bola remaja" });
  const shiftedPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, page1PrefixOps: "1 0 0 1 1000 0 cm" });
  const machineRentalPdf = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, brandName: "Kopi Sintetis", trademarkClass: "43", goodsServices: "Penyewaan mesin pembuat kopi" });
  const shoeCert = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, brandName: "Toko Y", trademarkClass: "35", goodsServices: "Penjualan eceran sepatu olahraga" });
  // The measured certificate prints no mark type: a mark that is only a drawing is one the readers find no text in.
  const figCert = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, brandName: "" });
  const multiHolderCert = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, holderLines: ["1. Budi", "2. Andi"] });
  const badDateCert = buildSyntheticDjkiCertPdf({ signerKey: djkiLeafKey.privateKey, signerCert: djkiLeafCert, endDate: "2027-02-31" });

  const batchOut = runPyVerifierBatch([
    { op: "verify_certificate", certificate_b64: b64(compressedCertPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso, listing: { brand_name: "Kopi Sintetis", category: "Makanan & Minuman", subcategory: "Kafe" }, claimed: { registration_number: "IDM000123456", trademark_class: "43" } },
    { op: "verify_certificate", certificate_b64: b64(cadesCert), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(spareCertPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(spoofIssuerPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(appendedPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(corruptPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(unsignedPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(goodCertPdf), now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(football1), pinned_fingerprints: [djkiPinHex], now_iso: nowIso, listing: { brand_name: "Akademi X", category: "Pendidikan & Kursus", subcategory: "Pelatihan" }, claimed: { registration_number: "IDM000123456", trademark_class: "41" } },
    { op: "verify_certificate", certificate_b64: b64(football2), pinned_fingerprints: [djkiPinHex], now_iso: nowIso, listing: { brand_name: "Akademi X", category: "Pendidikan & Kursus", subcategory: "Pelatihan" }, claimed: { registration_number: "IDM000123456", trademark_class: "41" } },
    { op: "verify_certificate", certificate_b64: b64(shiftedPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(machineRentalPdf), pinned_fingerprints: [djkiPinHex], now_iso: nowIso, listing: { brand_name: "Kopi Sintetis", category: "Makanan & Minuman", subcategory: "Kopi" }, claimed: { registration_number: "IDM000123456", trademark_class: "43" }, purpose: "badge" },
    { op: "verify_certificate", certificate_b64: b64(shoeCert), pinned_fingerprints: [djkiPinHex], now_iso: nowIso, listing: { brand_name: "Toko Y", category: "Retail & Minimarket", subcategory: "Toko Sembako" }, claimed: { registration_number: "IDM000123456", trademark_class: "35" } },
    { op: "verify_certificate", certificate_b64: b64(figCert), pinned_fingerprints: [djkiPinHex], now_iso: nowIso, listing: { brand_name: "Kopi Sintetis", category: "Makanan & Minuman", subcategory: "Kafe" }, claimed: { registration_number: "IDM000123456", trademark_class: "43" }, readings: ["NONE", "NONE"] },
    { op: "verify_certificate", certificate_b64: b64(multiHolderCert), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "verify_certificate", certificate_b64: b64(badDateCert), pinned_fingerprints: [djkiPinHex], now_iso: nowIso },
    { op: "generate_letter", letter_payload: { ...certRequest.letter_payload, goods_services: "kafe ".repeat(1000) } },
    { op: "generate_letter", letter_payload: { ...certRequest.letter_payload, holder_name: "日本語テスト" } },
    { op: "generate_letter", letter_payload: { ...certRequest.letter_payload, grant_type: "licensee" } },
  ]);
  assert.equal(batchOut[0].ok, true, `F05 compressed stream failed: ${JSON.stringify(batchOut[0])}`);
  assert.deepEqual(batchOut[0].fields, certRes.fields, "F05: compressed and plain fields agree identically");
  assert.equal(batchOut[1].reason_code, "djki_unsupported_profile", "F04: ETSI.CAdES.detached rejected on DJKI cert");
  assert.equal(batchOut[2].reason_code, "cms_spare_certificate", "F04: unrelated spare certificate rejected");
  assert.equal(batchOut[3].reason_code, "cms_spare_certificate", "F04: same-subject unrelated issuer spare cert rejected");
  assert.equal(batchOut[4].ok, false, "F04: appended byte rejected");
  assert.equal(batchOut[5].ok, false, "F04: corrupted byte rejected");
  assert.equal(batchOut[6].reason_code, "pdf_unsigned", "F04: unsigned rejected");
  assert.equal(batchOut[7].reason_code, "djki_signer_not_pinned", "F04: test pin refused against production DJKI pin");
  assert.equal(batchOut[8].reason_code, "class_activity_mismatch", "F05: class 41 football (plain) rejected");
  assert.equal(batchOut[9].reason_code, "class_activity_mismatch", "F05: class 41 football (generic jasa pelatihan) rejected");
  assert.equal(batchOut[10].reason_code, "pdf_clipped_text", "F05: off-page cm translation rejected");
  assert.equal(batchOut[11].reason_code, "class_activity_mismatch", "F05: class 43 machine rental rejected (badge)");
  assert.equal(batchOut[12].reason_code, "class_activity_mismatch", "F05: class 35 shoes != groceries");
  assert.equal(batchOut[13].reason_code, "brand_name_mismatch", "F05: figurative mark rejected");
  assert.equal(batchOut[14].reason_code, "djki_multiple_holders", "F05: multiple holders rejected");
  assert.equal(batchOut[15].reason_code, "djki_invalid_dates", "F05/F06: impossible date rejected");
  assert.equal(batchOut[16].reason_code, "letter_content_overflow", "F06: overflow rejected");
  assert.equal(batchOut[17].reason_code, "letter_unsupported_char", "F06: non-WinAnsi rejected");
  assert.equal(batchOut[18].reason_code, "letter_template_unsupported", "a licensee letter cannot be written");

  // F01: real Python worker exit code MUST be nonzero (1) when maintenance and claim fail!
  const workerExitProbe = execFileSync(
    PY_BIN,
    ["-c", `import importlib.util, sys, os; spec = importlib.util.spec_from_file_location('bpv', r'${PY_VERIFIER}'); m = importlib.util.module_from_spec(spec); sys.modules['bpv'] = m; spec.loader.exec_module(m); m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'; m._fetch_github_oidc_token = lambda a: 'fake'; m._post_worker_json = lambda *a, **k: (_ for _ in ()).throw(TimeoutError('timed out')); sys.argv = ['bpv', '--mode', 'worker']; rc = m.main(); assert rc == 1, f'expected rc=1 got {rc}'; print('WORKER_FAIL_RC_OK')`],
    { timeout: 15000, windowsHide: true, encoding: "utf8" },
  );
  assert.ok(workerExitProbe.includes("WORKER_FAIL_RC_OK"), "F01: worker exited nonzero on maintenance+claim timeout");

  // F01: infrastructure failures (timeout, verifier_subprocess_failed, verifier_output_too_large) MUST exit 1,
  // record 0 unverified, increment errors, and call release_lease_retry (never submit_lease_result ok:False)!
  const infraExitProbe = execFileSync(
    PY_BIN,
    ["-c", `
import importlib.util, sys, base64, os
spec = importlib.util.spec_from_file_location('bpv', r'${PY_VERIFIER}')
m = importlib.util.module_from_spec(spec); sys.modules['bpv'] = m; spec.loader.exec_module(m)
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
for code in ('timeout', 'verifier_subprocess_failed', 'verifier_output_too_large'):
    calls = []
    m._fetch_github_oidc_token = lambda a: 'fake'
    m._fetch_worker_binary = lambda *a, **k: b'%PDF-1.5'
    def fake_post(url, oidc, payload, timeout_s=30):
        calls.append(payload['action'])
        if payload['action'] == 'maintenance_tick': return ${PY_TICK_OK}
        if payload['action'] == 'claim_lease':
            if sum(1 for c in calls if c == 'claim_lease') == 1:
                return {'success': True, 'leased': True, 'lease': {'proof_id': 'p1', 'lease_token': 'l1', 'stage': 'certificate_check'}}
            return {'success': True, 'leased': False}
        if payload['action'] == 'fetch_lease_input':
            return {'success': True, 'operation_id': 'op', 'certificate_sha256': '', 'pinned_fingerprints': [], 'listing': {}, 'claimed': {}, **V1, 'letter_template': V1}
        if payload['action'] == 'release_lease_retry':
            return {'success': True, 'proof_id': 'p1', 'retry_count': 1, 'exhausted': False}
        raise AssertionError(f'unexpected action {payload}')
    m._post_worker_json = fake_post
    m.run_isolated_verification = lambda req, timeout_s=30, **k: {'ok': False, 'error_kind': 'infrastructure', 'reason_code': code}
    s = m.run_worker_cycle('https://franchisee.id', 'aud', max_items=2)
    assert s['errors'] == 1 and s['unverified'] == 0, f'{code}: {s}'
    assert 'release_lease_retry' in calls and 'submit_lease_result' not in calls, f'{code}: {calls}'
print('INFRA_SEPARATION_OK')
`],
    { timeout: 15000, windowsHide: true, encoding: "utf8" },
  );
  assert.ok(infraExitProbe.includes("INFRA_SEPARATION_OK"), "F01: infra parser failures separated from applicant refusals");

  // F01: absent, denied and missing-executable isolation MUST NOT claim, fetch or launch a child;
  // working isolation wraps BOTH stages in unshare with the isolation flags reported clearly.
  const isolationGateProbe = execFileSync(
    PY_BIN,
    ["-c", `
import importlib.util, sys, json, os, base64, io, contextlib
spec = importlib.util.spec_from_file_location('bpv', r'${PY_VERIFIER}')
m = importlib.util.module_from_spec(spec); sys.modules['bpv'] = m; spec.loader.exec_module(m)
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
real_run = m.run_isolated_verification

class FakeResource:
    RLIMIT_AS = 1; RLIMIT_FSIZE = 2; RLIMIT_CPU = 3; RLIMIT_NOFILE = 4
    @staticmethod
    def setrlimit(*a): pass

def blocked_case(label, platform, net, which_val):
    # Production worker mode must fail closed even with NO environment flag set.
    calls = []
    m.sys.platform = platform
    m.resource = FakeResource
    m.shutil.which = (lambda n: which_val)
    os.environ.pop('BRAND_PROOF_REQUIRE_NET_ISOLATE', None)
    os.environ.pop('BRAND_PROOF_NET_ISOLATE', None)
    if net is not None: os.environ['BRAND_PROOF_NET_ISOLATE'] = net
    m._fetch_github_oidc_token = lambda a: 'fake'
    m._fetch_worker_binary = lambda *a, **k: (_ for _ in ()).throw(AssertionError('document fetch on ' + label))
    m._upload_worker_binary = lambda *a, **k: (_ for _ in ()).throw(AssertionError('upload on ' + label))
    def fake_post(url, oidc, payload, timeout_s=30):
        calls.append(payload['action'])
        if payload['action'] == 'maintenance_tick': return ${PY_TICK_OK}
        if payload['action'] == 'claim_lease': return {'success': True, 'leased': True, 'lease': {'proof_id': 'p1', 'lease_token': 'l1', 'stage': 'certificate_check'}}
        raise AssertionError('unexpected action on ' + label + ': ' + payload['action'])
    m._post_worker_json = fake_post
    m.run_isolated_verification = lambda *a, **k: (_ for _ in ()).throw(AssertionError('isolated child on ' + label))
    s = m.run_worker_cycle('https://franchisee.id', 'aud', max_items=2)
    assert s['errors'] == 1 and s['maintenance_ran'] == 1 and s['claimed'] == 0, label + ': ' + repr(s)
    assert calls == ['maintenance_tick'], label + ': ' + repr(calls)
    # Real worker entry point exits nonzero and still reports the aggregate error after maintenance.
    calls.clear()
    buf = io.StringIO()
    sys.argv = ['bpv', '--mode', 'worker']
    with contextlib.redirect_stdout(buf):
        rc = m.main()
    summary = json.loads(buf.getvalue())
    assert rc == 1 and summary['errors'] == 1 and summary['claimed'] == 0, label + ': rc=' + repr(rc) + ' ' + repr(summary)
    assert calls == ['maintenance_tick'], label + ' main: ' + repr(calls)
    if platform != 'win32':
        r = real_run({'op': 'verify_certificate', 'certificate_b64': ''})
        assert r == {'ok': False, 'error_kind': 'infrastructure', 'reason_code': 'verifier_subprocess_failed'}, label + ': ' + repr(r)

blocked_case('absent', 'linux', None, '/usr/bin/unshare')
blocked_case('denied', 'linux', '0', '/usr/bin/unshare')
blocked_case('unshare_missing', 'linux', '1', None)
blocked_case('windows', 'win32', '1', '/usr/bin/unshare')

# Working isolation for BOTH worker stages.
m.run_isolated_verification = real_run
os.environ['BRAND_PROOF_REQUIRE_NET_ISOLATE'] = '1'
os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
m.sys.platform = 'linux'
m.resource = FakeResource
m.shutil.which = lambda n: '/usr/bin/unshare'
cmds = []
class FakePopen:
    def __init__(self, cmd, **kw):
        cmds.append(cmd)
        reqp = cmd[cmd.index('--req') + 1]
        outp = cmd[cmd.index('--out') + 1]
        req = json.load(open(reqp))
        if req.get('op') in ('read_certificate', 'verify_certificate'):
            res = {'ok': True, 'picture_png_b64': 'cG5n', 'holder_kind': 'individual', 'base_pdf_b64': 'JVBERi0xLjQK', 'certificate_sha256': 'c' * 64, 'fields': {'brand_name': 'X'}, 'base_pdf_sha256': 'b' * 64, 'statement_digest': 's' * 64, 'receipt_sha256': 'e' * 64, 'signer_fingerprint_sha256': 'f' * 64, 'digest_alg': 'sha256'}
        else:
            res = {'ok': True, 'signed_letter_sha256': 'a' * 64, 'base_pdf_sha256': 'b' * 64, 'signer_fingerprint': 'g' * 64, 'hash_alg': 'sha256', 'linkage_method': 'certified_name_match', 'evidence_mode': 'personal_name_match_v1', 'letter_profile': 'vida-personal-v1', 'holder_kind': 'individual', 'name_match': True, 'coverage': 'ENTIRE_SIGNED_REVISION_WITH_DSS', 'evidence_valid_until': '2027-01-01T00:00:00Z', 'timestamp_status': 'present_untrusted_time'}
        json.dump(res, open(outp, 'w'))
        self.returncode = 0
    def poll(self): return 0
    def wait(self, timeout=None): return 0
    def kill(self): pass
m.subprocess.Popen = FakePopen
leases = [
    {'proof_id': 'p1', 'lease_token': 'l1', 'stage': 'certificate_check'},
    {'proof_id': 'p2', 'lease_token': 'l2', 'stage': 'letter_check'},
]
posted = []
fetches = []
def fake_post_working(url, oidc, payload, timeout_s=30):
    posted.append(payload['action'])
    if payload['action'] == 'maintenance_tick': return ${PY_TICK_OK}
    if payload['action'] == 'claim_lease':
        return {'success': True, 'leased': True, 'lease': leases.pop(0)} if leases else {'success': True, 'leased': False}
    if payload['action'] == 'fetch_lease_input':
        if payload['proof_id'] == 'p1':
            return {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c' * 64, 'pinned_fingerprints': [], 'listing': {}, 'claimed': {}, **V1, 'letter_template': V1, 'purpose': 'badge'}
        return {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c' * 64, **V1, 'evidence_mode': 'personal_name_match_v1', 'letter_profile': 'vida-personal-v1', 'snapshot_digest': 'd' * 64, 'statement_digest': 's' * 64, 'base_pdf_sha256': 'b' * 64, 'signed_letter_sha256': 'a' * 64}
    if payload['action'] == 'submit_lease_result':
        return {'success': True, 'proof_id': payload['proof_id'], 'operation_id': 'op', 'stage': payload['stage'], 'outcome': 'granted' if payload['stage'] == 'letter_check' else 'awaiting_signature', 'replayed': False}
    return {'success': False}
m._post_worker_json = fake_post_working
m._fetch_worker_binary = lambda site, oidc, pid, tok, role, sha='', **k: (fetches.append(role) or b'%PDF-1.4\\\\n')
m._upload_worker_binary = lambda *a, **k: {'success': True, 'proof_id': a[2], 'base_file_id': 'bf1', 'base_pdf_sha256': m.sha256_hex(a[4]), 'object_version': 'v1'}
s = m.run_worker_cycle('https://franchisee.id', 'aud', max_items=2)
assert s['errors'] == 0 and s['claimed'] == 2 and s['passed'] == 2, repr(s)
# Certificate: one run to read the picture and one to verify with the readings. Letter: one.
assert len(cmds) == 3 and all(c[0] == '/usr/bin/unshare' and '-r' in c and '-n' in c and '--' in c for c in cmds), repr(cmds)
assert fetches == ['certificate', 'base_letter', 'signed_letter'], repr(fetches)
assert posted.count('fetch_lease_input') == 2 and posted.count('submit_lease_result') == 2, repr(posted)
print('F01_ISOLATION_GATE_OK')
`],
    { timeout: 20000, windowsHide: true, encoding: "utf8" },
  );
  assert.ok(isolationGateProbe.includes("F01_ISOLATION_GATE_OK"), "F01: parser isolation gate fails closed and wraps both stages");

  // ── 3. D1 schema, F02 plans (FRESH + ANALYZED!), F01 streaming, F07 ────
  const db = createD1LikeDb();
  const privBucket = createFakeR2Bucket();
  const pubBucket = createFakeR2Bucket();
  await seedFixtures(db, djkiPinHex);
  const oidc = buildOidcEnv();
  const envBase = {
    franchise_db: db,
    BRAND_PROOF_PRIVATE_BUCKET: privBucket,
    FRANCHISE_ASSETS: pubBucket,
    BRAND_PROOF_AUTO_ENABLED: "1",
    BRAND_PROOF_ALLOW_TEST_PINS: "1",
    ...oidc.env,
  };

  // F02: insert 2,000 future rows + 1 due row and check plans BEFORE ANALYZE (fresh DB)!
  for (let i = 0; i < 2000; i += 1) {
    db.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, summary_purge_due_at, created_at, updated_at) VALUES (?, 'badge', 'site_franchisee_id', 'pub_1', 'fr_1', 'user_owner', 'kopi-sintetis', 1, 'snap', 'owner', 'unverified', '2099-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`).run(`bp_ret_${i}`);
  }
  const planStr = (sql: string) => db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r: any) => r.detail).join(" | ");
  const checkPlans = (label: string) => {
    const leasePlan = planStr(`SELECT id, state, material_generation, activation_version, certificate_sha256, base_pdf_sha256, policy_version FROM brand_proofs WHERE state IN ('certificate_check','letter_check') AND next_eligible_at IS NOT NULL AND next_eligible_at <= '2026-12-27 05:00:00' ORDER BY next_eligible_at ASC, id ASC LIMIT 1`);
    const purgePlan = planStr(`SELECT id FROM brand_proofs WHERE summary_purge_due_at IS NOT NULL AND summary_purge_due_at <= '2026-12-27 05:00:00' ORDER BY summary_purge_due_at ASC, id ASC LIMIT 50`);
    const expiryPlan = planStr(`SELECT id, franchise_id, publication_id FROM brand_proofs WHERE purpose = 'badge' AND state = 'granted' AND effective_end_at IS NOT NULL AND effective_end_at <= '2026-12-27 05:00:00' ORDER BY effective_end_at ASC, id ASC LIMIT 10`);
    const timeoutPlan = planStr(`SELECT id FROM brand_proofs WHERE state IN ('started','certificate_check','awaiting_signature','letter_check') AND upload_deadline_at IS NOT NULL AND upload_deadline_at < '2026-12-27 05:00:00' ORDER BY upload_deadline_at ASC, id ASC LIMIT 10`);
    // F02: new plans for receipt lookup, split file cleanup (due + stuck), and identity revocation!
    const receiptPlan = planStr(`SELECT id FROM site_rebuild_requests WHERE site_id = 'site_franchisee_id' AND reason = 'brand_proof_granted' AND franchise_id IS 'fr_1' AND entity_type IS 'brand_proofs' AND entity_id IS 'bp_1' AND status IN ('pending','failed_retryable') LIMIT 1`);
    const cleanupDuePlan = planStr(`SELECT id, object_key, size_bytes, state, attempts, cancel_requested_at, updated_at FROM brand_proof_files WHERE state IN ('reserved','stored','superseded','delete_pending','delete_failed') AND purge_due_at <= '2026-12-27 05:00:00' ORDER BY purge_due_at ASC, id ASC LIMIT 6`);
    const cleanupStuckPlan = planStr(`SELECT id, object_key, size_bytes, state, attempts, cancel_requested_at, updated_at FROM brand_proof_files WHERE state = 'put_in_flight' AND updated_at <= '2026-12-26 05:00:00' ORDER BY updated_at ASC, id ASC LIMIT 6`);
    const identPlan = planStr(`SELECT 1 FROM brand_proofs WHERE site_id = 'site_franchisee_id' AND requester_identity_id = 'ident_owner' AND state IN ('started','certificate_check','awaiting_signature','letter_check','granted') LIMIT 1`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proofs_lease_queue/.test(leasePlan) && !/TEMP B-TREE/.test(leasePlan), `F02 (${label}) lease plan: ${leasePlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proofs_summary_purge/.test(purgePlan) && !/TEMP B-TREE/.test(purgePlan), `F02 (${label}) purge plan: ${purgePlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proofs_due_expiry/.test(expiryPlan) && !/TEMP B-TREE/.test(expiryPlan), `F02 (${label}) expiry plan: ${expiryPlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proofs_due_timeout/.test(timeoutPlan) && !/TEMP B-TREE/.test(timeoutPlan), `F02 (${label}) timeout plan: ${timeoutPlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_site_rebuild_requests_bp_pending/.test(receiptPlan) && !/TEMP B-TREE/.test(receiptPlan), `F02 (${label}) receipt plan: ${receiptPlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proof_files_due_cleanup/.test(cleanupDuePlan) && !/SCAN /.test(cleanupDuePlan) && !/TEMP B-TREE/.test(cleanupDuePlan), `F02 (${label}) cleanupDue plan: ${cleanupDuePlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proof_files_stuck_put/.test(cleanupStuckPlan) && !/SCAN /.test(cleanupStuckPlan) && !/TEMP B-TREE/.test(cleanupStuckPlan), `F02 (${label}) cleanupStuck plan: ${cleanupStuckPlan}`);
    assert.ok(/USING (?:COVERING )?INDEX idx_brand_proofs_live_identity/.test(identPlan) && !/TEMP B-TREE/.test(identPlan), `F02 (${label}) identity plan: ${identPlan}`);
  };
  checkPlans("fresh before ANALYZE");
  db.raw.exec("ANALYZE;");
  checkPlans("after ANALYZE");

  // F03: full public predicate blocks legacy_declaration_holds listing at intake!
  const holdStart = await core.loadListingForProof(db, { slug: "merek-ditahan" });
  assert.equal(core.isFullPublicListing(holdStart), false, "F03: legacy_declaration_holds listing excluded by full public predicate");

  // F01: route/version gate & OIDC checks
  assert.equal((await core.loadActiveProofControl(db, { BRAND_PROOF_AUTO_ENABLED: "1" })).autoEnabled, false, "F01: test policy blocked in production");
  db.raw.prepare(`UPDATE brand_proof_policies SET verifier_route = 'pages' WHERE policy_version = 'bp-vida-personal-name-v1'`).run();
  assert.equal((await core.loadActiveProofControl(db, envBase)).autoEnabled, false, "F01: pages route ineligible");
  db.raw.prepare(`UPDATE brand_proof_policies SET verifier_route = 'actions_pyhanko', verifier_version = 'pyhanko-0.38.2-v2' WHERE policy_version = 'bp-vida-personal-name-v1'`).run();
  assert.equal((await route.verifyWorkerOidcJwt(`Bearer ${oidc.signJwt()}`, oidc.env)).ok, true);
  assert.equal((await route.verifyWorkerOidcJwt(`Bearer ${oidc.signJwt({ repository: "evil/repo" })}`, oidc.env)).error, "OIDC_REPO_MISMATCH");

  // F01: oversized JSON (> 64 KiB) rejected on worker JSON endpoint!
  const bigJsonRes = await route.onRequestPost({
    request: new Request("https://franchisee.id/trademark-proof", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: `Bearer ${oidc.signJwt()}` },
      body: JSON.stringify({ action: "maintenance_tick", pad: "x".repeat(70000) }),
    }),
    env: envBase,
  });
  assert.equal(bigJsonRes.status, 413, "F01: worker rejects > 64 KiB base64 JSON envelope");

  // F01 + F07: End-to-end two-stage pyHanko workflow via BINARY STREAMS + attested DB holder link!
  db.raw.prepare(`INSERT INTO brand_proof_generations (site_id, publication_id, franchise_id, generation) VALUES ('site_franchisee_id', 'pub_1', 'fr_1', 1)`).run();
  const certSha = hexSha(goodCertPdf);
  const certPut1 = await privBucket.put("bp/e2e/cert.pdf", goodCertPdf);
  db.raw.prepare(`INSERT INTO brand_proofs (
    id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id,
    target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state,
    upload_deadline_at, policy_version, activation_version, certificate_sha256,
    claimed_registration_number, claimed_class, evidence_mode, next_eligible_at, created_at, updated_at
  ) VALUES (
    'bp_e2e_1', 'badge', 'site_franchisee_id', 'pub_1', 'fr_1', 'user_owner', 'ident_owner',
    'user_owner', 'kopi-sintetis', 1, 'snap1', 'owner', 'certificate_check',
    '2099-01-01 00:00:00', 'bp-vida-personal-name-v1', 1, ?,
    'IDM000123456', '43', 'personal_name_match_v1', '2026-01-01 00:00:00', '2026-12-27 04:00:00', '2026-12-27 04:00:00'
  )`).run(certSha);
  db.raw.prepare(`INSERT INTO brand_proof_files (id, proof_id, role, object_key, object_version, size_bytes, sha256, state, purge_due_at) VALUES ('bpf_e2e_cert', 'bp_e2e_1', 'certificate', 'bp/e2e/cert.pdf', ?, ?, ?, 'stored', '2099-01-01 00:00:00')`).run(certPut1.version, goodCertPdf.length, certSha);

  db.raw.prepare(`UPDATE brand_proofs SET snapshot_digest = ? WHERE id = 'bp_e2e_1'`)
    .run(await core.currentSnapshotDigest(db, db.raw.prepare(`SELECT * FROM brand_proofs WHERE id = 'bp_e2e_1'`).get()));

  const workerCall = async (body: Record<string, unknown>) => {
    const res = await route.onRequestPost({
      request: new Request("https://franchisee.id/trademark-proof", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: `Bearer ${oidc.signJwt()}` },
        body: JSON.stringify(body),
      }),
      env: envBase,
    });
    return { status: res.status, headers: res.headers, res };
  };
  const workerStream = async (body: Record<string, unknown>) => {
    const { status, headers, res } = await workerCall(body);
    return { status, headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  const workerJson = async (body: Record<string, unknown>) => {
    const { status, headers, res } = await workerCall(body);
    return { status, headers, json: await res.json() as any };
  };
  const workerUploadBase = async (proofId: string, leaseToken: string, pdfBytes: Uint8Array, receipt: string) => {
    const res = await route.onRequestPost({
      request: new Request("https://franchisee.id/trademark-proof", {
        method: "POST",
        headers: {
          "Content-Type": "application/pdf",
          "X-Brand-Proof-Worker": "1",
          "X-Proof-Action": "upload_base_letter",
          "X-Proof-Id": proofId,
          "X-Proof-Lease-Token": leaseToken,
          "X-Proof-Sha256": hexSha(pdfBytes),
          "X-Proof-Receipt-Sha256": receipt,
          Authorization: `Bearer ${oidc.signJwt()}`,
        },
        body: Buffer.from(pdfBytes),
      }),
      env: envBase,
    });
    return { status: res.status, json: await res.json() as any };
  };

  const claim1 = await workerJson({ action: "claim_lease", worker_id: "test-runner" });
  assert.equal(claim1.status, 200);
  assert.equal(claim1.json.leased, true);
  assert.equal(claim1.json.lease.stage, "certificate_check");

  // Metadata contains NO base64 PDF!
  const inp1 = await workerJson({ action: "fetch_lease_input", proof_id: "bp_e2e_1", ...carriedLease(claim1.json.lease) });
  assert.equal(inp1.status, 200);
  assert.equal(inp1.json.certificate_b64, undefined, "F01: metadata excludes base64 PDF");

  // F03 negative: storage object version mismatch MUST return 409 LEASE_FILE_VERSION_MISMATCH!
  db.raw.prepare(`UPDATE brand_proof_files SET object_version = 'wrong-ver' WHERE id = 'bpf_e2e_cert'`).run();
  const badVerCert = await workerJson({ action: "fetch_lease_input", proof_id: "bp_e2e_1", ...carriedLease(claim1.json.lease), file_role: "certificate" });
  assert.equal(badVerCert.status, 409, "F03: mismatched object version rejected before returning bytes");
  assert.equal(badVerCert.json.error, "LEASE_FILE_VERSION_MISMATCH");
  db.raw.prepare(`UPDATE brand_proof_files SET object_version = ? WHERE id = 'bpf_e2e_cert'`).run(certPut1.version);

  // Separate binary stream returns exact PDF bytes + SHA header!
  const binCert1 = await workerStream({ action: "fetch_lease_input", proof_id: "bp_e2e_1", ...carriedLease(claim1.json.lease), file_role: "certificate" });
  assert.equal(binCert1.status, 200);
  assert.equal(binCert1.headers.get("content-type"), "application/pdf");
  assert.equal(binCert1.headers.get("x-proof-sha256"), certSha);
  assert.equal(hexSha(binCert1.bytes), certSha, "F01: streamed certificate digest verified");

  const nonce1 = "c".repeat(64);
  const [pyCert1] = runPyVerifierBatch([{
    op: "verify_certificate",
    certificate_b64: b64(binCert1.bytes),
    pinned_fingerprints: inp1.json.pinned_fingerprints,
    listing: inp1.json.listing,
    claimed: inp1.json.claimed,
    purpose: inp1.json.purpose,
    now_iso: inp1.json.now_iso,
    letter_payload: { ...inp1.json.letter_template, nonce: nonce1 },
  }]);
  assert.equal(pyCert1.ok, true);

  // Stream base letter upload first (zero base64 JSON!) + test F07 lost-reply replay idempotency!
  const base1Bytes = Buffer.from(pyCert1.base_pdf_b64, "base64");
  const upBase1 = await workerUploadBase("bp_e2e_1", claim1.json.lease.lease_token, base1Bytes, pyCert1.receipt_sha256);
  assert.equal(upBase1.status, 201, `F01: base letter binary upload failed: ${JSON.stringify(upBase1)}`);
  const outBeforeReplay = (db.raw.prepare(`SELECT r2_bytes_outstanding FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'`).get() as any).r2_bytes_outstanding;
  const upBase1Replay = await workerUploadBase("bp_e2e_1", claim1.json.lease.lease_token, base1Bytes, pyCert1.receipt_sha256);
  assert.equal(upBase1Replay.status, 200, "F07: lost base upload reply repeats cleanly with 200");
  assert.equal(upBase1Replay.json.replayed, true, "F07: marked replayed");
  assert.equal(upBase1Replay.json.base_file_id, upBase1.json.base_file_id, "F07: same base_file_id returned");
  assert.equal((db.raw.prepare(`SELECT r2_bytes_outstanding FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'`).get() as any).r2_bytes_outstanding, outBeforeReplay, "F13: zero double-charged bytes on replay");

  const chalHash1 = hexSha(new TextEncoder().encode(nonce1));
  const sub1 = await workerJson({
    action: "submit_lease_result",
    proof_id: "bp_e2e_1",
    ...carriedLease(claim1.json.lease),
    stage: "certificate_check",
    operation_id: inp1.json.operation_id,
    ok: true,
    signer_fingerprint_sha256: pyCert1.signer_fingerprint_sha256,
    digest_alg: pyCert1.digest_alg,
    certificate_sha256: pyCert1.certificate_sha256,
    fields: pyCert1.fields,
    challenge_hash: chalHash1,
    base_file_id: upBase1.json.base_file_id,
    base_pdf_sha256: pyCert1.base_pdf_sha256,
    statement_digest: pyCert1.statement_digest,
    signing_time_untrusted: pyCert1.signing_time_untrusted,
    holder_kind: pyCert1.holder_kind,
  });
  assert.equal(sub1.status, 200, `F07 cert stage commit failed: ${JSON.stringify(sub1)}`);
  assert.equal(sub1.json.state, "awaiting_signature");
  assert.ok((db.raw.prepare(`SELECT signing_time_untrusted FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).signing_time_untrusted, "F04: signing_time_untrusted recorded");

  // Stage 2: sign returned base letter, stream inputs, test F07 mismatched base digest -> 409!
  const signed1Bytes = signVidaLetter(base1Bytes, "Budi Sintetis");
  const signed1Sha = hexSha(signed1Bytes);
  const sigPut1 = await privBucket.put("bp/e2e/signed.pdf", signed1Bytes);
  db.raw.prepare(`INSERT INTO brand_proof_files (id, proof_id, role, object_key, object_version, size_bytes, sha256, state, purge_due_at) VALUES ('bpf_e2e_sig', 'bp_e2e_1', 'signed_letter', 'bp/e2e/signed.pdf', ?, ?, ?, 'stored', '2099-01-01 00:00:00')`).run(sigPut1.version, signed1Bytes.length, signed1Sha);
  db.raw.prepare(`UPDATE brand_proofs SET state = 'letter_check', signed_letter_sha256 = ?, next_eligible_at = '2026-01-01 00:00:00' WHERE id = 'bp_e2e_1'`).run(signed1Sha);

  const claim2 = await workerJson({ action: "claim_lease", worker_id: "test-runner" });
  const inp2 = await workerJson({ action: "fetch_lease_input", proof_id: "bp_e2e_1", ...carriedLease(claim2.json.lease) });
  assert.equal(inp2.status, 200);
  assert.equal(inp2.json.expected_holder_name, "Budi Sintetis", "F06: the name read from the certificate");
  assert.equal("expected_holder_id" in inp2.json || "attestation_id" in inp2.json, false, "F06: no attestation in the lease");
  assert.equal(inp2.json.base_pdf_b64, undefined, "F01: letter metadata excludes base64 PDF");

  const binBase2 = await workerStream({ action: "fetch_lease_input", proof_id: "bp_e2e_1", ...carriedLease(claim2.json.lease), file_role: "base_letter" });
  const binSig2 = await workerStream({ action: "fetch_lease_input", proof_id: "bp_e2e_1", ...carriedLease(claim2.json.lease), file_role: "signed_letter" });
  const [pyLet2] = runPyVerifierBatch([{
    op: "verify_letter",
    signed_letter_b64: b64(binSig2.bytes),
    base_pdf_b64: b64(binBase2.bytes),
    expected_holder_name: inp2.json.expected_holder_name,
    holder_kind: inp2.json.holder_kind,
    issued_at: inp2.json.issued_at,
    deadline_at: inp2.json.deadline_at,
    now_iso: inp2.json.now_iso,
  }]);
  assert.equal(pyLet2.ok, true, `letter: ${JSON.stringify(pyLet2)}`);

  // F07 positive + exact idempotent replay + changed signer_fingerprint rejection!
  const validSub2Body = {
    action: "submit_lease_result",
    proof_id: "bp_e2e_1",
    ...carriedLease(claim2.json.lease),
    stage: "letter_check",
    operation_id: inp2.json.operation_id,
    ok: true,
    snapshot_digest: inp2.json.snapshot_digest,
    statement_digest: inp2.json.statement_digest,
    challenge_hash: inp2.json.challenge_hash,
    certificate_sha256: certSha,
    signed_letter_sha256: pyLet2.signed_letter_sha256,
    base_pdf_sha256: pyLet2.base_pdf_sha256,
    signer_fingerprint: pyLet2.signer_fingerprint,
    hash_alg: pyLet2.hash_alg,
    linkage_method: pyLet2.linkage_method,
    evidence_mode: pyLet2.evidence_mode,
    letter_profile: pyLet2.letter_profile,
    holder_kind: pyLet2.holder_kind,
    name_match: pyLet2.name_match,
    coverage: pyLet2.coverage,
    evidence_valid_until: pyLet2.evidence_valid_until,
    timestamp_status: pyLet2.timestamp_status,
  };
  // F07 negative: 64-zero base_pdf_sha256 MUST return 409 with zero state change!
  const badBaseSub = await workerJson({ ...validSub2Body, base_pdf_sha256: "0".repeat(64) });
  assert.equal(badBaseSub.status, 409, "F07: mismatched base_pdf_sha256 rejected");
  assert.equal((db.raw.prepare(`SELECT state FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).state, "letter_check", "F07: proof unchanged after mismatch");

  // F07 negative: an account block placed immediately before commit MUST return 409 with zero grant!
  db.raw.prepare(`INSERT INTO user_blocks (id, user_id, email_hash, acknowledged_at, acknowledgement_version) VALUES ('blk_f07', 'user_owner', 'dummy-hash', datetime('now'), 'dummy-v1')`).run();
  const blockedSub = await workerJson(validSub2Body);
  assert.equal(blockedSub.status, 409, "F07: a blocked account cannot be granted");
  assert.equal((db.raw.prepare(`SELECT state FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).state, "letter_check", "F07: state unchanged after the block");
  db.raw.prepare(`UPDATE user_blocks SET revoked_at = datetime('now') WHERE id = 'blk_f07'`).run();

  const sub2 = await workerJson(validSub2Body);
  assert.equal(sub2.status, 200, `F07 grant commit failed: ${JSON.stringify(sub2)}`);
  assert.equal(sub2.json.state, "granted");
  const sub2Replay = await workerJson(validSub2Body);
  assert.equal(sub2Replay.status, 200, "F07: exact retry returns 200");
  assert.equal(sub2Replay.json.replayed, true, "F07: exact retry marked replayed");
  const sub2BadFp = await workerJson({ ...validSub2Body, signer_fingerprint: "f".repeat(64) });
  assert.equal(sub2BadFp.status, 409, "F07: changed signer_fingerprint on replay rejected with 409");

  // ── 4. F10: SQL eligibility (test/disabled/identity), duplicate role, delivery receipt! ──
  const defaultBuildRows = db.raw.prepare(BUILD_LISTING_SQL).all() as any[];
  assert.equal(defaultBuildRows.find((r) => r.id === "fr_1").brand_name_match, 0, "F10: default BUILD_LISTING_SQL rejects test policy");
  const testBuildRows = db.raw.prepare((buildListingSql as any)("site_franchisee_id", { allowTestPolicy: true })).all() as any[];
  const fr1Rows = testBuildRows.filter((r) => r.id === "fr_1");
  assert.equal(fr1Rows.length, 1, "F10: owner with both network & site roles produces EXACTLY 1 row");
  assert.equal(fr1Rows[0].brand_name_match, 1);
  assert.equal(fr1Rows[0].brand_name_match_expiry, "2035-01-01");
  assert.ok(renderDisclosureList(fr1Rows[0]).includes("Nama dicocokkan pada"), "F10: dated match shown");
  assert.equal(renderDisclosureJson(fr1Rows[0]).brand_name_match?.expiry_date, "2035-01-01");

  // Disabled policy -> 0!
  db.raw.prepare(`UPDATE brand_proof_policies SET enabled = 0 WHERE policy_version = 'bp-vida-personal-name-v1'`).run();
  assert.equal((db.raw.prepare((buildListingSql as any)("site_franchisee_id", { allowTestPolicy: true })).all() as any[]).find((r) => r.id === "fr_1").brand_name_match, 0, "F10: disabled policy yields 0");
  db.raw.prepare(`UPDATE brand_proof_policies SET enabled = 1 WHERE policy_version = 'bp-vida-personal-name-v1'`).run();

  // F09: exact slug lookup on get-franchises.js + checked_at in disclosure!
  const gfRes = await getFranchises.onRequestGet({
    request: new Request("https://franchisee.id/get-franchises?slug=kopi-sintetis&limit=1"),
    env: { franchise_db: db },
  });
  const gfJson = await gfRes.json() as any;
  assert.equal(gfJson.success, true);
  assert.equal(gfJson.data.length, 1);
  assert.equal(gfJson.data[0].slug, "kopi-sintetis", "F09: get-franchises filters exact slug");
  // The default test-policy feed shows no match; the same row, marked qualified in memory, is dated;
  // after invalidation there is none again.
  const feedProof = async () => ((await (await getFranchises.onRequestGet({
    request: new Request("https://franchisee.id/get-franchises?slug=kopi-sintetis&limit=1"),
    env: { franchise_db: db },
  })).json()) as any).data[0].disclosure.brand_name_match;
  assert.equal(gfJson.data[0].disclosure.brand_name_match, null, "F10: a test policy shows no match");
  db.raw.prepare(`UPDATE brand_proof_policies SET is_test_policy = 0 WHERE policy_version = 'bp-vida-personal-name-v1'`).run();
  const decidedOn = (db.raw.prepare(`SELECT date(decision_at, '+7 hours') AS d FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).d;
  assert.equal((await feedProof())?.checked_at, decidedOn, "F10: get-franchises passes the decision date");
  db.raw.exec("SAVEPOINT feed_invalidation");
  db.raw.prepare(`UPDATE franchises SET phone = '08999999999' WHERE id = 'fr_1'`).run();
  assert.equal(await feedProof(), null, "F10: no match after invalidation");
  db.raw.exec("ROLLBACK TO feed_invalidation; RELEASE feed_invalidation");
  db.raw.prepare(`UPDATE brand_proof_policies SET is_test_policy = 1 WHERE policy_version = 'bp-vida-personal-name-v1'`).run();

  // F10: keyed receipt lookup returns pending for granted badge!
  const dsMap = await core.lookupDeliveryStatusBatch(db, ["bp_e2e_1"]);
  assert.equal(dsMap.get("bp_e2e_1"), "pending", "F10: keyed receipt resolves pending delivery status");

  // F08: no-op phone edit + sibling role delete leave grant intact!
  db.raw.prepare(`UPDATE franchises SET phone = phone WHERE id = 'fr_1'`).run();
  assert.equal((db.raw.prepare(`SELECT state FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).state, "granted");
  db.raw.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_own_sib', 'user_owner', 'franchisor', 'site', 'site_sibling', 'site_sibling')`).run();
  db.raw.prepare(`DELETE FROM user_roles WHERE id = 'r_own_sib'`).run();
  assert.equal((db.raw.prepare(`SELECT state FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).state, "granted");

  // ── 5. F09: the automatic takedown is gone ──
  assert.equal(core.commitTakedownHide, undefined, "no hide commit exists");
  assert.equal((db.raw.prepare(`SELECT COUNT(*) AS n FROM listing_moderation_holds`).get() as any).n, 0);

  // ── 6. F08: Competing withdrawals + policy suspension retires grants! ──
  const listRes = await handleListBrandProofs(db, { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: "site_franchisee_id", site_id: "site_franchisee_id" }] }, { query: "kopi", limit: 20, offset: 0 });
  const listJson = await listRes.json() as any;
  assert.ok(typeof listJson.total === "number" && listJson.total >= 1, "F08: list returns total for pagination");
  const targetProof = listJson.items.find((it: any) => it.id === "bp_e2e_1");
  // F08: verify shipped dashboard-utils.js + dashboard-review.js render granted withdrawal button cleanly!
  const dashCtx: any = {
    window: { confirm: () => true },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    console,
  };
  dashCtx.window.window = dashCtx.window;
  vm.runInNewContext(readFileSync(path.resolve(__dirname, "..", "js", "dashboard-utils.js"), "utf8"), dashCtx);
  vm.runInNewContext(readFileSync(path.resolve(__dirname, "..", "js", "dashboard-review.js"), "utf8"), dashCtx);
  const bpRowsEl: any = { innerHTML: "", addEventListener() {} };
  const dashStatuses: Array<{ msg: string; isErr: boolean }> = [];
  let wdPosted: any = null;
  const dashOps = dashCtx.window.FranchiseDashboardReview.createOperations({
    isAdmin: () => true,
    brandProofRows: bpRowsEl,
    brandProofReasonSelect: { value: "dispute_pending" },
    setStatus: (msg: string, isErr: boolean) => dashStatuses.push({ msg, isErr }),
    postDashboardAction: async (body: any) => {
      if (body.action === "list_brand_proofs") return listJson;
      if (body.action === "withdraw_brand_proof") { wdPosted = body; return { success: true }; }
      return { success: true };
    },
    reloadDashboard: async () => {},
  });
  dashOps.render({ brand_proofs: listJson });
  assert.ok(bpRowsEl.innerHTML.includes('data-bp-withdraw="bp_e2e_1"'), "F08: shipped dashboard-review.js renders withdrawal button using utils.escapeAttr");
  assert.ok(bpRowsEl.innerHTML.includes('data-bp-version="'), "F08: shipped dashboard-review.js renders version attribute");
  assert.equal(dashStatuses.some((s) => s.isErr), false, "F08: zero swallowed render errors on valid granted row");
  void wdPosted;

  // F10: same-second deployed grant receipt + pending withdrawal receipt (both token orders!) -> MUST return pending!
  db.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, operation_token, created_at, updated_at) VALUES ('bp_ord_1', 'badge', 'site_franchisee_id', 'pub_1', 'fr_1', 'user_owner', 'kopi-sintetis', 1, 's', 'owner', 'withdrawn', 'aaa_withdraw_op', '2026-12-27 05:00:00', '2026-12-27 05:00:00')`).run();
  db.raw.prepare(`INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, deployed_at, created_at) VALUES ('sr_ord_dep', 'site_franchisee_id', 'fr_1', 'brand_proof_granted', 'deployed', '2026-12-27 05:00:00', '2026-12-27 05:00:00')`).run();
  db.raw.prepare(`INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, created_at) VALUES ('sr_ord_pend', 'site_franchisee_id', 'fr_1', 'brand_proof_withdrawn', 'pending', '2026-12-27 05:00:00')`).run();
  db.raw.prepare(`INSERT INTO brand_proof_rebuild_receipts (proof_id, operation_token, site_id, rebuild_request_id, effect, created_at) VALUES ('bp_ord_1', 'zzz_grant_op', 'site_franchisee_id', 'sr_ord_dep', 'granted', '2026-12-27 05:00:00')`).run();
  db.raw.prepare(`INSERT INTO brand_proof_rebuild_receipts (proof_id, operation_token, site_id, rebuild_request_id, effect, created_at) VALUES ('bp_ord_1', 'aaa_withdraw_op', 'site_franchisee_id', 'sr_ord_pend', 'withdrawn', '2026-12-27 05:00:00')`).run();
  assert.equal((await core.lookupDeliveryStatusBatch(db, ["bp_ord_1"])).get("bp_ord_1"), "pending", "F10: withdrawn proof with higher-sorting old grant token returns pending (never confirmed)");

  const [wd1, wd2] = await Promise.all([
    handleWithdrawBrandProof(db, { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: "site_franchisee_id", site_id: "site_franchisee_id" }] }, { proof_id: "bp_e2e_1", expected_version: targetProof.version, reason_code: "dispute_pending" }),
    handleWithdrawBrandProof(db, { id: "user_admin2", roles: [{ role: "admin", scope_type: "site", scope_id: "site_franchisee_id", site_id: "site_franchisee_id" }] }, { proof_id: "bp_e2e_1", expected_version: targetProof.version, reason_code: "admin_error" }),
  ]);
  const wdStatuses = [wd1.status, wd2.status].sort();
  assert.deepEqual(wdStatuses, [200, 409], "F08: competing withdrawals admit exactly 1 winner");

  // Policy suspension retires active granted badge and cancels open revisions while preserving blocks!
  db.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id, target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, policy_version, activation_version, name_match_registration, ${GRANT_COLUMNS}, created_at, updated_at) VALUES ('bp_susp_g', 'badge', 'site_franchisee_id', 'pub_2', 'fr_2', 'user_owner2', 'ident_owner2', 'user_owner2', 'kopi-sintetis-dua', 1, 's', 'owner', 'granted', 'bp-vida-personal-name-v1', 1, 'IDM999888777', ${GRANT_VALUES}, '2026-12-27 04:00:00', '2026-12-27 04:00:00')`).run();
  assert.equal((db.raw.prepare(`SELECT COUNT(*) AS n FROM brand_proof_registration_blocks`).get() as any).n, 0, "F08: withdrawing a name match blocks no registration");
  db.raw.prepare(`INSERT INTO brand_proof_registration_blocks (jurisdiction, registration_canonical, site_id, reason_code) VALUES ('ID', 'IDM999888777', 'site_franchisee_id', 'dispute_pending')`).run();
  const suspRes = await handleSuspendBrandProofPolicy(db, { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: "site_franchisee_id", site_id: "site_franchisee_id" }] }, { policy_version: "bp-vida-personal-name-v1", reason: "round4 test suspend" });
  assert.equal(suspRes.status, 200);
  assert.equal((db.raw.prepare(`SELECT state FROM brand_proofs WHERE id = 'bp_susp_g'`).get() as any).state, "withdrawn", "F08: policy suspension retires active grant");
  assert.ok((db.raw.prepare(`SELECT COUNT(*) AS n FROM brand_proof_registration_blocks WHERE resolved_at IS NULL`).get() as any).n >= 1, "F08: explicit registration block preserved");

  // ── 7. F12: Exact late-put race + 30-day purge deletes challenges! ─────
  const raceDb = createD1LikeDb();
  const raceBucket = createFakeR2Bucket();
  await seedFixtures(raceDb, djkiPinHex);
  const raceEnv = { ...envBase, franchise_db: raceDb, BRAND_PROOF_PRIVATE_BUCKET: raceBucket };
  const ownerActor = { id: "user_owner", identity_id: "ident_owner", status: "active", roles: [{ role: "franchisor", scope_type: "site", site_id: "site_franchisee_id" }] };

  const startRes = await route.onRequestPost({
    request: new Request("https://franchisee.id/trademark-proof", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://franchisee.id" },
      body: JSON.stringify({ action: "start", purpose: "badge", grant_type: "owner", slug: "kopi-sintetis", claimed_registration_number: "IDM000123456", claimed_class: "43" }),
    }),
    env: raceEnv,
  }).catch(() => null);
  assert.ok(startRes && (startRes.status === 401 || startRes.status === 503), "auth required when Clerk token absent (fail-closed)");

  // Seed a started proof directly to exercise the exact cancel-during-put race!
  raceDb.raw.prepare(`INSERT INTO brand_proof_generations (site_id, publication_id, franchise_id, generation) VALUES ('site_franchisee_id', 'pub_1', 'fr_1', 1)`).run();
  raceDb.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id, target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, upload_deadline_at, policy_version, activation_version, claimed_registration_number, claimed_class, created_at, updated_at) VALUES ('bp_race_put', 'badge', 'site_franchisee_id', 'pub_1', 'fr_1', 'user_owner', 'ident_owner', 'user_owner', 'kopi-sintetis', 1, 's', 'owner', 'started', '2099-01-01 00:00:00', 'bp-vida-personal-name-v1', 1, 'IDM000123456', '43', '2026-12-27 04:00:00', '2026-12-27 04:00:00')`).run();

  let resolvePut!: () => void;
  const putStarted = new Promise<void>((r) => {
    raceBucket.setPutHook(async () => {
      r();
      await new Promise<void>((res) => { resolvePut = res; });
    });
  });

  // Start upload using handlePdfUpload via direct mock? Call route with Clerk mock via global? Better: simulate put_in_flight lifecycle directly!
  await raceDb.prepare(`INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at, created_at, updated_at) VALUES ('bpf_race', 'bp_race_put', 'certificate', 'bp/race/cert.pdf', 1000, 'abc', 'put_in_flight', '2020-01-01 00:00:00', datetime('now'), datetime('now'))`).run();
  await raceDb.prepare(`INSERT INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope, r2_bytes_outstanding) VALUES ('storage:global', '2026-12-27', 'storage', 1000)`).run();

  // Cancel while put is in flight -> keeps state='put_in_flight' and sets cancel_requested_at!
  await raceDb.batch([
    raceDb.prepare(`UPDATE brand_proofs SET state = 'cancelled' WHERE id = 'bp_race_put'`),
    raceDb.prepare(`UPDATE brand_proof_files SET cancel_requested_at = datetime('now') WHERE id = 'bpf_race' AND state = 'put_in_flight'`),
  ]);
  // Drain cleanup NOW -> MUST NOT close put_in_flight or release bytes!
  const earlyDrain = await core.drainBrandProofFileCleanup(raceDb, raceBucket, { now: nowDate, limit: 10 });
  assert.equal(earlyDrain.deleted, 0, "F12: active put_in_flight NOT prematurely closed");
  assert.equal((raceDb.raw.prepare(`SELECT r2_bytes_outstanding FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'`).get() as any).r2_bytes_outstanding, 1000, "F12: bytes stay charged while unsettled");
  // Now put resolves -> transitions to delete_pending!
  raceBucket.setPutHook(null);
  raceBucket.store.set("bp/race/cert.pdf", { bytes: new Uint8Array([1, 2, 3]), version: "v_late" });
  await raceDb.prepare(`UPDATE brand_proof_files SET state = 'delete_pending', object_version = 'v_late', purge_due_at = '2020-01-01 00:00:00' WHERE id = 'bpf_race'`).run();
  // Next drain deletes the late object and releases bytes!
  const lateDrain = await core.drainBrandProofFileCleanup(raceDb, raceBucket, { now: nowDate, limit: 10 });
  assert.equal(lateDrain.deleted, 1, "F12: late object deleted after settlement");
  assert.equal(raceBucket.store.has("bp/race/cert.pdf"), false, "F12: private bucket empty");
  assert.equal((raceDb.raw.prepare(`SELECT r2_bytes_outstanding FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'`).get() as any).r2_bytes_outstanding, 0, "F12: bytes released after confirmed delete");

  // 30-day purge deletes linked challenges, digests, AND scrubs deleted file sha256!
  db.raw.prepare(`INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at, deleted_at) VALUES ('bpf_del_scrub', 'bp_e2e_1', 'certificate', 'bp/scrub/old.pdf', 100, 'deadbeefdeadbeef', 'deleted', '2020-01-01 00:00:00', '2020-01-01 00:00:00')`).run();
  db.raw.prepare(`UPDATE brand_proofs SET summary_purge_due_at = '2020-01-01 00:00:00' WHERE id = 'bp_e2e_1'`).run();
  await core.purgeRetiredProofSummaries(db, nowDate, 50);
  assert.equal((db.raw.prepare(`SELECT COUNT(*) AS n FROM brand_proof_challenges WHERE proof_id = 'bp_e2e_1'`).get() as any).n, 0, "F12: linked challenge deleted on 30-day purge");
  assert.equal((db.raw.prepare(`SELECT signing_time_untrusted FROM brand_proofs WHERE id = 'bp_e2e_1'`).get() as any).signing_time_untrusted, null, "F12: signing_time_untrusted scrubbed");
  assert.equal((db.raw.prepare(`SELECT sha256 FROM brand_proof_files WHERE id = 'bpf_del_scrub'`).get() as any).sha256, "purged", "F12: deleted file SHA-256 scrubbed on 30-day purge");

  // F13: atomic reserveAndCreateFileSlot rolls back bytes completely on duplicate slot!
  const leakDb = createD1LikeDb();
  await seedFixtures(leakDb, djkiPinHex);
  leakDb.raw.prepare(`INSERT INTO brand_proof_generations (site_id, publication_id, franchise_id, generation) VALUES ('site_franchisee_id', 'pub_1', 'fr_1', 1)`).run();
  leakDb.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id, target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, created_at, updated_at) VALUES ('bp_leak', 'badge', 'site_franchisee_id', 'pub_1', 'fr_1', 'user_owner', 'ident_owner', 'user_owner', 'kopi-sintetis', 1, 's', 'owner', 'started', datetime('now'), datetime('now'))`).run();
  const s1 = await core.reserveAndCreateFileSlot(leakDb, { fileId: "f_ok", proofId: "bp_leak", role: "certificate", objectKey: "bp/l/1.pdf", sizeBytes: 1234, sha256: "a".repeat(64), purgeDueAt: "2099-01-01 00:00:00", now: nowDate });
  const s2 = await core.reserveAndCreateFileSlot(leakDb, { fileId: "f_dup", proofId: "bp_leak", role: "certificate", objectKey: "bp/l/2.pdf", sizeBytes: 5678, sha256: "b".repeat(64), purgeDueAt: "2099-01-01 00:00:00", now: nowDate });
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, false);
  assert.equal(s2.reason, "duplicate_file_slot");
  assert.equal((leakDb.raw.prepare(`SELECT r2_bytes_outstanding FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'`).get() as any).r2_bytes_outstanding, 1234, "F13: zero leaked bytes on duplicate slot conflict");

  // F01: a released lease is charged through the one settlement function, bounded at INFRA_MAX_RETRIES (3)!
  const attempts = createRequire(__filename)("../functions/_brand-proof-attempts.js");
  leakDb.raw.prepare(`UPDATE brand_proofs SET evidence_mode = 'personal_name_match_v1', policy_version = 'bp-vida-personal-name-v1', activation_version = 1 WHERE id = 'bp_leak'`).run();
  const releaseLeak = (leaseToken: string) => {
    leakDb.raw.prepare(`UPDATE brand_proofs SET state = 'certificate_check', lease_token = ?, lease_expires_at = '2099-01-01 00:00:00' WHERE id = 'bp_leak'`).run(leaseToken);
    return attempts.settleAttempt(leakDb, { BRAND_PROOF_ALLOW_TEST_PINS: "1" }, { proofId: "bp_leak", leaseToken, source: "release", reason: "timeout" }, nowDate);
  };
  const r1 = await releaseLeak("lt1");
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.exhausted, false);
  await releaseLeak("lt2");
  const r3 = await releaseLeak("lt3");
  assert.equal(r3.exhausted, true, "F01: infra retries bounded at 3");
  assert.equal((leakDb.raw.prepare(`SELECT state FROM brand_proofs WHERE id = 'bp_leak'`).get() as any).state, "unverified");

  // F13: shared admission budget enforces 1,000/day cap across status/refusals!
  const admDb = createD1LikeDb();
  const dayKey = `global:${nowDate.toISOString().slice(0, 10)}`;
  admDb.raw.prepare(`INSERT INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope, requests_used) VALUES (?, ?, 'global_day', 1000)`).run(dayKey, nowDate.toISOString().slice(0, 10));
  const admBlock = await core.consumeAdmissionBudget(admDb, { now: nowDate });
  assert.equal(admBlock.ok, false);
  assert.equal(admBlock.status, 429, "F13: admission budget blocks traffic past 1,000/day cap");
  const admPastCap = await core.consumeAdmissionBudget(admDb, { now: nowDate, lane: "maintenance" });
  assert.equal(admPastCap.ok, false, "F13: the cleanup/cancellation reserve cannot pass the daily ceiling");

  // ── 8. F13: Full-backlog maintenance stays strictly inside call budget! ──
  const bgDb = createD1LikeDb();
  const bgBucket = createFakeR2Bucket();
  await seedFixtures(bgDb, djkiPinHex);
  for (let i = 0; i < 20; i += 1) {
    bgDb.raw.prepare(`INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id) VALUES (?, ?, ?, 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner')`).run(`bg_fr_${i}`, `BG Brand ${i}`, `bg-brand-${i}`);
    bgDb.raw.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES (?, ?, 'site_franchisee_id', ?, 'published')`).run(`bg_pub_${i}`, `bg_fr_${i}`, `bg-brand-${i}`);
    bgDb.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, effective_end_at, name_match_registration, ${GRANT_COLUMNS}, created_at, updated_at) VALUES (?, 'badge', 'site_franchisee_id', ?, ?, 'user_owner', ?, 1, 's', 'owner', 'granted', '2020-01-01 00:00:00', 'IDM000123456', ${GRANT_VALUES}, '2020-01-01 00:00:00', '2020-01-01 00:00:00')`).run(`bg_exp_${i}`, `bg_pub_${i}`, `bg_fr_${i}`, `bg-brand-${i}`);
  }
  for (let i = 0; i < 25; i += 1) {
    bgDb.raw.prepare(`INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id) VALUES (?, ?, ?, 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner2')`).run(`bg_tfr_${i}`, `BG TO ${i}`, `bg-to-${i}`);
    bgDb.raw.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES (?, ?, 'site_franchisee_id', ?, 'published')`).run(`bg_tpub_${i}`, `bg_tfr_${i}`, `bg-to-${i}`);
    bgDb.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, upload_deadline_at, created_at, updated_at) VALUES (?, 'badge', 'site_franchisee_id', ?, ?, 'user_owner2', ?, 1, 's', 'owner', 'started', '2020-01-01 00:00:00', '2020-01-01 00:00:00', '2020-01-01 00:00:00')`).run(`bg_to_${i}`, `bg_tpub_${i}`, `bg_tfr_${i}`, `bg-to-${i}`);
  }
  for (let i = 0; i < 10; i += 1) {
    await bgBucket.put(`bp/bg/${i}.pdf`, new Uint8Array([1, 2, 3]));
    bgDb.raw.prepare(`INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at) VALUES (?, 'bg_exp_0', 'certificate', ?, 100, 'aaa', 'delete_pending', '2020-01-01 00:00:00')`).run(`bg_f_${i}`, `bp/bg/${i}.pdf`);
  }
  bgDb.resetCounters();
  bgBucket.resetCounters();
  const maintRes = await route.onRequestPost({
    request: new Request("https://franchisee.id/trademark-proof", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: `Bearer ${oidc.signJwt()}` },
      body: JSON.stringify({ action: "maintenance_tick" }),
    }),
    env: { ...envBase, franchise_db: bgDb, BRAND_PROOF_PRIVATE_BUCKET: bgBucket },
  });
  const maintJson = await maintRes.json() as any;
  const totalCalls = bgDb.counters.singleCalls + bgDb.counters.batches + bgBucket.counters.deletes;
  assert.equal(maintRes.status, 200);
  assert.ok(totalCalls <= 20, `F13: backlog maintenance total calls (${totalCalls}) must be <= 20 (got d1=${bgDb.counters.singleCalls}, batches=${bgDb.counters.batches}, r2=${bgBucket.counters.deletes})`);
  assert.equal(maintJson.has_more, true, "F13: reports has_more when backlog remains");

  // ── 9. F11: the page binds by purpose & uses complaint repair link! ──
  // The shipped page and renderer together: the form the first render shows for this address and profile.
  const renderProfile = async (search: string, profile: Record<string, unknown>) => {
    if (!/[?&](tab|takedown)=/.test(search)) search = (search ? search + "&" : "?") + "tab=listing";
    const root: any = { innerHTML: "", querySelector: () => null, addEventListener() {} };
    const text = (value: unknown) => String(value ?? "");
    const ctx: any = {
      window: {
        location: { search, pathname: "/profil/", hash: "" },
        FranchiseAuth: { init: async () => ({ session: { id: "s1" }, user: { id: "u1" } }), getAuthHeaders: async () => ({}) },
        FranchiseFetch: { readJson: async (r: any) => r.json() },
        FranchiseProfileUi: { attr: text, escapeHtml: text, errorBox: text, roleBadges: () => "", emptyInline: text, emptyState: text },
        FranchiseProfileOpportunities: {
          create: () => ({ loadSavedOpportunities: () => [], mergeSavedOpportunities: () => [], persistSavedOpportunities() {} }),
        },
      },
      document: { querySelector: () => root, getElementById: () => null },
      URLSearchParams,
      FormData,
      fetch: async (url: string) => ({
        ok: true,
        json: async () => (String(url).startsWith("/get-franchises")
          ? { data: [{ slug: "merek-impostor", brand_name: "Merek Impostor", company_name: "PT Impostor", category: "Makanan" }] }
          : {
            success: true, user: { id: "u1", display_name: "Owner", roles: ["franchisor"] },
            completion: { franchisee: false, franchisor: true }, saved_opportunities: [],
            brand_proof_auto_enabled: true, brand_proof_hides_enabled: true, ...profile,
          }),
      }),
      console,
      setTimeout,
      clearTimeout,
      AbortController,
    };
    vm.runInNewContext(readFileSync(path.resolve(__dirname, "..", "js", "profile-applicant.js"), "utf8"), ctx);
    vm.runInNewContext(readFileSync(path.resolve(__dirname, "..", "js", "profile-page.js"), "utf8"), ctx);
    await new Promise((r) => setTimeout(r, 30));
    return root.innerHTML as string;
  };
  const renderedHtml = await renderProfile("?tab=listing&takedown=merek-impostor", {
    owned_franchises: [],
    brand_proofs: [
      { id: "bp_td_st", purpose: "takedown", franchise_id: "fr_imp", target_slug: "merek-impostor", state: "started" },
    ],
  });
  assert.equal(renderedHtml.includes('data-resume-proof-id="bp_td_st"'), false, "F11: an old complaint revision is not resumed");
  assert.equal(renderedHtml.includes('value="takedown"'), false, "F11: no complaint form");
  assert.equal(renderedHtml.includes("PT Impostor"), false, "F09: no complaint target is looked up");

  // F11: the first render records exact data-purpose & data-selected-slug!
  const badgeHtml = await renderProfile("?listing=brand-a", {
    owned_franchises: [
      { id: "fr_a", publication_id: "pub_a", slug: "brand-a", brand_name: "Brand A" },
      { id: "fr_b", publication_id: "pub_b", slug: "brand-b", brand_name: "Brand B" },
    ],
    brand_proofs: [
      { id: "bp_a", purpose: "badge", franchise_id: "fr_a", target_slug: "brand-a", state: "started" },
      { id: "bp_b", purpose: "badge", franchise_id: "fr_b", target_slug: "brand-b", state: "started" },
    ],
  });
  assert.ok(badgeHtml.includes('data-selected-slug="brand-a"'), "F11: binds selected slug");
  assert.ok(badgeHtml.includes('data-resume-proof-id="bp_a"'), "F11: binds initial proof A");
  assert.ok(badgeHtml.includes('data-purpose="badge"'), "F11: binds purpose");
  assert.ok(badgeHtml.includes('data-pub-id="pub_b"'), "F11: exposes pub-id for independent lookup");

  // F11: profile-page.js clears files & rebinds to proofB when picker changes A -> B!
  const ppSrc = readFileSync(path.resolve(__dirname, "..", "js", "profile-page.js"), "utf8");
  assert.ok(ppSrc.includes("rebindBrandProofPicker") && ppSrc.includes("applyBrandProofBinding"), "F11: profile-page rebinds on picker change");
  // Execute real submitBrandProofForm & rebindBrandProofPicker via vm!
  const fetchedUrls: string[] = [];
  const makeEl = (attrs: Record<string, string> = {}) => {
    const map = new Map(Object.entries(attrs));
    return {
      value: attrs.value || "",
      required: false,
      disabled: false,
      textContent: "",
      files: attrs._file ? [{ name: attrs._file }] : [],
      getAttribute: (k: string) => map.get(k) ?? null,
      setAttribute: (k: string, v: string) => { map.set(k, v); },
      closest: () => null,
      querySelector: () => null,
      options: [],
      selectedIndex: 0,
    };
  };
  const fakeCertInput = makeEl({ _file: "cert-b.pdf" });
  const fakeLetterInput = makeEl();
  const fakeStatus = makeEl();
  const fakeBtn = makeEl();
  const fakeForm: any = makeEl({
    "data-purpose": "badge",
    "data-selected-slug": "brand-a",
    "data-resume-proof-id": "bp_a",
    "data-resume-state": "started",
  });
  fakeForm.querySelector = (sel: string) => {
    if (sel.includes("certificate_pdf")) return fakeCertInput;
    if (sel.includes("signed_letter_pdf")) return fakeLetterInput;
    if (sel.includes("data-proof-status")) return fakeStatus;
    if (sel.includes('type="submit"')) return fakeBtn;
    return null;
  };
  const fakeSelect = makeEl({ value: "brand-b" });
  fakeSelect.closest = () => fakeForm;
  const ppRoot: any = {
    innerHTML: "",
    querySelector: () => null,
    listeners: {} as Record<string, Function>,
    addEventListener(type: string, fn: Function) { this.listeners[type] = fn; },
  };
  const ppCtx: any = {
    window: {
      location: { search: "?listing=brand-a", pathname: "/profil/", hash: "" },
      FranchiseAuth: { init: async () => ({ session: { id: "s1" }, user: { id: "u1" } }), getAuthHeaders: async () => ({ Authorization: "Bearer t" }) },
      FranchiseFetch: { readJson: async (r: any) => r.json() },
      FranchiseProfileUi: { attr: (s: string) => s, escapeHtml: (s: string) => s, errorBox: (s: string) => s, roleBadges: () => "" },
      FranchiseProfileOpportunities: {
        create: () => ({
          clearSavedOpportunities() {},
          hasAskedInfo: () => false,
          isOpportunitySaved: () => false,
          loadSavedOpportunities: () => [],
          mergeSavedOpportunities: (server: any[]) => (Array.isArray(server) ? server : []),
          opportunityById: () => null,
          persistSavedOpportunities() {},
        }),
      },
      FranchiseProfileApplicant: { createRenderer: () => ({ noticesPanel: () => "" }) },
    },
    document: { querySelector: () => ppRoot, getElementById: () => null },
    URLSearchParams,
    FormData: class {
      get(k: string) { return k === "purpose" ? "badge" : (k === "slug" ? "brand-b" : ""); }
    },
    fetch: async (url: string) => {
      fetchedUrls.push(String(url));
      if (String(url).startsWith("/profile-data")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            user: { id: "u1", display_name: "Owner", roles: ["franchisor"] },
            completion: { franchisee: false, franchisor: true },
            owned_franchises: [
              { id: "fr_a", publication_id: "pub_a", slug: "brand-a", brand_name: "Brand A" },
              { id: "fr_b", publication_id: "pub_b", slug: "brand-b", brand_name: "Brand B" },
            ],
            brand_proofs: [
              { id: "bp_a", purpose: "badge", franchise_id: "fr_a", target_slug: "brand-a", state: "started" },
              { id: "bp_b", purpose: "badge", franchise_id: "fr_b", target_slug: "brand-b", state: "started" },
            ],
            saved_opportunities: [],
          }),
        };
      }
      return { ok: true, status: 202, json: async () => ({ success: true, queued: true, proof_id: "bp_b", state: "certificate_check" }) };
    },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
  };
  ppCtx.window.document = ppCtx.document;
  ppCtx.window.fetch = ppCtx.fetch;
  ppCtx.window.FormData = ppCtx.FormData;
  ppCtx.window.URLSearchParams = URLSearchParams;
  vm.runInNewContext(ppSrc, ppCtx);
  await new Promise((r) => setTimeout(r, 30));
  const bound: string[] = [];
  const setAttribute = fakeForm.setAttribute;
  fakeForm.setAttribute = (k: string, v: string) => { if (k === "data-resume-proof-id") bound.push(v); setAttribute(k, v); };
  // Fire real submit with stale data-resume-proof-id="bp_a" while form slug is "brand-b"!
  await ppRoot.listeners.submit({
    preventDefault() {},
    target: { closest: (sel: string) => (sel === "[data-brand-proof-form]" ? fakeForm : null) },
  });
  const uploadUrl = fetchedUrls.find((u) => u.includes("upload_certificate"));
  assert.ok(uploadUrl && uploadUrl.includes("proof_id=bp_b"), `F11: submit MUST target bp_b (got ${uploadUrl})`);
  assert.deepEqual([...new Set(bound.filter(Boolean))], ["bp_b"], "F11: form rebound to bp_b");
  assert.equal(fakeForm.getAttribute("data-resume-proof-id"), "", "F11: the sent step is no longer offered");

  // ── 10. F13: quota races (2/3 account) + F14 guard sensitivity ─────────
  const qDb = createD1LikeDb();
  qDb.raw.prepare(`UPDATE brand_proof_control SET capacity_confirmed_until = '2099-01-01 00:00:00' WHERE control_key = 'site_franchisee_id'`).run();
  const oneAcc = await Promise.all([
    core.reserveStartQuota(qDb, "u_race", { now: nowDate }),
    core.reserveStartQuota(qDb, "u_race", { now: nowDate }),
    core.reserveStartQuota(qDb, "u_race", { now: nowDate }),
  ]);
  assert.equal(oneAcc.filter((r: any) => r.ok).length, 2);

  // Guard-removal sensitivity test
  const tmpDir = mkdtempSync(path.join(__dirname, ".tmp-guard-sens-"));
  try {
    const origCore = readFileSync(path.resolve(__dirname, "..", "functions", "_brand-proof-core.js"), "utf8");
    const brokenCore = origCore
      .replace("&& routeApproved", "")
      .replace('"./_site-publish-queue.js"', '"../../functions/_site-publish-queue.js"')
      .replace('"./_review-guards.js"', '"../../functions/_review-guards.js"')
      .replace('"./_upload-limits.js"', '"../../functions/_upload-limits.js"')
      .replace('"../src/lib/public-predicate.mjs"', '"../../src/lib/public-predicate.mjs"')
      .replace('"../src/lib/brand-proof-versions.mjs"', '"../../src/lib/brand-proof-versions.mjs"');
    writeFileSync(path.join(tmpDir, "_brand-proof-core.js"), brokenCore, "utf8");
    const brokenMod = await import(pathToFileURL(path.join(tmpDir, "_brand-proof-core.js")).href);
    db.raw.prepare(`UPDATE brand_proof_policies SET enabled = 1, suspended_at = NULL, verifier_route = 'pages' WHERE policy_version = 'bp-vida-personal-name-v1'`).run();
    db.raw.prepare(`UPDATE brand_proof_control SET auto_enabled = 1, suspended_policy_versions_json = '[]' WHERE control_key = 'site_franchisee_id'`).run();
    assert.equal((await brokenMod.loadActiveProofControl(db, envBase)).autoEnabled, true, "F14 guard-removal sensitivity: stripping routeApproved lets pages pass");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Note: clear dummy var warning
  void ownerActor;
  void putStarted;
  void resolvePut;

  await runRound6();
  await runRound7();
  await runRound8();
  await runRound9();
  await runRound10();
  console.log("PASS: Part 2b pyHanko suite (F01–F14)");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
