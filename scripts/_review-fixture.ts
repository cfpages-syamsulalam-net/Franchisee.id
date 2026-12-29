// @ts-nocheck -- offline test fixture, run with tsx
// Shared offline fixture for the part 3 checks: the real schema in an in-memory SQLite behind a D1-shaped adapter.
// Test data only. No network access.
import { DatabaseSync } from "node:sqlite";
import { createSchemaDb } from "./db-fixtures";

export function makeDb(): DatabaseSync {
  const db = createSchemaDb();
  db.exec(
    "INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES ('site_franchisee_id','home.invalid','home','franchisee')"
  );
  return db;
}

export type Hooks = {
  beforeBatch?: (statements: any[]) => void;
  beforePrepare?: (sql: string) => void;
  failAt?: number;
};

// Statement limits of D1, measured on the local workerd engine (sqlLength is the documented 100 KB). Plain SQLite
// allows far more, so without these a query that D1 refuses would pass here.
export const D1_LIMITS = {
  compoundSelect: 5,
  functionArg: 127,
  exprDepth: 100,
  variableNumber: 100,
  column: 100,
  likePatternLength: 50,
  sqlLength: 100_000,
};

export function d1(db: DatabaseSync, hooks: Hooks = {}) {
  Object.assign((db as any).limits, D1_LIMITS);
  // `calls` counts D1 requests as one invocation would: each single statement, and a whole batch once.
  const state = { steps: 0, batches: 0, calls: 0 };
  const call = () => {
    state.calls += 1;
    if (state.calls > 1000) throw new Error("D1_ERROR: too many API requests by single worker invocation");
  };
  const totalChanges = () => Number((db.prepare("SELECT total_changes() AS n").get() as any).n);
  const api = {
    state,
    hooks,
    prepare(sql: string) {
      hooks.beforePrepare?.(sql);
      let values: any[] = [];
      // What D1 answers for one statement: the rows it returns, and the rows it changed, triggers included.
      const execute = () => {
        const prepared = db.prepare(sql);
        const before = totalChanges();
        let results: unknown[] = [];
        if (prepared.columns().length) results = prepared.all(...values);
        else prepared.run(...values);
        return { success: true, results, meta: { changes: totalChanges() - before } };
      };
      const statement: any = {
        sql,
        bind(...args: any[]) {
          values = args;
          return statement;
        },
        execute,
        async first() {
          call();
          return db.prepare(sql).get(...values) ?? null;
        },
        async all() {
          call();
          return { success: true, results: db.prepare(sql).all(...values) };
        },
        async run() {
          call();
          return execute();
        },
      };
      return statement;
    },
    async batch(items: any[]) {
      hooks.beforeBatch?.(items);
      state.batches += 1;
      state.steps = items.length;
      call();
      db.exec("SAVEPOINT fixture_batch");
      try {
        const results = [];
        for (let index = 0; index < items.length; index += 1) {
          if (index === hooks.failAt) throw new Error("test rollback");
          results.push(items[index].execute());
        }
        db.exec("RELEASE fixture_batch");
        return results;
      } catch (error) {
        db.exec("ROLLBACK TO fixture_batch; RELEASE fixture_batch");
        throw error;
      }
    },
  };
  return api;
}

export function snapshot(db: DatabaseSync): string {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as any[];
  return JSON.stringify(tables.map((table) => db.prepare(`SELECT * FROM "${table.name}"`).all()));
}

export function counter() {
  const state = { passed: 0, failed: 0 };
  return {
    state,
    check(name: string, ok: boolean, detail = "") {
      console.log(ok ? "OK" : "FAIL", name, detail);
      if (ok) state.passed += 1;
      else state.failed += 1;
    },
    done() {
      console.log(`passed ${state.passed} failed ${state.failed}`);
      if (state.failed) process.exitCode = 1;
    },
  };
}

function gesturePayload(): string {
  const points = [
    [10, 10],
    [40, 40],
    [90, 10],
  ];
  const bytes = new Uint8Array(4 + points.length * 4);
  const view = new DataView(bytes.buffer);
  view.setInt16(0, 300, true);
  view.setInt16(2, 100, true);
  let px = 0;
  let py = 0;
  points.forEach(([x, y], index) => {
    view.setInt16(4 + index * 4, x - px, true);
    view.setInt16(6 + index * 4, y - py, true);
    px = x;
    py = y;
  });
  return Buffer.from(bytes).toString("base64");
}

export function deletionPayload() {
  const { CURRENT_ACKNOWLEDGEMENT_VERSION, CURRENT_CONTRACT_VERSION } = require("../functions/_profile-schemas.js");
  return {
    action: "delete_account",
    confirm: "HAPUS AKUN SAYA",
    acknowledgement_version: CURRENT_ACKNOWLEDGEMENT_VERSION,
    contract_version: CURRENT_CONTRACT_VERSION,
    signer_full_name: "Test User",
    signature_format: "path/v1",
    signature_payload: gesturePayload(),
    signature_point_count: 3,
  };
}

/** A signed-in actor whose primary address is verified live. */
export function testActor(id = "u", email = "one@example.invalid") {
  return {
    id,
    primary_email: email,
    status: "active",
    clerk_user_id: `${id}1`,
    roles: [],
    clerk_user: { emailAddresses: [{ emailAddress: email, verification: { status: "verified" } }] },
  };
}

/** The inputs `deleteAccount` supplies, for checks that call the erasure module directly. */
export async function erasureInputs(db: any, userId: string, salt: string, homeSiteId = "site_franchisee_id") {
  const auth = require("../functions/_clerk-auth.js");
  const user = await db.prepare("SELECT clerk_user_id, primary_email FROM users WHERE id = ?").bind(userId).first();
  const links = await db
    .prepare("SELECT email_at_link FROM user_identities WHERE user_id = ? AND revoked_at IS NULL")
    .bind(userId)
    .all();
  const primaryEmail = String(user.primary_email).toLowerCase();
  const verifiedEmails = [
    ...new Set([primaryEmail, ...links.results.map((row: any) => String(row.email_at_link || "").toLowerCase())].filter(Boolean)),
  ] as string[];
  const block = await auth.blockAccountStatements(db, {
    userId,
    email: primaryEmail,
    salt,
    requestSource: "self_service",
    acknowledgementVersion: "test",
    extraEmails: verifiedEmails,
  });
  const emailHashes: string[] = [];
  for (const email of verifiedEmails) emailHashes.push(await auth.hashBlockedEmail(email, salt));
  const consentId = `consent_${userId}`;
  const membershipEventId = `member_end_${userId}`;
  const statusEventId = `status_end_${userId}`;
  return {
    homeSiteId,
    identity: { clerkUserId: user.clerk_user_id, primaryEmail, verifiedEmails },
    block: { statements: block.statements, emailHashes },
    consent: {
      id: consentId,
      statement: db
        .prepare(
          `INSERT INTO account_erasure_consents
             (id, user_id, signer_full_name, signature_format, signature_payload, contract_version, acknowledgement_version)
           VALUES (?, ?, 'Test User', 'path/v1', 'AAAA', 'test', 'test')`
        )
        .bind(consentId, userId),
    },
    terminal: {
      membershipEventId,
      statusEventId,
      statements: [
        auth.membershipEventStatement(db, { id: membershipEventId, userId, status: "free", reason: "account_deleted", siteId: homeSiteId }),
        auth.userStatusEventStatement(db, userId, "blocked", "test", userId, null, statusEventId),
      ],
    },
  };
}
