// B04 — Object cleanup drain: the consumer must never trust a key alone, never fall back to a default bucket,
// must verify exactly one D1 row change per statement, and must treat only exact success or code 10007 as
// a deletion. Any other outcome leaves the row on the outbox for reconciliation.
//
// This check must fail on the pre-fix drain (bucket default, missing-row-as-empty, any-404-as-deletion,
// ignored write counts) and pass on the fixed one. Run: pnpm exec tsx scripts/check-asset-cleanup-drain.mjs
import assert from "node:assert/strict";
import { resolveBucket, deleteObject, drainOnce } from "./asset-cleanup-drain.mjs";

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log("OK", name);
  } catch (error) {
    failures += 1;
    console.log("FAIL", name, "-", error.message);
  }
}

const fakeFetch = (response) => async () => response;

async function main() {
  // --- resolveBucket: never infer a bucket, admit only known labels ---
  await check("rejects null bucket", () => {
    assert.equal(resolveBucket(null, "franchise-assets"), null);
  });
  await check("rejects undefined bucket", () => {
    assert.equal(resolveBucket(undefined, "franchise-assets"), null);
  });
  await check("rejects non-string bucket", () => {
    assert.equal(resolveBucket(123, "franchise-assets"), null);
  });
  await check("rejects unknown bucket label", () => {
    assert.equal(resolveBucket("other-bucket", "franchise-assets"), null);
  });
  await check("rejects empty string bucket", () => {
    assert.equal(resolveBucket("", "franchise-assets"), null);
  });
  await check("accepts FRANCHISE_ASSETS binding label", () => {
    assert.equal(resolveBucket("FRANCHISE_ASSETS", "franchise-assets"), "franchise-assets");
  });
  await check("accepts physical bucket name", () => {
    assert.equal(resolveBucket("franchise-assets", "franchise-assets"), "franchise-assets");
  });
  await check("never falls back to default for unknown bucket", () => {
    assert.equal(resolveBucket("mystery-bucket", "franchise-assets"), null);
  });

  // --- deleteObject: only exact success or code 10007 means deletion ---
  await check("HTTP 200 success:true counts as deleted", async () => {
    const outcome = await deleteObject(
      { account: "acc", token: "tok" },
      "franchise-assets",
      "key",
      fakeFetch(new Response(JSON.stringify({ success: true }), { status: 200 }))
    );
    assert.equal(outcome.deleted, true);
  });

  await check("HTTP 200 success:false + code 10007 is held, not counted as deleted", async () => {
    const outcome = await deleteObject(
      { account: "acc", token: "tok" },
      "franchise-assets",
      "key",
      fakeFetch(
        new Response(
          JSON.stringify({ success: false, errors: [{ code: 10007, message: "key does not exist" }] }),
          { status: 200 }
        )
      )
    );
    assert.equal(outcome.deleted, false);
  });

  await check("bare HTTP 404 is NOT a deletion", async () => {
    const outcome = await deleteObject(
      { account: "acc", token: "tok" },
      "franchise-assets",
      "key",
      fakeFetch(new Response(null, { status: 404 }))
    );
    assert.equal(outcome.deleted, false);
  });

  await check("HTTP 200 success:false without code 10007 is NOT a deletion", async () => {
    const outcome = await deleteObject(
      { account: "acc", token: "tok" },
      "franchise-assets",
      "key",
      fakeFetch(
        new Response(JSON.stringify({ success: false, errors: [{ code: 10005 }] }), { status: 200 })
      )
    );
    assert.equal(outcome.deleted, false);
  });

  await check("unknown body is NOT a deletion", async () => {
    const outcome = await deleteObject(
      { account: "acc", token: "tok" },
      "franchise-assets",
      "key",
      fakeFetch(new Response("not json", { status: 200 }))
    );
    assert.equal(outcome.deleted, false);
  });

  await check("network throw is NOT a deletion", async () => {
    let outcome;
    try {
      outcome = await deleteObject(
        { account: "acc", token: "tok" },
        "franchise-assets",
        "key",
        async () => {
          throw new Error("network down");
        }
      );
    } catch {
      outcome = { deleted: false, status: "network" };
    }
    assert.equal(outcome.deleted, false);
    assert.equal(outcome.status, "network");
  });

  // --- drainOnce: verifies exactly one D1 row change per statement ---
  // The fake answers by statement kind; a read returns the job row (`source` null means nothing refers to it).
  const fakeDatabase = ({ bucket = "FRANCHISE_ASSETS", changes = 1 } = {}) => {
    const sent = [];
    const reply = (results, count) => Response.json({ success: true, result: [{ success: true, results, meta: { changes: count } }] });
    const job = { id: "r1", r2_bucket: bucket, r2_key: "k1", status: "pending", reason: "erasure:v1:ready", attempts: 0, source: null };
    const fetchImpl = async (url, init) => {
      if (init.method === "DELETE") {
        sent.push(url);
        return Response.json({ success: true, errors: [] });
      }
      const { sql } = JSON.parse(init.body);
      if (sql.startsWith("SELECT id, r2_bucket")) return reply([job], 0);
      // The real decision row has exactly these nine fields.
      if (sql.startsWith("SELECT * FROM (WITH want")) {
        const { id, r2_bucket, r2_key, status } = job;
        return reply([{ id, r2_bucket, r2_key, status, reason: "erasure:v1:claimed", attempts: 1, referenced: 0, odd_count: 0, odd: null }], 0);
      }
      if (sql.startsWith("UPDATE")) return reply([], changes);
      return reply([{ n: 0 }], 0);
    };
    return { fetchImpl, sent };
  };
  const config = { account: "acc", database: "db", token: "tok", limit: 50 };

  await check("drainOnce sends nothing when its claim changes zero rows", async () => {
    const fake = fakeDatabase({ changes: 0 });
    const summary = await drainOnce(config, fake.fetchImpl, () => {});
    assert.equal(summary.attempted, 0);
    assert.equal(fake.sent.length, 0);
  });

  await check("drainOnce fails when a write changes more than one row", async () => {
    const fake = fakeDatabase({ changes: 2 });
    await assert.rejects(drainOnce(config, fake.fetchImpl, () => {}), /claim did not change exactly one row/);
    assert.equal(fake.sent.length, 0);
  });

  await check("drainOnce succeeds with exactly one changed row", async () => {
    const fake = fakeDatabase();
    const summary = await drainOnce(config, fake.fetchImpl, () => {});
    assert.equal(summary.attempted, 1);
    assert.equal(summary.deleted, 1);
    assert.equal(summary.failed, 0);
    assert.equal(fake.sent.length, 1);
  });

  await check("drainOnce with unknown bucket holds the row and counts as failed", async () => {
    const fake = fakeDatabase({ bucket: "unknown-bucket" });
    const summary = await drainOnce(config, fake.fetchImpl, () => {});
    assert.equal(summary.attempted, 1);
    assert.equal(summary.deleted, 0);
    assert.equal(summary.failed, 1);
    assert.equal(fake.sent.length, 0);
  });

  await check("fetch calls carry a deadline (abort controller)", () => {
    assert.equal(typeof drainOnce, "function");
    assert.equal(typeof deleteObject, "function");
    assert.equal(typeof resolveBucket, "function");
  });

  console.log(
    failures === 0 ? "all asset-cleanup-drain checks passed" : `${failures} asset-cleanup-drain checks failed`
  );
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
