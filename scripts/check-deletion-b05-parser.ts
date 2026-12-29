// B05 — membership evidence parser: offsets are validated untrimmed, undefined is not empty history, and
// MEMBERSHIP_CHANGED is only reported when a reread shows a change.
import { counter, d1, deletionPayload, makeDb, snapshot, testActor } from "./_review-fixture";

const { deleteAccount } = require("../functions/_profile-account.js");
const env = { USER_BLOCK_SALT: "dummy-salt" };
const { check, done } = counter();

function seeded(effectiveAt?: string) {
  const db = makeDb();
  db.exec("INSERT INTO users(id, clerk_user_id, primary_email) VALUES ('u','u1','one@example.invalid')");
  if (effectiveAt !== undefined) {
    db.prepare("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e','u','free',?)").run(effectiveAt);
  }
  return db;
}

function withRow(db: ReturnType<typeof makeDb>, row: any) {
  const wrapped = d1(db);
  const prepare = wrapped.prepare;
  wrapped.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (sql.includes("AS active_paid_count\n")) {
      statement.first = async () => {
        if (row instanceof Error) throw row;
        return row;
      };
    }
    return statement;
  };
  return wrapped;
}

async function run(db: ReturnType<typeof makeDb>, wrapped = d1(db)) {
  const response = await deleteAccount(env, wrapped, testActor(), deletionPayload());
  return { status: response.status, body: await response.json() };
}

async function refused(name: string, db: ReturnType<typeof makeDb>, expected: number, wrapped = d1(db)) {
  const before = snapshot(db);
  const result = await run(db, wrapped);
  check(name, result.status === expected && snapshot(db) === before, `status=${result.status}`);
  db.close();
}

async function main() {
  for (const value of ["2026-01-15T12:00:00+14:00", "2026-01-15T12:00:00-14:00", "2026-01-15T12:00:00.000Z"]) {
    const db = seeded(value);
    const result = await run(db);
    check(`valid timestamp accepted ${value}`, result.status === 200, `status=${result.status}`);
    db.close();
  }
  for (const value of [
    "2026-01-15T12:00:00+14:01",
    "2026-01-15T12:00:00-14:30",
    "2026-01-15T12:00:00+15:00",
    "2026-01-15T12:00:00+01:60",
    "2026-01-15T12:00:00+34:91",
    "2026-01-15T12:00:00+1400",
    " 2026-01-15 12:00:00",
    "2026-01-15 12:00:00\n",
    "2026-02-30 12:00:00",
  ]) {
    await refused(`invalid timestamp refused ${JSON.stringify(value)}`, seeded(value), 409);
  }

  const rows: Array<[string, any, number]> = [
    ["undefined fields", { event_id: undefined, event_status: undefined, event_effective_at: undefined, active_paid_count: 0 }, 503],
    ["partial row", { event_id: null, event_status: null, active_paid_count: 0 }, 503],
    ["undefined paid count", { event_id: null, event_status: null, event_effective_at: null, active_paid_count: undefined }, 503],
    ["mixed null history", { event_id: null, event_status: "free", event_effective_at: null, active_paid_count: 0 }, 409],
    ["failed read", new Error("D1_ERROR"), 503],
  ];
  for (const [name, row, expected] of rows) {
    const db = seeded();
    await refused(name, db, expected, withRow(db, row));
  }

  {
    const db = seeded();
    const result = await run(db);
    check("confirmed empty history accepted", result.status === 200, `status=${result.status}`);
    const again = await run(db);
    check("duplicate submission reconciles", again.status === 200 && (db.prepare("SELECT COUNT(*) n FROM account_erasure_consents").get() as any).n === 1);
    db.close();
  }

  {
    const db = seeded("2026-01-15 12:00:00");
    const wrapped = d1(db, {
      beforeBatch: () => db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e2','u','premium','2026-02-15 12:00:00')"),
    });
    const result = await run(db, wrapped);
    check("established membership change reported", result.status === 409 && result.body.error === "MEMBERSHIP_CHANGED", `${result.status} ${result.body.error}`);
    db.close();
  }

  {
    // A guard failure with an unchanged membership is a conflict, but not a membership conflict.
    const db = seeded("2026-01-15 12:00:00");
    const wrapped = d1(db);
    wrapped.batch = async () => {
      throw new Error("D1_ERROR: CHECK constraint failed: ok = 1");
    };
    const before = snapshot(db);
    const result = await run(db, wrapped);
    check(
      "unrelated guard failure is not called a membership change",
      result.status === 409 && result.body.error !== "MEMBERSHIP_CHANGED" && snapshot(db) === before,
      `${result.status} ${result.body.error}`
    );
    db.close();
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
