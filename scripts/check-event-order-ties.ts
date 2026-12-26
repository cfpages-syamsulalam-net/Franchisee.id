import assert from "node:assert/strict";
import { getCurrentMembership, getCurrentUserStatus, recordMembershipEvent, userStatusEventStatement } from "../functions/_clerk-auth.js";
import { createTestDb, makeD1, seedUser } from "./db-fixtures";

// Two events written in the same millisecond must still resolve to the one written last.
async function main() {
  const db = createTestDb();
  const d1 = makeD1(db);
  seedUser(db, "user_tie");
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args: any[]) {
      super(...((args.length ? args : [RealDate.UTC(2026, 0, 2, 3, 4, 5, 6)]) as []));
    }
  } as DateConstructor;
  try {
    await recordMembershipEvent(d1, { userId: "user_tie", status: "premium", reason: "purchase" });
    await recordMembershipEvent(d1, { userId: "user_tie", status: "free", reason: "account_deleted" });
    await userStatusEventStatement(d1, "user_tie", "active", "first").run();
    await userStatusEventStatement(d1, "user_tie", "blocked", "second").run();
  } finally {
    globalThis.Date = RealDate;
  }
  assert.equal(await getCurrentMembership(d1, "user_tie"), "free");
  assert.equal(await getCurrentUserStatus(d1, "user_tie"), "blocked");
  console.log("event order tie check passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
