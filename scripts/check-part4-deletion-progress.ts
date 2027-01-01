// Part 4: what a deletion answer says about outstanding brand-proof work, on first success, lost reply and replay
// (review finding P1-02). Real schema in memory, real handler. Test data only. No network access.
// Run from app/:  pnpm exec tsx scripts/check-part4-deletion-progress.ts
import { createRequire } from "node:module";
import { allowEarlierGrantRows } from "./db-fixtures";

import { counter, d1, deletionPayload, makeDb, testActor, type Hooks } from "./_review-fixture";

const req = createRequire(__filename);
const { deleteAccount } = req("../functions/_profile-account.js");

const { check, done } = counter();
const SITE = "site_franchisee_id";
const env = { USER_BLOCK_SALT: "dummy-salt" };
const actor = testActor("u", "one@example.invalid");

function seed() {
  const db = makeDb();
  allowEarlierGrantRows(db);
  db.exec("INSERT INTO users(id, clerk_user_id, primary_email, status) VALUES ('u','u1','one@example.invalid','active')");
  db.exec("INSERT INTO users(id, clerk_user_id, primary_email, status) VALUES ('v','v1','two@example.invalid','active')");
  db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e','u','free','2026-01-01 00:00:00')");
  db.exec("INSERT INTO franchises(id, brand_name, slug, source_sheet, status, owner_user_id) VALUES ('fr_u','Dummy U','dummy-u','FRANCHISOR','free','u')");
  db.exec(`INSERT INTO franchise_site_publications(id, franchise_id, site_id, slug, publication_status) VALUES ('pub_u','fr_u','${SITE}','dummy-u','published')`);
  for (const [id, purpose, requester, target, grant] of [["badge", "badge", "u", "u", "owner"], ["complaint", "takedown", "v", "u", "takedown_owner"]]) {
    db.exec(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_owner_user_id,
        target_slug, material_generation, snapshot_digest, grant_type, state)
      VALUES ('${id}','${purpose}','${SITE}','pub_u','fr_u','${requester}','${target}','dummy-u',1,'dummy','${grant}','started')`);
  }
  db.exec("UPDATE brand_proofs SET state = 'granted', operation_token = 'bp_old' WHERE id = 'badge'");
  for (const [id, proof, fileState] of [["stored", "complaint", "stored"], ["flight", "badge", "put_in_flight"]]) {
    db.exec(`INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, state, purge_due_at)
      VALUES ('${id}','${proof}','certificate','proof/${proof}/${id}',10,'dummy','${fileState}','2099-01-01 00:00:00')`);
  }
  // An earlier grant whose pages were already deployed says nothing about this removal.
  db.exec(`INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, status, deployed_at)
    VALUES ('old_grant','${SITE}','fr_u','brand_proof_granted','brand_proofs','badge','deployed','2026-02-01 00:00:00')`);
  db.exec(`INSERT INTO brand_proof_rebuild_receipts (proof_id, operation_token, site_id, rebuild_request_id, effect)
    VALUES ('badge','bp_old','${SITE}','old_grant','granted')`);
  return db;
}

const count = (db: any, sql: string) => Number((db.prepare(sql).get() as any).n);
const run = async (db: any, hooks: Hooks = {}, adapterChange?: (adapter: any) => void) => {
  const adapter = d1(db, hooks);
  adapterChange?.(adapter);
  const response = await deleteAccount(env, adapter, actor, deletionPayload());
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text, adapter };
};
const brief = (body: any) => JSON.stringify({ ...body, message: undefined });
const outstanding = (body: any) =>
  body.media === "pending" && body.pages === "pending" && body.cleanup_pending === true
  && body.brand_proof_cleanup_pending === 2 && body.brand_proof_public_removal_pending === 1
  && body.cleanupPending >= 2 && body.pagesPending >= 1;

function oneErasure(db: any, label: string) {
  check(`${label}: one consent`, count(db, "SELECT COUNT(*) n FROM account_erasure_consents") === 1);
  check(`${label}: one terminal pair`, count(db, "SELECT COUNT(*) n FROM user_membership_events WHERE reason = 'account_deleted'") === 1
    && count(db, "SELECT COUNT(*) n FROM user_status_events WHERE status = 'blocked'") === 1);
  check(`${label}: one block for the address`, count(db, "SELECT COUNT(*) n FROM user_blocks") === 1);
}

async function firstAndReplay() {
  const db = seed();
  const first = await run(db);
  check("first answer succeeds", first.status === 200 && first.body.success === true, brief(first.body));
  check("first answer shows outstanding proof work", outstanding(first.body), brief(first.body));
  check("no keys, ids or tokens in the answer", !/proof\/|badge|complaint|bp_|bpo_|fr_u/.test(first.text), first.text);
  const log = db.prepare("SELECT metadata FROM operation_events WHERE event_type = 'account.erased'").get() as any;
  check("log carries the same counts", log && JSON.parse(log.metadata).brand_proof_cleanup_pending === 2
    && JSON.parse(log.metadata).brand_proof_public_removal_pending === 1 && !/proof\/|bp_/.test(log.metadata), log?.metadata);
  const repeat = await run(db);
  check("repeat before settlement shows the same work", outstanding(repeat.body), brief(repeat.body));
  check("repeat does not erase again", repeat.adapter.state.batches === 0, String(repeat.adapter.state.batches));
  oneErasure(db, "replay");

  db.exec("UPDATE brand_proof_files SET state = 'deleted'");
  db.exec("UPDATE asset_cleanup_outbox SET status = 'done'");
  const settled = await run(db);
  check("settled files read as complete", settled.body.media === "complete" && settled.body.cleanup_pending === false
    && settled.body.brand_proof_cleanup_pending === 0 && settled.body.cleanupPending === 0, brief(settled.body));
  check("pages still pending before deployment", settled.body.pages === "pending" && settled.body.brand_proof_public_removal_pending === 1, brief(settled.body));

  const removal = "SELECT rebuild_request_id FROM brand_proof_rebuild_receipts WHERE effect = 'erased'";
  db.exec("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = CURRENT_TIMESTAMP WHERE reason = 'brand_removed'");
  db.exec(`UPDATE site_rebuild_requests SET status = 'failed_retryable' WHERE id = (${removal})`);
  const failed = await run(db);
  check("failed rebuild is still pending", failed.body.pages === "pending" && failed.body.brand_proof_public_removal_pending === 1, brief(failed.body));
  db.exec(`UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = NULL WHERE id = (${removal})`);
  const untimed = await run(db);
  check("deployed without a time is still pending", untimed.body.pages === "pending" && untimed.body.brand_proof_public_removal_pending === 1, brief(untimed.body));
  db.exec(`UPDATE site_rebuild_requests SET deployed_at = CURRENT_TIMESTAMP WHERE id = (${removal})`);
  const complete = await run(db);
  check("deployed removal reads as complete", complete.body.pages === "complete" && complete.body.brand_proof_public_removal_pending === 0
    && complete.body.pagesPending === 0, brief(complete.body));
  db.exec("UPDATE brand_proof_rebuild_receipts SET rebuild_request_id = 'missing' WHERE effect = 'erased'");
  const unlinked = await run(db);
  check("missing linked request is not complete", unlinked.body.pages === "pending" && unlinked.body.brand_proof_public_removal_pending === 1, brief(unlinked.body));
}

// Only a real UTC time, as SQL or the publisher writes it, proves the linked rebuild was deployed.
async function deploymentEvidence() {
  const db = seed();
  await run(db);
  const set = db.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = ? WHERE reason = 'brand_proof_erased'");
  const cases: Array<[string, unknown, boolean]> = [
    ["empty text", "", false],
    ["a word", "invalid", false],
    ["a date alone", "2026-12-29", false],
    ["a relative word", "now", false],
    ["an impossible day", "2026-02-30 10:00:00", false],
    ["an impossible month", "2026-13-01T10:00:00Z", false],
    ["hour 24", "2026-12-29 24:00:00", false],
    ["a bare number", 2461404.5, false],
    ["blob bytes", Buffer.from("2026-12-29 10:00:00"), false],
    ["a SQL time", "2026-12-29 10:00:00", true],
    ["an ISO time", "2026-12-29T10:00:00Z", true],
    ["a publisher time", "2026-12-29T10:00:00.000Z", true],
    ["a publisher time with milliseconds", "2026-12-29T23:59:59.999Z", true],
    ["a publisher time at one millisecond", "2026-02-28T00:00:00.001Z", true],
  ];
  for (const [label, value, proven] of cases) {
    set.run(value as any);
    const { body } = await run(db);
    check(`deployed with ${label} is ${proven ? "complete" : "still pending"}`,
      body.brand_proof_public_removal_pending === (proven ? 0 : 1) && body.pages === (proven ? "complete" : "pending"), brief(body));
  }
}

// Two counts that are each safe can still add up to one that is not.
async function unsafeSum() {
  const db = seed();
  await run(db);
  for (const [dimension, pattern] of [["media", /SELECT m\.total AS jobs_total/], ["pages", /SELECT p\.total AS jobs_total/]] as const) {
    const answer = await run(db, {}, (adapter) => {
      const prepare = adapter.prepare;
      adapter.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (pattern.test(sql)) {
          statement.first = async () => ({ jobs_total: Number.MAX_SAFE_INTEGER, jobs_open: Number.MAX_SAFE_INTEGER, proof_total: 2, proof_open: 2 });
        }
        return statement;
      };
    });
    const body = answer.body;
    const counts = dimension === "media" ? [body.cleanupPending, body.brand_proof_cleanup_pending, body.cleanup_pending] : [body.pagesPending, body.brand_proof_public_removal_pending];
    check(`${dimension}: an unsafe total is unknown with no counts`, body[dimension] === "unknown" && counts.every((value) => value === null), brief(body));
    check(`${dimension}: the other dimension is still read`, (dimension === "media" ? body.pages : body.media) === "pending", brief(body));
    const log = db.prepare("SELECT metadata FROM operation_events WHERE event_type = 'account.erased' ORDER BY rowid DESC").get() as any;
    check(`${dimension}: the log holds no unsafe count`, !/9007199254740/.test(log.metadata), log.metadata);
  }
}

async function lostReply() {
  const db = seed();
  const answer = await run(db, {}, (adapter) => {
    const batch = adapter.batch;
    adapter.batch = async (items: any[]) => {
      await batch(items);
      adapter.batch = batch;
      throw new Error("reply lost");
    };
  });
  check("lost reply reconciles with outstanding work", answer.status === 200 && outstanding(answer.body), brief(answer.body));
  oneErasure(db, "lost reply");
}

async function logFailure() {
  const db = seed();
  db.exec("CREATE TRIGGER no_log BEFORE INSERT ON operation_events BEGIN SELECT RAISE(ABORT, 'log down'); END");
  const answer = await run(db);
  check("log failure keeps the answer", answer.status === 200 && outstanding(answer.body), brief(answer.body));
}

async function unreadable() {
  const db = seed();
  await run(db);
  const breakRead = (pattern: RegExp, reply: (() => any) | null) => (adapter: any) => {
    const prepare = adapter.prepare;
    adapter.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (pattern.test(sql)) {
        statement.first = async () => {
          if (!reply) throw new Error("read failed");
          return reply();
        };
      }
      return statement;
    };
  };
  const media = await run(db, {}, breakRead(/SELECT m\.total AS jobs_total/, null));
  check("failed file read is unknown, deletion still proven", media.status === 200 && media.body.success === true
    && media.body.media === "unknown" && media.body.cleanupPending === null && media.body.cleanup_pending === null
    && media.body.brand_proof_cleanup_pending === null, brief(media.body));
  check("the other dimension is still read", media.body.pages === "pending" && media.body.brand_proof_public_removal_pending === 1, brief(media.body));
  const pages = await run(db, {}, breakRead(/SELECT p\.total AS jobs_total/, () => ({ jobs_total: 1, jobs_open: 2, proof_total: 0, proof_open: 0 })));
  check("malformed page counts are unknown", pages.body.pages === "unknown" && pages.body.pagesPending === null
    && pages.body.brand_proof_public_removal_pending === null, brief(pages.body));
}

async function plans() {
  const db = seed();
  const seen: string[] = [];
  await run(db, { beforePrepare: (sql) => { if (/AS jobs_total/.test(sql)) seen.push(sql); } });
  const details = [...new Set(seen)].flatMap((sql) => {
    const params = (sql.match(/\?/g) || []).map(() => "u");
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as any[]).map((row) => String(row.detail));
  });
  check("both progress reads are planned", new Set(seen).size === 2, String(seen.length));
  check("proof progress uses indexes", !details.some((d) => /^SCAN (brand_proof|bp\b|rr\b|brand_proof_files)/.test(d)), details.join(" | "));
}

async function main() {
  for (const test of [firstAndReplay, deploymentEvidence, unsafeSum, lostReply, logFailure, unreadable, plans]) {
    try {
      await test();
    } catch (error: any) {
      check(`${test.name} ran`, false, String(error?.stack || error).slice(0, 600));
    }
  }
  done();
}
main();
