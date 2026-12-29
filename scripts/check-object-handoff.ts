// Stored objects: a replaced pointer hands its old key over, one path classifier decides what still names a key,
// the drain deletes only on a complete decision, and no write continues after its time is up.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { counter, d1, deletionPayload, makeDb, snapshot, testActor } from "./_review-fixture";

const auth = require.resolve("../functions/_clerk-auth.js");
const real = require(auth);
require.cache[auth]!.exports = { ...real, requireD1User: async () => testActor(), requireD1UserFast: async () => testActor() };
globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
// Only the outside scheduler is stubbed, so the batch queueing itself runs.
const scheduler = require.resolve("../functions/_ocr-scheduler-config.js");
const realScheduler = require(scheduler);
require.cache[scheduler]!.exports = {
  ...realScheduler,
  preflightOcrScheduler: async () => ({ ok: true }),
  triggerOcrScheduler: async () => ({ triggered: true }),
};
const { deleteAccount } = require("../functions/_profile-account.js");
const upload = require("../functions/profile-upload.js");
const { proposalKnowledgeStatements } = require("../functions/_proposal-knowledge.js");
const writesModule = require("../functions/_object-writes.js");
const { runCleanup } = require("../functions/_asset-cleanup.mjs");
const { drainAssetCleanup } = require("../functions/_account-erasure.js");
const { unreservedObjectStatements } = require("../functions/_active-actor.js");
const { handleSuggestEdit } = require("../functions/_dashboard-actions.js");
const { queueOwnerReview } = require("../functions/_profile-owner-review.js");
const { updateOwnedListing } = require("../functions/_profile-franchisor-actions.js");
const { runOcrJobs, handleRunOcrDryRun, handleEnqueueOcrJobs } = require("../functions/_ocr-job-runner.js");
const { releaseStaleRunningJobs, releaseUnprocessedJobs } = require("../functions/_ocr-job-claiming.js");
const { handleRetryOcrJob, handleMarkOcrJobNoText } = require("../functions/_ocr-job-actions.js");
const { handleToggleOcrProviderEnabled, handleUpdateOcrProviderConfig } = require("../functions/_ocr-provider-config.js");
const { DashboardActionSchema } = require("../functions/_dashboard-schemas.js");
const { handleRetryOcrBatchRun } = require("../functions/_ocr-batch-runs.js");
const ocrWorker = require("../functions/ocr-worker.js");
const { handleStartOcrBatchRun } = require("../functions/_ocr-batch-runs.js");
const { handleCreateOcrEnrichmentSuggestion } = require("../functions/_ocr-enrichment-review.js");
const { encryptCredentialValue, credentialAad } = require("../functions/_ocr-credential-crypto.js");
const adapters = require("../functions/_ocr-provider-adapters.js");
const quota = require("../functions/_ocr-quota-policy.js");

const tally = counter();
const SEED = `INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','one@example.invalid'),('w','w1','two@example.invalid');
  INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES ('role_w','w','admin','network','network');
  INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES
    ('a','Alpha','alpha','site_franchisee_id','free','u'),('z','Zeta','zeta','site_franchisee_id','free','w');
  INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status) VALUES('ca','a','u','approved');
  INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('p','test');
  INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES ('site_franchise_id','a.invalid','a','directory'),('site_franchisor_id','b.invalid','b','franchisor'),('site_waralaba_id','c.invalid','c','waralaba');`;
const DOC = "INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('solo','a','proposal','FRANCHISE_ASSETS','unique/doc.pdf');";
const OTHER = "INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('two','z','proposal','FRANCHISE_ASSETS','other/two.pdf');";
const WRITING = "asset_cleanup_outbox WHERE reason='erasure:v1:writing'";
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
const size = (body: any) => (typeof body === "string" ? Buffer.byteLength(body) : body.byteLength ?? PNG.length);
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

type World = {
  db: any;
  D: any;
  puts: string[];
  removed: string[];
  n: (from: string, ...values: any[]) => number;
  erase: (actor?: any) => Promise<number>;
  drain: () => Promise<any>;
  env: (put?: (key: string, body: any) => any) => any;
};

async function check(name: string, seed: string, run: (world: World) => Promise<void>) {
  const db = makeDb();
  const limit = writesModule.writeLimits?.budgetMs;
  try {
    db.exec(SEED + seed);
    const D: any = d1(db);
    const puts: string[] = [];
    const removed: string[] = [];
    const world: World = {
      db,
      D,
      puts,
      removed,
      n: (from, ...values) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get(...values)!.n),
      erase: async () => (await deleteAccount({ franchise_db: D, USER_BLOCK_SALT: "dummy-salt" }, D, testActor(), deletionPayload())).status,
      drain: () => drainAssetCleanup(D, { delete: async (key: string) => void removed.push(key) }, 50),
      env: (put) => ({
        FRANCHISE_ASSETS: {
          get: async () => null,
          put: async (key: string, body: any) => {
            const result = put ? await put(key, body) : { key, size: size(body) };
            puts.push(key);
            return result;
          },
        },
      }),
    };
    await run(world);
    assert.equal(world.n("pragma_foreign_key_check"), 0);
    tally.check(name, true);
  } catch (error) {
    tally.check(name, false, String((error as Error).message).replace(/\s+/g, " ").slice(0, 170));
  } finally {
    if (writesModule.writeLimits) writesModule.writeLimits.budgetMs = limit;
    db.close();
  }
}

/** Every stored key is named by a record, reserved, queued or confirmed removed. */
function lost(world: World) {
  return world.puts.filter(
    (key) =>
      !world.removed.includes(key) &&
      !world.n("franchise_asset_knowledge WHERE source_text_r2_key = ?", key) &&
      !world.n("ocr_content_cache WHERE text_r2_key = ?", key) &&
      !world.n("franchise_assets WHERE r2_key = ?", key) &&
      !world.n("asset_cleanup_outbox WHERE r2_key = ? AND status <> 'done'", key),
  );
}

const statements = (world: World, text: string, more: Record<string, any> = {}, env = world.env()) =>
  proposalKnowledgeStatements(world.D, {
    env,
    assetId: "solo",
    listing: { id: "a" },
    siteId: "site_franchisee_id",
    actorUserId: "w",
    revision: String(world.puts.length),
    result: { sourceText: text, method: "ocr", status: "extracted", candidates: {} },
    ...more,
  });
const save = async (world: World, text: string, env = world.env()) => world.D.batch(await statements(world, text, {}, env));
const pointer = (world: World) => world.db.prepare("SELECT source_text_r2_key AS k FROM franchise_asset_knowledge WHERE asset_id='solo'").get()?.k;

async function refusedUnchanged(world: World, work: () => Promise<unknown>) {
  const before = snapshot(world.db);
  const puts = world.puts.length;
  await assert.rejects(work);
  assert.equal(world.puts.length, puts, "something was stored");
  assert.equal(snapshot(world.db), before);
}

async function handoff() {
  await check("two revisions by an operator queue the old key for the listing's owner", DOC, async (world) => {
    await save(world, "private text one");
    const first = pointer(world);
    assert.deepEqual(lost(world), []);
    await save(world, "private text two");
    assert.deepEqual(lost(world), []);
    const job = world.db.prepare("SELECT * FROM asset_cleanup_outbox WHERE r2_key = ?").get(first);
    assert.deepEqual([job?.r2_bucket, job?.reason, job?.user_id, job?.franchise_id], ["franchise-assets", "erasure:v1:ready", "u", "a"]);
    assert.equal(await world.erase(), 200);
    await world.drain();
    assert.deepEqual(world.puts.filter((key) => !world.removed.includes(key)), [], "exclusive bytes survive");
    assert.equal((await world.drain()).attempted, 0);
  });
  for (const [name, text, env] of [
    ["inline text", "kept inline", {}],
    ["empty text", "", undefined],
  ] as const) {
    await check(`replacement by ${name} queues the old key`, DOC, async (world) => {
      await save(world, "private text one");
      const first = pointer(world);
      await save(world, text, env ?? world.env());
      assert.equal(pointer(world), null);
      assert.equal(world.n("asset_cleanup_outbox WHERE r2_key = ? AND reason = 'erasure:v1:ready'", first), 1);
      assert.deepEqual(lost(world), []);
    });
  }
  await check("a key another record names is kept, not queued", DOC + OTHER, async (world) => {
    await save(world, "private text one");
    const first = pointer(world);
    world.db.prepare("INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,source_text_r2_bucket,source_text_r2_key) VALUES('k2','two','z','ocr','FRANCHISE_ASSETS',?)").run(first);
    await save(world, "private text two");
    assert.equal(world.n("asset_cleanup_outbox WHERE r2_key = ?", first), 0);
    assert.deepEqual(lost(world), []);
  });
  await check("a sharer that appears during the put keeps the key", DOC, async (world) => {
    await save(world, "private text one");
    const first = pointer(world);
    await save(world, "private text two", world.env((key, body) => {
      world.db.prepare("INSERT INTO ocr_content_cache(content_hash,text,provider_key,text_r2_key) VALUES('h','t','p',?)").run(first);
      return { key, size: size(body) };
    }));
    assert.equal(world.n("asset_cleanup_outbox WHERE r2_key = ?", first), 0);
  });
  for (const [name, job] of [
    ["a write reservation", "('j','franchise-assets',?,'erasure:v1:writing','u','a')"],
    ["a held job", "('j','franchise-assets',?,'erasure:v1:held','u','a')"],
    ["another owner's job", "('j','franchise-assets',?,'erasure:v1:ready','w','a')"],
    ["a job with no bucket", "('j',NULL,?,'erasure:v1:ready','u','a')"],
  ]) {
    await check(`an old key under ${name} is refused before anything is stored`, DOC, async (world) => {
      await save(world, "private text one");
      world.db.prepare(`INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason,user_id,franchise_id) VALUES ${job}`).run(pointer(world));
      await refusedUnchanged(world, () => save(world, "private text two"));
    });
  }
  await check("an exact job already queued is reused", DOC, async (world) => {
    await save(world, "private text one");
    const first = pointer(world);
    world.db.prepare("INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason,user_id,franchise_id) VALUES ('j','franchise-assets',?,'erasure:v1:ready','u','a')").run(first);
    await save(world, "private text two");
    assert.equal(world.n("asset_cleanup_outbox WHERE r2_key = ?", first), 1);
  });
  for (const [name, change] of [
    ["in a private bucket", "source_text_r2_bucket='FRANCHISE_ASSETS_PRIVATE'"],
    ["in an unknown bucket", "source_text_r2_bucket='other'"],
    ["with no bucket", "source_text_r2_bucket=NULL"],
    ["under the protected prefix", "source_text_r2_key='premium-receipts/x.txt'"],
    ["with an unsafe key", "source_text_r2_key='../x.txt'"],
    ["on another listing", "franchise_id='z'"],
  ]) {
    await check(`an old pointer ${name} is refused unchanged`, DOC, async (world) => {
      await save(world, "private text one");
      world.db.exec(`UPDATE franchise_asset_knowledge SET ${change}`);
      await refusedUnchanged(world, () => save(world, "private text two"));
    });
  }
  await check("a failed handoff keeps the old pointer and the new reservation", DOC, async (world) => {
    await save(world, "private text one");
    const first = pointer(world);
    const items = await statements(world, "private text two");
    world.D.hooks.failAt = items.length - 3;
    await assert.rejects(() => world.D.batch(items));
    assert.equal(pointer(world), first);
    assert.equal(world.n(WRITING), 1);
    assert.equal(world.n("asset_cleanup_outbox WHERE r2_key = ?", first), 0);
    assert.deepEqual(lost(world), []);
  });
  await check("a pointer that moved since it was captured refuses the handoff", DOC, async (world) => {
    await save(world, "private text one");
    const items = await statements(world, "private text two");
    world.db.exec("UPDATE franchise_asset_knowledge SET source_text_r2_key='franchises/a/ocr-text/moved.txt'");
    const before = snapshot(world.db);
    await assert.rejects(() => world.D.batch(items));
    assert.equal(snapshot(world.db), before);
  });
  await check("two writers that both saw no row: one links, the other stays reserved", DOC, async (world) => {
    const one = await statements(world, "text of one");
    const two = await statements(world, "text of two");
    await world.D.batch(one);
    await assert.rejects(() => world.D.batch(two));
    assert.equal(pointer(world), world.puts[0]);
    assert.equal(world.n(`${WRITING} AND r2_key = ?`, world.puts[1]), 1);
    assert.deepEqual(lost(world), []);
  });
  await check("a lost reply is reconciled on both sides", DOC, async (world) => {
    await save(world, "private text one");
    const items: any = await statements(world, "private text two");
    await world.D.batch(items);
    assert.equal(await writesModule.writeSettled(world.D, items.reservation, items.proof), true);
    world.db.prepare("DELETE FROM asset_cleanup_outbox WHERE r2_key = ?").run(world.puts[0]);
    assert.equal(await writesModule.writeSettled(world.D, items.reservation, items.proof), false, "an uncovered old key counts as settled");
  });
}

async function acknowledgements() {
  const replies: [string, (key: string, bytes: number) => any][] = [
    ["a string size", (key, bytes) => ({ key, size: String(bytes) })],
    ["a boolean size", (key) => ({ key, size: true })],
    ["no size", (key) => ({ key })],
    ["another size", (key, bytes) => ({ key, size: bytes + 1 })],
    ["an array", (key, bytes) => Object.assign([], { key, size: bytes })],
    ["another key", (_key, bytes) => ({ key: "x", size: bytes })],
  ];
  for (const [name, reply] of replies) {
    await check(`a put reply with ${name} links nothing`, DOC, async (world) => {
      await assert.rejects(async () => save(world, "text", world.env((key, body) => reply(key, size(body)))));
      assert.equal(world.n("franchise_asset_knowledge"), 0);
      assert.equal(world.n(WRITING), 1);
    });
  }
  await check("the create-only condition cannot be overridden", "", async () => {
    let options: any;
    await writesModule.putOnce({ put: async (key: string, _b: any, o: any) => ((options = o), { key, size: 1 }) }, "k/a", "x", 1, { onlyIf: null });
    assert.equal(options.onlyIf?.get?.("If-None-Match"), "*");
  });
}

async function ocrRunner() {
  const rootSecret = "dummy-root-secret-for-offline-checks";
  const apiKey = await encryptCredentialValue(rootSecret, "dummy-api-key", credentialAad("ocr_space", "api_key"));
  const image = "https://static.invalid/unique/page.png";
  const setup = `INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,public_url,mime_type,status) VALUES ('page','a','proposal','FRANCHISE_ASSETS','unique/page.png','${image}','image/png','active');
    INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url,mime_type) VALUES('o','page','a','pending','${image}','image/png');
    INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('ocr_space','s');
    UPDATE ocr_provider_configs SET is_enabled=1, api_key='${apiKey}', health_status='ready', cooldown_until=NULL WHERE provider_key='ocr_space';`;
  let calls = 0;
  const fetchImpl = async (address: string) => {
    if (String(address) === image) return new Response(PNG, { headers: { "content-type": "image/png" } });
    calls += 1;
    return Response.json({ ParsedResults: [{ ParsedText: "Teks uji brosur usaha, tipe outlet kios, contoh panjang." }] });
  };
  const ocr = (world: World, put?: (key: string, body: any) => any) =>
    runOcrJobs(world.D, { OCR_KEY: rootSecret, ...world.env(put) }, { id: "w" }, { jobId: "o", fetchImpl });
  const hash = createHash("sha256").update(PNG).digest("base64url");

  await check("a re-run served from the cache hands over the old text", setup, async (world) => {
    assert.equal((await ocr(world)).processed[0]?.status, "succeeded");
    assert.deepEqual(lost(world), []);
    world.db.exec("UPDATE ocr_content_cache SET text='Teks uji brosur usaha dari cache, cukup panjang.'; UPDATE ocr_jobs SET status='pending'");
    const again = await ocr(world);
    assert.equal(again.processed[0]?.status, "succeeded", JSON.stringify(again.processed));
    assert.deepEqual(lost(world), []);
    assert.equal(world.n(WRITING), 0);
  });
  await check("a competing cache writer wins: its value is reused and this run stays reserved", setup, async (world) => {
    calls = 0;
    let raced = false;
    const result = await ocr(world, (key, body) => {
      if (!raced && key.includes("ocr-cache")) {
        raced = true;
        world.db.prepare("INSERT INTO ocr_content_cache(content_hash,text,provider_key) VALUES(?,'Teks dari penulis lain, cukup panjang untuk dipakai.','ocr_space')").run(hash);
      }
      return { key, size: size(body) };
    });
    assert.equal(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
    assert.equal(calls, 1, "the provider was called again");
    assert.equal(world.n("ocr_content_cache WHERE text_r2_key IS NULL"), 1, "the winner was overwritten");
    assert.ok(world.n(WRITING) >= 1);
    assert.equal(world.n("ocr_provider_usage_events"), 1);
    assert.deepEqual(lost(world), []);
  });
  await check("a lost reply on the OCR batch is reported as done", setup, async (world) => {
    calls = 0;
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => {
      const result = await batch(items);
      if (items.some((item) => item.sql.includes("INSERT INTO ocr_content_cache"))) throw new Error("reply lost");
      return result;
    };
    const result = await ocr(world);
    assert.equal(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
    assert.equal(calls, 1);
    assert.equal(world.puts.length, 2);
  });
  await check("a stalled OCR put ends the run and links nothing later", setup, async (world) => {
    calls = 0;
    if (writesModule.writeLimits) writesModule.writeLimits.budgetMs = 250;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let puts = 0;
    const running = ocr(world, async (key, body) => {
      puts += 1;
      await held;
      return { key, size: size(body) };
    });
    const result: any = await Promise.race([running, new Promise((resolve) => setTimeout(() => resolve("still running"), 1000))]);
    release();
    await running;
    await tick();
    assert.notEqual(result, "still running", "the run has no deadline");
    assert.notEqual(result.processed[0]?.status, "succeeded");
    assert.equal(puts, 1);
    assert.equal(world.n("franchise_asset_knowledge") + world.n("ocr_content_cache"), 0);
    assert.equal(world.n(WRITING), 1);
  });
  const commits = (items: any[]) => items.some((item) => /INSERT INTO ocr_content_cache|UPDATE ocr_content_cache SET last_used_at/.test(item.sql));
  const jobRow = (world: World): any => world.db.prepare("SELECT status, content_hash, error_message, started_at, source_url, provider_key, attempt_count, batch_id FROM ocr_jobs WHERE id='o'").get();
  const cachedRow = `INSERT INTO ocr_content_cache(content_hash,text,text_r2_bucket,text_r2_key,provider_key,text_length) VALUES('${hash}','Teks dari cache yang cukup panjang untuk dipakai.',NULL,NULL,'ocr_space',48);`;
  const oldText = "INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,extraction_status,source_text_r2_bucket,source_text_r2_key) VALUES('k0','page','a','ocr','extracted','FRANCHISE_ASSETS','unique/old.txt');";
  /** Replace the reply of the commit batch; `apply` says whether it really ran first. */
  const reply = (world: World, apply: boolean, answer: (items: any[]) => any, then = () => {}) => {
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => {
      if (!commits(items)) return batch(items);
      if (apply) await batch(items);
      then();
      return answer(items);
    };
  };
  const ok = (items: any[]) => items.map(() => ({ success: true, meta: { changes: 1 } }));
  const unresolved = (world: World, result: any) => {
    assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
    assert.notEqual(jobRow(world).status, "failed", "a failure was written over an unknown commit");
  };
  const unconfirmed: [string, (items: any[]) => any][] = [
    ["an empty reply", () => []],
    ["a short reply", (items) => ok(items).slice(1)],
    ["failed replies", (items) => items.map(() => ({ success: false, meta: { changes: 0 } }))],
    ["replies with no changed rows", (items) => items.map(() => ({ success: true, meta: { changes: 0 } }))],
    ["a thrown transport error", () => { throw new Error("connection reset"); }],
  ];
  for (const [path, seed, providerCalls] of [["provider", setup, 1], ["cache", setup + cachedRow, 0]] as const) {
    for (const [name, answer] of unconfirmed) {
      await check(`${path}: ${name} without a commit is not reported as saved`, seed, async (world) => {
        calls = 0;
        reply(world, false, answer);
        const result = await ocr(world);
        unresolved(world, result);
        assert.equal(jobRow(world).status, "running");
        assert.equal(world.n("franchise_asset_knowledge"), 0);
        assert.equal(calls, providerCalls, "the provider was called again");
        assert.equal(world.puts.length, providerCalls ? 2 : 1);
        assert.equal(world.n(WRITING), world.puts.length, "a reservation was dropped");
      });
      await check(`${path}: ${name} after a commit is settled from the records`, seed, async (world) => {
        calls = 0;
        reply(world, true, answer);
        const result = await ocr(world);
        assert.equal(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
        assert.equal(jobRow(world).status, "succeeded");
        assert.equal(calls, providerCalls);
      });
    }
  }
  for (const [name, seed, damage] of [
    ["another content hash", setup, "UPDATE ocr_jobs SET content_hash='x'"],
    ["no knowledge pointer", setup, "DELETE FROM franchise_asset_knowledge"],
    ["another cache pointer", setup, "UPDATE ocr_content_cache SET text_r2_key='other/key'"],
    ["a reservation still open", setup, ""],
    ["the old text key neither named nor queued", setup + oldText, "DELETE FROM asset_cleanup_outbox WHERE r2_key='unique/old.txt'"],
  ] as const) {
    await check(`an unconfirmed commit with ${name} is not reported as saved`, seed, async (world) => {
      const reserved: string[] = [];
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => {
        if (!commits(items)) return batch(items);
        reserved.push(...world.db.prepare(`SELECT * FROM ${WRITING}`).all().map((row: any) => row.id));
        await batch(items);
        if (name === "a reservation still open") world.db.prepare("INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES(?,'franchise-assets','o/kept','erasure:v1:writing')").run(reserved[0]);
        else world.db.exec(damage);
        return [];
      };
      unresolved(world, await ocr(world));
    });
  }
  await check("a job that does not end inside the batch rolls the whole save back", setup, async (world) => {
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => prepare(sql.includes("SET status = 'succeeded'") ? `${sql} AND 1 = 0` : sql);
    const result = await ocr(world);
    assert.notEqual(result.processed[0]?.status, "succeeded");
    assert.equal(world.n("franchise_asset_knowledge") + world.n("ocr_content_cache"), 0);
  });

  /** Holds the first matching statement until released. */
  const holding = (world: World, match: (sql: string) => boolean) => {
    let release = () => {};
    let used = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const state = { entered: false, release: () => release() };
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!used && match(sql)) {
        used = true;
        for (const method of ["first", "run", "all"] as const) {
          const real = statement[method];
          statement[method] = async () => { state.entered = true; await gate; return real(); };
        }
      }
      return statement;
    };
    return state;
  };
  /** The run must end inside the budget, unresolved, and nothing may be linked or stored after it. */
  const ends = async (world: World, running: Promise<any>, gate: { entered: boolean; release: () => void }) => {
    let timer: any;
    const result = await Promise.race([running, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2500); })]);
    clearTimeout(timer);
    const puts = world.puts.length;
    gate.release();
    await running;
    await tick();
    assert.ok(gate.entered, "the stalled step was not reached");
    assert.ok(result, "the run has no deadline at this step");
    unresolved(world, result);
    assert.equal(world.puts.length, puts);
    assert.equal(world.n("franchise_asset_knowledge"), 0);
  };
  const budget = () => { writesModule.writeLimits.budgetMs = 700; };
  for (const [name, seed, match] of [
    ["the last claim renewal", setup, (world: World, sql: string) => world.puts.length === 2 && sql.includes("SET started_at = ?")],
    ["the renewal before storing", setup, (_world: World, sql: string) => sql.includes("SET started_at = ?")],
    ["the listing read", setup, (_world: World, sql: string) => sql.includes("SELECT id, brand_name, slug")],
    ["the cache read", setup + cachedRow, (_world: World, sql: string) => sql.includes("FROM ocr_content_cache WHERE content_hash")],
    ["the renewal on a cache hit", setup + cachedRow, (_world: World, sql: string) => sql.includes("SET started_at = ?")],
  ] as const) {
    await check(`a stalled ${name.replace("the ", "")} ends the run`, seed, async (world) => {
      budget();
      calls = 0;
      const gate = holding(world, (sql) => match(world, sql));
      await ends(world, ocr(world), gate);
      assert.ok(calls <= 1);
    });
  }
  await check("a stalled cached object read ends the run", setup + `INSERT INTO ocr_content_cache(content_hash,text,text_r2_bucket,text_r2_key,provider_key,text_length) VALUES('${hash}','','FRANCHISE_ASSETS','unique/cached.txt','ocr_space',48);`, async (world) => {
    budget();
    let release = () => {};
    const gate = { entered: false, release: () => release() };
    const env = world.env();
    env.FRANCHISE_ASSETS.get = () => { gate.entered = true; return new Promise((resolve) => (release = () => resolve(null))); };
    const running = runOcrJobs(world.D, { OCR_KEY: rootSecret, ...env }, { id: "w" }, { jobId: "o", fetchImpl });
    await ends(world, running, gate);
  });
  await check("a commit that completes after the deadline is left alone", setup, async (world) => {
    budget();
    calls = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const batch = world.D.batch;
    let late: Promise<any> | undefined;
    world.D.batch = (items: any[]) => (commits(items) ? (late = held.then(() => batch(items))) : batch(items));
    let timer: any;
    const result: any = await Promise.race([ocr(world), new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2500); })]);
    clearTimeout(timer);
    assert.ok(result, "the run has no deadline at the commit");
    unresolved(world, result);
    assert.equal(world.n("franchise_asset_knowledge"), 0);
    release();
    await late;
    assert.equal(jobRow(world).status, "succeeded");
    assert.equal(calls, 1);
    assert.equal(world.puts.length, 2);
  });
  // The restart barrier: once a provider or a first write may have happened, no later run repeats it.
  const HELD = "OCR_EFFECT_PENDING_V1";
  const text = "Teks uji brosur usaha, tipe outlet kios, contoh panjang.";
  const good = () => Response.json({ ParsedResults: [{ ParsedText: text }] });
  const admin = { id: "w", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
  const second = `INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('groq_vision','g');
    UPDATE ocr_provider_configs SET is_enabled=1, api_key='${await encryptCredentialValue(rootSecret, "dummy-groq-key", credentialAad("groq_vision", "api_key"))}', priority=999, health_status='ready', cooldown_until=NULL WHERE provider_key='groq_vision';
    UPDATE ocr_provider_configs SET priority=1 WHERE provider_key='ocr_space';`;
  const env = (world: World, put?: (key: string, body: any) => any) => ({ OCR_KEY: rootSecret, ...world.env(put) });
  const run = (world: World, provider: (address: string) => any = good, options: any = {}, put?: (key: string, body: any) => any) =>
    runOcrJobs(world.D, env(world, put), { id: "w" }, {
      jobId: "o",
      ...options,
      fetchImpl: async (address: string) => {
        if (address === image) return new Response(PNG, { headers: { "content-type": "image/png" } });
        calls += 1;
        return provider(address);
      },
    });
  const used = (world: World) => Number(world.db.prepare("SELECT quota_used FROM ocr_provider_configs WHERE provider_key='ocr_space'").get().quota_used || 0);
  const units = (world: World) => world.n("ocr_provider_usage_events WHERE status='counted'");
  const age = (world: World) => world.db.exec("UPDATE ocr_jobs SET started_at=datetime('now','-16 minutes') WHERE status='running'");
  const isHeld = (world: World) => assert.deepEqual([jobRow(world).status, jobRow(world).error_message], ["running", HELD]);
  const held = (world: World) => world.n("ocr_jobs WHERE status='running' AND error_message=?", HELD);

  const holds: Array<[string, (world: World) => Promise<any>]> = [
    ["a dropped provider connection", (world) => run(world, () => { throw new Error("socket closed"); })],
    ["a provider server error", (world) => run(world, () => Response.json({ message: "rate limit" }, { status: 500 }))],
    ["a provider timeout reply", (world) => run(world, () => Response.json({}, { status: 408 }))],
    ["a provider conflict reply", (world) => run(world, () => Response.json({}, { status: 409 }))],
    ["an unreadable provider reply", (world) => run(world, () => new Response("{", { headers: { "content-type": "application/json" } }))],
    ["a failed put after the result", (world) => run(world, good, {}, () => { throw new Error("storage refused"); })],
    ["a rolled back save", (world) => {
      world.db.exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON franchise_asset_knowledge BEGIN SELECT RAISE(ABORT,'constraint failed'); END");
      return run(world);
    }],
    ["an unapplied save with an empty reply", async (world) => {
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => (commits(items) ? [] : batch(items));
      const result = await run(world);
      world.D.batch = batch;
      return result;
    }],
  ];
  for (const [name, start] of holds) {
    await check(`${name} holds the job against every later run`, setup + second, async (world) => {
      calls = 0;
      const first = await start(world);
      assert.equal(first.processed[0]?.status, "unresolved", JSON.stringify(first.processed));
      assert.deepEqual([first.processed_count, first.unresolved_count, calls, units(world), used(world)], [1, 1, 1, 1, 1]);
      isHeld(world);
      const puts = world.puts.length;
      const before = { ...jobRow(world) };
      age(world);
      const aged = { ...jobRow(world) };
      assert.equal((await run(world)).processed.length, 0);
      const dry = await handleRunOcrDryRun(world.D, admin, { franchise_id: "a" }, env(world), {});
      assert.deepEqual([dry.status, (await dry.json() as any).error], [409, "OCR_JOB_HELD"]);
      await handleEnqueueOcrJobs(world.D, admin, { franchise_id: "a", force: true });
      assert.equal(await releaseStaleRunningJobs(world.D), 0);
      await releaseUnprocessedJobs(world.D, [{ id: "o", claimStartedAt: aged.started_at }], "released");
      for (const action of [handleRetryOcrJob, handleMarkOcrJobNoText]) {
        const response = await action(world.D, admin, { job_id: "o" }, env(world));
        assert.deepEqual([response.status, (await response.json() as any).error], [409, "OCR_JOB_HELD"]);
      }
      world.db.exec("INSERT INTO ocr_batch_runs(id,status,target_count,assigned_count) VALUES('b','running',1,1); UPDATE ocr_jobs SET batch_id='b'");
      await handleRetryOcrBatchRun(world.D, admin, { batch_id: "b" }, env(world), {});
      assert.equal(JSON.stringify({ ...jobRow(world) }), JSON.stringify({ ...aged, batch_id: "b" }));
      assert.equal(before.started_at !== null, true);
      assert.deepEqual([calls, world.puts.length, units(world)], [1, puts, 1]);
    });
  }
  await check("the late original save completes its own held job", setup, async (world) => {
    calls = 0;
    const batch = world.D.batch;
    let saved: any[] = [];
    world.D.batch = async (items: any[]) => {
      if (!commits(items)) return batch(items);
      saved = items;
      return [];
    };
    assert.equal((await run(world)).processed[0]?.status, "unresolved");
    world.D.batch = batch;
    await batch(saved);
    assert.deepEqual([jobRow(world).status, jobRow(world).error_message, calls, units(world)], ["succeeded", null, 1, 1]);
  });
  await check("a success counts one unit under the dispatch identity", setup, async (world) => {
    calls = 0;
    assert.equal((await run(world)).processed[0]?.status, "succeeded");
    assert.deepEqual([calls, units(world), used(world), jobRow(world).error_message], [1, 1, 1, null]);
    assert.equal(world.n("ocr_provider_usage_events WHERE id LIKE 'ocrusage:o:ocr_space:%'"), 1);
  });
  await check("a cache hit spends no unit", setup + cachedRow, async (world) => {
    calls = 0;
    assert.equal((await run(world)).processed[0]?.status, "succeeded");
    assert.deepEqual([calls, units(world), used(world)], [0, 0, 0]);
  });
  await check("a failed put on a cache hit holds the job", setup + cachedRow, async (world) => {
    calls = 0;
    assert.equal((await run(world, good, {}, () => { throw new Error("storage refused"); })).processed[0]?.status, "unresolved");
    isHeld(world);
    age(world);
    assert.equal((await run(world)).processed.length, 0);
    assert.equal(world.n(WRITING), 1);
  });
  // A refusal counts only through a confirmed contract. None is confirmed, so these stand in for one.
  const refusing = async (work: () => Promise<void>) => {
    adapters.refusalContracts.ocr_space = (_status: number, body: any) => body?.message === "no";
    try { await work(); } finally { delete adapters.refusalContracts.ocr_space; }
  };
  for (const status of [401, 429]) {
    await check(`a ${status} reply without a confirmed contract holds the job`, setup + second, async (world) => {
      calls = 0;
      const result = await run(world, () => Response.json({ message: "no" }, { status }));
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      isHeld(world);
      assert.deepEqual([calls, units(world), used(world), world.puts.length], [1, 1, 1, 0]);
    });
    await check(`a confirmed ${status} refusal returns the unit and the next provider is tried`, setup + second, (world) => refusing(async () => {
      calls = 0;
      const result = await run(world, (address) => address.includes("ocr.space")
        ? Response.json({ message: "no" }, { status })
        : Response.json({ choices: [{ message: { content: text } }] }));
      assert.equal(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
      assert.deepEqual([calls, units(world), used(world)], [2, 1, 0]);
      assert.equal(world.n("ocr_provider_usage_events WHERE status='refunded' AND provider_key='ocr_space'"), 1);
    }));
    await check(`a confirmed ${status} refusal from the only provider leaves a normal retryable job`, setup, (world) => refusing(async () => {
      calls = 0;
      const result = await run(world, () => Response.json({ message: "no" }, { status }));
      assert.ok(["failed", "paused"].includes(result.processed[0]?.status), JSON.stringify(result.processed));
      assert.notEqual(jobRow(world).error_message, HELD);
      assert.ok(["failed", "pending"].includes(jobRow(world).status));
      assert.deepEqual([units(world), used(world)], [0, 0]);
    }));
  }

  // An answer that is not plainly complete is unknown: one call, one unit, held, nothing stored.
  const populated = { ParsedResults: [{ ParsedText: text }] };
  for (const [name, reply] of [
    ["plain text", () => new Response("not a receipt")],
    ["an HTML page", () => new Response("<html>busy</html>", { headers: { "content-type": "text/html" } })],
    ["JSON null", () => Response.json(null)],
    ["an array", () => Response.json([populated])],
    ["an empty object", () => Response.json({})],
    ["no parsed results", () => Response.json({ ParsedResults: [] })],
    ["a result without text", () => Response.json({ ParsedResults: [{}] })],
    ["a number as text", () => Response.json({ ParsedResults: [{ ParsedText: 7 }] })],
    ["text with a processing error", () => Response.json({ ...populated, IsErroredOnProcessing: true })],
    ["a processing error alone", () => Response.json({ IsErroredOnProcessing: true, ErrorMessage: ["PRIVATE_R12 rate limit"] })],
    ["text with an error message", () => Response.json({ ...populated, ErrorMessage: ["PRIVATE_R12"] })],
    ["text with a failed exit code", () => Response.json({ ...populated, OCRExitCode: 3 })],
    ["a 429 with text", () => Response.json(populated, { status: 429 })],
    ["a 503", () => Response.json({ message: "PRIVATE_R12 quota limit" }, { status: 503 })],
    ["broken JSON", () => new Response("{", { headers: { "content-type": "application/json" } })],
  ] as const) {
    await check(`${name} from a provider is unknown and never dispatched again`, setup + second, async (world) => {
      calls = 0;
      const first = await run(world, (address) => (address.includes("ocr.space") ? reply() : Response.json({ choices: [{ message: { content: text } }] })));
      assert.equal(first.processed[0]?.status, "unresolved", JSON.stringify(first.processed));
      isHeld(world);
      const state = () => [calls, units(world), used(world), world.puts.length, jobRow(world).error_message];
      assert.deepEqual(state(), [1, 1, 1, 0, HELD]);
      assert.equal(world.n("ocr_attempts WHERE error_message LIKE '%PRIVATE_R12%'"), 0);
      assert.equal(world.n("ocr_provider_configs WHERE last_error LIKE '%PRIVATE_R12%'"), 0);
      age(world);
      assert.equal((await run(world)).processed.length, 0);
      const retry = await handleRetryOcrJob(world.D, admin, { job_id: "o" }, env(world));
      assert.equal(retry.status, 409);
      assert.equal(await world.erase(), 409);
      assert.deepEqual(state(), [1, 1, 1, 0, HELD]);
    });
  }

  // Raw bodies that ordinary decoding or parsing would turn into an ordinary answer.
  const raw = (body: string | Uint8Array) => () => new Response(body as any, { headers: { "content-type": "application/json" } });
  const nest = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
  const answered = (extra: string) => `{"ParsedResults":[{"ParsedText":"${text}"}],${extra}}`;
  for (const [name, body] of [
    ["a repeated flag", '{"IsErroredOnProcessing":true,"IsErroredOnProcessing":false,"ParsedResults":[{"ParsedText":"x"}]}'],
    ["an escaped repeated name", '{"ParsedResults":[{"ParsedText":null,"Parsed\\u0054ext":"x"}]}'],
    ["a repeat in an unused object", answered('"extra":[{"a":1,"a":2}]')],
    ["a byte that is not UTF-8", Buffer.concat([Buffer.from('{"ParsedResults":[{"ParsedText":"'), Buffer.from([255]), Buffer.from('"}]}')])],
    ["a number too large to hold", answered('"took":1e999')],
    ["nesting past the ceiling", answered(`"extra":${nest(32)}`)],
    ["tokens past the ceiling", answered(`"extra":[${"0,".repeat(50_000)}0]`)],
    ["a body past the byte ceiling", answered(`"extra":"${"x".repeat(1024 * 1024)}"`)],
    ["a second object", `${answered('"a":1')}{}`],
  ] as const) {
    await check(`${name} is unknown: one call, held, nothing stored`, setup + second, async (world) => {
      calls = 0;
      const result = await run(world, (address) => (address.includes("ocr.space") ? raw(body)() : Response.json({ choices: [{ message: { content: text } }] })));
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      isHeld(world);
      assert.deepEqual([calls, units(world), used(world), world.puts.length], [1, 1, 1, 0]);
    });
  }
  for (const [name, extra] of [["nesting at the ceiling", `"extra":${nest(31)}`], ["many tokens under the ceiling", `"extra":[${"0,".repeat(49_000)}0]`], ["one name in two objects", '"a":{"n":1},"b":{"n":1}']] as const) {
    await check(`${name} is still read`, setup, async (world) => {
      assert.equal((await run(world, raw(answered(extra)))).processed[0]?.status, "succeeded");
    });
  }

  // A thrown value never speaks for the adapter.
  for (const label of [{ effect: "refused" }, { effect: "short" }, { effect: "not_sent" }, { code: "OCR_TEXT_TOO_SHORT", httpStatus: 429 }]) {
    await check(`a transport error labelled ${JSON.stringify(label)} stays unknown`, setup + second, async (world) => {
      calls = 0;
      const result = await run(world, () => { throw Object.assign(new Error("PRIVATE_R13 rate limit"), label); });
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      isHeld(world);
      assert.deepEqual([calls, units(world), used(world), world.puts.length], [1, 1, 1, 0]);
      assert.equal(world.n("ocr_attempts WHERE error_message LIKE '%PRIVATE_R13%'"), 0);
      assert.equal(world.n("ocr_provider_configs WHERE last_error LIKE '%PRIVATE_R13%'"), 0);
    });
  }

  // Each adapter at its own extraction path: complete, complete but short, or unknown.
  const long = text;
  const deep = (value: string) => ({ results: [{ status: { code: "ok" }, entities: [{ kind: "objects", name: "text", objects: [{ entities: [{ kind: "text", name: "text", text: value }] }] }] }] });
  const receipt = (value: string) => ({ api_request: { status: "success", error: {} }, document: { inference: { prediction: { supplier: { value } } } } });
  const SHAPES: Record<string, { full: any; short: any[]; unknown: any[] }> = {
    ocr_space: {
      full: { OCRExitCode: 1, IsErroredOnProcessing: false, ParsedResults: [{ FileParseExitCode: 1, ParsedText: long, ErrorMessage: "", ErrorDetails: "" }] },
      short: [{ ParsedResults: [{ ParsedText: "x" }] }, { ParsedResults: [{ ParsedText: "" }] }],
      unknown: [{ ParsedResults: [{ ParsedText: long }, {}] }, { ParsedResults: [{ ParsedText: long, FileParseExitCode: -10 }] }, { ParsedResults: [{ ParsedText: long, ErrorDetails: "e" }] }],
    },
    azure_vision: {
      full: { modelVersion: "v", readResult: { blocks: [{ lines: [{ text: long }] }] } },
      short: [{ readResult: { blocks: [{ lines: [{ text: "x" }] }] } }],
      unknown: [{}, { readResult: { blocks: [] } }, { readResult: { blocks: [{ lines: [{}] }] } }, { error: { code: "x" }, readResult: { blocks: [{ lines: [{ text: long }] }] } }],
    },
    cloudflare_workers_ai: {
      full: { success: true, errors: [], messages: [], result: { response: long } },
      short: [{ success: true, result: { response: "x" } }],
      unknown: [{}, { success: false, result: { response: long } }, { success: true, errors: [{ code: 1 }], result: { response: long } }, { success: true, result: {} }, { result: { response: long, description: "other" } }],
    },
    google_vision: {
      full: { responses: [{ fullTextAnnotation: { text: long }, textAnnotations: [{ description: long }] }] },
      short: [{ responses: [{ textAnnotations: [{ description: "x" }] }] }],
      unknown: [{}, { responses: [] }, { responses: [{}] }, { responses: [{ error: { message: "x" }, fullTextAnnotation: { text: long } }] }, { error: { code: 1 }, responses: [{ fullTextAnnotation: { text: long } }] }, { responses: [{ fullTextAnnotation: {}, textAnnotations: [{ description: long }] }] }],
    },
    groq_vision: {
      full: { choices: [{ message: { content: long }, finish_reason: "stop" }] },
      short: [{ choices: [{ message: { content: "x" } }] }],
      unknown: [{}, { choices: [] }, { choices: [{ message: {} }] }, { error: { message: "x" }, choices: [{ message: { content: long } }] }, { choices: [{ message: { content: long }, finish_reason: "content_filter" }] }],
    },
    aws_textract: {
      full: { Blocks: [{ BlockType: "PAGE" }, { BlockType: "LINE", Text: long }] },
      short: [{ Blocks: [{ BlockType: "PAGE" }] }],
      unknown: [{}, { Blocks: [] }, { Blocks: [{ BlockType: "LINE" }] }, { __type: "ThrottlingException", Blocks: [{ BlockType: "LINE", Text: long }] }],
    },
    veryfi: {
      full: { id: 1, ocr_text: long },
      short: [{ ocr_text: "x" }],
      unknown: [{}, { ocr_text: null }, { ocr_text: long, error: "x" }, { ocr_text: long, status: "fail" }],
    },
    mindee: {
      full: receipt(long),
      short: [receipt("x")],
      unknown: [{}, { message: long }, { ...receipt(long), api_request: { status: "failure", error: {} } }, { ...receipt(long), api_request: { status: "success", error: { code: "x" } } }, { api_request: { status: "success" } }],
    },
    pdf_co: {
      full: { error: false, status: 200, body: long },
      short: [{ error: false, body: "x" }],
      unknown: [{}, { error: true, message: "no", body: long }, { error: false, url: "https://static.invalid/result.txt" }, { error: false, status: 402, body: long }],
    },
    api4ai: {
      full: deep(long),
      short: [deep("x")],
      unknown: [{}, { results: [] }, { results: [{ status: { code: "failure", message: long }, entities: [] }] }, { results: [{ status: { code: "ok" } }] }],
    },
  };
  // Mixed or unrecognised evidence at each level of each result path.
  const bad = "failed";
  const MARK = "PRIVATE_R13_METADATA_0123456789";
  const line = (value: any) => ({ readResult: { blocks: [{ lines: [value] }] } });
  const choice = (value: any) => ({ choices: [{ message: { content: long }, finish_reason: "stop", ...value }] });
  const leaf = (value: any, entity: any = {}, object: any = {}, result: any = {}) => ({
    results: [{ status: { code: "ok", message: "Success" }, entities: [{ kind: "objects", objects: [{ entities: [value], ...object }], ...entity }], ...result }],
  });
  const good13 = { kind: "text", text: long };
  const receiptWith = (inference: any, request: any = {}, document: any = {}) => ({ api_request: { status: "success", error: {}, ...request }, document: { inference, ...document } });
  const prediction = { supplier: { value: long } };
  const MIXED: Record<string, any[]> = {
    ocr_space: [{ status: bad, ParsedResults: [{ ParsedText: long }] }, { ParsedResults: [{ ParsedText: long, error: bad }] }, { ParsedResults: [{ ParsedText: long }, { ParsedText: [long] }] }, { ParsedResults: [{ ParsedText: long, success: false }] }],
    azure_vision: [line({ error: bad, text: long }), line({ text: [long] }), line({ text: null }), { readResult: { error: bad, blocks: [{ lines: [{ text: long }] }] } }, { readResult: { blocks: [{ status: bad, lines: [{ text: long }] }] } }, { readResult: { blocks: [{ lines: [{ text: long }] }, { lines: [] }] } }],
    cloudflare_workers_ai: [{ success: true, result: { error: bad, response: long } }, { success: true, result: { response: [long] } }, { success: true, result: long, response: long }, { success: true, result: { response: long }, response: "other" }, { success: null, result: { response: long } }],
    google_vision: [{ responses: [{ fullTextAnnotation: { text: [] } }] }, { responses: [{ fullTextAnnotation: null, textAnnotations: [{ description: long }] }] }, { responses: [{ fullTextAnnotation: { text: long }, textAnnotations: [{ description: long }, { description: 7 }] }] }, { responses: [{ fullTextAnnotation: { text: long }, textAnnotations: [{ description: "something else" }] }] }, { responses: [{ textAnnotations: [{ description: long, error: bad }] }] }, { responses: [{ fullTextAnnotation: { text: long, error: bad } }] }, { responses: [{ fullTextAnnotation: { text: long } }, {}] }],
    groq_vision: [choice({ finish_reason: "length" }), choice({ finish_reason: null }), choice({ message: { content: [{}, {}] } }), choice({ message: { content: long, refusal: "no" } }), choice({ message: { content: long, error: bad } }), choice({ error: bad }), choice({ status: bad }), { choices: [choice({}).choices[0], choice({}).choices[0]] }],
    aws_textract: [{ Blocks: [{ BlockType: "" }] }, { Blocks: [{ BlockType: "PAGE" }, { BlockType: "TABLE" }] }, { Blocks: [{ BlockType: "WORD", Text: "x" }] }, { Blocks: [{ BlockType: "LINE", Text: long, error: bad }] }, { Blocks: [{ BlockType: "LINE", Text: [long] }] }],
    veryfi: [{ status: "failed", ocr_text: long }, { status: "unknown", ocr_text: long }, { ocr_text: long, text: "other" }, { ocr_text: long, text: null }, { ocr_text: [long] }, { success: false, ocr_text: long }],
    pdf_co: [{ error: false, status: 200, body: "x", text: long }, { error: false, body: long, text: null }, { error: false, status: "failed", body: long }, { error: false, body: [long] }, { url: "https://static.invalid/r.txt" }],
    mindee: [receiptWith({}), receiptWith({ error: { message: MARK } }), receiptWith({ prediction: {} }), receiptWith({ prediction: { supplier: {} } }), receiptWith({ prediction: { supplier: { value: null } } }), receiptWith({ prediction: { supplier: { value: [long] } } }), receiptWith({ prediction: { supplier: { value: long }, supplier_name: { value: 7 } } }), receiptWith({ prediction: { document_type: { value: MARK } } }), receiptWith({ prediction, error: bad }), receiptWith({ prediction }, { status_code: 500 }), receiptWith({ prediction }, {}, { error: bad })],
    api4ai: [leaf({ kind: "other", text: MARK }), leaf({ kind: "text", text: [long] }), leaf({ ...good13, error: bad }), leaf(good13, { kind: "other" }), leaf(good13, { error: bad }), leaf(good13, {}, { error: bad }), leaf(good13, {}, {}, { error: bad }), leaf(good13, {}, {}, { status: { code: "ok", error: bad } }), leaf(good13, {}, {}, { status: undefined })],
  };
  for (const [key, bodies] of Object.entries(MIXED)) SHAPES[key].unknown.push(...bodies);
  for (const [key, shape] of Object.entries(SHAPES)) {
    await check(`${key} separates complete, short and unknown answers`, "", async () => {
      const ask = async (body: any, status = 200, headers: Record<string, string> = {}) => (await adapters.callOcrProvider(
        { provider_key: key, api_key: "dummy-key", api_secret: "dummy-secret", account_id: "dummy-account", region: "ap-southeast-1", endpoint_url: "https://provider.invalid/ocr" },
        { sourceUrl: image, bytes: PNG.buffer, base64: "AA==", mimeType: "image/png" },
        { OCR_KEY: rootSecret },
        { fetchImpl: async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }) },
      ));
      const full = await ask(shape.full);
      assert.deepEqual([full.outcome, full.textLength > 20], ["text", true], "full");
      for (const body of shape.short) assert.equal((await ask(body)).outcome, "short", JSON.stringify(body));
      for (const body of [...shape.unknown, "not json", "null", "[]", "\"text\""]) assert.equal((await ask(body)).outcome, "unknown", JSON.stringify(body));
      for (const status of [201, 401, 429, 503]) assert.equal((await ask(shape.full, status)).outcome === "text", status === 201, `status ${status}`);
      for (const body of [shape.full, ...shape.short]) {
        for (const status of [202, 203, 206]) assert.equal((await ask(body, status)).outcome, "unknown", `status ${status}`);
        for (const status of [200, 201]) assert.equal((await ask(body, status, { "content-range": "bytes 0-9/99" })).outcome, "unknown", `range ${status}`);
      }
    });
  }

  // The worker's daily allowance is checked by every reservation, fallback included.
  const short = () => Response.json({ ParsedResults: [{ ParsedText: "x" }] });
  const worker = async (world: World, cap: string, provider: () => Response) => {
    const offline = globalThis.fetch;
    globalThis.fetch = (async (address: any) => {
      if (String(address) === image) return new Response(PNG, { headers: { "content-type": "image/png" } });
      calls += 1;
      return provider();
    }) as typeof fetch;
    try {
      const response = await ocrWorker.onRequestPost({
        request: new Request("https://local.invalid/ocr-worker", { method: "POST", headers: { Authorization: "Bearer dummy-secret" }, body: '{"limit":1}' }),
        env: { ...env(world), franchise_db: world.D, OCR_SECRET: "dummy-secret", OCR_WORKER_DAILY_CAP: cap },
      });
      return (await response.json() as any).summary;
    } finally {
      globalThis.fetch = offline;
    }
  };
  await check("the daily cap stops the fallback reservation and pauses the job", setup + second, async (world) => {
    calls = 0;
    const summary = await worker(world, "1", short);
    assert.deepEqual([calls, units(world), summary.daily_cap, summary.used_today, summary.processed[0]?.note], [1, 1, 1, 1, "OCR_PAUSED_QUOTA"], JSON.stringify(summary.processed));
    assert.deepEqual([jobRow(world).status, jobRow(world).error_message === HELD], ["pending", false]);
  });
  const spentEvent = (when: string, status = "counted") =>
    `INSERT INTO ocr_provider_usage_events(id,provider_key,status,created_at) VALUES('old','p','${status}',${when});`;
  for (const [name, seed, dispatched] of [
    ["a unit of a disabled provider today", spentEvent("CURRENT_TIMESTAMP"), 0],
    ["a refunded unit", spentEvent("CURRENT_TIMESTAMP", "refunded"), 1],
    ["a unit from two days ago", spentEvent("datetime('now','-2 days')"), 1],
  ] as const) {
    await check(`${name} ${dispatched ? "leaves" : "uses"} the day's allowance`, setup + seed, async (world) => {
      calls = 0;
      await run(world, good, { dailyCap: 1 });
      assert.equal(calls, dispatched);
    });
  }
  await check("a cache hit needs no allowance", setup + cachedRow + spentEvent("CURRENT_TIMESTAMP"), async (world) => {
    calls = 0;
    assert.equal((await run(world, good, { dailyCap: 1 })).processed[0]?.status, "succeeded");
    assert.equal(calls, 0);
  });
  const other = `INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,public_url,mime_type,status) VALUES ('page2','a','proposal','FRANCHISE_ASSETS','unique/page2.png','${image}','image/png','active');
    INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url,mime_type) VALUES('o2','page2','a','pending','${image}','image/png');`;
  for (const [name, seed, options] of [
    ["daily allowance", "", { dailyCap: 1 }],
    ["provider unit", "UPDATE ocr_provider_configs SET free_quota_limit=1, quota_used=0, free_quota_period='account_specific' WHERE provider_key='ocr_space';", {}],
  ] as const) {
    await check(`two runs competing for the last ${name} dispatch once`, setup + other + seed, async (world) => {
      calls = 0;
      const results = await Promise.all(["o", "o2"].map((jobId) => run(world, good, { ...options, jobId })));
      assert.deepEqual([calls, units(world)], [1, 1], JSON.stringify(results.map((item) => item.processed)));
    });
  }
  await check("an unreadable usage total fails closed", setup, async (world) => {
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => (sql.includes("SUM(e.units)") ? { first: async () => null, bind: () => ({ first: async () => null }) } : prepare(sql));
    await assert.rejects(quota.getOcrWorkerUsage(world.D, {}), /OCR_USAGE_UNREADABLE/);
  });

  // A unit goes back only to the period that reserved it, and only as a whole.
  const limited = "UPDATE ocr_provider_configs SET free_quota_limit=1, free_quota_period='daily', quota_used=0, quota_reset_at='2098-01-01T00:00:00.000Z', rate_limit_max_requests=NULL WHERE provider_key='ocr_space';";
  const no = () => Response.json({ message: "no" }, { status: 401 });
  const kept = (world: World, result: any) => {
    assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
    isHeld(world);
  };
  await check("a refund in the same period frees the unit", setup + limited, (world) => refusing(async () => {
    assert.equal((await run(world, no)).processed[0]?.status, "failed");
    assert.deepEqual([units(world), used(world), world.n("ocr_provider_usage_events WHERE status='refunded'")], [0, 0, 1]);
  }));
  await check("a refund never takes a unit from a newer period", setup + other + limited, (world) => refusing(async () => {
    let inner: any;
    const first = await run(world, async () => {
      world.db.exec("UPDATE ocr_provider_configs SET quota_reset_at='2000-01-01T00:00:00.000Z' WHERE provider_key='ocr_space'");
      inner = await run(world, good, { jobId: "o2" });
      return no();
    });
    assert.equal(inner.processed[0]?.status, "succeeded", JSON.stringify(inner.processed));
    kept(world, first);
    assert.deepEqual([used(world), units(world)], [1, 2]);
  }));
  for (const [name, trigger] of [
    ["decrement", "BEFORE UPDATE OF quota_used ON ocr_provider_configs WHEN NEW.quota_used < OLD.quota_used"],
    ["refunded event", "BEFORE UPDATE OF status ON ocr_provider_usage_events WHEN NEW.status='refunded'"],
    ["hold clear", "BEFORE UPDATE OF error_message ON ocr_jobs WHEN NEW.error_message IS NULL AND OLD.error_message IS NOT NULL"],
  ] as const) {
    await check(`an ignored ${name} settles nothing`, setup + second + limited + `CREATE TEMP TRIGGER skip ${trigger} BEGIN SELECT RAISE(IGNORE); END;`, (world) => refusing(async () => {
      calls = 0;
      const result = await run(world, no);
      kept(world, result);
      assert.deepEqual([calls, units(world), used(world)], [1, 1, 1]);
    }));
  }
  await check("an event that no longer matches is not refunded", setup + limited, (world) => refusing(async () => {
    const result = await run(world, () => { world.db.exec("UPDATE ocr_provider_usage_events SET units=2"); return no(); });
    kept(world, result);
    assert.deepEqual([used(world), world.n("ocr_provider_usage_events WHERE status='counted'")], [1, 1]);
  }));
  for (const applied of [true, false]) {
    await check(`an ${applied ? "applied" : "unapplied"} settlement with a lost reply ${applied ? "is proven and falls back" : "stops"}`, setup + second, (world) => refusing(async () => {
      calls = 0;
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => {
        if (!items.some((item) => item.sql.includes("SET status = 'refunded'"))) return batch(items);
        if (applied) await batch(items);
        return [];
      };
      const result = await run(world, (address) => (address.includes("ocr.space") ? no() : Response.json({ choices: [{ message: { content: text } }] })));
      assert.deepEqual([result.processed[0]?.status, calls, units(world), used(world)], applied ? ["succeeded", 2, 1, 0] : ["unresolved", 1, 1, 1], JSON.stringify(result.processed));
    }));
  }
  await check("a stale snapshot never resets a fresh period", setup + limited, async (world) => {
    const stale = { ...world.db.prepare("SELECT * FROM ocr_provider_configs WHERE provider_key='ocr_space'").get(), quota_reset_at: "2000-01-01T00:00:00.000Z" };
    world.db.exec("UPDATE ocr_provider_configs SET quota_used=1 WHERE provider_key='ocr_space'");
    const state = await quota.prepareQuota(world.D, stale);
    assert.deepEqual([state.allowed, state.resetAt, state.period, used(world)], [false, "2098-01-01T00:00:00.000Z", "daily", 1]);
  });
  // A period must still be running, by the database's clock, when the unit is reserved.
  const periodRow = (period: string, boundary: string) => `UPDATE ocr_provider_configs SET free_quota_limit=1, free_quota_period='${period}', quota_used=0, quota_reset_at=${boundary}, rate_limit_max_requests=NULL, trial_ends_at=NULL WHERE provider_key='ocr_space';`;
  const noRollover = "CREATE TEMP TRIGGER keep BEFORE UPDATE OF quota_reset_at ON ocr_provider_configs BEGIN SELECT RAISE(IGNORE); END;";
  const nothingCharged = (world: World, result: any) => {
    assert.deepEqual([calls, units(world), used(world), result.processed[0]?.note], [0, 0, 0, "OCR_PAUSED_QUOTA"], JSON.stringify(result.processed));
    assert.deepEqual([jobRow(world).status, jobRow(world).error_message === HELD], ["pending", false]);
    assert.equal(world.n("ocr_provider_configs WHERE provider_key='ocr_space' AND health_status='exhausted'"), 0);
  };
  const soon = () => `'${new Date(Date.now() + 700).toISOString()}'`;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 900));
  const reserving = (items: any[]) => items.some((item) => item.sql.includes("INSERT INTO ocr_provider_usage_events"));
  for (const period of ["daily", "monthly", "compute_daily"]) {
    for (const [name, boundary] of [["an elapsed", "'2000-01-01T00:00:00.000Z'"], ["a missing", "NULL"], ["a malformed", "'soon'"]] as const) {
      await check(`${name} ${period} boundary that is not replaced pauses without a charge`, setup + periodRow(period, boundary) + noRollover, async (world) => {
        calls = 0;
        nothingCharged(world, await run(world));
      });
    }
    await check(`an elapsed ${period} boundary is rolled over and used`, setup + periodRow(period, "'2000-01-01T00:00:00.000Z'"), async (world) => {
      calls = 0;
      assert.equal((await run(world)).processed[0]?.status, "succeeded");
      assert.deepEqual([calls, units(world), used(world)], [1, 1, 1]);
    });
    await check(`a ${period} period that ends before the reservation pauses without a charge`, setup, async (world) => {
      calls = 0;
      world.db.exec(periodRow(period, soon()));
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => { if (reserving(items)) await pause(); return batch(items); };
      nothingCharged(world, await run(world));
    });
    await check(`a lost reply does not dispatch once the ${period} period has ended`, setup, async (world) => {
      calls = 0;
      world.db.exec(periodRow(period, soon()));
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => {
        if (!reserving(items)) return batch(items);
        await batch(items);
        await pause();
        return [];
      };
      const result = await run(world);
      assert.deepEqual([result.processed[0]?.status, calls, units(world), used(world)], ["unresolved", 0, 1, 1], JSON.stringify(result.processed));
      isHeld(world);
    });
    await check(`two runs take the last unit of a ${period} period once`, setup + other + periodRow(period, "'2098-01-01T00:00:00.000Z'"), async (world) => {
      calls = 0;
      await Promise.all(["o", "o2"].map((jobId) => run(world, good, { jobId })));
      assert.deepEqual([calls, units(world), used(world)], [1, 1, 1]);
    });
  }
  for (const [name, change] of [["a negative count", "quota_used=-1"], ["a fractional count", "quota_used=0.5"], ["a negative limit", "free_quota_limit=-1"]] as const) {
    await check(`${name} pauses without a charge`, setup + periodRow("daily", "'2098-01-01T00:00:00.000Z'") + `UPDATE ocr_provider_configs SET ${change} WHERE provider_key='ocr_space';`, async (world) => {
      calls = 0;
      const result = await run(world);
      assert.deepEqual([calls, units(world), result.processed[0]?.note], [0, 0, "OCR_PAUSED_QUOTA"], JSON.stringify(result.processed));
    });
  }
  await check("a provider past its period falls back to the next one", setup + second + periodRow("daily", "'2000-01-01T00:00:00.000Z'") + noRollover, async (world) => {
    calls = 0;
    const result = await run(world, () => Response.json({ choices: [{ message: { content: text } }] }));
    assert.deepEqual([result.processed[0]?.status, result.processed[0]?.provider_key, calls, used(world)], ["succeeded", "groq_vision", 1, 0], JSON.stringify(result.processed));
  });
  await check("an uncapped provider needs no period boundary", setup + periodRow("daily", "'2000-01-01T00:00:00.000Z'") + "UPDATE ocr_provider_configs SET free_quota_limit=NULL WHERE provider_key='ocr_space';", async (world) => {
    calls = 0;
    assert.equal((await run(world)).processed[0]?.status, "succeeded");
    assert.equal(calls, 1);
  });
  for (const [name, change, options] of [
    ["its period is replaced", "UPDATE ocr_provider_configs SET quota_reset_at='2000-01-01T00:00:00.000Z' WHERE provider_key='ocr_space'", {}],
    ["its event lands on another day", "UPDATE ocr_provider_usage_events SET created_at=datetime('now','-2 days') WHERE id=NEW.id", { dailyCap: 5 }],
  ] as const) {
    await check(`a reservation is rolled back whole when ${name} inside it`, setup + limited + `CREATE TEMP TRIGGER moved AFTER INSERT ON ocr_provider_usage_events BEGIN ${change}; END;`, async (world) => {
      calls = 0;
      const result = await run(world, good, options);
      assert.notEqual(result.processed[0]?.status, "succeeded");
      assert.deepEqual([calls, units(world), used(world), jobRow(world).error_message === HELD], [0, 0, 0, false]);
    });
  }
  // Round 14: only a final, whole reply may be saved or let another provider be asked.
  const brief = { ParsedResults: [{ ParsedText: "x" }] };
  const groq = () => Response.json({ choices: [{ message: { content: text } }] });
  const nothingStored = (world: World) => [world.puts.length, world.n("franchise_asset_knowledge"), world.n("ocr_content_cache")];
  const heldForGood = async (world: World, expected: number[]) => {
    const state = () => [calls, units(world), used(world), ...nothingStored(world)];
    isHeld(world);
    assert.deepEqual(state(), expected);
    age(world);
    assert.equal((await run(world)).processed.filter((item: any) => item.job_id === "o").length, 0);
    assert.equal((await handleRetryOcrJob(world.D, admin, { job_id: "o" }, env(world))).status, 409);
    assert.equal(await world.erase(), 409);
    assert.deepEqual(state(), expected);
    isHeld(world);
  };
  for (const [name, status, headers] of [["a 202", 202, {}], ["a 206", 206, {}], ["a ranged 200", 200, { "content-range": "bytes 0-9/99" }]] as const) {
    for (const [length, body] of [["short", brief], ["full", populated]] as const) {
      await check(`${name} ${length} reply is unknown: one call, held, nothing stored`, setup + second, async (world) => {
        calls = 0;
        const result = await run(world, (address) => (address.includes("ocr.space") ? Response.json(body, { status, headers }) : groq()));
        assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
        await heldForGood(world, [1, 1, 1, 0, 0, 0]);
      });
    }
  }
  await check("a partial reply is never read as a refusal", setup + second, (world) => refusing(async () => {
    calls = 0;
    const result = await run(world, () => Response.json({ message: "no" }, { status: 202 }));
    assert.deepEqual([result.processed[0]?.status, calls, units(world)], ["unresolved", 1, 1], JSON.stringify(result.processed));
    isHeld(world);
  }));
  for (const status of [200, 201]) {
    await check(`a short ${status} reply lets the next provider answer`, setup + second, async (world) => {
      calls = 0;
      const result = await run(world, (address) => (address.includes("ocr.space") ? Response.json(brief, { status }) : groq()));
      assert.deepEqual([result.processed[0]?.status, calls, units(world)], ["succeeded", 2, 2], JSON.stringify(result.processed));
    });
  }

  // Round 14: the unit is proven current again when the request leaves, not only when it was reserved.
  const boundaryIn = (ms: number) => `'${new Date(Date.now() + ms).toISOString()}'`;
  const onProof = (world: World, then: (read: () => any) => any) => {
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("AS period_ms")) return statement;
      return { bind: (...values: any[]) => ({ first: () => then(() => statement.bind(...values).first()) }) };
    };
  };
  const onReservation = (world: World, then: (commit: () => any) => any) => {
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => (reserving(items) ? then(() => batch(items)) : batch(items));
  };
  const late = async (read: () => any) => { const result = await read(); await pause(); return result; };
  for (const period of ["daily", "monthly", "compute_daily"]) {
    for (const [name, delay] of [["confirmation of the reservation", onReservation], ["final proof", onProof]] as const) {
      await check(`a late ${name} sends nothing once the ${period} period has ended`, setup, async (world) => {
        calls = 0;
        world.db.exec(periodRow(period, boundaryIn(700)));
        delay(world, late);
        const result = await run(world);
        assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
        await heldForGood(world, [0, 1, 1, 0, 0, 0]);
      });
    }
    await check(`after a late confirmation the next job alone uses the new ${period} period`, setup + other + periodRow(period, "'2098-01-01T00:00:00.000Z'"), async (world) => {
      calls = 0;
      world.db.exec(`UPDATE ocr_provider_configs SET quota_reset_at=${boundaryIn(700)} WHERE provider_key='ocr_space'`);
      let delayed = false;
      onReservation(world, async (commit) => { const result = await commit(); if (!delayed) { delayed = true; await pause(); } return result; });
      await run(world);
      const next = await run(world, good, { jobId: "o2" });
      assert.deepEqual([next.processed[0]?.status, calls, units(world), used(world)], ["succeeded", 1, 2, 1], JSON.stringify(next.processed));
      isHeld(world);
    });
    for (const [name, boundary] of [["a slash date", "'01/01/2020'"], ["an empty", "''"], ["an impossible", "'2020-02-30T00:00:00.000Z'"], ["a date-only", "'2020-01-01'"]] as const) {
      await check(`${name} ${period} boundary is never cleared`, setup + periodRow(period, boundary) + "UPDATE ocr_provider_configs SET quota_used=1 WHERE provider_key='ocr_space';", async (world) => {
        calls = 0;
        const result = await run(world);
        assert.deepEqual([calls, units(world), used(world), result.processed[0]?.note], [0, 0, 1, "OCR_PAUSED_QUOTA"], JSON.stringify(result.processed));
      });
    }
    for (const [name, boundary] of [["a date-only", "'2098-01-01'"], ["an impossible", "'2098-02-30T00:00:00.000Z'"], ["a zoned", "'2098-01-01T07:00:00+07:00'"]] as const) {
      await check(`${name} future ${period} boundary is not trusted even with a unit free`, setup + periodRow(period, boundary), async (world) => {
        calls = 0;
        nothingCharged(world, await run(world));
      });
    }
    await check(`an application clock ahead of the database never clears a ${period} count`, setup, async (world) => {
      calls = 0;
      const end = Date.now() + 60_000;
      world.db.exec(periodRow(period, `'${new Date(end).toISOString()}'`) + "UPDATE ocr_provider_configs SET quota_used=1 WHERE provider_key='ocr_space'");
      const RealDate = Date;
      globalThis.Date = class extends RealDate {
        constructor(...args: any[]) { super(...((args.length ? args : [end + 10]) as [any])); }
        static now() { return end + 10; }
      } as any;
      try { await run(world); } finally { globalThis.Date = RealDate; }
      assert.deepEqual([calls, units(world), used(world)], [0, 0, 1]);
    });
    await check(`a missing ${period} boundary is started without clearing the count`, setup + periodRow(period, "NULL") + "UPDATE ocr_provider_configs SET quota_used=1 WHERE provider_key='ocr_space';", async (world) => {
      calls = 0;
      await run(world);
      assert.deepEqual([calls, used(world)], [0, 1]);
      assert.equal(world.n("ocr_provider_configs WHERE provider_key='ocr_space' AND quota_reset_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')"), 1);
    });
  }
  await check("an unlimited provider has no period to run out", setup + periodRow("daily", boundaryIn(700)) + "UPDATE ocr_provider_configs SET free_quota_limit=NULL WHERE provider_key='ocr_space';", async (world) => {
    calls = 0;
    onReservation(world, late);
    assert.equal((await run(world)).processed[0]?.status, "succeeded");
    assert.equal(calls, 1);
  });
  await check("a lost reply inside a running period still sends once", setup + limited, async (world) => {
    calls = 0;
    onReservation(world, async (commit) => { await commit(); return []; });
    assert.equal((await run(world)).processed[0]?.status, "succeeded");
    assert.deepEqual([calls, units(world), used(world)], [1, 1, 1]);
  });
  for (const [name, change, options] of [
    ["the source has changed", "UPDATE ocr_jobs SET source_url='https://static.invalid/other.png' WHERE id='o'", {}],
    ["the claim has changed", "UPDATE ocr_jobs SET started_at='2000-01-01T00:00:00.000Z' WHERE id='o'", {}],
    ["the unit is no longer counted", "UPDATE ocr_provider_usage_events SET status='refunded'", {}],
    ["the count does not hold the unit", "UPDATE ocr_provider_configs SET quota_used=0 WHERE provider_key='ocr_space'", {}],
    ["the period was replaced", "UPDATE ocr_provider_configs SET quota_reset_at='2099-01-01T00:00:00.000Z' WHERE provider_key='ocr_space'", {}],
    ["a capped run's day has turned", "UPDATE ocr_provider_usage_events SET created_at=datetime('now','-1 day')", { dailyCap: 5 }],
    ["a capped run's day is over its cap", "INSERT INTO ocr_provider_usage_events(id,provider_key,job_id,units,status) VALUES('extra','ocr_space','o',1,'counted')", { dailyCap: 1 }],
  ] as const) {
    await check(`nothing is sent when ${name} before transport`, setup + limited, async (world) => {
      calls = 0;
      onReservation(world, async (commit) => { const result = await commit(); world.db.exec(change); return result; });
      const result = await run(world, good, options);
      assert.deepEqual([result.processed[0]?.status, calls, nothingStored(world)], ["unresolved", 0, [0, 0, 0]], JSON.stringify(result.processed));
    });
  }
  for (const [name, answer] of [
    ["fails", () => { throw new Error("read refused"); }],
    ["returns nothing", () => null],
    ["leaves less time than the margin", () => ({ period_ms: 100, day_ms: null, trial_ms: null })],
    ["has no usable time", () => ({ period_ms: Number.NaN, day_ms: null, trial_ms: null })],
  ] as const) {
    await check(`nothing is sent when the final proof ${name}`, setup + second + limited, async (world) => {
      calls = 0;
      onProof(world, answer);
      const result = await run(world);
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      await heldForGood(world, [0, 1, 1, 0, 0, 0]);
    });
  }
  // Round 15: a stop that committed before the final read stops the request, and a required time is never inferred.
  const setProvider = (change: string) => `UPDATE ocr_provider_configs SET ${change} WHERE provider_key='ocr_space';`;
  const soon15 = () => new Date(Date.now() + 700).toISOString();
  const lostAck = (world: World) => onReservation(world, async (commit) => { await commit(); return []; });
  const off = async (world: World) => {
    const reply = await handleToggleOcrProviderEnabled(world.D, admin, { provider_key: "ocr_space", is_enabled: false });
    assert.equal(reply.status, 200);
    assert.equal(world.n("ocr_provider_configs WHERE provider_key='ocr_space' AND is_enabled=0"), 1);
  };
  for (const [ack, prepare] of [["an acknowledged", () => {}], ["a reconciled", lostAck]] as const) {
    await check(`a provider switched off before the final read gets nothing after ${ack} reservation`, setup + limited, async (world) => {
      calls = 0;
      prepare(world);
      onProof(world, async (read) => { await off(world); return read(); });
      const result = await run(world);
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      await heldForGood(world, [0, 1, 1, 0, 0, 0]);
    });
    await check(`a trial that ends before the final read sends nothing after ${ack} reservation`, setup + limited, async (world) => {
      calls = 0;
      world.db.exec(setProvider(`trial_ends_at='${soon15()}'`));
      prepare(world);
      onProof(world, async (read) => { await pause(); return read(); });
      const result = await run(world);
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      await heldForGood(world, [0, 1, 1, 0, 0, 0]);
    });
  }
  await check("a trial that ends while the final read returns sends nothing", setup + limited, async (world) => {
    calls = 0;
    world.db.exec(setProvider(`trial_ends_at='${soon15()}'`));
    onProof(world, late);
    assert.equal((await run(world)).processed[0]?.status, "unresolved");
    await heldForGood(world, [0, 1, 1, 0, 0, 0]);
  });
  for (const [name, change, options] of [
    ["a future trial", "trial_ends_at='2097-01-01T00:00:00.000Z'", {}],
    ["no limit", "free_quota_limit=NULL", {}],
    ["no limit and a future trial", "free_quota_limit=NULL, trial_ends_at='2097-01-01T00:00:00.000Z'", { dailyCap: 5 }],
    ["a zero limit", "free_quota_limit=0", {}],
    ["a period that does not reset", "free_quota_period='account_specific', quota_reset_at=NULL", {}],
    ["a cap and a future trial", "trial_ends_at='2097-01-01T00:00:00.000Z'", { dailyCap: 5 }],
  ] as const) {
    await check(`a provider with ${name} is sent to once`, setup + limited + setProvider(change), async (world) => {
      calls = 0;
      const result = await run(world, good, options);
      assert.deepEqual([result.processed[0]?.status, calls], ["succeeded", 1], JSON.stringify(result.processed));
    });
  }
  for (const [name, change] of [
    ["a slash-date trial", "trial_ends_at='01/01/2097'"],
    ["a date-only trial", "trial_ends_at='2097-01-01'"],
    ["an impossible trial", "trial_ends_at='2097-02-30T00:00:00.000Z'"],
    ["an empty trial", "trial_ends_at=''"],
    ["a malformed trial and no limit", "trial_ends_at='soon', free_quota_limit=NULL"],
  ] as const) {
    await check(`${name} pauses without a charge`, setup + limited + setProvider(change), async (world) => {
      calls = 0;
      nothingCharged(world, await run(world));
    });
  }
  // An ended trial is not a passing state: the provider is marked used up, as before, with nothing charged.
  for (const [name, change] of [["a limit", ""], ["no limit", ", free_quota_limit=NULL"]] as const) {
    await check(`an ended trial with ${name} charges and sends nothing`, setup + limited + setProvider(`trial_ends_at='2000-01-01T00:00:00.000Z'${change}`), async (world) => {
      calls = 0;
      const result = await run(world);
      assert.deepEqual([calls, units(world), used(world), result.processed[0]?.note], [0, 0, 0, "OCR_PAUSED_QUOTA"], JSON.stringify(result.processed));
      assert.equal(world.n("ocr_provider_configs WHERE provider_key='ocr_space' AND health_status='exhausted'"), 1);
    });
  }
  // Round 16: a settings save leaves the provider's terms to the database, so the run decides from what is stored.
  const terms = (world: World): any => ({
    ...world.db.prepare("SELECT priority, trial_ends_at, free_quota_limit, free_quota_period, quota_unit, quota_used FROM ocr_provider_configs WHERE provider_key='ocr_space'").get(),
  });
  const future = "2097-01-01T00:00:00.000Z";
  const past = "2000-01-01T00:00:00.000Z";
  const stored = { priority: 10, trial_ends_at: null, free_quota_limit: 1, free_quota_period: "daily", quota_unit: "requests", quota_used: 0 };
  for (const [name, seed, meanwhile, kept, note, sent] of [
    ["an empty trial", "trial_ends_at=''", "", { trial_ends_at: "" }, "OCR_PAUSED_QUOTA", 0],
    ["a trial that expired during the save", `trial_ends_at='${future}'`, `trial_ends_at='${past}'`, { trial_ends_at: past }, "OCR_PAUSED_QUOTA", 0],
    ["a limit used up during the save", "", "free_quota_limit=2, free_quota_period='monthly', quota_unit='pages', quota_used=2", { free_quota_limit: 2, free_quota_period: "monthly", quota_unit: "pages", quota_used: 2 }, "OCR_PAUSED_QUOTA", 0],
    ["a future trial", `trial_ends_at='${future}'`, "", { trial_ends_at: future }, "provider", 1],
    ["no trial", "trial_ends_at=NULL", "", {}, "provider", 1],
    ["a zero limit", "free_quota_limit=0", "", { free_quota_limit: 0 }, "provider", 1],
  ] as const) {
    await check(`a settings save keeps ${name} and the next run obeys it`, setup + limited + (seed ? setProvider(seed) : ""), async (world) => {
      calls = 0;
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => {
        world.D.batch = batch;
        if (meanwhile) world.db.exec(setProvider(meanwhile));
        return batch(items);
      };
      const data = DashboardActionSchema.parse({ action: "update_ocr_provider_config", provider_key: "ocr_space", is_enabled: true, priority: 10 });
      assert.equal((await handleUpdateOcrProviderConfig(world.D, admin, data, env(world))).status, 200);
      assert.deepEqual(terms(world), { ...stored, ...kept });
      const result = await run(world);
      assert.equal(result.processed[0]?.note, note, JSON.stringify(result.processed));
      assert.deepEqual([calls, units(world), world.puts.length > 0, held(world)], [sent, sent, sent === 1, 0]);
      assert.deepEqual(terms(world), { ...stored, ...kept, quota_used: ("quota_used" in kept ? kept.quota_used : 0) + sent });
    });
  }
  await check("an application clock ahead of the database does not end a trial", setup + limited + setProvider("trial_ends_at='2097-01-01T00:00:00.000Z'"), async (world) => {
    const RealDate = Date;
    const ahead = RealDate.parse("2098-01-01T00:00:00.000Z");
    globalThis.Date = class extends RealDate {
      constructor(...args: any[]) { super(...((args.length ? args : [ahead]) as [any])); }
      static now() { return ahead; }
    } as any;
    try {
      const row = world.db.prepare("SELECT * FROM ocr_provider_configs WHERE provider_key='ocr_space'").get();
      assert.equal((await quota.prepareQuota(world.D, row)).allowed, true);
    } finally {
      globalThis.Date = RealDate;
    }
  });
  for (const field of ["free_quota_limit", "trial_ends_at"]) {
    await check(`a state read without ${field} charges nothing`, setup + limited, async (world) => {
      calls = 0;
      const prepare = world.D.prepare;
      world.D.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes("AS current FROM ocr_provider_configs")) return statement;
        return { bind: (...values: any[]) => ({ first: async () => ({ ...(await statement.bind(...values).first()), [field]: undefined }) }) };
      };
      nothingCharged(world, await run(world));
    });
  }
  for (const [name, change] of [
    ["its limit is raised", "free_quota_limit=50"],
    ["its limit is removed", "free_quota_limit=NULL"],
    ["a trial is added", "trial_ends_at='2097-01-01T00:00:00.000Z'"],
    ["its period name changes", "free_quota_period='monthly'"],
    ["its trial end is moved", "trial_ends_at='2096-01-01T00:00:00.000Z'"],
  ] as const) {
    await check(`nothing is sent when ${name} after the reservation`, setup + limited + (name === "its trial end is moved" ? setProvider("trial_ends_at='2097-01-01T00:00:00.000Z'") : ""), async (world) => {
      calls = 0;
      onReservation(world, async (commit) => { const result = await commit(); world.db.exec(setProvider(change)); return result; });
      assert.equal((await run(world)).processed[0]?.status, "unresolved");
      await heldForGood(world, [0, 1, 1, 0, 0, 0]);
    });
  }
  // One field of a real final read is replaced. What the reservation requires decides which may be empty.
  const replaced = (patch: Record<string, unknown>) => async (read: () => any) => ({ ...(await read()), ...patch });
  const trialRow = setProvider("trial_ends_at='2097-01-01T00:00:00.000Z'");
  const unlimitedRow = setProvider("free_quota_limit=NULL");
  for (const [name, seed, patch, options] of [
    ["the period time is null", "", { period_ms: null }, {}],
    ["the period time is missing", "", { period_ms: undefined }, {}],
    ["the period time is text", "", { period_ms: "100000" }, {}],
    ["the period time is text infinity", "", { period_ms: "Infinity" }, {}],
    ["the period time is infinite", "", { period_ms: Number.POSITIVE_INFINITY }, {}],
    ["the day time is null", "", { day_ms: null }, { dailyCap: 5 }],
    ["the day time is short", "", { day_ms: 100 }, { dailyCap: 5 }],
    ["the trial time is null", trialRow, { trial_ms: null }, {}],
    ["the trial time is short", trialRow, { trial_ms: 100 }, {}],
    ["the trial time is text", trialRow, { trial_ms: "100000" }, {}],
    ["an unlimited provider gets a period time", unlimitedRow, { period_ms: 100000 }, {}],
    ["an uncapped run gets a day time", "", { day_ms: 100000 }, {}],
    ["a provider without a trial gets a trial time", "", { trial_ms: 100000 }, {}],
    ["a time that does not apply is missing", "", { trial_ms: undefined }, {}],
  ] as const) {
    await check(`nothing is sent when ${name}`, setup + second + limited + seed, async (world) => {
      calls = 0;
      onProof(world, replaced(patch));
      const result = await run(world, good, options);
      assert.equal(result.processed[0]?.status, "unresolved", JSON.stringify(result.processed));
      await heldForGood(world, [0, 1, 1, 0, 0, 0]);
    });
  }
  for (const [name, value] of [["null", null], ["text", "Infinity"]] as const) {
    await check(`a ${name} period time on a late first proof still gives one call after the reset`, setup + other + limited, async (world) => {
      calls = 0;
      world.db.exec(setProvider(`quota_reset_at='${soon15()}'`));
      let first = true;
      onProof(world, async (read) => {
        const row = await read();
        if (!first) return row;
        first = false;
        await pause();
        return { ...row, period_ms: value };
      });
      await run(world);
      await run(world, good, { jobId: "o2" });
      assert.deepEqual([calls, units(world), used(world)], [1, 2, 1]);
    });
  }
  await check("a period that changed before the reservation stops the dispatch", setup + limited, async (world) => {
    calls = 0;
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => {
      if (items.some((item) => item.sql.includes("INSERT INTO ocr_provider_usage_events"))) world.db.exec("UPDATE ocr_provider_configs SET quota_reset_at='2099-01-01T00:00:00.000Z' WHERE provider_key='ocr_space'");
      return batch(items);
    };
    const result = await run(world);
    assert.deepEqual([calls, units(world), used(world), result.processed[0]?.note], [0, 0, 0, "OCR_PAUSED_QUOTA"], JSON.stringify(result.processed));
  });
  await check("short text is a completed call: counted, not held", setup, async (world) => {
    calls = 0;
    const result = await run(world, () => Response.json({ ParsedResults: [{ ParsedText: "x" }] }));
    assert.equal(result.processed[0]?.status, "needs_review", JSON.stringify(result.processed));
    assert.deepEqual([units(world), used(world)], [1, 1]);
  });
  await check("an unreadable credential never dispatches and counts nothing", setup + "UPDATE ocr_provider_configs SET api_key='enc:v1:broken' WHERE provider_key='ocr_space';", async (world) => {
    calls = 0;
    const result = await run(world);
    assert.equal(result.processed[0]?.status, "failed", JSON.stringify(result.processed));
    assert.deepEqual([calls, units(world), used(world), jobRow(world).status], [0, 0, 0, "failed"]);
  });
  await check("capacity spent before the reservation stops the dispatch", setup + "UPDATE ocr_provider_configs SET free_quota_limit=5, quota_used=4, free_quota_period='account_specific' WHERE provider_key='ocr_space';", async (world) => {
    calls = 0;
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => {
      if (items.some((item) => item.sql.includes("INSERT INTO ocr_provider_usage_events"))) world.db.exec("UPDATE ocr_provider_configs SET quota_used=5 WHERE provider_key='ocr_space'");
      return batch(items);
    };
    const result = await run(world);
    assert.deepEqual([calls, units(world), used(world)], [0, 0, 5]);
    assert.equal(result.processed[0]?.note, "OCR_PAUSED_QUOTA", JSON.stringify(result.processed));
  });
  for (const applied of [true, false]) {
    await check(`an ${applied ? "applied" : "unapplied"} reservation with a lost reply ${applied ? "dispatches once" : "never dispatches"}`, setup, async (world) => {
      calls = 0;
      const batch = world.D.batch;
      world.D.batch = async (items: any[]) => {
        if (!items.some((item) => item.sql.includes("INSERT INTO ocr_provider_usage_events"))) return batch(items);
        if (applied) await batch(items);
        return [];
      };
      const result = await run(world);
      assert.deepEqual([result.processed[0]?.status, calls, units(world)], applied ? ["succeeded", 1, 1] : ["unresolved", 0, 0]);
    });
  }
  await check("a job reclaimed before the reservation is not dispatched", setup, async (world) => {
    calls = 0;
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => {
      if (items.some((item) => item.sql.includes("INSERT INTO ocr_provider_usage_events"))) world.db.exec("UPDATE ocr_jobs SET started_at='2026-01-01T00:00:00.000Z'");
      return batch(items);
    };
    const result = await run(world);
    assert.deepEqual([result.processed[0]?.note, calls, units(world)], ["OCR_CLAIM_LOST", 0, 0]);
  });
  await check("a run that stopped before any dispatch is still recovered when stale", setup + "UPDATE ocr_jobs SET status='running', started_at=datetime('now','-16 minutes');", async (world) => {
    calls = 0;
    assert.equal((await run(world)).processed[0]?.status, "succeeded");
    assert.equal(calls, 1);
  });
  await check("marking no text refuses a job that changed after it was read", setup + "UPDATE ocr_jobs SET status='failed';", async (world) => {
    const batch = world.D.batch;
    world.D.batch = async (items: any[]) => { world.db.exec("UPDATE ocr_jobs SET status='succeeded'"); return batch(items); };
    const response = await handleMarkOcrJobNoText(world.D, admin, { job_id: "o" });
    assert.equal(response.status, 409);
    assert.equal(jobRow(world).status, "succeeded");
    assert.equal(world.n("audit_events WHERE action='dashboard.ocr_jobs.no_text'"), 0);
  });
  await check("the worker stops scheduling when only held jobs remain and reports durable usage", setup, async (world) => {
    calls = 0;
    world.db.exec("INSERT INTO ocr_batch_runs(id,status,target_count,assigned_count) VALUES('b','running',1,1); UPDATE ocr_jobs SET batch_id='b'");
    const offline = globalThis.fetch;
    globalThis.fetch = (async (address: any) => {
      if (String(address) === image) return new Response(PNG, { headers: { "content-type": "image/png" } });
      calls += 1;
      throw new Error("socket closed");
    }) as typeof fetch;
    const post = async () => (await (await ocrWorker.onRequestPost({
      request: new Request("https://local.invalid/ocr-worker", { method: "POST", headers: { Authorization: "Bearer dummy-secret" }, body: JSON.stringify({ batch_id: "b" }) }),
      env: { ...env(world), franchise_db: world.D, OCR_SECRET: "dummy-secret" },
    })).json() as any).summary;
    try {
      const first = await post();
      assert.deepEqual([first.processed_count, first.unresolved_count, first.used_today, first.next_trigger], [1, 1, 1, null]);
      assert.deepEqual([first.batch.held_count, first.batch.only_held], [1, true]);
      const again = await post();
      assert.deepEqual([again.processed_count, again.used_today, again.next_trigger, calls], [0, 1, null, 1]);
    } finally {
      globalThis.fetch = offline;
    }
  });

  // What is certified is what was bound, on inline and object-backed saves.
  const inline = (world: World, options: any = {}) => runOcrJobs(world.D, { OCR_KEY: rootSecret }, { id: "w" }, {
    jobId: "o",
    ...options,
    fetchImpl: async (address: string) => (address === image ? new Response(PNG, { headers: { "content-type": "image/png" } }) : good()),
  });
  const oldRow = "INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,extraction_status,source_text) VALUES('k','page','a','ocr','extracted','old');";
  const ignore = (table: string, when = "INSERT") => `CREATE TEMP TRIGGER omit BEFORE ${when} ON ${table} BEGIN SELECT RAISE(IGNORE); END;`;
  const nothingSaved = (world: World, result: any) => {
    assert.notEqual(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
    assert.equal(world.n("ocr_jobs WHERE status='succeeded'"), 0);
    assert.equal(world.n("audit_events WHERE action='dashboard.ocr_jobs.succeeded'"), 0);
  };
  for (const [kind, save] of [["inline", inline], ["object-backed", (world: World) => run(world)]] as const) {
    await check(`an ignored ${kind} knowledge insert commits nothing`, setup + ignore("franchise_asset_knowledge"), async (world) => {
      nothingSaved(world, await save(world));
      assert.deepEqual([world.n("franchise_asset_knowledge"), world.n("ocr_content_cache")], [0, 0]);
    });
    await check(`an ignored ${kind} replacement keeps the old text`, setup + oldRow + ignore("franchise_asset_knowledge"), async (world) => {
      nothingSaved(world, await save(world));
      assert.deepEqual([world.n("franchise_asset_knowledge WHERE source_text='old'"), world.n("ocr_content_cache")], [1, 0]);
    });
    await check(`an ignored ${kind} cache insert commits nothing`, setup + oldRow + ignore("ocr_content_cache"), async (world) => {
      nothingSaved(world, await save(world));
      assert.deepEqual([world.n("franchise_asset_knowledge WHERE source_text='old'"), world.n("ocr_content_cache")], [1, 0]);
    });
    await check(`an ignored ${kind} cache touch commits nothing`, setup + cachedRow + oldRow + ignore("ocr_content_cache", "UPDATE"), async (world) => {
      nothingSaved(world, await save(world));
      assert.equal(world.n("franchise_asset_knowledge WHERE source_text='old'"), 1);
    });
    await check(`a ${kind} cache row changed before the save commits nothing`, setup + cachedRow + oldRow, async (world) => {
      world.D.hooks.beforeBatch = (items: any[]) => {
        if (items.some((item: any) => item.sql.includes("SET last_used_at"))) world.db.exec("UPDATE ocr_content_cache SET provider_key='p', text='Different text under the same image hash, long enough.'");
      };
      nothingSaved(world, await save(world));
      assert.equal(world.n("franchise_asset_knowledge WHERE source_text='old'"), 1);
    });
    for (const applied of [true, false]) {
      await check(`a lost reply on an ${applied ? "applied" : "unapplied"} ${kind} save is ${applied ? "proven" : "not certified"}`, setup + oldRow, async (world) => {
        const batch = world.D.batch;
        world.D.batch = async (items: any[]) => {
          if (!commits(items)) return batch(items);
          if (applied) await batch(items);
          return [];
        };
        const result = await save(world);
        assert.equal(result.processed[0]?.status, applied ? "succeeded" : "unresolved", JSON.stringify(result.processed));
        assert.equal(world.n("franchise_asset_knowledge WHERE source_text='old'"), applied ? 0 : 1);
      });
    }
  }

  // With identical values already stored, the exact-value proof passes; only the changed-row guard sees the skip.
  await check("an ignored rewrite of identical inline text is not certified", setup, async (world) => {
    for (let i = 0; i < 2; i += 1) {
      assert.equal((await inline(world)).processed[0]?.status, "succeeded");
      world.db.exec("UPDATE ocr_jobs SET status='pending'");
    }
    world.db.exec(ignore("franchise_asset_knowledge"));
    const result = await inline(world);
    assert.notEqual(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
    assert.equal(world.n("ocr_jobs WHERE status='succeeded'"), 0);
  });

  // Every write to a job is fenced by this run's claim: after another run takes the job over, none of them lands.
  const takenOver = "2026-01-01T00:00:00.000Z";
  const takeOver = (world: World) => world.db.prepare("UPDATE ocr_jobs SET started_at=? WHERE id='o'").run(takenOver);
  const untouched = (world: World, result: any) => {
    assert.notEqual(result.processed[0]?.status, "succeeded", JSON.stringify(result.processed));
    assert.deepEqual([jobRow(world).status, jobRow(world).started_at], ["running", takenOver]);
    assert.deepEqual([world.n("franchise_asset_knowledge"), world.n("ocr_content_cache WHERE content_hash IS NOT NULL AND source_url IS NOT NULL")], [0, 0]);
    assert.equal(world.n("audit_events WHERE action LIKE 'dashboard.ocr_jobs.%'"), 0);
  };
  for (const [name, provider, puts] of [
    ["during a successful call", good, 0],
    ["during a refused call", () => Response.json({ message: "no" }, { status: 401 }), 0],
    ["during a short answer", () => Response.json({ ParsedResults: [{ ParsedText: "x" }] }), 0],
  ] as const) {
    await check(`a claim taken over ${name} writes nothing more`, setup, (world) => refusing(async () => {
      const result = await run(world, () => { takeOver(world); return provider(); });
      untouched(world, result);
      assert.equal(world.puts.length, puts);
    }));
  }
  await check("a claim taken over during a put is not saved", setup, async (world) => {
    untouched(world, await run(world, good, {}, (key, body) => { takeOver(world); return { key, size: size(body) }; }));
  });
  for (const [name, seed] of [["a provider result", setup], ["a cache hit", setup + cachedRow]] as const) {
    await check(`a claim taken over before the save of ${name} commits nothing`, seed, async (world) => {
      world.D.hooks.beforeBatch = (items: any[]) => { if (commits(items)) takeOver(world); };
      const result = await run(world);
      assert.notEqual(result.processed[0]?.status, "succeeded");
      assert.deepEqual([jobRow(world).status, jobRow(world).started_at], ["running", takenOver]);
      assert.equal(world.n("franchise_asset_knowledge"), 0);
    });
  }
  await check("releasing unprocessed jobs leaves a job another run holds", setup + "UPDATE ocr_jobs SET status='running', started_at='2026-01-01T00:00:00.000Z';", async (world) => {
    await releaseUnprocessedJobs(world.D, [{ id: "o", claimStartedAt: "2025-01-01T00:00:00.000Z" }], "released");
    assert.equal(jobRow(world).status, "running");
    await releaseUnprocessedJobs(world.D, [{ id: "o", claimStartedAt: takenOver }], "released");
    assert.equal(jobRow(world).status, "pending");
  });

  await check("a stalled upload put ends the request and links nothing later", "", async (world) => {
    if (writesModule.writeLimits) writesModule.writeLimits.budgetMs = 250;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const form = new FormData();
    form.set("franchise_id", "a");
    form.set("asset_type", "logo");
    form.set("file", new File([PNG], "r.png", { type: "image/png" }));
    const running = upload.onRequestPost({
      request: new Request("https://local.invalid/profile-upload", { method: "POST", body: form }),
      env: {
        franchise_db: world.D,
        FRANCHISE_ASSETS_PUBLIC_BASE_URL: "https://static.invalid",
        FRANCHISE_ASSETS: { put: async (key: string) => { await held; return { key, size: PNG.length }; } },
      },
    });
    const response: any = await Promise.race([running, new Promise((resolve) => setTimeout(() => resolve(null), 1000))]);
    release();
    await running;
    await tick();
    assert.ok(response, "the request has no deadline");
    assert.ok(response.status >= 500);
    assert.equal(world.n("franchise_assets"), 0);
    assert.equal(world.n(WRITING), 1);
  });
  await check("a stalled text put ends the save", DOC, async (world) => {
    if (writesModule.writeLimits) writesModule.writeLimits.budgetMs = 250;
    const saving = statements(world, "text", {}, world.env(() => new Promise(() => {})));
    const outcome = await Promise.race([saving.then(() => "built", () => "refused"), new Promise((resolve) => setTimeout(() => resolve("still running"), 1000))]);
    assert.equal(outcome, "refused");
    assert.equal(world.n(WRITING), 1);
  });
}

// Two spellings that name the same object as unique/doc.pdf.
const ALIASES = ["https://static.invalid/unique/%64oc.pdf", "https://static.invalid/unique/old/../doc.pdf"];
const quote = (value: string) => `'${value}'`;
const SOURCES: [string, (url: string) => string][] = [
  ["asset public URL", (url) => `INSERT INTO franchise_assets(id,franchise_id,asset_type,public_url) VALUES ('x','z','logo',${quote(url)});`],
  ["asset legacy URL", (url) => `INSERT INTO franchise_assets(id,franchise_id,asset_type,legacy_url) VALUES ('x','z','logo',${quote(url)});`],
  ["cache source URL", (url) => `INSERT INTO ocr_content_cache(content_hash,source_url,text,provider_key) VALUES('other',${quote(url)},'t','p');`],
  ["job source URL", (url) => OTHER + `INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url) VALUES('oz','two','z','pending',${quote(url)});`],
  ...["logo_url", "cover_url", "video_url", "proposal_url"].map(
    (column) => [`listing ${column}`, (url: string) => `UPDATE franchises SET ${column}=${quote(url)} WHERE id='z';`] as [string, (url: string) => string],
  ),
  ["listing gallery JSON", (url) => `UPDATE franchises SET gallery_urls=${quote(JSON.stringify([url]))} WHERE id='z';`],
  ["listing gallery JSON with escaped slashes", (url) => `UPDATE franchises SET gallery_urls=${quote(JSON.stringify([url]).replace(/\//g, "\\/"))} WHERE id='z';`],
  ["edit old value", (url) => `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,old_value) VALUES('e','z','w','json_diff',${quote(JSON.stringify({ logo_url: url }))});`],
  ["edit new value", (url) => `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES('e','z','w','json_diff',${quote(JSON.stringify({ logo_url: url }))});`],
  ["rebuild metadata", (url) => `INSERT INTO site_rebuild_requests(id,site_id,reason,metadata) VALUES('r','site_franchisee_id','x',${quote(JSON.stringify({ url }))});`],
];
const JOB = "INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason,user_id) VALUES('j','franchise-assets','unique/doc.pdf','erasure:v1:ready','u');";
const held = (world: World) => world.n("asset_cleanup_outbox WHERE reason='erasure:v1:held'");

async function aliases() {
  for (const [source, seed] of SOURCES) {
    for (const [index, url] of ALIASES.entries()) {
      const label = `${source}, ${index ? "dot segments" : "an escape"}`;
      await check(`deletion keeps an object named by ${label}`, DOC + seed(url), async (world) => {
        assert.equal(await world.erase(), 200);
        await world.drain();
        assert.deepEqual(world.removed, []);
      });
      await check(`the drain holds an object named later by ${label}`, JOB, async (world) => {
        world.db.exec(seed(url));
        await world.drain();
        assert.deepEqual(world.removed, []);
        assert.equal(held(world), 1);
      });
    }
  }
  for (const [name, url] of [["double encoding", "https://static.invalid/a/%2564oc.pdf"], ["a broken escape", "https://static.invalid/a/%zz.pdf"], ["an encoded dot segment", "https://static.invalid/a/x%2F..%2Fb.pdf"]]) {
    await check(`${name}: deletion defers unchanged`, DOC + `UPDATE franchises SET logo_url='${url}' WHERE id='z';`, async (world) => {
      const before = snapshot(world.db);
      assert.equal(await world.erase(), 409);
      assert.equal(snapshot(world.db), before);
    });
    await check(`${name}: the drain holds`, JOB + `UPDATE franchises SET logo_url='${url}' WHERE id='z';`, async (world) => {
      await world.drain();
      assert.deepEqual(world.removed, []);
      assert.equal(held(world), 1);
    });
  }
  await check("unrelated escapes and prose do not block", DOC + JOB.replace("'j'", "'k'").replace("unique/doc.pdf", "old/gone.pdf") +
    `UPDATE franchises SET logo_url='https://static.invalid/a/%64.png', gallery_urls='["https:\\/\\/static.invalid\\/b.png"]' WHERE id='z';
     INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES('e','z','w','json_diff','{"short_desc":"untung 50%/bulan"}');`, async (world) => {
    assert.equal(await world.erase(), 200);
    await world.drain();
    assert.deepEqual(world.removed.sort(), ["old/gone.pdf", "unique/doc.pdf"]);
  });
  for (const [index, url] of ALIASES.entries()) {
    await check(`an alias with ${index ? "dot segments" : "an escape"} that arrives after the claim holds the job`, JOB, async (world) => {
      const D = {
        prepare(sql: string) {
          const statement = world.D.prepare(sql);
          if (sql.includes("attempts = attempts + 1")) {
            const bind = statement.bind;
            statement.bind = (...values: any[]) => {
              const bound = bind(...values);
              const run = bound.run;
              bound.run = async () => {
                const result = await run();
                world.db.exec(`UPDATE franchises SET logo_url='${url}' WHERE id='z'`);
                return result;
              };
              return bound;
            };
          }
          return statement;
        },
      };
      await drainAssetCleanup(D, { delete: async (key: string) => void world.removed.push(key) }, 50);
      assert.deepEqual(world.removed, []);
      assert.equal(held(world), 1);
    });
  }
  const PROSE = `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value)
    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<600)
    SELECT 'p'||i,'z','w','json_diff','{"support_system":"Pelatihan dan/atau untung 50%/bulan ./. no '||i||'","website_url":"https://brand.invalid/"}' FROM c;`;
  await check("long edit history with percent and slash in prose does not block", DOC + PROSE, async (world) => {
    assert.equal(await world.erase(), 200);
    await world.drain();
    assert.deepEqual(world.removed, ["unique/doc.pdf"]);
  });
  for (const [name, value] of [
    ["escaped slashes and no alias", `["https:\\/\\/static.invalid\\/unique\\/doc.pdf"]`],
    ["a relative aliased path", `["unique/%64oc.pdf"]`],
  ]) {
    await check(`deletion keeps an object named with ${name}`, DOC + `UPDATE franchises SET gallery_urls='${value}' WHERE id='z';`, async (world) => {
      assert.equal(await world.erase(), 200);
      await world.drain();
      assert.deepEqual(world.removed, []);
    });
  }
  await check("an alias added before the deletion commits refuses it", DOC, async (world) => {
    let after = "";
    world.D.hooks.beforeBatch = () => {
      if (after) return;
      world.db.exec(`UPDATE franchises SET logo_url='${ALIASES[0]}' WHERE id='z'`);
      after = snapshot(world.db);
    };
    assert.equal(await world.erase(), 409);
    assert.ok(after);
    assert.equal(snapshot(world.db), after);
  });
  const MANY = `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value)
    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<600)
    SELECT 'e'||i,'z','w','json_diff','{"logo_url":"https://static.invalid/x/%20'||i||'.png"}' FROM c;`;
  await check("too many values to classify: deletion defers unchanged", DOC + MANY, async (world) => {
    const before = snapshot(world.db);
    assert.equal(await world.erase(), 409);
    assert.equal(snapshot(world.db), before);
  });
  await check("too many values to classify: the drain holds", JOB + MANY, async (world) => {
    await world.drain();
    assert.deepEqual(world.removed, []);
    assert.equal(held(world), 1);
  });
}

async function writers() {
  const PUBLISHED = "INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES('pz','z','site_franchisee_id','zeta','published');";
  const staff = { id: "w", roles: [{ role: "staff", scope_type: "network", scope_id: "network" }] };
  for (const [name, seed, changes] of [
    ["a pending suggestion", PUBLISHED, { logo_url: ALIASES[0] }],
    ["a suggestion whose old snapshot names it", PUBLISHED + `UPDATE franchises SET logo_url='${ALIASES[1]}' WHERE id='z';`, { logo_url: "https://static.invalid/new.png" }],
  ] as const) {
    await check(`${name} of a queued object is refused`, JOB + seed, async (world) => {
      const response = await handleSuggestEdit(world.D, staff, { franchise_id: "z", changes, reason: "test" });
      assert.equal(response.status, 409);
      assert.equal(world.n("listing_edit_suggestions"), 0);
    });
  }
  for (const [name, changes, previous] of [
    ["new value", { logo_url: ALIASES[0] }, { logo_url: null }],
    ["old snapshot", { logo_url: "https://static.invalid/new.png" }, { logo_url: ALIASES[1] }],
  ] as const) {
    await check(`an owner review whose ${name} names a queued object is refused`, JOB, async (world) => {
      const review = await queueOwnerReview(world.D, testActor(), "a", changes, previous, "json_diff");
      assert.equal(review.pending, false);
      assert.equal(world.n("listing_edit_suggestions"), 0);
    });
  }
  await check("a direct owner update naming a queued object is refused", JOB, async (world) => {
    assert.equal((await updateOwnedListing(world.D, testActor(), { franchise_id: "a", logo_url: ALIASES[0] })).status, 409);
    assert.equal(world.n("franchises WHERE logo_url IS NOT NULL"), 0);
  });
  const admin = { id: "w", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
  const PROPOSAL = `INSERT INTO franchise_assets(id,franchise_id,asset_type,public_url,mime_type,status) VALUES ('img','a','proposal','${ALIASES[0]}','image/png','active');`;
  await check("an OCR batch is not queued for a queued object", JOB + PROPOSAL +
    "INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('ocr_space','s'); UPDATE ocr_provider_configs SET is_enabled=1, api_key='dummy-key', health_status='ready', cooldown_until=NULL WHERE provider_key='ocr_space';", async (world) => {
    const outcome = await handleStartOcrBatchRun(world.D, admin, {}, { OCR_KEY: "dummy-root" }).then(async (r: any) => r.text(), (e: any) => "threw " + e.message);
    assert.match(outcome, /CHECK constraint/);
    assert.equal(world.n("ocr_jobs"), 0);
  });
  await check("an OCR review bundle whose evidence names a queued object is refused", JOB + PROPOSAL +
    `INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,extraction_status,structured_data) VALUES('kb','img','a','ocr','extracted','{"outlet_type":"kios"}');`, async (world) => {
    await assert.rejects(() => handleCreateOcrEnrichmentSuggestion(world.D, admin, { franchise_id: "a" }), /CHECK constraint/);
    assert.equal(world.n("listing_edit_suggestions"), 0);
  });
  await check("ordinary values and prose are still accepted", JOB, async (world) => {
    await world.D.batch(unreservedObjectStatements(world.D, ["https://static.invalid/a.png", "untung 50%/bulan", "images/%64.png"]));
    const review = await queueOwnerReview(world.D, testActor(), "a", { short_desc: "untung 50%/bulan" }, { short_desc: null }, "json_diff");
    assert.equal(review.pending, true);
  });
}

async function drainProof() {
  const jobs = "INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES('j1','franchise-assets','o/1','erasure:v1:ready'),('j2','franchise-assets','o/2','erasure:v1:ready');" +
    "UPDATE franchises SET logo_url='https://static.invalid/a/%64.png' WHERE id='z';";
  const isDecision = (sql: string) => sql.includes("cand AS MATERIALIZED");
  const claims = (rows: any[]) => rows.filter((row) => row.id !== null);
  const values = (rows: any[]) => rows.filter((row) => row.id === null);
  const mutations: [string, (rows: any[]) => any[]][] = [
    ["a missing claim row", (rows) => [...claims(rows).slice(1), ...values(rows)]],
    ["a missing value row", (rows) => claims(rows)],
    ["an extra value row", (rows) => [...rows, ...values(rows)]],
    ["a duplicate claim row", (rows) => [...rows, claims(rows)[0]]],
    ["a flag of 2", (rows) => rows.map((row) => (row.id === "j1" ? { ...row, referenced: 2 } : row))],
    ["a text flag", (rows) => rows.map((row) => (row.id === "j1" ? { ...row, referenced: "0" } : row))],
    ["no flag", (rows) => rows.map((row) => (row.id === "j1" ? { ...row, referenced: undefined } : row))],
    ["no value count", (rows) => rows.map((row) => (row.id === "j1" ? { ...row, odd_count: null } : row))],
    ["an unreadable value row", (rows) => rows.map((row) => (row.id === null ? { ...row, odd: "[" } : row))],
  ];
  const adapters: [string, (world: World, mutate: (rows: any[]) => any[], seen: string[]) => Promise<number>][] = [
    ["binding", async (world, mutate, seen) => {
      let sends = 0;
      const D = {
        prepare(sql: string) {
          const statement = world.D.prepare(sql);
          if (isDecision(sql)) {
            seen.push(sql);
            const all = statement.all;
            statement.all = async () => ({ success: true, results: mutate((await all()).results) });
          }
          return statement;
        },
      };
      await drainAssetCleanup(D, { delete: async () => void sends++ }, 50);
      return sends;
    }],
    ["scheduled", async (world, mutate, seen) => {
      const { drainOnce } = await import("./asset-cleanup-drain.mjs" as string);
      let sends = 0;
      await drainOnce({ account: "a", database: "d", token: "t", limit: 50 }, async (_url: string, init: any) => {
        if (init.method === "DELETE") {
          sends += 1;
          return Response.json({ success: true, errors: [] });
        }
        const { sql, params } = JSON.parse(init.body);
        const reading = /^\s*(SELECT|WITH)\b/.test(sql);
        let results: any[] = reading ? world.db.prepare(sql).all(...params) : [];
        if (isDecision(sql)) {
          seen.push(sql);
          results = mutate(results);
        }
        const changes = reading ? 0 : Number(world.db.prepare(sql).run(...params).changes);
        return Response.json({ success: true, result: [{ success: true, results, meta: { changes } }] });
      });
      return sends;
    }],
  ];
  for (const [adapter, drain] of adapters) {
    await check(`${adapter}: a complete decision sends both`, jobs, async (world) => {
      assert.equal(await drain(world, (rows) => rows, []), 2);
    });
    for (const [name, mutate] of mutations) {
      await check(`${adapter}: ${name} sends nothing and holds`, jobs, async (world) => {
        assert.equal(await drain(world, mutate, []), 0);
        assert.equal(held(world), 2);
      });
    }
    // Two jobs: one object really is named through an encoded address, beside an unrelated encoded address.
    const named = "INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES('j1','franchise-assets','unique/doc.pdf','erasure:v1:ready'),('j2','franchise-assets','o/2','erasure:v1:ready');" +
      "UPDATE franchises SET proposal_url='https://static.invalid/unique/%64oc.pdf' WHERE id='z'; UPDATE franchises SET logo_url='https://static.invalid/other/%64og.png' WHERE id='a';";
    const onValues = (change: (match: any, other: any) => any) => (rows: any[]) => {
      const match = rows.find((row) => row.id === null && row.odd.includes("unique/"));
      const other = rows.find((row) => row.id === null && row.odd.includes("other/"));
      assert.ok(match && other);
      change(match, other);
      return rows;
    };
    const tuple = (row: any, change: (columns: any[]) => any) => {
      const columns = JSON.parse(row.odd);
      row.odd = JSON.stringify(change(columns) ?? columns);
    };
    const damaged: [string, (rows: any[]) => any[]][] = [
      ["a value cut to source and row", onValues((match) => tuple(match, (c) => c.slice(0, 2)))],
      ["a value missing its last column", onValues((match) => tuple(match, (c) => c.slice(0, -1)))],
      ["a value with an extra column", onValues((match) => tuple(match, (c) => [...c, null]))],
      ["one value returned twice", onValues((match, other) => { match.odd = other.odd; })],
      ["two values for one record", onValues((match, other) => tuple(match, (c) => [...JSON.parse(other.odd).slice(0, 2), ...c.slice(2)]))],
      ["a text row ID", onValues((match) => tuple(match, (c) => { c[1] = String(c[1]); }))],
      ["a fractional row ID", onValues((match) => tuple(match, (c) => { c[1] = 1.5; }))],
      ["a number as a column", onValues((match) => tuple(match, (c) => { c[2] = 7; }))],
      ["an unknown source", onValues((match) => tuple(match, (c) => { c[0] = "other"; }))],
      ["a value row that also names a claim", onValues((match) => { match.r2_key = "o/2"; })],
      ["a value row without its empty fields", (rows) => rows.map((row) => (row.id === null ? { id: null, odd: row.odd } : row))],
      ["a claim row that also carries a value", (rows) => rows.map((row) => (row.id === "j1" ? { ...row, odd: "[]" } : row))],
      ["a claim row without the value field", (rows) => rows.map((row) => { if (row.id === null) return row; const { odd, ...rest } = row; return rest; })],
      ["an unknown extra field", (rows) => rows.map((row) => ({ ...row, extra: null }))],
      ["a count above the limit", (rows) => rows.map((row) => (row.id === null ? row : { ...row, odd_count: 101 }))],
    ];
    await check(`${adapter}: the intact decision keeps the named object and sends the other`, named, async (world) => {
      assert.equal(await drain(world, (rows) => rows, []), 1);
      assert.equal(held(world), 1);
    });
    for (const [name, mutate] of damaged) {
      await check(`${adapter}: ${name} removes nothing and holds`, named, async (world) => {
        assert.equal(await drain(world, mutate, []), 0);
        assert.equal(held(world), 2);
        assert.equal(await drain(world, (rows) => rows, []), 0, "a held job was sent again");
      });
    }
    const scans: number[] = [];
    for (const pageSize of [1, 3, 50]) {
      const many = Array.from({ length: pageSize }, (_, i) => `INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES('j${i}','franchise-assets','o/${i}','erasure:v1:ready');`).join("");
      await check(`${adapter}: one decision query for ${pageSize} jobs`, many, async (world) => {
        const seen: string[] = [];
        assert.equal(await drain(world, (rows) => rows, seen), pageSize);
        assert.equal(seen.length, 1);
        const plan = world.db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array((seen[0].match(/\?/g) || []).length).fill("[]"));
        scans.push(plan.filter((row: any) => row.detail.startsWith("SCAN t")).length);
        if (adapter === "binding" && pageSize === 50) console.log(plan.map((row: any) => `   ${row.detail}`).join("\n"));
      });
    }
    await check(`${adapter}: table scans do not grow with the page`, "", async () => {
      assert.ok(scans.length === 3 && new Set(scans).size === 1 && scans[0] <= 8, JSON.stringify(scans));
    });
  }
}

async function main() {
  await handoff();
  await acknowledgements();
  await ocrRunner();
  await aliases();
  await writers();
  await drainProof();
  tally.done();
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
