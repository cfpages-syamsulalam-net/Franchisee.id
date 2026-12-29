// Part 4: the three offline D1 adapters answer as D1 does and run on the joined schema (review finding P1-05).
// Test data only. No network access.
// Run from app/:  pnpm exec tsx scripts/check-part4-test-adapters.ts
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { counter, d1, erasureInputs, makeDb } from "./_review-fixture";
import { createD1LikeDb } from "./brand-proof-harness";
import { createSchemaDb, makeD1 } from "./db-fixtures";

const req = createRequire(__filename);
const { eraseAccount } = req("../functions/_account-erasure.js");

const { check, done } = counter();
const APP = path.resolve(__dirname, "..");

const PROBE_TRIGGER = `CREATE TABLE probe (id INTEGER PRIMARY KEY, v TEXT);
  CREATE TABLE probe_log (id INTEGER);
  CREATE TRIGGER probe_after AFTER INSERT ON probe BEGIN INSERT INTO probe_log VALUES (new.id); END;`;

function adapters(): Array<[string, any, any]> {
  const plain = createSchemaDb();
  const review = makeDb();
  const proof = createD1LikeDb();
  return [
    ["db-fixtures", makeD1(plain), plain],
    ["review-fixture", d1(review), review],
    ["proof-harness", proof, proof.raw],
  ];
}

async function replies() {
  for (const [name, adapter, sqlite] of adapters()) {
    sqlite.exec(PROBE_TRIGGER);
    const insert = () => adapter.prepare("INSERT INTO probe (v) VALUES (?)").bind("dummy");
    const single = await insert().run();
    check(`${name}: single write is acknowledged with trigger rows`, single.success === true && single.meta.changes === 2, JSON.stringify(single));
    const batch = await adapter.batch([insert(), insert()]);
    check(`${name}: each batched write is acknowledged with trigger rows`, batch.length === 2 && batch.every((r: any) => r.success === true && r.meta.changes === 2), JSON.stringify(batch));
    const read = await adapter.prepare("SELECT COUNT(*) AS n FROM probe").all();
    check(`${name}: a read returns its rows`, read.results?.[0]?.n === 3, JSON.stringify(read));
    const [selected, withRead] = await adapter.batch([
      adapter.prepare("SELECT COUNT(*) AS n FROM probe"),
      adapter.prepare("WITH p AS (SELECT ? AS v) SELECT v FROM p").bind("dummy"),
    ]);
    check(`${name}: a batched read keeps its rows`, selected.success === true && selected.results?.[0]?.n === 3, JSON.stringify(selected));
    check(`${name}: a batched WITH read keeps its row`, withRead.success === true && withRead.results?.[0]?.v === "dummy", JSON.stringify(withRead));
    const withWrite = () => adapter.prepare("WITH p AS (SELECT 'with' AS v) INSERT INTO probe (v) SELECT v FROM p");
    const alone = await withWrite().run();
    const [together] = await adapter.batch([withWrite()]);
    check(`${name}: a WITH write keeps its changes`, alone.meta.changes === 2 && together.meta.changes === 2, `${JSON.stringify(alone)} ${JSON.stringify(together)}`);
    const [returned] = await adapter.batch([adapter.prepare("INSERT INTO probe (v) VALUES ('returning') RETURNING v")]);
    check(`${name}: a returning write keeps its row and changes`, returned.results?.[0]?.v === "returning" && returned.meta.changes === 2, JSON.stringify(returned));
    const before = JSON.stringify(sqlite.prepare("SELECT * FROM probe").all());
    let failed = false;
    try {
      await adapter.batch([insert(), adapter.prepare("INSERT INTO probe (id, v) VALUES (1, 'dup')")]);
    } catch {
      failed = true;
    }
    check(`${name}: a mid-batch abort rolls everything back`, failed && JSON.stringify(sqlite.prepare("SELECT * FROM probe").all()) === before);
    const columns = Array.from({ length: 101 }, (_, i) => `1 AS c${i}`).join(", ");
    for (const [probe, sql, reason] of [["101 columns", `SELECT ${columns}`, /too many columns/], ["variable 101", "SELECT ?101", /variable number/]] as const) {
      let message = "";
      try {
        await adapter.prepare(sql).all();
      } catch (error: any) {
        message = String(error?.message || error);
      }
      check(`${name}: ${probe} refused`, reason.test(message), message);
    }
  }
}

// One invocation may make 1,000 requests: each single statement, and a whole batch once.
async function requestCeiling() {
  for (const order of ["batch first", "batch last"]) {
    for (const [name, adapter] of adapters()) {
      const one = () => adapter.prepare("SELECT 1 AS n");
      let replies: any[] = [];
      let failure = "";
      try {
        if (order === "batch first") replies = await adapter.batch([one(), one()]);
        for (let i = 0; i < 999; i += 1) await one().first();
        if (order === "batch last") replies = await adapter.batch([one(), one()]);
      } catch (error: any) {
        failure = String(error?.message || error);
      }
      check(`${name}, ${order}: 1,000 requests allowed`, failure === "" && replies.length === 2 && replies.every((r) => r.results?.[0]?.n === 1), `${failure} ${JSON.stringify(replies)}`);
      for (const [kind, extra] of [["single", () => one().first()], ["batch", () => adapter.batch([one()])]] as const) {
        let refused = "";
        try {
          await extra();
        } catch (error: any) {
          refused = String(error?.message || error);
        }
        check(`${name}, ${order}: request 1,001 as a ${kind} is refused`, /too many API requests/.test(refused), refused);
      }
      if (adapter.newInvocation) {
        adapter.newInvocation();
        check(`${name}, ${order}: a new invocation starts again`, (await one().first())?.n === 1);
      }
    }
  }
}

// An answer without its acknowledgement must never read as a committed erasure.
async function missingAcknowledgement() {
  for (const [label, drop] of [["complete replies", false], ["a missing acknowledgement", true]] as const) {
    for (const [name, adapter, sqlite] of adapters()) {
      sqlite.exec("INSERT INTO users(id, clerk_user_id, primary_email, status) VALUES ('u','u1','one@example.invalid','active')");
      const inputs = await erasureInputs(adapter, "u", "dummy-salt");
      const batch = adapter.batch.bind(adapter);
      if (drop) adapter.batch = async (items: any[]) => (await batch(items)).map(({ success: _success, ...rest }: any) => rest);
      const result = await eraseAccount(adapter, "u", inputs);
      check(`${name}, ${label}: erasure ${drop ? "is not" : "is"} reported committed`, (result.state === "committed") === !drop, JSON.stringify(result));
    }
  }
}

function sources() {
  const markers: string[] = [];
  const scan = (dir: string) => {
    for (const entry of readdirSync(path.join(APP, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) scan(relative);
      else if (/\.(js|mjs|cjs|ts|astro|md)$/.test(entry.name) && /^(<{7}|>{7}) /m.test(readFileSync(path.join(APP, relative), "utf8"))) markers.push(relative);
    }
  };
  for (const dir of ["functions", "js", "scripts", "src"]) scan(dir);
  if (/^(<{7}|>{7}) /m.test(readFileSync(path.join(APP, "CODEBASE.md"), "utf8"))) markers.push("CODEBASE.md");
  check("no unresolved merge markers", markers.length === 0, markers.join(", "));
}

async function main() {
  for (const test of [replies, requestCeiling, missingAcknowledgement, sources]) {
    try {
      await test();
    } catch (error: any) {
      check(`${test.name} ran`, false, String(error?.stack || error).slice(0, 600));
    }
  }
  done();
}
main();
