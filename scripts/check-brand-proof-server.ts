// State, authorization and publication of the personal name match (DESIGN acceptance tests 93 and 106-130),
// through the shipped handlers: real route (only the Clerk session is stubbed), real verifier, synthetic documents.
//   pnpm exec tsx scripts/check-brand-proof-server.ts [test number ...]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";

import {
  SITE, actorFor, budiCert, certificateResult, claim, fetchInput, letterResult, makeWorld, publicEffects,
  route, signLetter, startProof, stateOf, toCertificateLease, toLetterLease, type World,
} from "./check-brand-proof-round6";
import { PY_BIN, PY_TICK_OK, hexSha, signVidaLetter } from "./brand-proof-harness";
import { erasureInputs } from "./_review-fixture";

const req = createRequire(__filename);
const core = req("../functions/_brand-proof-core.js");
const { eraseAccount } = req("../functions/_account-erasure.js");
const { loadProfileData } = req("../functions/_profile-read-model.js");
const { handleSuspendBrandProofPolicy, handleWithdrawBrandProof } = req("../functions/_dashboard-actions.js");

const ADMIN = { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] };
const NO_PUBLIC_CHANGE = { holds: 0, reports: 0, hidden: 0 };
const publicChange = (w: World) => {
  const e = publicEffects(w);
  return { holds: e.holds, reports: e.reports, hidden: e.hidden };
};
const grants = (w: World) => w.one("SELECT COUNT(*) AS n FROM brand_proofs WHERE state = 'granted'").n as number;
const submit = async (w: World, lease: any) => {
  const letter = await letterResult(w, lease);
  return { letter, res: await w.worker(letter.body) };
};
async function granted() {
  const w = await makeWorld();
  const flow = await toLetterLease(w);
  const { letter, res } = await submit(w, flow.lease);
  assert.equal(res.status, 200, `grant: ${JSON.stringify(res.json)}`);
  return { w, ...flow, letter };
}
// A result that reaches the server but must change nothing about the grant.
async function refusedGrant(w: World, proofId: string, body: Record<string, unknown>, label: string) {
  const res = await w.worker(body);
  assert.ok(res.status >= 400 && res.status < 500, `${label}: ${res.status} ${JSON.stringify(res.json)}`);
  assert.equal(grants(w), 0, `${label}: nothing granted`);
  assert.notEqual(stateOf(w, proofId), "granted", label);
  return res;
}
// The worker's own download step, fed these bytes in place of the network.
function workerAccepts(bytes: Uint8Array, recorded: string): boolean {
  return execFileSync(PY_BIN, ["-c", `
import sys, base64
import brand_proof_verifier as m
data = base64.b64decode(sys.stdin.read())
m._exchange = lambda *a, **k: (data, {})
try:
    m._fetch_worker_binary('https://franchisee.id', 't', 'p', 'l', 'signed_letter', sys.argv[1])
    print('accepted')
except RuntimeError:
    print('rejected')
`, recorded], {
    cwd: path.resolve(__dirname, "..", ".github", "scripts"), input: Buffer.from(bytes).toString("base64"),
    timeout: 30000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" },
  }).trim() === "accepted";
}
// A second publication of the same brand name by another owner.
function secondOwnerListing(w: World) {
  w.run("INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_twin', 'Kopi Sintetis', 'kopi-sintetis-lain', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner2', '08555555555')");
  w.run("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_twin', 'fr_twin', ?, 'kopi-sintetis-lain', 'published')", SITE);
  return { user: "user_owner2", slug: "kopi-sintetis-lain" };
}

const tests: Record<string, () => Promise<void>> = {
  async "93"() {
    // Worker-side freshness passes on the worker's clock; the database clock at commit time does not.
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    const letter = await letterResult(w, lease);
    const past = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const stale = await refusedGrant(w, proofId, { ...letter.body, evidence_valid_until: past }, "93 stale evidence");
    assert.equal(stale.json.error, "EVIDENCE_STALE");
    const body = letter.body;
    const res = await core.commitBadgeGrant(w.db, {
      proofId, actorUserId: "user_owner", leaseToken: lease.lease_token, requestFingerprint: "a".repeat(64),
      certificateSha256: body.certificate_sha256, basePdfSha256: body.base_pdf_sha256, statementDigest: body.statement_digest,
      signedLetterSha256: body.signed_letter_sha256, snapshotDigest: body.snapshot_digest, challengeHash: body.challenge_hash,
      evidenceMode: body.evidence_mode, letterProfile: body.letter_profile, linkageMethod: body.linkage_method,
      holderKind: body.holder_kind, nameMatch: body.name_match, coverage: body.coverage, evidenceValidUntil: past,
      // A request whose own clock started before the deadline.
      now: new Date(Date.now() - 120_000), env: w.env,
    });
    assert.equal(res.ok, false, `93 expired between validation and commit: ${JSON.stringify(res)}`);
    assert.equal(res.error, "PROOF_COMMIT_CONFLICT");
    assert.equal(grants(w), 0);
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_challenges WHERE consumed_at IS NOT NULL").n, 0, "93 rolled back whole");
  },

  async "106"() {
    const { w, proofId } = await granted();
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_holder_attestations").n, 0, "106 no attestation exists");
    assert.equal(stateOf(w, proofId), "granted");
  },

  async "107"() {
    const w = await makeWorld();
    w.run(`INSERT INTO brand_proof_holder_attestations (id, site_id, jurisdiction, registration_canonical, holder_display_name, attested_holder_id, attestation_source, attestation_version, valid_from, valid_until)
      VALUES ('att_old', ?, 'ID', 'IDM000123456', 'Budi Sintetis', 'HOLDER-ID-BUDI-001', 'synthetic', 'v1', '2020-01-01', '2035-12-31')`, SITE);
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    assert.equal((await w.worker(cert.body)).status, 200);
    const up = await w.upload("user_owner", "upload_signed_letter", proofId, signVidaLetter(cert.base, "Orang Lain Sintetis"));
    assert.equal(up.status, 202);
    const letterLease = await claim(w);
    const inp = (await fetchInput(w, letterLease)).json;
    assert.equal("expected_holder_id" in inp || "attestation_id" in inp, false, "107 the lease carries no attestation");
    // A result in the old shape, claiming the attestation, is not a result at all.
    const old = await refusedGrant(w, proofId, {
      action: "submit_lease_result", proof_id: proofId, lease_token: letterLease.lease_token, stage: "letter_check", ok: true,
      operation_id: inp.operation_id, snapshot_digest: inp.snapshot_digest, statement_digest: inp.statement_digest,
      attestation_id: "att_old", attestation_version: "v1", certificate_sha256: inp.certificate_sha256,
      signed_letter_sha256: inp.signed_letter_sha256, base_pdf_sha256: inp.base_pdf_sha256,
      signer_fingerprint: "a".repeat(64), hash_alg: "sha256", linkage_method: "attested_holder_id",
    }, "107 old result");
    assert.equal(old.status, 400);
    const refused = await w.worker({
      action: "submit_lease_result", proof_id: proofId, lease_token: letterLease.lease_token, stage: "letter_check",
      operation_id: inp.operation_id, ok: false, reason_code: "letter_holder_name_mismatch",
    });
    assert.equal(refused.status, 200, JSON.stringify(refused.json));
    assert.equal(stateOf(w, proofId), "unverified", "107 the failure stands");
  },

  async "108"() {
    const { w, proofId } = await granted();
    const row = w.one("SELECT * FROM brand_proofs WHERE id = ?", proofId);
    assert.equal(row.evidence_mode, "personal_name_match_v1");
    assert.equal(row.holder_kind, "individual");
    assert.equal(row.linkage_method, "certified_name_match");
    assert.equal(row.name_match_registration, "IDM000123456");
    assert.equal(row.registration_canonical, null, "a name match reserves no registration");
    assert.equal(row.private_summary_json.includes("Budi"), false, "no signer name is stored");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'brand_proof.granted'").n, 1);
  },

  async "109"() {
    const w = await makeWorld();
    const start = { action: "start", purpose: "badge", grant_type: "owner", slug: "kopi-sintetis", claimed_registration_number: "IDM000123456", claimed_class: "43" };
    assert.equal((await w.applicant(null, start)).status, 401, "109 anonymous");
    const notOwner = await startProof(w, { user: "user_owner2" });
    assert.equal(notOwner.status, 403, `109 not the owner: ${JSON.stringify(notOwner.json)}`);
    w.run("UPDATE users SET status = 'suspended' WHERE id = 'user_owner'");
    const inactive = await startProof(w);
    assert.ok(inactive.status === 403 || inactive.status === 401, `109 inactive: ${inactive.status}`);
    w.run("UPDATE users SET status = 'active' WHERE id = 'user_owner'");
    const ok = await startProof(w);
    assert.equal(ok.status, 201);
    const stolen = await w.upload("user_owner2", "upload_certificate", ok.json.proof.id, budiCert());
    assert.ok(stolen.status === 403 || stolen.status === 404, `109 another account's upload: ${stolen.status}`);
    assert.equal(stateOf(w, ok.json.proof.id), "started");
  },

  // A browser declares the length, which takes the one-read path rather than the piece-by-piece one.
  async "declared length"() {
    const w = await makeWorld();
    const id = (await startProof(w)).json.proof.id;
    const cert = budiCert();
    const send = (bytes: Uint8Array, length: number) => w.upload("user_owner", "upload_certificate", id, bytes, { "Content-Length": String(length) });
    assert.equal((await send(cert, cert.length + 1)).json.error, "LENGTH_MISMATCH");
    assert.equal((await send(cert, 2 * 1024 * 1024 + 1)).status, 413, "refused by the declared length");
    const huge = new Uint8Array(2 * 1024 * 1024 + 1);
    huge.set(Buffer.from("%PDF-1.7"));
    assert.equal((await send(huge, 100)).status, 413, "refused by the bytes that arrived");
    assert.equal(stateOf(w, id), "started");
    assert.equal((await send(cert, cert.length)).status, 202);
  },

  async "110"() {
    for (const [remove, label] of [["r_own_site", "network role only"], ["r_own_net", "site role only"]] as const) {
      const w = await makeWorld();
      w.run("DELETE FROM user_roles WHERE id = ?", remove);
      assert.equal((await startProof(w)).status, 201, `110 ${label}`);
    }
    const w = await makeWorld();
    w.run("DELETE FROM user_roles WHERE user_id = 'user_owner'");
    w.run("INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_sib', 'user_owner', 'franchisor', 'site', 'site_sibling', 'site_sibling')");
    const res = await startProof(w);
    assert.equal(res.status, 403, "110 a sibling-site role is not enough");
    assert.equal(res.json.error, "FRANCHISOR_ROLE_REQUIRED");
  },

  async "111"() {
    const changes: Array<[string, string]> = [
      ["disabled policy", "UPDATE brand_proof_policies SET enabled = 0 WHERE policy_version = 'bp-vida-personal-name-v1'"],
      ["stale activation", "UPDATE brand_proof_control SET activation_version = activation_version + 1"],
      ["suspended policy", "UPDATE brand_proof_policies SET suspended_at = CURRENT_TIMESTAMP WHERE policy_version = 'bp-vida-personal-name-v1'"],
      ["suspension list", "UPDATE brand_proof_control SET suspended_policy_versions_json = '[\"bp-vida-personal-name-v1\"]'"],
      ["older template", "UPDATE brand_proof_policies SET template_version = 'bp-letter-1.0' WHERE policy_version = 'bp-vida-personal-name-v1'"],
      ["other letter profile", "UPDATE brand_proof_policies SET provider_policy_json = '{}' WHERE policy_version = 'bp-vida-personal-name-v1'"],
    ];
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    const letter = await letterResult(w, lease);
    for (const [label, sql] of changes) {
      const table = sql.split(" ")[1];
      const before = w.rows(`SELECT * FROM ${table}`);
      w.run(sql);
      await refusedGrant(w, proofId, letter.body, `111 ${label}`);
      for (const row of before) {
        const cols = Object.keys(row);
        const key = table === "brand_proof_policies" ? "policy_version" : "control_key";
        w.run(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE ${key} = ?`, ...cols.map((c) => row[c]), row[key]);
      }
    }
    assert.equal((await w.worker(letter.body)).status, 200, "111 control: unchanged configuration grants");
  },

  async "112"() {
    const changes: Array<[string, string]> = [
      ["contact", "UPDATE franchises SET phone = '08999999999' WHERE id = 'fr_1'"],
      ["owner", "UPDATE franchises SET owner_user_id = 'user_owner2' WHERE id = 'fr_1'"],
      ["identity", "UPDATE user_identities SET revoked_at = CURRENT_TIMESTAMP WHERE id = 'ident_owner'"],
      ["brand name", "UPDATE franchises SET brand_name = 'Kopi Baru Sintetis' WHERE id = 'fr_1'"],
    ];
    for (const [label, sql] of changes) {
      const w = await makeWorld();
      const { proofId, lease } = await toLetterLease(w);
      const letter = await letterResult(w, lease);
      w.run(sql);
      await refusedGrant(w, proofId, letter.body, `112 ${label}`);
    }
  },

  async "113"() {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    for (const role of ["base_letter", "signed_letter"]) {
      const file = w.one("SELECT object_key FROM brand_proof_files WHERE proof_id = ? AND role = ? AND state = 'stored'", proofId, role);
      const original = w.bucket.store.get(file.object_key)!;
      w.bucket.store.set(file.object_key, { bytes: original.bytes, version: "replaced" });
      const res = await fetchInput(w, lease, role);
      assert.equal(res.status, 409, `113 ${role} version: ${res.status}`);
      const other = new Uint8Array(original.bytes);
      other[other.length - 2] ^= 1;
      w.bucket.store.set(file.object_key, original);
      // The Function does not hash the file (its CPU ceiling); the worker compares what it received with the
      // recorded digest the lease named.
      const recorded = hexSha(original.bytes);
      assert.equal(workerAccepts(original.bytes, recorded), true, `113 ${role} control`);
      assert.equal(workerAccepts(other, recorded), false, `113 ${role} changed bytes`);
    }
  },

  async "114"() {
    for (const [label, sql] of [
      ["expired", "UPDATE brand_proof_challenges SET expires_at = '2020-01-01 00:00:00'"],
      ["consumed", "UPDATE brand_proof_challenges SET consumed_at = CURRENT_TIMESTAMP, consumed_operation_token = 'used'"],
    ]) {
      const w = await makeWorld();
      const { proofId, lease } = await toLetterLease(w);
      const letter = await letterResult(w, lease);
      w.run(sql);
      await refusedGrant(w, proofId, letter.body, `114 ${label}`);
    }
  },

  async "115"() {
    const { w, letter } = await granted();
    const effects = publicEffects(w);
    const replay = await w.worker(letter.body);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replayed, true, "115 exact replay");
    for (const change of [{ signer_fingerprint: "f".repeat(64) }, { evidence_valid_until: "2030-01-01T00:00:00Z" }]) {
      const changed = await w.worker({ ...letter.body, ...change });
      assert.equal(changed.status, 409, `115 changed result: ${JSON.stringify(changed.json)}`);
    }
    assert.deepEqual(publicEffects(w), effects, "115 one effect only");
  },

  async "116"() {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    const letter = await letterResult(w, lease);
    await refusedGrant(w, proofId, { ...letter.body, lease_token: "lease_other" }, "116 wrong lease");
    w.run("UPDATE brand_proofs SET lease_expires_at = '2020-01-01 00:00:00' WHERE id = ?", proofId);
    await refusedGrant(w, proofId, letter.body, "116 expired lease");
  },

  async "117"() {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    const letter = await letterResult(w, lease);
    for (const key of Object.keys(letter.body).filter((k) => !["action", "proof_id", "lease_token", "stage"].includes(k))) {
      const { [key]: _drop, ...missing } = letter.body;
      await refusedGrant(w, proofId, missing, `117 without ${key}`);
      await refusedGrant(w, proofId, { ...letter.body, [key]: key === "ok" ? "true" : { nested: true } }, `117 mistyped ${key}`);
    }
    for (const change of [
      { extra_member: "x" }, { attestation_id: "att_old" }, { name_match: false }, { name_match: "true" },
      { holder_kind: "company" }, { linkage_method: "attested_holder_id" }, { coverage: "ENTIRE_FILE" },
      { evidence_mode: "legal_authority_v1" }, { letter_profile: "other" }, { timestamp_status: "none" },
      { evidence_valid_until: "2026-02-30T00:00:00Z" }, { evidence_valid_until: "2026-12-31T00:00:00+07:00" },
    ]) await refusedGrant(w, proofId, { ...letter.body, ...change }, `117 ${JSON.stringify(change)}`);
    assert.equal((await w.worker(letter.body)).status, 200, "117 control");
  },

  async "118"() {
    const w = await makeWorld();
    const first = await toLetterLease(w);
    assert.equal((await submit(w, first.lease)).res.status, 200);
    const second = await toLetterLease(w);
    const letter = await letterResult(w, second.lease);
    const snapshot = () => JSON.stringify({
      proofs: w.rows("SELECT id, state, lease_token, next_eligible_at, operation_token FROM brand_proofs ORDER BY id"),
      challenges: w.rows("SELECT challenge_hash, consumed_at FROM brand_proof_challenges ORDER BY challenge_hash"),
      files: w.rows("SELECT id, state FROM brand_proof_files ORDER BY id"),
      effects: publicEffects(w),
    });
    const before = snapshot();
    let position = 0;
    for (; position < 40; position += 1) {
      const armed = { match: /SET state = 'granted'/, index: position, fired: false };
      w.db.faults.current = armed;
      const res = await w.worker(letter.body).catch((error: unknown) => ({ status: 500, json: { error: String(error) } }));
      if (!armed.fired) { assert.equal(res.status, 200, JSON.stringify(res.json)); break; }
      assert.notEqual(res.status, 200, `118 statement ${position} failed yet succeeded`);
      assert.equal(snapshot(), before, `118 statement ${position} left a partial change`);
    }
    w.db.faults.current = null;
    assert.ok(position >= 8, `118 every grant statement exercised (${position})`);
    assert.equal(stateOf(w, first.proofId), "superseded", "118 the previous grant is replaced only on success");
  },

  async "119"() {
    const w = await makeWorld();
    const twin = secondOwnerListing(w);
    const first = await toLetterLease(w);
    assert.equal((await submit(w, first.lease)).res.status, 200);
    const second = await toLetterLease(w, twin);
    const out = await submit(w, second.lease);
    assert.equal(out.res.status, 200, `119 ${JSON.stringify(out.res.json)}`);
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proofs WHERE state = 'granted' AND name_match_registration = 'IDM000123456'").n, 2);
  },

  async "120"() {
    const w = await makeWorld();
    const twin = secondOwnerListing(w);
    const first = await toLetterLease(w);
    assert.equal((await submit(w, first.lease)).res.status, 200);
    const second = await toLetterLease(w, twin);
    assert.equal((await submit(w, second.lease)).res.status, 200);
    const row = w.one("SELECT * FROM brand_proofs WHERE id = ?", first.proofId);
    const res = await handleWithdrawBrandProof(w.db, ADMIN, { proof_id: first.proofId, expected_version: await core.proofVersionToken(row), reason_code: "dispute_pending" });
    assert.equal(res.status, 200, `120 ${await res.clone().text()}`);
    assert.equal(stateOf(w, first.proofId), "withdrawn");
    assert.equal(stateOf(w, second.proofId), "granted", "120 the other publication keeps its label");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_registration_blocks").n, 0, "120 no registration is blocked");
    const again = await toLetterLease(w);
    assert.equal((await submit(w, again.lease)).res.status, 200, "120 the registration can be matched again");
  },

  async "121"() {
    const w = await makeWorld();
    w.run("UPDATE brand_proof_control SET hides_enabled = 1");
    const res = await startProof(w, { purpose: "takedown" });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(res.json.error, "TAKEDOWN_DISABLED");
    const licensee = await w.applicant("user_owner", { action: "start", purpose: "badge", grant_type: "licensee", slug: "kopi-sintetis", claimed_registration_number: "IDM000123456", claimed_class: "43", licensee_name: "X" });
    assert.equal(licensee.status, 400);
    assert.equal(licensee.json.error, "GRANT_TYPE_UNSUPPORTED");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proofs").n, 0);
    for (const extra of [{ holder_kind: "individual" }, { name_match: true }, { expected_holder_name: "X" }, { evidence_mode: "personal_name_match_v1" }]) {
      const supplied = await w.applicant("user_owner", { action: "start", purpose: "badge", grant_type: "owner", slug: "kopi-sintetis", claimed_registration_number: "IDM000123456", claimed_class: "43", ...extra });
      assert.equal(supplied.status, 400, `121 applicant-supplied ${Object.keys(extra)[0]}`);
    }
  },

  async "122"() {
    const w = await makeWorld();
    w.run("UPDATE brand_proof_control SET hides_enabled = 1");
    w.run(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id, target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, policy_version, activation_version, certificate_sha256, next_eligible_at, created_at, updated_at)
      VALUES ('bp_old_td', 'takedown', ?, 'pub_imp', 'fr_imp', 'user_complainant', 'ident_comp', 'user_owner2', 'merek-impostor', 1, 'snap', 'takedown_owner', 'certificate_check', 'bp-vida-personal-name-v1', 1, ?, '2020-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`, SITE, "a".repeat(64));
    const claimed = await w.worker({ action: "claim_lease", worker_id: "server" });
    assert.equal(claimed.json.leased, false, `122 never claimed: ${JSON.stringify(claimed.json)}`);
    w.run("UPDATE brand_proofs SET lease_token = 'lt_old', lease_expires_at = '2099-01-01 00:00:00', state = 'letter_check' WHERE id = 'bp_old_td'");
    const fetched = await w.worker({ action: "fetch_lease_input", proof_id: "bp_old_td", lease_token: "lt_old" });
    assert.equal(fetched.status, 403, JSON.stringify(fetched.json));
    const committed = await w.worker({ action: "submit_lease_result", proof_id: "bp_old_td", lease_token: "lt_old", stage: "letter_check", operation_id: "op_old", ok: false, reason_code: "unverified" });
    assert.equal(committed.status, 403, JSON.stringify(committed.json));
    assert.equal(stateOf(w, "bp_old_td"), "letter_check");
    assert.deepEqual(publicChange(w), NO_PUBLIC_CHANGE);
  },

  async "123"() {
    const { w } = await granted();
    assert.deepEqual(publicChange(w), NO_PUBLIC_CHANGE);
    assert.equal(w.one("SELECT verification_tier AS t FROM franchises WHERE id = 'fr_1'").t, "free", "123 the tier is untouched");
  },

  async "124"() {
    const w = await makeWorld();
    const start = await startProof(w);
    const before = w.one("SELECT COUNT(*) AS n FROM audit_events").n;
    const res = await w.applicant("user_owner", { action: "request_inspection", proof_id: start.json.proof.id });
    assert.equal(res.status, 410);
    assert.equal(res.json.error, "INSPECTION_UNAVAILABLE");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM audit_events").n, before, "124 no review event");
  },

  async "125"() {
    const w = await makeWorld();
    w.run(`INSERT INTO franchisor_submission_attempts (id, user_id, franchise_id, kind, status, fingerprint, payload_json) VALUES ('att_1', 'user_owner', 'fr_1', 'brand', 'approved', ?, '{}')`, "a".repeat(64));
    w.run(`INSERT INTO listing_declarations (attempt_id, franchise_id, user_id, site_id, authority, truth, wording_version) VALUES ('att_1', 'fr_1', 'user_owner', ?, 1, 1, 'v1')`, SITE);
    const notices = async () => (await loadProfileData(w.db, actorFor("user_owner"), { env: w.env })).applicant_notices
      .filter((n: any) => n.franchise_id === "fr_1").length;
    assert.equal(await notices(), 1, "125 the notice exists before");
    const flow = await toLetterLease(w);
    assert.equal((await submit(w, flow.lease)).res.status, 200);
    assert.equal(await notices(), 1, "125 and after a name match");
  },

  async "127"() {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    let current = lease;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await w.worker({ action: "release_lease_retry", proof_id: proofId, lease_token: current.lease_token, reason_code: "verifier_trust_config_invalid" });
      assert.equal(res.status, 200, `127 ${JSON.stringify(res.json)}`);
      if (attempt < 3) {
        assert.equal(stateOf(w, proofId), "certificate_check", "127 delayed, not refused");
        w.run("UPDATE brand_proofs SET next_eligible_at = '2020-01-01 00:00:00' WHERE id = ?", proofId);
        current = await claim(w);
      }
    }
    assert.equal(stateOf(w, proofId), "unverified", "127 bounded at three attempts");
    await w.worker({ action: "maintenance_tick" });
    assert.equal(w.bucket.store.size, 0, "127 private files are removed afterwards");
  },

  async "128"() {
    {
      const w = await makeWorld();
      const first = await startProof(w);
      const cancelled = await w.applicant("user_owner", { action: "cancel", proof_id: first.json.proof.id });
      assert.equal(cancelled.status, 200, `128 cancel: ${JSON.stringify(cancelled.json)}`);
      assert.equal(stateOf(w, first.json.proof.id), "cancelled");
    }
    {
      const { w, proofId } = await granted();
      w.run("UPDATE brand_proofs SET effective_end_at = '2020-01-01 00:00:00' WHERE id = ?", proofId);
      await w.worker({ action: "maintenance_tick" });
      assert.equal(stateOf(w, proofId), "expired", "128 expiry");
    }
    {
      const { w, proofId } = await granted();
      const out = await handleSuspendBrandProofPolicy(w.db, ADMIN, { policy_version: "bp-vida-personal-name-v1", reason: "server check" });
      assert.equal(out.status, 200);
      assert.equal(stateOf(w, proofId), "withdrawn", "128 suspension");
    }
    {
      const { w, proofId } = await granted();
      assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_settlements WHERE proof_id = ?", proofId).n > 0, true, "128 settlements exist before erasure");
      const erased = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
      assert.equal(erased.state, "committed", `128 ${JSON.stringify(erased)}`);
      const row = w.one("SELECT * FROM brand_proofs WHERE id = ?", proofId);
      assert.equal(row.state, "erased");
      for (const column of ["name_match_registration", "holder_kind", "linkage_method", "letter_profile", "evidence_valid_until", "holder_display_name", "private_summary_json", "challenge_hash"]) {
        assert.equal(row[column], null, `128 erasure clears ${column}`);
      }
      assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_settlements WHERE proof_id = ?", proofId).n, 0, "128 erasure clears settlements");
    }
  },

  async "128r"() {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const left = () => w.one("SELECT count(*) n FROM brand_proof_settlements WHERE proof_id=?", proofId).n;
    assert.equal(left(), 1, "128r settlement exists before release");
    const batch = w.db.batch.bind(w.db);
    let fired = false;
    w.db.batch = async (statements: any[]) => {
      if (!fired && statements.some((s: any) => /(?:UPDATE)\s+brand_proof_settlements/i.test(s.sql))) {
        fired = true;
        const result = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
        assert.equal(result.state, "committed");
        assert.equal(left(), 0, "128r erasure removed settlement");
      }
      return batch(statements);
    };
    const r = await w.worker({ action: "release_lease_retry", proof_id: proofId, lease_token: lease.lease_token, reason_code: "verifier_trust_config_invalid" });
    assert.ok(fired, "128r hook fired");
    assert.equal(stateOf(w, proofId), "erased", "128r proof stays erased");
    assert.equal(left(), 0, "128r delayed release must not recreate settlement");
    assert.equal(r.status, 409, `128r stale release must conflict: ${JSON.stringify(r.json)}`);
  },

  async "129"() {
    const { w, proofId } = await granted();
    await w.worker({ action: "maintenance_tick" });
    assert.equal(w.bucket.store.size, 0, "129 private files removed after the decision");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_files WHERE state <> 'deleted'").n, 0);
    assert.equal(w.one("SELECT name_match_registration AS r FROM brand_proofs WHERE id = ?", proofId).r, "IDM000123456", "129 kept while granted");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_settlements WHERE proof_id = ?", proofId).n > 0, true, "129 settlements exist before purge");
    w.run("UPDATE brand_proofs SET state = 'superseded', summary_purge_due_at = '2020-01-01 00:00:00' WHERE id = ?", proofId);
    await core.purgeRetiredProofSummaries(w.db, new Date(), 50);
    const row = w.one("SELECT * FROM brand_proofs WHERE id = ?", proofId);
    for (const column of ["private_summary_json", "holder_display_name", "challenge_hash", "certificate_sha256", "holder_kind", "linkage_method", "evidence_valid_until", "name_match_registration"]) {
      assert.equal(row[column], null, `129 30-day removal clears ${column}`);
    }
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_challenges WHERE proof_id = ?", proofId).n, 0);
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_settlements WHERE proof_id = ?", proofId).n, 0, "129 purge clears settlements");
  },

  async "130"() {
    // The scheduled worker prints counts only, whatever the documents and the server say.
    const out = execFileSync(PY_BIN, ["-c", `
import os, sys, json, base64
import brand_proof_verifier as m
m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
m._fetch_github_oidc_token = lambda a: 'MARKER-TOKEN'
m._fetch_worker_binary = lambda *a, **k: b'%PDF-MARKER-DOCUMENT'
claims = []
def post(url, oidc, payload, timeout_s=30):
    if payload['action'] == 'claim_lease':
        claims.append(1)
        return {'success': True, 'leased': len(claims) == 1, 'lease': {'proof_id': 'MARKER-PROOF', 'lease_token': 'MARKER-LEASE', 'stage': 'letter_check'}}
    if payload['action'] == 'fetch_lease_input':
        return {'success': True, 'operation_id': 'MARKER-OP', 'evidence_mode': 'personal_name_match_v1', 'letter_profile': 'vida-personal-v1', 'expected_holder_name': 'MARKER-NAME', **{name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}}
    if payload['action'] == 'submit_lease_result':
        return {'success': True, 'proof_id': 'MARKER-PROOF', 'operation_id': 'MARKER-OP', 'stage': 'letter_check', 'outcome': 'unverified', 'replayed': False}
    return ${PY_TICK_OK}
m._post_worker_json = post
m.run_isolated_verification = lambda req, timeout_s=30, **k: {'ok': False, 'error_kind': 'document', 'reason_code': 'letter_holder_name_mismatch'}
sys.argv = ['bpv', '--mode', 'worker']
m.main()
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 30000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    assert.equal(out.includes("MARKER"), false, `130 private marker printed: ${out}`);
    const summary = JSON.parse(out);
    assert.equal(summary.unverified, 1, "130 the lease was processed");
    assert.ok(Object.values(summary).every((v) => Number.isInteger(v)), `130 counts only: ${out}`);
  },
};

async function main() {
  void route;
  void signLetter;
  const wanted = process.argv.slice(2);
  const failed: string[] = [];
  let ran = 0;
  for (const [name, test] of Object.entries(tests)) {
    if (wanted.length && !wanted.includes(name)) continue;
    ran += 1;
    try {
      await test();
      console.log(`ok ${name}`);
    } catch (error: any) {
      failed.push(name);
      console.error(`FAIL ${name}: ${String(error?.message || error).slice(0, 900)}`);
    }
  }
  console.log(`brand-proof server: ${ran - failed.length} of ${ran} tests passed`);
  if (failed.length || !ran) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
