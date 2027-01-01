// Round 8, B04: every stored object has a durable owner before it is written, the planner and the consumer agree on
// what still refers to it, and a cleanup run is bounded and honest. Offline, real schema, fake storage.
import { counter, d1, deletionPayload, makeDb, snapshot, testActor } from "./_review-fixture";

let outbound = 0;
globalThis.fetch = (async () => {
  outbound += 1;
  throw new Error("offline");
}) as typeof fetch;

const { deleteAccount } = require("../functions/_profile-account.js");
const auth = require("../functions/_clerk-auth.js");
require.cache[require.resolve("../functions/_clerk-auth.js")]!.exports = {
  ...auth,
  requireD1User: async () => testActor(),
  requireD1UserFast: async () => testActor(),
};
const upload = require("../functions/profile-upload.js");
const { runCleanup } = require("../functions/_asset-cleanup.mjs");
const { proposalKnowledgeStatements } = require("../functions/_proposal-knowledge.js");
const { unreservedObjectStatements } = require("../functions/_active-actor.js");
const t = counter();

const SEED =
  "INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','one@example.invalid'),('w','w1','two@example.invalid');" +
  "INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES ('a','Alpha','alpha','site_franchisee_id','free','u');" +
  "INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status) VALUES('ca','a','u','approved');" +
  "INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('p','test');";
const DOC =
  "INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('solo','a','proposal','FRANCHISE_ASSETS','unique/doc.pdf');";
const job = (id: string, key: string, extra = "") =>
  `INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES('${id}','franchise-assets','${key}','erasure:v1:ready');` + extra;
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0)
);

async function run(seed: string, work: (db: any, D: any, n: (from: string) => number) => Promise<void>) {
  const db = makeDb();
  try {
    db.exec(SEED + seed);
    const D = d1(db);
    const n = (from: string) => Number((db.prepare(`SELECT COUNT(*) c FROM ${from}`).get() as any).c);
    await work(db, D, n);
    t.check("no foreign key violations", n("pragma_foreign_key_check") === 0);
  } catch (error: any) {
    t.check("case ran", false, error?.message);
  } finally {
    db.close();
  }
}

const erase = async (D: any) =>
  (await deleteAccount({ franchise_db: D, USER_BLOCK_SALT: "dummy-salt" }, D, testActor(), deletionPayload())).status as number;

const uploadRequest = (size: number = PNG.length) => new Request("https://local.invalid/profile-upload?franchise_id=a&asset_type=logo", {
  method: "POST", headers: { "Content-Type": "image/png", "Content-Length": String(size) }, body: new Uint8Array(PNG),
});

async function post(D: any, put: (key: string, body: any, options: any) => any) {
  const response = await upload.onRequestPost({
    request: uploadRequest(),
    env: { franchise_db: D, FRANCHISE_ASSETS_PUBLIC_BASE_URL: "https://static.invalid", FRANCHISE_ASSETS: { put } },
  });
  return { status: response.status as number, text: await response.text() };
}
const stored = (key: string) => ({ key, size: PNG.length });
const writing = "asset_cleanup_outbox WHERE reason='erasure:v1:writing'";

/** The consumer against the real database; `during` runs right after the claim. */
function io(db: any, state: { sends: number; queries: string[] }, during?: () => void) {
  return {
    read: async (sql: string, params: any[]) => {
      state.queries.push(sql);
      return db.prepare(sql).all(...params);
    },
    write: async (sql: string, params: any[]) => {
      const changes = db.prepare(sql).run(...params).changes;
      if (sql.includes("attempts = attempts + 1")) during?.();
      return Number(changes);
    },
    remove: async () => {
      state.sends += 1;
      return { deleted: true };
    },
  };
}

async function uploads() {
  await run("", async (_db, D, n) => {
    let puts = 0;
    let erased = 0;
    let options: any;
    const res = await post(D, async (key, _body, o) => {
      puts += 1;
      options = o;
      t.check("the key is reserved before it is stored", n(`${writing} AND r2_key='${key}' AND user_id='u' AND franchise_id='a'`) === 1);
      erased = await erase(D);
      return stored(key);
    });
    t.check("erasure during a put waits", erased === 409, String(erased));
    t.check("the upload then links and drops its reservation", res.status === 200 && puts === 1 && n("franchise_assets") === 1 && n(writing) === 0, res.text);
    t.check("the put is create-only", options?.onlyIf?.get?.("If-None-Match") === "*");
    t.check("erasure afterwards succeeds and queues the object", (await erase(D)) === 200 && n("asset_cleanup_outbox WHERE reason='erasure:v1:ready'") === 1);
  });
  await run("", async (_db, D, n) => {
    let puts = 0;
    const real = D.prepare;
    let erased = 0;
    let pending: Promise<void> | null = null;
    // Deletion commits after the listing was read and before the reservation is created.
    D.prepare = (sql: string) => {
      const statement = real(sql);
      if (sql.includes("FROM franchise_site_publications") && sql.includes("AS published")) {
        const first = statement.first.bind(statement);
        statement.first = async () => {
          const row = await first();
          pending = erase(D).then((status) => void (erased = status));
          await pending;
          return row;
        };
      }
      return statement;
    };
    const res = await post(D, async (key) => {
      puts += 1;
      return stored(key);
    });
    t.check("a deletion that wins stores nothing", erased === 200 && puts === 0 && res.status === 500 && n("franchise_assets") === 0 && n(writing) === 0, `${erased} ${puts} ${res.status}`);
  });
  for (const [name, put] of [
    ["lost put", async () => Promise.reject(new Error("private-marker key"))],
    ["unconfirmed put", async () => undefined],
  ] as const) {
    await run("", async (db, D, n) => {
      const res = await post(D, put as any);
      t.check(`${name}: an attributable reservation stays and nothing is linked`, res.status === 500 && n(writing) === 1 && n("franchise_assets") === 0);
      t.check(`${name}: no storage text in the reply or log`, !res.text.includes("private-marker") && !n("operation_events WHERE message LIKE '%private-marker%'"));
      t.check(`${name}: erasure waits for reconciliation`, (await erase(D)) === 409);
      const state = { sends: 0, queries: [] as string[] };
      const fresh = await runCleanup(io(db, state), { limit: 10 });
      t.check(`${name}: the consumer does not send it, and an upload in progress is not a failure`, state.sends === 0 && fresh.unresolved === 0);
      db.exec("UPDATE asset_cleanup_outbox SET updated_at=datetime('now','-1 hour')");
      t.check(`${name}: once stale it is reported`, (await runCleanup(io(db, state), { limit: 10 })).unresolved === 1 && state.sends === 0);
    });
  }
  await run("CREATE TEMP TRIGGER fail_link BEFORE INSERT ON franchise_assets BEGIN SELECT RAISE(ABORT,'down'); END;", async (_db, D, n) => {
    const res = await post(D, async (key) => stored(key));
    t.check("a failed final batch keeps the reservation", res.status === 500 && n(writing) === 1 && n("franchise_assets") === 0 && !res.text.includes("down"), res.text);
  });
  await run("", async (_db, D, n) => {
    const real = D.batch;
    let batches = 0;
    D.batch = async (items: any[]) => {
      const results = await real(items);
      batches += 1;
      if (batches === 2) throw new Error("reply lost");
      return results;
    };
    const res = await post(D, async (key) => stored(key));
    t.check("a lost reply after the link is read from the records", res.status === 200 && n("franchise_assets") === 1 && n(writing) === 0, res.text);
  });
  await run("", async (_db, D, n) => {
    let puts = 0;
    D.batch = async (items: any[]) => items.map(() => ({}));
    const res = await post(D, async (key) => (puts++, stored(key)));
    t.check("an unacknowledged reservation stops before storage", res.status === 500 && puts === 0 && n(writing) === 0);
  });
  for (const mode of ["overlap", "erasure first"] as const) {
    await run(DOC, async (_db, D, n) => {
      let puts = 0;
      let erased = 0;
      const env = {
        FRANCHISE_ASSETS: {
          put: async (key: string, body: string) => {
            puts += 1;
            erased = await erase(D);
            return { key, size: Buffer.byteLength(body) };
          },
        },
      };
      const input = {
        env, assetId: "solo", listing: { id: "a" }, siteId: "site_franchisee_id", actorUserId: "u",
        result: { sourceText: "test example é", method: "ocr", status: "extracted", candidates: {} },
      };
      if (mode === "erasure first") erased = await erase(D);
      let refused = false;
      try {
        await D.batch(await proposalKnowledgeStatements(D, input));
      } catch {
        refused = true;
      }
      if (mode === "overlap") {
        t.check("extracted text: erasure during the put waits, the text is then linked", erased === 409 && !refused && n("franchise_asset_knowledge") === 1 && n(writing) === 0, `${erased} ${refused}`);
      } else {
        t.check("extracted text: after deletion nothing is stored", erased === 200 && puts === 0 && refused && n("franchise_asset_knowledge") === 0, `${erased} ${puts}`);
      }
    });
  }
}

async function planner() {
  const knowledge = (bucket: string, key: string) =>
    DOC + `INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,source_text_r2_bucket,source_text_r2_key) VALUES('k','solo','a','ocr',${bucket},${key});`;
  const cache = (bucket: string, key: string) =>
    DOC +
    "INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url,content_hash) VALUES('o','solo','a','succeeded','https://static.invalid/unique/doc.pdf','h');" +
    `INSERT INTO ocr_content_cache(content_hash,text,provider_key,text_r2_bucket,text_r2_key) VALUES('h','t','p',${bucket},${key});`;
  for (const [name, make] of [["knowledge", knowledge], ["cache", cache]] as const) {
    for (const [label, bucket, key] of [
      ["no bucket", "NULL", "'unique/text.txt'"],
      ["unknown bucket", "'other'", "'unique/text.txt'"],
      ["private bucket", "'FRANCHISE_ASSETS_PRIVATE'", "'unique/text.txt'"],
      ["protected prefix", "'FRANCHISE_ASSETS'", "'premium-receipts/x.txt'"],
      ["unsafe key", "'FRANCHISE_ASSETS'", "'../x.txt'"],
    ]) {
      await run(make(bucket, key), async (db, D) => {
        const before = snapshot(db);
        t.check(`${name} text with ${label} defers unchanged`, (await erase(D)) === 409 && snapshot(db) === before);
      });
    }
    await run(make("NULL", "NULL"), async (_db, D) => {
      t.check(`${name} inline-only text erases`, (await erase(D)) === 200);
    });
    await run(make("'FRANCHISE_ASSETS'", "'unique/text.txt'"), async (_db, D, n) => {
      t.check(`${name} public text is queued`, (await erase(D)) === 200 && n("asset_cleanup_outbox WHERE r2_key='unique/text.txt'") === 1);
    });
  }
  for (const [name, extra] of [
    ["exhausted", "UPDATE asset_cleanup_outbox SET attempts=5;"],
    ["malformed", "UPDATE asset_cleanup_outbox SET attempts='x';"],
  ] as const) {
    await run(DOC + "INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason,user_id) VALUES('j','franchise-assets','unique/doc.pdf','erasure:v1:ready','u');" + extra, async (db, D) => {
      const before = snapshot(db);
      t.check(`an ${name} existing job is not reused`, (await erase(D)) === 409 && snapshot(db) === before);
    });
  }
}

async function consumer() {
  const K = "unique/obj1.pdf";
  const url = `https://static.invalid/${K}`;
  const late: Array<[string, string]> = [
    ["asset key", `INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('x','a','logo','FRANCHISE_ASSETS','${K}')`],
    ["asset key with no bucket", `INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_key) VALUES ('x','a','logo','${K}')`],
    ["asset public URL", `INSERT INTO franchise_assets(id,franchise_id,asset_type,public_url) VALUES ('x','a','logo','${url}')`],
    ["asset legacy URL", `INSERT INTO franchise_assets(id,franchise_id,asset_type,legacy_url) VALUES ('x','a','logo','${url}')`],
    ["encoded URL", `INSERT INTO franchise_assets(id,franchise_id,asset_type,legacy_url) VALUES ('x','a','logo','https://static.invalid/unique%2Fobj1.pdf')`],
    ["knowledge pointer", DOC + `INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,source_text_r2_key) VALUES('k','solo','a','ocr','${K}')`],
    ["cache pointer", `INSERT INTO ocr_content_cache(content_hash,text,provider_key,text_r2_key) VALUES('h','t','p','${K}')`],
    ["cache source URL", `INSERT INTO ocr_content_cache(content_hash,source_url,text,provider_key) VALUES('h','${url}','t','p')`],
    ["job source URL", DOC + `INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url) VALUES('o','solo','a','pending','${url}')`],
    ["listing media", `UPDATE franchises SET gallery_urls='["${url}"]' WHERE id='a'`],
    ["edit old value", `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,old_value) VALUES('e','a','u','json_diff','${url}')`],
    ["edit new value", `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES('e','a','u','json_diff','${url}')`],
    ["rebuild metadata", `INSERT INTO site_rebuild_requests(id,site_id,reason,metadata) VALUES('r','site_franchisee_id','x','{"url":"${url}"}')`],
    ["another open job with no bucket", `INSERT INTO asset_cleanup_outbox(id,r2_key,reason) VALUES('k2','${K}','legacy')`],
  ];
  for (const [name, sql] of late) {
    await run(job("j", K), async (db, _D, n) => {
      const state = { sends: 0, queries: [] as string[] };
      await runCleanup(io(db, state, () => db.exec(sql)), { limit: 10 });
      t.check(`late reference (${name}) stops the send`, state.sends === 0 && n("asset_cleanup_outbox WHERE id='j' AND status<>'done' AND reason='erasure:v1:held'") === 1);
    });
  }
  await run(job("j", K), async (db) => {
    const state = { sends: 0, queries: [] as string[] };
    const result = await runCleanup(
      io(db, state, () => db.exec(`INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('x','a','document','FRANCHISE_ASSETS_PRIVATE','${K}')`)),
      { limit: 10 }
    );
    t.check("an established separate bucket does not count", state.sends === 1 && result.deleted === 1);
  });
  const scans: number[] = [];
  for (const size of [1, 3, 50]) {
    await run(Array.from({ length: size }, (_, i) => job(`j${i}`, `unique/o${i}`)).join(""), async (db) => {
      const state = { sends: 0, queries: [] as string[] };
      await runCleanup(io(db, state), { limit: 50 });
      const reference = state.queries.filter((sql) => sql.includes("cand AS MATERIALIZED"));
      const plan = reference.flatMap((sql) =>
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) || []).length).fill("[]")).map((row: any) => row.detail)
      );
      scans.push(plan.filter((detail: string) => detail === "SCAN t").length);
      t.check(`${size} jobs: one reference query, all sent`, reference.length === 1 && state.sends === size);
    });
  }
  t.check("full scans do not grow with the page", new Set(scans).size === 1 && scans[0] <= 8, JSON.stringify(scans));
  await run(job("a1", "unique/1", "UPDATE asset_cleanup_outbox SET attempts=5,status='failed_retryable';") + "INSERT INTO asset_cleanup_outbox(id,r2_key,reason) VALUES('a2','unique/2','erasure:v1:ready');" +
    job("a3", "unique/3", "UPDATE asset_cleanup_outbox SET attempts=1,status='failed_retryable' WHERE id='a3';") + job("a4", "unique/4") + job("a5", "unique/5"), async (db) => {
    const state = { sends: 0, queries: [] as string[] };
    const result = await runCleanup(io(db, state), { limit: 1 });
    t.check("exhausted and bucketless ready rows are unresolved; cooling and later pages are not", state.sends === 1 && result.unresolved === 2, JSON.stringify(result));
  });
  await run(job("j", "unique/1"), async (db, _D, n) => {
    const state = { sends: 0, queries: [] as string[] };
    const stalled = { ...io(db, state), read: () => new Promise<any[]>(() => {}) };
    let failed = "";
    await runCleanup(stalled, { limit: 1, runDeadlineMs: 50 }).catch((error: any) => (failed = error.message));
    t.check("a stalled read ends at the run deadline", /deadline/.test(failed) && state.sends === 0 && n("asset_cleanup_outbox WHERE status='done'") === 0);
  });
  for (const stage of ["claim", "recheck"] as const) {
    await run(job("j", "unique/1"), async (db, _D, n) => {
      const state = { sends: 0, queries: [] as string[] };
      const real = io(db, state);
      const slow = {
        ...real,
        write: async (sql: string, params: any[]) => {
          const changes = await real.write(sql, params);
          if (stage === "claim") await new Promise((resolve) => setTimeout(resolve, 80));
          return changes;
        },
        read: async (sql: string, params: any[]) => {
          if (stage === "recheck" && sql.includes("cand AS MATERIALIZED")) await new Promise((resolve) => setTimeout(resolve, 80));
          return real.read(sql, params);
        },
      };
      let result: any;
      let failed = "";
      await runCleanup(slow, { limit: 1, runDeadlineMs: 40 }).then((value: any) => (result = value), (error: any) => (failed = error.message));
      await new Promise((resolve) => setTimeout(resolve, 100));
      // A claim whose reply never arrived in time is not counted as claimed: the run fails instead.
      const reported = stage === "claim" ? /deadline/.test(failed) : result?.unresolved === 1 && result.failed === 1;
      t.check(`time expiring during the ${stage}: no send, claim stays, reported`, state.sends === 0 && reported && n("asset_cleanup_outbox WHERE reason='erasure:v1:claimed' AND status<>'done'") === 1, JSON.stringify(result) + failed);
    });
  }
  await run(job("j", "unique/1"), async (db, _D, n) => {
    const state = { sends: 0, queries: [] as string[] };
    const lost = { ...io(db, state), remove: async () => (state.sends++, new Promise<never>(() => {})) };
    const result = await runCleanup(lost, { limit: 1, timeoutMs: 30 });
    t.check("a lost delete reply is held", state.sends === 1 && result.failed === 1 && n("asset_cleanup_outbox WHERE reason='erasure:v1:held' AND status<>'done'") === 1);
  });
  await run(job("j", "unique/1"), async (db, _D, n) => {
    const state = { sends: 0, queries: [] as string[] };
    const real = io(db, state);
    const short = { ...real, read: async (sql: string, params: any[]) => (sql.includes("cand AS MATERIALIZED") ? [] : real.read(sql, params)) };
    await runCleanup(short, { limit: 1 });
    t.check("an incomplete recheck reply sends nothing", state.sends === 0 && n("asset_cleanup_outbox WHERE status='done'") === 0);
  });
}

async function scheduled() {
  const drain: any = await import("./asset-cleanup-drain.mjs" as string);
  let signal: AbortSignal | undefined;
  let failed = "";
  await drain
    .drainOnce({ account: "fake", database: "fake", token: "dummy-token", limit: 1, timeoutMs: 5000, runDeadlineMs: 40 }, (_url: string, init: any) => {
      signal = init.signal;
      return new Promise(() => {});
    })
    .catch((error: any) => (failed = error.message));
  t.check("the scheduled drain aborts its request at the run deadline", /deadline/.test(failed) && signal?.aborted === true, failed);
  t.check("a transport error is only named in the log", drain.classifyFailure(new Error("https://x/private-marker")) === "unexpected failure");
}

async function writers() {
  await run("INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason,status) VALUES('j','franchise-assets','unique/gone.png','erasure:v1:ready','done');", async (_db, D) => {
    for (const [name, value, refused] of [
      ["a removed object", "https://static.invalid/unique/gone.png", true],
      ["its encoded form", "https://static.invalid/unique%2Fgone.png", true],
      ["a dot-segment form", "https://static.invalid/x/../unique/gone.png", true],
      ["an undecodable URL", "https://static.invalid/unique/%E0%A4%A", true],
      ["another object", "https://static.invalid/unique/kept.png", false],
    ] as const) {
      let failed = false;
      try {
        const statements = unreservedObjectStatements(D, [value]);
        if (statements.length) await D.batch(statements);
      } catch {
        failed = true;
      }
      t.check(`writers ${refused ? "refuse" : "accept"} ${name}`, failed === refused);
    }
  });
}

async function ocr() {
  const { runOcrJobs } = require("../functions/_ocr-job-runner.js");
  const { encryptCredentialValue, credentialAad } = require("../functions/_ocr-credential-crypto.js");
  const rootSecret = "dummy-root-secret-for-offline-checks";
  const apiKey = await encryptCredentialValue(rootSecret, "dummy-api-key", credentialAad("ocr_space", "api_key"));
  const image = "https://static.invalid/unique/page.png";
  const setup =
    "INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,public_url,mime_type,status) VALUES ('page','a','proposal','FRANCHISE_ASSETS','unique/page.png','" + image + "','image/png','active');" +
    "INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url,mime_type) VALUES('o','page','a','pending','" + image + "','image/png');" +
    `INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('ocr_space','s');` +
    `UPDATE ocr_provider_configs SET is_enabled=1, api_key='${apiKey}', health_status='ready', cooldown_until=NULL WHERE provider_key='ocr_space';`;
  const fetchImpl = async (address: string) =>
    String(address) === image
      ? new Response(PNG, { headers: { "content-type": "image/png" } })
      : Response.json({ ParsedResults: [{ ParsedText: "Teks uji brosur usaha, tipe outlet kios, contoh panjang." }] });
  const env = (put: (key: string, body: string) => any) => ({ OCR_KEY: rootSecret, FRANCHISE_ASSETS: { put, get: async () => null } });
  const ok = async (key: string, body: string) => ({ key, size: Buffer.byteLength(body) });

  await run(setup, async (db, D, n) => {
    const result = await runOcrJobs(D, env(ok), { id: "w" }, { jobId: "o", fetchImpl });
    t.check("an OCR run records both texts", result.processed[0]?.status === "succeeded" && n("ocr_content_cache WHERE text_r2_key IS NOT NULL") === 1 && n("franchise_asset_knowledge WHERE source_text_r2_key IS NOT NULL") === 1, JSON.stringify(result.processed));
    t.check("and leaves no reservation", n(writing) === 0);
    // The same content again is served from the cache and writes a new knowledge object.
    db.exec("UPDATE ocr_content_cache SET text='Teks uji brosur usaha dari cache, cukup panjang.'; UPDATE ocr_jobs SET status='pending'");
    const again = await runOcrJobs(D, env(ok), { id: "w" }, { jobId: "o", fetchImpl });
    t.check("a cache hit records its text with no reservation left", again.processed[0]?.status === "succeeded" && n(writing) === 0, JSON.stringify(again.processed));
  });
  await run(setup, async (_db, D, n) => {
    let erased = 0;
    let first = true;
    const result = await runOcrJobs(
      D,
      env(async (key, body) => {
        if (first) {
          first = false;
          erased = await erase(D);
        }
        return ok(key, body);
      }),
      { id: "w" },
      { jobId: "o", fetchImpl }
    );
    t.check("owner erasure waits for an admin OCR write", erased === 409 && result.processed[0]?.status === "succeeded" && n(writing) === 0, `${erased} ${JSON.stringify(result.processed)}`);
  });
  await run(setup, async (_db, D, n) => {
    const result = await runOcrJobs(D, env(async () => Promise.reject(new Error("down"))), { id: "w" }, { jobId: "o", fetchImpl });
    t.check("a failed text put links nothing and keeps the reservation", result.processed[0]?.status !== "succeeded" && n("ocr_content_cache") === 0 && n("franchise_asset_knowledge") === 0 && n(writing) === 1, JSON.stringify(result.processed));
  });
}

async function main() {
  await uploads();
  await ocr();
  await planner();
  await consumer();
  await scheduled();
  await writers();
  t.check("no outbound request", outbound === 0);
  t.done();
}
main();
