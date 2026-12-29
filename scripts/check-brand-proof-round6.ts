// Round 6 reproductions through the shipped handlers: real route (only the Clerk session is stubbed), real
// browser scripts, real pyHanko 0.38.2, independent synthetic documents per flow. Offline only.
// Run from app/:  pnpm exec tsx scripts/check-brand-proof-round6.ts [finding ...]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";

import {
  OID,
  buildSignedX509Crl,
  buildSyntheticDjkiCertPdf,
  generateRsa2048KeyPair,
  issueSyntheticCert,
  signAuthorizationLetterIncremental,
} from "./brand-proof-fixtures";
import {
  PY_BIN,
  PY_VERIFIER,
  b64,
  buildOidcEnv,
  createD1LikeDb,
  createFakeR2Bucket,
  hexSha,
  runPyVerifierBatch,
  seedFixtures,
} from "./brand-proof-harness";
import { erasureInputs } from "./_review-fixture";

const req = createRequire(__filename);
const Module = req("node:module");
const core = req("../functions/_brand-proof-core.js");
const { eraseAccount } = req("../functions/_account-erasure.js");
const { loadProfileData } = req("../functions/_profile-read-model.js");
const { handleRestoreModeratedListing } = req("../functions/_dashboard-actions.js");

export const SITE = "site_franchisee_id";
export const ORIGIN = "https://franchisee.id";
export const APP_DIR = path.resolve(__dirname, "..");

// ── Route with a stubbed Clerk session: the caller is named by a test header, everything else is shipped. ──
let currentDb: any = null;
export function actorFor(userId: string) {
  const user = currentDb.raw.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  const identity = currentDb.raw.prepare("SELECT id FROM user_identities WHERE user_id = ? AND revoked_at IS NULL").get(userId);
  const roles = currentDb.raw.prepare("SELECT role, scope_type, scope_id, site_id FROM user_roles WHERE user_id = ?").all(userId);
  return { ...user, identity_id: identity?.id || null, roles };
}
function loadRoute() {
  const routePath = req.resolve("../functions/trademark-proof.js");
  const previous = req.cache[routePath];
  delete req.cache[routePath];
  const realLoad = Module._load;
  Module._load = function (request: string, parent: any) {
    if (request === "./_clerk-auth.js" && parent?.filename === routePath) {
      return {
        authErrorResponse: (err: any) => (err?.status
          ? new Response(JSON.stringify({ success: false, error: "AUTH_REQUIRED" }), { status: err.status })
          : null),
        requireD1User: async (request: Request) => {
          const userId = request.headers.get("x-test-user");
          if (!userId) throw Object.assign(new Error("anonymous"), { status: 401 });
          return actorFor(userId);
        },
      };
    }
    // eslint-disable-next-line prefer-rest-params
    return realLoad.apply(this, arguments);
  };
  try {
    const real = req(routePath);
    // Each route call is one invocation for the adapter's D1 request ceiling.
    const invocation = (handler: any) => (context: any) => {
      context.env.franchise_db.newInvocation?.();
      return handler(context);
    };
    return { ...real, onRequestPost: invocation(real.onRequestPost), onRequestGet: invocation(real.onRequestGet) };
  } finally {
    Module._load = realLoad;
    if (previous) req.cache[routePath] = previous; else delete req.cache[routePath];
  }
}
export const route = loadRoute();

// ── Synthetic PKI, dated relative to the real clock the handlers use. ──
const DAY = 86400000;
function makePki() {
  const now = Date.now();
  const djkiCaKey = generateRsa2048KeyPair();
  const djkiLeafKey = generateRsa2048KeyPair();
  const djkiIssuer: Array<[string, string]> = [[OID.COMMON_NAME, "OSD LU Kelas 2"], [OID.COUNTRY, "ID"]];
  const djkiLeaf = issueSyntheticCert({
    subject: [[OID.COMMON_NAME, "e Administrasi Permohonan Kl"], [OID.ORGANIZATION, "Kementerian Hukum dan HAM RI"]],
    issuer: djkiIssuer,
    issuerPrivateKey: djkiCaKey.privateKey,
    subjectPublicKeyDer: djkiLeafKey.publicKeyDer,
    serial: 0x01,
    notBefore: new Date("2019-09-17T00:00:00Z"),
    notAfter: new Date("2035-09-16T23:59:59Z"),
    hashAlg: "sha1",
    keyUsageByte: 0x80,
  });
  const provKey = generateRsa2048KeyPair();
  const provIssuer: Array<[string, string]> = [[OID.COMMON_NAME, "Synthetic Provider CA"], [OID.COUNTRY, "ID"]];
  const provCa = issueSyntheticCert({
    subject: provIssuer,
    issuer: provIssuer,
    issuerPrivateKey: provKey.privateKey,
    subjectPublicKeyDer: provKey.publicKeyDer,
    serial: 0x10,
    notBefore: new Date("2025-01-01T00:00:00Z"),
    notAfter: new Date("2035-01-01T00:00:00Z"),
    isCa: true,
    keyUsageByte: 0x06,
  });
  const leaf = (name: string, holderId: string, serial: number) => {
    const key = generateRsa2048KeyPair();
    const cert = issueSyntheticCert({
      subject: [[OID.COMMON_NAME, name], [OID.COUNTRY, "ID"]],
      issuer: provIssuer,
      issuerPrivateKey: provKey.privateKey,
      subjectPublicKeyDer: key.publicKeyDer,
      serial,
      notBefore: new Date("2025-01-01T00:00:00Z"),
      notAfter: new Date("2034-01-01T00:00:00Z"),
      keyUsageByte: 0xc0,
      akiBytes: provCa.skiBytes,
      holderIdAssertion: holderId,
    });
    return { key, cert };
  };
  const crl = buildSignedX509Crl({
    issuerDer: provCa.issuerDer,
    issuerPrivateKey: provKey.privateKey,
    thisUpdate: new Date(now - DAY),
    nextUpdate: new Date(now + 10 * DAY),
  });
  const certPdf = (opts: { brand: string; reg: string; goods: string; holderLines: string[] }) => buildSyntheticDjkiCertPdf({
    signerKey: djkiLeafKey.privateKey,
    signerCert: djkiLeaf,
    extraCerts: [],
    brandName: opts.brand,
    registrationNumber: opts.reg,
    trademarkClass: "43",
    goodsServices: opts.goods,
    holderLines: opts.holderLines,
    addressLines: ["Jl. Privat Rahasia 99", "SECRET_ADDR_MARKER Jakarta"],
    startDate: "2020-01-01",
    endDate: "2035-01-01",
  });
  return {
    pin: djkiLeaf.fingerprintSha256.replace(/:/g, "").toLowerCase(),
    provCa,
    crl,
    certPdf,
    budi: leaf("Budi Sintetis", "HOLDER-ID-BUDI-001", 0x20),
    asli: leaf("Pemegang Asli", "HOLDER-ID-ASLI-001", 0x30),
  };
}
let pkiCache: ReturnType<typeof makePki> | null = null;
export const pki = () => (pkiCache ||= makePki());
export const oidc = buildOidcEnv();

export const GOODS = "Jasa penyediaan makanan dan minuman, kafe dan restoran";
export const budiCert = (goods = GOODS) => pki().certPdf({ brand: "Kopi Sintetis", reg: "IDM000123456", goods, holderLines: ["1. Budi", "Sintetis"] });
export const asliCert = () => pki().certPdf({ brand: "Merek Impostor", reg: "IDM000999888", goods: GOODS, holderLines: ["1. Pemegang", "Asli"] });

export async function makeWorld() {
  const db = createD1LikeDb();
  const bucket = createFakeR2Bucket();
  await seedFixtures(db, pki().pin, pki().provCa.certDer);
  currentDb = db;
  const env: any = {
    ...oidc.env,
    franchise_db: db,
    BRAND_PROOF_PRIVATE_BUCKET: bucket,
    BRAND_PROOF_AUTO_ENABLED: "1",
    BRAND_PROOF_ALLOW_TEST_PINS: "1",
  };
  const rows = (sql: string, ...p: unknown[]) => db.raw.prepare(sql).all(...p) as any[];
  const one = (sql: string, ...p: unknown[]) => db.raw.prepare(sql).get(...p) as any;
  const run = (sql: string, ...p: unknown[]) => db.raw.prepare(sql).run(...p);

  const respond = async (res: Response) => {
    const type = res.headers.get("content-type") || "";
    if (type.startsWith("application/pdf")) return { status: res.status, json: null as any, bytes: new Uint8Array(await res.arrayBuffer()) };
    return { status: res.status, json: await res.json() as any, bytes: null as any };
  };
  const applicant = async (userId: string | null, body: unknown, headers: Record<string, string> = {}) => respond(await route.onRequestPost({
    request: new Request(`${ORIGIN}/trademark-proof`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, ...(userId ? { "x-test-user": userId } : {}), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  }));
  const upload = async (userId: string, action: string, proofId: string, bytes: Uint8Array) => respond(await route.onRequestPost({
    request: new Request(`${ORIGIN}/trademark-proof?action=${action}&proof_id=${encodeURIComponent(proofId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/pdf", Origin: ORIGIN, "x-test-user": userId },
      body: Buffer.from(bytes),
    }),
    env,
  }));
  const worker = async (body: unknown) => respond(await route.onRequestPost({
    request: new Request(`${ORIGIN}/trademark-proof`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: `Bearer ${oidc.signJwt()}` },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  }));
  const workerUploadBase = async (proofId: string, leaseToken: string, bytes: Uint8Array, receipt?: string) => respond(await route.onRequestPost({
    request: new Request(`${ORIGIN}/trademark-proof`, {
      method: "POST",
      headers: {
        "Content-Type": "application/pdf",
        "X-Brand-Proof-Worker": "1",
        "X-Proof-Action": "upload_base_letter",
        "X-Proof-Id": proofId,
        "X-Proof-Lease-Token": leaseToken,
        "X-Proof-Sha256": hexSha(bytes),
        ...(receipt ? { "X-Proof-Receipt-Sha256": receipt } : {}),
        Authorization: `Bearer ${oidc.signJwt()}`,
      },
      body: Buffer.from(bytes),
    }),
    env,
  }));
  return { db, bucket, env, rows, one, run, applicant, upload, worker, workerUploadBase };
}
export type World = Awaited<ReturnType<typeof makeWorld>>;

export type FlowOpts = {
  user?: string; slug?: string; purpose?: "badge" | "takedown"; grantType?: "owner" | "licensee";
  cert?: Uint8Array; reg?: string; signer?: "budi" | "asli"; licence?: Record<string, string>;
};

export async function startProof(w: World, o: FlowOpts = {}) {
  const purpose = o.purpose || "badge";
  return w.applicant(o.user || "user_owner", {
    action: "start",
    purpose,
    grant_type: purpose === "takedown" ? undefined : (o.grantType || "owner"),
    slug: o.slug || "kopi-sintetis",
    claimed_registration_number: o.reg || "IDM000123456",
    claimed_class: "43",
    ...(o.licence || {}),
  });
}

export async function claim(w: World) {
  const c = await w.worker({ action: "claim_lease", worker_id: "round6" });
  assert.equal(c.json.leased, true, `claim: ${JSON.stringify(c.json)}`);
  return c.json.lease as any;
}
export const fetchInput = async (w: World, lease: any, fileRole?: string) => w.worker({
  action: "fetch_lease_input", proof_id: lease.proof_id, lease_token: lease.lease_token, ...(fileRole ? { file_role: fileRole } : {}),
});

// Builds exactly the result the scheduled worker sends for a certificate lease (contract checked in F07).
export async function certificateResult(w: World, lease: any, opts: { upload?: boolean } = {}) {
  const inp = (await fetchInput(w, lease)).json;
  assert.equal(inp.success, true, `certificate input: ${JSON.stringify(inp)}`);
  const file = await fetchInput(w, lease, "certificate");
  const nonce = hexSha(new TextEncoder().encode(`${Math.random()}`));
  const [ver] = runPyVerifierBatch([{
    op: "verify_certificate",
    certificate_b64: b64(file.bytes),
    pinned_fingerprints: inp.pinned_fingerprints,
    listing: inp.listing,
    claimed: inp.claimed,
    purpose: inp.purpose,
    now_iso: inp.now_iso,
    letter_payload: { ...inp.letter_template, nonce },
  }]);
  assert.equal(ver.ok, true, `certificate verifier: ${JSON.stringify(ver)}`);
  const base = new Uint8Array(Buffer.from(ver.base_pdf_b64, "base64"));
  const uploaded = opts.upload === false ? null : await w.workerUploadBase(lease.proof_id, lease.lease_token, base, ver.receipt_sha256);
  const body: Record<string, any> = {
    action: "submit_lease_result",
    proof_id: lease.proof_id,
    lease_token: lease.lease_token,
    stage: "certificate_check",
    ok: true,
    certificate_sha256: ver.certificate_sha256,
    fields: ver.fields,
    challenge_hash: hexSha(new TextEncoder().encode(nonce)),
    base_file_id: uploaded?.json?.base_file_id,
    base_pdf_sha256: ver.base_pdf_sha256,
    statement_digest: ver.statement_digest,
    signing_time_untrusted: ver.signing_time_untrusted,
    signer_fingerprint_sha256: ver.signer_fingerprint_sha256,
    digest_alg: ver.digest_alg,
    operation_id: inp.operation_id,
  };
  return { inp, ver, base, uploaded, body };
}

export async function letterResult(w: World, lease: any) {
  const inp = (await fetchInput(w, lease)).json;
  assert.equal(inp.success, true, `letter input: ${JSON.stringify(inp)}`);
  const base = await fetchInput(w, lease, "base_letter");
  const signed = await fetchInput(w, lease, "signed_letter");
  const [ver] = runPyVerifierBatch([{
    op: "verify_letter",
    signed_letter_b64: b64(signed.bytes),
    base_pdf_b64: b64(base.bytes),
    provider_trust_anchors_b64: inp.provider_trust_anchors_b64,
    expected_holder_name: inp.expected_holder_name,
    expected_holder_id: inp.expected_holder_id,
    now_iso: inp.now_iso,
  }]);
  assert.equal(ver.ok, true, `letter verifier: ${JSON.stringify(ver)}`);
  const body: Record<string, any> = {
    action: "submit_lease_result",
    proof_id: lease.proof_id,
    lease_token: lease.lease_token,
    stage: "letter_check",
    ok: true,
    snapshot_digest: inp.snapshot_digest,
    certificate_sha256: inp.certificate_sha256,
    statement_digest: inp.statement_digest,
    signed_letter_sha256: ver.signed_letter_sha256,
    base_pdf_sha256: ver.base_pdf_sha256,
    attestation_id: inp.attestation_id,
    attestation_version: inp.attestation_version,
    signer_fingerprint: ver.signer_fingerprint,
    hash_alg: ver.hash_alg,
    linkage_method: ver.linkage_method,
    operation_id: inp.operation_id,
  };
  return { inp, ver, body };
}

export function signLetter(base: Uint8Array, who: "budi" | "asli") {
  const signer = pki()[who];
  return signAuthorizationLetterIncremental(base, {
    signerKey: signer.key.privateKey, signerCert: signer.cert, extraCerts: [pki().provCa.certDer], hashAlg: "sha256", crlDer: pki().crl,
  });
}

// start → certificate upload → leased certificate result, through the real handlers.
export async function toCertificateLease(w: World, o: FlowOpts = {}) {
  const user = o.user || "user_owner";
  const start = await startProof(w, o);
  assert.equal(start.status, 201, `start: ${JSON.stringify(start.json)}`);
  const proofId = start.json.proof.id as string;
  const up = await w.upload(user, "upload_certificate", proofId, o.cert || budiCert());
  assert.equal(up.status, 202, `certificate upload: ${JSON.stringify(up.json)}`);
  return { proofId, lease: await claim(w) };
}

export async function toLetterLease(w: World, o: FlowOpts = {}) {
  const user = o.user || "user_owner";
  const { proofId, lease } = await toCertificateLease(w, o);
  const cert = await certificateResult(w, lease);
  const issued = await w.worker(cert.body);
  assert.equal(issued.status, 200, `issuance: ${JSON.stringify(issued.json)}`);
  const signed = signLetter(cert.base, o.signer || "budi");
  const up = await w.upload(user, "upload_signed_letter", proofId, signed);
  assert.equal(up.status, 202, `signed upload: ${JSON.stringify(up.json)}`);
  return { proofId, lease: await claim(w), cert, signed };
}

const takedownFlow: FlowOpts = {
  user: "user_complainant", slug: "merek-impostor", purpose: "takedown", reg: "IDM000999888", signer: "asli",
};
export const takedownOpts = () => ({ ...takedownFlow, cert: asliCert() });

export const stateOf = (w: World, proofId: string) => w.one("SELECT state FROM brand_proofs WHERE id = ?", proofId).state as string;
export const publicEffects = (w: World) => ({
  audits: w.one("SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('brand_proof.granted','brand_proof.takedown_hidden')").n,
  rebuilds: w.one("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE reason IN ('brand_proof_granted','moderation_listing_hidden')").n,
  holds: w.one("SELECT COUNT(*) AS n FROM listing_moderation_holds").n,
  reports: w.one("SELECT COUNT(*) AS n FROM listing_reports").n,
  receipts: w.one("SELECT COUNT(*) AS n FROM brand_proof_rebuild_receipts").n,
  hidden: w.one("SELECT COUNT(*) AS n FROM franchise_site_publications WHERE publication_status <> 'published'").n,
});
export const NO_EFFECT = { audits: 0, rebuilds: 0, holds: 0, reports: 0, receipts: 0, hidden: 0 };

const block = (w: World, userId: string, revoked = false) => w.run(
  `INSERT INTO user_blocks (id, user_id, email_hash, acknowledged_at, acknowledgement_version, revoked_at)
   VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'v1', ?)`,
  `blk_${userId}_${revoked}`, userId, `hash_${userId}_${revoked}`, revoked ? "2026-01-01 00:00:00" : null,
);

// ═══ F02 — the migration's actual trigger statements stay keyed ═══
async function f02() {
  const w = await makeWorld();
  const insert = w.db.raw.prepare(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id, target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, created_at, updated_at) VALUES (?, 'badge', ?, 'pub_1', 'fr_1', 'user_owner', 'ident_owner', 'user_owner', 'kopi-sintetis', 1, 'snap', 'owner', ?, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`);
  for (let i = 0; i < 3000; i += 1) insert.run(`bp_old_${i}`, SITE, "unverified");

  const triggers = w.rows("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND (name LIKE 'trg_bp_gen%' OR name LIKE 'trg_bp_inv%')");
  assert.equal(triggers.length, 10, "F02: all ten invalidation triggers are inspected");
  const literal = (sql: string) => sql.replace(/\b(?:NEW|OLD)\.[a-z_]+/g, "'k'");
  const statements: Array<{ name: string; sql: string }> = [];
  for (const t of triggers) {
    const body = t.sql.slice(t.sql.search(/\bBEGIN\b/) + 5, t.sql.lastIndexOf("END"));
    for (const statement of body.split(/;\s*(?:\n|$)/)) {
      if (/\bbrand_proofs\b/.test(statement)) statements.push({ name: t.name, sql: literal(statement) });
    }
    const when = t.sql.slice(0, t.sql.search(/\bBEGIN\b/)).split(/\bWHEN\b/)[1];
    if (when && /\bbrand_proofs\b/.test(when)) statements.push({ name: `${t.name} WHEN`, sql: `SELECT ${literal(when)}` });
  }
  // Either a two-key lookup in a live-state index, or a primary-key lookup of ids found that way.
  const keyed = /^SEARCH (?:bp|brand_proofs|r|o) USING (?:(?:COVERING )?INDEX idx_brand_proofs_(?:live_\w+|target_owner) \([a-z_]+=\? AND [a-z_]+=\?|INDEX sqlite_autoindex_brand_proofs_1 \(id=\?)/;
  const check = (label: string) => {
    for (const { name, sql } of statements) {
      const plan = w.rows(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail as string);
      for (const line of plan.filter((d) => /^(?:SEARCH|SCAN) (?:bp|brand_proofs|r|o)\b/.test(d))) {
        assert.match(line, keyed, `F02 ${label} ${name}: ${plan.join(" | ")}`);
      }
    }
  };
  check("zero-live fresh");
  w.db.raw.exec("ANALYZE;");
  check("zero-live analyzed");
  insert.run("bp_live", SITE, "granted");
  check("one-live analyzed");
}

// ═══ F03 — an account blocked mid-flow gets nothing attached and nothing public ═══
async function f03() {
  const blockDuringPut = async (w: World, userId: string) => {
    w.bucket.setPutHook(async () => { w.bucket.setPutHook(null); block(w, userId); });
  };
  const assertDiscarded = (w: World, proofId: string, role: string) => {
    const file = w.one("SELECT state FROM brand_proof_files WHERE proof_id = ? AND role = ?", proofId, role);
    assert.equal(file.state, "delete_pending", `F03: completed ${role} write is tracked for deletion (got ${file.state})`);
  };
  {
    const w = await makeWorld();
    const proofId = (await startProof(w)).json.proof.id;
    await blockDuringPut(w, "user_owner");
    const up = await w.upload("user_owner", "upload_certificate", proofId, budiCert());
    assert.equal(up.status, 409, `F03 certificate put: ${up.status} ${JSON.stringify(up.json)}`);
    assert.equal(stateOf(w, proofId), "started");
    assertDiscarded(w, proofId, "certificate");
  }
  {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    await blockDuringPut(w, "user_owner");
    const cert = await certificateResult(w, lease);
    assert.equal(cert.uploaded!.status, 409, `F03 base put: ${cert.uploaded!.status} ${JSON.stringify(cert.uploaded!.json)}`);
    assertDiscarded(w, proofId, "base_letter");
  }
  {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    block(w, "user_owner");
    const issued = await w.worker(cert.body);
    assert.equal(issued.status, 409, `F03 issuance: ${JSON.stringify(issued.json)}`);
    assert.equal(stateOf(w, proofId), "certificate_check");
  }
  {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    assert.equal((await w.worker(cert.body)).status, 200);
    await blockDuringPut(w, "user_owner");
    const up = await w.upload("user_owner", "upload_signed_letter", proofId, signLetter(cert.base, "budi"));
    assert.equal(up.status, 409, `F03 signed put: ${up.status} ${JSON.stringify(up.json)}`);
    assert.equal(stateOf(w, proofId), "awaiting_signature");
    assertDiscarded(w, proofId, "signed_letter");
  }
  for (const [label, flow, userId] of [["grant", {}, "user_owner"], ["takedown", takedownOpts(), "user_complainant"]] as const) {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w, flow);
    const letter = await letterResult(w, lease);
    block(w, userId);
    const res = await w.worker(letter.body);
    assert.equal(res.status, 409, `F03 ${label}: ${JSON.stringify(res.json)}`);
    assert.equal(stateOf(w, proofId), "letter_check");
    assert.deepEqual(publicEffects(w), NO_EFFECT, `F03 ${label}: no public effect`);
  }
  // Another account's block and a revoked block change nothing.
  const w = await makeWorld();
  block(w, "user_owner2");
  block(w, "user_owner", true);
  const { proofId, lease } = await toLetterLease(w);
  assert.equal((await w.worker((await letterResult(w, lease)).body)).status, 200);
  assert.equal(stateOf(w, proofId), "granted");
}

// ═══ F05 — both matchers accept only complete, positive service descriptions ═══
const SERVICE_CASES: Array<[string, boolean]> = [
  [GOODS, true],
  ["Kafe dan restoran", true],
  ["Jasa kafe; jasa katering.", true],
  ["Kedai kopi", true],
  ["Jasa restoran, tidak termasuk kafe", false],
  ["Jasa restoran selain kafe", false],
  ["Kafe tidak termasuk dalam perlindungan", false],
  ["Jasa restoran, bukan kafe", false],
  ["Jasa restoran kecuali kafe", false],
  ["Jasa informasi tentang kafe", false],
  ["Jasa restoran", false],
  ["Penyewaan mesin pembuat kopi", false],
  ["Kafe, penyewaan mesin pembuat kopi", false],
];
async function f05() {
  const listing = { brand_name: "Kopi Sintetis", category: "Makanan & Minuman", subcategory: "Kafe" };
  const claimed = { registration_number: "IDM000123456", trademark_class: "43" };
  const wrong: string[] = [];
  for (const [goods, expected] of SERVICE_CASES) {
    for (const purpose of ["badge", "takedown"]) {
      const res = core.matchListingToCertificateFields(
        listing,
        { registrationNumber: "IDM000123456", registrationCanonical: "IDM000123456", brandName: "Kopi Sintetis", trademarkClass: "43", goodsServices: goods },
        { registrationNumber: "IDM000123456", trademarkClass: "43" },
        { purpose },
      );
      if (res.ok !== expected) wrong.push(`js ${purpose} "${goods}" -> ${res.ok}`);
    }
  }
  const cases = SERVICE_CASES.flatMap(([goods, expected]) => ["badge", "takedown"].map((purpose) => ({ goods, expected, purpose })));
  const out = runPyVerifierBatch(cases.map((c) => ({
    op: "verify_certificate",
    certificate_b64: b64(budiCert(c.goods)),
    pinned_fingerprints: [pki().pin],
    now_iso: new Date().toISOString(),
    listing,
    claimed,
    purpose: c.purpose,
  })));
  cases.forEach((c, i) => {
    const ok = out[i].ok === true;
    if (ok !== c.expected || (!ok && out[i].reason_code !== "class_activity_mismatch")) {
      wrong.push(`py ${c.purpose} "${c.goods}" -> ${out[i].ok ? "ok" : out[i].reason_code}`);
    }
    if (ok) assert.equal(JSON.stringify(out[i].fields).includes("SECRET_ADDR_MARKER"), false, "F05: address stays excluded");
  });
  assert.deepEqual(wrong, [], "F05: reviewed service cases");
}

// ═══ F06 — licence operations are a closed set, checked at start, issuance and grant ═══
const licence = (operation: string) => ({
  licensee_name: "Pemilik Dua",
  permitted_operation: operation,
  territory: "Indonesia",
  permission_end: "2030-01-01",
});
const licenseeFlow = (operation = "Operasional waralaba"): FlowOpts => ({
  user: "user_owner2", slug: "kopi-sintetis-dua", grantType: "licensee", licence: licence(operation),
});
async function licenseeWorld() {
  const w = await makeWorld();
  w.run("UPDATE franchises SET brand_name = 'Kopi Sintetis' WHERE id = 'fr_2'");
  return w;
}
async function f06() {
  for (const operation of ["Tidak termasuk kafe", "Selain kafe", "Kafe kecuali minuman", "Operasional"]) {
    const w = await licenseeWorld();
    const start = await startProof(w, licenseeFlow(operation));
    assert.equal(start.status, 400, `F06 start "${operation}": ${start.status} ${JSON.stringify(start.json)}`);
    assert.equal(start.json.error, "INVALID_LICENSE_OPERATION");
  }
  {
    const w = await licenseeWorld();
    const { proofId, lease } = await toCertificateLease(w, licenseeFlow());
    w.run("UPDATE brand_proofs SET permitted_operation = 'Tidak termasuk kafe' WHERE id = ?", proofId);
    const issued = await w.worker((await certificateResult(w, lease)).body);
    assert.equal(issued.status, 409, `F06 issuance: ${JSON.stringify(issued.json)}`);
    assert.equal(stateOf(w, proofId), "certificate_check");
  }
  {
    const w = await licenseeWorld();
    const { proofId, lease } = await toLetterLease(w, licenseeFlow());
    w.run("UPDATE brand_proofs SET permitted_operation = 'Selain kafe' WHERE id = ?", proofId);
    const res = await w.worker((await letterResult(w, lease)).body);
    assert.equal(res.status, 409, `F06 grant: ${JSON.stringify(res.json)}`);
    assert.deepEqual(publicEffects(w), NO_EFFECT, "F06: no grant, approval audit or rebuild");
  }
  {
    const w = await licenseeWorld();
    const { proofId, lease } = await toLetterLease(w, licenseeFlow());
    assert.equal((await w.worker((await letterResult(w, lease)).body)).status, 200, "F06: authorised licensee");
    assert.equal(stateOf(w, proofId), "granted");
  }
  {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    assert.equal((await w.worker((await letterResult(w, lease)).body)).status, 200, "F06: registered owner");
    assert.equal(stateOf(w, proofId), "granted");
  }
  // The applicant control offers exactly the set the server accepts.
  const ctx: any = { window: { location: { search: "" } }, URLSearchParams };
  vm.runInNewContext(readFileSync(path.join(APP_DIR, "js", "profile-applicant.js"), "utf8"), ctx);
  const html = ctx.window.FranchiseProfileApplicant.createRenderer(
    { data: { brand_proof_auto_enabled: true, owned_franchises: [], brand_proofs: [] } },
    { attr: (s: string) => String(s), escapeHtml: (s: string) => String(s) },
  ).noticesPanel();
  const select = /<select[^>]*name="permitted_operation"[^>]*>([\s\S]*?)<\/select>/.exec(html);
  assert.ok(select, "F06: permitted operation is a SELECT control");
  const offered = [...select![1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(offered, [...(core.LICENSE_OPERATIONS || [])], "F06: select and server share one set");
}

// ═══ F07 — only a complete, current result has an effect, exactly once ═══
function variants(body: Record<string, any>, keys: string[]) {
  const out: Array<[string, Record<string, any>]> = [];
  for (const key of keys) {
    const omitted = { ...body };
    delete omitted[key];
    out.push([`omit ${key}`, omitted]);
    const value = body[key];
    const changed = key === "fields"
      ? { ...value, registration_canonical: "" }
      : key === "ok" ? "true"
        : /sha256|digest$|hash$|fingerprint/.test(key) ? "0".repeat(64)
          : key === "hash_alg" || key === "digest_alg" ? "md5"
            : `${value}x`;
    out.push([`change ${key}`, { ...body, [key]: changed }]);
  }
  return out;
}
const CERT_KEYS = ["ok", "operation_id", "certificate_sha256", "fields", "challenge_hash", "base_file_id", "base_pdf_sha256", "statement_digest", "signer_fingerprint_sha256", "digest_alg"];
const LETTER_KEYS = ["ok", "operation_id", "snapshot_digest", "certificate_sha256", "statement_digest", "signed_letter_sha256", "base_pdf_sha256", "attestation_id", "attestation_version", "signer_fingerprint", "hash_alg", "linkage_method"];
// Values only the verifier knows: a different but well-formed value cannot be told apart by the server.
const UNVERIFIABLE: Record<string, Set<string>> = {
  certificate_check: new Set(["change challenge_hash", "change statement_digest"]),
  letter_check: new Set(["change signer_fingerprint"]),
};

async function rejectEach(w: World, proofId: string, body: Record<string, any>, keys: string[], stage: string) {
  const accepted: string[] = [];
  for (const [label, variant] of variants(body, keys)) {
    if (UNVERIFIABLE[stage].has(label)) continue;
    const res = await w.worker(variant);
    if (res.status < 400 || stateOf(w, proofId) !== stage) {
      accepted.push(`${label} -> ${res.status} ${stateOf(w, proofId)}`);
      break;
    }
  }
  assert.deepEqual(accepted, [], `F07 ${stage}: incomplete or mismatched result refused`);
}

async function rollbackEachStatement(w: World, proofId: string, body: Record<string, any>, match: RegExp) {
  const before = JSON.stringify(publicEffects(w));
  let position = 0;
  for (; position < 60; position += 1) {
    const fault = { match, index: position } as { match: RegExp; index: number; fired?: boolean };
    w.db.faults.current = fault;
    const res = await w.worker(body);
    w.db.faults.current = null;
    if (!fault.fired) return { position, res };
    assert.ok(res.status >= 400, `F07 rollback at statement ${position}: ${res.status}`);
    assert.equal(stateOf(w, proofId), "letter_check", `F07 rollback at statement ${position}`);
    assert.equal(JSON.stringify(publicEffects(w)), before, `F07 rollback at statement ${position}: no effect`);
  }
  throw new Error("F07: commit batch never completed");
}

async function f07() {
  {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    await rejectEach(w, proofId, cert.body, CERT_KEYS, "certificate_check");
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proof_challenges").n, 0, "F07: no challenge issued by refused results");
    const first = await w.worker(cert.body);
    assert.equal(first.status, 200, `F07 issuance: ${JSON.stringify(first.json)}`);
    const replay = await w.worker({ ...cert.body, lease_token: "lease_renewed" });
    assert.equal(replay.json.replayed, true, `F07: lost issuance reply replays: ${JSON.stringify(replay.json)}`);
    assert.equal((await w.worker({ ...cert.body, statement_digest: "0".repeat(64) })).status, 409);
  }
  {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    const letter = await letterResult(w, lease);
    await rejectEach(w, proofId, letter.body, LETTER_KEYS, "letter_check");
    assert.deepEqual(publicEffects(w), NO_EFFECT, "F07: refused results have no effect");
    // Lost reply before commit: the lease expires, the same operation is offered again.
    w.run("UPDATE brand_proofs SET lease_expires_at = '2000-01-01 00:00:00', next_eligible_at = '2000-01-01 00:00:00' WHERE id = ?", proofId);
    const renewed = await claim(w);
    const again = await letterResult(w, renewed);
    assert.ok(letter.inp.operation_id && again.inp.operation_id === letter.inp.operation_id, "F07: operation id is stable across leases");
    const done = await rollbackEachStatement(w, proofId, again.body, /SET state = 'granted'/);
    assert.ok(done.position >= 8, `F07: every grant statement exercised (${done.position})`);
    assert.equal(done.res.status, 200, `F07 grant: ${JSON.stringify(done.res.json)}`);
    const effects = publicEffects(w);
    const replay = await w.worker({ ...again.body, lease_token: "lease_other" });
    assert.equal(replay.json.replayed, true, "F07: exact retry after commit");
    assert.deepEqual(publicEffects(w), effects, "F07: one effect only");
  }
  {
    // The snapshot taken at start must still match the listing when deciding.
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w);
    w.run("UPDATE brand_proofs SET snapshot_digest = ? WHERE id = ?", "1".repeat(64), proofId);
    const letter = await letterResult(w, lease);
    const res = await w.worker(letter.body);
    assert.equal(res.status, 409, `F07: listing snapshot differs from original: ${JSON.stringify(res.json)}`);
    assert.deepEqual(publicEffects(w), NO_EFFECT);
  }
  {
    const w = await makeWorld();
    const { proofId, lease } = await toLetterLease(w, takedownOpts());
    const letter = await letterResult(w, lease);
    await rejectEach(w, proofId, letter.body, LETTER_KEYS, "letter_check");
    assert.deepEqual(publicEffects(w), NO_EFFECT, "F07: refused complaint results have no effect");
    const done = await rollbackEachStatement(w, proofId, letter.body, /SET state = 'hidden'/);
    assert.ok(done.position >= 8, `F07: every hide statement exercised (${done.position})`);
    assert.equal(done.res.status, 200, `F07 hide: ${JSON.stringify(done.res.json)}`);
    const report = w.one("SELECT id FROM listing_reports");
    const restored = await handleRestoreModeratedListing(
      w.db,
      { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] },
      { publication_id: "pub_imp", slug: "merek-impostor", expected_publication_status: "hidden", expected_report_id: report.id },
    );
    assert.equal(restored.status, 200);
    const replay = await w.worker(letter.body);
    assert.equal(replay.status, 200, `F07: exact retry after restore: ${JSON.stringify(replay.json)}`);
    assert.equal(replay.json.replayed, true);
    assert.equal(w.one("SELECT publication_status AS s FROM franchise_site_publications WHERE id = 'pub_imp'").s, "published", "F07: restore is not undone");
  }
  {
    // Two accounts, one registration: one grant.
    const w = await licenseeWorld();
    const first = await toLetterLease(w);
    assert.equal((await w.worker((await letterResult(w, first.lease)).body)).status, 200);
    const second = await toLetterLease(w, licenseeFlow());
    const res = await w.worker((await letterResult(w, second.lease)).body);
    assert.equal(res.status, 409, `F07 competing account: ${JSON.stringify(res.json)}`);
    assert.equal(w.one("SELECT COUNT(*) AS n FROM brand_proofs WHERE state = 'granted'").n, 1);
  }
  // The scheduled worker sends exactly the result shape exercised above, echoing the server's operation id.
  const probe = execFileSync(PY_BIN, ["-c", `
import importlib.util, sys, os, base64, json
spec = importlib.util.spec_from_file_location('bpv', r'${PY_VERIFIER}')
m = importlib.util.module_from_spec(spec); sys.modules['bpv'] = m; spec.loader.exec_module(m)
m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
m._fetch_github_oidc_token = lambda a: 'fake'
m._fetch_worker_binary = lambda *a, **k: b'%PDF-1.5'
m._upload_worker_binary = lambda *a, **k: {'success': True, 'base_file_id': 'bpf_1'}
sent = {}
for stage in ('certificate_check', 'letter_check'):
    claims = []
    def post(url, oidc, payload, timeout_s=30):
        if payload['action'] == 'claim_lease':
            claims.append(1)
            return {'success': True, 'leased': len(claims) == 1, 'lease': {'proof_id': 'p', 'lease_token': 'l', 'stage': stage}}
        if payload['action'] == 'fetch_lease_input':
            return {'success': True, 'operation_id': 'op_from_server', 'certificate_sha256': 'c', 'letter_template': {}}
        if payload['action'] == 'submit_lease_result':
            sent[stage] = payload
        return {'success': True}
    m._post_worker_json = post
    m.run_isolated_verification = lambda req, timeout_s=30: {'ok': True, 'receipt_sha256': 'r', 'base_pdf_b64': base64.b64encode(b'%PDF-1.5').decode(), 'certificate_sha256': 'c', 'fields': {}, 'base_pdf_sha256': 'b', 'statement_digest': 's', 'signing_time_untrusted': None, 'signer_fingerprint_sha256': 'f', 'digest_alg': 'sha1', 'signed_letter_sha256': 'g', 'signer_fingerprint': 'f', 'hash_alg': 'sha256', 'linkage_method': 'attested_holder_id'}
    m.run_worker_cycle('https://franchisee.id', 'aud', max_items=1)
print(json.dumps({k: {'keys': sorted(v), 'operation_id': v['operation_id']} for k, v in sent.items()}))
`], { timeout: 15000, windowsHide: true, encoding: "utf8" });
  const sent = JSON.parse(probe.trim().split(/\r?\n/).pop()!);
  const expected = (keys: string[], extra: string[]) => [...keys, "action", "proof_id", "lease_token", "stage", ...extra].sort();
  assert.deepEqual(sent.certificate_check.keys, expected(CERT_KEYS, ["signing_time_untrusted"]), "F07: worker certificate result shape");
  assert.deepEqual(sent.letter_check.keys, expected(LETTER_KEYS, []), "F07: worker letter result shape");
  assert.equal(sent.certificate_check.operation_id, "op_from_server");
  assert.equal(sent.letter_check.operation_id, "op_from_server");
}

// ═══ F10 — delivery follows the current operation, including invalidation and erasure ═══
async function grantedWorld() {
  const w = await makeWorld();
  const { proofId, lease } = await toLetterLease(w);
  assert.equal((await w.worker((await letterResult(w, lease)).body)).status, 200);
  return { w, proofId };
}
export const delivery = async (w: World, proofId: string) => (await core.lookupDeliveryStatusBatch(w.db, [proofId])).get(proofId);
const setRebuild = (w: World, reason: string, status: string) => w.run(
  `UPDATE site_rebuild_requests SET status = ?, deployed_at = CASE WHEN ? = 'deployed' THEN CURRENT_TIMESTAMP ELSE NULL END WHERE reason = ?`,
  status, status, reason,
);
async function f10() {
  for (const grantToken of [null, "zzzz_sorts_last", "0000_sorts_first"]) {
    const { w, proofId } = await grantedWorld();
    if (grantToken) {
      w.run("UPDATE brand_proofs SET operation_token = ? WHERE id = ?", grantToken, proofId);
      w.run("UPDATE brand_proof_rebuild_receipts SET operation_token = ? WHERE proof_id = ?", grantToken, proofId);
    }
    assert.equal(await delivery(w, proofId), "pending");
    setRebuild(w, "brand_proof_granted", "deployed");
    assert.equal(await delivery(w, proofId), "confirmed", "F10: grant confirmed on its own deployment");
    w.run("UPDATE franchises SET phone = '08999999999' WHERE id = 'fr_1'");
    assert.equal(stateOf(w, proofId), "invalidated");
    assert.equal(await delivery(w, proofId), "pending", "F10: removal pending before build");
    setRebuild(w, "brand_proof_invalidated", "failed_retryable");
    assert.equal(await delivery(w, proofId), "pending", "F10: removal pending after failed build");
    setRebuild(w, "brand_proof_invalidated", "deployed");
    assert.equal(await delivery(w, proofId), "confirmed", "F10: removal confirmed on deployment of the matching removal");
  }
  const { w, proofId } = await grantedWorld();
  setRebuild(w, "brand_proof_granted", "deployed");
  const erased = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
  assert.equal(erased.state, "committed", `F10: ${JSON.stringify(erased)}`);
  assert.equal(await delivery(w, proofId), "pending", "F10: erasure removal pending");
  w.run("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = CURRENT_TIMESTAMP WHERE status <> 'deployed'");
  assert.equal(await delivery(w, proofId), "confirmed", "F10: erasure removal confirmed");
}

// ═══ F11 — the shipped profile page resumes the listing it shows ═══
export type FakeFile = { name: string; bytes: Uint8Array };
function fakeForm(html: string) {
  const open = /<form[^>]*data-brand-proof-form[^>]*>/.exec(html);
  if (!open) return null;
  const body = html.slice(open.index, html.indexOf("</form>", open.index));
  const attrs = new Map([...open[0].matchAll(/\s([a-z-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const options = [...body.matchAll(/<option value="([^"]*)"([^>]*)>/g)].map((m) => {
    const data = new Map([...m[2].matchAll(/([a-z-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    return { value: m[1], selected: /\sselected/.test(m[2]), getAttribute: (k: string) => data.get(k) ?? null };
  });
  // Only options of the listing select, not of the permitted-operation select.
  const listingBlock = /<select id="bp-listing"[\s\S]*?<\/select>/.exec(body)?.[0] || "";
  const listingOptions = options.filter((o) => listingBlock.includes(`<option value="${o.value}"`));
  const selectedIndex = Math.max(0, listingOptions.findIndex((o) => o.selected));
  const select: any = { options: listingOptions, selectedIndex, value: listingOptions[selectedIndex]?.value || "" };
  const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
  const flag = (tag: string, name: string) => new RegExp(`\\s${name}(?=[\\s/>=])`).test(tag);
  const control = (tag: string) => ({
    value: attr(tag, "type") === "file" ? "" : (attr(tag, "value") ?? ""), textContent: "", files: [] as FakeFile[],
    required: flag(tag, "required"), disabled: flag(tag, "disabled"), pattern: attr(tag, "pattern"),
  });
  const inputTag = (name: string) => new RegExp(`<input[^>]*\\sname="${name}"[^>]*>`).exec(body)?.[0] || "<input >";
  const fields: Record<string, any> = {
    certificate_pdf: control(inputTag("certificate_pdf")), signed_letter_pdf: control(inputTag("signed_letter_pdf")),
    claimed_registration_number: control(inputTag("claimed_registration_number")), claimed_class: control(inputTag("claimed_class")),
    status: control("<p >"), submit: control(/<button type="submit"[^>]*>/.exec(body)?.[0] || "<button >"),
  };
  select.required = flag(/<select id="bp-listing"[^>]*>/.exec(body)?.[0] || "<select >", "required");
  const retryLinks = new Map<string, string>();
  const retry = { getAttribute: (k: string) => retryLinks.get(k) ?? null, setAttribute: (k: string, v: string) => { retryLinks.set(k, v); } };
  const refusal = { hidden: true };
  const form: any = {
    fields,
    select: listingBlock ? select : null,
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    querySelector: (sel: string) => {
      if (sel === "#bp-listing") return form.select;
      if (sel.includes("data-proof-refusal")) return /data-proof-refusal/.test(body) ? refusal : null;
      if (sel.includes("data-proof-retry")) return /data-proof-retry/.test(body) ? retry : null;
      const named = /name="([a-z_]+)"/.exec(sel)?.[1];
      if (named) return fields[named] || null;
      if (sel.includes("data-proof-status")) return fields.status;
      if (sel.includes('type="submit"')) return fields.submit;
      return null;
    },
    closest: () => null,
  };
  // The delegated click handler asks the target what it is.
  select.closest = (sel: string) => (sel === "[data-brand-proof-form]" ? form : null);
  select.matches = (sel: string) => sel === "#bp-listing";
  return form;
}

export type ProfileGate = {
  hold: null | ((url: URL) => Promise<void> | null);
  afterResponse: null | ((url: URL) => Promise<void> | null);
  rewrite: null | ((url: URL, response: Response) => Promise<Response | void> | Response | void);
  auth: null | (() => Promise<void> | null);
};

export async function openProfile(
  w: World, userId: string, search: string, patch: (payload: any) => void = () => {},
  preset: Partial<ProfileGate> & { withoutUser?: boolean; withoutForm?: boolean } = {},
) {
  // The proof section lives on the Listing tab (docs/product/PROFILE_ROLES.md).
  if (!/[?&](tab|takedown)=/.test(search)) search = (search ? search + "&" : "?") + "tab=listing";
  const calls: string[] = [];
  let currentUser = userId;
  let form: any = null;
  let html = "";
  let history: string | null = null;
  let renders = 0;
  let redraws = 0; // the history redrawn in place
  const watchers: Function[] = [];
  const clerk = { session: { id: "s" }, user: { id: userId }, addListener(fn: Function) { watchers.push(fn); } };
  if (preset.withoutUser) (clerk as any).user = null;
  let reloads = 0;
  const downloads: Uint8Array[] = [];
  const pendingBlobs: Promise<void>[] = [];
  const listeners: Record<string, Function> = {};
  let retry: Function | null = null;
  const root = {
    set innerHTML(value: string) { html = value; history = null; form = fakeForm(value); renders += 1; },
    get innerHTML() { return html; },
    querySelector: (sel: string) => {
      if (sel === "[data-brand-proof-form]") return form;
      if (sel === "[data-proof-status]") return form?.fields.status || null;
      if (sel === "[data-profile-retry]" && html.includes("data-profile-retry")) return { addEventListener(_: string, fn: Function) { retry = fn; } };
      if (sel === "[data-proof-history]" && html.includes("data-proof-history")) {
        // Like a DOM node: writing to one that a later render replaced changes nothing on the page.
        const render = renders;
        return { set innerHTML(value: string) { if (render === renders) { history = value; redraws += 1; } }, get innerHTML() { return historyHtml(); } };
      }
      return null;
    },
    addEventListener(type: string, fn: Function) { listeners[type] = fn; },
  };
  const historyHtml = () => {
    if (history !== null) return history;
    const from = html.indexOf("data-proof-history>");
    return from < 0 ? "" : html.slice(from, html.indexOf("Riwayat Pengajuan", from));
  };
  const gate: ProfileGate = { hold: null, afterResponse: null, rewrite: null, auth: null, ...preset };
  // The page's own request deadlines, kept so a case can let one pass without waiting for it.
  const deadlines = new Map<any, { ms: number; run: () => void }>();
  const signals: Array<{ target: URL; signal: AbortSignal }> = [];
  const pageTimeout = (run: () => void, ms = 0) => {
    const timer: any = setTimeout(() => { deadlines.delete(timer); run(); }, ms);
    if (ms >= 1000) deadlines.set(timer, { ms, run });
    return timer;
  };
  const pageClearTimeout = (timer: any) => { deadlines.delete(timer); clearTimeout(timer); };
  const fetch = async (url: string, init: any = {}) => {
    const target = new URL(String(url), ORIGIN);
    calls.push(target.pathname + target.search);
    if (init.signal) signals.push({ target, signal: init.signal });
    await gate.hold?.(target);
    if (target.pathname === "/profile-data") {
      const payload = { success: true, ...(await loadProfileData(w.db, actorFor(currentUser), { env: w.env })) };
      patch(payload);
      await gate.afterResponse?.(target);
      return new Response(JSON.stringify(payload));
    }
    if (target.pathname === "/get-franchises") {
      const slug = target.searchParams.get("slug");
      return new Response(JSON.stringify({ data: [{ slug, brand_name: slug }] }));
    }
    assert.equal(target.pathname, "/trademark-proof", `unexpected request ${url}`);
    const headers: Record<string, string> = { Origin: ORIGIN, "x-test-user": currentUser, "Content-Type": init.headers?.["Content-Type"] || "application/json" };
    if (init.method !== "POST") {
      let response = await route.onRequestGet({ request: new Request(target, { headers }), env: w.env });
      const rewritten = await gate.rewrite?.(target, response);
      if (rewritten) response = rewritten;
      await gate.afterResponse?.(target);
      return response;
    }
    const body = typeof init.body === "string" ? init.body : Buffer.from((init.body as FakeFile).bytes);
    let posted = await route.onRequestPost({ request: new Request(target, { method: "POST", headers, body }), env: w.env });
    posted = (await gate.rewrite?.(target, posted)) || posted;
    await gate.afterResponse?.(target);
    return posted;
  };
  const text = (s: unknown) => String(s ?? "");
  const window: any = {
    setTimeout,
    location: { search, pathname: "/profil/", hash: "", origin: ORIGIN, reload() { reloads += 1; } },
    FranchiseAuth: { init: async () => clerk, getAuthHeaders: async () => { await gate.auth?.(); return { Authorization: "Bearer t" }; } },
    FranchiseFetch: { readJson: async (r: Response) => r.json() },
    FranchiseProfileUi: { attr: text, escapeHtml: text, errorBox: text, roleBadges: () => "", emptyInline: text, emptyState: text, statusLabel: text },
    FranchiseProfileOpportunities: {
      create: () => ({
        clearSavedOpportunities() {}, hasAskedInfo: () => false, isOpportunitySaved: () => false, loadSavedOpportunities: () => [],
        mergeSavedOpportunities: (s: any[]) => s || [], opportunityById: () => null, persistSavedOpportunities() {},
      }),
    },
  };
  const ctx: any = {
    window,
    document: {
      querySelector: () => root, getElementById: () => null,
      // One logged-out menu link, so the shipped navbar gets as far as watching the sign-in.
      querySelectorAll: () => [{ querySelectorAll: () => [{ getAttribute: () => "/login", closest: () => null, querySelector: () => null }] }],
      createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} },
    },
    URL: class extends URL {
      static createObjectURL(blob: Blob) { pendingBlobs.push(blob.arrayBuffer().then((b) => { downloads.push(new Uint8Array(b)); })); return "blob:test"; }
      static revokeObjectURL() {}
    },
    URLSearchParams, fetch, console, AbortController, setTimeout: pageTimeout, clearTimeout: pageClearTimeout,
    FormData: class {
      constructor(private f: any) {}
      get(k: string) {
        if (k === "purpose") return this.f.getAttribute("data-purpose");
        if (k === "slug") return this.f.select ? this.f.select.value : this.f.getAttribute("data-selected-slug");
        if (k === "grant_type") return "owner";
        return this.f.fields[k]?.value ?? "";
      }
    },
  };
  // Same order as the profile page: the navbar first.
  vm.runInNewContext(readFileSync(path.join(APP_DIR, "js", "auth-navbar.js"), "utf8"), ctx);
  vm.runInNewContext(readFileSync(path.join(APP_DIR, "js", "profile-applicant.js"), "utf8"), ctx);
  vm.runInNewContext(readFileSync(path.join(APP_DIR, "js", "profile-page.js"), "utf8"), ctx);
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 5)); };
  await settle();
  if (!preset.withoutUser && !preset.withoutForm) assert.ok(form, `profile form rendered: ${html.slice(0, 200)}`);
  return {
    calls,
    get form() { return form; },
    gate,
    downloads,
    signals,
    // Lets the page's running deadline of this length pass.
    async expire(ms: number) {
      const due = [...deadlines].filter(([, deadline]) => deadline.ms === ms);
      assert.ok(due.length, `no request deadline of ${ms} ms is running`);
      for (const [timer, deadline] of due) { pageClearTimeout(timer); deadline.run(); }
      await settle();
    },
    history: historyHtml,
    // What a browser would do with this click: nothing when the button is disabled or a constraint fails.
    async submit() {
      const f = form.fields;
      const invalid = [f.claimed_registration_number, f.claimed_class, f.certificate_pdf, f.signed_letter_pdf].filter((c: any) => !c.disabled && (
        (c.required && !c.value) || (c.pattern && c.value && !new RegExp(`^(?:${c.pattern})$`).test(c.value))
      ));
      const listingMissing = form.select && form.select.required && !form.select.value;
      for (const c of [f.certificate_pdf, f.signed_letter_pdf]) assert.ok(!(c.disabled && c.files.length), "a disabled file control cannot receive a file");
      if (f.submit.disabled || invalid.length || listingMissing) return false;
      await listeners.submit({ preventDefault() {}, target: { closest: (s: string) => (s === "[data-brand-proof-form]" ? form : null) } });
      await settle();
      return true;
    },
    async click(attribute: string, id: string) {
      assert.ok(historyHtml().includes(`${attribute}="${id}"`), `no ${attribute} control for ${id}`);
      // Like a DOM node, the button leaves the page when the page or its history is redrawn.
      const [drawn, redrawn] = [renders, redraws];
      const button = { getAttribute: (k: string) => (k === attribute ? id : null), get isConnected() { return drawn === renders && redrawn === redraws; } };
      await listeners.click({ preventDefault() {}, target: { closest: (s: string) => (s.includes(`[${attribute}]`) ? button : null) } });
      await settle();
      await Promise.all(pendingBlobs);
    },
    async pick(value: string) {
      form.select.selectedIndex = form.select.options.findIndex((o: any) => o.value === value);
      form.select.value = value;
      await listeners.change({ target: form.select });
      await settle();
    },
    // A different signed-in account for subsequent requests.
    setUser(id: string) { currentUser = id; },
    // The address the page was opened with, when a case needs another one.
    search(value: string) { window.location.search = value; },
    // The live Clerk object: its session and user change under the page when the account changes.
    clerk,
    // The sign-in ends or changes and Clerk tells its listeners; `silent` leaves them uninformed.
    changeSignIn(next: { session: string; user: string } | null, { silent = false } = {}) {
      Object.assign(clerk, { session: next && { id: next.session }, user: next && { id: next.user } });
      if (!silent) for (const fn of watchers) fn({ session: clerk.session, user: clerk.user });
    },
    get reloads() { return reloads; },
    get listenerCount() { return watchers.length; },
    // The revision states the shipped page decodes.
    get proofStates() { return [...(window.FranchiseProofStages?.keys() ?? [])] as string[]; },
    async retry() { assert.ok(retry && html.includes("data-profile-retry"), "no retry button"); await retry(); await settle(); },
    // Another control on the page (asking a brand for information) posts and then refreshes the profile.
    async refresh() {
      const button = { getAttribute: () => "fr_1" };
      await listeners.click({ preventDefault() {}, target: { closest: (s: string) => (s === "[data-create-inquiry]" ? button : null) } });
      await settle();
    },
    html: () => html,
    // A tab click re-renders the panel from the current payload, without a profile refresh.
    async tab(id: string) {
      await listeners.click({ preventDefault() {}, target: { closest: (s: string) => (s === "[data-profile-tab]" ? { getAttribute: () => id } : null) } });
      await settle();
    },
  };
}

export const uploads = (calls: string[]) => calls.filter((c) => c.includes("action=upload_"));
export const starts = (calls: string[]) => calls.filter((c) => c === "/trademark-proof");

async function f11() {
  for (const truncated of [false, true]) {
    for (const stage of ["started", "awaiting_signature"]) {
      const w = await makeWorld();
      // Sole owned listing, no ?listing= in the address.
      w.run("DELETE FROM legacy_declaration_holds");
      w.run("UPDATE franchises SET owner_user_id = 'user_owner2' WHERE id = 'fr_hold'");
      let proofId: string;
      let file: FakeFile;
      let field: string;
      if (stage === "started") {
        proofId = (await startProof(w)).json.proof.id;
        file = { name: "cert.pdf", bytes: budiCert() };
        field = "certificate_pdf";
      } else {
        const c = await toCertificateLease(w);
        const cert = await certificateResult(w, c.lease);
        assert.equal((await w.worker(cert.body)).status, 200);
        proofId = c.proofId;
        file = { name: "signed.pdf", bytes: signLetter(cert.base, "budi") };
        field = "signed_letter_pdf";
      }
      const page = await openProfile(w, "user_owner", "", truncated ? (p) => { p.brand_proofs = []; } : undefined);
      const label = `F11 sole listing, ${stage}${truncated ? ", truncated history" : ""}`;
      assert.equal(page.form.select.value, "kopi-sintetis", `${label}: resolved listing is selected`);
      assert.equal(page.form.select.options[page.form.select.selectedIndex].getAttribute("data-pub-id"), "pub_1", `${label}: publication id carried by the profile payload`);
      assert.equal(page.form.getAttribute("data-resume-proof-id"), proofId, `${label}: bound on load`);
      page.form.fields[field].files = [file];
      page.form.fields[field].value = file.name;
      // Re-selecting the same listing must not drop the chosen file.
      await page.pick("kopi-sintetis");
      assert.equal(page.form.fields[field].value, file.name, `${label}: file kept when the target is unchanged`);
      await page.submit();
      assert.equal(uploads(page.calls).length, 1, `${label}: one upload (${page.form.fields.status.textContent})`);
      assert.ok(uploads(page.calls)[0].includes(`proof_id=${proofId}`), `${label}: correct revision`);
      assert.equal(starts(page.calls).length, 0, `${label}: no extra start`);
      assert.equal(stateOf(w, proofId), stage === "started" ? "certificate_check" : "letter_check", label);
    }
  }
  {
    // A complaint form has no listing select; its open revision is found by slug when history is truncated.
    const w = await makeWorld();
    const proofId = (await startProof(w, takedownOpts())).json.proof.id;
    const page = await openProfile(w, "user_complainant", "?takedown=merek-impostor", (p) => { p.brand_proofs = []; });
    assert.equal(page.form.getAttribute("data-resume-proof-id"), proofId, "F11 complaint: bound on load");
    const plan = w.rows("EXPLAIN QUERY PLAN SELECT id FROM franchise_site_publications WHERE site_id = 'a' AND slug = 'b' LIMIT 1");
    assert.match(plan[0].detail, /^SEARCH franchise_site_publications USING (COVERING )?INDEX .*\(site_id=\? AND slug=\?\)/);
  }
  // Two owned targets: the address picks one, switching clears the file and binds the other.
  const w = await makeWorld();
  w.run("DELETE FROM legacy_declaration_holds");
  const a = (await startProof(w)).json.proof.id;
  const b = (await startProof(w, { slug: "merek-ditahan" })).json;
  const page = await openProfile(w, "user_owner", "?listing=fr_1", (p) => { p.brand_proofs = []; });
  assert.equal(page.form.getAttribute("data-resume-proof-id"), a, "F11 two targets: bound on load");
  page.form.fields.certificate_pdf.value = "a.pdf";
  const other = page.form.select.options.find((o: any) => o.value && o.value !== "kopi-sintetis");
  assert.ok(other, `F11: second owned listing offered (${JSON.stringify(b)})`);
  await page.pick(other.value);
  assert.equal(page.form.fields.certificate_pdf.value, "", "F11: file cleared on a real target change");
  assert.notEqual(page.form.getAttribute("data-resume-proof-id"), a, "F11: old revision unbound");
}

// ═══ F12 — no file evidence survives erasure, in any file state or cleanup order ═══
const residue = (w: World) => ({
  files: w.one("SELECT COUNT(*) AS n FROM brand_proof_files WHERE sha256 <> 'purged' OR object_version IS NOT NULL").n,
  proofs: w.one(`SELECT COUNT(*) AS n FROM brand_proofs WHERE certificate_sha256 IS NOT NULL OR base_pdf_sha256 IS NOT NULL
                 OR signed_letter_sha256 IS NOT NULL OR statement_digest IS NOT NULL OR challenge_hash IS NOT NULL`).n,
  challenges: w.one("SELECT COUNT(*) AS n FROM brand_proof_challenges").n,
});
const CLEAN = { files: 0, proofs: 0, challenges: 0 };
const outstanding = (w: World) => w.one("SELECT r2_bytes_outstanding AS n FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'").n;
const drain = (w: World) => core.drainBrandProofFileCleanup(w.db, w.bucket, { limit: 25 });

async function f12() {
  const publicBucket = createFakeR2Bucket();
  // The private files leave through the maintenance drain, never inside the erasure.
  const erase = async (w: World) => {
    const result = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
    assert.equal(result.state, "committed", `F12: ${JSON.stringify(result)}`);
  };
  {
    // Stored files, erasure deletes immediately. A public object with the same key is untouched.
    const w = await makeWorld();
    await toLetterLease(w);
    const key = w.one("SELECT object_key AS k FROM brand_proof_files LIMIT 1").k;
    await publicBucket.put(key, new Uint8Array([9]));
    await erase(w);
    await drain(w);
    assert.deepEqual(residue(w), CLEAN, "F12 stored");
    assert.equal(outstanding(w), 0, "F12: bytes released");
    await drain(w);
    assert.equal(outstanding(w), 0, "F12: released exactly once");
    assert.ok(publicBucket.store.has(key), "F12: public storage unchanged");
  }
  {
    // Failed delete: evidence already gone, handle and accounting stay until deletion succeeds.
    const w = await makeWorld();
    await toCertificateLease(w);
    const held = outstanding(w);
    w.bucket.setFailDelete(true);
    await erase(w);
    assert.deepEqual(residue(w), CLEAN, "F12 failed delete");
    assert.equal(outstanding(w), held, "F12: still charged while undeleted");
    w.bucket.setFailDelete(false);
    await drain(w);
    assert.equal(outstanding(w), 0);
    assert.deepEqual(residue(w), CLEAN);
  }
  {
    // Real delayed write that settles after erasure.
    const w = await makeWorld();
    const proofId = (await startProof(w)).json.proof.id;
    let release!: () => void;
    let entered!: () => void;
    const inPut = new Promise<void>((r) => { entered = r; });
    w.bucket.setPutHook(async () => { entered(); await new Promise<void>((r) => { release = r; }); });
    const upload = w.upload("user_owner", "upload_certificate", proofId, budiCert());
    await inPut;
    w.bucket.setPutHook(null);
    await erase(w);
    release();
    await upload;
    await drain(w);
    assert.deepEqual(residue(w), CLEAN, "F12 in-flight");
    assert.equal(outstanding(w), 0, "F12 in-flight: released once");
    assert.equal(w.bucket.store.size, 0, "F12 in-flight: private object removed");
  }
  for (const order of ["summary-first", "cleanup-first"]) {
    const w = await makeWorld();
    const { proofId } = await toCertificateLease(w);
    await w.applicant("user_owner", { action: "cancel", proof_id: proofId });
    const later = new Date(Date.now() + 31 * DAY);
    if (order === "summary-first") {
      await core.purgeRetiredProofSummaries(w.db, later, 50);
      await drain(w);
    } else {
      await drain(w);
      // The deletion acknowledgement itself drops evidence no stage needs; it does not wait for summary expiry.
      assert.equal(residue(w).files, 0, "F12: retired proof's deleted file keeps no digest or version");
      await core.purgeRetiredProofSummaries(w.db, later, 50);
    }
    assert.deepEqual(residue(w), CLEAN, `F12 ${order}`);
    assert.equal(outstanding(w), 0, `F12 ${order}: released`);
  }
}

// ═══ F13 — refusals change nothing; the daily request ceiling holds on every path ═══
async function f13() {
  const bucketRows = (w: World) => JSON.stringify(w.rows(
    "SELECT bucket_key, requests_used, starts_used, d1_reads_used, d1_writes_used, r2_bytes_reserved, r2_bytes_outstanding FROM brand_proof_quota_buckets ORDER BY bucket_key",
  ));
  const files = (w: World) => w.one("SELECT COUNT(*) AS n FROM brand_proof_files").n;
  const insertProof = (w: World, id: string, purpose = "badge") => w.run(
    `INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, created_at, updated_at)
     VALUES (?, ?, 'site_franchisee_id', 'pub_1', 'fr_1', 'user_owner', 'kopi-sintetis', 1, 's', 'owner', 'started', datetime('now'), datetime('now'))`, id, purpose);
  const slot = (w: World, id: string, proofId: string, size: number, extra: Record<string, unknown> = {}) => core.reserveAndCreateFileSlot(w.db, {
    fileId: id, proofId, role: "certificate", objectKey: `bp/${id}.pdf`, sizeBytes: size, sha256: "a".repeat(64), purgeDueAt: "2099-01-01 00:00:00", ...extra,
  });
  const day1 = new Date("2026-03-01T23:59:00Z");
  const day2 = new Date("2026-03-02T00:01:00Z");
  {
    const w = await makeWorld();
    insertProof(w, "bp_a");
    insertProof(w, "bp_b", "takedown");
    assert.equal((await slot(w, "f1", "bp_a", 1234, { now: day1 })).ok, true);
    for (const [label, caps] of [["outstanding", { hardCap: 1234 }], ["daily", { dailyByteCap: 1300 }]] as const) {
      const before = bucketRows(w);
      const res = await slot(w, `f_${label}`, "bp_b", 100, { now: day1, ...caps });
      assert.equal(res.ok, false, `F13 ${label} cap refuses`);
      assert.equal(files(w), 1, `F13 ${label} cap: zero slot changes`);
      assert.equal(bucketRows(w), before, `F13 ${label} cap: zero counter changes`);
    }
    // Daily allowance renews after midnight; outstanding bytes carry over.
    assert.equal((await slot(w, "f_next", "bp_b", 100, { now: day2, dailyByteCap: 1300 })).ok, true, "F13: daily cap renews");
    assert.equal(outstanding(w), 1334);
  }
  {
    const w = await makeWorld();
    for (const [label, opts] of [
      ["account starts", { accountStartsCap: 0 }],
      ["global starts", { globalStartsCap: 0 }],
      ["reads", { estimatedReads: core.BUDGET.D1_READS_DAY + 1 }],
      ["writes", { estimatedWrites: core.BUDGET.D1_WRITES_DAY + 1 }],
    ] as const) {
      await core.reserveStartQuota(w.db, "probe", { now: day1, accountStartsCap: 9, globalStartsCap: 9, estimatedReads: 1, estimatedWrites: 1 });
      const before = bucketRows(w).replace(/"account:other[^}]*\},?/g, "");
      const res = await core.reserveStartQuota(w.db, "probe", { now: day1, ...opts });
      assert.equal(res.ok, false, `F13 ${label} refuses`);
      assert.equal(bucketRows(w).replace(/"account:other[^}]*\},?/g, ""), before, `F13 ${label}: zero counter changes`);
    }
    assert.equal((await core.reserveStartQuota(w.db, "probe2", { now: day2, globalStartsCap: 1 })).ok, true, "F13: starts renew after midnight");
  }
  // Request ceiling through the handlers.
  const cap = core.BUDGET.REQUESTS_GLOBAL_DAY;
  const reserve = core.BUDGET.REQUESTS_RESERVE_DAY;
  assert.equal(cap, 1000);
  assert.ok(Number.isInteger(reserve) && reserve > 0 && reserve < cap, "F13: bounded cleanup/cancel reserve");
  const today = new Date().toISOString().slice(0, 10);
  const used = (w: World) => w.one("SELECT requests_used AS n FROM brand_proof_quota_buckets WHERE bucket_key = ?", `global:${today}`)?.n ?? 0;
  const setUsed = (w: World, n: number) => {
    w.run("INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'global_day')", `global:${today}`, today);
    w.run("UPDATE brand_proof_quota_buckets SET requests_used = ? WHERE bucket_key = ?", n, `global:${today}`);
  };
  const badToken = (w: World) => route.onRequestPost({
    request: new Request(`${ORIGIN}/trademark-proof`, { method: "POST", headers: { "Content-Type": "application/json", "X-Brand-Proof-Worker": "1", Authorization: "Bearer junk" }, body: "{}" }),
    env: w.env,
  });
  const status = (w: World) => route.onRequestGet({ request: new Request(`${ORIGIN}/trademark-proof`, { headers: { "x-test-user": "user_owner" } }), env: w.env });
  {
    const w = await makeWorld();
    const proofId = (await startProof(w)).json.proof.id;
    for (const [label, send] of [
      ["malformed", () => w.applicant("user_owner", "{not json")],
      ["anonymous", () => w.applicant(null, { action: "replace", proof_id: "x" })],
      ["cross-origin", () => w.applicant("user_owner", {}, { Origin: "https://evil.example" })],
      ["bad worker token", () => badToken(w)],
      ["status", () => status(w)],
    ] as const) {
      const before = used(w);
      await send();
      assert.equal(used(w), before + 1, `F13 ${label}: counted once`);
    }
    setUsed(w, cap - reserve);
    for (const [label, send] of [
      ["start", () => startProof(w)],
      ["malformed", () => w.applicant("user_owner", "{not json")],
      ["status", () => status(w)],
      ["bad worker token", () => badToken(w)],
      ["anonymous cancel", () => w.applicant(null, { action: "cancel", proof_id: proofId })],
    ] as const) {
      const res: any = await send();
      assert.ok(res.status === 429 || (label === "anonymous cancel" && res.status === 401), `F13 ${label} past the intake ceiling: ${res.status}`);
      assert.equal(used(w), cap - reserve, `F13 ${label}: no counter change`);
    }
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200, "F13: maintenance uses the reserve");
    const cancelled = await w.applicant("user_owner", { action: "cancel", proof_id: proofId });
    assert.equal(cancelled.status, 200, "F13: signed-in cancellation uses the reserve");
    setUsed(w, cap);
    assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: "missing" })).status, 429, "F13: the reserve is bounded");
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 429);
    assert.equal(used(w), cap);
  }
  {
    // Unknown or lapsed shared capacity stops new work only.
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const proofId = (await startProof(w)).json.proof.id;
    for (const value of [null, "2000-01-01 00:00:00", "not a date"]) {
      w.run("UPDATE brand_proof_control SET capacity_confirmed_until = ?", value);
      const starts = () => w.one("SELECT COALESCE(SUM(starts_used),0) AS n FROM brand_proof_quota_buckets").n;
      const before = starts();
      const start = await startProof(w, { slug: "merek-ditahan" });
      assert.equal(start.status, 503, `F13 capacity ${value}: start ${start.status}`);
      assert.equal(starts(), before);
      assert.equal((await w.upload("user_owner", "upload_certificate", proofId, budiCert())).status, 503, `F13 capacity ${value}: upload`);
      assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200);
    }
    assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: proofId })).status, 200, "F13: cancellation still works");
  }
  {
    // Exhausted build slots: the decision queues one request and spends no build.
    const w = await makeWorld();
    w.run(`INSERT OR REPLACE INTO site_publish_state (site_id, daily_publish_date, daily_publish_count, daily_publish_limit) VALUES (?, ?, 4, 4)`, SITE, today);
    const { proofId, lease } = await toLetterLease(w);
    assert.equal((await w.worker((await letterResult(w, lease)).body)).status, 200);
    assert.equal(w.one("SELECT daily_publish_count AS n FROM site_publish_state WHERE site_id = ?", SITE).n, 4);
    assert.equal(w.one("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE status = 'pending' AND entity_id = ?", proofId).n, 1);
  }
}

// ═══ F14 — disabled intake: outstanding lease and existing hold, through removal and cleanup ═══
async function f14() {
  const w = await makeWorld();
  const hide = await toLetterLease(w, takedownOpts());
  assert.equal((await w.worker((await letterResult(w, hide.lease)).body)).status, 200);
  const granted = await toLetterLease(w);
  assert.equal((await w.worker((await letterResult(w, granted.lease)).body)).status, 200);
  const open = await toLetterLease(w, { user: "user_owner2", slug: "kopi-sintetis-dua", cert: pki().certPdf({ brand: "Kopi Sintetis Dua", reg: "IDM000123456", goods: GOODS, holderLines: ["1. Budi", "Sintetis"] }) });
  const letter = await letterResult(w, open.lease);
  w.run("UPDATE brand_proof_control SET auto_enabled = 0, hides_enabled = 0, activation_version = activation_version + 1");
  w.env.BRAND_PROOF_AUTO_ENABLED = "0";
  assert.equal((await w.worker(letter.body)).status, 409, "F14: outstanding lease cannot commit");
  assert.equal((await startProof(w)).status, 503, "F14: no new work");
  assert.equal(stateOf(w, granted.proofId), "granted", "F14: stopping intake keeps grants");
  assert.equal(w.one("SELECT COUNT(*) AS n FROM listing_moderation_holds WHERE cleared_at IS NULL").n, 1, "F14: hold stays");
  const { handleSuspendBrandProofPolicy } = req("../functions/_dashboard-actions.js");
  const suspended = await handleSuspendBrandProofPolicy(w.db, { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] }, { policy_version: "pol-test-v1", reason: "rehearsal" });
  assert.equal(suspended.status, 200);
  assert.equal(await delivery(w, granted.proofId), "pending");
  w.run("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = CURRENT_TIMESTAMP");
  assert.equal(await delivery(w, granted.proofId), "confirmed", "F14: removal confirmed");
  assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200);
  while (w.one("SELECT COUNT(*) AS n FROM brand_proof_files WHERE state <> 'deleted'").n > 0) {
    assert.ok((await core.drainBrandProofFileCleanup(w.db, w.bucket, { limit: 25 })).deleted > 0, "F14: cleanup drains");
  }
  assert.equal(w.bucket.store.size, 0);
  // Ordinary publication is untouched by the shutdown.
  w.run("UPDATE franchises SET short_desc = 'Perubahan biasa' WHERE id = 'fr_1'");
  assert.equal(w.one("SELECT publication_status AS s FROM franchise_site_publications WHERE id = 'pub_1'").s, "published");
}

const FINDINGS: Record<string, () => Promise<void>> = { f02, f03, f05, f06, f07, f10, f11, f12, f13, f14 };

export async function runRound6(only: string[] = []) {
  const failed: string[] = [];
  for (const [name, test] of Object.entries(FINDINGS)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await test();
      console.log(`ok   ${name.toUpperCase()}`);
    } catch (err: any) {
      failed.push(name);
      console.log(`FAIL ${name.toUpperCase()}: ${String(err?.message || err).slice(0, 700)}`);
    }
  }
  if (failed.length) throw new Error(`Round 6 findings failing: ${failed.join(", ")}`);
  console.log("PASS: Part 2b round 6 reproductions");
}

if (require.main === module) {
  runRound6(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
