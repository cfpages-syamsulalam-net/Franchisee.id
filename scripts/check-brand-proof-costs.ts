// Review 16 and 17 (the full-day item): one whole day of the feature through the shipped route, on one frozen clock
// shared by the route and the database, its 48 scheduled runs with two positions each; then the dearest work a run can
// meet (full cleanup pages, crashed checks to recover, replies sent again); then an estimate of a busy day from the
// dearest of what was measured, and each daily reserve used up on its own. Synthetic data, fake storage, in-memory
// SQLite.
// Run: tsx scripts/check-brand-proof-costs.ts
//
// MEASURED: every request (refused ones too), D1 calls per invocation (a batch once; the double also enforces 1,000,
// 100 columns and 100 bound values), rows changed (SQLite total_changes, triggers included), storage operations and
// bytes. CHARGED: the reads and writes the route reserves from its own daily buckets; these are reservation figures,
// not database counts. NOT MEASURED: rows read (SQLite here reports none, so every plan that walks anything is listed
// instead) and the index entries D1 also bills as rows written.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  ORIGIN, certificateResult, fetchInput, letterResult, makeWorld, pki, route, signLetter, startProof, stateOf, budiCert,
  type World,
} from "./check-brand-proof-round6";

const req = createRequire(__filename);
const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: any };
const { BUDGET } = req("../functions/_brand-proof-core.js") as { BUDGET: Readonly<Record<string, number>> };

type Entry = {
  kind: string; status: number; d1: number; rows: number; puts: number; gets: number; deletes: number;
  putBytes: number; getBytes: number; deletedBytes: number; reads: number; writes: number; tick?: any;
};
const day = () => new Date().toISOString().slice(0, 10);
const bucketRow = (w: World, key = `global:${day()}`) => w.one(
  "SELECT requests_used AS requests, d1_reads_used AS reads, d1_writes_used AS writes, starts_used AS starts, r2_bytes_reserved AS bytes FROM brand_proof_quota_buckets WHERE bucket_key = ?",
  key,
);

// One clock for the route and the database. Every date function of SQLite, CURRENT_TIMESTAMP and column defaults
// included, answers from the same instant as `new Date()`.
function freeze(w: World, start: string) {
  const Real = globalThis.Date;
  let now = Real.parse(start);
  const helper = new DatabaseSync(":memory:");
  const stored = () => new Real(now).toISOString().replace("T", " ").slice(0, 19);
  for (const name of ["datetime", "date", "time", "julianday", "unixepoch", "strftime", "current_timestamp", "current_date"]) {
    w.db.raw.function(name, { varargs: true, deterministic: true }, (...args: any[]) => {
      if (name === "current_timestamp") return stored();
      if (name === "current_date") return stored().slice(0, 10);
      const at = name === "strftime" ? 1 : 0;
      if (args.length <= at) args.push(stored());
      else if (args[at] === "now") args[at] = stored();
      return helper.prepare(`SELECT ${name}(${args.map(() => "?").join(",")}) AS v`).get(...args).v;
    });
  }
  globalThis.Date = class extends Real {
    constructor(...args: any[]) { super(...((args.length ? args : [now]) as [any])); }
    static now() { return now; }
  } as DateConstructor;
  return {
    at(iso: string) {
      const next = Real.parse(iso);
      assert.ok(next >= now, `the clock only runs forward: ${iso}`);
      now = next;
    },
    restore() { globalThis.Date = Real; },
  };
}

// Wraps every way this world sends a request, so that nothing the helpers send goes uncounted.
function meter(w: World) {
  const log: Entry[] = [];
  const written = () => Number(w.one("SELECT total_changes() AS n").n);
  const bytes = { put: 0, get: 0, deleted: 0 };
  const { put, get, delete: remove } = w.bucket;
  w.bucket.put = async (key, value) => { bytes.put += value.byteLength; return put.call(w.bucket, key, value); };
  w.bucket.get = async (key) => { bytes.get += w.bucket.store.get(key)?.bytes.byteLength || 0; return get.call(w.bucket, key); };
  w.bucket.delete = async (key) => { bytes.deleted += w.bucket.store.get(key)?.bytes.byteLength || 0; return remove.call(w.bucket, key); };
  const charged = () => bucketRow(w) || { reads: 0, writes: 0 };
  const counted = async (kind: string, send: () => Promise<any>) => {
    w.db.resetCounters();
    w.bucket.resetCounters();
    Object.assign(bytes, { put: 0, get: 0, deleted: 0 });
    const before = written();
    const was = charged();
    const res = await send();
    const is = charged();
    const { singleCalls, batches } = w.db.counters;
    const { puts, gets, deletes } = w.bucket.counters;
    log.push({
      kind, status: res.status, d1: singleCalls + batches, rows: written() - before, puts, gets, deletes,
      putBytes: bytes.put, getBytes: bytes.get, deletedBytes: bytes.deleted,
      reads: is.reads - was.reads, writes: is.writes - was.writes, tick: res.json?.budget_stats,
    });
    return res;
  };
  const { applicant, upload, worker, workerUploadBase } = w;
  w.applicant = (user, body: any, headers) => counted(`applicant ${body?.action || "?"}`, () => applicant(user, body, headers));
  w.upload = (user, action, id, pdf) => counted(action, () => upload(user, action, id, pdf));
  w.worker = (body: any) => counted(body.action, () => worker(body));
  w.workerUploadBase = (...args) => counted("upload_base_letter", () => workerUploadBase(...args));
  const status = (user: string, query: string) => counted("status", async () => {
    const res = await route.onRequestGet({ request: new Request(`${ORIGIN}/trademark-proof?${query}`, { headers: { "x-test-user": user } }), env: w.env });
    return { status: res.status, json: await res.json().catch(() => null) };
  });
  return { log, status };
}

// Every statement prepared, explained on the tables as they stand at the end. Each SCAN step is recorded with what it
// walks: a constant row, an index (in order, so a LIMIT stops it), something built by the statement itself, or a table.
function scanDetails(w: World, statements: Set<string>, found: Map<string, { kind: string; sql: Set<string> }>) {
  for (const sql of statements) {
    const plan = w.rows(`EXPLAIN QUERY PLAN ${sql}`, ...Array.from({ length: sql.split("?").length - 1 }, () => "x"));
    for (const { detail } of plan) {
      if (!/^SCAN\b/.test(detail)) continue;
      const kind = /^SCAN CONSTANT ROW$/.test(detail) ? "constant row"
        : /^SCAN \S+ USING (COVERING )?INDEX /.test(detail) ? "index walk"
        : /^SCAN (\(|\d+ CONSTANT|.* VIRTUAL TABLE)/.test(detail) ? "built by the statement"
        : "table walk";
      const entry = found.get(detail) || { kind, sql: new Set<string>() };
      entry.sql.add(sql.replace(/\s+/g, " ").trim().slice(0, 140));
      found.set(detail, entry);
    }
  }
}
// Keeps every statement this world prepares.
function record(w: World) {
  const statements = new Set<string>();
  const { prepare } = w.db;
  w.db.prepare = (sql: string) => { statements.add(sql); return prepare.call(w.db, sql); };
  return statements;
}
const scans = new Map<string, { kind: string; sql: Set<string> }>();

const DAY = "2027-03-01";
const NEXT_DAY = "2027-03-02";
// The scheduled runs are at minutes 19 and 49; each is taken a few seconds late.
const runAt = (run: number) => new Date(Date.parse(`${DAY}T00:19:05Z`) + run * 30 * 60 * 1000).toISOString();

async function wholeDay() {
  const w = await makeWorld();
  const clock = freeze(w, `${DAY}T00:05:00Z`);
  try {
    const statements = record(w);
    const { log, status } = meter(w);
    const ok = (res: any, code = 200) => { assert.equal(res.status, code, JSON.stringify(res.json)); return res.json; };
    // A second listing for the first owner, so that both accounts can use both of their daily starts.
    w.run("INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id, phone) VALUES ('fr_3', 'Kopi Sintetis Tiga', 'kopi-sintetis-tiga', 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner', '08555555555')");
    w.run("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub_3', 'fr_3', 'site_franchisee_id', 'kopi-sintetis-tiga', 'published')");
    const goods = "Jasa penyediaan makanan dan minuman, kafe dan restoran";
    const certOf = (brand: string, reg: string) => pki().certPdf({ brand, reg, goods, holderLines: ["Budi Sintetis"] });
    const begin = async (user: string, slug: string, reg: string, pdf: Uint8Array) => {
      const id = ok(await startProof(w, { user, slug, reg }), 201).proof.id as string;
      ok(await w.upload(user, "upload_certificate", id, pdf), 202);
      return id;
    };
    // One granted, one that fails to the end, one the readers can never take, one cancelled.
    const granted = await begin("user_owner", "kopi-sintetis", "IDM000123456", budiCert());
    const failing = await begin("user_owner2", "kopi-sintetis-dua", "IDM000234567", certOf("Kopi Sintetis Dua", "IDM000234567"));
    const waiting = await begin("user_owner2", "merek-impostor", "IDM000345678", certOf("Merek Impostor", "IDM000345678"));
    const cancelled = await begin("user_owner", "kopi-sintetis-tiga", "IDM000456789", certOf("Kopi Sintetis Tiga", "IDM000456789"));
    ok(await w.applicant("user_owner", { action: "cancel", proof_id: cancelled }));

    // Refused requests are counted like any other.
    assert.equal((await startProof(w, { user: "user_owner", slug: "kopi-sintetis-tiga", reg: "IDM000456789" })).status, 429, "a third start");
    assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: granted }, { Origin: "https://evil.example" })).status, 403);
    assert.ok((await w.upload("user_owner", "upload_certificate", cancelled, budiCert())).status >= 400);
    assert.ok((await status("user_owner", "proof_id=bp_missing")).status < 500);
    assert.equal((await w.applicant(null, { action: "cancel", proof_id: granted })).status, 401);

    const turns = { [granted]: 0, [failing]: 0, [waiting]: 0 } as Record<string, number>;
    let base: Uint8Array | null = null;
    for (let run = 0; run < 48; run += 1) {
      clock.at(runAt(run));
      ok(await w.worker({ action: "maintenance_tick" }));
      for (let position = 0; position < 2; position += 1) {
        const lease = ok(await w.worker({ action: "claim_lease" })).lease;
        if (!lease) continue;
        const release = (reason: string) => w.worker({ action: "release_lease_retry", proof_id: lease.proof_id, lease_token: lease.lease_token, reason_code: reason });
        turns[lease.proof_id] += 1;
        if (lease.proof_id === granted && !base) {
          const result = await certificateResult(w, lease);
          ok(await w.worker(result.body));
          base = result.base;
        } else if (lease.proof_id === granted) {
          ok(await w.worker((await letterResult(w, lease)).body));
        } else {
          // The worker reads its input and the file before it can fail or be put off.
          ok(await fetchInput(w, lease));
          assert.equal((await fetchInput(w, lease, "certificate")).status, 200);
          ok(await release(lease.proof_id === failing ? "verifier_error" : "brand_reader_unavailable"));
        }
      }
      // The applicant looks, and returns the signed letter two hours after it was written.
      if (run === 3) ok(await status("user_owner", `proof_id=${granted}`));
      if (run === 4) {
        assert.ok(base, "the letter was written in an early run");
        ok(await w.upload("user_owner", "upload_signed_letter", granted, signLetter(base, "budi")), 202);
      }
      // Cleanup at its busiest: every file that is no longer needed falls due at once.
      if (run === 24) w.run("UPDATE brand_proof_files SET purge_due_at = datetime('now', '-1 minute') WHERE state = 'delete_pending'");
    }
    assert.equal(stateOf(w, granted), "granted");
    assert.equal(stateOf(w, failing), "unverified");
    assert.equal(turns[failing], BUDGET.INFRA_MAX_RETRIES);
    assert.equal(stateOf(w, waiting), "certificate_check", "a busy reader never ends a check");
    assert.ok(turns[waiting] >= 30, `put off and taken again all day: ${turns[waiting]}`);
    assert.equal(w.one("SELECT infra_retry_count AS n FROM brand_proofs WHERE id = ?", waiting).n, 0);

    // The day is closed before the next one's first request.
    const today = [...log];
    const bucket = () => bucketRow(w, `global:${DAY}`);
    const closed = bucket();
    const held = [...w.bucket.store.values()].reduce((n, file) => n + file.bytes.byteLength, 0);
    clock.at(`${NEXT_DAY}T00:19:05Z`);
    ok(await w.worker({ action: "maintenance_tick" }));
    assert.equal(bucketRow(w, `global:${NEXT_DAY}`).requests, 1, "rollover");
    assert.deepEqual(bucket(), closed);

    const sum = (key: "d1" | "rows" | "puts" | "gets" | "deletes" | "putBytes" | "getBytes" | "deletedBytes" | "reads" | "writes") =>
      today.reduce((n, entry) => n + entry[key], 0);
    // What was charged against what was done.
    assert.equal(closed.requests, today.length, "every request is counted once, refused ones included");
    assert.equal(closed.starts, 4);
    assert.deepEqual([closed.reads, closed.writes], [sum("reads"), sum("writes")], "the day's charges are its requests'");
    assert.ok(closed.reads <= BUDGET.D1_READS_DAY && closed.writes <= BUDGET.D1_WRITES_DAY);
    assert.ok(sum("putBytes") <= closed.bytes, `stored ${sum("putBytes")} within the ${closed.bytes} reserved`);
    assert.equal(sum("putBytes") - sum("deletedBytes"), held, "every byte stored is deleted or still held");
    for (const entry of today.filter((e) => e.kind === "maintenance_tick")) {
      assert.ok(entry.tick.d1Used <= BUDGET.MAINT_MAX_D1_CALLS && entry.tick.r2Used <= BUDGET.MAINT_MAX_R2_CALLS
        && entry.tick.totalUsed <= BUDGET.MAINT_MAX_TOTAL_CALLS, JSON.stringify(entry.tick));
      assert.ok(entry.deletes <= BUDGET.CLEANUP_PAGE_LIMIT, `deletes ${entry.deletes}`);
    }
    scanDetails(w, statements, scans);
    console.log(`day ${DAY}: ${today.length} requests (${today.filter((e) => e.status >= 400).length} refused), ${sum("d1")} D1 calls; `
      + `measured ${sum("rows")} rows changed, bytes stored/fetched/deleted ${sum("putBytes")}/${sum("getBytes")}/${sum("deletedBytes")}; `
      + `charged ${closed.reads} reads and ${closed.writes} writes, ${closed.bytes} bytes reserved`);
    return today;
  } finally {
    clock.restore();
  }
}

// The dearest work a scheduled run can meet, more of each than one run takes: finished checks whose private summaries
// fall due (with their challenge, attempt and file rows), badges to expire, stalled checks to time out, files to
// delete, two crashed checks to recover (one with its letter already stored), and a result sent twice.
async function peaks() {
  const w = await makeWorld();
  const clock = freeze(w, `${DAY}T00:05:00Z`);
  try {
    const statements = record(w);
    const { log } = meter(w);
    const ok = (res: any, code = 200) => { assert.equal(res.status, code, JSON.stringify(res.json)); return res.json; };
    const goods = "Jasa penyediaan makanan dan minuman, kafe dan restoran";
    const begin = async (user: string, slug: string, reg: string, pdf: Uint8Array) => {
      const id = ok(await startProof(w, { user, slug, reg }), 201).proof.id as string;
      ok(await w.upload(user, "upload_certificate", id, pdf), 202);
      return id;
    };
    const tick = async (run: number) => { clock.at(runAt(run)); return ok(await w.worker({ action: "maintenance_tick" })); };
    const lease = async () => { const taken = ok(await w.worker({ action: "claim_lease" })).lease; assert.ok(taken, "a lease"); return taken; };

    // A whole check, each of its two results sent twice as after a lost reply.
    const resent = await begin("user_owner", "kopi-sintetis", "IDM000123456", budiCert());
    await tick(0);
    const first = await certificateResult(w, await lease());
    ok(await w.worker(first.body));
    assert.equal(ok(await w.worker(first.body)).replayed, true);
    ok(await w.upload("user_owner", "upload_signed_letter", resent, signLetter(first.base, "budi")), 202);
    await tick(1);
    const second = await letterResult(w, await lease());
    ok(await w.worker(second.body));
    assert.equal(ok(await w.worker(second.body)).replayed, true);

    // Two checks taken and never answered.
    await begin("user_owner2", "kopi-sintetis-dua", "IDM000234567", pki().certPdf({ brand: "Kopi Sintetis Dua", reg: "IDM000234567", goods, holderLines: ["Budi Sintetis"] }));
    await begin("user_owner2", "merek-impostor", "IDM000345678", pki().certPdf({ brand: "Merek Impostor", reg: "IDM000345678", goods, holderLines: ["Budi Sintetis"] }));
    await tick(2);
    await certificateResult(w, await lease());
    await lease();

    // The backlog. Made-up rows in the states the sweeps look for.
    const hex = (c: string) => c.repeat(64);
    const past = "2020-01-01 00:00:00";
    const listing = (i: string) => {
      w.run("INSERT INTO franchises (id, brand_name, slug, category, subcategory, source_sheet, status, owner_user_id) VALUES (?, ?, ?, 'Makanan & Minuman', 'Kafe', 'FRANCHISOR', 'free', 'user_owner2')", `bg_fr_${i}`, `BG ${i}`, `bg-${i}`);
      w.run("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES (?, ?, 'site_franchisee_id', ?, 'published')", `bg_pub_${i}`, `bg_fr_${i}`, `bg-${i}`);
    };
    const proof = (i: string, columns: Record<string, unknown>) => {
      listing(i);
      const row = {
        id: `bg_${i}`, purpose: "badge", site_id: "site_franchisee_id", publication_id: `bg_pub_${i}`, franchise_id: `bg_fr_${i}`,
        requester_user_id: "user_owner2", target_slug: `bg-${i}`, material_generation: 1, snapshot_digest: "s", grant_type: "owner",
        created_at: past, updated_at: past, ...columns,
      };
      w.run(`INSERT INTO brand_proofs (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
    };
    const file = (i: string, proofId: string, role: string, state: string, due: string) => {
      const key = `bp/bg/${i}.pdf`;
      w.bucket.store.set(key, { bytes: new Uint8Array(100), version: "v" } as any);
      w.run("INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at) VALUES (?, ?, ?, ?, 100, ?, ?, ?)", `bg_f_${i}`, proofId, role, key, hex("a"), state, due);
    };
    const summaries = 60, expiring = 12, stalled = 12, files = 14;
    for (let i = 0; i < summaries; i += 1) {
      proof(`s${i}`, { state: "unverified", reason_code: "timeout", summary_purge_due_at: past, private_summary_json: "{}" });
      file(`s${i}`, `bg_s${i}`, "certificate", "deleted", past);
      w.run("INSERT INTO brand_proof_challenges (challenge_hash, proof_id, purpose, site_id, publication_id, requester_user_id, base_pdf_sha256, statement_digest, expires_at) VALUES (?, ?, 'badge', 'site_franchisee_id', ?, 'user_owner2', ?, ?, ?)",
        i.toString(16).padStart(64, "0"), `bg_s${i}`, `bg_pub_s${i}`, hex("b"), hex("c"), past);
      w.run("INSERT INTO brand_proof_settlements (proof_id, stage, lease_digest, operation_id, activation_version, material_generation, policy_version, due_at, outcome, settled_at) VALUES (?, 'certificate_check', ?, 'op', 1, 1, 'bp-vida-personal-name-v1', ?, 'obsolete', ?)",
        `bg_s${i}`, hex("d"), past, past);
    }
    for (let i = 0; i < expiring; i += 1) {
      proof(`e${i}`, {
        state: "granted", effective_end_at: past, name_match_registration: "IDM000999999", evidence_mode: "personal_name_match_v1",
        holder_kind: "individual", linkage_method: "certified_name_match", letter_profile: "vida-personal-v1", jurisdiction: "ID",
        certificate_sha256: hex("a"), base_pdf_sha256: hex("b"), signed_letter_sha256: hex("c"), statement_digest: hex("d"),
        challenge_hash: hex("e"), evidence_valid_until: "2027-01-01 00:00:00", decision_at: past,
      });
      file(`e${i}`, `bg_e${i}`, "signed_letter", "stored", "2030-01-01 00:00:00");
    }
    for (let i = 0; i < stalled; i += 1) {
      proof(`t${i}`, { state: "started", upload_deadline_at: past });
      file(`t${i}`, `bg_t${i}`, "certificate", "stored", "2030-01-01 00:00:00");
    }
    for (let i = 0; i < files; i += 1) file(`d${i}`, `bg_s${i}`, "base_letter", "delete_pending", past);

    // Runs until nothing is left, an hour after the leases so that they have run out.
    const remaining = () => w.one(`SELECT
      (SELECT COUNT(*) FROM brand_proofs WHERE summary_purge_due_at <= datetime('now'))
      + (SELECT COUNT(*) FROM brand_proofs WHERE state = 'granted' AND effective_end_at <= datetime('now'))
      + (SELECT COUNT(*) FROM brand_proofs WHERE id LIKE 'bg_t%' AND state = 'started')
      + (SELECT COUNT(*) FROM brand_proof_files WHERE state IN ('delete_pending', 'superseded') AND purge_due_at <= datetime('now')) AS n`).n;
    const done: any[] = [];
    for (let run = 4; run < 48 && (run < 8 || remaining() > 0); run += 1) done.push(await tick(run));
    const total = (key: string) => done.reduce((n, t) => n + t[key], 0);
    const top = (key: string) => Math.max(...done.map((t) => t[key]));
    assert.equal(remaining(), 0, "the backlog is drained");
    assert.deepEqual([top("expired_grants"), top("timed_out_revisions"), top("deleted_files"), top("purged_summaries")],
      [BUDGET.EXPIRY_PAGE_LIMIT, BUDGET.TIMEOUT_PAGE_LIMIT, BUDGET.CLEANUP_PAGE_LIMIT, 50], "each page was filled");
    assert.ok(total("reconciled_settlements") >= 2, `both crashed checks were recovered: ${total("reconciled_settlements")}`);
    for (const t of done) {
      assert.ok(t.budget_stats.d1Used <= BUDGET.MAINT_MAX_D1_CALLS && t.budget_stats.r2Used <= BUDGET.MAINT_MAX_R2_CALLS
        && t.budget_stats.totalUsed <= BUDGET.MAINT_MAX_TOTAL_CALLS, JSON.stringify(t.budget_stats));
    }
    scanDetails(w, statements, scans);
    const ticks = log.filter((e) => e.kind === "maintenance_tick");
    console.log(`full backlog: ${done.length} runs to drain; most in one run ${Math.max(...ticks.map((e) => e.d1))} D1 calls, `
      + `${Math.max(...ticks.map((e) => e.rows))} rows changed, ${Math.max(...ticks.map((e) => e.deletes))} deletes`);
    return log;
  } finally {
    clock.restore();
  }
}

// An estimate, not a bound: it multiplies the dearest request of each kind seen in these runs. A mix of work that was
// not run, or a larger one, could cost more.
function estimate(label: string, measured: Entry[], ceiling: number) {
  const kinds = new Map<string, Entry & { count: number }>();
  for (const entry of measured) {
    const worst = kinds.get(entry.kind) || { ...entry, d1: 0, rows: 0, puts: 0, gets: 0, deletes: 0, reads: 0, writes: 0, count: 0 };
    for (const key of ["d1", "rows", "puts", "gets", "deletes", "reads", "writes"] as const) worst[key] = Math.max(worst[key], entry[key]);
    worst.count += 1;
    kinds.set(entry.kind, worst);
  }
  console.log(`${label}\nrequest kind | times | most D1 calls | most rows changed | most charged reads/writes | most put/get/delete`);
  for (const [kind, k] of kinds) console.log(`${kind} | ${k.count} | ${k.d1} | ${k.rows} | ${k.reads}/${k.writes} | ${k.puts}/${k.gets}/${k.deletes}`);

  // 48 runs each at the dearest run measured, both positions of each used, every start used with all the applicant may
  // send for it, and every other request of the day spent on the dearest request that is not a scheduled run.
  const most = (key: "rows" | "d1", ...names: string[]) => Math.max(0, ...names.map((name) => kinds.get(name)?.[key] || 0));
  const day = (key: "rows" | "d1") => {
    const tick = most(key, "maintenance_tick");
    // One position: its claim and everything sent under that lease, a result sent twice.
    const position = most(key, "claim_lease") + Math.max(
      3 * most(key, "fetch_lease_input") + most(key, "upload_base_letter") + 2 * most(key, "submit_lease_result"),
      2 * most(key, "fetch_lease_input") + most(key, "release_lease_retry"),
    );
    const start = most(key, "applicant start") + most(key, "upload_certificate") + most(key, "upload_signed_letter") + most(key, "applicant cancel");
    const used = 48 + 96 + 4 * BUDGET.STARTS_GLOBAL_DAY;
    const other = (BUDGET.REQUESTS_GLOBAL_DAY - used) * Math.max(...[...kinds].filter(([kind]) => kind !== "maintenance_tick").map(([, k]) => k[key]));
    return 48 * tick + 96 * position + BUDGET.STARTS_GLOBAL_DAY * start + other;
  };
  console.log(`ESTIMATE, ${label}: ${day("rows")} rows changed (the account allows 100,000 written; D1 also bills index entries), ${day("d1")} D1 calls`);
  assert.ok(day("rows") < ceiling, `rows changed ${day("rows")}`);
  assert.ok(Math.max(...[...kinds.values()].map((k) => k.d1)) <= 50, "D1 calls of one request");
}

// Every SCAN step of every statement the runs prepared. No table may be walked whole.
function reportScans() {
  console.log("plan step | what it walks | statements");
  for (const [detail, { kind, sql }] of scans) console.log(`${detail} | ${kind} | ${sql.size}: ${[...sql][0]}`);
  assert.deepEqual([...scans].filter(([, v]) => v.kind === "table walk").map(([detail, v]) => `${detail}: ${[...v.sql][0]}`), []);
}

async function reserves() {
  const set = (w: World, column: string, value: number) => w.run(`UPDATE brand_proof_quota_buckets SET ${column} = ? WHERE bucket_key = ?`, value, `global:${day()}`);
  // [column, last value intake may reach, the same for signed-in cancellation, for scheduled cleanup]
  const limits = [
    ["requests_used", BUDGET.REQUESTS_GLOBAL_DAY - BUDGET.REQUESTS_RESERVE_DAY, BUDGET.REQUESTS_GLOBAL_DAY - BUDGET.REQUESTS_MAINT_FLOOR_DAY, BUDGET.REQUESTS_GLOBAL_DAY],
    ["d1_reads_used", BUDGET.D1_READS_DAY - BUDGET.RESERVE_MAINT_READS - BUDGET.RESERVE_CANCEL_READS, BUDGET.D1_READS_DAY - BUDGET.RESERVE_MAINT_READS, BUDGET.D1_READS_DAY],
    ["d1_writes_used", BUDGET.D1_WRITES_DAY - BUDGET.RESERVE_CLEANUP_WRITES - BUDGET.RESERVE_CANCEL_WRITES, BUDGET.D1_WRITES_DAY - BUDGET.RESERVE_CLEANUP_WRITES, BUDGET.D1_WRITES_DAY],
  ] as const;
  for (const [column, intake, cancel, cleanup] of limits) {
    const w = await makeWorld();
    const start = await startProof(w);
    assert.equal(start.status, 201, JSON.stringify(start.json));
    const id = start.json.proof.id as string;

    // Intake's share used up: nothing new comes in and the worker's claims stop; cancelling and cleanup go on.
    set(w, column, intake);
    const refused = await startProof(w, { user: "user_owner2", slug: "kopi-sintetis-dua", reg: "IDM000234567" });
    assert.deepEqual([refused.status, refused.json.error], [429, "ADMISSION_BUDGET_EXCEEDED"], column);
    assert.equal((await w.worker({ action: "claim_lease" })).status, 429, `${column}: claim`);
    assert.equal((await w.upload("user_owner", "upload_certificate", id, budiCert())).status, 429, `${column}: upload`);
    assert.equal(w.bucket.store.size, 0);
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200, `${column}: cleanup`);
    set(w, column, intake);
    assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: id })).status, 200, `${column}: cancel from its reserve`);

    // The cancellation share used up too: only cleanup.
    set(w, column, cancel);
    assert.equal((await w.applicant("user_owner", { action: "cancel", proof_id: id })).status, 429, `${column}: cancel`);
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200, `${column}: cleanup from its floor`);

    // Everything used: cleanup is refused too and the count does not move.
    set(w, column, cleanup);
    const before = bucketRow(w);
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 429, `${column}: all used`);
    assert.deepEqual(bucketRow(w), before);
  }
}

async function main() {
  const today = await wholeDay();
  console.log("ok whole day");
  const heavy = await peaks();
  console.log("ok full backlog, recovery and replies sent again");
  estimate("an ordinary busy day", today, 100000 / 4);
  // All 48 runs meeting full pages cannot happen with four starts a day; it is the pessimistic end.
  estimate("every run at the full-backlog cost", [...today, ...heavy], 100000 / 2);
  reportScans();
  await reserves();
  console.log("ok reserves");
  console.log("PASS: brand-proof costs");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
