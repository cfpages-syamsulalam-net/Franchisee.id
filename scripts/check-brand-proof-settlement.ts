// One claimed check, from claim to one final outcome (0065, review slice 1), on both stages, through the shipped
// route, the real verifier and synthetic documents. A fake database fault or a hook in front of one write stands for
// a crash, a lost reply or a competing request.
//   pnpm exec tsx scripts/check-brand-proof-settlement.ts [case ...]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import {
  atNextRun, budiCert, certificateResult, claim, fetchInput, letterResult, makeWorld, pki, signLetter, startProof, stateOf,
  preparedMeta, toCertificateLease, toLetterLease, actorFor, openProfile, route, ORIGIN, type FlowOpts, type World,
} from "./check-brand-proof-round6";
import { PY_BIN, PY_TICK_OK } from "./brand-proof-harness";
import { erasureInputs } from "./_review-fixture";

const req = createRequire(__filename);
const core = req("../functions/_brand-proof-core.js");
const { eraseAccount } = req("../functions/_account-erasure.js");
const schedule = req("../functions/_brand-proof-schedule.js");
const SITE = "site_franchisee_id";

// The words of a generated letter, lines joined as they were wrapped.
const pdfText = (bytes: Uint8Array) => [...Buffer.from(bytes).toString("latin1").matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)]
  .map((m) => m[1].replace(/\\([()\\])/g, "$1")).join(" ");
const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
function wib(stored: string) {
  const d = new Date(Date.parse(`${stored.replace(" ", "T")}Z`) + 7 * 3600 * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} pukul ${two(d.getUTCHours())}.${two(d.getUTCMinutes())} WIB`;
}
async function get(w: World, userId: string, query: string) {
  const res = await route.onRequestGet({ request: new Request(`${ORIGIN}/trademark-proof?${query}`, { headers: { "x-test-user": userId } }), env: w.env });
  if ((res.headers.get("content-type") || "").startsWith("application/pdf")) return { json: null as any, bytes: new Uint8Array(await res.arrayBuffer()) };
  return { json: await res.json() as any, bytes: null as any };
}
// A JSON payload in a temporary file, for an inline Python program that reads it more than once.
function payloadFile(payload: object) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "bp-letter-")), "payload.json");
  writeFileSync(file, JSON.stringify(payload), "utf8");
  process.once("exit", () => rmSync(path.dirname(file), { recursive: true, force: true }));
  return [file];
}
const proofCount = (w: World) => Number(w.one("SELECT COUNT(*) AS n FROM brand_proofs").n);
const starts = (w: World) => Number(w.one("SELECT COALESCE(SUM(starts_used), 0) AS n FROM brand_proof_quota_buckets WHERE scope = 'global_day'").n);
const ready = (w: World) => w.one("SELECT last_ready_at AS t FROM brand_proof_control WHERE control_key = ?", SITE).t as string | null;
const secondStart = (w: World) => startProof(w, { user: "user_owner2", slug: "kopi-sintetis-dua", reg: "IDM000234567" });
// Another open check of some other listing, copied from a real one.
function filler(w: World, templateId: string) {
  w.db.raw.exec("PRAGMA foreign_keys = OFF");
  const columns = w.rows("PRAGMA table_info(brand_proofs)").map((c) => String(c.name));
  let next = 0;
  return () => {
    next += 1;
    const values = columns.map((name) => (name === "id" ? `'bp_fill_${next}'` : name === "publication_id" ? `'pub_fill_${next}'` : name));
    w.run(`INSERT INTO brand_proofs (${columns.join(", ")}) SELECT ${values.join(", ")} FROM brand_proofs WHERE id = ?`, templateId);
  };
}

type Stage = "certificate_check" | "letter_check";
const STAGES: Stage[] = ["certificate_check", "letter_check"];
const PAST = "2001-01-01 00:00:00";
const REASON = "verifier_trust_config_invalid";

// A proof under a running lease of this stage.
async function leased(stage: Stage, w: World, o: FlowOpts = {}) {
  return stage === "certificate_check" ? toCertificateLease(w, o) : toLetterLease(w, o);
}
// A proof waiting in the queue for this stage, not yet claimed.
async function queued(stage: Stage, w: World) {
  if (stage === "certificate_check") {
    const proofId = (await startProof(w)).json.proof.id as string;
    assert.equal((await w.upload("user_owner", "upload_certificate", proofId, budiCert())).status, 202);
    return proofId;
  }
  const { proofId, lease } = await toCertificateLease(w);
  const cert = await certificateResult(w, lease);
  assert.equal((await w.worker(cert.body)).status, 200);
  assert.equal((await w.upload("user_owner", "upload_signed_letter", proofId, signLetter(cert.base, "budi"))).status, 202);
  return proofId;
}
const history = (w: World, proofId: string, stage?: Stage) => w.rows(
  `SELECT * FROM brand_proof_settlements WHERE proof_id = ? ${stage ? "AND stage = ?" : ""} ORDER BY created_at, rowid`,
  ...(stage ? [proofId, stage] : [proofId]),
);
const open = (w: World, proofId: string) => history(w, proofId).filter((r) => r.outcome === "leased" || r.outcome === "reconciling");
const proofRow = (w: World, proofId: string) => w.one("SELECT * FROM brand_proofs WHERE id = ?", proofId);
const charged = (w: World, proofId: string) => Number(proofRow(w, proofId).infra_retry_count);
const outstanding = (w: World) => Number(w.one("SELECT r2_bytes_outstanding AS n FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'")?.n || 0);
const release = (w: World, lease: any, reason = REASON) => w.worker({
  action: "release_lease_retry", proof_id: lease.proof_id, lease_token: lease.lease_token, reason_code: reason,
});
const tick = (w: World) => w.worker({ action: "maintenance_tick" });
const claimNone = async (w: World, label: string) => {
  const res = await w.worker({ action: "claim_lease" });
  assert.equal(res.status, 200, `${label}: claim ${JSON.stringify(res.json)}`);
  assert.equal(res.json.leased, false, `${label}: no lease may be handed out`);
};
// Both clocks of a claimed check run out, as when the worker crashed.
function expire(w: World, proofId: string) {
  w.run("UPDATE brand_proofs SET lease_expires_at = ? WHERE id = ? AND lease_token IS NOT NULL", PAST, proofId);
  w.run("UPDATE brand_proof_settlements SET due_at = ? WHERE proof_id = ? AND outcome IN ('leased','reconciling')", PAST, proofId);
}
const eligible = (w: World, proofId: string) => w.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", PAST, proofId);
// Runs `action` once, just before the first batch that contains a matching statement.
function beforeBatch(w: World, pattern: RegExp, action: () => unknown) {
  const batch = w.db.batch.bind(w.db);
  const state = { fired: false };
  w.db.batch = async (statements: any[]) => {
    if (!state.fired && statements.some((s: any) => pattern.test(s.sql))) {
      state.fired = true;
      await action();
    }
    return batch(statements);
  };
  return state;
}
// Fails each statement of the batch that `pattern` names, one run at a time, and checks that nothing moved.
async function everyPosition(w: World, proofId: string, pattern: RegExp, act: () => Promise<any>, label: string) {
  const snapshot = () => JSON.stringify([
    proofRow(w, proofId), history(w, proofId),
    w.rows("SELECT id, state, cancel_requested_at FROM brand_proof_files WHERE proof_id = ? ORDER BY id", proofId),
  ]);
  for (let index = 0; index < 60; index += 1) {
    const before = snapshot();
    const fault: any = { match: pattern, index };
    w.db.faults.current = fault;
    const res = await act();
    w.db.faults.current = null;
    if (!fault.fired) return { res, positions: index };
    assert.equal(snapshot(), before, `${label}: failure at statement ${index} must leave everything as it was`);
  }
  throw new Error(`${label}: too many statements`);
}
const secondFlow = (): FlowOpts => ({
  user: "user_owner2", slug: "kopi-sintetis-dua", reg: "IDM000234567",
  cert: pki().certPdf({ brand: "Kopi Sintetis Dua", reg: "IDM000234567", goods: "Jasa penyediaan makanan dan minuman, kafe dan restoran", holderLines: ["Budi Sintetis"] }),
});
// Runs `action` with this process's clock under the case's control (null: the real one). SQLite keeps the real one.
async function withClock(action: (set: (at: number | null) => void, Real: DateConstructor) => Promise<void>) {
  const Real = Date;
  let clock: number | null = null;
  const Moved = class extends Real {
    constructor(...args: any[]) { if (args.length) super(...(args as [number])); else super(clock ?? Real.now()); }
    static now() { return clock ?? Real.now(); }
  } as DateConstructor;
  globalThis.Date = Moved;
  try {
    await action((at) => { clock = at; }, Real);
  } finally {
    globalThis.Date = Real;
  }
}
// The next scheduled run, at least `ahead` milliseconds from now.
// The first scheduled tick after this instant.
const tickAfter = (ms: number) => Date.parse(`${schedule.runCutoff(new Date(ms)).replace(" ", "T")}Z`) + 30 * 60000;
function runAfter(ahead: number) {
  let at = Math.ceil((Date.now() + ahead) / 60000) * 60000;
  while (![19, 49].includes(new Date(at).getUTCMinutes())) at += 60000;
  return at;
}
async function secondOwnerProof(w: World) {
  const o = secondFlow();
  const start = await startProof(w, o);
  assert.equal(start.status, 201, `second start: ${JSON.stringify(start.json)}`);
  const proofId = start.json.proof.id as string;
  assert.equal((await w.upload("user_owner2", "upload_certificate", proofId, o.cert!)).status, 202);
  return proofId;
}

// Runs `action` once, right after the first single read that matches.
function afterRead(w: World, pattern: RegExp, action: () => unknown) {
  const prepare = w.db.prepare.bind(w.db);
  const state = { fired: false };
  const wrap = (stmt: any): any => ({
    ...stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
    first: async () => {
      const row = await stmt.first();
      if (!state.fired) { state.fired = true; await action(); }
      return row;
    },
  });
  w.db.prepare = ((sql: string) => (pattern.test(sql) ? wrap(prepare(sql)) : prepare(sql))) as typeof w.db.prepare;
  return state;
}
const SETTLE_READ = /AS is_current,[\s\S]*FROM brand_proofs bp WHERE bp\.id = \?/;
const ATTEMPT_WRITE = /(UPDATE|INSERT (OR \w+ )?INTO) brand_proof_settlements/i;
const RESERVATION = /INSERT INTO brand_proof_files/i;
async function erase(w: World) {
  const out = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
  assert.equal(out.state, "committed", JSON.stringify(out));
}
const cancel = async (w: World, proofId: string, replace = false) => {
  const res = await w.applicant("user_owner", { action: replace ? "replace" : "cancel", proof_id: proofId });
  assert.equal(res.status, 200, JSON.stringify(res.json));
};
const EVENTS: Record<string, (w: World, proofId: string) => Promise<unknown> | unknown> = {
  erasure: (w) => erase(w),
  cancellation: (w, proofId) => cancel(w, proofId),
  replacement: (w, proofId) => cancel(w, proofId, true),
  confirmation: (w, proofId) => w.run(
    "UPDATE brand_proof_files SET state = 'stored', object_version = 'confirmed' WHERE proof_id = ? AND role = 'base_letter'", proofId),
};
const baseFiles = (w: World, proofId: string) => w.rows("SELECT * FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter' ORDER BY rowid", proofId);
const preparations = (w: World, proofId: string) => w.rows("SELECT * FROM brand_proof_preparations WHERE proof_id = ?", proofId);
const challenges = (w: World, proofId: string) => Number(w.one("SELECT COUNT(*) AS n FROM brand_proof_challenges WHERE proof_id = ?", proofId).n);
const storedBaseObjects = (w: World) => [...w.bucket.store.keys()].filter((key) => key.includes("/base_letter/")).length;
// A check whose worker vanished, settled and due again.
async function recovered(w: World, proofId: string) {
  expire(w, proofId);
  const run = await tick(w);
  assert.equal(run.json.reconciled_settlements, 1, JSON.stringify(run.json));
  eligible(w, proofId);
  return claim(w);
}
// A stored, prepared letter whose first check was lost, under its second assignment.
async function preparedAgain() {
  const w = await makeWorld();
  const { proofId, lease } = await toCertificateLease(w);
  const first = await certificateResult(w, lease);
  const next = await recovered(w, proofId);
  return { w, proofId, first, next };
}
// A certificate lease input whose storage answer is held back until `during` has run.
async function lateHead(w: World, lease: any, during: () => unknown) {
  const head = w.bucket.head.bind(w.bucket);
  let entered = false;
  w.bucket.head = async (key: string) => {
    const answer = await head(key);
    if (!entered) { entered = true; await during(); }
    return answer;
  };
  const res = await fetchInput(w, lease);
  w.bucket.head = head;
  assert.ok(entered, "storage was asked");
  return res;
}
// One issuance, an exact replay of it, and nothing private left after cleanup.
async function issueOnce(w: World, proofId: string, made: any, fileId: string | null, label: string, issued = false) {
  if (!issued) {
    const done = await w.worker(made.body);
    assert.equal(done.status, 200, `${label}: ${JSON.stringify(done.json)}`);
  }
  const replay = await w.worker(made.body);
  assert.deepEqual([replay.status, replay.json.replayed, replay.json.outcome], [200, true, "awaiting_signature"], label);
  assert.equal(challenges(w, proofId), 1, label);
  if (fileId) assert.equal(made.body.base_file_id, fileId, label);
  assert.equal(preparations(w, proofId).length, 0, label);
  await zeroBytes(w, proofId, label);
}
// Everything private ends: cancel if still open, then two maintenance runs.
async function zeroBytes(w: World, proofId: string, label: string) {
  if (["started", "certificate_check", "awaiting_signature", "letter_check"].includes(stateOf(w, proofId))) await cancel(w, proofId);
  await tick(w);
  await tick(w);
  assert.equal(outstanding(w), 0, `${label}: no private bytes remain`);
  assert.equal(preparations(w, proofId).length, 0, `${label}: no prepared result remains`);
}

const tests: Record<string, () => Promise<void>> = {
  async delayed_import() {
    for (const path_ of ["release", "recovery"] as const) {
      for (const legacy of [true, false]) {
        for (const event of Object.keys(EVENTS)) {
          const label = `${path_} ${legacy ? "legacy" : "current"} ${event}`;
          const w = await makeWorld();
          const { proofId, lease } = await toCertificateLease(w);
          const c = await certificateResult(w, lease, { upload: false });
          const seen: any = {};
          w.bucket.setPutHook(async () => {
            w.bucket.setPutHook(null);
            // A lease made before 0065, or a reservation by the code before it, has no history row.
            if (legacy) w.run("DELETE FROM brand_proof_settlements WHERE proof_id = ?", proofId);
            const act = async () => { await EVENTS[event](w, proofId); seen.acted = true; };
            if (path_ === "release") {
              afterRead(w, SETTLE_READ, act);
              seen.status = (await release(w, lease, "timeout")).status;
            } else {
              expire(w, proofId);
              const hook = beforeBatch(w, ATTEMPT_WRITE, act);
              seen.status = (await tick(w)).status;
              if (!hook.fired) seen.missed = true;
            }
            seen.history = history(w, proofId).map((r) => r.outcome);
            seen.charged = charged(w, proofId);
          });
          await w.workerUploadBase(proofId, lease.lease_token, c.base, c.ver.receipt_sha256);
          assert.deepEqual([seen.acted, seen.missed], [true, undefined], `${label}: the event ran`);
          assert.equal(seen.status, path_ === "release" ? 409 : 200, label);
          assert.equal(seen.charged, 0, `${label}: nothing charged`);
          if (event === "erasure") {
            assert.deepEqual(seen.history, [], `${label}: erased history is not recreated`);
          } else if (event === "confirmation") {
            assert.deepEqual(seen.history, legacy ? [] : ["reconciling"], `${label}: a confirmed write is not imported as pending`);
          } else {
            assert.deepEqual(seen.history, legacy ? [] : ["obsolete"], `${label}: ended work is not reopened`);
          }
          expire(w, proofId);
          await tick(w);
          if (event === "erasure") assert.equal(history(w, proofId).length, 0, `${label}: still none after the due time`);
          assert.equal(open(w, proofId).length, 0, `${label}: nothing left open`);
          await zeroBytes(w, proofId, label);
        }
      }
    }
  },

  async reservation_import() {
    // The reservation itself records the uncertain write of a lease that has no history row.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const c = await certificateResult(w, lease, { upload: false });
      w.run("DELETE FROM brand_proof_settlements WHERE proof_id = ?", proofId);
      let during: any[] = [];
      w.bucket.setPutHook(async () => { w.bucket.setPutHook(null); during = history(w, proofId); });
      assert.equal((await w.workerUploadBase(proofId, lease.lease_token, c.base, c.ver.receipt_sha256)).status, 201);
      assert.deepEqual(during.map((r) => [r.outcome, r.base_file_id]), [["reconciling", baseFiles(w, proofId)[0].id]]);
      assert.deepEqual(history(w, proofId).map((r) => r.outcome), ["leased"], "confirmed storage ends the doubt");
    }
    for (const legacy of [false, true]) {
      for (const event of ["erasure", "cancellation", "replacement"]) {
        const label = `reservation ${legacy ? "legacy" : "current"} ${event}`;
        const w = await makeWorld();
        const { proofId, lease } = await toCertificateLease(w);
        const c = await certificateResult(w, lease, { upload: false });
        if (legacy) w.run("DELETE FROM brand_proof_settlements WHERE proof_id = ?", proofId);
        const hook = beforeBatch(w, RESERVATION, () => EVENTS[event](w, proofId));
        const res = await w.workerUploadBase(proofId, lease.lease_token, c.base, c.ver.receipt_sha256);
        assert.ok(hook.fired, label);
        assert.equal(res.status, 409, `${label}: ${JSON.stringify(res.json)}`);
        assert.equal(open(w, proofId).length, 0, label);
        assert.equal(history(w, proofId).length, event === "erasure" || legacy ? 0 : 1, label);
        assert.equal(baseFiles(w, proofId).length, 0, `${label}: no slot`);
        await zeroBytes(w, proofId, label);
      }
    }
  },

  async lost_reply() {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const first = await certificateResult(w, lease);
    const repeat = await w.workerUploadBase(proofId, lease.lease_token, first.base, first.ver.receipt_sha256);
    assert.equal(repeat.status, 200);
    const next = await certificateResult(w, await recovered(w, proofId));
    assert.equal(first.inp.operation_id, next.inp.operation_id);
    assert.equal(first.body.challenge_hash, next.body.challenge_hash, "one challenge");
    assert.equal(first.body.base_file_id, next.body.base_file_id, "one stored letter");
    assert.equal(next.inp.action, "resume");
    const done = await w.worker(next.body);
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.deepEqual([baseFiles(w, proofId).length, storedBaseObjects(w), challenges(w, proofId)], [1, 1, 1]);
    assert.equal(history(w, proofId, "certificate_check").at(-1)!.base_file_id, first.body.base_file_id);
    const replay = await w.worker(next.body);
    assert.deepEqual([replay.status, replay.json.replayed, replay.json.outcome], [200, true, "awaiting_signature"]);
    assert.equal(preparations(w, proofId).length, 0, "the prepared result ends with issuance");
    await zeroBytes(w, proofId, "resume");
  },

  async crash_points() {
    // Before the reservation: nothing was saved, so the next lease starts afresh.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      w.db.faults.current = { match: RESERVATION, index: 0 };
      const lost = await certificateResult(w, lease);
      assert.ok(lost.uploaded!.status >= 500);
      const next = await certificateResult(w, await recovered(w, proofId));
      assert.equal(next.inp.action, undefined);
      assert.equal((await w.worker(next.body)).status, 200);
      assert.deepEqual([baseFiles(w, proofId).length, storedBaseObjects(w), challenges(w, proofId), charged(w, proofId)], [1, 1, 1, 1]);
      await zeroBytes(w, proofId, "before reservation");
    }
    // Between the reservation and the confirmation of storage: charged and never reissued until removed.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      w.db.faults.current = { match: /SET state = 'stored'/, index: 0 };
      const lost = await certificateResult(w, lease);
      assert.ok(lost.uploaded!.status >= 500);
      assert.equal(baseFiles(w, proofId)[0].state, "put_in_flight");
      expire(w, proofId);
      assert.equal((await tick(w)).json.reconciled_settlements, 0);
      assert.ok(outstanding(w) >= baseFiles(w, proofId)[0].size_bytes, "stays charged");
      await claimNone(w, "pending write");
      w.run("UPDATE brand_proof_files SET updated_at = ? WHERE proof_id = ? AND state = 'put_in_flight'", PAST, proofId);
      await tick(w);
      const next = await certificateResult(w, await recovered(w, proofId));
      assert.equal(next.inp.action, undefined);
      assert.equal((await w.worker(next.body)).status, 200);
      assert.deepEqual([storedBaseObjects(w), challenges(w, proofId), charged(w, proofId)], [1, 1, 1]);
      await zeroBytes(w, proofId, "during storage");
    }
    // Before and during the final commit: the same letter is issued once.
    for (const label of ["before commit", "during commit"]) {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const first = await certificateResult(w, lease);
      if (label === "during commit") {
        w.db.faults.current = { match: /INSERT INTO brand_proof_challenges/, index: 1 };
        assert.ok((await w.worker(first.body)).status >= 500);
        assert.equal(preparations(w, proofId).length, 1);
      }
      const next = await certificateResult(w, await recovered(w, proofId));
      assert.deepEqual(next.body, { ...first.body, lease_token: next.body.lease_token }, label);
      assert.equal((await w.worker(next.body)).status, 200);
      assert.equal((await w.worker(first.body)).json.replayed, true, `${label}: exact replay across leases`);
      assert.deepEqual([storedBaseObjects(w), challenges(w, proofId)], [1, 1], label);
      await zeroBytes(w, proofId, label);
    }
  },

  async prepared_guarded() {
    // A competing letter never replaces a usable stored one.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const first = await certificateResult(w, lease);
      const other = await certificateResult(w, lease, { upload: false });
      assert.equal(other.inp.action, "resume", "the saved letter is offered instead of a new challenge");
      const plain = await certificateResult(w, lease, { upload: false, input: first.inp });
      const res = await w.workerUploadBase(proofId, lease.lease_token, plain.base, plain.ver.receipt_sha256);
      assert.equal(res.status, 409, JSON.stringify(res.json));
      const framed = await w.workerUploadBase(proofId, lease.lease_token, plain.base, plain.ver.receipt_sha256, preparedMeta(plain));
      assert.equal(framed.status, 409, JSON.stringify(framed.json));
      assert.deepEqual(baseFiles(w, proofId).map((f) => [f.id, f.state]), [[first.body.base_file_id, "stored"]]);
      assert.equal(preparations(w, proofId).length, 1);
    }
    // A malformed or mismatched prepared request is refused before anything is charged.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const cert = await certificateResult(w, lease, { upload: false });
      const meta = preparedMeta(cert);
      const frame = (json: Buffer, length = json.length) => {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(length);
        return Buffer.concat([head, json, Buffer.from(cert.base)]);
      };
      const before = outstanding(w);
      for (const [label, prepared] of [
        ["unknown member", { ...meta, extra: 1 }],
        ["envelope member", { ...meta, lease_token: "x" }],
        ["missing member", { ...meta, statement_digest: undefined }],
        ["other operation", { ...meta, operation_id: "op_other" }],
        ["other certificate", { ...meta, certificate_sha256: "0".repeat(64) }],
        ["other facts", { ...meta, challenge_hash: "0".repeat(64) }],
        ["other base digest", { ...meta, base_pdf_sha256: "0".repeat(64) }],
        ["short header", Buffer.from([0, 0])],
        ["zero length", frame(Buffer.alloc(0))],
        ["length past the end", frame(Buffer.from("{}"), 30000)],
        ["oversized metadata", frame(Buffer.from(JSON.stringify({ ...meta, extra: "x".repeat(33000) })))],
        ["invalid UTF-8", frame(Buffer.from([123, 34, 97, 34, 58, 34, 0xff, 34, 125]))],
        ["duplicate key", frame(Buffer.from(JSON.stringify(meta).replace("{", `{"operation_id":"${meta.operation_id}",`)))],
        ["not an object", frame(Buffer.from("[]"))],
      ] as const) {
        const res = await w.workerUploadBase(proofId, lease.lease_token, cert.base, cert.ver.receipt_sha256, prepared as any);
        assert.ok(res.status >= 400 && res.status < 500, `${label}: ${res.status} ${JSON.stringify(res.json)}`);
        assert.deepEqual([baseFiles(w, proofId).length, outstanding(w), preparations(w, proofId).length], [0, before, 0], label);
      }
      const huge = new Uint8Array(5 * 1024 * 1024 + 1);
      huge.set(Buffer.from("%PDF-1.7"));
      const res = await w.workerUploadBase(proofId, lease.lease_token, huge, cert.ver.receipt_sha256, meta);
      assert.equal(res.status, 413, JSON.stringify(res.json));
    }
    // A stored letter with nothing to resume from closes the revision before a fresh start.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const cert = await certificateResult(w, lease, { upload: false });
      assert.equal((await w.workerUploadBase(proofId, lease.lease_token, cert.base, cert.ver.receipt_sha256)).status, 201);
      const next = await recovered(w, proofId);
      const inp = (await fetchInput(w, next)).json;
      assert.deepEqual([inp.action, inp.outcome, inp.proof_id, inp.stage, inp.replayed], ["closed", "unverified", proofId, "certificate_check", false], JSON.stringify(inp));
      assert.deepEqual([stateOf(w, proofId), proofRow(w, proofId).lease_token, open(w, proofId).length, challenges(w, proofId)], ["unverified", null, 0, 0]);
      assert.equal(baseFiles(w, proofId)[0].state, "delete_pending");
      await zeroBytes(w, proofId, "legacy letter");
      assert.equal((await startProof(w)).status, 201, "a fresh start is possible");
    }
    // A confirmed missing object starts afresh; a storage fault does not.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const first = await certificateResult(w, lease);
      const next = await recovered(w, proofId);
      const head = w.bucket.head;
      w.bucket.head = async () => { throw new Error("R2_DOWN"); };
      assert.ok((await fetchInput(w, next)).status >= 500);
      assert.equal(baseFiles(w, proofId)[0].state, "stored");
      w.bucket.head = head;
      w.bucket.store.delete(baseFiles(w, proofId)[0].object_key);
      const again = await certificateResult(w, next);
      assert.equal(again.inp.action, undefined);
      assert.notEqual(again.body.base_file_id, first.body.base_file_id);
      assert.equal((await w.worker(again.body)).status, 200);
      assert.deepEqual([storedBaseObjects(w), challenges(w, proofId)], [1, 1]);
      await zeroBytes(w, proofId, "missing object");
    }
  },

  async prepared_removed() {
    const revoke = "UPDATE user_identities SET revoked_at = CURRENT_TIMESTAMP WHERE id = (SELECT requester_identity_id FROM brand_proofs WHERE id = ?)";
    const endings: Record<string, (w: World, proofId: string, lease: any, body: any) => Promise<unknown> | unknown> = {
      issuance: (w, _p, _l, body) => w.worker(body),
      refusal: (w, proofId, lease, body) => w.worker({
        action: "submit_lease_result", proof_id: proofId, lease_token: lease.lease_token, stage: "certificate_check",
        ok: false, operation_id: body.operation_id, reason_code: "djki_holder_type_unknown",
      }),
      cancellation: (w, proofId) => cancel(w, proofId),
      supersession: (w, proofId) => cancel(w, proofId, true),
      exhaustion: async (w, proofId, lease) => {
        w.run("UPDATE brand_proofs SET infra_retry_count = 2 WHERE id = ?", proofId);
        assert.equal((await release(w, lease)).status, 200);
        assert.equal(stateOf(w, proofId), "unverified");
      },
      expiry: async (w, proofId) => {
        w.run("UPDATE brand_proofs SET upload_deadline_at = ? WHERE id = ?", PAST, proofId);
        await tick(w);
      },
      purge: async (w, proofId) => {
        w.run("UPDATE brand_proofs SET summary_purge_due_at = ? WHERE id = ?", PAST, proofId);
        await tick(w);
      },
      erasure: (w) => erase(w),
      invalidation: (w, proofId) => w.run(revoke, proofId),
    };
    for (const [label, end] of Object.entries(endings)) {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const cert = await certificateResult(w, lease);
      const saved = preparations(w, proofId);
      assert.equal(saved.length, 1, `${label}: one prepared result`);
      assert.ok(!JSON.stringify(saved).includes(lease.lease_token) && !/%PDF|SECRET_ADDR_MARKER/.test(JSON.stringify(saved)), "no token, file or address");
      await end(w, proofId, lease, cert.body);
      assert.equal(preparations(w, proofId).length, 0, `${label}: removed (${stateOf(w, proofId)})`);
    }
    // Public and applicant projections never carry it.
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    await certificateResult(w, lease);
    const mine = await w.applicant("user_owner", { action: "status", proof_id: proofId });
    assert.ok(!JSON.stringify(mine.json).includes("challenge_hash"), JSON.stringify(mine.json).slice(0, 300));
  },

  async typed_decisions() {
    const keys = (json: any) => [json.proof_id, json.operation_id, json.stage, json.outcome, json.replayed];
    const w = await makeWorld();
    const { proofId, lease, cert } = await toLetterLease(w);
    const issued = await w.worker(cert.body);
    assert.deepEqual(keys(issued.json), [proofId, cert.inp.operation_id, "certificate_check", "awaiting_signature", true], "saved outcome after the proof advanced");
    const letter = await letterResult(w, lease);
    const granted = await w.worker(letter.body);
    assert.deepEqual(keys(granted.json), [proofId, letter.inp.operation_id, "letter_check", "granted", false]);
    w.run("UPDATE brand_proofs SET state = 'superseded' WHERE id = ?", proofId);
    assert.deepEqual(keys((await w.worker(letter.body)).json), [proofId, letter.inp.operation_id, "letter_check", "granted", true]);
    for (const stage of STAGES) {
      const r = await makeWorld();
      const flow = await leased(stage, r);
      const inp = (await fetchInput(r, flow.lease)).json;
      const body = {
        action: "submit_lease_result", proof_id: flow.proofId, lease_token: flow.lease.lease_token, stage, ok: false,
        operation_id: inp.operation_id, reason_code: "letter_holder_name_mismatch",
      };
      assert.deepEqual(keys((await r.worker(body)).json), [flow.proofId, inp.operation_id, stage, "unverified", false]);
      assert.deepEqual(keys((await r.worker(body)).json), [flow.proofId, inp.operation_id, stage, "unverified", true]);
    }
  },

  async claim_stale() {
    for (const stage of STAGES) {
      for (const [label, change, expected] of [
        ["unchanged", null, true],
        ["material", "UPDATE brand_proofs SET material_generation = material_generation + 1 WHERE id = ?", false],
        ["deadline", "UPDATE brand_proofs SET upload_deadline_at = '2001-01-01 00:00:00' WHERE id = ?", false],
        ["role", "DELETE FROM user_roles WHERE ? IS NOT NULL AND user_id = 'user_owner'", false],
        ["activation", "UPDATE brand_proof_control SET activation_version = activation_version + 1 WHERE ? IS NOT NULL", false],
      ] as const) {
        const w = await makeWorld();
        const proofId = await queued(stage, w);
        atNextRun(w);
        const hook = beforeBatch(w, /INSERT (OR \w+ )?INTO brand_proof_settlements/i, () => { if (change) w.run(change, proofId); });
        const res = await w.worker({ action: "claim_lease" });
        assert.ok(hook.fired, `${stage} ${label}: hook fired`);
        assert.equal(res.status, 200, `${stage} ${label}: ${JSON.stringify(res.json)}`);
        assert.equal(res.json.leased, expected, `${stage} ${label}`);
        assert.deepEqual(
          [proofRow(w, proofId).lease_token === null ? 0 : 1, open(w, proofId).length],
          expected ? [1, 1] : [0, 0],
          `${stage} ${label}: lease and open history`,
        );
        if (expected) {
          const inp = (await fetchInput(w, res.json.lease)).json;
          assert.equal(open(w, proofId)[0].operation_id, inp.operation_id, `${stage}: history names the operation the worker is given`);
        }
      }
    }
  },

  async claim_positions() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const proofId = await queued(stage, w);
      atNextRun(w);
      const out = await everyPosition(w, proofId, /brand_proof_settlements/i, () => w.worker({ action: "claim_lease" }), `${stage} claim`);
      assert.equal(out.res.json.leased, true, `${stage} claim after faults: ${JSON.stringify(out.res.json)}`);
      assert.ok(out.positions >= 4);
    }
  },

  async claim_queue() {
    for (const [label, change] of [
      ["expired head", "UPDATE brand_proofs SET next_eligible_at = '2001-01-01 00:00:00', upload_deadline_at = '2001-01-02 00:00:00' WHERE id = ?"],
      ["head without the role", "DELETE FROM user_roles WHERE ? IS NOT NULL AND user_id = 'user_owner'"],
    ] as const) {
      const w = await makeWorld();
      const first = await queued("certificate_check", w);
      const second = await secondOwnerProof(w);
      eligible(w, first);
      w.run("UPDATE brand_proofs SET next_eligible_at = '2001-01-03 00:00:00' WHERE id = ?", second);
      w.run(change, first);
      const res = await w.worker({ action: "claim_lease" });
      assert.equal(res.json.lease?.proof_id, second, `${label}: the next proof is claimed: ${JSON.stringify(res.json)}`);
    }
  },

  async replay_release() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const flow = await leased(stage, w);
      const proofId = flow.proofId;
      let lease = flow.lease;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const first = await release(w, lease);
        assert.equal(first.status, 200, `${stage} ${attempt}: ${JSON.stringify(first.json)}`);
        assert.equal(first.json.retry_count, attempt);
        assert.equal(first.json.exhausted, attempt === 3);
        const again = await release(w, lease);
        assert.equal(again.status, 200, `${stage} ${attempt} replay: ${JSON.stringify(again.json)}`);
        assert.equal(again.json.retry_count, attempt);
        assert.equal(again.json.exhausted, attempt === 3);
        const other = await release(w, lease, "verifier_error");
        assert.equal(other.status, 409, `${stage} ${attempt}: another reason is a conflict: ${JSON.stringify(other.json)}`);
        assert.equal(charged(w, proofId), attempt, `${stage}: charged once per attempt`);
        if (attempt < 3) {
          await claimNone(w, `${stage} ${attempt} before the delay`);
          const delay = Date.parse(`${proofRow(w, proofId).next_eligible_at.replace(" ", "T")}Z`) - Date.now();
          assert.ok(delay > 880_000 && delay <= 900_000, `${stage}: 900 second delay, got ${delay}`);
          eligible(w, proofId);
          lease = await claim(w);
        }
      }
      const row = proofRow(w, proofId);
      assert.deepEqual([row.state, row.reason_code, row.next_eligible_at, row.lease_token], ["unverified", "infra_retry_exhausted", null, null]);
      const days = (Date.parse(`${row.summary_purge_due_at.replace(" ", "T")}Z`) - Date.now()) / 86_400_000;
      assert.ok(days > 29 && days <= 30, `${stage}: summary removed within 30 days, got ${days}`);
      assert.deepEqual(history(w, proofId, stage).map((r) => r.outcome).slice(-3), ["retried", "retried", "exhausted"]);
      await tick(w);
      await tick(w);
      assert.equal(outstanding(w), 0, `${stage}: no private bytes remain`);
    }
  },

  async release_race() {
    for (const stage of STAGES) {
      const changes: Array<[string, (w: World, proofId: string) => unknown]> = [
        ["cancel", async (w, proofId) => assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: proofId })).status, 200)],
        ["replace", async (w, proofId) => assert.equal((await w.applicant("user_owner", { action: "replace", proof_id: proofId })).status, 200)],
        ["lease expired", (w, proofId) => w.run("UPDATE brand_proofs SET lease_expires_at = ? WHERE id = ?", PAST, proofId)],
        ["activation", (w) => w.run("UPDATE brand_proof_control SET activation_version = activation_version + 1")],
        ["material", (w, proofId) => w.run("UPDATE brand_proofs SET material_generation = material_generation + 1 WHERE id = ?", proofId)],
        ["erasure", async (w) => {
          const result = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
          assert.equal(result.state, "committed");
        }],
      ];
      for (const [label, change] of changes) {
        const w = await makeWorld();
        const { proofId, lease } = await leased(stage, w);
        const hook = beforeBatch(w, /UPDATE brand_proof_settlements/i, () => change(w, proofId));
        const res = await release(w, lease);
        assert.ok(hook.fired, `${stage} ${label}: hook fired`);
        assert.equal(res.status, 409, `${stage} ${label}: ${JSON.stringify(res.json)}`);
        assert.equal(charged(w, proofId), 0, `${stage} ${label}: nothing charged`);
        assert.equal(history(w, proofId).some((r) => r.outcome === "retried" || r.outcome === "exhausted"), false, `${stage} ${label}: no false retry`);
        if (label === "erasure") assert.equal(history(w, proofId).length, 0, `${stage}: erased history is not recreated`);
        if (label === "cancel" || label === "replace") {
          assert.equal(open(w, proofId).length, 0, `${stage} ${label}: the attempt is closed with the cancellation`);
          assert.equal(history(w, proofId, stage).at(-1)?.outcome, "obsolete");
        }
      }
    }
  },

  async release_positions() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const flow = await leased(stage, w);
      let lease = flow.lease;
      const out = await everyPosition(w, flow.proofId, /brand_proof_settlements/i, () => release(w, lease), `${stage} release`);
      assert.equal(out.res.status, 200, `${stage}: ${JSON.stringify(out.res.json)}`);
      assert.ok(out.positions >= 4);
      for (let attempt = 2; attempt <= 3; attempt += 1) {
        eligible(w, flow.proofId);
        lease = await claim(w);
        if (attempt < 3) assert.equal((await release(w, lease)).status, 200);
      }
      const last = await everyPosition(w, flow.proofId, /brand_proof_settlements/i, () => release(w, lease), `${stage} exhaustion`);
      assert.equal(last.res.json.exhausted, true, `${stage}: ${JSON.stringify(last.res.json)}`);
    }
  },

  async three_crashes() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const flow = await leased(stage, w);
      const proofId = flow.proofId;
      let lease = flow.lease;
      const first = lease;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        expire(w, proofId);
        const run = await tick(w);
        assert.equal(run.status, 200, `${stage}: ${JSON.stringify(run.json)}`);
        assert.equal(run.json.reconciled_settlements, 1, `${stage} ${attempt}`);
        assert.equal(charged(w, proofId), attempt);
        assert.equal((await tick(w)).json.reconciled_settlements, 0, `${stage}: a second run settles nothing`);
        await claimNone(w, `${stage} ${attempt}`);
        if (attempt < 3) {
          eligible(w, proofId);
          lease = await claim(w);
        }
      }
      assert.deepEqual([stateOf(w, proofId), proofRow(w, proofId).reason_code], ["unverified", "infra_retry_exhausted"]);
      assert.equal((await release(w, first)).status, 409, `${stage}: a recovered attempt cannot be released too`);
      await tick(w);
      assert.equal(outstanding(w), 0, `${stage}: no private bytes remain`);
      assert.equal(w.bucket.store.size, 0);
    }
  },

  async release_then_recovery() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const { proofId, lease } = await leased(stage, w);
      assert.equal((await release(w, lease)).status, 200);
      expire(w, proofId);
      assert.equal((await tick(w)).json.reconciled_settlements, 0);
      assert.equal(charged(w, proofId), 1);
      assert.equal(history(w, proofId, stage).at(-1)?.source, "release");
    }
  },

  async legacy_release() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const { proofId, lease } = await leased(stage, w);
      const inp = (await fetchInput(w, lease)).json;
      const expiry = proofRow(w, proofId).lease_expires_at;
      w.run("DELETE FROM brand_proof_settlements WHERE proof_id = ? AND stage = ?", proofId, stage);
      const out = await everyPosition(w, proofId, /brand_proof_settlements/i, () => release(w, lease), `${stage} legacy release`);
      assert.equal(out.res.status, 200, `${stage}: ${JSON.stringify(out.res.json)}`);
      const row = history(w, proofId, stage).at(-1)!;
      assert.deepEqual([row.outcome, row.operation_id, row.due_at, row.source], ["retried", inp.operation_id, expiry, "release"]);
    }
  },

  async legacy_recovery() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const { proofId } = await leased(stage, w);
      w.run("DELETE FROM brand_proof_settlements WHERE proof_id = ? AND stage = ?", proofId, stage);
      expire(w, proofId);
      const out = await everyPosition(w, proofId, /INSERT INTO brand_proof_settlements/i, () => tick(w), `${stage} legacy recovery`);
      assert.equal(out.res.status, 200, `${stage}: ${JSON.stringify(out.res.json)}`);
      assert.equal(out.res.json.reconciled_settlements, 1);
      const row = history(w, proofId, stage).at(-1)!;
      assert.deepEqual([row.outcome, row.due_at, row.source, charged(w, proofId)], ["retried", PAST, "recovery", 1]);
      await claimNone(w, `${stage} legacy`);
    }
  },

  async recovery_fault() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const { proofId } = await leased(stage, w);
      expire(w, proofId);
      w.db.faults.current = { match: /UPDATE brand_proof_settlements/i, index: 1 };
      const failed = await tick(w);
      assert.ok(failed.status >= 500 && failed.json.success === false, `${stage}: a failed tick is not a success: ${JSON.stringify(failed.json)}`);
      assert.equal(failed.json.reconciled_settlements, 0);
      assert.equal(charged(w, proofId), 0);
      const again = await tick(w);
      assert.equal(again.status, 200);
      assert.equal(again.json.reconciled_settlements, 1);
      assert.equal((await tick(w)).json.reconciled_settlements, 0);
      assert.equal(charged(w, proofId), 1);
    }
  },

  async stale_recovery() {
    for (const [label, change] of [
      ["activation", "UPDATE brand_proof_control SET activation_version = activation_version + 1 WHERE ? IS NOT NULL"],
      ["material", "UPDATE brand_proofs SET material_generation = material_generation + 1 WHERE id = ?"],
      ["deadline", "UPDATE brand_proofs SET upload_deadline_at = '2001-01-01 00:00:00' WHERE id = ?"],
    ] as const) {
      const w = await makeWorld();
      const { proofId } = await toCertificateLease(w);
      expire(w, proofId);
      w.run(change, proofId);
      const run = await tick(w);
      assert.equal(run.status, 200, `${label}: ${JSON.stringify(run.json)}`);
      assert.equal(charged(w, proofId), 0, `${label}: superseded work is not charged`);
      assert.equal(history(w, proofId).at(-1)?.outcome, "obsolete", label);
      assert.equal(proofRow(w, proofId).lease_token, null, `${label}: no dead lease remains`);
    }
  },

  async committed_history() {
    const w = await makeWorld();
    const { proofId, lease, cert } = await toLetterLease(w);
    const issued = history(w, proofId, "certificate_check");
    assert.deepEqual(issued.map((r) => [r.outcome, r.operation_id, r.result_fingerprint]),
      [["committed", cert.inp.operation_id, await core.leaseResultFingerprint(cert.body)]], "issuance is committed with its fingerprint");
    const letter = await letterResult(w, lease);
    assert.equal(history(w, proofId, "letter_check")[0].operation_id, letter.inp.operation_id);
    const out = await everyPosition(w, proofId, /UPDATE brand_proof_settlements/i, () => w.worker(letter.body), "grant");
    assert.equal(out.res.status, 200, JSON.stringify(out.res.json));
    const done = history(w, proofId, "letter_check")[0];
    assert.deepEqual([done.outcome, done.result_fingerprint, done.retry_count], ["committed", await core.leaseResultFingerprint(letter.body), null]);
    const replay = await w.worker(letter.body);
    assert.deepEqual([replay.status, replay.json.replayed], [200, true]);
    assert.equal((await release(w, lease)).status, 409, "a granted attempt cannot be released");
  },

  async refusal_history() {
    for (const stage of STAGES) {
      const w = await makeWorld();
      const { proofId, lease } = await leased(stage, w);
      const inp = (await fetchInput(w, lease)).json;
      const body = {
        action: "submit_lease_result", proof_id: proofId, lease_token: lease.lease_token, stage, ok: false,
        operation_id: inp.operation_id, reason_code: "letter_holder_name_mismatch",
      };
      const out = await everyPosition(w, proofId, /UPDATE brand_proof_settlements/i, () => w.worker(body), `${stage} refusal`);
      assert.equal(out.res.status, 200, `${stage}: ${JSON.stringify(out.res.json)}`);
      const done = history(w, proofId, stage).at(-1)!;
      assert.deepEqual([done.outcome, done.operation_id, done.result_fingerprint], ["committed", inp.operation_id, await core.leaseResultFingerprint(body)]);
      assert.equal((await w.worker(body)).json.replayed, true, `${stage}: a lost reply is recovered`);
      assert.equal((await w.worker({ ...body, reason_code: "certificate_invalid" })).status, 409, `${stage}: changed input`);
      assert.equal((await release(w, lease)).status, 409);
      assert.equal(charged(w, proofId), 0);
    }
  },

  async decision_positions() {
    // Certificate issuance, cancellation and recovery, failed at each statement (grant and refusal are above).
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease);
    const issued = await everyPosition(w, proofId, /UPDATE brand_proof_settlements/i, () => w.worker(cert.body), "issuance");
    assert.equal(issued.res.status, 200, JSON.stringify(issued.res.json));
    assert.ok(issued.positions >= 4);
    assert.deepEqual(history(w, proofId).map((r) => r.outcome), ["committed"]);

    for (const stage of STAGES) {
      const c = await makeWorld();
      const flow = await leased(stage, c);
      const cancelled = await everyPosition(c, flow.proofId, /UPDATE brand_proof_settlements/i,
        () => c.applicant("user_owner", { action: "cancel", proof_id: flow.proofId }), `${stage} cancel`);
      assert.equal(cancelled.res.status, 200, JSON.stringify(cancelled.res.json));
      assert.deepEqual([stateOf(c, flow.proofId), open(c, flow.proofId).length, charged(c, flow.proofId)], ["cancelled", 0, 0]);

      const r = await makeWorld();
      const crashed = await leased(stage, r);
      expire(r, crashed.proofId);
      const recovered = await everyPosition(r, crashed.proofId, /UPDATE brand_proof_settlements/i, () => tick(r), `${stage} recovery`);
      assert.equal(recovered.res.json.reconciled_settlements, 1, JSON.stringify(recovered.res.json));
      assert.ok(recovered.positions >= 4);
      assert.equal(charged(r, crashed.proofId), 1);
    }
  },

  async late_storage() {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const cert = await certificateResult(w, lease, { upload: false });
    const seen: any = {};
    w.bucket.setPutHook(async () => {
      w.bucket.setPutHook(null);
      const inFlight = () => w.one("SELECT * FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter'", proofId);
      seen.released = (await release(w, lease)).status;
      seen.chargedByRelease = charged(w, proofId);
      expire(w, proofId);
      seen.tick = (await tick(w)).json;
      seen.row = history(w, proofId, "certificate_check")[0];
      seen.file = inFlight();
      seen.charged = charged(w, proofId);
      seen.bytes = outstanding(w);
      seen.claim = (await w.worker({ action: "claim_lease" })).json.leased;
    });
    const uploaded = await w.workerUploadBase(proofId, lease.lease_token, cert.base, cert.ver.receipt_sha256);
    assert.equal(uploaded.status, 409, `the late write is refused: ${JSON.stringify(uploaded.json)}`);
    assert.deepEqual([seen.released, seen.chargedByRelease], [409, 0], "no release while the write is uncertain");
    assert.equal(seen.tick.success, true);
    assert.equal(seen.tick.has_more, true, "unresolved work is reported");
    assert.deepEqual([seen.row.outcome, seen.row.base_file_id], ["reconciling", seen.file.id], "the write stays linked to its open attempt");
    assert.equal(seen.file.state, "put_in_flight");
    assert.ok(seen.bytes >= seen.file.size_bytes, "and stays charged");
    assert.deepEqual([seen.charged, seen.claim], [0, false], "no retry and no new work yet");
    expire(w, proofId);
    assert.equal((await tick(w)).json.reconciled_settlements, 1, "settled after the write is confirmed refused");
    assert.equal(charged(w, proofId), 1);
    assert.equal(history(w, proofId, "certificate_check")[0].outcome, "retried");
    await w.applicant("user_owner", { action: "cancel", proof_id: proofId });
    await tick(w);
    await tick(w);
    assert.equal(outstanding(w), 0, "no private bytes remain");
  },

  async constraints() {
    const w = await makeWorld();
    await toCertificateLease(w);
    const common = "settled_at=CURRENT_TIMESTAMP,source='release',reason_code='timeout'";
    const retry = `outcome='retried',next_eligible_at=datetime('now','+15 minutes'),${common}`;
    const attempt = (set: string) => {
      w.run("SAVEPOINT probe");
      try { w.run(`UPDATE brand_proof_settlements SET ${set}`); }
      finally { w.run("ROLLBACK TO probe"); w.run("RELEASE probe"); }
    };
    for (const set of [
      "due_at='bad'",
      "lease_digest='a'||substr(replace(hex(zeroblob(32)),'0','z'),2)",
      "outcome='retried',settled_at=CURRENT_TIMESTAMP,retry_count=NULL",
      "outcome='retried',settled_at=CURRENT_TIMESTAMP,retry_count=1.5",
      "outcome='exhausted',settled_at='bad',retry_count=NULL",
      "outcome='committed',settled_at=CURRENT_TIMESTAMP",
      `${retry},retry_count=NULL`,
      `${retry},retry_count=1.5`,
      `outcome='exhausted',retry_count=NULL,${common}`,
      `${retry},retry_count=1,reason_code='made_up'`,
      `${retry},retry_count=1,result_fingerprint='x'`,
      `outcome='committed',settled_at=CURRENT_TIMESTAMP,result_fingerprint='x',retry_count=1`,
      `outcome='obsolete',settled_at=CURRENT_TIMESTAMP,next_eligible_at=CURRENT_TIMESTAMP`,
      "retry_count=1",
      "outcome='reconciling',settled_at=CURRENT_TIMESTAMP",
    ]) assert.throws(() => attempt(set), /constraint/i, set);
    attempt(`${retry},retry_count=1`);
    attempt("outcome='reconciling'");
  },

  async budget() {
    const w = await makeWorld();
    const first = await toCertificateLease(w);
    const second = await secondOwnerProof(w);
    assert.equal((await claim(w)).proof_id, second);
    expire(w, first.proofId);
    expire(w, second);
    // An unconfirmed base-letter write with its saved result, so recovery takes its longest path as well.
    w.run(
      `INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at, created_at, updated_at)
       VALUES ('bpf_pending_budget', ?, 'base_letter', 'dummy-key-budget', 10, 'dummy', 'put_in_flight', datetime('now', '+1 day'), datetime('now'), datetime('now'))`,
      second,
    );
    let settled = 0;
    for (let run = 0; run < 3; run += 1) {
      w.db.resetCounters();
      const res = await tick(w);
      const made = w.db.counters.singleCalls + w.db.counters.batches;
      assert.equal(res.json.budget_stats.d1Used, made, `the reported D1 use is what was asked of the database: ${JSON.stringify(w.db.counters)}`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.ok(res.json.budget_stats.d1Used <= 12 && res.json.budget_stats.totalUsed <= 18, JSON.stringify(res.json.budget_stats));
      assert.ok(res.json.budget_stats.d1Used >= 1 + res.json.reconciled_settlements, "recovery calls and admission are counted");
      if (!settled) assert.equal(res.json.has_more, true, "a full page or exhausted allowance is reported");
      settled += res.json.reconciled_settlements;
    }
    assert.equal(settled, 1, "the other recovery has a write that is still unconfirmed");
    assert.deepEqual(open(w, second).map((r) => r.outcome), ["reconciling"], "so it is postponed, not settled");
    assert.equal(charged(w, second), 0);
  },

  async plans() {
    const w = await makeWorld();
    const seen: string[] = [];
    const prepare = w.db.prepare.bind(w.db);
    w.db.prepare = (sql: string) => { if (/brand_proof_settlements|brand_proof_preparations/i.test(sql)) seen.push(sql); return prepare(sql); };
    const { proofId, lease } = await toLetterLease(w);
    await release(w, lease);
    eligible(w, proofId);
    await claim(w);
    expire(w, proofId);
    await tick(w);
    // The prepared result: saved with the upload, offered again, then removed by each ending.
    for (const ending of ["resume", "missing", "no saved result", "cancel", "suspension", "erasure"] as const) {
      const v = await makeWorld();
      const vPrepare = v.db.prepare.bind(v.db);
      v.db.prepare = (sql: string) => { if (/brand_proof_settlements|brand_proof_preparations/i.test(sql)) seen.push(sql); return vPrepare(sql); };
      const made = await toCertificateLease(v);
      const up = await certificateResult(v, made.lease);
      if (ending === "resume") {
        await release(v, made.lease);
        eligible(v, made.proofId);
        const again = await claim(v);
        const input = await v.worker({ action: "fetch_lease_input", proof_id: made.proofId, lease_token: again.lease_token, stage: again.stage });
        assert.equal(input.json.action, "resume", JSON.stringify(input.json));
        assert.equal((await certificateResult(v, again, { input: input.json })).body.base_file_id, up.body.base_file_id);
      } else if (ending === "missing" || ending === "no saved result") {
        await release(v, made.lease);
        eligible(v, made.proofId);
        if (ending === "missing") v.bucket.store.delete(baseFiles(v, made.proofId)[0].object_key);
        else v.run("DELETE FROM brand_proof_preparations");
        const again = await claim(v);
        await v.worker({ action: "fetch_lease_input", proof_id: made.proofId, lease_token: again.lease_token, stage: again.stage });
        assert.equal(preparations(v, made.proofId).length, 0, ending);
        if (ending === "no saved result") assert.equal(stateOf(v, made.proofId), "unverified", ending);
        else assert.equal(baseFiles(v, made.proofId).filter((f: any) => f.state === "stored").length, 0, ending);
      } else if (ending === "cancel") {
        await cancel(v, made.proofId);
        v.run("UPDATE brand_proofs SET summary_purge_due_at = ? WHERE id = ?", PAST, made.proofId);
        await tick(v);
      } else if (ending === "suspension") {
        const { handleSuspendBrandProofPolicy } = req("../functions/_dashboard-actions.js");
        const admin = { id: "user_admin", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] };
        await handleSuspendBrandProofPolicy(v.db, admin, { policy_version: "bp-vida-personal-name-v1", reason: "rehearsal" });
      } else {
        await erase(v);
      }
    }
    assert.ok(seen.some((sql) => /brand_proof_preparations/i.test(sql) && /^\s*DELETE/i.test(sql)));
    assert.ok(seen.length > 6);
    const x = await makeWorld();
    const xPrepare = x.db.prepare.bind(x.db);
    x.db.prepare = (sql: string) => { if (/ORDER BY bp\.state = 'letter_check'/.test(sql)) seen.push(sql); return xPrepare(sql); };
    await queued("letter_check", x);
    await claim(x);
    assert.ok(seen.some((sql) => /ORDER BY bp\.state = 'letter_check'/.test(sql)), "the claim query");
    const open = x.rows(`EXPLAIN QUERY PLAN ${schedule.OPEN_CHECKS_SQL}`, PAST).map((r) => String(r.detail)).join(" | ");
    assert.match(open, /USING INDEX idx_brand_proofs_due_timeout/);
    assert.ok(!/TEMP B-TREE/.test(open), open);
    for (const sql of new Set(seen)) {
      const count = (sql.match(/\?/g) || []).length;
      const plan = w.rows(`EXPLAIN QUERY PLAN ${sql}`, ...Array(count).fill("x")).map((r) => String(r.detail));
      const scans = plan.filter((d) => /^SCAN (?!CONSTANT ROW|json_each|\(subquery)/.test(d) && !/USING (COVERING )?INDEX/.test(d));
      assert.deepEqual(scans, [], `no table scan: ${sql.slice(0, 200)} => ${plan.join(" | ")}`);
      assert.ok(count <= 100);
    }
  },

  async stale_assignment() {
    // Storage answers late. What was read before it is never returned, and never removes anything.
    const noFields = (res: any, label: string) => {
      assert.equal(res.status, 409, `${label}: ${JSON.stringify(res.json)}`);
      assert.deepEqual(Object.keys(res.json).sort(), ["error", "success"], `${label}: no saved field`);
    };
    const during: Record<string, (w: World, proofId: string) => unknown> = {
      cancellation: EVENTS.cancellation,
      replacement: EVENTS.replacement,
      erasure: EVENTS.erasure,
      "lease expiry": (w, id) => w.run("UPDATE brand_proofs SET lease_expires_at = ? WHERE id = ?", PAST, id),
      "upload deadline": (w, id) => w.run("UPDATE brand_proofs SET upload_deadline_at = ? WHERE id = ?", PAST, id),
      activation: (w) => w.run("UPDATE brand_proof_control SET activation_version = activation_version + 1"),
      "file deadline": (w, id) => w.run("UPDATE brand_proof_files SET purge_due_at = ? WHERE proof_id = ? AND role = 'base_letter'", PAST, id),
    };
    for (const missing of [false, true]) {
      for (const [name, act] of Object.entries(during)) {
        // A missing object is retired whatever its removal date.
        if (missing && name === "file deadline") continue;
        const label = `${missing ? "missing" : "stored"} ${name}`;
        const { w, proofId, next } = await preparedAgain();
        if (missing) w.bucket.store.delete(baseFiles(w, proofId)[0].object_key);
        let before = "";
        const res = await lateHead(w, next, async () => {
          await act(w, proofId);
          before = JSON.stringify([baseFiles(w, proofId), preparations(w, proofId)]);
        });
        noFields(res, label);
        assert.equal(JSON.stringify([baseFiles(w, proofId), preparations(w, proofId)]), before, `${label}: nothing written`);
        assert.equal(challenges(w, proofId), 0, label);
        await zeroBytes(w, proofId, label);
      }
      // A storage fault is a fault, not a missing file; the next request goes on with the same assignment.
      const { w, proofId, first, next } = await preparedAgain();
      if (missing) w.bucket.store.delete(baseFiles(w, proofId)[0].object_key);
      const head = w.bucket.head.bind(w.bucket);
      w.bucket.head = async () => { throw new Error("dummy storage fault"); };
      const before = JSON.stringify([baseFiles(w, proofId), preparations(w, proofId)]);
      const faulted = await fetchInput(w, next).then((r: any) => r.status, () => 500);
      assert.ok(faulted >= 500, `storage fault ${faulted}`);
      assert.equal(JSON.stringify([baseFiles(w, proofId), preparations(w, proofId)]), before);
      w.bucket.head = head;
      await issueOnce(w, proofId, await certificateResult(w, next), missing ? null : first.body.base_file_id, "storage fault");
    }
    // A competing request replaces a missing letter while the first one waits: the winner keeps its preparation.
    {
      const { w, proofId, next } = await preparedAgain();
      const old = baseFiles(w, proofId)[0];
      w.bucket.store.delete(old.object_key);
      let winner: any;
      const late = await lateHead(w, next, async () => {
        winner = await certificateResult(w, next);
        assert.equal(winner.uploaded.status, 201);
        assert.equal(preparations(w, proofId).length, 1);
      });
      noFields(late, "late miss");
      assert.equal(preparations(w, proofId).length, 1, "the winner's preparation stays");
      const again = await fetchInput(w, next);
      assert.equal(again.json.action, "resume", JSON.stringify(again.json));
      assert.equal(again.json.resume.base_file_id, winner.body.base_file_id);
      await issueOnce(w, proofId, winner, winner.body.base_file_id, "replacement");
    }
    // A competing request issues the stored letter while the first one waits.
    {
      const { w, proofId, next } = await preparedAgain();
      let winner: any;
      const late = await lateHead(w, next, async () => {
        winner = await certificateResult(w, next);
        assert.equal((await w.worker(winner.body)).status, 200);
      });
      noFields(late, "late resume");
      await issueOnce(w, proofId, winner, winner.body.base_file_id, "issued", true);
    }
    // The close of a letter that has no saved result is guarded by that exact file and by the continued absence.
    for (const change of [
      "UPDATE brand_proof_files SET object_version = 'other' WHERE role = 'base_letter'",
      "UPDATE brand_proof_files SET state = 'delete_pending' WHERE role = 'base_letter'",
      "INSERT INTO brand_proof_preparations (proof_id, base_file_id, operation_id, policy_version, receipt_sha256, result_json) SELECT proof_id, id, 'op_late', 'bp-vida-personal-name-v1', receipt_sha256, '{}' FROM brand_proof_files WHERE role = 'base_letter'",
    ]) {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      await certificateResult(w, lease);
      w.run("DELETE FROM brand_proof_preparations");
      const hook = beforeBatch(w, /UPDATE brand_proofs\s+SET state = 'unverified'/, () => w.run(change));
      const res = await fetchInput(w, lease);
      assert.ok(hook.fired, change);
      assert.equal(res.status, 409, `${change}: ${JSON.stringify(res.json)}`);
      assert.equal(stateOf(w, proofId), "certificate_check", change);
    }
  },

  async expired_issuance() {
    // Issuance is judged by the database at the moment it commits.
    const changes: Record<string, string> = {
      "upload deadline": `UPDATE brand_proofs SET upload_deadline_at = '${PAST}'`,
      lease: `UPDATE brand_proofs SET lease_expires_at = '${PAST}'`,
      "file deadline": `UPDATE brand_proof_files SET purge_due_at = '${PAST}' WHERE role = 'base_letter'`,
      "file version": "UPDATE brand_proof_files SET object_version = 'other' WHERE role = 'base_letter'",
      "prepared operation": "UPDATE brand_proof_preparations SET operation_id = 'op_other'",
      "prepared removed": "DELETE FROM brand_proof_preparations",
    };
    for (const resumed of [false, true]) {
      for (const [name, sql] of Object.entries(changes)) {
        const label = `${resumed ? "resumed" : "first"} ${name}`;
        let w: World, proofId: string, body: any;
        if (resumed) {
          const again = await preparedAgain();
          ({ w, proofId } = again);
          body = (await certificateResult(w, again.next)).body;
        } else {
          w = await makeWorld();
          const made = await toCertificateLease(w);
          proofId = made.proofId;
          body = (await certificateResult(w, made.lease)).body;
        }
        const hook = beforeBatch(w, /INSERT INTO brand_proof_challenges/, () => w.run(sql));
        const res = await w.worker(body);
        assert.ok(hook.fired, label);
        assert.equal(res.status, 409, `${label}: ${JSON.stringify(res.json)}`);
        assert.deepEqual([challenges(w, proofId), stateOf(w, proofId)], [0, "certificate_check"], label);
        await zeroBytes(w, proofId, label);
      }
    }
    // A submission must say exactly what was saved with the letter.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const c = await certificateResult(w, lease);
      const other = await w.worker({ ...c.body, signing_time_untrusted: "2001-01-01T00:00:00Z" });
      assert.equal(other.status, 409, JSON.stringify(other.json));
      assert.equal(challenges(w, proofId), 0);
      await issueOnce(w, proofId, c, c.body.base_file_id, "exact result");
    }
    // The plain PDF upload of an earlier worker has no saved result and still issues.
    {
      const w = await makeWorld();
      const { proofId, lease } = await toCertificateLease(w);
      const c = await certificateResult(w, lease, { upload: false });
      const up = await w.workerUploadBase(proofId, lease.lease_token, c.base, c.ver.receipt_sha256);
      assert.equal(up.status, 201);
      c.body.base_file_id = up.json.base_file_id;
      assert.equal(preparations(w, proofId).length, 0);
      await issueOnce(w, proofId, c, c.body.base_file_id, "plain upload");
    }
  },

  async route_answers() {
    // The worker's checks of an answer accept what the shipped route really sends, so a stub cannot drift from it.
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const c = await certificateResult(w, lease);
    const repeat = await w.workerUploadBase(proofId, lease.lease_token, c.base, c.ver.receipt_sha256);
    const released = await release(w, lease);
    const run = await tick(w);
    const out = execFileSync(PY_BIN, ["-c", `
import json, sys, base64
import brand_proof_verifier as m
data = json.load(sys.stdin)
digest = m.sha256_hex(base64.b64decode(data['pdf']))
print(json.dumps({
    'tick': m._maintenance_answer(data['tick']) is not None,
    'release': m._release_confirmed(data['release'], data['proof_id'], data['reason']),
    'uploads': [m._upload_confirmed(u, data['proof_id'], digest) for u in data['uploads']],
}))
`], {
      cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 30000, windowsHide: true, encoding: "utf8",
      input: JSON.stringify({ tick: run.json, release: released.json, reason: REASON, uploads: [c.uploaded!.json, repeat.json], proof_id: proofId, pdf: Buffer.from(c.base).toString("base64") }),
      env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.deepEqual(JSON.parse(out), { tick: true, release: true, uploads: [true, true] }, `${out} ${JSON.stringify([run.json, released.json, repeat.json])}`);
  },

  async worker_answers() {
    // Only a complete, matching answer lets the worker go on.
    const out = execFileSync(PY_BIN, ["-c", `
import base64, hashlib, json, os, urllib.error
import brand_proof_verifier as m
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
m._fetch_github_oidc_token = lambda a: 'fake'
m._fetch_worker_binary = lambda *a, **k: b'%PDF-1.5'
tick = ${PY_TICK_OK}
ok_cert = {'ok': True, 'picture_png_b64': 'cG5n', 'receipt_sha256': 'r', 'base_pdf_b64': base64.b64encode(b'%PDF-1.5').decode(), 'certificate_sha256': 'c', 'fields': {}, 'base_pdf_sha256': 'b', 'statement_digest': 's'}
good_up = {'success': True, 'proof_id': 'p', 'base_file_id': 'bf', 'base_pdf_sha256': hashlib.sha256(b'%PDF-1.5').hexdigest(), 'object_version': 'v1'}
good_release = {'success': True, 'proof_id': 'p', 'retry_count': 1, 'exhausted': False}
def refused(code): return urllib.error.HTTPError('u', code, 'x', {}, None)
def run(script):
    calls = []
    state = {'claims': 0}
    def post(url, oidc, payload, timeout_s=30):
        action = payload['action']; calls.append(action)
        queue = script.get(action)
        if queue:
            item = queue.pop(0)
            if isinstance(item, BaseException): raise item
            return item
        if action == 'maintenance_tick': return tick
        if action == 'claim_lease':
            state['claims'] += 1
            return {'success': True, 'leased': True, 'lease': {'proof_id': 'p', 'lease_token': 'l', 'stage': 'certificate_check'}}
        if action == 'fetch_lease_input': return {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c', **V1, 'letter_template': V1}
        if action == 'release_lease_retry': return good_release
        return {'success': True, 'proof_id': 'p', 'operation_id': 'op', 'stage': 'certificate_check', 'outcome': 'awaiting_signature', 'replayed': False}
    def upload(*a, **k):
        queue = script.get('upload')
        calls.append('upload')
        return queue.pop(0) if queue else good_up
    m._post_worker_json, m._upload_worker_binary = post, upload
    m.run_isolated_verification = lambda req, timeout_s=30, **k: ok_cert
    counts = m.run_worker_cycle('https://franchisee.id', 'aud', max_items=2)
    return {'calls': calls, 'counts': counts}
results = {'ticks': {}, 'releases': {}, 'uploads': {}}
results['good'] = run({})
for code in (400, 401, 403, 404, 409, 429):
    results['releases']['refused %d' % code] = run({'fetch_lease_input': [TimeoutError()], 'release_lease_retry': [refused(code)]})
for name, change in {'count 0': {'retry_count': 0}, 'count 4': {'retry_count': 4}, 'count bool': {'retry_count': True}, 'count text': {'retry_count': '1'}, 'exhausted early': {'exhausted': True}, 'other proof': {'proof_id': 'q'}, 'success 1': {'success': 1}}.items():
    bad = dict(good_release, **change)
    results['releases'][name] = run({'fetch_lease_input': [TimeoutError()], 'release_lease_retry': [bad, bad]})
for name in tick:
    short = dict(tick); del short[name]
    results['ticks']['without ' + name] = run({'maintenance_tick': [short]})
for name, change in {'failed null': {'failed_deletes': None}, 'count negative': {'deleted_files': -1}, 'count bool': {'purged_summaries': True}, 'count text': {'expired_grants': '0'}, 'success 1': {'success': 1}, 'success false': {'success': False}, 'accounting null': {'accounting_failed': None}, 'accounting failed': {'accounting_failed': True}, 'has_more null': {'has_more': None}, 'has_more': {'has_more': True}, 'reconcile': {'reconcile_error': 'recovery_failed'}, 'failed 1': {'failed_deletes': 1}}.items():
    results['ticks'][name] = run({'maintenance_tick': [dict(tick, **change)]})
results['ticks']['array'] = run({'maintenance_tick': [[]]})
for name, change in {'other proof': {'proof_id': 'q'}, 'no proof': {'proof_id': None}, 'other digest': {'base_pdf_sha256': '0' * 64}, 'no file': {'base_file_id': ''}, 'file number': {'base_file_id': 7}, 'no version': {'object_version': ''}, 'success 1': {'success': 1}}.items():
    results['uploads'][name] = run({'upload': [dict(good_up, **change)]})
print(json.dumps(results))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 60000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    const r = JSON.parse(out);
    const head = ["maintenance_tick", "claim_lease", "fetch_lease_input"];
    assert.equal(r.good.counts.passed, 2, JSON.stringify(r.good));
    for (const [name, one] of Object.entries<any>(r.releases)) {
      const asks = name.startsWith("refused") ? 1 : 2;
      assert.deepEqual(one.calls, [...head, ...Array(asks).fill("release_lease_retry")], `release ${name}: no further claim`);
      assert.equal(one.counts.errors, 1, `release ${name}`);
    }
    for (const [name, one] of Object.entries<any>(r.ticks)) {
      assert.deepEqual(one.calls, ["maintenance_tick"], `maintenance ${name}: no claim`);
      assert.equal(one.counts.maintenance_ran, 0, `maintenance ${name}: not ready`);
      // A full page only waits for the next run.
      assert.equal(one.counts.errors, name === "has_more" ? 0 : 1, `maintenance ${name}`);
    }
    for (const [name, one] of Object.entries<any>(r.uploads)) {
      assert.deepEqual(one.calls, [...head, "upload"], `upload ${name}: no submit, no release, no further claim`);
      assert.deepEqual([one.counts.errors, one.counts.passed], [1, 0], `upload ${name}`);
    }
  },

  async parser_deadline() {
    // A parser that finishes, but only after the end, is not accepted.
    const out = execFileSync(PY_BIN, ["-c", `
import json, os
import brand_proof_verifier as m
class Clock:
    now = 0.0
    def monotonic(self): return self.now
    def sleep(self, s): self.now += s
clock = Clock(); m.time = clock
os.environ.pop('BRAND_PROOF_REQUIRE_NET_ISOLATE', None)
m._parser_isolation_problem = lambda **k: None
m.sys.platform = 'win32'
made = []
class Late:
    returncode = 0
    def __init__(self, cmd, **kw):
        with open(cmd[cmd.index('--out') + 1], 'w') as fh: json.dump({'ok': True}, fh)
        clock.now = 3.0
        made.append(self)
    def poll(self): return 0
    def wait(self, timeout=None): return 0
    def terminate(self): pass
    def kill(self): pass
m.subprocess.Popen = Late
print(json.dumps({'result': m.run_isolated_verification({}, timeout_s=1), 'made': len(made)}))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 30000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    assert.deepEqual(JSON.parse(out), { result: { ok: false, error_kind: "infrastructure", reason_code: "timeout" }, made: 1 });
  },

  async transport_process() {
    // Every call runs in a process of its own that is gone when the caller gets control back.
    const out = execFileSync(PY_BIN, ["-c", `
import json, os, select, socket, subprocess, sys, threading, time, urllib.error, urllib.request
import brand_proof_verifier as m
os.environ['NO_PROXY'] = '127.0.0.1'
os.environ['BRAND_PROOF_CLEANUP_KEY'] = 'k' * 40
os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN'] = 'MARKER-REQUEST-TOKEN'
made = []
class Recorded(subprocess.Popen):
    def __init__(self, cmd, **kw):
        super().__init__(cmd, **kw); made.append((cmd, kw, self))
m.subprocess.Popen = Recorded
results = {}

def serve(handler):
    server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(4)
    def loop():
        while True:
            try: conn, _ = server.accept()
            except OSError: return
            try: handler(conn)
            except OSError: pass
            finally: conn.close()
    threading.Thread(target=loop, daemon=True).start()
    return server, 'http://127.0.0.1:%d' % server.getsockname()[1]

def read_request(conn):
    data = b''
    while b'\\r\\n\\r\\n' not in data: data += conn.recv(65536)
    head, _, body = data.partition(b'\\r\\n\\r\\n')
    lines = head.decode().split('\\r\\n')
    headers = {l.split(':', 1)[0].lower(): l.split(':', 1)[1].strip() for l in lines[1:]}
    while len(body) < int(headers.get('content-length', 0)): body += conn.recv(65536)
    return lines[0], headers, body

def reply(conn, body, status='200 OK', extra=''):
    conn.sendall(('HTTP/1.1 %s\\r\\n%sContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n' % (status, extra, len(body))).encode() + body)

# A reply that trickles past the end: the caller times out, and the other side sees the connection die.
seen = {'closed': None, 'finished': False}
def trickle(conn):
    read_request(conn)
    began = time.monotonic()
    try:
        for byte in b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\n{}':
            conn.sendall(bytes([byte]))
            if select.select([conn], [], [], 0.1)[0] and conn.recv(1) == b'': raise ConnectionResetError
        seen['finished'] = True
    except OSError:
        seen['closed'] = time.monotonic() - began
server, url = serve(trickle)
began = time.monotonic()
try:
    m._post_worker_json(url, 'MARKER-TOKEN', {'action': 'claim_lease', 'pad': 'MARKER-PAYLOAD'}, timeout_s=1.5)
    results['slow'] = 'returned'
except TimeoutError:
    results['slow'] = 'timeout'
results['slow_seconds'] = time.monotonic() - began
results['slow_reaped'] = [p.poll() is not None for _, _, p in made]
time.sleep(1.0)
results['slow_closed'] = seen['closed'] is not None and not seen['finished']
server.close()

# The cleanup marker reaches the route and is not carried over a redirect.
hops = []
def redirect(conn):
    line, headers, body = read_request(conn)
    hops.append({'lane': 'x-brand-proof-lane' in headers, 'auth': headers.get('authorization'), 'body': body.decode()})
    if len(hops) == 1: reply(conn, b'', '302 Found', 'Location: /again\\r\\n')
    else: reply(conn, b'{"success": true}')
server, url = serve(redirect)
results['redirect'] = m._post_worker_json(url, 'MARKER-TOKEN', {'action': 'maintenance_tick'}, timeout_s=15)
results['hops'] = hops
server.close()

pdf = b'%PDF-1.5 dummy'
def answers(conn):
    line, headers, body = read_request(conn)
    if 'upload_base_letter' == headers.get('x-proof-action'): reply(conn, b' ' * 70000)
    elif b'refuse' in body: reply(conn, b'{}', '409 Conflict')
    elif b'large' in body: reply(conn, b'x' * (m.MAX_PDF_BYTES + 100))
    else: reply(conn, pdf, extra='X-Proof-Sha256: %s\\r\\n' % m.sha256_hex(pdf))
server, url = serve(answers)
try:
    m._upload_worker_binary(url, 't', 'p', 'l', b'%PDF-1.5' * 100000, 'r', timeout_s=15); results['upload_cap'] = 'returned'
except RuntimeError as err:
    results['upload_cap'] = str(err)
try:
    m._post_worker_json(url, 't', {'action': 'refuse'}, timeout_s=15); results['refused'] = 'returned'
except urllib.error.HTTPError as err:
    results['refused'] = err.code
results['binary'] = m._fetch_worker_binary(url, 't', 'p', 'l', 'certificate', m.sha256_hex(pdf), timeout_s=15) == pdf
try:
    m._fetch_worker_binary(url, 't', 'large', 'l', 'certificate', '', timeout_s=20); results['binary_cap'] = 'returned'
except RuntimeError as err:
    results['binary_cap'] = str(err)
server.close()

# Any child, not only a transport, is stopped and reaped at its end.
first = len(made)
began = time.monotonic()
try:
    m._supervise([sys.executable, '-c', 'import time; time.sleep(30)'], end=time.monotonic() + 0.5, hard_end=time.monotonic() + 2.5)
    results['hung'] = 'returned'
except TimeoutError:
    results['hung'] = 'timeout'
results['hung_seconds'] = time.monotonic() - began
results['all_reaped'] = all(p.poll() is not None for _, _, p in made)
results['leaks'] = [word for cmd, kw, _ in made[:first] for word in ('MARKER', 'k' * 40) if word in ' '.join(cmd) + json.dumps(kw.get('env') or dict(os.environ))]
results['windowless'] = all(kw.get('creationflags') == (subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0) for _, kw, _ in made)

# What starting a process adds to one call.
server, url = serve(lambda conn: (read_request(conn), reply(conn, b'{}')))
began = time.monotonic()
for _ in range(10): m._post_worker_json(url, 't', {'action': 'claim_lease'}, timeout_s=15)
results['call_seconds'] = (time.monotonic() - began) / 10
server.close()
print(json.dumps(results))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 120000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    const r = JSON.parse(out);
    assert.equal(r.slow, "timeout");
    assert.ok(r.slow_seconds < 3, `bounded: ${r.slow_seconds}`);
    assert.deepEqual(r.slow_reaped, [true], "the caller gets control back only after the child is gone");
    assert.equal(r.slow_closed, true, "nothing is left that could complete the call later");
    assert.deepEqual(r.redirect, { success: true });
    assert.deepEqual(r.hops.map((h: any) => h.lane), [true, false], "the marker is not forwarded");
    assert.equal(r.hops[0].auth, "Bearer MARKER-TOKEN");
    assert.equal(r.upload_cap, "worker_response_too_large");
    assert.equal(r.refused, 409);
    assert.equal(r.binary, true);
    assert.equal(r.binary_cap, "binary_too_large");
    assert.equal(r.hung, "timeout");
    assert.ok(r.hung_seconds < 3, `bounded: ${r.hung_seconds}`);
    assert.equal(r.all_reaped, true);
    assert.deepEqual(r.leaks, [], "no identity or payload in arguments or environment");
    assert.equal(r.windowless, true);
    console.log(`  measured: one call with its own process takes ${r.call_seconds.toFixed(3)} s on this machine`);
  },

  async supervisor_shutdown() {
    // The supervisor's two instants: nothing is sent late, every pipe is closed, and a shutdown it cannot confirm ends
    // the run.
    const out = execFileSync(PY_BIN, ["-c", `
import io, json, os, subprocess, sys, threading, time
import brand_proof_verifier as m
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
tick = ${PY_TICK_OK}
real_popen, real_thread, real_time = m.subprocess.Popen, m.threading.Thread, m.time
class Clock:
    now = 0.0
    def monotonic(self): return self.now
    def sleep(self, s): self.now += s
results = {}

def late_launch(end, hard_end, returns_at):
    clock, writes, made = Clock(), [], []
    class Sink(io.BytesIO):
        def write(self, data):
            writes.append((clock.now, len(data))); return super().write(data)
    class Lost:
        def __init__(self, *a, **k):
            self.stdin, self.stdout = Sink(), io.BytesIO(); clock.now = returns_at; made.append(self)
        def poll(self): return None
        def terminate(self): pass
        def kill(self): pass
        def wait(self, timeout):
            clock.now += timeout; raise subprocess.TimeoutExpired('offline', timeout)
    m.time, m.subprocess.Popen = clock, Lost
    try:
        m._supervise(['fake'], end=end, hard_end=hard_end, send=b'abc', cap=8); name = 'returned'
    except BaseException as err:
        name = type(err).__name__
    finally:
        m.time, m.subprocess.Popen = real_time, real_popen
    return {'error': name, 'writes': writes, 'closed': [made[0].stdin.closed, made[0].stdout.closed], 'now': clock.now}
results['late'] = late_launch(29, 30, 31.0)
results['late_short'] = late_launch(1, 2, 3.0)

# A whole worker run over the same late launch: no second claim, no release.
def cycle(script, verify=None, token=None):
    calls = []
    def post(url, oidc, payload, timeout_s=30, **k):
        action = payload['action']; calls.append(action)
        item = script.get(action)
        if callable(item): return item()
        if action == 'maintenance_tick': return tick
        if action == 'claim_lease':
            return {'success': True, 'leased': calls.count(action) == 1, 'lease': {'proof_id': 'p', 'lease_token': 'l', 'stage': 'certificate_check'}}
        if action == 'fetch_lease_input': return {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c', **V1, 'letter_template': V1}
        if action == 'release_lease_retry': return {'success': True, 'proof_id': 'p', 'retry_count': 1, 'exhausted': False}
        return {'success': True, 'proof_id': 'p', 'operation_id': 'op', 'stage': 'certificate_check', 'outcome': 'unverified', 'replayed': False}
    saved = (m._post_worker_json, m._fetch_github_oidc_token, m._parser_isolation_problem, m.run_isolated_verification, m._fetch_worker_binary)
    m._post_worker_json = post
    m._fetch_github_oidc_token = token or (lambda *a, **k: 'offline')
    m._parser_isolation_problem = lambda **k: None
    m._fetch_worker_binary = lambda *a, **k: b'%PDF-1.5'
    m.run_isolated_verification = verify or (lambda req, timeout_s=30, **k: {'ok': False, 'error_kind': 'document', 'reason_code': 'certificate_invalid'})
    try:
        counts = m.run_worker_cycle('offline', 'offline', 2)
    finally:
        (m._post_worker_json, m._fetch_github_oidc_token, m._parser_isolation_problem, m.run_isolated_verification, m._fetch_worker_binary) = saved
    return {'calls': calls, 'counts': counts}

clock = Clock()
class Lost:
    def __init__(self, *a, **k):
        self.stdin, self.stdout = io.BytesIO(), io.BytesIO(); clock.now = 31.0
    def poll(self): return None
    def terminate(self): pass
    def kill(self): pass
    def wait(self, timeout):
        clock.now += timeout; raise subprocess.TimeoutExpired('offline', timeout)
m.time, m.subprocess.Popen = clock, Lost
results['run_late'] = cycle({'fetch_lease_input': lambda: m._supervise(['fake'], end=29, hard_end=30, send=b'abc', cap=8)})
results['run_late']['now'] = clock.now
m.time, m.subprocess.Popen = real_time, real_popen

def unconfirmed(*a, **k): raise m.ShutdownUnconfirmed('child_shutdown')
for name in ('maintenance_tick', 'claim_lease', 'fetch_lease_input', 'submit_lease_result'):
    results['run_' + name] = cycle({name: unconfirmed})
results['run_identity'] = cycle({}, token=unconfirmed)
results['run_parser'] = cycle({}, verify=unconfirmed)
def timed_out(): raise TimeoutError()
results['run_release'] = cycle({'fetch_lease_input': timed_out, 'release_lease_retry': unconfirmed})

# Real pipes and local children only.
def real(code, send, cap, seconds):
    made = []
    class Recorded(real_popen):
        def __init__(self, cmd, **kw):
            super().__init__(cmd, **kw); made.append(self)
    m.subprocess.Popen = Recorded
    end = time.monotonic() + seconds
    try:
        rc, raw = m._supervise([sys.executable, '-I', '-S', '-c', code], end=end, hard_end=end + 1, send=send, cap=cap)
        out = {'error': None, 'code': rc, 'size': len(raw), 'same': raw == send}
    except BaseException as err:
        out = {'error': type(err).__name__}
    finally:
        m.subprocess.Popen = real_popen
    out['reaped'] = made[0].poll() is not None
    out['closed'] = [made[0].stdin.closed, made[0].stdout.closed]
    return out
results['echo'] = real('import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())', b'x' * 65536, 65536, 20)
results['unread'] = real('import time; time.sleep(20)', b'x' * 131072, 1024, 0.6)

# Injected pipe and thread failures on doubles.
class Done:
    returncode = 0
    def __init__(self, stdin, stdout): self.stdin, self.stdout = stdin, stdout
    def poll(self): return 0
    def wait(self, timeout=None): return 0
    def terminate(self): pass
    def kill(self): pass
class BadWrite(io.BytesIO):
    def write(self, data): raise OSError('write')
class BadRead(io.BytesIO):
    def read1(self, n=-1): raise OSError('read')
gate = threading.Event()
class Stuck(io.BytesIO):
    def write(self, data):
        gate.wait(20); return len(data)
def injected(stdin, stdout, thread=None):
    m.subprocess.Popen = lambda *a, **k: Done(stdin, stdout)
    if thread: m.threading.Thread = thread
    end = time.monotonic() + 0.3
    try:
        m._supervise(['fake'], end=end, hard_end=end + 0.3, send=b'abc', cap=8); name = 'returned'
    except BaseException as err:
        name = type(err).__name__
    finally:
        m.subprocess.Popen, m.threading.Thread = real_popen, real_thread
    return {'error': name, 'closed': [stdin.closed, stdout.closed]}
results['bad_write'] = injected(BadWrite(), io.BytesIO(b'late'))
results['bad_read'] = injected(io.BytesIO(), BadRead(b'late'))
started = []
class SecondFails(real_thread):
    def start(self):
        started.append(self)
        if len(started) == 2: raise RuntimeError('no_thread')
        super().start()
results['second_thread'] = injected(io.BytesIO(), io.BytesIO(b'late'), SecondFails)
results['stuck'] = injected(Stuck(), io.BytesIO())
gate.set()
print(json.dumps(results))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 90000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    const r = JSON.parse(out);
    // A launch that returns after the work end gets no request; a child that will not stop is reported.
    for (const name of ["late", "late_short"]) {
      assert.deepEqual([r[name].writes, r[name].error, r[name].closed], [[], "ShutdownUnconfirmed", [true, true]], `${name}: ${JSON.stringify(r[name])}`);
    }
    assert.equal(r.late.now, 31, "nothing is waited for past the hard end");
    const { calls, counts, now } = r.run_late;
    assert.deepEqual(calls, ["maintenance_tick", "claim_lease", "fetch_lease_input"], "no release and no second claim");
    assert.deepEqual([counts.errors > 0, counts.passed, counts.unverified, now], [true, 0, 0, 31]);
    const paths: Record<string, string[]> = {
      identity: [], maintenance_tick: ["maintenance_tick"], claim_lease: ["maintenance_tick", "claim_lease"],
      fetch_lease_input: ["maintenance_tick", "claim_lease", "fetch_lease_input"],
      parser: ["maintenance_tick", "claim_lease", "fetch_lease_input"],
      submit_lease_result: ["maintenance_tick", "claim_lease", "fetch_lease_input", "submit_lease_result"],
      release: ["maintenance_tick", "claim_lease", "fetch_lease_input", "release_lease_retry"],
    };
    for (const [name, expected] of Object.entries(paths)) {
      const one = r[`run_${name}`];
      assert.deepEqual(one.calls, expected, `${name}: nothing after an unconfirmed shutdown`);
      // A release follows a failure that was already counted.
      assert.deepEqual([one.counts.errors, one.counts.passed, one.counts.unverified], [name === "release" ? 2 : 1, 0, 0], name);
    }
    assert.deepEqual([r.echo.error, r.echo.code, r.echo.size, r.echo.same, r.echo.reaped], [null, 0, 65536, true, true], JSON.stringify(r.echo));
    assert.deepEqual([r.unread.error, r.unread.reaped, r.unread.closed], ["TimeoutError", true, [true, true]], JSON.stringify(r.unread));
    for (const name of ["bad_write", "bad_read", "second_thread"]) {
      assert.ok(r[name].error !== "returned", `${name}: no output is accepted`);
      assert.deepEqual(r[name].closed, [true, true], `${name}: both pipes closed`);
    }
    assert.equal(r.stuck.error, "ShutdownUnconfirmed", "a pipe thread still alive at the hard end is not a finished call");
  },

  async return_times() {
    // One pair of times, in the signed statement, the PDF, the screens, the status and the download.
    assert.deepEqual(schedule.returnWindow({ upload_deadline_at: "2026-12-31 03:00:00" }),
      { hard_deadline_at: "2026-12-31 03:00:00", target_at: "2026-12-30 21:00:00" });
    assert.equal(schedule.returnWindow({ upload_deadline_at: "2026-12-31 03:00:00", challenge_expires_at: "2026-12-31 01:00:00" }).hard_deadline_at,
      "2026-12-31 01:00:00", "a challenge that ends sooner is the hard end");
    const sentence = "Tanda tangani dengan akun pribadi VIDA dan langsung unggah berkas asli. Usahakan sebelum 31 Desember pukul 04.00 WIB. Batas akhir 31 Desember pukul 10.00 WIB.";
    const payload = {
      purpose: "badge", grant_type: "owner", policy_version: "bp-vida-personal-name-v1", revision_id: "bp_t", account_ref: "u", account_identity: "Budi Sintetis",
      publication_id: "pub_1", franchise_id: "fr_1", slug: "kopi-sintetis", public_contacts: ["08111111111"], nonce: "a".repeat(64),
      deadline_at: "2026-12-31 03:00:00", target_at: "2026-12-30 21:00:00",
    };
    const made = execFileSync(PY_BIN, ["-c", "import base64,json,sys,brand_proof_verifier as v;print(base64.b64encode(v.generate_authorization_letter_pdf(json.load(sys.stdin))['pdf_bytes']).decode())"], {
      cwd: path.resolve(__dirname, "..", ".github", "scripts"), input: JSON.stringify(payload), timeout: 60000, windowsHide: true, encoding: "utf8",
      env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.ok(pdfText(Buffer.from(made.trim(), "base64")).includes(sentence), "the PDF of the 10.00 WIB deadline");
    const { renderProfile } = await import("./lib/render-profile.mjs" as string);
    const html = await renderProfile({ roles: ["franchisor"] }, { search: "?tab=listing", data: {
      owned_franchises: [{ id: "fr_1", slug: "kopi-sintetis", brand_name: "Kopi Sintetis", publication_id: "pub_1" }], brand_proof_auto_enabled: true,
      brand_proofs: [{ id: "bp_x", purpose: "badge", franchise_id: "fr_1", target_slug: "kopi-sintetis", state: "awaiting_signature", evidence_mode: "personal_name_match_v1",
        upload_deadline_at: "2026-12-31 03:00:00", hard_deadline_at: "2026-12-31 03:00:00", target_at: "2026-12-30 21:00:00" }],
    } });
    assert.ok(html.includes(sentence), "the rendered profile of the 10.00 WIB deadline");

    // Through the shipped route: the same two times everywhere.
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const input = (await fetchInput(w, lease)).json;
    const row = proofRow(w, proofId);
    const times = schedule.returnWindow(row);
    assert.equal(input.letter_template.target_at, times.target_at);
    const cert = await certificateResult(w, lease, { input });
    const own = `Usahakan sebelum ${wib(times.target_at)}. Batas akhir ${wib(times.hard_deadline_at)}.`;
    assert.ok(pdfText(cert.base).includes(own), "the generated letter");
    assert.equal((await w.worker(cert.body)).status, 200);
    const status = await get(w, "user_owner", `proof_id=${proofId}`);
    const item = status.json.items.find((i: any) => i.id === proofId);
    assert.deepEqual([item.hard_deadline_at, item.target_at], [times.hard_deadline_at, times.target_at], "status and history");
    const loaded = await req("../functions/_profile-read-model.js").loadProfileData(w.db, actorFor("user_owner"), { env: w.env });
    const shown = loaded.brand_proofs.find((p: any) => p.id === proofId);
    assert.deepEqual([shown.hard_deadline_at, shown.target_at, shown.challenge_expires_at], [times.hard_deadline_at, times.target_at, undefined], "profile");
    const download = await get(w, "user_owner", `action=letter&proof_id=${proofId}`);
    assert.ok(pdfText(download.bytes).includes(own), "download");
    // A target that is present must be the one the server computes: nothing replaces a bad one.
    const refusals = execFileSync(PY_BIN, ["-c", `
import json, sys, brand_proof_verifier as v
out = []
given = json.load(open(sys.argv[1]))
for target in (None, 0, True, [], {}, 'soon', '', '   ', '2026-12-30', '2026-12-30 20:00:00', '2026-12-31 21:00:00'):
    try:
        v.generate_authorization_letter_pdf(dict(given, target_at=target))
        out.append('accepted')
    except v.ProofError as error:
        out.append(error.code)
# Six hours before this end is exactly midnight: the date alone names the right instant and is still refused.
midnight = dict(given, deadline_at='2026-12-31 06:00:00')
for target in ('2026-12-31', '2026-12-31 00:00:00'):
    try:
        v.generate_authorization_letter_pdf(dict(midnight, target_at=target))
        out.append('accepted')
    except v.ProofError as error:
        out.append(error.code)
del given['target_at']
out.append('made' if v.generate_authorization_letter_pdf(given)['pdf_bytes'] else 'empty')
print(json.dumps(out))
`, ...payloadFile(payload)], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 60000, windowsHide: true, encoding: "utf8",
      env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    assert.deepEqual(JSON.parse(refusals), [...Array(12).fill("letter_template_unsupported"), "accepted", "made"],
      "only the full computed time is taken, and an omitted target still is");
    assert.equal(core.REASON_USER_MESSAGES.letter_revocation_stale, core.REASON_USER_MESSAGES.return_window_closed, "stale evidence asks for a new start");
    w.run("UPDATE brand_proofs SET challenge_expires_at = ? WHERE id = ?", PAST, proofId);
    assert.equal((await get(w, "user_owner", `action=letter&proof_id=${proofId}`)).json.error, "UPLOAD_DEADLINE_EXPIRED", "an ended challenge is the hard end");
  },

  async lost_run() {
    // Review 14, slice 1: one run may be missed at any time before a hard end, not only the next one.
    const at = (time: string) => new Date(`2026-12-31T${time}Z`);
    const row = (id: string, state: string, hard: string, extra: object = {}) => ({
      id, state, upload_deadline_at: hard.length > 8 ? hard : `2026-12-31 ${hard}`, challenge_expires_at: null,
      next_eligible_at: null, lease_expires_at: null, infra_retry_count: 0, ...extra,
    });
    const missed = (rows: object[], now = "00:00:00") => [...schedule.unfinished(rows, at(now))].sort();

    // A quiet interval does not spend the allowance: 22 letters and one more all fall due in the same six hours.
    const prior = Array.from({ length: 22 }, (_, i) => ({
      id: String(i), state: "started", upload_deadline_at: i < 20 ? "2026-12-31 23:59:00" : "2027-01-01 00:00:00",
    }));
    assert.equal(schedule.canBook(prior, at("00:01:00")), false, "the 23rd check");
    const returned = [...prior, { id: "proposal", upload_deadline_at: "2027-01-01 00:01:00" }]
      .map((r) => ({ ...r, state: "letter_check", next_eligible_at: "2026-12-31 17:58:00" }));
    assert.equal(schedule.unfinished(returned, at("17:58:00")).size, 1);

    // Half an hour in hand is not enough: with the 00:19 run lost, two retried letters go before the certificate.
    const retried = { next_eligible_at: "2026-12-31 00:40:00" };
    assert.deepEqual(missed([
      row("c", "certificate_check", "01:30:00"), row("r1", "letter_check", "23:00:00", retried), row("r2", "letter_check", "23:00:00", retried),
    ]), ["c"]);

    // Equal ends are claimed by the time each fell due, then by ID, as claimAttempt does.
    const due = (id: string, time: string) => row(id, "letter_check", "00:55:00", { next_eligible_at: `2026-12-31 ${time}` });
    assert.deepEqual(missed([due("a", "00:05:00"), due("b", "00:01:00"), due("c", "00:02:00")], "00:10:00"), ["a"]);

    // A leased check comes back only after a later run has recovered it, and then the backoff. That run may be lost too.
    const lease = (expiry: string) => ({ lease_expires_at: expiry, next_eligible_at: expiry });
    assert.deepEqual(missed([row("a", "letter_check", "01:55:00", lease("2026-12-31 00:40:00"))]), []);
    assert.deepEqual(missed([row("a", "letter_check", "01:54:00", lease("2026-12-31 00:40:00"))]), ["a"], "a delayed recovery");
    // A run whose maintenance recovers two leases has a full page and claims nothing.
    const crashed = lease("2026-12-30 23:00:00");
    const dueNow = row("d", "letter_check", "00:55:00");
    assert.deepEqual(missed([row("x", "letter_check", "23:00:00", crashed), dueNow]), []);
    assert.deepEqual(missed([row("x", "letter_check", "23:00:00", crashed), row("y", "letter_check", "23:00:00", crashed), dueNow]), ["d"], "full maintenance");

    // A separate reading of the claim rule, in minutes, with one run lost: every plan that is booked survives it.
    type Item = { id: string; hard: number; letter: boolean; due: number; lease: number };
    const minutes = (stored: string) => Date.parse(`${stored.replace(" ", "T")}Z`) / 60000;
    const stored = (m: number) => new Date(m * 60000).toISOString().replace("T", " ").slice(0, 19);
    const firstRun = (m: number) => { let t = m + 1; while (t % 30 !== 19) t += 1; return t; };
    const finishes = (rows: any[], now: number, lost: number) => {
      let items: Item[] = rows.map((r) => {
        const hard = minutes(r.upload_deadline_at);
        const leased = r.lease_expires_at ? minutes(r.lease_expires_at) : 0;
        return {
          id: r.id, hard, lease: leased, letter: r.state === "letter_check" || r.state === "awaiting_signature",
          due: r.state === "awaiting_signature" ? Math.max(now, hard - 360) : (r.next_eligible_at ? minutes(r.next_eligible_at) : now),
        };
      });
      for (let run = firstRun(now); items.length; run += 30) {
        if (items.some((item) => run + 5 >= item.hard)) return false;
        if (run === lost) continue;
        const expired = items.filter((item) => item.lease && item.lease < run).sort((a, b) => a.lease - b.lease || (a.id < b.id ? -1 : 1)).slice(0, 2);
        for (const item of expired) Object.assign(item, { lease: 0, due: run + 5 + 15 });
        if (expired.length === 2) continue;
        const taken = items.filter((item) => !item.lease && item.due <= run)
          .sort((a, b) => Number(b.letter) - Number(a.letter) || a.hard - b.hard || a.due - b.due || (a.id < b.id ? -1 : 1)).slice(0, 2);
        items = items.filter((item) => !taken.includes(item)).concat(
          taken.filter((item) => !item.letter).map((item) => ({ ...item, letter: true, due: Math.max(run + 5, item.hard - 360) })));
      }
      return true;
    };
    let seed = 20261231;
    const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    let booked = 0;
    let paused = 0;
    for (let trial = 0; trial < 600; trial += 1) {
      const now = minutes("2026-12-31 00:00:00") + random(1440);
      let leases = 0;
      const rows = Array.from({ length: 1 + random(34) }, (_, i) => {
        const state = ["started", "certificate_check", "awaiting_signature", "letter_check"][random(4)];
        const item: any = { id: `q${i}`, state, upload_deadline_at: stored(now + 200 + random(1240)), lease_expires_at: null, next_eligible_at: null };
        if (state.endsWith("_check")) item.next_eligible_at = stored(now - 60 + random(100));
        if (state.endsWith("_check") && leases < 3 && !random(6)) {
          leases += 1;
          item.lease_expires_at = item.next_eligible_at = stored(now - 40 + random(42));
        }
        return item;
      });
      if (!schedule.canBook(rows, new Date(now * 60000))) { paused += 1; continue; }
      booked += 1;
      const all = [...rows, { id: "~new", state: "started", upload_deadline_at: stored(now + 1440), lease_expires_at: null, next_eligible_at: null }];
      for (let lost = firstRun(now); lost < now + 1470; lost += 30) {
        assert.ok(finishes(all, now, lost), `trial ${trial}: a booked plan misses with the ${stored(lost)} run lost: ${JSON.stringify(rows)}`);
      }
    }
    assert.ok(booked > 100 && paused > 30, `both answers must occur: ${booked} booked, ${paused} paused`);
  },

  async return_plan() {
    // The planner alone, on fixed clocks. Runs are at :19 and :49; one of them may always be missed.
    const at = (time: string, day = "2026-12-31") => new Date(`${day}T${time}Z`);
    const row = (id: string, state: string, hard: string, extra: object = {}) => ({
      id, state, upload_deadline_at: hard.length > 8 ? hard : `2026-12-31 ${hard}`, challenge_expires_at: null,
      next_eligible_at: null, lease_expires_at: null, infra_retry_count: 0, ...extra,
    });
    const nine55 = row("a", "awaiting_signature", "03:00:00");
    const kind = (proof: any, now: Date) => schedule.planUpload([proof], proof, now).kind;
    assert.equal(kind(nine55, at("02:55:00")), "closed", "09.55 WIB with an end at 10.00 WIB");
    assert.deepEqual(schedule.planUpload([nine55], nine55, at("22:00:00", "2026-12-30")),
      { kind: "accept", eligibleAt: "2026-12-30 22:00:00" }, "05.00 WIB, after the target");
    assert.equal(kind(row("a", "awaiting_signature", "02:40:00"), at("02:00:00")), "closed", "only the next run would do: it may be missed");
    assert.equal(kind(row("a", "awaiting_signature", "02:55:00"), at("02:00:00")), "accept");

    const returns = (hard: string, n = 20) => Array.from({ length: n }, (_, i) => row(`r${String(i).padStart(2, "0")}`, "letter_check", hard));
    assert.equal(schedule.unfinished(returns("05:25:00"), at("00:00:00")).size, 0, "twenty returns take ten runs");
    assert.equal(schedule.unfinished(returns("05:00:00"), at("00:00:00")).size, 2, "nine runs take eighteen");

    const retry = { next_eligible_at: "2026-12-31 00:55:00" };
    const running = { lease_expires_at: "2026-12-31 00:40:00", next_eligible_at: "2026-12-31 00:40:00" };
    assert.equal(schedule.unfinished([row("a", "letter_check", "01:20:00")], at("00:00:00")).size, 0);
    assert.equal(schedule.unfinished([row("a", "letter_check", "01:20:00", retry)], at("00:00:00")).size, 1, "the 900 s backoff");
    assert.equal(schedule.unfinished([row("a", "letter_check", "01:20:00", running)], at("00:00:00")).size, 1, "a running lease and its backoff");
    assert.equal(schedule.unfinished([row("a", "certificate_check", "01:20:00")], at("00:00:00")).size, 1, "a certificate needs a later return run too");

    // Two positions a run: a check left by a skipped second claim is still to be done, and is counted.
    assert.equal(schedule.unfinished(returns("00:55:00", 2), at("00:00:00")).size, 0);
    assert.equal(schedule.unfinished(returns("00:55:00", 3), at("00:00:00")).size, 1);

    assert.equal(schedule.unfinished([row("a", "letter_check", "00:30:00")], at("23:40:00", "2026-12-30")).size, 0, "over midnight");
    assert.equal(schedule.unfinished([row("a", "letter_check", "00:20:00")], at("23:40:00", "2026-12-30")).size, 1);

    assert.equal(schedule.canBook(returns("23:00:00", 39), at("00:00:00")), true);
    assert.equal(schedule.canBook(returns("23:00:00", 40), at("00:00:00")), false, "above forty with the proposal");
    // Unsigned letters wait for the target, so the six hours after it hold about twenty of them.
    const unsigned = (n: number) => returns("23:00:00", n).map((r) => ({ ...r, state: "awaiting_signature" }));
    assert.equal(schedule.canBook(unsigned(19), at("00:00:00")), true);
    assert.equal(schedule.canBook(unsigned(30), at("00:00:00")), false, "the plan pauses before forty when the returns cannot fit");
    assert.equal(schedule.canBook([row("a", "started", "00:10:00")], at("00:00:00")), true, "nothing can still be sent for it");
    assert.equal(schedule.canBook([row("a", "letter_check", "00:10:00")], at("00:00:00")), false, "work that was taken and cannot finish pauses intake");

    // Review 15: a letter returned before its target takes its reserved place when going now would push another out.
    const dawn = at("00:00:00");
    const due = { next_eligible_at: "2026-12-31 00:00:00" };
    const cert = row("c", "certificate_check", "01:25:00", due);
    const signed = row("b", "awaiting_signature", "23:00:00");
    const first = row("a", "letter_check", "23:00:00", due);
    assert.equal(schedule.unfinished([cert, first, signed], dawn).size, 0);
    assert.deepEqual(schedule.planUpload([cert, first, signed], signed, dawn), { kind: "accept", eligibleAt: "2026-12-31 17:00:00" });
    const queuedAt = (time: string) => [...schedule.unfinished(
      [cert, first, { ...signed, state: "letter_check", next_eligible_at: `2026-12-31 ${time}` }], dawn)];
    assert.deepEqual(["00:00:00", "00:49:00", "01:19:00", "17:00:00"].map(queuedAt), [["c"], ["c"], [], []]);
    assert.deepEqual(schedule.planUpload([signed], signed, dawn), { kind: "accept", eligibleAt: "2026-12-31 00:00:00" }, "nothing is in the way");
    // Its own place did not fit either: try again later, never closed while early.
    const crowd = returns("06:00:00", 30);
    const own = row("z", "awaiting_signature", "06:05:00");
    assert.equal(schedule.unfinished([...crowd, own], dawn).has("z"), true);
    assert.deepEqual(schedule.planUpload([...crowd, own], own, dawn), { kind: "busy" });
    // Another check that cannot finish anyway does not hold an early letter back.
    const gone = row("g", "letter_check", "00:10:00", due);
    assert.deepEqual(schedule.planUpload([gone, signed], signed, dawn), { kind: "accept", eligibleAt: "2026-12-31 00:00:00" });

    assert.equal(schedule.isReady(null, at("09:52:00")), false);
    assert.equal(schedule.isReady("2026-12-31 09:19:00", at("09:52:00")), true, "the 09.49 run is not yet five minutes late");
    assert.equal(schedule.isReady("2026-12-31 09:18:59", at("09:52:00")), false);
    assert.equal(schedule.isReady("2026-12-31 09:19:00", at("09:54:00")), true);
    assert.equal(schedule.isReady("2026-12-31 09:19:00", at("09:54:01")), false);
    assert.equal(schedule.planValidUntil(at("09:52:00")), "2026-12-31 09:54:00");
    assert.equal(schedule.planValidUntil(at("09:55:00")), "2026-12-31 10:19:00");
  },

  async intake_ready() {
    // Intake is open only while the worker has reported itself ready for every overdue run.
    const w = await makeWorld();
    w.run("UPDATE brand_proof_control SET last_ready_at = NULL");
    const refused = await startProof(w);
    assert.deepEqual([refused.status, refused.json.error], [503, "QUEUE_PAUSED"]);
    assert.deepEqual([proofCount(w), starts(w)], [0, 0]);
    assert.equal((await tick(w)).status, 200);
    assert.equal(ready(w), null, "maintenance alone, a full page included, is not readiness");
    await claimNone(w, "empty queue");
    assert.match(String(ready(w)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal((await startProof(w)).status, 201);
    w.run("UPDATE brand_proof_control SET last_ready_at = ?", core.addHoursIso(new Date(), -2));
    assert.deepEqual([(await secondStart(w)).status, proofCount(w), starts(w)], [503, 1, 1]);
  },

  async last_slot() {
    // Quota, queue and revision are booked together or not at all.
    const full = async (n: number) => {
      const w = await makeWorld();
      assert.equal((await secondStart(w)).status, 201);
      // Returns already handed in, so that the limit of forty decides and not the hours after the target.
      w.run("UPDATE brand_proofs SET state = 'letter_check', next_eligible_at = ?", PAST);
      const template = w.one("SELECT id FROM brand_proofs").id;
      w.run("UPDATE brand_proof_quota_buckets SET starts_used = 0 WHERE scope <> 'storage'");
      const add = filler(w, template);
      for (let i = 1; i < n; i += 1) add();
      return { w, add };
    };
    const mine = (w: World) => Number(w.one("SELECT COUNT(*) AS n FROM brand_proofs WHERE publication_id = 'pub_1'").n);

    const lost = await full(39);
    const took = beforeBatch(lost.w, /INSERT INTO brand_proofs/, () => lost.add());
    const res = await startProof(lost.w);
    assert.equal(took.fired, true);
    assert.deepEqual([res.status, res.json.error, mine(lost.w), starts(lost.w)], [503, "QUEUE_PAUSED", 0, 0], "the last place went to another");

    const moved = await full(10);
    beforeBatch(moved.w, /INSERT INTO brand_proofs/, () => moved.add());
    const again = await startProof(moved.w);
    assert.deepEqual([again.status, mine(moved.w), starts(moved.w)], [201, 1, 1], `planned again once: ${JSON.stringify(again.json)}`);

    const stale = await full(2);
    beforeBatch(stale.w, /INSERT INTO brand_proofs/, () => stale.w.run("UPDATE brand_proof_control SET last_ready_at = ?", PAST));
    const expired = await startProof(stale.w);
    assert.deepEqual([expired.status, expired.json.error, mine(stale.w), starts(stale.w)], [503, "QUEUE_PAUSED", 0, 0], "readiness ended before the commit");

    const race = await full(39);
    const both = await Promise.all([startProof(race.w), startProof(race.w, { user: "user_owner2", slug: "merek-impostor", reg: "IDM000999888" })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 503], JSON.stringify(both.map((r) => r.json)));
    assert.deepEqual([Number(race.w.one("SELECT COUNT(*) AS n FROM brand_proofs").n), starts(race.w)], [40, 1]);

    // Every change that can alter the plan moves the generation; other writes do not.
    const w = await makeWorld();
    const generation = () => Number(w.one("SELECT queue_generation AS n FROM brand_proof_control WHERE control_key = ?", SITE).n);
    const before = generation();
    const proofId = (await startProof(w)).json.proof.id as string;
    const booked = generation();
    assert.ok(booked > before, "a new check");
    w.run("UPDATE brand_proofs SET updated_at = ? WHERE id = ?", PAST, proofId);
    assert.equal(generation(), booked);
    await cancel(w, proofId);
    assert.ok(generation() > booked, "an ending");
  },

  async late_upload() {
    // After the target the queue is planned again before a file is taken.
    const soon = (w: World, proofId: string, minutes: number) => {
      const at = core.addHoursIso(new Date(), minutes / 60);
      w.run("UPDATE brand_proofs SET upload_deadline_at = ?, challenge_expires_at = CASE WHEN challenge_expires_at IS NULL THEN NULL ELSE ? END WHERE id = ?", at, at, proofId);
    };
    for (const stage of STAGES) {
      const w = await makeWorld();
      let proofId: string;
      let file: Uint8Array;
      if (stage === "certificate_check") {
        proofId = (await startProof(w)).json.proof.id;
        file = budiCert();
      } else {
        const made = await toCertificateLease(w);
        const cert = await certificateResult(w, made.lease);
        assert.equal((await w.worker(cert.body)).status, 200);
        proofId = made.proofId;
        file = signLetter(cert.base, "budi");
      }
      soon(w, proofId, 5);
      const action = stage === "certificate_check" ? "upload_certificate" : "upload_signed_letter";
      const res = await w.upload("user_owner", action, proofId, file);
      assert.deepEqual([res.status, res.json.error, res.json.message], [409, "RETURN_WINDOW_CLOSED",
        "Waktu pemeriksaan habis. Mulai lagi dan segera unggah surat baru setelah ditandatangani."], stage);
      assert.deepEqual([stateOf(w, proofId), proofRow(w, proofId).reason_code], ["unverified", "return_window_closed"], stage);
      assert.equal(w.rows("SELECT 1 FROM brand_proof_files WHERE proof_id = ? AND state IN ('reserved','stored','put_in_flight')", proofId).length, 0, stage);
      assert.equal(w.rows("SELECT 1 FROM brand_proof_challenges WHERE proof_id = ? AND expires_at > datetime('now')", proofId).length, 0, stage);
      await zeroBytes(w, proofId, stage);
      assert.equal((await startProof(w)).status, 201, `${stage}: a new one can be started at once`);
    }
    const w = await makeWorld();
    const proofId = (await startProof(w)).json.proof.id as string;
    soon(w, proofId, 180);
    const res = await w.upload("user_owner", "upload_certificate", proofId, budiCert());
    assert.deepEqual([res.status, res.json.message], [202, "Sertifikat sedang diperiksa. Batas target sudah lewat."]);

    // On the page: the warning before the upload, then the server's sentence.
    const v = await makeWorld();
    const made = await toCertificateLease(v);
    const cert = await certificateResult(v, made.lease);
    assert.equal((await v.worker(cert.body)).status, 200);
    soon(v, made.proofId, 5);
    const page = await openProfile(v, "user_owner", "?listing=fr_1");
    assert.match(page.html(), /Batas akhir [^.]+\.\d\d WIB\. Batas target sudah lewat, unggah sekarang\./);
    const file = { name: "signed.pdf", bytes: signLetter(cert.base, "budi") };
    page.form.fields.signed_letter_pdf.files = [file];
    page.form.fields.signed_letter_pdf.value = file.name;
    assert.equal(await page.submit(), true);
    assert.equal(page.form.fields.status.textContent, "Waktu pemeriksaan habis. Mulai lagi dan segera unggah surat baru setelah ditandatangani.");
  },

  async crossing_upload() {
    // Review 14, B: a run passes while the file is being stored. The plan that counts is the one that is committed.
    await withClock(async (set, Real) => {
    const T = runAfter(10000);
    const stored = (ms: number) => new Real(ms).toISOString().replace("T", " ").slice(0, 19);
    const ends = (w: World, proofId: string, ms: number) => w.run(
      "UPDATE brand_proofs SET upload_deadline_at = ?, challenge_expires_at = CASE WHEN challenge_expires_at IS NULL THEN NULL ELSE ? END WHERE id = ?",
      stored(ms), stored(ms), proofId);
    // A proof waiting for the file of this stage.
    const waiting = async (stage: Stage) => {
      const w = await makeWorld();
      if (stage === "certificate_check") {
        const proofId = (await startProof(w)).json.proof.id as string;
        return { w, proofId, file: budiCert(), action: "upload_certificate", from: "started", minutes: 66 };
      }
      const made = await toCertificateLease(w);
      const cert = await certificateResult(w, made.lease);
      assert.equal((await w.worker(cert.body)).status, 200);
      return { w, proofId: made.proofId, file: signLetter(cert.base, "budi"), action: "upload_signed_letter", from: "awaiting_signature", minutes: 36 };
    };
    type Waiting = Awaited<ReturnType<typeof waiting>>;
    const send = (s: Waiting) => s.w.upload("user_owner", s.action, s.proofId, s.file);
    const files = (s: Waiting) => s.w.rows("SELECT state FROM brand_proof_files WHERE proof_id = ? AND role <> 'base_letter' AND role = ? ORDER BY created_at, rowid",
      s.proofId, s.action === "upload_certificate" ? "certificate" : "signed_letter").map((r) => r.state);
    const UPLOAD = /certificate_sha256 = CASE WHEN/;
    const RETIRE = /reason_code = 'return_window_closed'/;
    const SENTENCE = "Waktu pemeriksaan habis. Mulai lagi dan segera unggah surat baru setelah ditandatangani.";
    const closed = (s: Waiting) => ({
      success: false, error: "RETURN_WINDOW_CLOSED", proof_id: s.proofId, state: "unverified", reason_code: "return_window_closed", message: SENTENCE,
    });
    const everyUpload = (w: World, action: () => unknown) => {
      const batch = w.db.batch.bind(w.db);
      w.db.batch = async (statements: any[]) => {
        if (statements.some((s: any) => UPLOAD.test(s.sql))) await action();
        return batch(statements);
      };
      return () => { w.db.batch = batch; };
    };
    const moveQueue = (w: World) => w.run("UPDATE brand_proof_control SET queue_generation = queue_generation + 1");
      for (const stage of STAGES) {
        set(null);
        const s = await waiting(stage);
        ends(s.w, s.proofId, T + s.minutes * 60000);
        set(T - 1000);
        s.w.bucket.resetCounters();
        s.w.bucket.setPutHook(async () => { set(T + 1000); });
        const res = await send(s);
        assert.deepEqual([res.status, res.json], [409, closed(s)], `${stage}: the run passed during storage`);
        assert.deepEqual([stateOf(s.w, s.proofId), s.w.bucket.counters.puts, files(s)], ["unverified", 1, ["delete_pending"]], stage);
        assert.ok(s.w.one("SELECT object_version AS v FROM brand_proof_files WHERE proof_id = ? AND state = 'delete_pending' ORDER BY rowid DESC", s.proofId).v, `${stage}: the stored object keeps its version`);
        s.w.bucket.setPutHook(null);
        set(T + 2000);
        await zeroBytes(s.w, s.proofId, `${stage} crossed`);
      }
      for (const stage of STAGES) {
        set(null);
        // With time to spare, the same crossing is accepted.
        const s = await waiting(stage);
        ends(s.w, s.proofId, T + 3 * 3600000);
        set(T - 1000);
        s.w.bucket.resetCounters();
        s.w.bucket.setPutHook(async () => { set(T + 1000); });
        assert.deepEqual([(await send(s)).status, s.w.bucket.counters.puts], [202, 1], `${stage}: still feasible`);

        // The queue moves between the plan and its batch: planned once more with the same stored object.
        set(null);
        const moved = await waiting(stage);
        ends(moved.w, moved.proofId, Real.now() + 3 * 3600000);
        moved.w.bucket.resetCounters();
        const once = beforeBatch(moved.w, UPLOAD, () => moveQueue(moved.w));
        const again = await send(moved);
        assert.deepEqual([once.fired, again.status, moved.w.bucket.counters.puts, files(moved)], [true, 202, 1, ["stored"]], `${stage}: ${JSON.stringify(again.json)}`);

        // It moves both times: nothing is claimed closed, the object is cleaned up and the same revision takes a new one.
        const busy = await waiting(stage);
        ends(busy.w, busy.proofId, Real.now() + 3 * 3600000);
        busy.w.bucket.resetCounters();
        const stop = everyUpload(busy.w, () => moveQueue(busy.w));
        const paused = await send(busy);
        stop();
        assert.deepEqual([paused.status, paused.json.success, paused.json.error], [503, false, "QUEUE_BUSY"], `${stage}: ${JSON.stringify(paused.json)}`);
        assert.deepEqual([stateOf(busy.w, busy.proofId), busy.w.bucket.counters.puts, files(busy)], [busy.from, 1, ["delete_pending"]], stage);
        assert.equal((await send(busy)).status, 202, `${stage}: the same revision`);
      }
      for (const stage of STAGES) {
        set(null);
        // A concurrent winner or cancellation between the refusing plan and its batch is not reported as the refusal.
        for (const [label, act, want] of [
          ["winner", (s: Waiting) => s.w.run("UPDATE brand_proofs SET state = ? WHERE id = ?", stage, s.proofId), stage],
          ["cancelled", (s: Waiting) => cancel(s.w, s.proofId), "cancelled"],
        ] as const) {
          const s = await waiting(stage);
          ends(s.w, s.proofId, Real.now() + 5 * 60000);
          s.w.bucket.resetCounters();
          const fired = beforeBatch(s.w, RETIRE, () => act(s));
          const res = await send(s);
          assert.equal(fired.fired, true, `${stage} ${label}`);
          assert.deepEqual([res.status, res.json.success, res.json.error === "RETURN_WINDOW_CLOSED", res.json.state], [409, false, false, want], `${stage} ${label}: ${JSON.stringify(res.json)}`);
          assert.deepEqual([stateOf(s.w, s.proofId), s.w.bucket.counters.puts], [want, 0], `${stage} ${label}`);
        }
        // An unrelated change there is planned again, and the refusal is then confirmed.
        const s = await waiting(stage);
        ends(s.w, s.proofId, Real.now() + 5 * 60000);
        beforeBatch(s.w, RETIRE, () => moveQueue(s.w));
        const res = await send(s);
        assert.deepEqual([res.status, res.json], [409, closed(s)], `${stage}: confirmed after a second plan`);
        // A change that makes the file fit again stops the retirement.
        const eased = await waiting(stage);
        ends(eased.w, eased.proofId, Real.now() + 5 * 60000);
        const extended = beforeBatch(eased.w, RETIRE, () => ends(eased.w, eased.proofId, Real.now() + 3 * 3600000));
        const taken = await send(eased);
        assert.deepEqual([extended.fired, taken.status, taken.json.late], [true, 202, true], `${stage}: no retirement on an old plan: ${JSON.stringify(taken.json)}`);

        // A cancellation between the refusing plan after storage and its batch.
        const late = await waiting(stage);
        ends(late.w, late.proofId, T + late.minutes * 60000);
        set(T - 1000);
        late.w.bucket.setPutHook(async () => { set(T + 1000); });
        const fired = beforeBatch(late.w, RETIRE, () => cancel(late.w, late.proofId));
        const answer = await send(late);
        assert.deepEqual([fired.fired, answer.status, answer.json.error, stateOf(late.w, late.proofId)], [true, 409, "REVISION_CANCELLED", "cancelled"], `${stage}: ${JSON.stringify(answer.json)}`);
        late.w.bucket.setPutHook(null);
        set(T + 2000);
        await zeroBytes(late.w, late.proofId, `${stage} cancelled during the refusal`);

        // A refusal that fails to commit leaves no write marked as unfinished.
        set(null);
        const failed = await waiting(stage);
        ends(failed.w, failed.proofId, T + failed.minutes * 60000);
        set(T - 1000);
        failed.w.bucket.setPutHook(async () => { set(T + 1000); });
        failed.w.db.faults.current = { match: RETIRE, index: 2 };
        assert.equal((await send(failed)).status, 500, stage);
        assert.deepEqual([stateOf(failed.w, failed.proofId), files(failed)], [failed.from, ["delete_pending"]], stage);
      }
      for (const stage of STAGES) {
        // An early upload stays early only while the database agrees at commit: here the target passes in between.
        set(null);
        const s = await waiting(stage);
        ends(s.w, s.proofId, Real.now() + 6 * 3600000 + 2000);
        const waited = beforeBatch(s.w, UPLOAD, () => new Promise((resolve) => setTimeout(resolve, 3200)));
        const res = await send(s);
        assert.deepEqual([waited.fired, res.status, /Batas target sudah lewat\.$/.test(res.json.message || "")], [true, 202, true], `${stage}: ${JSON.stringify(res.json)}`);
      }
    });
  },

  async early_return() {
    // Review 15: an early letter may not take a place the plan gave to another check. Two letters come back before
    // their targets while a certificate with 66 to 96 minutes left waits for the run and its own later return run.
    const UPLOAD = /certificate_sha256 = CASE WHEN/;
    const stored = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
    const missed = (w: World) => [...schedule.unfinished(w.rows(schedule.OPEN_CHECKS_SQL, core.sqlNowIso()), new Date())];
    // Two issued, signed letters and, unless left out, the third check still waiting for its certificate.
    const build = async (withThird = true) => {
      const w = await makeWorld();
      const issue = async (o: FlowOpts) => {
        const { proofId, lease } = await toCertificateLease(w, o);
        const cert = await certificateResult(w, lease);
        assert.equal((await w.worker(cert.body)).status, 200);
        return { user: o.user || "user_owner", proofId, file: signLetter(cert.base, "budi") };
      };
      const a = await issue({});
      const b = await issue(secondFlow());
      let third = "";
      if (withThird) {
        const start = await startProof(w, { user: "user_owner2", slug: "merek-impostor", reg: "IDM000999888" });
        assert.equal(start.status, 201, JSON.stringify(start.json));
        third = start.json.proof.id as string;
      }
      return { w, a, b, third };
    };
    type Built = Awaited<ReturnType<typeof build>>;
    // The third check's end is set, then its certificate is handed in, late.
    const certificate = async (s: Built, end: number) => {
      s.w.run("UPDATE brand_proofs SET upload_deadline_at = ? WHERE id = ?", stored(end), s.third);
      const file = pki().certPdf({ brand: "Merek Impostor", reg: "IDM000999888", goods: "Jasa penyediaan makanan dan minuman, kafe dan restoran", holderLines: ["Budi Sintetis"] });
      const res = await s.w.upload("user_owner2", "upload_certificate", s.third, file);
      assert.deepEqual([res.status, res.json.late, missed(s.w)], [202, true, []], JSON.stringify(res.json));
    };
    const send = async (s: Built, letter: Built["a"]) => {
      const res = await s.w.upload(letter.user, "upload_signed_letter", letter.proofId, letter.file);
      assert.deepEqual([res.status, res.json.state, res.json.late], [202, "letter_check", false], JSON.stringify(res.json));
      return res;
    };
    // Sent at once: due when it was received. Kept: due at the target the plan reserved, and received now.
    const due = (s: Built, letter: Built["a"]) => {
      const row = proofRow(s.w, letter.proofId);
      if (row.next_eligible_at === row.updated_at) return "now";
      assert.equal(row.next_eligible_at, schedule.returnWindow(row).target_at);
      assert.ok(row.updated_at <= core.sqlNowIso(), "received at the real time");
      return "kept";
    };
    const claimed = async (s: Built, count: number) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) ids.push((await claim(s.w)).proof_id);
      return ids;
    };

    // The clock is held a minute before a run safely ahead, so that no real tick can pass between the sends.
    for (const order of [["a", "b"], ["b", "a"]] as const) {
      const s = await build();
      const T = runAfter(90000);
      await withClock(async (set) => {
        set(T - 60000);
        await certificate(s, T + 66 * 60000);
        const [first, second] = order.map((name) => s[name]);
        await send(s, first);
        assert.deepEqual(missed(s.w), [], `${order}: after the first`);
        await send(s, second);
        assert.deepEqual(missed(s.w), [], `${order}: after the second`);
        assert.deepEqual([due(s, first), due(s, second)], ["now", "kept"], `${order}`);
        set(T + 1000);
        assert.deepEqual(await claimed(s, 2), [first.proofId, s.third], `${order}: the certificate keeps its place`);
        await claimNone(s.w, `${order}: the kept letter waits`);
        assert.deepEqual([stateOf(s.w, first.proofId), stateOf(s.w, second.proofId)], ["letter_check", "letter_check"]);
        // At the first run from its target it is claimed like any other.
        const target = Date.parse(`${proofRow(s.w, second.proofId).next_eligible_at.replace(" ", "T")}Z`);
        set(tickAfter(target - 1) + 1000);
        assert.deepEqual(await claimed(s, 1), [second.proofId], `${order}: claimable when due`);
      });
    }

    // Both send at once: the second to commit plans again and finds the first.
    {
      const s = await build();
      const T = runAfter(90000);
      await withClock(async (set) => {
        set(T - 60000);
        await certificate(s, T + 66 * 60000);
        s.w.bucket.resetCounters();
        const race = beforeBatch(s.w, UPLOAD, () => send(s, s.a));
        await send(s, s.b);
        assert.deepEqual([race.fired, s.w.bucket.counters.puts, missed(s.w), due(s, s.a), due(s, s.b)], [true, 2, [], "now", "kept"]);
      });
    }

    // A run passes while the second letter is stored: the plan that counts is made after it.
    for (const crossing of [false, true]) {
      const s = await build();
      const T = runAfter(30000);
      await certificate(s, T + 96 * 60000);
      await withClock(async (set) => {
        set(T - 1000);
        await send(s, s.a);
        s.w.bucket.setPutHook(async () => { if (crossing) set(T + 1000); });
        await send(s, s.b);
        assert.deepEqual([due(s, s.b), missed(s.w)], [crossing ? "kept" : "now", []], `crossing ${crossing}`);
      });
    }

    // Nothing else waiting: both are due at once.
    {
      const s = await build(false);
      await send(s, s.a);
      await send(s, s.b);
      assert.deepEqual([due(s, s.a), due(s, s.b), missed(s.w)], ["now", "now", []]);
      assert.deepEqual((await claimed(s, 2)).sort(), [s.a.proofId, s.b.proofId].sort());
    }

    // Its own place no longer fits either: not taken, not closed, and the same revision can send again.
    {
      const s = await build(false);
      const end = core.addHoursIso(new Date(), 6 + 5 / 60);
      s.w.run("UPDATE brand_proofs SET upload_deadline_at = ?, challenge_expires_at = ? WHERE id = ?", end, end, s.b.proofId);
      const add = filler(s.w, s.b.proofId);
      for (let i = 0; i < 30; i += 1) add();
      // The same end as the letter's: with an earlier one, a run falling between the two ends would leave room for it.
      s.w.run("UPDATE brand_proofs SET state = 'letter_check', upload_deadline_at = ?, challenge_expires_at = ?, next_eligible_at = ? WHERE id LIKE 'bp_fill_%'", end, end, PAST);
      s.w.bucket.resetCounters();
      const res = await s.w.upload(s.b.user, "upload_signed_letter", s.b.proofId, s.b.file);
      assert.deepEqual([res.status, res.json.error], [503, "QUEUE_BUSY"], JSON.stringify(res.json));
      const files = s.w.rows("SELECT state FROM brand_proof_files WHERE proof_id = ? AND role = 'signed_letter'", s.b.proofId).map((r) => r.state);
      assert.deepEqual([stateOf(s.w, s.b.proofId), proofRow(s.w, s.b.proofId).reason_code, s.w.bucket.counters.puts, files], ["awaiting_signature", null, 1, ["delete_pending"]]);
      s.w.run("UPDATE brand_proofs SET state = 'cancelled' WHERE id LIKE 'bp_fill_%'");
      await send(s, s.b);
      assert.equal(due(s, s.b), "now");
    }

    // Review 16: the plan counts in runs, so a target that falls inside a run belongs to the next one. The second
    // claim of the run must leave the kept letter and take the certificate the plan put there.
    for (const late of [5000, -10000]) {
      const s = await build();
      const T = runAfter(90000);
      const target = T + 30 * 60000 + 15000;
      const end = stored(target + 6 * 3600000);
      s.w.run("UPDATE brand_proofs SET upload_deadline_at=?, challenge_expires_at=? WHERE id=?", end, end, s.b.proofId);
      await withClock(async (set) => {
        set(T - 60000);
        await certificate(s, T + 66 * 60000);
        await send(s, s.a);
        await send(s, s.b);
        assert.equal(proofRow(s.w, s.b.proofId).next_eligible_at, stored(target));
        assert.deepEqual(missed(s.w), []);
        set(T + 30 * 60000 + 5000);
        assert.equal((await claim(s.w)).proof_id, s.a.proofId);
        // After the target, and as a control before it: the same tick, so the same answer.
        set(target + late);
        assert.equal((await claim(s.w)).proof_id, s.third, `second claim ${late} ms from the target`);
        set(T + 60 * 60000 + 5000);
        assert.equal((await claim(s.w)).proof_id, s.b.proofId, "the following tick takes it");
      });
    }
  },

  async run_cutoff() {
    // Review 16: admission and dispatch share one notion of a run.
    const stored = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
    const at = (time: string) => new Date(`2026-12-31T${time}Z`);
    assert.deepEqual(["00:19:00", "00:18:59.999", "00:48:59"].map((time) => schedule.runCutoff(at(time))),
      ["2026-12-31 00:19:00", "2026-12-30 23:49:00", "2026-12-31 00:19:00"]);
    assert.equal(schedule.acceptedCutoff(undefined, at("00:33:00")), "2026-12-31 00:19:00");
    assert.equal(schedule.acceptedCutoff("2026-12-31 00:19:00", at("00:24:00")), "2026-12-31 00:19:00");
    assert.equal(schedule.acceptedCutoff("2026-12-30 23:49:00", at("00:21:00")), "2026-12-30 23:49:00", "a cycle over a tick, and midnight");
    for (const echo of ["2026-12-30 23:49:00", "2026-12-31 00:49:00", "2026-12-31T00:19:00Z", "", null, 1]) {
      assert.equal(schedule.acceptedCutoff(echo, at("00:25:00")), null, JSON.stringify(echo));
    }
    assert.deepEqual(["00:19:00.500", "00:19:01", "00:33:10.900"].map((time) => schedule.immediateDue(at(time))),
      ["2026-12-31 00:19:01", "2026-12-31 00:19:01", "2026-12-31 00:33:10"]);

    // Through the route: what is due on the tick is taken, what falls due a second later waits, whenever in the run
    // the claims come; a stale, later or malformed echo has no effect at all.
    const w = await makeWorld();
    const letter = await queued("letter_check", w);
    const certificate = await secondOwnerProof(w);
    const T = runAfter(120000);
    w.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", stored(T), letter);
    w.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", stored(T + 1000), certificate);
    const ask = (body: object = {}) => w.worker({ action: "claim_lease", ...body });
    const ready = () => w.one("SELECT last_ready_at FROM brand_proof_control").last_ready_at;
    await withClock(async (set) => {
      set(T + 2000);
      const run = await tick(w);
      assert.equal(run.json.run_cutoff, stored(T), JSON.stringify(run.json));
      const seen = ready();
      // The tick before this one is still a cycle's own for the length of a run; the one before that is not.
      for (const echo of [stored(T - 60 * 60000), stored(T + 30 * 60000), null, "soon", 5]) {
        const res = await ask({ run_cutoff: echo });
        assert.deepEqual([res.status, res.json.error], [409, "RUN_CUTOFF_REJECTED"], JSON.stringify(echo));
      }
      assert.deepEqual([ready(), history(w, letter, "letter_check").length], [seen, 0]);
      set(T + 4 * 60000 + 59000);
      assert.equal((await ask({ run_cutoff: stored(T) })).json.lease.proof_id, letter, "a delayed first claim");
      assert.equal((await ask({ run_cutoff: stored(T) })).json.leased, false, "due one second after the tick");
      assert.equal((await ask()).json.leased, false, "without an echo the server's tick applies, not the request's time");
      set(T + 30 * 60000 + 1000);
      assert.equal((await ask()).json.lease.proof_id, certificate, "the next run takes it");
    });

    // A lease that ran out after the tick is recovered by the next run, as the plan assumes. A missed run only
    // delays: what was due then is still taken.
    const v = await makeWorld();
    const lost = await queued("letter_check", v);
    const P = tickAfter(Date.now()) - 90 * 60000;
    v.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", stored(P), lost);
    await withClock(async (set) => {
      set(P + 30 * 60000 + 1000);
      assert.equal((await v.worker({ action: "claim_lease" })).json.lease.proof_id, lost, "the run after a missed one");
      v.run("UPDATE brand_proofs SET lease_expires_at = ? WHERE id = ?", stored(P + 30 * 60000 + 10000), lost);
      v.run("UPDATE brand_proof_settlements SET due_at = ? WHERE proof_id = ? AND outcome = 'leased'", stored(P + 30 * 60000 + 10000), lost);
      set(P + 34 * 60000);
      assert.equal((await tick(v)).json.reconciled_settlements, 0, "ran out inside this run");
      set(P + 60 * 60000 + 1000);
      assert.equal((await tick(v)).json.reconciled_settlements, 1, "recovered by the next one");
    });
  },

  async worker_cutoff() {
    // Review 16: a maintenance answer that succeeded without one well-formed scheduled tick is not an answer.
    const out = execFileSync(PY_BIN, ["-c", `
import json, brand_proof_verifier as m
tick = ${PY_TICK_OK}
seen = {}
def answer(reply):
    return m._maintenance_answer(reply) is not None
seen['good'] = [answer(tick), answer(dict(tick, run_cutoff='2026-12-31 00:49:00'))]
missing = dict(tick)
del missing['run_cutoff']
seen['bad'] = [answer(missing)] + [answer(dict(tick, run_cutoff=v)) for v in (None, 0, True, [], '', '2026-12-31 00:20:00',
    '2026-12-31T00:19:00Z', '2026-12-31 00:19:01', '2026-13-31 00:19:00', '2026-12-31 00:19:00 ')]
print(json.dumps(seen))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 60000, windowsHide: true, encoding: "utf8",
      env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    assert.deepEqual(JSON.parse(out), { good: [true, true], bad: Array(11).fill(false) });
  },

  async closed_reply() {
    // Review 14, C: the page takes a confirmed refusal as the end of that send, and only an exact one.
    const SENTENCE = "Waktu pemeriksaan habis. Mulai lagi dan segera unggah surat baru setelah ditandatangani.";
    const soon = (w: World, proofId: string, minutes: number) => {
      const end = core.addHoursIso(new Date(), minutes / 60);
      w.run("UPDATE brand_proofs SET upload_deadline_at = ?, challenge_expires_at = CASE WHEN challenge_expires_at IS NULL THEN NULL ELSE ? END WHERE id = ?", end, end, proofId);
    };
    const opened = async (stage: Stage, minutes = 5) => {
      const w = await makeWorld();
      let proofId: string;
      let bytes: Uint8Array;
      let input = "certificate_pdf";
      let action = "upload_certificate";
      if (stage === "certificate_check") {
        proofId = (await startProof(w)).json.proof.id;
        bytes = budiCert();
      } else {
        const made = await toCertificateLease(w);
        const cert = await certificateResult(w, made.lease);
        assert.equal((await w.worker(cert.body)).status, 200);
        [proofId, bytes, input, action] = [made.proofId, signLetter(cert.base, "budi"), "signed_letter_pdf", "upload_signed_letter"];
      }
      soon(w, proofId, minutes);
      const page = await openProfile(w, "user_owner", "?listing=fr_1");
      const choose = () => {
        page.form.fields[input].files = [{ name: "file.pdf", bytes }];
        page.form.fields[input].value = "file.pdf";
      };
      choose();
      return { w, proofId, page, action, input, choose };
    };
    type Page = Awaited<ReturnType<typeof opened>>["page"];
    const unresolved = (page: Page) => [page.form.getAttribute("data-proof-uncertain") === "1", page.history().includes("Menunggu konfirmasi")];
    const upload = (url: URL) => (url.searchParams.get("action") || "").startsWith("upload_");

    for (const stage of STAGES) {
      const { w, proofId, page, input } = await opened(stage);
      assert.equal(await page.submit(), true);
      assert.equal(page.form.fields.status.textContent, SENTENCE, stage);
      assert.deepEqual(unresolved(page), [false, false], `${stage}: the send is settled`);
      assert.equal(page.form.fields.submit.disabled, false, stage);
      assert.ok(page.history().includes(SENTENCE) && page.history().includes('data-proof-reason="return_window_closed"'), `${stage}: the row shows why`);
      assert.equal(page.form.fields[input].value, "", `${stage}: the refused file is no longer chosen`);
      // A fresh start on the same page, with no reload.
      page.form.fields.claimed_registration_number.value = "IDM000123456";
      page.form.fields.claimed_class.value = "43";
      page.form.fields.signed_letter_pdf.files = [];
      page.form.fields.certificate_pdf.files = [{ name: "certificate.pdf", bytes: budiCert() }];
      page.form.fields.certificate_pdf.value = "certificate.pdf";
      const before = page.calls.length;
      assert.equal(await page.submit(), true, stage);
      assert.equal(proofCount(w), 2, `${stage}: ${page.form.fields.status.textContent}`);
      const sent = page.calls.slice(before).filter((call) => call.includes("action=upload_"));
      assert.equal(sent.length, 1, stage);
      assert.ok(!sent[0].includes(proofId), `${stage}: the closed revision is never used again`);
    }

    for (const stage of STAGES) {
      // The queue moves under every plan: the page keeps retry on screen, and a fresh read allows the same upload.
      const busy = await opened(stage, 180);
      const batch = busy.w.db.batch.bind(busy.w.db);
      busy.w.db.batch = async (statements: any[]) => {
        if (statements.some((s: any) => /certificate_sha256 = CASE WHEN/.test(s.sql))) {
          busy.w.run("UPDATE brand_proof_control SET queue_generation = queue_generation + 1");
        }
        return batch(statements);
      };
      assert.equal(await busy.page.submit(), true);
      assert.match(busy.page.form.fields.status.textContent, /belum diterima\. Tekan "Coba lagi"/, stage);
      assert.equal(busy.page.form.querySelector("[data-proof-refusal]").hidden, false, `${stage}: retry is shown`);
      assert.deepEqual(unresolved(busy.page), [true, true], `${stage}: busy`);
      const again = await openProfile(busy.w, "user_owner", "?listing=fr_1");
      assert.equal(again.form.fields.submit.disabled, false, `${stage}: the same revision takes the file again`);
    }

    for (const stage of STAGES) {
      // The reply is lost: the send stays open until a read shows the revision.
      const lost = await opened(stage);
      lost.page.gate.afterResponse = async (url) => { if (upload(url)) throw new Error("connection lost"); };
      assert.equal(await lost.page.submit(), true);
      assert.deepEqual(unresolved(lost.page), [true, true], `${stage}: lost`);
      const reread = await openProfile(lost.w, "user_owner", "?listing=fr_1");
      assert.ok(reread.history().includes(SENTENCE), `${stage}: a fresh read`);
      assert.equal(reread.form.fields.submit.disabled, false, stage);

      // A reply about another revision, or one without every field, settles nothing.
      for (const [label, change] of [
        ["other revision", (json: any) => ({ ...json, proof_id: "bp_other" })],
        ["no revision", (json: any) => ({ ...json, proof_id: undefined })],
        ["no state", (json: any) => ({ ...json, state: undefined })],
        ["no sentence", (json: any) => ({ ...json, message: undefined })],
      ] as const) {
        const odd = await opened(stage);
        odd.page.gate.rewrite = async (url, response) => (upload(url)
          ? new Response(JSON.stringify(change(await response.json())), { status: response.status }) : undefined);
        assert.equal(await odd.page.submit(), true);
        assert.deepEqual(unresolved(odd.page), [true, true], `${stage}: ${label}`);
        assert.notEqual(odd.page.form.fields.status.textContent, SENTENCE, `${stage}: ${label}`);
      }

      // A concurrent upload wins: no refusal is shown, and the read that follows shows the winner.
      const raced = await opened(stage, 180);
      raced.page.gate.hold = async (url) => {
        if (!upload(url)) return;
        raced.page.gate.hold = null;
        raced.w.run("UPDATE brand_proofs SET state = ? WHERE id = ?", stage, raced.proofId);
      };
      assert.equal(await raced.page.submit(), true);
      assert.notEqual(raced.page.form.fields.status.textContent, SENTENCE, `${stage}: a winner`);
      assert.equal(stateOf(raced.w, raced.proofId), stage);

      // Another listing is chosen while the answer is on its way: it gets nothing of this refusal.
      const picked = await opened(stage);
      picked.page.gate.hold = async (url) => {
        if (!upload(url)) return;
        picked.page.gate.hold = null;
        await picked.page.pick("merek-ditahan");
      };
      assert.equal(await picked.page.submit(), true);
      assert.notEqual(picked.page.form.fields.status.textContent, SENTENCE, `${stage}: other selection`);
      assert.equal(picked.page.form.getAttribute("data-proof-uncertain") === "1", false, `${stage}: other selection`);
      await picked.page.pick("kopi-sintetis");
      assert.deepEqual(unresolved(picked.page), [false, false], `${stage}: read again on return`);
      assert.ok(picked.page.history().includes(SENTENCE), stage);

      // Accepted after the target: the warning stays on the redrawn page.
      const warned = await opened(stage, 180);
      assert.equal(await warned.page.submit(), true);
      assert.equal(warned.page.form.fields.status.textContent,
        `${stage === "certificate_check" ? "Sertifikat" : "Surat"} sedang diperiksa. Batas target sudah lewat.`);
    }
  },

  async claim_order() {
    // Claims are made in the order the plan assumes: letters first, each kind soonest hard end first.
    const w = await makeWorld();
    const letter = await queued("letter_check", w); // made first: its own preparation claims a certificate check
    const certificate = await secondOwnerProof(w);
    w.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", PAST, certificate);
    assert.equal((await claim(w)).proof_id, letter, "a letter before an older certificate");

    const v = await makeWorld();
    const first = await secondOwnerProof(v);
    const sooner = await queued("certificate_check", v);
    v.run("UPDATE brand_proofs SET next_eligible_at = ? WHERE id = ?", PAST, first);
    v.run("UPDATE brand_proofs SET upload_deadline_at = ? WHERE id = ?", core.addHoursIso(new Date(), 8), sooner);
    assert.equal((await claim(v)).proof_id, sooner, "the sooner end first");
  },

  async worker_deadlines() {
    // The scheduled worker against a scripted server: what it sends after each kind of failure.
    const out = execFileSync(PY_BIN, ["-c", `
import base64, hashlib, json, os, urllib.error
import brand_proof_verifier as m
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
m._fetch_github_oidc_token = lambda *a, **k: 'fake'
m._fetch_worker_binary = lambda *a, **k: b'%PDF-1.5'
tick = ${PY_TICK_OK}
good_up = {'success': True, 'proof_id': 'p', 'base_file_id': 'bf', 'base_pdf_sha256': hashlib.sha256(b'%PDF-1.5').hexdigest(), 'object_version': 'v1'}
ok_cert = {'ok': True, 'picture_png_b64': 'cG5n', 'receipt_sha256': 'r', 'base_pdf_b64': base64.b64encode(b'%PDF-1.5').decode(), 'certificate_sha256': 'c', 'fields': {}, 'base_pdf_sha256': 'b', 'statement_digest': 's'}
def run(stage, script, job=None, assignment=None):
    calls, timeouts, uploads, parse = [], [], [], []
    state = {'claims': 0}
    def step(name, default):
        queue = script.get(name)
        item = queue.pop(0) if queue else default
        if isinstance(item, BaseException): raise item
        return item
    def post(url, oidc, payload, timeout_s=30):
        action = payload['action']; calls.append(dict(payload)); timeouts.append(timeout_s)
        if action == 'maintenance_tick':
            return step(action, tick)
        if action == 'claim_lease':
            state['claims'] += 1
            return step(action, {'success': True, 'leased': state['claims'] == 1, 'lease': {'proof_id': 'p', 'lease_token': 'l', 'stage': stage}})
        if action == 'fetch_lease_input':
            return step(action, {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c', **V1, 'letter_template': V1, 'evidence_mode': 'personal_name_match_v1', 'letter_profile': 'vida-personal-v1'})
        if action == 'release_lease_retry':
            return step(action, {'success': True, 'proof_id': 'p', 'retry_count': 1, 'exhausted': False})
        outcome = 'unverified' if payload.get('ok') is False else ('granted' if stage == 'letter_check' else 'awaiting_signature')
        decided = {'success': True, 'proof_id': 'p', 'operation_id': 'op', 'stage': stage, 'outcome': outcome, 'replayed': False} if action == 'submit_lease_result' else {'success': True}
        return step(action, decided)
    def upload(*a, **k):
        uploads.append((a[4], a[5]))
        return step('upload', good_up)
    def verify(req, timeout_s=30, **k):
        # The reading before the letter; the scripted steps and the recorded times are the letter's.
        if req['op'] == 'read_certificate': return ok_cert
        parse.append(timeout_s)
        return step('verify', ok_cert)
    m._post_worker_json, m._upload_worker_binary, m.run_isolated_verification = post, upload, verify
    saved = (m.JOB_DEADLINE_SECONDS, m.ASSIGNMENT_SECONDS)
    if job is not None: m.JOB_DEADLINE_SECONDS = job
    if assignment is not None: m.ASSIGNMENT_SECONDS = assignment
    try:
        counts = m.run_worker_cycle('https://franchisee.id', 'aud', max_items=1)
    finally:
        m.JOB_DEADLINE_SECONDS, m.ASSIGNMENT_SECONDS = saved
    return {'actions': [c['action'] for c in calls], 'calls': calls, 'counts': counts, 'timeouts': timeouts, 'uploads': len(uploads), 'same_upload': len(set(uploads)) <= 1, 'parse': parse}
def refused(code): return urllib.error.HTTPError('u', code, 'x', {}, None)
results = {}
for stage in ('certificate_check', 'letter_check'):
    results[stage + ':fetch_timeout'] = run(stage, {'fetch_lease_input': [TimeoutError()]})
results['fetch_refused'] = run('certificate_check', {'fetch_lease_input': [refused(409)]})
results['release_reply_lost'] = run('certificate_check', {'fetch_lease_input': [TimeoutError()], 'release_lease_retry': [TimeoutError()]})
results['upload_lost_once'] = run('certificate_check', {'upload': [TimeoutError()]})
results['upload_lost_twice'] = run('certificate_check', {'upload': [TimeoutError(), refused(409)]})
results['upload_refused'] = run('certificate_check', {'upload': [refused(429)]})
results['submit_lost_once'] = run('certificate_check', {'submit_lease_result': [TimeoutError()]})
results['submit_lost_twice'] = run('certificate_check', {'submit_lease_result': [TimeoutError(), refused(502)]})
results['tick_failed'] = run('certificate_check', {'maintenance_tick': [{'success': False}]})
results['tick_raised'] = run('certificate_check', {'maintenance_tick': [refused(500)]})
results['no_work_time'] = run('certificate_check', {}, assignment=10)
results['no_job_time'] = run('certificate_check', {}, job=0)
results['short_job'] = run('certificate_check', {}, job=40)
print(json.dumps(results))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 60000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    const r = JSON.parse(out);
    const head = ["maintenance_tick", "claim_lease", "fetch_lease_input"];
    for (const stage of STAGES) {
      const one = r[`${stage}:fetch_timeout`];
      assert.deepEqual(one.actions, [...head, "release_lease_retry"], `${stage}: one release after a failure before any write`);
      assert.deepEqual([one.calls[3].reason_code, one.counts.errors], ["timeout", 1]);
    }
    assert.deepEqual(r.fetch_refused.actions, [...head, "release_lease_retry"]);
    assert.deepEqual(r.release_reply_lost.actions, [...head, "release_lease_retry", "release_lease_retry"]);
    assert.deepEqual(r.release_reply_lost.calls[3], r.release_reply_lost.calls[4], "the same release is asked again");
    assert.deepEqual([r.upload_lost_once.uploads, r.upload_lost_once.same_upload, r.upload_lost_once.counts.passed], [2, true, 1], "the same letter is uploaded again, never a new nonce");
    assert.deepEqual(r.upload_lost_once.actions, [...head, "submit_lease_result"]);
    assert.deepEqual([r.upload_lost_twice.uploads, r.upload_lost_twice.actions, r.upload_lost_twice.counts.errors], [2, head, 1], "an uncertain write is left to recovery");
    assert.deepEqual(r.upload_refused.actions, [...head, "release_lease_retry"]);
    assert.deepEqual(r.submit_lost_once.actions, [...head, "submit_lease_result", "submit_lease_result"]);
    assert.deepEqual(r.submit_lost_once.calls[3], r.submit_lost_once.calls[4]);
    assert.equal(r.submit_lost_once.counts.passed, 1);
    assert.deepEqual([r.submit_lost_twice.actions.includes("release_lease_retry"), r.submit_lost_twice.counts.errors], [false, 1]);
    assert.deepEqual(r.tick_failed.actions, ["maintenance_tick"], "no claim after a failed tick");
    assert.deepEqual(r.tick_raised.actions, ["maintenance_tick"]);
    assert.deepEqual(r.no_work_time.actions, ["maintenance_tick"], "no claim without a useful work budget");
    assert.deepEqual(r.no_job_time.actions, []);
    assert.ok(r.short_job.parse.every((t: number) => t > 0 && t <= 30), `parse ${r.short_job.parse}`);
    assert.ok(r.short_job.timeouts.every((t: number) => t > 0 && t <= 30), `calls ${r.short_job.timeouts}`);
    assert.ok(r.upload_lost_once.timeouts.every((t: number) => t > 0 && t <= 30));
  },

  async worker_bounds() {
    // The scheduled worker's one wall-clock budget, against a fake clock.
    const out = execFileSync(PY_BIN, ["-c", `
import base64, hashlib, json, os
import brand_proof_verifier as m
V1 = {name: getattr(m.policy.V1, name) for name in ('policy_version', *m.policy.VERSION_MEMBERS)}
tick = ${PY_TICK_OK}
class Clock:
    now = 0.0
    def monotonic(self): return self.now
    def sleep(self, s): self.now += s
m.sys.platform = 'linux'; m.resource = object(); m.shutil.which = lambda n: '/usr/bin/unshare'; os.environ['BRAND_PROOF_NET_ISOLATE'] = '1'
m._fetch_github_oidc_token = lambda *a, **k: 'fake'
m._fetch_worker_binary = lambda *a, **k: b'%PDF-1.5'
ok_cert = {'ok': True, 'picture_png_b64': 'cG5n', 'receipt_sha256': 'r', 'base_pdf_b64': base64.b64encode(b'%PDF-1.5').decode(), 'certificate_sha256': 'c', 'fields': {}, 'base_pdf_sha256': 'b', 'statement_digest': 's', 'signer_fingerprint_sha256': 'f', 'digest_alg': 'sha1', 'holder_kind': 'individual'}
def run(script, verdict=ok_cert):
    clock = Clock(); m.time = clock
    calls, timeouts, parse, uploads, sent = [], [], [], [], []
    def post(url, oidc, payload, timeout_s=30):
        action = payload['action']; calls.append(action); timeouts.append(timeout_s); sent.append(payload)
        item = script.get(action)
        if callable(item): return item(clock, payload)
        if item is not None: return item
        if action == 'maintenance_tick': return tick
        if action == 'claim_lease': return {'success': True, 'leased': calls.count('claim_lease') == 1, 'lease': {'proof_id': 'p', 'lease_token': 'l', 'stage': 'certificate_check'}}
        if action == 'fetch_lease_input': return {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c', **V1, 'letter_template': V1}
        if action == 'release_lease_retry': return {'success': True, 'proof_id': 'p', 'retry_count': 1, 'exhausted': False}
        return {'success': True, 'proof_id': 'p', 'operation_id': 'op', 'stage': 'certificate_check', 'outcome': 'awaiting_signature' if payload.get('ok') else 'unverified', 'replayed': False}
    def upload(*a, **k):
        uploads.append(k.get('prepared'))
        return {'success': True, 'proof_id': 'p', 'base_file_id': 'bf', 'base_pdf_sha256': hashlib.sha256(b'%PDF-1.5').hexdigest(), 'object_version': 'v1'}
    def verify(req, timeout_s=30, **k):
        if req['op'] == 'read_certificate': return ok_cert
        parse.append(timeout_s)
        return verdict
    m._post_worker_json, m._upload_worker_binary, m.run_isolated_verification = post, upload, verify
    counts = m.run_worker_cycle('https://franchisee.id', 'aud', max_items=2)
    return {'calls': calls, 'timeouts': timeouts, 'parse': parse, 'uploads': uploads, 'sent': sent, 'counts': counts}
def at(seconds, reply):
    def step(clock, payload):
        clock.now = seconds
        return reply
    return step
def slow_claim(seconds):
    return lambda clock, payload: (setattr(clock, 'now', clock.now + seconds), {'success': True, 'leased': True, 'lease': {'proof_id': 'p', 'lease_token': 'l', 'stage': 'certificate_check'}})[1]
ran = tick
results = {}
results['claim_skipped'] = run({'maintenance_tick': at(199, ran), 'claim_lease': slow_claim(10.5)})
results['claim_bounded'] = run({'maintenance_tick': at(180, ran), 'claim_lease': {'success': True, 'leased': False}})
results['parser_reserve'] = run({'maintenance_tick': at(180, ran), 'claim_lease': slow_claim(17)})
results['minimal_reply'] = run({'submit_lease_result': {'success': True}}, {'ok': False, 'error_kind': 'document', 'reason_code': 'certificate_invalid'})
results['other_proof_reply'] = run({'submit_lease_result': {'success': True, 'proof_id': 'q', 'operation_id': 'op', 'stage': 'certificate_check', 'outcome': 'awaiting_signature', 'replayed': False}})
results['cleanup_failed'] = run({'maintenance_tick': dict(tick, failed_deletes=1)})
saved = {'certificate_sha256': 'c', 'fields': {}, 'challenge_hash': 'h', 'base_file_id': 'bf', 'base_pdf_sha256': 'b', 'statement_digest': 's', 'signer_fingerprint_sha256': 'f', 'digest_alg': 'sha1', 'holder_kind': 'individual'}
results['resume'] = run({'fetch_lease_input': {'success': True, 'operation_id': 'op', 'action': 'resume', 'resume': saved}})
results['prepared_upload'] = run({})

# A second assignment is claimed only when one as long as the first still fits in the run.
def decided(seconds):
    def step(clock, payload):
        clock.now = seconds
        return {'success': True, 'proof_id': 'p', 'operation_id': 'op', 'stage': 'certificate_check', 'outcome': 'awaiting_signature', 'replayed': False}
    return step
def slow_input(seconds):
    return at(seconds, {'success': True, 'operation_id': 'op', 'certificate_sha256': 'c', **V1, 'letter_template': V1})
results['second_fits'] = run({'fetch_lease_input': slow_input(60), 'submit_lease_result': decided(70)})
results['second_does_not_fit'] = run({'fetch_lease_input': slow_input(90), 'submit_lease_result': decided(105)})
print(json.dumps(results))
`], { cwd: path.resolve(__dirname, "..", ".github", "scripts"), timeout: 60000, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" } });
    const r = JSON.parse(out);
    assert.deepEqual(r.claim_skipped.calls, ["maintenance_tick"], "no claim with one second of work left");
    assert.deepEqual(r.claim_bounded.calls, ["maintenance_tick", "claim_lease"]);
    assert.ok(r.claim_bounded.timeouts[1] <= 20, `the claim keeps the reserve: ${r.claim_bounded.timeouts[1]}`);
    assert.deepEqual([r.parser_reserve.parse, r.parser_reserve.calls.at(-1)], [[], "release_lease_retry"], "no parser without time to stop it");
    for (const name of ["minimal_reply", "other_proof_reply"]) {
      const c = r[name].counts;
      assert.deepEqual([c.passed, c.unverified, c.errors, c.claimed], [0, 0, 1, 1], `${name}: ${JSON.stringify(c)}`);
      assert.ok(!r[name].calls.includes("release_lease_retry"), `${name}: an unconfirmed write is not released`);
    }
    assert.deepEqual([r.cleanup_failed.calls, r.cleanup_failed.counts.maintenance_ran, r.cleanup_failed.counts.errors], [["maintenance_tick"], 0, 1]);
    assert.deepEqual([r.resume.parse, r.resume.uploads, r.resume.counts.passed], [[], [], 1], "a saved letter is submitted as it is");
    const submitted = r.resume.sent.find((p: any) => p.action === "submit_lease_result");
    assert.deepEqual([submitted.ok, submitted.challenge_hash, submitted.base_file_id, submitted.operation_id], [true, "h", "bf", "op"]);
    assert.deepEqual(Object.keys(r.prepared_upload.uploads[0]).sort(), [
      "base_pdf_sha256", "certificate_sha256", "challenge_hash", "digest_alg", "fields", "holder_kind", "operation_id",
      "signer_fingerprint_sha256", "signing_time_untrusted", "statement_digest",
    ]);
    const claims = (name: string) => r[name].calls.filter((c: string) => c === "claim_lease").length;
    assert.deepEqual([claims("second_fits"), r.second_fits.counts.passed], [2, 1], JSON.stringify(r.second_fits.calls));
    assert.deepEqual([claims("second_does_not_fit"), r.second_does_not_fit.counts.passed, r.second_does_not_fit.counts.errors], [1, 1, 0]);
  },
};

async function main() {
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
      console.log(`FAIL ${name}: ${String(error?.message || error).slice(0, 700)}`);
    }
  }
  console.log(`brand-proof settlement: ${ran - failed.length} of ${ran} cases passed`);
  if (failed.length || !ran) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
