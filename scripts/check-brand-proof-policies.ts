// Review 17, P1-14: the two holder policies through the shipped handlers and the real verifier, from start to the
// public label. v1 needs the certificate to say the holder is a person; v2 keeps the name a candidate ("unknown")
// until the certified signer's name equals it. Synthetic certificates and letters, local doubles only.
// Run from app/:  pnpm exec tsx scripts/check-brand-proof-policies.ts [case ...]
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { MIXED_ADDRESS_LINES } from "./brand-proof-fixtures";
import { b64, hexSha, runPyVerifierBatch, signVidaLetter } from "./brand-proof-harness";
import {
  GOODS, SITE, certificateResult, claim, fetchInput, letterResult, makeWorld, pki, preparedMeta, publicEffects,
  rollbackEachStatement, startProof, statedVersions, stateOf, toCertificateLease, type World,
} from "./check-brand-proof-round6";
import { buildListingSql } from "../src/lib/listing-projection-sql.mjs";

const req = createRequire(__filename);
const { isQualifiedPolicyRow, policyVersions } = req("../src/lib/brand-proof-versions.mjs");
const { loadProfileData } = req("../functions/_profile-read-model.js");
const getFranchises = req("../functions/get-franchises.js");
const FUTURE = "bp-vida-personal-name-v9";
const MEMBERS = ["verifier_version", "template_version", "wording_version", "field_map_version", "receipt_version"] as const;

type Policy = "v1" | "v2";
const V2 = "bp-vida-personal-name-v2";
const VERSIONS = {
  v1: { policy_version: "bp-vida-personal-name-v1", verifier_version: "pyhanko-0.38.2-v2", template_version: "bp-letter-2.0",
    wording_version: "bp-id-name-v2", field_map_version: "djki-jasper-2p-v2", receipt_version: "bp-receipt-v2" },
  v2: { policy_version: V2, verifier_version: "pyhanko-0.38.2-v3", template_version: "bp-letter-3.0",
    wording_version: "bp-id-name-v3", field_map_version: "djki-2023-2p-v1", receipt_version: "bp-receipt-v3" },
};
const CANDIDATE = { v1: "individual", v2: "unknown" };

// v1 is the seeded row the harness opens for tests. v2 is the row 0065 seeds, disabled and unselected, opened here for the test.
async function world(policy: Policy) {
  const w = await makeWorld();
  const seeded = w.one("SELECT * FROM brand_proof_policies WHERE policy_version = ?", V2);
  assert.deepEqual([seeded.enabled, seeded.is_test_policy], [0, 0], "0065 seeds v2 closed, as a live policy");
  assert.notEqual(w.one("SELECT active_policy_version AS v FROM brand_proof_control WHERE control_key = ?", SITE).v, V2);
  // Another listing of the same mark, which no decision about this one may touch.
  w.run("INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_same', 'Kopi Sintetis', 'kopi-sintetis-lain', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner2', '08666666666')");
  w.run("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_same', 'fr_same', 'site_franchisee_id', 'kopi-sintetis-lain', 'published')");
  if (policy === "v2") {
    w.run("UPDATE brand_proof_policies SET enabled = 1, is_test_policy = 1, signer_pins_json = ? WHERE policy_version = ?", JSON.stringify([pki().pin]), V2);
    w.run("UPDATE brand_proof_control SET active_policy_version = ?, activation_version = activation_version + 1 WHERE control_key = ?", V2, SITE);
  }
  return w;
}
// Under v2 the certificate states no holder category, as the measured ones do not.
const certificate = (policy: Policy, holder = "Budi Sintetis") => pki().certPdf({
  brand: "Kopi Sintetis", reg: "IDM000123456", goods: GOODS, holderLines: [holder],
  ...(policy === "v2" ? { holderCategory: null } : {}),
});

const proofRow = (w: World, id: string) => w.one("SELECT * FROM brand_proofs WHERE id = ?", id);
const labels = (w: World) => {
  const rows = w.rows(buildListingSql(SITE, { allowTestPolicy: true }));
  return ["kopi-sintetis", "kopi-sintetis-lain"].map((slug) => rows.find((row: any) => row.slug === slug).brand_name_match);
};
const stored = (w: World, id: string) => {
  const row = proofRow(w, id);
  return [row.state, row.holder_kind, row.linkage_method];
};

// start → certificate → letter written → signed → leased letter check.
async function toLetter(policy: Policy, o: { signer?: string; direct?: boolean } = {}) {
  const w = await world(policy);
  const { proofId, lease } = await toCertificateLease(w, { cert: certificate(policy) });
  const cert = await certificateResult(w, lease);
  assert.deepEqual(statedVersions(cert.inp), VERSIONS[policy]);
  assert.equal(cert.ver.holder_kind, CANDIDATE[policy]);
  const issued = await w.worker(cert.body);
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  assert.deepEqual(stored(w, proofId), ["awaiting_signature", CANDIDATE[policy], null]);
  assert.deepEqual(labels(w), [0, 0], "nothing public for a candidate");
  const signed = signVidaLetter(cert.base, o.signer || "Budi Sintetis", o.direct ? { no_stamp: true } : {});
  const sent = await w.upload("user_owner", "upload_signed_letter", proofId, signed);
  assert.equal(sent.status, 202, JSON.stringify(sent.json));
  return { w, proofId, cert, lease: await claim(w) };
}

// A submission that must change nothing: the proof stays where it was, with no grant, audit or rebuild.
async function refused(w: World, proofId: string, body: Record<string, any>, label: string) {
  const before = [stored(w, proofId), publicEffects(w), labels(w)];
  const res = await w.worker(body);
  assert.ok(res.status >= 400, `${label}: ${res.status} ${JSON.stringify(res.json)}`);
  assert.deepEqual([stored(w, proofId), publicEffects(w), labels(w)], before, label);
  return res;
}

const CASES: Record<string, () => Promise<void>> = {
  // Both policies, a stamped and a direct signature: one grant each, the same answer to a repeat.
  async grant() {
    for (const policy of ["v1", "v2"] as const) {
      for (const direct of [false, true]) {
        const label = `${policy} ${direct ? "direct" : "stamped"}`;
        const { w, proofId, lease } = await toLetter(policy, { direct });
        const letter = await letterResult(w, lease);
        assert.deepEqual(statedVersions(letter.inp), VERSIONS[policy], label);
        assert.equal(letter.inp.holder_kind, CANDIDATE[policy], label);
        assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter'", proofId).n, 1,
          `${label}: one prepared letter`);
        const first = await w.worker(letter.body);
        assert.equal(first.status, 200, `${label}: ${JSON.stringify(first.json)}`);
        assert.deepEqual(stored(w, proofId), ["granted", "individual", "certified_name_match"], label);
        assert.equal(proofRow(w, proofId).policy_version, VERSIONS[policy].policy_version, label);
        assert.deepEqual(labels(w), [1, 0], `${label}: this listing only`);
        const effects = publicEffects(w);
        assert.deepEqual([effects.audits, effects.rebuilds, effects.receipts], [1, 1, 1], label);
        // The reply was lost: the worker sends the same again.
        const again = await w.worker(letter.body);
        assert.deepEqual([again.status, again.json.state, again.json.replayed], [200, "granted", true], label);
        assert.deepEqual(publicEffects(w), effects, label);
      }
    }
  },

  async mismatch() {
    for (const policy of ["v1", "v2"] as const) {
      const { w, proofId, lease } = await toLetter(policy, { signer: "Andi Rekaan" });
      const inp = (await fetchInput(w, lease)).json;
      const [base, signed] = [await fetchInput(w, lease, "base_letter"), await fetchInput(w, lease, "signed_letter")];
      const [ver] = runPyVerifierBatch([{
        op: "verify_letter", signed_letter_b64: b64(signed.bytes), base_pdf_b64: b64(base.bytes),
        expected_holder_name: inp.expected_holder_name, holder_kind: inp.holder_kind, issued_at: inp.issued_at,
        deadline_at: inp.deadline_at, now_iso: inp.now_iso, policy: statedVersions(inp),
      }]);
      assert.deepEqual([ver.ok, ver.reason_code], [false, "letter_holder_name_mismatch"], policy);
      const sent = await w.worker({
        action: "submit_lease_result", proof_id: proofId, lease_token: lease.lease_token, stage: "letter_check",
        operation_id: inp.operation_id, ok: false, reason_code: ver.reason_code,
      });
      assert.equal(sent.status, 200, JSON.stringify(sent.json));
      assert.deepEqual(stored(w, proofId), ["unverified", CANDIDATE[policy], null], policy);
      assert.deepEqual(labels(w), [0, 0], policy);
    }
  },

  // Review 18, P1-14: only the two exact names have versions, in the predicate and in the projection's SQL.
  async registry() {
    for (const policy of ["v1", "v2"] as const) {
      const { policy_version: name, receipt_version: _receipt, ...members } = VERSIONS[policy];
      const row = { policy_version: name, verifier_route: "actions_pyhanko", letter_profile: "vida-personal-v1", ...members };
      assert.equal(policyVersions(name)!.receipt_version, VERSIONS[policy].receipt_version);
      assert.equal(isQualifiedPolicyRow(row), true, name);
      for (const other of [FUTURE, "", null, undefined, name.toUpperCase(), `${name} `, "constructor", [name]]) {
        assert.equal(policyVersions(other as any), null, `${String(other)} has no versions`);
        assert.equal(isQualifiedPolicyRow({ ...row, policy_version: other }), false, `${policy} set named ${String(other)}`);
      }
      for (const member of ["verifier_route", ...Object.keys(members).filter((m) => m !== "verifier_route")]) {
        assert.equal(isQualifiedPolicyRow({ ...row, [member]: "other" }), false, `${policy} ${member}`);
      }
    }
  },

  // A configured row under an unknown name opens nothing: no intake, no profile invitation.
  async unknownPolicy() {
    const w = await makeWorld();
    w.run("UPDATE brand_proof_policies SET policy_version = ?, enabled = 1 WHERE policy_version = ?", FUTURE, VERSIONS.v1.policy_version);
    w.run("UPDATE brand_proof_control SET active_policy_version = ?, activation_version = activation_version + 1 WHERE control_key = ?", FUTURE, SITE);
    for (const testPins of ["0", "1"]) {
      w.env.BRAND_PROOF_ALLOW_TEST_PINS = testPins;
      const res = await startProof(w);
      assert.notEqual(res.status, 201, `test pins ${testPins}: ${JSON.stringify(res.json)}`);
      assert.equal(w.one("SELECT count(*) AS n FROM brand_proofs").n, 0);
      const profile = await loadProfileData(w.db, { id: "user_owner", email: "owner@example.test", status: "active", roles: [{ role: "franchisor", scope_type: "site", scope_id: SITE, site_id: SITE }] }, { env: w.env });
      assert.equal(profile.brand_proof_auto_enabled, false, `test pins ${testPins}: profile closed`);
    }
  },

  // A grant made under a known name is shown by the build and the API. Under an unknown name neither shows it, the
  // saved decision is still answered to a repeat, and nothing new is decided.
  async unknownAfterGrant() {
    const { w, proofId, lease } = await toLetter("v1");
    const letter = await letterResult(w, lease);
    const first = await w.worker(letter.body);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const api = async () => {
      // The API never accepts a test policy.
      w.run("UPDATE brand_proof_policies SET is_test_policy = 0");
      const response = await getFranchises.onRequestGet({
        request: new Request("https://franchisee.id/get-franchises?slug=kopi-sintetis&limit=1"), env: { franchise_db: w.db },
      });
      const json: any = await response.json();
      w.run("UPDATE brand_proof_policies SET is_test_policy = 1");
      assert.equal(response.status, 200, JSON.stringify(json));
      return json.data[0].brand_name_match;
    };
    assert.deepEqual([labels(w)[0], Number(Boolean(await api()))], [1, 1]);
    const effects = publicEffects(w);
    // The same row, active and unchanged but for its name, which the saved check now carries too.
    w.run(`INSERT INTO brand_proof_policies (policy_version, enabled, template_version, wording_version, field_map_version,
        verifier_route, verifier_version, signer_pins_json, provider_policy_json, is_test_policy)
      SELECT ?, enabled, template_version, wording_version, field_map_version, verifier_route, verifier_version,
        signer_pins_json, provider_policy_json, is_test_policy FROM brand_proof_policies WHERE policy_version = ?`,
    FUTURE, VERSIONS.v1.policy_version);
    w.run("UPDATE brand_proof_control SET active_policy_version = ? WHERE control_key = ?", FUTURE, SITE);
    w.run("UPDATE brand_proofs SET policy_version = ? WHERE id = ?", FUTURE, proofId);
    assert.deepEqual([labels(w)[0], Number(Boolean(await api()))], [0, 0]);
    const again = await w.worker(letter.body);
    assert.deepEqual([again.status, again.json.replayed], [200, true], JSON.stringify(again.json));
    const changed = await w.worker({ ...letter.body, operation_id: "op_0123456789abcdef0123456789abcdef" });
    assert.ok(changed.status >= 400, JSON.stringify(changed.json));
    assert.deepEqual(publicEffects(w), effects);
  },

  // Each isolated operation wants the whole set of the message it is given.
  async isolated() {
    const bad: [string, unknown][] = [["null", null], ["empty", {}], ["a list", []]];
    for (const policy of ["v1", "v2"] as const) {
      const set: Record<string, unknown> = VERSIONS[policy];
      const other: Record<string, unknown> = VERSIONS[policy === "v1" ? "v2" : "v1"];
      bad.push([`${policy} unknown name`, { ...set, policy_version: FUTURE }], [`${policy} other name`, { ...set, policy_version: other.policy_version }]);
      for (const member of ["policy_version", ...MEMBERS]) {
        bad.push([`${policy} without ${member}`, { ...set, [member]: undefined }], [`${policy} ${member} a number`, { ...set, [member]: 2 }]);
      }
      for (const member of MEMBERS) bad.push([`${policy} crossed ${member}`, { ...set, [member]: other[member] }]);
    }
    const requests = bad.flatMap(([, stated]) => [
      { op: "read_certificate", certificate_b64: "", policy: stated },
      { op: "verify_certificate", certificate_b64: "", policy: stated },
      { op: "verify_certificate", certificate_b64: "", policy: VERSIONS.v1, letter_payload: stated },
      { op: "generate_letter", letter_payload: stated },
      { op: "verify_letter", policy: stated },
    ]);
    const answers = runPyVerifierBatch(requests);
    answers.forEach((answer, i) => assert.deepEqual(
      [answer.ok, answer.error_kind, answer.reason_code], [false, "infrastructure", "verifier_trust_config_invalid"],
      `${bad[Math.floor(i / 5)][0]}, ${requests[i].op}`));
  },

  // Reviews 18 and 19, P1-13: holder text mixed into the address refuses the certificate. The single name above it is
  // never taken for the holder, and nothing becomes public for either listing.
  async wholeField() {
    for (const lines of [["Ltd, Jalan Mawar No. 7"], ...MIXED_ADDRESS_LINES]) {
      const label = lines.join(" / ");
      const w = await world("v2");
      const cert = pki().certPdf({
        brand: "Kopi Sintetis", reg: "IDM000123456", goods: GOODS,
        holderLines: ["Budi Sintetis", ...lines], holderCategory: null,
      });
      const { proofId, lease } = await toCertificateLease(w, { cert });
      const inp = (await fetchInput(w, lease)).json;
      const file = await fetchInput(w, lease, "certificate");
      const [ver] = runPyVerifierBatch([{
        op: "verify_certificate", certificate_b64: b64(file.bytes), pinned_fingerprints: inp.pinned_fingerprints,
        listing: inp.listing, claimed: inp.claimed, purpose: inp.purpose, now_iso: inp.now_iso, policy: statedVersions(inp),
        readings: ["Kopi Sintetis", "Kopi Sintetis"], letter_payload: { ...inp.letter_template, nonce: "a".repeat(64) },
      }]);
      assert.deepEqual([ver.ok, ver.reason_code, ver.base_pdf_b64], [false, "djki_holder_ambiguous", undefined], label);
      assert.deepEqual([labels(w), stateOf(w, proofId)], [[0, 0], "certificate_check"], label);
      const sent = await w.worker({
        action: "submit_lease_result", proof_id: proofId, lease_token: lease.lease_token, stage: "certificate_check",
        operation_id: inp.operation_id, ok: false, reason_code: ver.reason_code,
      });
      assert.equal(sent.status, 200, `${label}: ${JSON.stringify(sent.json)}`);
      assert.equal(stateOf(w, proofId), "unverified", label);
      assert.deepEqual(labels(w), [0, 0], label);
      const effects = publicEffects(w);
      assert.deepEqual([effects.audits, effects.rebuilds, effects.receipts], [0, 0, 0], label);
    }
  },

  // A company is refused before any letter, and its listing stays published as it was.
  async company() {
    for (const policy of ["v1", "v2"] as const) {
      const w = await world(policy);
      // Neither file states a category: the name alone shows the company.
      const { proofId, lease } = await toCertificateLease(w, { cert: certificate("v2", "PT Kopi Sintetis") });
      const inp = (await fetchInput(w, lease)).json;
      const file = await fetchInput(w, lease, "certificate");
      const [ver] = runPyVerifierBatch([{
        op: "verify_certificate", certificate_b64: b64(file.bytes), pinned_fingerprints: inp.pinned_fingerprints,
        listing: inp.listing, claimed: inp.claimed, purpose: inp.purpose, now_iso: inp.now_iso,
        policy: statedVersions(inp), letter_payload: { ...inp.letter_template, nonce: "a".repeat(64) },
      }]);
      assert.deepEqual([ver.ok, ver.reason_code, ver.base_pdf_b64], [false, "djki_organization_holder", undefined], policy);
      const sent = await w.worker({
        action: "submit_lease_result", proof_id: proofId, lease_token: lease.lease_token, stage: "certificate_check",
        operation_id: inp.operation_id, ok: false, reason_code: ver.reason_code,
      });
      assert.equal(sent.status, 200, JSON.stringify(sent.json));
      assert.equal(stateOf(w, proofId), "unverified", policy);
      assert.equal(w.one("SELECT publication_status AS s FROM franchise_site_publications WHERE id = 'pub_1'").s, "published");
      assert.deepEqual(labels(w), [0, 0], policy);
    }
  },

  // Nothing of one version set is taken for the other.
  async crossed() {
    {
      const { w, proofId, lease } = await toLetter("v2");
      const letter = await letterResult(w, lease);
      await refused(w, proofId, { ...letter.body, holder_kind: "unknown" }, "a letter result that confirms no person");
    }
    {
      // The worker prepares the letter with v1 for a v2 check: the server's receipt does not fit.
      const w = await world("v2");
      const { proofId, lease } = await toCertificateLease(w, { cert: certificate("v1") });
      const inp = (await fetchInput(w, lease)).json;
      const file = await fetchInput(w, lease, "certificate");
      const [ver] = runPyVerifierBatch([{
        op: "verify_certificate", certificate_b64: b64(file.bytes), pinned_fingerprints: inp.pinned_fingerprints,
        listing: inp.listing, claimed: inp.claimed, purpose: inp.purpose, now_iso: inp.now_iso,
        policy: VERSIONS.v1, letter_payload: { ...inp.letter_template, ...VERSIONS.v1, nonce: "a".repeat(64) },
      }]);
      assert.equal(ver.ok, true, JSON.stringify(ver));
      const base = new Uint8Array(Buffer.from(ver.base_pdf_b64, "base64"));
      const body = {
        action: "submit_lease_result", proof_id: proofId, lease_token: lease.lease_token, stage: "certificate_check",
        ok: true, operation_id: inp.operation_id, certificate_sha256: ver.certificate_sha256, fields: ver.fields,
        challenge_hash: hexSha(new TextEncoder().encode("a".repeat(64))), base_file_id: undefined as string | undefined,
        base_pdf_sha256: ver.base_pdf_sha256, statement_digest: ver.statement_digest,
        signing_time_untrusted: ver.signing_time_untrusted, holder_kind: ver.holder_kind,
        signer_fingerprint_sha256: ver.signer_fingerprint_sha256, digest_alg: ver.digest_alg,
      };
      const uploaded = await w.workerUploadBase(lease.proof_id, lease.lease_token, base, ver.receipt_sha256, preparedMeta({ body }));
      assert.ok(uploaded.status >= 400, `a v1 letter for a v2 check: ${uploaded.status} ${JSON.stringify(uploaded.json)}`);
      assert.equal(stateOf(w, proofId), "certificate_check");
      // And a candidate kind of the other policy, with everything else right.
      const right = await certificateResult(w, lease);
      await refused(w, proofId, { ...right.body, holder_kind: "individual" }, "v1's kind on a v2 check");
      assert.equal((await w.worker(right.body)).status, 200);
    }
    {
      const w = await world("v1");
      const { proofId, lease } = await toCertificateLease(w, { cert: certificate("v1") });
      const right = await certificateResult(w, lease);
      await refused(w, proofId, { ...right.body, holder_kind: "unknown" }, "v2's kind on a v1 check");
    }
    // A stored row that mixes the sets qualifies for nothing.
    for (const column of ["template_version", "wording_version", "field_map_version", "verifier_version"] as const) {
      const w = await world("v2");
      w.run(`UPDATE brand_proof_policies SET ${column} = ? WHERE policy_version = ?`, VERSIONS.v1[column], V2);
      assert.notEqual((await startProof(w)).status, 201, `mixed ${column}`);
    }
  },

  // What was checked must still be what is granted, and the policy must still be the one that checked it.
  async changed() {
    const changes: [string, (w: World, id: string) => void][] = [
      ["another candidate name stored", (w, id) => w.run("UPDATE brand_proofs SET holder_display_name = 'Budi Sintetis Lain' WHERE id = ?", id)],
      ["another class stored", (w, id) => w.run("UPDATE brand_proofs SET cert_class = '30' WHERE id = ?", id)],
      ["the candidate called a person", (w, id) => w.run("UPDATE brand_proofs SET holder_kind = 'individual' WHERE id = ?", id)],
      ["the listing changed", (w) => w.run("UPDATE franchises SET phone = '08999999999' WHERE id = 'fr_1'")],
      ["a new activation", (w) => w.run("UPDATE brand_proof_control SET activation_version = activation_version + 1")],
      ["policy disabled", (w) => w.run("UPDATE brand_proof_policies SET enabled = 0 WHERE policy_version = ?", V2)],
      ["policy suspended", (w) => w.run("UPDATE brand_proof_policies SET suspended_at = datetime('now') WHERE policy_version = ?", V2)],
      ["policy on the suspended list", (w) => w.run("UPDATE brand_proof_control SET suspended_policy_versions_json = ?", JSON.stringify([V2]))],
    ];
    for (const [label, change] of changes) {
      const { w, proofId, lease } = await toLetter("v2");
      const letter = await letterResult(w, lease);
      change(w, proofId);
      const res = await w.worker(letter.body);
      assert.notEqual(stateOf(w, proofId), "granted", `${label}: ${res.status} ${JSON.stringify(res.json)}`);
      assert.deepEqual([publicEffects(w).audits, publicEffects(w).receipts, labels(w)], [0, 0, [0, 0]], label);
    }
    // A closed v2 takes no new check either.
    for (const assignment of ["enabled = 0", "suspended_at = datetime('now')"]) {
      const w = await world("v2");
      w.run(`UPDATE brand_proof_policies SET ${assignment} WHERE policy_version = ?`, V2);
      assert.notEqual((await startProof(w)).status, 201, assignment);
    }
  },

  // Every statement of the v2 grant fails once: the candidate stays a candidate until all of them hold.
  async rollback() {
    const { w, proofId, lease } = await toLetter("v2");
    const letter = await letterResult(w, lease);
    const done = await rollbackEachStatement(w, proofId, letter.body, /SET state = 'granted'/);
    assert.ok(done.position >= 8, `every grant statement exercised (${done.position})`);
    assert.equal(done.res.status, 200, JSON.stringify(done.res.json));
    assert.deepEqual(stored(w, proofId), ["granted", "individual", "certified_name_match"]);
    assert.deepEqual(labels(w), [1, 0]);
  },
};

async function main(only: string[]) {
  const unknown = only.filter((name) => !Object.hasOwn(CASES, name));
  if (unknown.length) throw new Error(`no such policy check: ${unknown.join(", ")}`);
  const failed: string[] = [];
  for (const [name, test] of Object.entries(CASES)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await test();
      console.log(`ok   ${name}`);
    } catch (error: any) {
      failed.push(name);
      console.log(`FAIL ${name}: ${String(error?.message || error).slice(0, 900)}`);
    }
  }
  if (failed.length) throw new Error(`holder policy checks failing: ${failed.join(", ")}`);
  console.log("PASS: brand-proof holder policies");
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
