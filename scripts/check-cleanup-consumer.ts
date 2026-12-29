// B04 — one cleanup consumer: it sends only versioned ready work, once, after proving nothing refers to the object,
// and counts a deletion only on an unambiguous success that it could record. Real SQLite, fake transports.
import { counter, d1, makeDb, snapshot } from "./_review-fixture";

const { drainAssetCleanup } = require("../functions/_account-erasure.js");
const { check, done } = counter();
const KEY = "unique/sample-secret-name.png";
let drainOnce: any;

function seed(reason = "erasure:v1:ready", extra = "") {
  const db = makeDb();
  db.prepare("INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES ('job','franchise-assets',?,?)").run(KEY, reason);
  if (extra) db.exec(extra);
  return db;
}

const job = (db: any, id = "job") => db.prepare("SELECT status,reason,attempts FROM asset_cleanup_outbox WHERE id=?").get(id) as any;

type World = {
  sends: number;
  logs: string[];
  storage: () => Promise<Response> | Response;
  afterWrite?: (sql: string) => void;
  write?: (sql: string, changes: number) => number;
  envelope?: (body: any) => any;
};

const ok = () => Response.json({ success: true, errors: [], messages: [], result: {} });

function world(options: Partial<World> = {}): World {
  return { sends: 0, logs: [], storage: ok, ...options };
}

function transport(db: any, state: World) {
  return async (_url: string, init: any) => {
    if (init.method === "DELETE") {
      state.sends += 1;
      return state.storage();
    }
    const { sql, params } = JSON.parse(init.body);
    let results: any[] = [];
    let changes = 0;
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) results = db.prepare(sql).all(...params);
    else {
      changes = Number(db.prepare(sql).run(...params).changes);
      state.afterWrite?.(sql);
      if (state.write) changes = state.write(sql, changes);
    }
    const body = { success: true, errors: [], result: [{ success: true, results, meta: { changes } }] };
    return Response.json(state.envelope ? state.envelope(body) : body);
  };
}

async function run(db: any, state: World, limit = 10) {
  try {
    const summary = await drainOnce(
      { account: "fake", database: "fake", token: "dummy-token", limit, timeoutMs: 60 },
      transport(db, state),
      (line: string) => state.logs.push(line),
    );
    return { summary, error: null as any };
  } catch (error: any) {
    state.logs.push(String(error?.message));
    return { summary: null as any, error };
  }
}

/** A run that never returns counts as a failure instead of hanging the check. */
const within = <T>(ms: number, work: Promise<T>): Promise<T | "stalled"> =>
  Promise.race([work, new Promise<"stalled">((resolve) => setTimeout(() => resolve("stalled"), ms))]);

async function main() {
  drainOnce = (await import("./asset-cleanup-drain.mjs" as string)).drainOnce;

  {
    const db = seed();
    const state = world();
    const first = await run(db, state);
    check("clean job is sent once and recorded", state.sends === 1 && job(db).status === "done" && first.summary?.deleted === 1);
    const again = await run(db, state);
    check("clean repeat sends nothing and reports nothing open", state.sends === 1 && again.summary?.attempted === 0 && again.summary?.failed === 0 && again.summary?.unresolved === 0);
  }

  const uncertain: Array<[string, () => Promise<Response> | Response]> = [
    ["mixed success and error", () => Response.json({ success: true, errors: [{ code: 1 }] })],
    ["absence code", () => Response.json({ success: false, errors: [{ code: 10007 }] })],
    ["ambiguous 429", () => Response.json({ success: false, errors: [] }, { status: 429 })],
    ["bare 404", () => new Response(null, { status: 404 })],
    ["lost reply", () => Promise.reject(new Error("private-marker network"))],
  ];
  for (const [name, storage] of uncertain) {
    const db = seed();
    const state = world({ storage });
    const first = await run(db, state);
    const second = await run(db, state);
    check(
      `${name} is held, never resent, never counted`,
      state.sends === 1 && job(db).status !== "done" && job(db).reason === "erasure:v1:held" && first.summary?.deleted === 0,
      `sends=${state.sends} ${JSON.stringify(job(db))}`,
    );
    check(`${name} stays reported as unresolved`, second.summary?.unresolved === 1, JSON.stringify(second.summary));
    check(`${name} logs no key or provider text`, !state.logs.join(" ").includes("sample-secret-name") && !state.logs.join(" ").includes("private-marker"));
  }

  {
    const db = seed();
    const state = world({ storage: () => new Promise<Response>(() => {}) });
    const result = await within(3000, run(db, state));
    check("stalled storage ends the attempt and holds it", result !== "stalled" && job(db).reason === "erasure:v1:held" && job(db).status !== "done");
  }

  {
    const db = seed("account_erasure");
    const state = world();
    const result = await run(db, state);
    check("unversioned legacy job is not dispatched", state.sends === 0 && job(db).status !== "done" && result.summary?.unresolved === 1, `sends=${state.sends}`);
  }

  {
    const db = seed();
    const state = world({ write: (sql, changes) => (sql.includes("status = 'done'") ? 0 : changes) });
    const result = await run(db, state);
    check("zero-change acknowledgement is not counted", result.summary?.deleted === 0 && (result.summary?.failed ?? 0) === 1, JSON.stringify(result.summary));
  }

  const references: Array<[string, string]> = [
    ["listing logo URL", `INSERT INTO franchises(id,brand_name,slug,logo_url) VALUES ('f','F','f','https://local.invalid/${KEY}')`],
    ["asset under the binding name", `INSERT INTO franchises(id,brand_name,slug) VALUES ('f','F','f'); INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('a','f','logo','FRANCHISE_ASSETS','${KEY}')`],
    ["cached text", `INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES ('p','P'); INSERT INTO ocr_content_cache(content_hash,text,provider_key,text_r2_bucket,text_r2_key) VALUES ('h','t','p','franchise-assets','${KEY}')`],
  ];
  for (const [name, sql] of references) {
    for (const when of ["before", "late"]) {
      const db = seed();
      const state = world();
      let added = false;
      const add = () => {
        if (added) return;
        added = true;
        db.exec(sql);
      };
      if (when === "before") add();
      else state.afterWrite = (statement) => { if (statement.includes("'erasure:v1:claimed'") && statement.includes("attempts = attempts + 1")) add(); };
      let failure = "";
      const result = await run(db, state).catch((error) => { failure = String(error); return null; });
      check(`${when} reference (${name}) stops the send`, added && state.sends === 0 && job(db).status !== "done" && job(db).reason === "erasure:v1:held", `sends=${state.sends} ${failure || result?.error?.message || ""}`);
    }
  }

  {
    const db = seed();
    const state = world({ storage: async () => { await new Promise((resolve) => setTimeout(resolve, 10)); return ok(); } });
    const [first, second] = await Promise.all([run(db, state), run(db, state)]);
    check("two competing drains send once and count once", state.sends === 1 && (first.summary?.deleted ?? 0) + (second.summary?.deleted ?? 0) === 1, `sends=${state.sends}`);
  }

  {
    const db = seed("erasure:v1:ready", `
      UPDATE asset_cleanup_outbox SET status='failed_retryable', attempts=1, updated_at=CURRENT_TIMESTAMP, created_at='2000-01-01 00:00:00' WHERE id='job';
      INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES ('newer','franchise-assets','unique/other.png','erasure:v1:ready')`);
    const state = world();
    await run(db, state, 1);
    check("a cooling row does not block later work", state.sends === 1 && job(db, "newer").status === "done" && job(db).attempts === 1);
    db.exec("UPDATE asset_cleanup_outbox SET updated_at=datetime('now','-2 minutes') WHERE id='job'");
    await run(db, state, 1);
    check("the cooled row is retried", state.sends === 2 && job(db).status === "done");
  }
  for (const [attempts, minutes, eligible] of [[2, 1, false], [2, 3, true], [3, 3, false], [3, 5, true], [4, 7, false], [4, 9, true], [5, 60, false]] as Array<[number, number, boolean]>) {
    const db = seed();
    db.prepare("UPDATE asset_cleanup_outbox SET status='failed_retryable', attempts=?, updated_at=datetime('now',?) WHERE id='job'").run(attempts, `-${minutes} minutes`);
    const state = world();
    await run(db, state);
    check(`after attempt ${attempts} and ${minutes} min: ${eligible ? "retried" : "not retried"}`, state.sends === (eligible ? 1 : 0), `sends=${state.sends}`);
  }

  for (const [name, envelope] of [
    ["errors beside success", (body: any) => ({ ...body, errors: [{ code: 1 }] })],
    ["failed statement", (body: any) => ({ ...body, result: [{ ...body.result[0], success: false }] })],
    ["two statement results", (body: any) => ({ ...body, result: [body.result[0], body.result[0]] })],
    ["textual change count", (body: any) => ({ ...body, result: [{ ...body.result[0], meta: { changes: "1" } }] })],
  ] as Array<[string, (body: any) => any]>) {
    const db = seed();
    const state = world({ envelope });
    const result = await run(db, state);
    check(`database reply with ${name} sends nothing`, state.sends === 0 && job(db).status !== "done" && Boolean(result.error), `sends=${state.sends}`);
  }

  {
    const db = seed();
    const before = snapshot(db);
    await drainAssetCleanup(d1(db), null, 5);
    check("missing storage stops before any claim or acknowledgement", snapshot(db) === before);
    let deletes = 0;
    await drainAssetCleanup(d1(db), { delete: async () => { deletes += 1; } }, 5);
    check("binding consumer deletes and records once", deletes === 1 && job(db).status === "done");
  }
  {
    const db = seed();
    let deletes = 0;
    const failing = { delete: async () => { deletes += 1; throw new Error("private-marker storage"); } };
    await drainAssetCleanup(d1(db), failing, 5);
    await drainAssetCleanup(d1(db), failing, 5);
    const row = db.prepare("SELECT reason,last_error FROM asset_cleanup_outbox").get() as any;
    check("binding consumer holds an unknown outcome", deletes === 1 && row.reason === "erasure:v1:held" && !String(row.last_error).includes("private-marker"));
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
