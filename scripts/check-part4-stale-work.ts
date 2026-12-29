// Part 4: a start and each upload paused across the account's deletion, a change of participant or the expiry of
// its lease or deadline, through the shipped handlers (review finding P0-01, reverse ordering). Needs .venv-proof. Synthetic records only. No network access.
// Run from app/:  pnpm exec tsx scripts/check-part4-stale-work.ts
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { counter, erasureInputs } from "./_review-fixture";
import { budiCert, certificateResult, makeWorld, signLetter, startProof, takedownOpts, toCertificateLease, type World } from "./check-brand-proof-round6";

const req = createRequire(__filename);
const { eraseAccount } = req("../functions/_account-erasure.js");
const { BUDGET, drainBrandProofFileCleanup, reserveAndCreateFileSlot } = req("../functions/_brand-proof-core.js");

const { check, done } = counter();

// Runs `change` just before the first batch that contains a matching statement.
function before(w: World, match: RegExp, change: () => Promise<void> | void) {
  const real = w.db.batch;
  const state = { fired: false };
  w.db.batch = async (statements: any[]) => {
    if (!statements.some((statement) => match.test(statement.sql))) return real(statements);
    w.db.batch = real;
    state.fired = true;
    await change();
    return real(statements);
  };
  return state;
}

const erase = async (w: World) => {
  const result = await eraseAccount(w.db, "user_owner", await erasureInputs(w.db, "user_owner", "dummy-salt"));
  assert.equal(result.state, "committed", JSON.stringify(result));
};
const count = (w: World, sql: string) => Number(w.one(sql).n);
const work = (w: World) => ({
  files: count(w, "SELECT COUNT(*) n FROM brand_proof_files"),
  charged: count(w, "SELECT COALESCE(SUM(r2_bytes_reserved), 0) n FROM brand_proof_quota_buckets"),
  puts: w.bucket.counters.puts,
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const starts = (w: World) => count(w, "SELECT COALESCE(SUM(starts_used), 0) n FROM brand_proof_quota_buckets");

async function pausedStart() {
  const changes: Array<[string, (w: World) => Promise<void> | void]> = [
    ["deletion", erase],
    ["revoked identity", (w) => void w.run("UPDATE user_identities SET revoked_at = CURRENT_TIMESTAMP WHERE id = 'ident_owner'")],
    ["changed owner", (w) => void w.run("UPDATE franchises SET owner_user_id = 'user_owner2' WHERE id = 'fr_1'")],
    ["unpublished listing", (w) => void w.run("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE id = 'pub_1'")],
  ];
  for (const [name, change] of changes) {
    const w = await makeWorld();
    const hook = before(w, /INSERT INTO brand_proofs \(/, () => change(w));
    const res = await startProof(w);
    check(`start across ${name} is refused`, hook.fired && res.status === 409, `${res.status} ${JSON.stringify(res.json)}`);
    check(`start across ${name} records nothing and refunds`, count(w, "SELECT COUNT(*) n FROM brand_proofs") === 0 && starts(w) === 0, `starts=${starts(w)}`);
  }
  const clean = await makeWorld();
  const res = await startProof(clean);
  check("an undisturbed start succeeds", res.status === 201, `${res.status} ${JSON.stringify(res.json)}`);
}

async function pausedCertificate() {
  const w = await makeWorld();
  const proofId = (await startProof(w)).json.proof.id as string;
  let held: unknown = null;
  const hook = before(w, /INSERT INTO brand_proof_files/, async () => {
    await erase(w);
    held = work(w);
  });
  const res = await w.upload("user_owner", "upload_certificate", proofId, budiCert());
  check("certificate upload across deletion is refused", hook.fired && res.status === 409 && res.json.error === "REVISION_CANCELLED", `${res.status} ${JSON.stringify(res.json)}`);
  check("certificate upload records, charges and puts nothing", same(work(w), held), `${JSON.stringify(held)} -> ${JSON.stringify(work(w))}`);
}

async function pausedBaseLetter() {
  const w = await makeWorld();
  const { lease } = await toCertificateLease(w);
  let held: unknown = null;
  const hook = before(w, /INSERT INTO brand_proof_files/, async () => {
    await erase(w);
    held = work(w);
  });
  const { uploaded } = await certificateResult(w, lease);
  check("base letter upload across deletion is refused", hook.fired && uploaded?.status === 409, `${uploaded?.status} ${JSON.stringify(uploaded?.json)}`);
  check("base letter records, charges and puts nothing", same(work(w), held), `${JSON.stringify(held)} -> ${JSON.stringify(work(w))}`);
}

async function pausedSignedLetter() {
  const w = await makeWorld();
  const { proofId, lease } = await toCertificateLease(w);
  const certificate = await certificateResult(w, lease);
  assert.equal((await w.worker(certificate.body)).status, 200);
  let held: unknown = null;
  const hook = before(w, /INSERT INTO brand_proof_files/, async () => {
    await erase(w);
    held = work(w);
  });
  const res = await w.upload("user_owner", "upload_signed_letter", proofId, signLetter(certificate.base, "budi"));
  check("signed letter upload across deletion is refused", hook.fired && res.status === 409 && res.json.error === "REVISION_CANCELLED", `${res.status} ${JSON.stringify(res.json)}`);
  check("signed letter records, charges and puts nothing", same(work(w), held), `${JSON.stringify(held)} -> ${JSON.stringify(work(w))}`);
}

const TARGET = "user_owner2";
const suspendTarget = (w: World) => void w.run(`UPDATE users SET status = 'suspended' WHERE id = '${TARGET}'`);
const disown = (w: World) => void w.run("UPDATE franchises SET owner_user_id = NULL WHERE slug = 'merek-impostor'");

async function refusedStart(name: string, prepare: (w: World) => void, change: ((w: World) => void) | null) {
  const w = await makeWorld();
  prepare(w);
  const hook = change ? before(w, /INSERT INTO brand_proofs \(/, () => change(w)) : null;
  const res = await startProof(w, takedownOpts());
  check(`takedown start ${name} is refused`, (!hook || hook.fired) && res.status === 409, `${res.status} ${JSON.stringify(res.json)}`);
  check(`takedown start ${name} records nothing and keeps no charge`, count(w, "SELECT COUNT(*) n FROM brand_proofs") === 0 && starts(w) === 0, `starts=${starts(w)}`);
}

async function targetStarts() {
  await refusedStart("against a suspended owner", suspendTarget, null);
  await refusedStart("whose owner is suspended after the listing read", () => {}, suspendTarget);
  await refusedStart("whose ownerless listing gains an owner", disown,
    (w) => void w.run("UPDATE franchises SET owner_user_id = 'user_owner' WHERE slug = 'merek-impostor'"));
  for (const [name, prepare] of [["an active owner", () => {}], ["an ownerless listing", disown]] as const) {
    const w = await makeWorld();
    prepare(w);
    const res = await startProof(w, takedownOpts());
    check(`takedown start against ${name} succeeds`, res.status === 201 && starts(w) > 0, `${res.status} ${JSON.stringify(res.json)}`);
    const up = res.status === 201 ? await w.upload("user_complainant", "upload_certificate", res.json.proof.id, takedownOpts().cert) : null;
    check(`its certificate upload against ${name} succeeds`, up?.status === 202, `${up?.status} ${JSON.stringify(up?.json)}`);
  }
}

// The request begins in time and the clock passes the stored limit while its write waits.
const soon = (w: World, column: "lease_expires_at" | "upload_deadline_at") =>
  void w.run(`UPDATE brand_proofs SET ${column} = datetime('now', '+2 seconds')`);
const lapse = (w: World, column: "lease_expires_at" | "upload_deadline_at") => async () => {
  await new Promise((resolve) => setTimeout(resolve, 3100));
  assert.equal(w.one(`SELECT ${column} < datetime('now') AS past FROM brand_proofs`).past, 1);
};
const BASE_DIGEST = "b".repeat(64);
const baseLetters = (w: World) => w.rows("SELECT state FROM brand_proof_files WHERE role = 'base_letter' ORDER BY state").map((row: any) => row.state).join(",");

async function expired(name: string, w: World, column: "lease_expires_at" | "upload_deadline_at", send: () => Promise<any>) {
  soon(w, column);
  let held: unknown = null;
  const hook = before(w, /INSERT INTO brand_proof_files/, async () => {
    await lapse(w, column)();
    held = work(w);
  });
  const res = await send();
  check(`${name} is refused`, hook.fired && res.status === 409 && res.json.error === "REVISION_CANCELLED", `${res.status} ${JSON.stringify(res.json)}`);
  check(`${name} records, charges and puts nothing`, same(work(w), held), `${JSON.stringify(held)} -> ${JSON.stringify(work(w))}`);
}

async function expiredAtWrite() {
  const certificate = await makeWorld();
  const proofId = (await startProof(certificate)).json.proof.id as string;
  await expired("certificate upload past its deadline at the write", certificate, "upload_deadline_at",
    () => certificate.upload("user_owner", "upload_certificate", proofId, budiCert()));

  for (const column of ["lease_expires_at", "upload_deadline_at"] as const) {
    const w = await makeWorld();
    const { proofId: id, lease } = await toCertificateLease(w);
    await expired(`base letter past its ${column} at the write`, w, column, () => w.workerUploadBase(id, lease.lease_token, budiCert(), BASE_DIGEST));
  }

  const letter = await makeWorld();
  const { proofId: letterId, lease } = await toCertificateLease(letter);
  const result = await certificateResult(letter, lease);
  assert.equal((await letter.worker(result.body)).status, 200);
  const signed = signLetter(result.base, "budi");
  await expired("signed letter past its deadline at the write", letter, "upload_deadline_at",
    () => letter.upload("user_owner", "upload_signed_letter", letterId, signed));
}

// A new base letter replaces an unattached one only in the batch that admits the replacement.
const OLD_SLOT = "SELECT * FROM brand_proof_files WHERE id = ?";
const outstanding = (w: World) => count(w, "SELECT COALESCE(SUM(r2_bytes_outstanding), 0) n FROM brand_proof_quota_buckets");
const asDifferent = (bytes: Uint8Array) => {
  const copy = new Uint8Array(bytes.length + 1);
  copy.set(bytes);
  copy[bytes.length] = 10;
  return copy;
};

async function withBaseLetter() {
  const w = await makeWorld();
  const { proofId, lease } = await toCertificateLease(w);
  const first = await w.workerUploadBase(proofId, lease.lease_token, budiCert(), BASE_DIGEST);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const oldId = first.json.base_file_id as string;
  const replace = () => w.workerUploadBase(proofId, lease.lease_token, asDifferent(budiCert()), BASE_DIGEST);
  return { w, proofId, oldId, replace };
}

type Replacement = {
  name: string;
  column?: "lease_expires_at" | "upload_deadline_at";
  change?: (w: World, proofId: string, oldId: string) => void;
  refused: (res: any) => boolean;
};

async function supersede() {
  const cases: Replacement[] = [
    ...(["lease_expires_at", "upload_deadline_at"] as const).map((column) => ({
      name: `past its ${column}`, column, refused: (res: any) => res.status === 409 && res.json.error === "REVISION_CANCELLED",
    })),
    {
      name: "over a changed old slot",
      change: (w, _proofId, oldId) => void w.run("UPDATE brand_proof_files SET object_version = 'changed' WHERE id = ?", oldId),
      refused: (res) => res.status === 409 && res.json.error === "DUPLICATE_FILE_SLOT",
    },
    {
      name: "after a challenge was attached",
      change: (w, proofId) => void w.run(
        `INSERT INTO brand_proof_challenges (challenge_hash, proof_id, purpose, site_id, publication_id, requester_user_id, base_pdf_sha256, statement_digest, expires_at)
         SELECT ?, id, purpose, site_id, publication_id, requester_user_id, ?, ?, datetime('now', '+1 day') FROM brand_proofs WHERE id = ?`,
        "c".repeat(64), "d".repeat(64), "e".repeat(64), proofId),
      refused: (res) => res.status === 409 && res.json.error === "DUPLICATE_FILE_SLOT",
    },
    {
      name: "over the storage cap",
      change: (w) => void w.run("UPDATE brand_proof_quota_buckets SET r2_bytes_outstanding = ? WHERE bucket_key = 'storage:global'", BUDGET.R2_BYTES_HARD_CAP),
      refused: (res) => res.status === 429 && res.json.error === "STORAGE_CAP_EXCEEDED",
    },
    {
      name: "whose insert fails",
      change: (w) => void w.run("CREATE TRIGGER t_fail_slot BEFORE INSERT ON brand_proof_files BEGIN SELECT RAISE(ABORT, 'injected'); END"),
      refused: (res) => res.status >= 500 && res.json.success === false,
    },
  ];
  for (const { name, column, change, refused } of cases) {
    const { w, proofId, oldId, replace } = await withBaseLetter();
    if (column) soon(w, column);
    let held: unknown = null;
    const state = () => ({ old: w.one(OLD_SLOT, oldId), work: work(w), outstanding: outstanding(w) });
    const original = w.one(OLD_SLOT, oldId);
    const hook = before(w, /INSERT INTO brand_proof_files/, async () => {
      if (column) await lapse(w, column)();
      change?.(w, proofId, oldId);
      held = state();
    });
    const res = await replace();
    check(`replacement ${name} is refused`, hook.fired && refused(res), `${res.status} ${JSON.stringify(res.json)}`);
    const old = w.one(OLD_SLOT, oldId);
    check(`replacement ${name} keeps the old letter and its due time`,
      old.state === "stored" && old.purge_due_at === original.purge_due_at && old.updated_at === original.updated_at, `${old.state} ${old.purge_due_at}`);
    check(`replacement ${name} adds no file, put or charge`, same(state(), held), `${JSON.stringify(held)} -> ${JSON.stringify(state())}`);
    const deletes = w.bucket.counters.deletes;
    await drainBrandProofFileCleanup(w.db, w.bucket, { limit: 5 });
    check(`replacement ${name}: an immediate drain deletes nothing`, w.bucket.counters.deletes === deletes && same(state(), held), `${w.bucket.counters.deletes - deletes}`);
  }

  const { w, oldId, replace } = await withBaseLetter();
  const hook = before(w, /INSERT INTO brand_proof_files/, () => {});
  const res = await replace();
  check("a live replacement retires the old base letter", hook.fired && res.status === 201 && baseLetters(w) === "stored,superseded", `${res.status} ${baseLetters(w)}`);
  await drainBrandProofFileCleanup(w.db, w.bucket, { limit: 5 });
  check("the drain then removes only the retired letter", baseLetters(w) === "deleted,stored" && w.one(OLD_SLOT, oldId).state === "deleted", baseLetters(w));
}

// Only a base letter under a running lease may name a slot to replace.
async function replacementScope() {
  const { w, proofId, oldId } = await withBaseLetter();
  const old = w.one(OLD_SLOT, oldId);
  const replacement = { id: oldId, state: old.state, sha256: old.sha256, receiptSha256: old.receipt_sha256, objectVersion: old.object_version };
  const expected = { state: "certificate_check", requesterUserId: "user_owner", identityId: "ident_owner", targetOwnerUserId: null, leaseToken: "dummy-lease" };
  for (const [name, extra] of [
    ["another role", { role: "certificate", expected }],
    ["no expected lease", { role: "base_letter", expected: { ...expected, leaseToken: undefined } }],
    ["no expectation at all", { role: "base_letter", expected: null }],
  ] as const) {
    const held = work(w);
    const result = await reserveAndCreateFileSlot(w.db, {
      fileId: "bpf_dummy", proofId, objectKey: "bp/dummy/1.pdf", sizeBytes: 10, sha256: "a".repeat(64), purgeDueAt: "2099-01-01 00:00:00", replacement, ...extra,
    });
    check(`a replacement with ${name} is rejected before any write`, result.reason === "invalid_replacement" && same(work(w), held) && same(w.one(OLD_SLOT, oldId), old), JSON.stringify(result));
  }
}

// The guards these paths run look rows up by index.
async function plans() {
  const w = await makeWorld();
  const seen = new Map<string, unknown[]>();
  const keep = (sql: string, bound: unknown[]) => {
    if (/INSERT INTO review_commit_guards|SET state = 'superseded'/.test(sql)) seen.set(sql, bound);
  };
  const batch = w.db.batch;
  w.db.batch = async (statements: any[]) => {
    for (const statement of statements) keep(statement.sql, statement.bound);
    return batch(statements);
  };
  const prepare = w.db.prepare;
  w.db.prepare = (sql: string) => {
    const statement = prepare(sql);
    return { ...statement, bind: (...args: unknown[]) => { keep(sql, args); return statement.bind(...args); } };
  };
  assert.equal((await startProof(w, takedownOpts())).status, 201);
  const { proofId, lease } = await toCertificateLease(w);
  assert.equal((await w.workerUploadBase(proofId, lease.lease_token, budiCert(), BASE_DIGEST)).status, 201);
  assert.equal((await w.workerUploadBase(proofId, lease.lease_token, asDifferent(budiCert()), BASE_DIGEST)).status, 201);
  const scans: string[] = [];
  for (const [sql, bound] of seen) {
    for (const row of w.rows(`EXPLAIN QUERY PLAN ${sql}`, ...bound)) {
      if (/^SCAN (?!CONSTANT ROW)/.test(row.detail)) scans.push(`${row.detail} in ${sql.replace(/\s+/g, " ").slice(0, 120)}`);
    }
  }
  const guards = [...seen.keys()].join("\n");
  check("the start, slot and replacement guards were all planned",
    /franchise_site_publications p ON/.test(guards) && /bp\.upload_deadline_at/.test(guards) && /SET state = 'superseded'/.test(guards), String(seen.size));
  check("none of them scans a table", scans.length === 0, scans.join(" | "));
  const plan = (match: RegExp) => [...seen].filter(([sql]) => match.test(sql))
    .map(([sql, bound]) => w.rows(`EXPLAIN QUERY PLAN ${sql}`, ...bound).map((row: any) => row.detail).join("; ")).join(" | ");
  const captured = plan(/f\.object_version IS \?/);
  check("the captured-slot guard looks up the slot and the challenge by index",
    /SEARCH f USING (COVERING )?INDEX \S+ \((id|proof_id)=\?/.test(captured) && /SEARCH c USING (COVERING )?INDEX \S+ \(proof_id=\?/.test(captured), captured);
  const retired = plan(/SET state = 'superseded'/);
  check("the retirement updates by id", /SEARCH brand_proof_files USING INDEX \S+ \(id=\?/.test(retired), retired);
}

async function main() {
  for (const test of [pausedStart, pausedCertificate, pausedBaseLetter, pausedSignedLetter, targetStarts, expiredAtWrite, supersede, replacementScope, plans]) {
    try {
      await test();
    } catch (error: any) {
      check(`${test.name} ran`, false, String(error?.stack || error).slice(0, 900));
    }
  }
  done();
}
main();
