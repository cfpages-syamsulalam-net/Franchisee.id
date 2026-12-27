import assert from "node:assert/strict";
import { applyLegacySettlement, planLegacySettlement, readbackLegacySettlement } from "./settle-legacy-queue.mjs";
import { run } from "./d1-static-publish-poller.mjs";
import { createRealSchemaDb } from "./part2a-helpers";

const home = "site_franchisee_id";
const sibling = "site_franchisor_id";
const baseEnv: Record<string, string> = {
  GITHUB_REPOSITORY: "cfpages-syamsulalam-net/Franchisee.id",
  SITE_ID: "site_franchisee_id",
  PAGES_PROJECT_NAME: "franchisee-id",
  TARGET_REF: "main",
  GITHUB_REF_TYPE: "branch",
  GITHUB_REF_NAME: "main",
  GITHUB_DEFAULT_BRANCH: "main",
  CLOUDFLARE_ACCOUNT_ID: "0ba63b7f0096bc267a93fe5c80b1f571",
  CLOUDFLARE_D1_DATABASE_ID: "812cd8ac-edd0-45d9-981f-c9a15358317b",
  CLOUDFLARE_API_TOKEN: "opaque-token",
  DEPLOY_HOOK_URL: "https://hooks.example.test/opaque",
  SOURCE_REVISION: "a".repeat(40),
};

function makeFetch(db: any, afterMutate?: () => void) {
  const state = { throwAfterMutate: false, mutationSeen: 0 };
  const fetchImpl = async (url: any, init: any = {}) => {
    if (!String(url).startsWith("https://api.cloudflare.com/")) throw new Error(`unexpected fetch ${String(url).slice(0, 60)}`);
    const body = JSON.parse(String(init.body || "{}"));
    const sql = String(body.sql);
    const params = Array.isArray(body.params) ? body.params : [];
    const select = /^\s*(select|with)\b/i.test(sql);
    const stmt = db.prepare(sql);
    let rows: any[] = [];
    let changes = 0;
    if (select) rows = stmt.all(...params);
    else {
      const before = Number(db.prepare("SELECT total_changes() AS n").get().n);
      stmt.run(...params);
      changes = Number(db.prepare("SELECT total_changes() AS n").get().n) - before;
      state.mutationSeen += 1;
      if (afterMutate) afterMutate();
      if (state.throwAfterMutate) throw new Error("connection lost after dispatch");
    }
    return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta: { changes } }] }), { status: 200 });
  };
  return { fetchImpl, state };
}

function seedFixture(db: any) {
  db.exec("DELETE FROM site_publish_attempts");
  db.exec("DELETE FROM legacy_queue_settlements");
  db.exec("DELETE FROM site_rebuild_requests");
  db.prepare("UPDATE site_publish_state SET pending_count = 0, queued_count = 0, dirty_since = NULL, last_change_at = NULL, daily_publish_date = NULL, daily_publish_count = 0, daily_publish_limit = 12, min_publish_interval_minutes = 30, last_publish_triggered_at = NULL, last_published_at = '2026-01-01 00:00:00' WHERE site_id = ?").run(home);
  const insert = db.prepare(
    `INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, entity_type, entity_id, requested_by_user_id, metadata, created_at, updated_at, queued_at, error_message)
     VALUES (?, ?, NULL, ?, 'queued', NULL, NULL, NULL, ?, ?, ?, ?, NULL)`,
  );
  for (let index = 1; index <= 34; index += 1) {
    const id = `legacy-${String(index).padStart(2, "0")}`;
    insert.run(id, home, "proposal_media_migration", index % 2 === 0 ? '{"source":"legacy"}' : null, "2026-07-03 00:00:00", "2026-08-14 00:00:00", "2026-08-14 00:00:00");
  }
  insert.run("legacy-35", home, "dashboard_listing_edit", '{"source":"edit"}', "2026-07-06 00:00:00", "2026-08-14 00:00:00", "2026-08-14 00:00:00");
  db.prepare(
    `INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, metadata, created_at, updated_at, queued_at)
     VALUES ('november-media', ?, NULL, 'owner_media_upload', 'pending', '{"source":"nov"}', '2026-11-03 00:00:00', '2026-11-03 00:00:00', NULL)`,
  ).run(home);
  db.prepare(
    `INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, status, metadata, created_at, updated_at, queued_at)
     VALUES ('sibling-legacy', ?, NULL, 'proposal_media_migration', 'queued', '{"source":"sibling"}', '2026-07-03 00:00:00', '2026-08-14 00:00:00', '2026-08-14 00:00:00')`,
  ).run(sibling);
  db.prepare("UPDATE site_publish_state SET pending_count = 1, queued_count = 35 WHERE site_id = ?").run(home);
  return {
    november: JSON.stringify(db.prepare("SELECT * FROM site_rebuild_requests WHERE id = 'november-media'").get()),
    sibling: JSON.stringify(db.prepare("SELECT * FROM site_rebuild_requests WHERE id = 'sibling-legacy'").get()),
    state: JSON.stringify(db.prepare("SELECT daily_publish_limit, daily_publish_count, min_publish_interval_minutes, last_published_at FROM site_publish_state WHERE site_id = ?").get(home)),
  };
}

async function expectRefusal(label: string, mutate: (db: any) => void, pattern: RegExp) {
  const db = createRealSchemaDb();
  try {
    seedFixture(db);
    mutate(db);
    const { fetchImpl } = makeFetch(db);
    let failed = false;
    try {
      await planLegacySettlement(baseEnv, fetchImpl as never);
    } catch (error) {
      failed = true;
      assert.match(String(error), pattern, label);
    }
    assert.equal(failed, true, label);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM legacy_queue_settlements").get().n), 0, `${label} writes no ledger`);
  } finally {
    db.close();
  }
}

async function main() {
  // --- refusal matrices ---
  await expectRefusal("extra queued row", (db) => {
    db.prepare("INSERT INTO site_rebuild_requests (id, site_id, reason, status, created_at, updated_at, queued_at) VALUES ('extra', ?, 'proposal_media_migration', 'queued', '2026-07-03 00:00:00', '2026-08-14 00:00:00', '2026-08-14 00:00:00')").run(home);
  }, /expected exactly 35/);
  await expectRefusal("missing row", (db) => {
    db.prepare("DELETE FROM site_rebuild_requests WHERE id = 'legacy-01'").run();
  }, /expected exactly 35/);
  await expectRefusal("malformed metadata", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET metadata = 'not-json' WHERE id = 'legacy-02'").run();
  }, /metadata is not JSON|malformed/);
  await expectRefusal("wrong year date", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET created_at = '2025-07-03 00:00:00' WHERE id = 'legacy-03'").run();
  }, /2026 database date|not a 2026/);
  await expectRefusal("wrong queued_at year", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET queued_at = '2025-08-14 00:00:00' WHERE id = 'legacy-04'").run();
  }, /queued_at|2026/);
  await expectRefusal("same-year date swap on legacy-35", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET created_at = '2026-11-06 00:00:00', queued_at = '2026-11-14 00:00:00', updated_at = '2026-11-14 00:00:00' WHERE id = 'legacy-35'").run();
  }, /created_at date does not match/);
  await expectRefusal("same-year queued_at swap on legacy-01", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET queued_at = '2026-09-14 00:00:00', updated_at = '2026-09-14 00:00:00' WHERE id = 'legacy-01'").run();
  }, /queued_at\/updated_at date is not the 2026-08-14 cohort date/);
  await expectRefusal("attempt binding in metadata", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET metadata = '{\"publish_attempt_id\":\"pub_x\"}' WHERE id = 'legacy-05'").run();
  }, /bound to an attempt/);
  await expectRefusal("active attempt exists", (db) => {
    const snapshot = JSON.stringify([{ id: "other", status: "pending", created_at: "2026-01-01 00:00:00", metadata: null }]);
    db.prepare("INSERT INTO site_publish_attempts (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count, bypass_interval, target_ref, source, created_at, updated_at) VALUES ('pub_active', ?, 'cloudflare_deploy_hook', 'dispatched', ?, ?, 1, 0, 'main', 'poller', '2026-12-20 00:00:00', '2026-12-20 00:00:00')").run(home, "a".repeat(64), snapshot);
  }, /active_attempt_exists/);
  await expectRefusal("historical attempt references a cohort id", (db) => {
    const snapshot = JSON.stringify([{ id: "legacy-01", status: "queued", created_at: "2026-07-03 00:00:00", metadata: null }]);
    db.prepare("INSERT INTO site_publish_attempts (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count, bypass_interval, target_ref, source, created_at, updated_at) VALUES ('pub_hist', ?, 'cloudflare_deploy_hook', 'failed_retryable', ?, ?, 1, 0, 'main', 'poller', '2026-12-20 00:00:00', '2026-12-20 00:00:00')").run(home, "a".repeat(64), snapshot);
  }, /historical_attempt_binding/);
  await expectRefusal("recovery attempt exists", (db) => {
    const snapshot = JSON.stringify([{ id: "legacy-01", status: "queued", created_at: "2026-07-03 00:00:00", metadata: null }]);
    db.prepare("INSERT INTO site_publish_attempts (id, site_id, mode, status, snapshot_digest, snapshot_json, request_count, bypass_interval, target_ref, source, created_at, updated_at) VALUES ('pub_recovery', ?, 'cloudflare_deploy_hook', 'unconfirmed', ?, ?, 1, 0, 'main', 'recovery', '2026-12-20 00:00:00', '2026-12-20 00:00:00')").run(home, "a".repeat(64), snapshot);
  }, /recovery_attempt_exists/);
  await expectRefusal("refresh request already exists", (db) => {
    db.prepare("INSERT INTO site_rebuild_requests (id, site_id, reason, status) VALUES ('rebuild_legacy_full_refresh_site_franchisee_id', ?, 'legacy_full_refresh', 'pending')").run(home);
  }, /refresh_request_already_exists/);

  // wrong repository / sibling configuration is refused
  {
    const db = createRealSchemaDb();
    seedFixture(db);
    const { fetchImpl } = makeFetch(db);
    let failed = false;
    try {
      await planLegacySettlement({ ...baseEnv, GITHUB_REPOSITORY: "cfpages-syamsulalam-net/Franchisor.id", SITE_ID: "site_franchisor_id", PAGES_PROJECT_NAME: "franchisor-id" }, fetchImpl as never);
    } catch (error) {
      failed = true;
      assert.match(String(error), /home site/);
    }
    assert.equal(failed, true);
    db.close();
  }

  // A failure after the last queueing is still unresolved and refused.
  await expectRefusal("failure after queueing", (db) => {
    db.prepare("UPDATE site_rebuild_requests SET failed_at = '2026-08-14 00:00:01' WHERE id = 'legacy-07'").run();
  }, /failure evidence/);

  // D1 limits LIKE and GLOB patterns to 50 bytes, which local SQLite does not enforce.
  {
    const limitDb = createRealSchemaDb();
    try {
      const objects = limitDb.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL").all() as { name: string; sql: string }[];
      const tooLong = objects.filter((o) => [...o.sql.matchAll(/\b(?:GLOB|LIKE)\s+'((?:[^']|'')*)'/gi)].some((m) => Buffer.byteLength(m[1]) > 50)).map((o) => o.name);
      assert.deepEqual(tooLong, [], "no trigger, view or constraint may use a pattern D1 refuses");
    } finally {
      limitDb.close();
    }
  }

  // --- happy path plan / apply / readback ---
  const db = createRealSchemaDb();
  try {
    const untouched = seedFixture(db);
    // As in production: every old row failed once, then was queued again moments later.
    db.prepare("UPDATE site_rebuild_requests SET failed_at = '2026-08-13 23:59:57' WHERE site_id = ? AND status = 'queued'").run(home);
    const { fetchImpl } = makeFetch(db);
    const beforePlanStates = JSON.stringify(db.prepare("SELECT id, status, metadata, created_at, updated_at, queued_at FROM site_rebuild_requests WHERE site_id = ? ORDER BY id").all(home));
    const plan = await planLegacySettlement(baseEnv, fetchImpl as never);
    assert.equal(plan.ready, true);
    assert.equal(plan.already_settled, false);
    assert.equal(plan.count, 35);
    assert.deepEqual(plan.by_reason, { dashboard_listing_edit: 1, proposal_media_migration: 34 });
    assert.match(plan.digest, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(db.prepare("SELECT id, status, metadata, created_at, updated_at, queued_at FROM site_rebuild_requests WHERE site_id = ? ORDER BY id").all(home)), beforePlanStates, "plan is read-only");
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM legacy_queue_settlements").get().n), 0);

    // trigger itself also rejects a same-year date swap directly
    const badSnap = JSON.parse(plan.snapshotJson);
    const l35 = badSnap.find((r: any) => r.id === "legacy-35");
    l35.created_at = "2026-11-06 00:00:00";
    l35.queued_at = "2026-11-14 00:00:00";
    l35.updated_at = "2026-11-14 00:00:00";
    db.prepare("UPDATE site_rebuild_requests SET created_at = '2026-11-06 00:00:00', queued_at = '2026-11-14 00:00:00', updated_at = '2026-11-14 00:00:00' WHERE id = 'legacy-35'").run();
    assert.throws(() => {
      db.prepare("INSERT INTO legacy_queue_settlements (cohort_key, snapshot_digest, snapshot_json, cancelled_count) VALUES ('home_legacy_queued_2026', ?, ?, 35)").run("b".repeat(64), JSON.stringify(badSnap));
    }, /legacy_settlement_created_at_invalid|legacy_settlement_queued_at_invalid/);
    db.prepare("UPDATE site_rebuild_requests SET created_at = '2026-07-06 00:00:00', queued_at = '2026-08-14 00:00:00', updated_at = '2026-08-14 00:00:00' WHERE id = 'legacy-35'").run();

    // missing or mismatched digest refused before mutation
    await assert.rejects(() => applyLegacySettlement(baseEnv, fetchImpl as never), /requires --digest/);
    await assert.rejects(() => applyLegacySettlement(baseEnv, fetchImpl as never, { digest: "0".repeat(64) }), /digest changed/);
    // metadata drift between plan and apply refused
    db.prepare("UPDATE site_rebuild_requests SET metadata = '{\"source\":\"changed\"}' WHERE id = 'legacy-35'").run();
    await assert.rejects(() => applyLegacySettlement(baseEnv, fetchImpl as never, { digest: plan.digest }), /digest changed/);
    db.prepare("UPDATE site_rebuild_requests SET metadata = '{\"source\":\"edit\"}' WHERE id = 'legacy-35'").run();

    // 201 earlier deployed IDs do not hide the 35 cohort IDs
    const insertEarlier = db.prepare(
      "INSERT INTO site_rebuild_requests (id, site_id, reason, status, created_at, updated_at, deployed_at) VALUES (?, ?, 'brand_self_published', 'deployed', '2026-01-01 00:00:00', '2026-01-02 00:00:00', '2026-01-02 00:00:00')",
    );
    for (let i = 0; i < 201; i += 1) insertEarlier.run(`000-earlier-${String(i).padStart(3, "0")}`, home);

    const applied = await applyLegacySettlement(baseEnv, fetchImpl as never, { digest: plan.digest });
    assert.equal(applied.applied, true);
    assert.equal(applied.already_settled, false);
    assert.equal(applied.count, 35);
    assert.equal(applied.digest, plan.digest);
    assert.equal(applied.pending_count, 2);
    assert.equal(applied.queued_count, 0);
    const ledger = db.prepare("SELECT * FROM legacy_queue_settlements").get();
    assert.equal(ledger.cohort_key, "home_legacy_queued_2026");
    assert.equal(ledger.snapshot_digest, plan.digest);
    assert.equal(Number(ledger.cancelled_count), 35);
    const rows = db.prepare("SELECT * FROM site_rebuild_requests WHERE site_id = ? AND id LIKE 'legacy-%' ORDER BY id").all(home);
    assert.equal(rows.length, 35);
    for (const row of rows) {
      assert.equal(row.status, "cancelled");
      assert.equal(row.error_message, "superseded: legacy queue settlement");
      assert.equal(row.created_at, row.id < "legacy-35" ? "2026-07-03 00:00:00" : "2026-07-06 00:00:00");
      assert.equal(row.queued_at, "2026-08-14 00:00:00");
      assert.equal(row.metadata, row.id === "legacy-35" ? '{"source":"edit"}' : (Number(row.id.slice(7)) % 2 === 0 ? '{"source":"legacy"}' : null));
    }
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM site_rebuild_requests WHERE id = 'november-media'").get()), untouched.november, "November work is byte-identical");
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM site_rebuild_requests WHERE id = 'sibling-legacy'").get()), untouched.sibling, "sibling site row is untouched");
    const refresh = db.prepare("SELECT * FROM site_rebuild_requests WHERE id = 'rebuild_legacy_full_refresh_site_franchisee_id'").get();
    assert.equal(refresh.status, "pending");
    assert.equal(refresh.reason, "legacy_full_refresh");
    assert.equal(refresh.franchise_id, null);
    assert.equal(refresh.requested_by_user_id, null);
    assert(!refresh.metadata.includes("@") && !refresh.metadata.includes("+"), "refresh request has no personal data");
    assert.equal(JSON.stringify(db.prepare("SELECT daily_publish_limit, daily_publish_count, min_publish_interval_minutes, last_published_at FROM site_publish_state WHERE site_id = ?").get(home)), untouched.state, "limits, budget and last publish remain untouched");
    const state = db.prepare("SELECT pending_count, queued_count, dirty_since, last_change_at FROM site_publish_state WHERE site_id = ?").get(home);
    assert.equal(state.pending_count, 2);
    assert.equal(state.queued_count, 0);
    assert.ok(state.dirty_since);
    assert.ok(state.last_change_at);
    // queued timestamps and metadata preserved on cancelled rows (byte-identical comparison of preserved columns)
    const refreshCount = Number(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE reason = 'legacy_full_refresh'").get().n);
    assert.equal(refreshCount, 1);

    const planAgain = await planLegacySettlement(baseEnv, fetchImpl as never);
    assert.equal(planAgain.already_settled, true);
    assert.equal(planAgain.digest, plan.digest);
    const applyAgain = await applyLegacySettlement(baseEnv, fetchImpl as never, { digest: plan.digest });
    assert.equal(applyAgain.applied, false);
    assert.equal(applyAgain.already_settled, true);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE reason = 'legacy_full_refresh'").get().n), 1, "no second refresh");
    const readback = await readbackLegacySettlement(baseEnv, fetchImpl as never);
    assert.equal(readback.settled, true);
    assert.equal(readback.consistent, true);

    // --- replacement transitions queued -> deployed and later ordinary queued work stays consistent ---
    db.prepare("UPDATE site_rebuild_requests SET status = 'queued', queued_at = CURRENT_TIMESTAMP WHERE id = 'rebuild_legacy_full_refresh_site_franchisee_id'").run();
    db.prepare("UPDATE site_publish_state SET pending_count = 1, queued_count = 1 WHERE site_id = ?").run(home);
    assert.equal((await readbackLegacySettlement(baseEnv, fetchImpl as never)).consistent, true, "queued replacement is consistent");
    db.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = CURRENT_TIMESTAMP WHERE id = 'rebuild_legacy_full_refresh_site_franchisee_id'").run();
    db.prepare("UPDATE site_publish_state SET pending_count = 1, queued_count = 0 WHERE site_id = ?").run(home);
    assert.equal((await readbackLegacySettlement(baseEnv, fetchImpl as never)).consistent, true, "deployed replacement is consistent");
    db.prepare("INSERT INTO site_rebuild_requests (id, site_id, reason, status, created_at, updated_at, queued_at) VALUES ('later-work', ?, 'owner_media_upload', 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(home);
    db.prepare("UPDATE site_publish_state SET pending_count = 1, queued_count = 1 WHERE site_id = ?").run(home);
    assert.equal((await readbackLegacySettlement(baseEnv, fetchImpl as never)).consistent, true, "later ordinary queued work is allowed");
    db.prepare("DELETE FROM site_rebuild_requests WHERE id = 'later-work'").run();
    db.prepare("UPDATE site_rebuild_requests SET status = 'pending', queued_at = NULL, deployed_at = NULL WHERE id = 'rebuild_legacy_full_refresh_site_franchisee_id'").run();
    db.prepare("UPDATE site_publish_state SET pending_count = 2, queued_count = 0 WHERE site_id = ?").run(home);

    // --- after settlement an ordinary poll runs and claims the refresh ---
    const poll = await run(baseEnv, fetchImpl as never, { now: "2026-12-26T10:00:00.000Z" });
    assert.equal(poll.should_publish, true);
    assert.equal(poll.publish_mode, "cloudflare_deploy_hook");
    assert.deepEqual(poll.claimed_request_ids, ["november-media", "rebuild_legacy_full_refresh_site_franchisee_id"]);
    const attempt = db.prepare("SELECT * FROM site_publish_attempts WHERE site_id = ? ORDER BY created_at DESC LIMIT 1").get(home);
    assert.equal(attempt.status, "claimed");
    assert.equal(attempt.source_revision, baseEnv.SOURCE_REVISION);
  } finally {
    db.close();
  }

  // --- backstop regression: the legacy cohort blocks the old orphan path ---
  {
    const db = createRealSchemaDb();
    seedFixture(db);
    const { fetchImpl } = makeFetch(db);
    let failed = false;
    try {
      await run(baseEnv, fetchImpl as never, { now: "2026-12-26T10:00:00.000Z" });
    } catch (error) {
      failed = true;
      assert.match(String(error), /legacy_queue_settlement_required/);
    }
    assert.equal(failed, true);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM site_publish_attempts").get().n), 0, "no recovery attempt is written");
    db.close();
  }

  // --- rollback when the trigger aborts part-way ---
  {
    const db = createRealSchemaDb();
    try {
      seedFixture(db);
      const { fetchImpl } = makeFetch(db);
      const planRollback = await planLegacySettlement(baseEnv, fetchImpl as never);
      db.exec("CREATE TRIGGER tmp_settlement_fail BEFORE UPDATE ON site_rebuild_requests WHEN OLD.id = 'legacy-34' BEGIN SELECT RAISE(ABORT, 'TMP_DRIFT'); END;");
      let failed = false;
      try {
        await applyLegacySettlement(baseEnv, fetchImpl as never, { digest: planRollback.digest });
      } catch {
        failed = true;
      }
      assert.equal(failed, true);
      db.exec("DROP TRIGGER tmp_settlement_fail");
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM legacy_queue_settlements").get().n), 0, "aborted ledger insert is rolled back");
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE site_id = ? AND status = 'queued' AND id LIKE 'legacy-%'").get(home).n), 35);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE id = 'rebuild_legacy_full_refresh_site_franchisee_id'").get().n), 0);
      const applied = await applyLegacySettlement(baseEnv, fetchImpl as never, { digest: planRollback.digest });
      assert.equal(applied.applied, true);
    } finally {
      db.close();
    }
  }

  // --- lost acknowledgment re-reads the ledger, never sends a second refresh ---
  {
    const db = createRealSchemaDb();
    try {
      seedFixture(db);
      const wrapped = makeFetch(db);
      const original = wrapped.fetchImpl;
      let dropped = false;
      const flaky: typeof original = async (url: any, init: any = {}) => {
        if (!dropped && init && typeof init.body === "string" && init.body.includes("INSERT INTO legacy_queue_settlements")) {
          const response = await original(url, init);
          dropped = true;
          throw new Error("connection lost after server committed");
        }
        return original(url, init);
      };
      const planFlaky = await planLegacySettlement(baseEnv, original as never);
      const result = await applyLegacySettlement(baseEnv, flaky as never, { digest: planFlaky.digest });
      assert.equal(dropped, true);
      assert.equal(result.applied, false);
      assert.equal(result.already_settled, true);
      assert.equal(result.replayed, true);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE reason = 'legacy_full_refresh'").get().n), 1);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM legacy_queue_settlements").get().n), 1);
    } finally {
      db.close();
    }
  }

  console.log("legacy queue settlement plan, apply, readback, interlock, refusals, rollback and lost-ack checks passed");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
