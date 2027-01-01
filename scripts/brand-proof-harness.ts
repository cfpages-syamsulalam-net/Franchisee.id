// Shared offline test harness for the brand-proof suites: live schema + additive migrations in memory with D1-like
// limits, a private R2 double, local RS256 worker identity and the workspace pyHanko interpreter.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, createSign } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { certificateBrands, sha256Bytes } from "./brand-proof-fixtures";
import { createSchemaDb } from "./db-fixtures";

const req = createRequire(__filename);
const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: any };

export const ROOT_DIR = path.resolve(__dirname, "..", "..");
export const PY_BIN = path.join(ROOT_DIR, ".venv-proof", "Scripts", "python.exe");
export const PY_VERIFIER = path.resolve(__dirname, "..", ".github", "scripts", "brand_proof_verifier.py");
// A complete, successful maintenance answer as Python source, for the scripted servers of the worker tests.
export const PY_TICK_OK = "dict(success=True, expired_grants=0, timed_out_revisions=0, deleted_files=0, failed_deletes=0, "
  + "purged_summaries=0, reconciled_settlements=0, accounting_failed=False, has_more=False, reconcile_error=None, "
  + "run_cutoff='2026-12-31 00:19:00')";

export function runPyVerifier(payload: Record<string, unknown>): any {
  const dir = mkdtempSync(path.join(tmpdir(), "bp-test-py-"));
  const reqPath = path.join(dir, "req.json");
  const outPath = path.join(dir, "out.json");
  try {
    writeFileSync(reqPath, JSON.stringify(payload), "utf8");
    try {
      execFileSync(PY_BIN, [PY_VERIFIER, "--mode", "offline-json", "--req", reqPath, "--out", outPath], {
        timeout: 60000,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Non-zero exit expected on negative verification cases; inspect out.json.
    }
    return JSON.parse(readFileSync(outPath, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PY_OFFLINE = path.resolve(__dirname, "brand-proof-offline-test.py");
const PY_FIXTURES = path.resolve(__dirname, "brand-proof-vida-fixtures.py");
const PY_ENV = { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" };

// The synthetic trust of each letter signed here, keyed by the signed bytes. Trust reaches the verifier only
// through the offline test entry point, never through the worker or the server.
const letterTrust = new Map<string, Record<string, unknown>>();

function runPython(script: string, payload: unknown, args: (inPath: string, outPath: string) => string[]): any {
  const dir = mkdtempSync(path.join(tmpdir(), "bp-test-pyb-"));
  const reqPath = path.join(dir, "reqs.json");
  const outPath = path.join(dir, "outs.json");
  try {
    writeFileSync(reqPath, JSON.stringify(payload), "utf8");
    execFileSync(PY_BIN, [script, ...args(reqPath, outPath)], { timeout: 90000, windowsHide: true, stdio: "ignore", env: PY_ENV });
    return JSON.parse(readFileSync(outPath, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The whole v1 version set, stated in full. The verifier assumes none of it.
export const V1_VERSIONS = {
  policy_version: "bp-vida-personal-name-v1", verifier_version: "pyhanko-0.38.2-v2", template_version: "bp-letter-2.0",
  wording_version: "bp-id-name-v2", field_map_version: "djki-jasper-2p-v2", receipt_version: "bp-receipt-v2",
};

// An offline request that names no policy is a v1 one. One that carries the member, even empty, is sent as it is.
const withPolicy = (c: Record<string, unknown>): Record<string, unknown> =>
  ["verify_certificate", "read_certificate", "verify_letter"].includes(String(c.op)) && !("policy" in c)
    ? { ...c, policy: V1_VERSIONS } : c;

// The two readers' answers for a made-up certificate: what its picture shows. A case that states its own keeps them.
function withReadings(c: Record<string, unknown>): Record<string, unknown> {
  if (c.op !== "verify_certificate" || "readings" in c || !c.listing) return c;
  const brand = certificateBrands.get(Buffer.from(sha256Bytes(Buffer.from(String(c.certificate_b64), "base64"))).toString("hex"));
  return brand === undefined ? c : { ...c, readings: [brand, brand] };
}

// Single-process batch runner over the verifier's own _handle_isolated_request, so many document checks do not
// each pay a cold Windows import.
export function runPyVerifierBatch(cases: Record<string, unknown>[]): any[] {
  const requests = cases.map(withPolicy).map((c) => {
    if (c.test_trust !== undefined) return c;
    if (c.op === "verify_certificate" || c.op === "read_certificate") {
      return { ...withReadings(c), test_trust: { holder_category_label: "Kategori Pemilik", test_decoder: true } };
    }
    if (c.op !== "verify_letter") return c;
    const signed = Buffer.from(String(c.signed_letter_b64), "base64");
    const trust = letterTrust.get(Buffer.from(sha256Bytes(signed)).toString("hex"));
    return trust ? { ...c, test_trust: trust } : c;
  });
  return runPython(PY_OFFLINE, requests, (inPath, outPath) => ["--req", inPath, "--out", outPath]);
}

/** A letter signed the way a personal VIDA account signs one, with a synthetic certificate in `name`. */
export function signVidaLetter(base: Uint8Array, name = "Budi Sintetis", options: Record<string, unknown> = {}): Uint8Array {
  const res = runPython(
    PY_FIXTURES,
    // Signed at the test's own time, which a frozen clock may have moved.
    { base_b64: Buffer.from(base).toString("base64"), now_iso: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"), options: { common_name: name, ...options } },
    (inPath, outPath) => ["--sign", inPath, outPath],
  );
  const signed = new Uint8Array(Buffer.from(res.signed_b64, "base64"));
  letterTrust.set(Buffer.from(sha256Bytes(signed)).toString("hex"), res.test_trust);
  return signed;
}

export function createD1LikeDb() {
  const sqlite = createSchemaDb();

  const counters = { singleCalls: 0, batches: 0 };
  // One invocation may make 1,000 D1 requests, a whole batch counting once. `resetCounters` starts a new one.
  let requests = 0;
  const countRequest = () => {
    requests += 1;
    if (requests > 1000) throw new Error("D1_ERROR: too many API requests by single worker invocation");
  };
  const faults: { current: null | { match: RegExp; index: number; fired?: boolean } } = { current: null };
  const totalChanges = () => Number((sqlite.prepare("SELECT total_changes() AS tc").get() as any).tc || 0);

  function checkD1LikeLimit(sql: string, params: unknown[]) {
    if (/\b(?:LIKE|GLOB)\b/i.test(sql)) {
      for (const p of params) {
        if (typeof p === "string" && Buffer.byteLength(p, "utf8") > 50) {
          throw new Error(`D1_LIKE_PATTERN_TOO_LONG (${Buffer.byteLength(p, "utf8")} > 50)`);
        }
      }
    }
  }

  // What D1 answers for one statement: the rows it returns, and the rows it changed, triggers included.
  function execute(sql: string, bound: unknown[]) {
    const prepared = sqlite.prepare(sql);
    const before = totalChanges();
    let results: unknown[] = [];
    if (prepared.columns().length) results = prepared.all(...(bound as any[]));
    else prepared.run(...(bound as any[]));
    return { success: true, results, meta: { changes: totalChanges() - before } };
  }

  function makeStmt(sql: string, bound: unknown[] = []) {
    return {
      sql,
      bound,
      bind(...args: unknown[]) { return makeStmt(sql, args); },
      async first() {
        countRequest();
        counters.singleCalls += 1;
        checkD1LikeLimit(sql, bound);
        const s = sqlite.prepare(sql);
        const row = s.get(...(bound as any[]));
        return row === undefined ? null : row;
      },
      async all() {
        countRequest();
        counters.singleCalls += 1;
        checkD1LikeLimit(sql, bound);
        const s = sqlite.prepare(sql);
        const rows = s.all(...(bound as any[]));
        return { success: true, results: rows };
      },
      async run() {
        countRequest();
        counters.singleCalls += 1;
        checkD1LikeLimit(sql, bound);
        return execute(sql, bound);
      },
    };
  }

  return {
    raw: sqlite,
    counters,
    faults,
    resetCounters() { counters.singleCalls = 0; counters.batches = 0; requests = 0; },
    newInvocation() { requests = 0; },
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: ReturnType<typeof makeStmt>[]) {
      countRequest();
      counters.batches += 1;
      // Optional fault: fail statement N of the first batch that contains a matching statement.
      const armed = faults.current && stmts.some((st) => faults.current!.match.test(st.sql)) ? faults.current : null;
      if (armed) faults.current = null;
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const [position, st] of stmts.entries()) {
          if (armed && position === armed.index) { armed.fired = true; throw new Error("INJECTED_STATEMENT_FAILURE"); }
          checkD1LikeLimit(st.sql, st.bound);
          results.push(execute(st.sql, st.bound));
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        try { sqlite.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    },
  };
}

export function createFakeR2Bucket() {
  const store = new Map<string, { bytes: Uint8Array; version: string }>();
  let failDelete = false;
  let failPut = false;
  let putHook: ((key: string, bytes: Uint8Array) => Promise<void>) | null = null;
  let seq = 0;
  const counters = { puts: 0, gets: 0, deletes: 0 };
  return {
    store,
    counters,
    resetCounters() { counters.puts = 0; counters.gets = 0; counters.deletes = 0; },
    setFailDelete(v: boolean) { failDelete = v; },
    setFailPut(v: boolean) { failPut = v; },
    setPutHook(fn: ((key: string, bytes: Uint8Array) => Promise<void>) | null) { putHook = fn; },
    async put(key: string, value: Uint8Array) {
      counters.puts += 1;
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      if (putHook) await putHook(key, bytes);
      if (failPut) throw new Error("PUT_INTERNAL_ERROR");
      seq += 1;
      const version = `v${seq}-${Buffer.from(sha256Bytes(bytes)).toString("hex").slice(0, 8)}`;
      store.set(key, { bytes, version });
      return { key, version, etag: version };
    },
    async head(key: string) {
      const entry = store.get(key);
      return entry ? { key, version: entry.version, etag: entry.version } : null;
    },
    async get(key: string) {
      counters.gets += 1;
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        version: entry.version,
        async arrayBuffer() { return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength); },
      };
    },
    async delete(key: string) {
      counters.deletes += 1;
      if (failDelete) throw new Error("SENSITIVE_R2_INTERNAL_ENDPOINT_ERROR");
      store.delete(key);
    },
  };
}

export function buildOidcEnv() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as any;
  jwk.kid = "test-oidc-kid-1";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const env = {
    BRAND_PROOF_OIDC_ISSUER: "https://token.actions.githubusercontent.com",
    BRAND_PROOF_OIDC_AUDIENCE: "https://franchisee.id/trademark-proof",
    BRAND_PROOF_OIDC_REPOSITORY: "cfpages-syamsulalam-net/Franchisee.id",
    BRAND_PROOF_OIDC_REF: "refs/heads/main",
    BRAND_PROOF_OIDC_WORKFLOW_REF: "cfpages-syamsulalam-net/Franchisee.id/.github/workflows/brand-proof-verifier.yaml@refs/heads/main",
    BRAND_PROOF_OIDC_JWKS_JSON: JSON.stringify({ keys: [jwk] }),
  };
  function signJwt(overrides: Record<string, unknown> = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid: "test-oidc-kid-1" };
    const claims = {
      iss: env.BRAND_PROOF_OIDC_ISSUER,
      aud: env.BRAND_PROOF_OIDC_AUDIENCE,
      repository: env.BRAND_PROOF_OIDC_REPOSITORY,
      ref: env.BRAND_PROOF_OIDC_REF,
      job_workflow_ref: env.BRAND_PROOF_OIDC_WORKFLOW_REF,
      iat: nowSec - 5,
      nbf: nowSec - 5,
      exp: nowSec + 300,
      ...overrides,
    };
    const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const unsigned = `${b64u(header)}.${b64u(claims)}`;
    const sig = createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url");
    return `${unsigned}.${sig}`;
  }
  return { env, signJwt };
}

export function b64(bytes: Uint8Array): string { return Buffer.from(bytes).toString("base64"); }
export function hexSha(bytes: Uint8Array): string { return Buffer.from(sha256Bytes(bytes)).toString("hex"); }

export async function seedFixtures(db: ReturnType<typeof createD1LikeDb>, djkiPinHex: string) {
  const s = db.raw;
  s.prepare(`INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES ('site_franchisee_id', 'franchisee.id', 'Franchisee.id', 'franchisee')`).run();
  s.prepare(`INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES ('site_sibling', 'sibling.id', 'Sibling', 'directory')`).run();

  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_owner', 'clerk_owner', 'owner@example.test', 'Budi Sintetis', 'active')`).run();
  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_owner2', 'clerk_owner2', 'owner2@example.test', 'Pemilik Dua', 'active')`).run();
  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_sib', 'clerk_sib', 'sib@example.test', 'Sibling Only', 'active')`).run();
  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_admin', 'clerk_admin', 'admin@example.test', 'Admin Home', 'active')`).run();
  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_admin2', 'clerk_admin2', 'admin2@example.test', 'Admin Home 2', 'active')`).run();
  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_sib_admin', 'clerk_sa', 'sa@example.test', 'Admin Sib', 'active')`).run();
  s.prepare(`INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES ('user_complainant', 'clerk_comp', 'comp@example.test', 'Pemegang Asli', 'active')`).run();

  s.prepare(`INSERT INTO user_identities (id, user_id, provider, app_key, clerk_user_id, link_basis) VALUES ('ident_owner', 'user_owner', 'clerk', 'franchisee', 'clerk_owner', 'first_identity')`).run();
  s.prepare(`INSERT INTO user_identities (id, user_id, provider, app_key, clerk_user_id, link_basis) VALUES ('ident_owner2', 'user_owner2', 'clerk', 'franchisee', 'clerk_owner2', 'first_identity')`).run();
  s.prepare(`INSERT INTO user_identities (id, user_id, provider, app_key, clerk_user_id, link_basis) VALUES ('ident_comp', 'user_complainant', 'clerk', 'franchisee', 'clerk_comp', 'first_identity')`).run();

  // Owner holds BOTH network AND site franchisor roles (tests F10 duplicate-row regression!)
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_own_net', 'user_owner', 'franchisor', 'network', 'network', 'site_franchisee_id')`).run();
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_own_site', 'user_owner', 'franchisor', 'site', 'site_franchisee_id', 'site_franchisee_id')`).run();
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_own2', 'user_owner2', 'franchisor', 'site', 'site_franchisee_id', 'site_franchisee_id')`).run();
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_sib_only', 'user_sib', 'franchisor', 'site', 'site_sibling', 'site_sibling')`).run();
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_adm', 'user_admin', 'admin', 'site', 'site_franchisee_id', 'site_franchisee_id')`).run();
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_adm2', 'user_admin2', 'admin', 'site', 'site_franchisee_id', 'site_franchisee_id')`).run();
  s.prepare(`INSERT INTO user_roles (id, user_id, role, scope_type, scope_id, site_id) VALUES ('r_sadm', 'user_sib_admin', 'admin', 'site', 'site_sibling', 'site_sibling')`).run();

  s.prepare(`INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_1', 'Kopi Sintetis', 'kopi-sintetis', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner', '08111111111')`).run();
  s.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_1', 'fr_1', 'site_franchisee_id', 'kopi-sintetis', 'published')`).run();
  s.prepare(`INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_2', 'Kopi Sintetis Dua', 'kopi-sintetis-dua', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner2', '08222222222')`).run();
  s.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_2', 'fr_2', 'site_franchisee_id', 'kopi-sintetis-dua', 'published')`).run();
  s.prepare(`INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_imp', 'Merek Impostor', 'merek-impostor', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner2', '08333333333')`).run();
  s.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_imp', 'fr_imp', 'site_franchisee_id', 'merek-impostor', 'published')`).run();
  s.prepare(`INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_hold', 'Merek Ditahan', 'merek-ditahan', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner', '08444444444')`).run();
  s.prepare(`INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_hold', 'fr_hold', 'site_franchisee_id', 'merek-ditahan', 'published')`).run();
  s.prepare(`INSERT INTO legacy_declaration_holds (franchise_id, review_id, site_id) VALUES ('fr_hold', 'rev_hold_1', 'site_franchisee_id')`).run();

  // The seeded v1 policy made a test policy (it then counts only with BRAND_PROOF_ALLOW_TEST_PINS=1) with the
  // synthetic signer pinned. No other policy name is ever qualified.
  s.prepare(`UPDATE brand_proof_policies SET enabled = 1, is_test_policy = 1, signer_pins_json = ? WHERE policy_version = ?`)
    .run(JSON.stringify([djkiPinHex]), V1_VERSIONS.policy_version);
  s.prepare(`UPDATE brand_proof_control SET active_policy_version = 'bp-vida-personal-name-v1', activation_version = 1, auto_enabled = 1, hides_enabled = 1 WHERE control_key = 'site_franchisee_id'`).run();
  s.prepare(`UPDATE brand_proof_control SET capacity_confirmed_until = '2099-01-01 00:00:00' WHERE control_key = 'site_franchisee_id'`).run();
  // The worker has reported itself ready, so intake is open. A case about readiness sets its own value.
  s.prepare(`UPDATE brand_proof_control SET last_ready_at = '2099-01-01 00:00:00' WHERE control_key = 'site_franchisee_id'`).run();
}
