// Offline test of the request limits against a database with the hosted ceilings.
// Run with: pnpm exec tsx scripts/check-request-limits.ts
import assert from "node:assert/strict";

// @ts-ignore Pages Functions are plain JavaScript modules.
import { REQUEST_LIMITS, burstExceeded, dailyCapReached, limitRequest, resetBurstMemory, uploadCapReached, visitorAddress } from "../functions/_request-limits.js";
// @ts-ignore
import { onRequestGet as brandMatch } from "../functions/brand-match.js";
import { createTestDb, makeD1 } from "./db-fixtures";

const request = (address?: string) =>
  new Request("https://franchisee.id/brand-match?name=Kopi%20Uji", address ? { headers: { "cf-connecting-ip": address } } : {});

async function main() {
  const sqlite = createTestDb();
  const db = makeD1(sqlite);
  const env = { franchise_db: db, USER_BLOCK_SALT: "test" };
  const rows = () => sqlite.prepare("SELECT day, bucket, used FROM request_limits ORDER BY bucket").all() as any[];
  const written = () => Number((sqlite.prepare("SELECT total_changes() AS n").get() as any).n);
  const limit = { visitor: 3, total: 5 };
  const today = new Date("2027-01-02T03:00:00Z");

  sqlite.prepare("INSERT INTO request_limits (day, bucket, used) VALUES ('2027-01-01', 'a', 9)").run();
  for (let call = 0; call < 3; call += 1) assert.equal(await dailyCapReached(db, "a", "one", limit, today), false);
  assert.deepEqual(rows().map((row) => [row.day, row.bucket, row.used]),
    [["2027-01-02", "a", 3], ["2027-01-02", "a:one", 3]], "counts per visitor and in total, and drops earlier days");

  let before = written();
  assert.equal(await dailyCapReached(db, "a", "one", limit, today), true, "the visitor cap refuses");
  assert.equal(written(), before, "a refused call writes nothing");

  assert.equal(await dailyCapReached(db, "a", "two", limit, today), false);
  assert.equal(await dailyCapReached(db, "a", "three", limit, today), false);
  before = written();
  assert.equal(await dailyCapReached(db, "a", "four", limit, today), true, "the total cap refuses a new visitor");
  assert.equal(written(), before, "a new visitor over the total cap writes nothing");

  assert.equal(await dailyCapReached(db, "a", "one", limit, new Date("2027-01-03T00:00:01Z")), false, "a new day starts again");

  resetBurstMemory();
  assert.equal(burstExceeded("b", "x", 2, 0), false);
  assert.equal(burstExceeded("b", "x", 2, 1), false);
  assert.equal(burstExceeded("b", "x", 2, 2), true);
  assert.equal(burstExceeded("b", "y", 2, 2), false, "another visitor is not affected");
  assert.equal(burstExceeded("b", "x", 2, 10001), false, "the burst window passes");

  assert.equal(visitorAddress(request("2001:db8:1:2:aaaa::1")), "2001:db8:1:2");
  assert.equal(visitorAddress(request("2001:db8::1")), "2001:db8:0:0");
  assert.equal(visitorAddress(request("203.0.113.9")), "203.0.113.9");

  resetBurstMemory();
  assert.equal(await limitRequest(request(), env, "brand-match"), null, "a call without Cloudflare's header is not counted");

  let refused: Response | null = null;
  const allowed = REQUEST_LIMITS["brand-match"].burst;
  for (let call = 0; call <= allowed; call += 1) refused = (await brandMatch({ request: request("203.0.113.9"), env })) as Response;
  assert.equal(refused!.status, 429, "the address refuses a burst");
  assert.ok(refused!.headers.get("Retry-After"));
  assert.ok(!JSON.stringify(rows()).includes("203.0.113.9"), "visitor addresses are not stored");

  const owner = { id: "u1", roles: [{ role: "franchisor" }] };
  const allowedUploads = REQUEST_LIMITS.upload.visitor;
  for (let call = 0; call < allowedUploads; call += 1) assert.equal(await uploadCapReached(request("203.0.113.11"), env, owner), false);
  assert.equal(await uploadCapReached(request("203.0.113.11"), env, owner), true, "an account has a daily upload cap");
  assert.equal(await uploadCapReached(request("203.0.113.11"), env, { id: "u1", roles: [{ role: "admin" }] }), false, "the admin is not held back");

  resetBurstMemory();
  sqlite.exec("DROP TABLE request_limits");
  assert.equal(await limitRequest(request("203.0.113.10"), env, "brand-match"), null, "a database problem does not take the address down");

  console.log("Request limit checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
