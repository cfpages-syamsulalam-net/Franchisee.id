// @ts-nocheck -- offline test fixture, run with tsx
// B05 — deletion evidence and atomic membership guards.
// Verifies impossible calendar timestamps are refused, a concurrent membership change aborts the batch,
// and a repeated successful submission reconciles instead of writing duplicate consent/event/block rows.
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { createSchemaDb } from "./db-fixtures";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(ok ? "OK" : "FAIL", name, detail);
  if (!ok) failures += 1;
}

function gesture() {
  const points = [[10, 10], [40, 40], [90, 10]];
  const bytes = new Uint8Array(4 + points.length * 4);
  const view = new DataView(bytes.buffer);
  view.setInt16(0, 300, true);
  view.setInt16(2, 100, true);
  let px = 0, py = 0;
  points.forEach(([x, y], i) => {
    view.setInt16(4 + i * 4, x - px, true);
    view.setInt16(6 + i * 4, y - py, true);
    px = x; py = y;
  });
  return Buffer.from(bytes).toString("base64");
}

async function makeDb() {
  return createSchemaDb();
}

const ack = "2026-09-28.1";
const payload = {
  action: "delete_account",
  confirm: "HAPUS AKUN SAYA",
  acknowledgement_version: ack,
  contract_version: "2026-09-28.1",
  signer_full_name: "Test User",
  signature_format: "path/v1",
  signature_payload: gesture(),
  signature_point_count: 3,
};

async function main() {
  const { deleteAccount } = await import("../functions/_profile-account.js");
  const env = { USER_BLOCK_SALT: "dummy-salt", FRANCHISE_ASSETS: { async delete() {} } };
  const actor = {
    id: "u",
    primary_email: "one@example.invalid",
    status: "active",
    clerk_user_id: "u1",
    clerk_user: { emailAddresses: [{ emailAddress: "one@example.invalid", verification: { status: "verified" } }] },
  };

  {
    const db = await makeDb();
    try {
      db.exec("INSERT INTO users(id, clerk_user_id, primary_email) VALUES ('u','u1','one@example.invalid')");
      db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e','u','free','2026-02-30 12:00:00')");
      const wrapped = {
        prepare(sql) { let args = []; return { bind(...p) { args = p; return this; }, async first() { return db.prepare(sql).get(...args) ?? null; }, async all() { return { results: db.prepare(sql).all(...args) }; }, async run() { return { success: true, meta: db.prepare(sql).run(...args) }; } }; },
        async batch(items) { db.exec("SAVEPOINT s"); try { const out = []; for (const item of items) out.push(await item.run()); db.exec("RELEASE s"); return out; } catch (e) { db.exec("ROLLBACK TO s; RELEASE s"); throw e; } },
      };
      const res = await deleteAccount(env, wrapped, actor, payload);
      check("impossible calendar timestamp refused as unresolved", res.status === 409, `status=${res.status}`);
      check("no writes on unresolved membership", db.prepare("SELECT COUNT(*) n FROM account_erasure_consents").get().n === 0);
    } finally {
      db.close();
    }
  }

  {
    const db = await makeDb();
    try {
      db.exec("INSERT INTO users(id, clerk_user_id, primary_email) VALUES ('u','u1','one@example.invalid')");
      db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e','u','free','2026-01-01 00:00:00')");
      let changed = false;
      const wrapped = {
        prepare(sql) { let args = []; return { bind(...p) { args = p; return this; }, async first() { return db.prepare(sql).get(...args) ?? null; }, async all() { return { results: db.prepare(sql).all(...args) }; }, async run() { return { success: true, meta: db.prepare(sql).run(...args) }; } }; },
        async batch(items) {
          // The competing change commits before the batch starts, so the rollback cannot undo it.
          if (!changed) {
            changed = true;
            db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e2','u','premium','2026-02-01 00:00:00')");
          }
          db.exec("SAVEPOINT s");
          try {
            const out = [];
            for (const item of items) out.push(await item.run());
            db.exec("RELEASE s");
            return out;
          } catch (e) { db.exec("ROLLBACK TO s; RELEASE s"); throw e; }
        },
      };
      const res = await deleteAccount(env, wrapped, actor, payload);
      const body = await res.json();
      check("concurrent membership change refused with 409", res.status === 409 && body.error === "MEMBERSHIP_CHANGED", `status=${res.status} error=${body.error}`);
      check("guard rollback leaves no erasure writes", db.prepare("SELECT COUNT(*) n FROM account_erasure_consents").get().n === 0 && db.prepare("SELECT COUNT(*) n FROM user_blocks").get().n === 0);
    } finally {
      db.close();
    }
  }

  {
    const db = await makeDb();
    try {
      db.exec("INSERT INTO network_sites(id,domain,name,site_type) VALUES ('site_franchisee_id','home.invalid','home','franchisee')");
      db.exec("INSERT INTO users(id, clerk_user_id, primary_email) VALUES ('u','u1','one@example.invalid')");
      db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e','u','free','2026-01-01 00:00:00')");
      const wrapped = {
        prepare(sql) { let args = []; return { bind(...p) { args = p; return this; }, async first() { return db.prepare(sql).get(...args) ?? null; }, async all() { return { results: db.prepare(sql).all(...args) }; }, async run() { return { success: true, meta: db.prepare(sql).run(...args) }; } }; },
        async batch(items) { db.exec("SAVEPOINT s"); try { const out = []; for (const item of items) out.push(await item.run()); db.exec("RELEASE s"); return out; } catch (e) { db.exec("ROLLBACK TO s; RELEASE s"); throw e; } },
      };
      const first = await deleteAccount(env, wrapped, actor, payload);
      const second = await deleteAccount(env, wrapped, actor, payload);
      const firstBody = await first.json();
      const secondBody = await second.json();
      const one = (table) => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
      check("first erasure succeeds", first.status === 200 && firstBody.success === true, `status=${first.status} body=${JSON.stringify(firstBody)}`);
      check("repeat erasure succeeds idempotently", second.status === 200 && secondBody.success === true, `status=${second.status} body=${JSON.stringify(secondBody)}`);
      check("exactly one consent", one("account_erasure_consents") === 1, `n=${one("account_erasure_consents")}`);
      check("one terminal membership event", one("user_membership_events") === 2, `n=${one("user_membership_events")}`);
      check("one terminal status event", db.prepare("SELECT COUNT(*) n FROM user_status_events WHERE status='blocked'").get().n === 1);
      check("one block for the single email", one("user_blocks") === 1, `n=${one("user_blocks")}`);
    } finally {
      db.close();
    }
  }

  console.log(failures === 0 ? "all deletion membership guard checks passed" : `${failures} deletion membership guard checks failed`);
  if (failures > 0) process.exitCode = 1;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });