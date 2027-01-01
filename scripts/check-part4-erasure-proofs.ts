// Part 4: account deletion together with brand-proof records and private files (review finding P0-01).
// Real schema in memory, real handlers, fake private storage. Test data only. No network access.
// Run from app/:  pnpm exec tsx scripts/check-part4-erasure-proofs.ts
import { createRequire } from "node:module";
import { allowEarlierGrantRows } from "./db-fixtures";

import { counter, d1, erasureInputs, makeDb, snapshot } from "./_review-fixture";
import { createFakeR2Bucket } from "./brand-proof-harness";

const req = createRequire(__filename);
const { eraseAccount, buildErasurePlan } = req("../functions/_account-erasure.js");
const core = req("../functions/_brand-proof-core.js");

const { check, done } = counter();
const SITE = "site_franchisee_id";
const PAST = "2026-01-01 00:00:00";
const FUTURE = "2099-01-01 00:00:00";

const PROOF_STATES = [
  "started", "certificate_check", "awaiting_signature", "letter_check", "granted", "hidden", "unverified",
  "cancelled", "superseded", "expired", "withdrawn", "invalidated", "erased",
];
const FILE_STATES = ["put_in_flight", "reserved", "stored", "superseded", "delete_pending", "delete_failed", "deleted"];

function seed() {
  const db = makeDb();
  allowEarlierGrantRows(db);
  for (const id of ["u", "v", "w", "x"]) {
    db.exec(`INSERT INTO users(id, clerk_user_id, primary_email, status) VALUES ('${id}','${id}1','${id}@example.invalid','active')`);
    db.exec(`INSERT INTO user_identities(id, user_id, provider, app_key, clerk_user_id, link_basis, email_at_link)
             VALUES ('ident_${id}','${id}','clerk','franchisee','${id}1','first_identity','${id}@example.invalid')`);
    db.exec(`INSERT INTO franchises(id, brand_name, slug, source_sheet, status, owner_user_id) VALUES ('fr_${id}','Dummy ${id}','dummy-${id}','FRANCHISOR','free','${id}')`);
    db.exec(`INSERT INTO franchise_site_publications(id, franchise_id, site_id, slug, publication_status) VALUES ('pub_${id}','fr_${id}','${SITE}','dummy-${id}','published')`);
  }
  return db;
}

function addProof(db: any, id: string, requester: string, target: string | null, proofState = "started", options: { listing?: string; purpose?: string } = {}) {
  const listing = options.listing || target || requester;
  const purpose = options.purpose || "takedown";
  db.prepare(
    `INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, requester_identity_id,
       target_owner_user_id, target_slug, material_generation, snapshot_digest, grant_type, state, challenge_hash,
       certificate_sha256, private_summary_json, summary_purge_due_at, holder_display_name)
     VALUES (?, ?, '${SITE}', ?, ?, ?, ?, ?, ?, 1, 'dummy-digest', 'takedown_owner', ?, ?, 'dummy-sha', '{"note":"PRIVATE-MARKER"}', '${FUTURE}', 'Dummy Holder')`,
  ).run(id, purpose, `pub_${listing}`, `fr_${listing}`, requester, `ident_${requester}`, target, `dummy-${listing}`, proofState, `hash_${id}`);
}

function addFile(db: any, id: string, proofId: string, fileState: string, role = "certificate", size = 100) {
  db.prepare(
    `INSERT INTO brand_proof_files (id, proof_id, role, object_key, object_version, size_bytes, sha256, receipt_sha256, state, purge_due_at, last_error)
     VALUES (?, ?, ?, ?, 'v1', ?, 'dummy-sha', 'dummy-receipt', ?, '${FUTURE}', 'dummy-error')`,
  ).run(id, proofId, role, `proof/${proofId}/${id}`, size, fileState);
}

function addChallenge(db: any, proofId: string, requester: string, listing: string) {
  db.prepare(
    `INSERT INTO brand_proof_challenges (challenge_hash, proof_id, purpose, site_id, publication_id, requester_user_id, base_pdf_sha256, statement_digest, expires_at)
     VALUES (?, ?, 'takedown', '${SITE}', ?, ?, 'dummy-pdf', 'dummy-statement', '${FUTURE}')`,
  ).run(`challenge_${proofId}`, proofId, `pub_${listing}`, requester);
}

const one = (db: any, sql: string, ...params: any[]) => db.prepare(sql).get(...params) as any;
const many = (db: any, sql: string, ...params: any[]) => db.prepare(sql).all(...params) as any[];
const erase = async (db: any, userId: string, hooks = {}) => {
  const adapter = d1(db, hooks);
  const inputs = await erasureInputs(d1(db), userId, "dummy-salt");
  // A refused guard makes the batch throw; the account handler turns that into a conflict answer.
  try {
    return { adapter, result: await eraseAccount(adapter, userId, inputs) };
  } catch (error: any) {
    return { adapter, result: { state: "refused", reason: String(error?.message || error) } };
  }
};
const residue = (db: any, ids: string[]) => {
  const list = ids.map((id) => `'${id}'`).join(",");
  return {
    proofs: one(db, `SELECT COUNT(*) n FROM brand_proofs WHERE id IN (${list}) AND (private_summary_json IS NOT NULL
      OR certificate_sha256 IS NOT NULL OR challenge_hash IS NOT NULL OR holder_display_name IS NOT NULL
      OR requester_identity_id IS NOT NULL)`).n,
    files: one(db, `SELECT COUNT(*) n FROM brand_proof_files WHERE proof_id IN (${list}) AND (sha256 <> 'purged'
      OR receipt_sha256 IS NOT NULL OR object_version IS NOT NULL OR last_error IS NOT NULL)`).n,
    challenges: one(db, `SELECT COUNT(*) n FROM brand_proof_challenges WHERE proof_id IN (${list})`).n,
  };
};
const CLEAN = JSON.stringify({ proofs: 0, files: 0, challenges: 0 });

async function coverage() {
  // Requester only, target only, both, and an unrelated control.
  const db = seed();
  addProof(db, "as_requester", "u", "w");
  addProof(db, "as_target", "v", "u");
  addProof(db, "as_both", "u", "u", "started", { purpose: "badge" });
  addProof(db, "unrelated", "x", "w");
  for (const id of ["as_requester", "as_target", "as_both", "unrelated"]) addFile(db, `f_${id}`, id, "stored");
  addChallenge(db, "as_requester", "u", "w");
  addChallenge(db, "unrelated", "x", "w");
  db.exec(`INSERT INTO legacy_declaration_holds (franchise_id, review_id, site_id) VALUES ('fr_x','rev_hold','${SITE}')`);
  const before = JSON.stringify(one(db, "SELECT * FROM brand_proofs WHERE id = 'unrelated'"));
  const { result } = await erase(db, "u");
  check("erasure commits", result.state === "committed", JSON.stringify(result));
  const ids = ["as_requester", "as_target", "as_both"];
  check("own proofs scrubbed", JSON.stringify(residue(db, ids)) === CLEAN, JSON.stringify(residue(db, ids)));
  check("open proofs erased", many(db, "SELECT state FROM brand_proofs WHERE id <> 'unrelated'").every((row) => row.state === "erased"));
  check("files queued for the private drain", many(db, "SELECT state, purge_due_at FROM brand_proof_files WHERE proof_id <> 'unrelated'")
    .every((row) => row.state === "delete_pending" && row.purge_due_at < FUTURE));
  check("unrelated proof unchanged", JSON.stringify(one(db, "SELECT * FROM brand_proofs WHERE id = 'unrelated'")) === before);
  check("unrelated file and challenge unchanged", one(db, "SELECT state FROM brand_proof_files WHERE id = 'f_unrelated'").state === "stored"
    && one(db, "SELECT COUNT(*) n FROM brand_proof_challenges WHERE proof_id = 'unrelated'").n === 1);
  check("unrelated hold kept", one(db, "SELECT COUNT(*) n FROM legacy_declaration_holds WHERE franchise_id = 'fr_x'").n === 1);
  check("no private key in the public outbox", one(db, "SELECT COUNT(*) n FROM asset_cleanup_outbox WHERE r2_key LIKE 'proof/%'").n === 0);

  const empty = seed();
  const none = await erase(empty, "u");
  check("erasure with no proofs commits", none.result.state === "committed", JSON.stringify(none.result));
}

async function states() {
  // Every proof state and every file state.
  const db = seed();
  for (const [index, proofState] of PROOF_STATES.entries()) {
    const listing = `l${index}`;
    db.exec(`INSERT INTO franchises(id, brand_name, slug, source_sheet, status, owner_user_id) VALUES ('fr_${listing}','Dummy ${listing}','dummy-${listing}','FRANCHISOR','free','w')`);
    db.exec(`INSERT INTO franchise_site_publications(id, franchise_id, site_id, slug, publication_status) VALUES ('pub_${listing}','fr_${listing}','${SITE}','dummy-${listing}','published')`);
    addProof(db, `p_${proofState}`, "u", "w", proofState, { listing });
  }
  const liveRole: Record<string, string> = { put_in_flight: "base_letter", stored: "signed_letter" };
  for (const fileState of FILE_STATES) addFile(db, `f_${fileState}`, "p_cancelled", fileState, liveRole[fileState] || "certificate");
  const { result } = await erase(db, "u");
  check("erasure across all states commits", result.state === "committed", JSON.stringify(result));
  const after = new Map(many(db, "SELECT id, state FROM brand_proofs").map((row) => [row.id, row.state]));
  const erasedStates = ["started", "certificate_check", "awaiting_signature", "letter_check", "granted"];
  check("open and granted states become erased", erasedStates.every((s) => after.get(`p_${s}`) === "erased"), JSON.stringify([...after]));
  const keptStates = PROOF_STATES.filter((s) => !erasedStates.includes(s));
  check("terminal and hidden states preserved", keptStates.every((s) => after.get(`p_${s}`) === s), JSON.stringify([...after]));
  const files = new Map(many(db, "SELECT id, state, sha256, cancel_requested_at FROM brand_proof_files").map((row) => [row.id, row]));
  check("stored, reserved and superseded files queued", ["reserved", "stored", "superseded"].every((s) => files.get(`f_${s}`).state === "delete_pending"));
  check("pending, failed and deleted files keep their state", ["delete_pending", "delete_failed", "deleted"].every((s) => files.get(`f_${s}`).state === s));
  check("in-flight put marked cancelled", files.get("f_put_in_flight").state === "put_in_flight" && !!files.get("f_put_in_flight").cancel_requested_at);
  check("all file digests purged", [...files.values()].every((row) => row.sha256 === "purged"));
}

async function grantedBadge() {
  const db = seed();
  addProof(db, "badge_u", "u", "u", "started", { purpose: "badge" });
  db.exec("UPDATE brand_proofs SET grant_type = 'owner' WHERE id = 'badge_u'");
  db.exec(`INSERT INTO brand_proof_generations (site_id, publication_id, franchise_id, generation) VALUES ('${SITE}','pub_u','fr_u',1)`);
  db.exec("UPDATE brand_proofs SET state = 'granted', operation_token = 'bp_grant' WHERE id = 'badge_u'");
  const { result } = await erase(db, "u");
  check("erasure with an active badge commits", result.state === "committed", JSON.stringify(result));
  const proof = one(db, "SELECT state, reason_code, operation_token FROM brand_proofs WHERE id = 'badge_u'");
  check("badge erased before material triggers", proof.state === "erased" && proof.reason_code === "account_erased" && proof.operation_token !== "bp_grant", JSON.stringify(proof));
  const receipt = one(db, "SELECT * FROM brand_proof_rebuild_receipts WHERE proof_id = 'badge_u' AND operation_token = ?", proof.operation_token);
  check("exact receipt written", receipt?.effect === "erased", JSON.stringify(receipt));
  const request = receipt && one(db, "SELECT * FROM site_rebuild_requests WHERE id = ?", receipt.rebuild_request_id);
  check("receipt links a pending erasure rebuild", request?.reason === "brand_proof_erased" && request?.entity_id === "badge_u" && request?.status === "pending", JSON.stringify(request));
}

async function limits() {
  const db = seed();
  for (let i = 0; i < 99; i += 1) {
    addProof(db, `many_${i}`, "u", "w", "cancelled", { listing: "w" });
    addFile(db, `mf_${i}`, `many_${i}`, "stored");
  }
  const { result } = await erase(db, "u");
  check("99 proofs erase within the variable limit", result.state === "committed", JSON.stringify(result));
  check("99 files queued", one(db, "SELECT COUNT(*) n FROM brand_proof_files WHERE state = 'delete_pending'").n === 99);

  // One over a plan limit is deferred before any write.
  const over = seed();
  addProof(over, "p0", "u", "w", "cancelled");
  for (let i = 0; i < 1; i += 1) addFile(over, `of_${i}`, "p0", "deleted");
  over.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
    INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at)
    SELECT 'bulk_' || i, 'p0', 'certificate', 'proof/p0/bulk_' || i, 1, 'dummy-sha', 'deleted', '${FUTURE}' FROM n`);
  const before = snapshot(over);
  const deferred = await erase(over, "u");
  check("oversized proof record set defers", deferred.result.state === "deferred" && deferred.result.reason === "too_many_rows", JSON.stringify(deferred.result));
  check("deferred erasure writes nothing", snapshot(over) === before);
}

// Numbered rows in one statement: `body` is an INSERT ... SELECT reading i from n.
const repeat = (db: any, count: number, body: string) =>
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) ${body} FROM n`);

const bulkProofs = (db: any, count: number) => repeat(db, count, `INSERT INTO brand_proofs (id, purpose, site_id, publication_id,
  franchise_id, requester_user_id, target_slug, material_generation, snapshot_digest, grant_type, state)
  SELECT 'bp' || i, 'takedown', '${SITE}', 'pub_w', 'fr_w', 'u', 'dummy-w', 1, 'dummy', 'takedown_owner', 'cancelled'`);
const bulkAudit = (db: any, count: number) => repeat(db, count,
  "INSERT INTO audit_events (id, actor_user_id, action, entity_type) SELECT 'a' || i, 'u', 'sample', 'sample'");

// Captured rows and their packed bytes, read off the planner's own answers.
async function measure(db: any, userId: string) {
  const adapter = d1(db);
  const seen = { rows: 0, bytes: 0, proofDetails: 0 };
  const prepare = adapter.prepare;
  adapter.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (sql.includes(" AS g, json_array(")) {
      const all = statement.all;
      statement.all = async () => {
        const answer = await all();
        for (const row of answer.results as any[]) {
          seen.rows += 1;
          seen.bytes += Buffer.byteLength(row.r);
          if (row.g === "proofDetails") seen.proofDetails = Buffer.byteLength(row.r);
        }
        return answer;
      };
    }
    return statement;
  };
  const plan = await buildErasurePlan(adapter, userId, await erasureInputs(d1(db), userId, "dummy-salt"));
  return { ...seen, plan };
}

async function verdict(label: string, db: any, reason: string | null) {
  const before = snapshot(db);
  if (!reason) {
    const { plan } = await measure(db, "u");
    return check(`${label} is accepted`, plan.state === "ready", JSON.stringify({ state: plan.state, reason: plan.reason }));
  }
  const { adapter, result } = await erase(db, "u");
  check(`${label} is deferred as ${reason}, writing nothing`,
    result.state === "deferred" && result.reason === reason && adapter.state.batches === 0 && snapshot(db) === before, JSON.stringify(result));
}

async function boundaries() {
  for (const [count, reason] of [[500, null], [501, "too_many_rows"]] as const) {
    const db = seed();
    bulkProofs(db, count);
    await verdict(`${count} proofs`, db, reason);
  }
  for (const [count, reason] of [[2000, null], [2001, "too_many_rows"]] as const) {
    const db = seed();
    bulkAudit(db, count);
    await verdict(`${count} audit records`, db, reason);
  }

  // All captured rows together: every group inside its own limit.
  const many = () => {
    const db = seed();
    bulkAudit(db, 2000);
    repeat(db, 2000, "INSERT INTO notification_email_queue (id, user_id, to_email, subject, body_text, status) SELECT 'm' || i, 'u', 'u@example.invalid', 's', 'b', 'cancelled'");
    repeat(db, 500, "INSERT INTO user_membership_events (id, user_id, status) SELECT 'e' || i, 'u', 'free'");
    repeat(db, 500, "INSERT INTO user_status_events (id, user_id, status) SELECT 's' || i, 'u', 'active'");
    bulkProofs(db, 400);
    return db;
  };
  const base = (await measure(many(), "u")).rows;
  for (const [total, reason] of [[6000, null], [6001, "too_large"]] as const) {
    const db = many();
    repeat(db, total - base, `INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at)
      SELECT 'f' || i, 'bp1', 'certificate', 'proof/bp1/' || i, 1, 'dummy', 'deleted', '${FUTURE}'`);
    await verdict(`${total} rows in all (${total - base} files)`, db, reason);
  }

  // One bound list, then all captured bytes, at and one past their limits.
  for (const [kind, limit, proofs] of [["one binding", 1000000, 1], ["all captured", 4000000, 5]] as const) {
    const padded = (size: number) => {
      const db = seed();
      bulkProofs(db, proofs);
      db.prepare("UPDATE brand_proofs SET private_summary_json = ?").run("x".repeat(Math.floor(size / proofs)));
      db.prepare("UPDATE brand_proofs SET private_summary_json = private_summary_json || ? WHERE id = 'bp1'").run("x".repeat(size % proofs));
      return db;
    };
    const small = await measure(padded(1000 * proofs), "u");
    // A bound list is the packed rows inside one JSON array.
    const measured = kind === "one binding" ? small.proofDetails + 2 : small.bytes;
    for (const [total, reason] of [[limit, null], [limit + 1, "too_large"]] as const) {
      await verdict(`${total} bytes in ${kind}`, padded(1000 * proofs + total - measured), reason);
    }
  }

  // The 400-statement ceiling: 69 grants, then one guard pair, then one queued message to scrub.
  const { commitGuardStatements, decisionToken } = req("../functions/_review-guards.js");
  const grants = async (guard: boolean, mail: boolean) => {
    const db = seed();
    repeat(db, 69, "INSERT INTO franchises (id, brand_name, slug, status, source_sheet) SELECT 'g' || i, 'G' || i, 'grant-' || i, 'free', 'FRANCHISOR'");
    repeat(db, 69, `INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) SELECT 'gp' || i, 'g' || i, '${SITE}', 'grant-' || i, 'published'`);
    repeat(db, 69, `INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_slug,
      material_generation, snapshot_digest, grant_type, state) SELECT 'bp' || i, 'badge', '${SITE}', 'gp' || i, 'g' || i, 'u', 'grant-' || i, 1, 'dummy', 'owner', 'granted'`);
    if (mail) db.exec("INSERT INTO notification_email_queue (id, user_id, to_email, subject, body_text, status) VALUES ('m1','u','u@example.invalid','s','b','cancelled')");
    const adapter = d1(db);
    const inputs = await erasureInputs(d1(db), "u", "dummy-salt");
    if (guard) Object.assign(inputs, { guardStatements: commitGuardStatements(adapter, decisionToken(), "1=1", []) });
    const before = snapshot(db);
    const result = await eraseAccount(adapter, "u", inputs);
    return { result, adapter, unchanged: snapshot(db) === before };
  };
  const plain = await grants(false, false);
  check("69 grants commit in 398 statements", plain.result.state === "committed" && plain.adapter.state.steps === 398, `${plain.result.state} ${plain.adapter.state.steps}`);
  const atLimit = await grants(true, false);
  check("400 statements commit", atLimit.result.state === "committed" && atLimit.adapter.state.steps === 400, `${atLimit.result.state} ${atLimit.adapter.state.steps}`);
  const overLimit = await grants(true, true);
  check("401 statements are deferred as too_large without a batch",
    overLimit.result.state === "deferred" && overLimit.result.reason === "too_large" && overLimit.adapter.state.batches === 0 && overLimit.unchanged, JSON.stringify(overLimit.result));
}

function raceFixture() {
  const db = seed();
  addProof(db, "race", "u", "w");
  addFile(db, "race_file", "race", "stored");
  addChallenge(db, "race", "u", "w");
  return db;
}

async function races() {
  const mutations: Array<[string, (db: any) => void]> = [
    ["proof inserted", (db) => addProof(db, "late", "v", "u")],
    ["proof state changed", (db) => db.exec("UPDATE brand_proofs SET state = 'cancelled' WHERE id = 'race'")],
    ["proof reparented", (db) => db.exec("UPDATE brand_proofs SET requester_user_id = 'v', target_owner_user_id = 'w' WHERE id = 'race'")],
    ["file inserted", (db) => addFile(db, "late_file", "race", "put_in_flight", "signed_letter")],
    ["file replaced", (db) => db.exec("UPDATE brand_proof_files SET object_version = 'v2' WHERE id = 'race_file'")],
    ["challenge consumed", (db) => db.exec("UPDATE brand_proof_challenges SET consumed_at = CURRENT_TIMESTAMP")],
    ["challenge removed", (db) => db.exec("DELETE FROM brand_proof_challenges")],
  ];
  for (const [name, mutate] of mutations) {
    const db = raceFixture();
    let after = "";
    const { result } = await erase(db, "u", {
      beforeBatch: () => {
        if (after) return;
        mutate(db);
        after = snapshot(db);
      },
    });
    const now = snapshot(db);
    let at = 0;
    while (at < now.length && now[at] === after[at]) at += 1;
    check(`${name} before commit rolls everything back`, result.state !== "committed" && after !== "" && now === after,
      `${result.state} ${result.reason} ${now === after ? "" : `differs: ${after.slice(at - 200, at + 100)} -> ${now.slice(at - 200, at + 100)}`}`);
  }

  const aborted = raceFixture();
  const before = snapshot(aborted);
  let statements = 0;
  const probe = raceFixture();
  await erase(probe, "u", { beforeBatch: (items: any[]) => { statements = items.length; } });
  const failed = await erase(aborted, "u", { failAt: statements - 1 });
  check("abort after the proof writes rolls back", failed.result.state !== "committed" && snapshot(aborted) === before, failed.result.state);

  // A required receipt that never lands: the whole deletion is refused.
  const suppressed = seed();
  addProof(suppressed, "badge_u", "u", "u", "started", { purpose: "badge" });
  suppressed.exec("UPDATE brand_proofs SET state = 'granted', operation_token = 'bp_grant' WHERE id = 'badge_u'");
  suppressed.exec(`CREATE TRIGGER drop_receipt BEFORE INSERT ON brand_proof_rebuild_receipts BEGIN SELECT RAISE(IGNORE); END`);
  const keep = snapshot(suppressed);
  const refused = await erase(suppressed, "u");
  check("missing receipt rolls back shell, consent, block and queues", refused.result.state !== "committed" && snapshot(suppressed) === keep, refused.result.state);
}

async function lateWork() {
  const db = raceFixture();
  db.exec(`UPDATE brand_proof_control SET capacity_confirmed_until = '${FUTURE}'`);
  await erase(db, "u");
  const adapter = d1(db);
  const slot = (id: string, expected?: any) => core.reserveAndCreateFileSlot(adapter, {
    fileId: id, proofId: "race", role: "signed_letter", objectKey: `proof/race/${id}`, sizeBytes: 100, sha256: "dummy-sha",
    purgeDueAt: FUTURE, requireCapacity: true, expected,
  });
  const files = () => one(db, "SELECT COUNT(*) n FROM brand_proof_files").n;
  const charged = () => one(db, "SELECT COALESCE(SUM(r2_bytes_reserved), 0) n FROM brand_proof_quota_buckets").n;
  const count = files();
  const charge = charged();
  const refused = await slot("late_slot");
  check("no slot on an erased proof", refused.ok === false && refused.reason === "stale_proof", JSON.stringify(refused));
  check("refused slot charges and records nothing", files() === count && charged() === charge);

  // A live proof accepts the matching expectation and refuses every stale one.
  addProof(db, "live", "v", "w");
  db.exec(`UPDATE brand_proofs SET state = 'certificate_check', lease_token = 'dummy-lease', lease_expires_at = '${FUTURE}' WHERE id = 'live'`);
  const expected = { state: "certificate_check", requesterUserId: "v", identityId: "ident_v", targetOwnerUserId: "w", leaseToken: "dummy-lease" };
  const liveSlot = (id: string, change: Record<string, unknown>) => core.reserveAndCreateFileSlot(adapter, {
    fileId: id, proofId: "live", role: "base_letter", objectKey: `proof/live/${id}`, sizeBytes: 100, sha256: "dummy-sha",
    purgeDueAt: FUTURE, requireCapacity: true, expected: { ...expected, ...change },
  });
  for (const [name, change] of Object.entries({
    state: { state: "started" }, requester: { requesterUserId: "x" }, identity: { identityId: "ident_x" },
    target: { targetOwnerUserId: "x" }, lease: { leaseToken: "other-lease" },
  })) {
    const result = await liveSlot(`stale_${name}`, change);
    check(`stale ${name} is refused`, result.ok === false && result.reason === "stale_proof", JSON.stringify(result));
  }
  db.exec(`UPDATE brand_proofs SET lease_expires_at = '${PAST}' WHERE id = 'live'`);
  const lapsed = await liveSlot("stale_expired", {});
  check("expired lease is refused", lapsed.ok === false && lapsed.reason === "stale_proof", JSON.stringify(lapsed));
  db.exec(`UPDATE brand_proofs SET lease_expires_at = '${FUTURE}' WHERE id = 'live'`);
  const accepted = await liveSlot("good", {});
  check("matching live proof gets its slot", accepted.ok === true, JSON.stringify(accepted));
  db.exec("UPDATE users SET status = 'suspended' WHERE id = 'w'");
  const inactive = await liveSlot("stale_participant", {});
  check("inactive participant is refused", inactive.ok === false && inactive.reason === "stale_proof", JSON.stringify(inactive));
}

async function drain() {
  const db = seed();
  addProof(db, "p_u", "u", "w");
  addFile(db, "stored_file", "p_u", "stored", "certificate", 100);
  addFile(db, "flight_file", "p_u", "put_in_flight", "signed_letter", 40);
  db.exec(`INSERT INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope, r2_bytes_outstanding) VALUES ('storage:global','2026-01-01','storage',140)`);
  const bucket = createFakeR2Bucket();
  await bucket.put("proof/p_u/stored_file", new Uint8Array([1]));
  await erase(db, "u");
  check("erasure never touches private storage", bucket.counters.deletes === 0 && bucket.store.size === 1);
  const outstanding = () => one(db, "SELECT r2_bytes_outstanding n FROM brand_proof_quota_buckets WHERE bucket_key = 'storage:global'").n;
  const adapter = d1(db);
  bucket.setFailDelete(true);
  await core.drainBrandProofFileCleanup(adapter, bucket, { limit: 25 });
  check("failed delete keeps the charge", outstanding() === 140, String(outstanding()));
  bucket.setFailDelete(false);
  db.exec(`UPDATE brand_proof_files SET purge_due_at = '${PAST}' WHERE id = 'stored_file'`);
  await core.drainBrandProofFileCleanup(adapter, bucket, { limit: 25 });
  await core.drainBrandProofFileCleanup(adapter, bucket, { limit: 25 });
  check("later success releases only the stored file's charge", outstanding() === 40 && bucket.store.size === 0, String(outstanding()));
}

async function plans() {
  const db = raceFixture();
  const seen: string[] = [];
  await erase(db, "u", { beforePrepare: (sql: string) => { if (/brand_proof/.test(sql)) seen.push(sql); } });
  const details = [...new Set(seen)].flatMap((sql) => {
    const params = (sql.match(/\?/g) || []).map(() => "[]");
    return many(db, `EXPLAIN QUERY PLAN ${sql}`, ...params).map((row) => String(row.detail));
  });
  check("proof reads are planned", seen.length >= 8, String(seen.length));
  check("no full scan of proof tables", !details.some((detail) => /^SCAN (brand_proof|bp\b)/.test(detail)), details.join(" | "));
  check("proof people read uses both indexes", details.some((d) => d.includes("idx_brand_proofs_requester_history"))
    && details.some((d) => d.includes("idx_brand_proofs_target_owner")), details.join(" | "));
}

async function main() {
  for (const test of [coverage, states, grantedBadge, limits, boundaries, races, lateWork, drain, plans]) {
    try {
      await test();
    } catch (error: any) {
      check(`${test.name} ran`, false, String(error?.stack || error).slice(0, 600));
    }
  }
  done();
}
main();
