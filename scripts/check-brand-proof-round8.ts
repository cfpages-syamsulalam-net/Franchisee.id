// Round 8 reproductions (findings-8: F11, F13) through the shipped handlers, browser scripts and scheduled worker.
// Offline only.
// Run from app/:  pnpm exec tsx scripts/check-brand-proof-round8.ts [finding ...]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { PY_BIN, PY_TICK_OK, PY_VERIFIER } from "./brand-proof-harness";
import { createUpstreamDouble, LANE_HEADER } from "./brand-proof-upstream-double";
import {
  ORIGIN, budiCert, certificateResult, makeWorld, oidc, openProfile, pki, route, startProof, stateOf,
  toCertificateLease, toLetterLease, type ProfileGate, type World,
} from "./check-brand-proof-round6";

const req = createRequire(__filename);
const core = req("../functions/_brand-proof-core.js");

// ═══ F11 — a lookup answers only the profile, account, form and target that asked ═══
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
function latch() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

export const badgeCase = {
  purpose: "badge", owner: "user_owner", other: "user_owner2", otherName: "Pemilik Dua",
  search: "?listing=merek-ditahan", slug: "kopi-sintetis",
  matches: (url: URL) => url.searchParams.get("publication_id") === "pub_1",
  first: {}, second: { slug: "merek-ditahan" },
  // The badge form selects another listing; the applicant picks the first one, which starts the lookup.
  ask: async (page: Page) => { await page.pick("kopi-sintetis"); },
};
type Case = typeof badgeCase;
type Page = Awaited<ReturnType<typeof openProfile>>;

const isLookup = (url: URL) => url.pathname === "/trademark-proof" && url.searchParams.has("limit");

// Account A's page with the lookup for A's first revision answered "ready for signature" and not yet delivered.
async function pendingLookup(c: Case, { truncated = false } = {}) {
  const w = await makeWorld();
  w.run("DELETE FROM legacy_declaration_holds");
  const first = await toCertificateLease(w, c.first);
  const cert = await certificateResult(w, first.lease);
  const second = await startProof(w, c.second);
  assert.equal(second.status, 201, `second revision: ${JSON.stringify(second.json)}`);
  const delivery = latch();
  let prepared = false;
  let delayed = false;
  const preset: Partial<ProfileGate> = {
    hold: (url) => {
      if (prepared || !isLookup(url) || !c.matches(url)) return null;
      prepared = true;
      return w.worker(cert.body).then((res) => { assert.equal(res.status, 200, "result accepted"); });
    },
    afterResponse: (url) => {
      if (delayed || !isLookup(url) || !c.matches(url)) return null;
      delayed = true;
      return delivery.held;
    },
  };
  const omit = truncated ? (p: any) => { p.brand_proofs = p.brand_proofs.filter((x: any) => x.id !== first.proofId); } : () => {};
  const page = await openProfile(w, c.owner, c.search, omit, preset);
  await c.ask(page);
  await settle();
  assert.ok(prepared && delayed, `${c.purpose}: the lookup is pending`);
  assert.ok(!page.history().includes("data-proof-download"), `${c.purpose}: nothing shown before the answer arrives`);
  return { w, page, proofId: first.proofId, secondId: second.json.proof.id as string, release: delivery.release };
}

function assertDiscarded(page: Page, proofId: string, label: string) {
  for (const marker of [`data-proof-preview="${proofId}"`, `data-proof-download="${proofId}"`, `data-proof-cancel="${proofId}"`]) {
    assert.ok(!page.history().includes(marker), `${label}: ${marker}`);
  }
  assert.ok(!page.history().includes("Budi Sintetis") && !page.history().includes("Pemegang Asli</strong>"), `${label}: holder name shown`);
  // A page cleared after a sign-in change has no form at all.
  assert.notEqual(page.form?.getAttribute("data-resume-proof-id"), proofId, `${label}: form bound to the old revision`);
}

const cancelByOwner = async (w: World, c: Case, proofId: string) => {
  assert.equal((await w.applicant(c.owner, { action: "cancel", proof_id: proofId })).status, 200);
};

async function f11() {
  for (const c of [badgeCase]) {
    // Control: with nothing changed the delayed answer is shown, so the negatives below are not vacuous.
    {
      const s = await pendingLookup(c, { truncated: true });
      s.release();
      await settle();
      assert.ok(s.page.history().includes(`data-proof-download="${s.proofId}"`), `${c.purpose} control: controls shown`);
      assert.equal(s.page.form.getAttribute("data-resume-proof-id"), s.proofId);
    }
    // The next account's profile loads while the previous account's lookup is in flight.
    for (const truncated of [false, true]) {
      const label = `F11 ${c.purpose}, account switch${truncated ? ", first row not in history" : ""}`;
      const s = await pendingLookup(c, { truncated });
      const oldForm = s.page.form;
      s.page.setUser(c.other);
      s.page.clerk.user.id = c.other;
      s.page.clerk.session.id = "s2";
      await s.page.refresh();
      assert.notEqual(s.page.form, oldForm, `${label}: new form`);
      assert.ok(s.page.html().includes(c.otherName), `${label}: the other account's heading`);
      const query = c.purpose === "badge" ? "publication_id=pub_1" : `slug=${c.slug}`;
      const theirs = await route.onRequestGet({ request: new Request(`${ORIGIN}/trademark-proof?${query}&limit=10`, { headers: { "x-test-user": c.other } }), env: s.w.env });
      assert.deepEqual((await theirs.json() as any).items, [], `${label}: the other account has no revision here`);
      const before = s.page.history();
      s.release();
      await settle();
      assert.equal(s.page.history(), before, `${label}: history unchanged`);
      assert.ok(!s.page.html().includes(s.proofId), `${label}: no old ID on the page`);
      assertDiscarded(s.page, s.proofId, label);
      assert.equal(s.page.form.getAttribute("data-resume-proof-id") || "", "", `${label}: the new form stays unbound`);
      // Neither the cache nor the binding kept it: a submit by the new account never names the old revision.
      if (c.purpose === "takedown") {
        const f = s.page.form.fields;
        f.claimed_registration_number.value = "IDM000999888";
        f.claimed_class.value = "43";
        f.certificate_pdf.files = [{ name: "cert.pdf", bytes: budiCert() }];
        f.certificate_pdf.value = "cert.pdf";
        await s.page.submit();
        assert.ok(!s.page.calls.some((call) => call.includes(`proof_id=${s.proofId}`)), `${label}: old revision used on submit`);
      }
    }
    // Same account: a refresh after the revision was cancelled elsewhere must not bring the old answer back.
    {
      const label = `F11 ${c.purpose}, same-account refresh`;
      const s = await pendingLookup(c, { truncated: true });
      await cancelByOwner(s.w, c, s.proofId);
      await s.page.click("data-proof-cancel", s.secondId);
      s.release();
      await settle();
      assertDiscarded(s.page, s.proofId, label);
      await c.ask(s.page);
      assertDiscarded(s.page, s.proofId, `${label}, target picked again`);
    }
    // Same account, same payload: a tab click re-renders the form, and the old answer is neither shown nor cached.
    {
      const label = `F11 ${c.purpose}, same-account rerender`;
      const s = await pendingLookup(c, { truncated: true });
      await cancelByOwner(s.w, c, s.proofId);
      await s.page.tab("listing");
      s.release();
      await settle();
      assertDiscarded(s.page, s.proofId, label);
      await c.ask(s.page);
      await s.page.tab("listing");
      await c.ask(s.page);
      assertDiscarded(s.page, s.proofId, `${label}, answer not cached`);
    }
    // The session changes under the page with no refresh.
    for (const change of ["session", "user"] as const) {
      const label = `F11 ${c.purpose}, ${change} change`;
      const s = await pendingLookup(c, { truncated: true });
      s.page.clerk[change].id = "changed";
      s.release();
      await settle();
      assertDiscarded(s.page, s.proofId, label);
    }
    // A refresh that has begun but not finished already invalidates the lookup.
    {
      const label = `F11 ${c.purpose}, refresh under way`;
      const s = await pendingLookup(c, { truncated: true });
      const profile = latch();
      s.page.gate.hold = (url) => (url.pathname === "/profile-data" ? profile.held : null);
      const clicking = s.page.click("data-proof-cancel", s.secondId);
      await settle();
      s.release();
      await settle();
      assertDiscarded(s.page, s.proofId, label);
      profile.release();
      await clicking;
    }
  }
  // An older refresh that finishes last never replaces the newer account's page.
  for (const [c, slow] of [[badgeCase, "/profile-data"]] as const) {
    const label = `F11 ${c.purpose}, older refresh held at ${slow}`;
    const s = await pendingLookup(c);
    s.release();
    await settle();
    const older = latch();
    let holds = 0;
    const holdFirst = (url: URL) => (url.pathname === slow && holds++ === 0 ? older.held : null);
    if (slow === "/profile-data") s.page.gate.afterResponse = holdFirst;
    else s.page.gate.hold = holdFirst;
    const first = s.page.click("data-proof-cancel", s.secondId);
    await settle();
    s.page.setUser(c.other);
    s.page.clerk.user.id = c.other;
    await s.page.refresh();
    assert.ok(s.page.html().includes(c.otherName), `${label}: the newer profile is shown`);
    const newer = s.page.form;
    older.release();
    await first;
    assert.ok(s.page.form === newer, `${label}: the older refresh rendered over it`);
    assert.ok(s.page.html().includes(c.otherName) && !s.page.html().includes(s.proofId), `${label}: old account's page`);
    // Nor the payload behind it: the next re-render still shows the newer account.
    await s.page.tab("listing");
    assert.ok(s.page.html().includes(c.otherName) && !s.page.html().includes(s.proofId), `${label}: old account's payload`);
  }
  // The session changes during authentication: no lookup is sent at all.
  {
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const page = await openProfile(w, "user_owner", "?listing=merek-ditahan");
    const auth = latch();
    page.gate.auth = () => auth.held;
    await page.pick("kopi-sintetis");
    page.clerk.session.id = "s2";
    const sent = page.calls.length;
    auth.release();
    await settle();
    assert.deepEqual(page.calls.slice(sent), [], "F11: no lookup for a session that is gone");
  }
}

// ═══ F13 — the last requests belong to cleanup, and no work starts after capacity lapses ═══
const today = () => new Date().toISOString().slice(0, 10);
const setRequests = (w: World, n: number) => w.run("UPDATE brand_proof_quota_buckets SET requests_used = ? WHERE bucket_key = ?", n, `global:${today()}`);
const CLEANUP_KEY = "synthetic-cleanup-key-0123456789abcdef";

// The shipped worker cycle with its HTTP calls recorded: which actions carry the protected marker.
// The child makes its own synthetic key and reports only how the header compares with it.
function observeWorker(kinds: Array<"valid" | "unset" | "malformed">) {
  const dir = mkdtempSync(path.join(tmpdir(), "bp-lane-"));
  const out = path.join(dir, "out.json");
  const driver = `
import importlib.util, json, os, sys, base64, hashlib, secrets
spec = importlib.util.spec_from_file_location('bpv', sys.argv[1])
m = importlib.util.module_from_spec(spec); sys.modules['bpv'] = m; spec.loader.exec_module(m)
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
m._fetch_github_oidc_token = lambda a: 'synthetic-oidc'
m._parser_isolation_problem = lambda **k: None
runs = []
for kind in json.loads(sys.argv[2]):
    marker = secrets.token_urlsafe(32)
    key = {'valid': marker, 'unset': None, 'malformed': 'x ' + marker + chr(13) + chr(10) + 'X-Injected: 1'}[kind]
    calls, state = [], {'claims': 0, 'checks': 0}
    class Reply:
        def __init__(self, body): self.body, self.headers = body, {}
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, n=-1): return self.body
    def send(r, timeout=None):
        headers = {k.lower(): v for k, v in r.header_items()}
        upload = headers.get('x-proof-action') == 'upload_base_letter'
        payload = {} if upload else json.loads(r.data)
        action = 'upload_base_letter' if upload else payload['action']
        lane = headers.get('x-brand-proof-lane')
        calls.append({'action': action, 'lane': None if lane is None else ('marker' if lane == marker else 'other'), 'forwarded_on_redirect': any(k.lower() == 'x-brand-proof-lane' for k in r.headers)})
        if payload.get('file_role'): return Reply(b'%PDF-synthetic')
        answer = ${PY_TICK_OK} if action == 'maintenance_tick' else {'success': True}
        if action == 'release_lease_retry': answer.update(proof_id=payload['proof_id'], retry_count=1, exhausted=False)
        if action == 'claim_lease':
            state['claims'] += 1
            answer.update(leased=True, lease={'proof_id': 'p%d' % state['claims'], 'lease_token': 'l', 'stage': 'certificate_check'})
        if action == 'upload_base_letter':
            answer.update(proof_id=headers['x-proof-id'], base_file_id='f1', base_pdf_sha256=headers['x-proof-sha256'], object_version='v1')
        if action == 'fetch_lease_input': answer.update(operation_id='op', **V1, letter_template=V1)
        if action == 'submit_lease_result':
            answer.update(proof_id=payload['proof_id'], operation_id='op', stage=payload['stage'], outcome='awaiting_signature', replayed=False)
        return Reply(json.dumps(answer).encode())
    def verify(req, *a, **k):
        if req['op'] == 'read_certificate': return {'ok': True, 'picture_png_b64': 'cG5n'}
        state['checks'] += 1
        if state['checks'] > 1: return {'ok': False, 'error_kind': 'infrastructure', 'reason_code': 'verifier_error'}
        return {'ok': True, 'base_pdf_b64': base64.b64encode(b'%PDF-base').decode(), 'receipt_sha256': 'a' * 64,
                'certificate_sha256': 'b' * 64, 'fields': {}, 'base_pdf_sha256': 'c' * 64, 'statement_digest': 'd' * 64}
    m._exchange = lambda r, timeout_s, cap: (send(r).read(), {})
    m.run_isolated_verification = verify
    os.environ.pop('BRAND_PROOF_CLEANUP_KEY', None)
    if key is not None: os.environ['BRAND_PROOF_CLEANUP_KEY'] = key
    counts = m.run_worker_cycle('https://franchisee.id', 'https://franchisee.id/trademark-proof', 2)
    runs.append({'calls': calls, 'errors': counts['errors']})
json.dump(runs, open(sys.argv[3], 'w', encoding='utf-8'))
`;
  try {
    execFileSync(PY_BIN, ["-c", driver, PY_VERIFIER, JSON.stringify(kinds), out], { timeout: 60000, windowsHide: true, stdio: "pipe" });
    return JSON.parse(readFileSync(out, "utf8")) as Array<{ calls: Array<{ action: string; lane: string | null; forwarded_on_redirect: boolean }>; errors: number }>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const WORKER_ACTIONS = ["claim_lease", "fetch_lease_input", "maintenance_tick", "release_lease_retry", "submit_lease_result", "upload_base_letter"];

// A whole day behind the edge model: 48 scheduled runs, each with every call the worker makes, inside public load.
async function fullDay(marked: Set<string>) {
  const w = await makeWorld();
  const id = (await startProof(w)).json.proof.id as string;
  assert.equal((await w.upload("user_owner", "upload_certificate", id, budiCert())).status, 202);
  assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: id })).status, 200);
  w.run("UPDATE brand_proof_files SET purge_due_at = '2099-01-01 00:00:00'");
  setRequests(w, 0);
  let originSeen = 0;
  const edge = createUpstreamDouble(async (request) => {
    originSeen += 1;
    return request.method === "POST" ? route.onRequestPost({ request, env: w.env }) : route.onRequestGet({ request, env: w.env });
  }, { laneKey: CLEANUP_KEY });
  const url = `${ORIGIN}/trademark-proof`;
  const worker = (action: string) => {
    const lane: Record<string, string> = marked.has(action) ? { [LANE_HEADER]: CLEANUP_KEY } : {};
    const headers: Record<string, string> = { "X-Brand-Proof-Worker": "1", Authorization: `Bearer ${oidc.signJwt()}`, ...lane };
    if (action === "upload_base_letter") {
      return edge.handle(new Request(url, { method: "POST", headers: { ...headers, "Content-Type": "application/pdf", "X-Proof-Action": action }, body: "%PDF-" }));
    }
    const body = JSON.stringify({ action, proof_id: "missing", lease_token: "missing", worker_id: "round8" });
    return edge.handle(new Request(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body }));
  };
  const ticks: number[] = [];
  const claims: number[] = [];
  let lastDeleted = 0;
  for (let run = 0; run < 48; run += 1) {
    for (let i = 0; i < 22; i += 1) {
      await edge.handle(new Request(url, i % 11 === 0 ? { headers: { [LANE_HEADER]: "guess" } } : {}));
    }
    if (run === 47) w.run("UPDATE brand_proof_files SET purge_due_at = '2000-01-01 00:00:00'");
    const tick = await worker("maintenance_tick");
    ticks.push(tick.status);
    if (run === 47 && tick.status === 200) lastDeleted = (await tick.json() as any).deleted_files;
    claims.push((await worker("claim_lease")).status);
    for (const action of WORKER_ACTIONS.filter((a) => a !== "maintenance_tick" && a !== "claim_lease")) await worker(action);
  }
  assert.deepEqual(ticks.filter((s) => s !== 200), [], `F13 full day: every scheduled cleanup runs (${ticks.filter((s) => s === 200).length} of 48)`);
  assert.equal(lastDeleted, 1, "F13 full day: the last run deletes the file that fell due");
  assert.equal(w.bucket.store.size, 0);
  assert.ok(claims.includes(200) && claims.includes(429), "F13 full day: claims run out with the public traffic");
  assert.ok(originSeen <= 1000, `F13 full day: ${originSeen} origin calls`);
  assert.equal(originSeen, 940 + 48, "F13 full day: only cleanup used the protected allowance");
  assert.equal(edge.counts.forwarded, originSeen);
  assert.ok(edge.counts.refused > 0);
}

async function f13() {
  const [keyed, unset, malformed] = observeWorker(["valid", "unset", "malformed"]);
  assert.deepEqual([...new Set(keyed.calls.map((c) => c.action))].sort(), WORKER_ACTIONS, "F13 worker: every kind of call observed");
  const marked = new Set(keyed.calls.filter((c) => c.lane !== null).map((c) => c.action));
  assert.deepEqual([...marked], ["maintenance_tick"], "F13 worker: only cleanup carries the marker");
  assert.equal(keyed.calls.find((c) => c.lane !== null)!.lane, "marker");
  assert.ok(keyed.calls.every((c) => !c.forwarded_on_redirect), "F13 worker: the marker does not follow a redirect");
  assert.ok(unset.calls.every((c) => c.lane === null), "F13 worker: no key, no marker");
  assert.ok(malformed.calls.every((c) => c.lane === null) && malformed.errors === unset.errors + 1, "F13 worker: a malformed key is an error, not a header");
  assert.ok(malformed.calls.some((c) => c.action === "maintenance_tick"), "F13 worker: cleanup still runs");
  await fullDay(marked);

  // Behind the edge the Function keeps the same split: only maintenance_tick passes the ordinary ceiling.
  {
    const w = await makeWorld();
    await startProof(w);
    setRequests(w, core.BUDGET.REQUESTS_GLOBAL_DAY - core.BUDGET.REQUESTS_RESERVE_DAY);
    for (const action of ["claim_lease", "fetch_lease_input", "submit_lease_result", "release_lease_retry"]) {
      assert.equal((await w.worker({ action, proof_id: "missing", lease_token: "missing" })).status, 429, `F13 ${action}: ordinary lane`);
    }
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200);
  }

  const lapse = (w: World) => w.run("UPDATE brand_proof_control SET capacity_confirmed_until = NULL");
  const renew = (w: World) => w.run("UPDATE brand_proof_control SET capacity_confirmed_until = '2099-01-01 00:00:00'");
  // Capacity lapses just before the lease is written: no certificate lease, queued letters still go on.
  {
    const w = await makeWorld();
    const queued = await toLetterLease(w, {
      user: "user_owner2", slug: "kopi-sintetis-dua",
      cert: pki().certPdf({ brand: "Kopi Sintetis Dua", reg: "IDM000123456", goods: "kafe", holderLines: ["Budi Sintetis"] }),
    });
    const fresh = await startProof(w);
    const proofId = fresh.json.proof.id as string;
    assert.equal((await w.upload("user_owner", "upload_certificate", proofId, budiCert())).status, 202);
    const requeue = "UPDATE brand_proofs SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = ? WHERE id = ?";
    w.run(requeue, "2000-01-01 00:00:00", proofId);
    // Due letters are claimed before certificates, so the letter falls due only after the lapse was seen.
    w.run(requeue, "2099-01-01 00:00:00", queued.proofId);
    // Put back in the queue by hand: a queued proof has no open attempt.
    w.run("DELETE FROM brand_proof_settlements WHERE proof_id = ? AND outcome IN ('leased','reconciling')", queued.proofId);
    const realPrepare = w.db.prepare;
    let lapsed = false;
    w.db.prepare = (sql: string) => {
      if (/UPDATE brand_proofs\s+SET lease_token/.test(sql)) { w.db.prepare = realPrepare; lapsed = true; lapse(w); }
      return realPrepare(sql);
    };
    const claim = await w.worker({ action: "claim_lease", worker_id: "round8" });
    w.db.prepare = realPrepare;
    assert.ok(lapsed, "F13 claim: the lapse happened before the lease write");
    assert.equal(claim.status, 200);
    assert.equal(claim.json.leased, false, `F13 claim: ${JSON.stringify(claim.json)}`);
    assert.equal(w.one("SELECT lease_token AS t FROM brand_proofs WHERE id = ?", proofId).t, null, "F13 claim: nothing written");
    w.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", "2000-01-02 00:00:00", queued.proofId);
    const next = await w.worker({ action: "claim_lease", worker_id: "round8" });
    assert.equal(next.json.lease?.proof_id, queued.proofId, `F13 claim: the queued letter goes on (${JSON.stringify(next.json)})`);
    assert.equal(next.json.lease.stage, "letter_check");
    renew(w);
    const renewed = await w.worker({ action: "claim_lease", worker_id: "round8" });
    assert.equal(renewed.json.lease?.proof_id, proofId, "F13 claim: certificate work resumes after renewal");
    assert.equal((await certificateResult(w, renewed.json.lease)).base.length > 0, true);
  }
  // Capacity lapses between the quota reservation and the revision insert.
  for (const c of [badgeCase]) {
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    // One earlier start, so a second refund of the refused one would be visible.
    assert.equal((await startProof(w, { user: "user_owner2", slug: "kopi-sintetis-dua" })).status, 201);
    const tables = () => ({
      buckets: w.rows("SELECT bucket_key, starts_used, d1_reads_used, d1_writes_used FROM brand_proof_quota_buckets WHERE scope <> 'storage' AND starts_used > 0 ORDER BY bucket_key")
        .map((r) => ({ key: r.bucket_key, starts: r.starts_used })),
      proofs: w.one("SELECT COUNT(*) AS n FROM brand_proofs").n,
      generations: w.one("SELECT COUNT(*) AS n FROM brand_proof_generations").n,
      guards: w.one("SELECT COUNT(*) AS n FROM review_commit_guards").n,
    });
    const before = tables();
    const realBatch = w.db.batch;
    let lapsed = false;
    w.db.batch = async (stmts: any[]) => {
      if (stmts.some((s) => /INSERT INTO brand_proofs \(/.test(s.sql))) { w.db.batch = realBatch; lapsed = true; lapse(w); }
      return realBatch.call(w.db, stmts);
    };
    const res = await startProof(w, c.first);
    w.db.batch = realBatch;
    assert.ok(lapsed, `F13 ${c.purpose} start: the lapse happened before the insert`);
    assert.equal(res.status, 503, `F13 ${c.purpose} start: ${res.status} ${JSON.stringify(res.json)}`);
    assert.equal(res.json.error, "CAPACITY_UNCONFIRMED");
    assert.deepEqual(tables(), before, `F13 ${c.purpose} start: no revision, reservation returned once`);
    renew(w);
    const again = await startProof(w, c.first);
    assert.equal(again.status, 201, `F13 ${c.purpose} start after renewal: ${JSON.stringify(again.json)}`);
    assert.equal(stateOf(w, again.json.proof.id), "started");
  }
}

const FINDINGS: Record<string, () => Promise<void>> = { f11, f13 };

export async function runRound8(only: string[] = []) {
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
  if (failed.length) throw new Error(`Round 8 findings failing: ${failed.join(", ")}`);
  console.log("PASS: Part 2b round 8 reproductions");
}

if (require.main === module) {
  runRound8(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
