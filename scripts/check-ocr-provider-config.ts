// OCR provider settings: the form writes its own fields only, reports success only for a proven save, and leaves the
// trial and quota terms to the database. Real schema in SQLite, test data only, no network access.
import assert from "node:assert/strict";
import { counter, d1, makeDb, snapshot, type Hooks } from "./_review-fixture";

// Only sign-in is replaced, so that the real dashboard POST can be called.
const auth = require.resolve("../functions/_clerk-auth.js");
const realAuth = require(auth);
require.cache[auth]!.exports = { ...realAuth, requireD1User: async () => admin };
const { onRequestPost } = require("../functions/dashboard-data.js");
const { DashboardActionSchema } = require("../functions/_dashboard-schemas.js");
const {
  getOcrProviderConfigs,
  handleToggleOcrProviderEnabled,
  handleUpdateOcrProviderConfig,
} = require("../functions/_ocr-provider-config.js");
const {
  credentialAad,
  credentialLooksEncrypted,
  decryptCredentialValue,
  encryptCredentialValue,
} = require("../functions/_ocr-credential-crypto.js");
const { OCR_PROVIDER_METADATA, getOcrProviderRequirementError } = require("../src/lib/ocr-provider-metadata.js");
const { runOcrJobs } = require("../functions/_ocr-job-runner.js");
const { writeLimits } = require("../functions/_object-writes.js");

globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;

const rootKey = "dummy-root-key-outside-d1";
const marker = "dummy-SYNTHETIC-CREDENTIAL-MARKER";
const admin = { id: "w", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
const image = "https://static.invalid/unique/page.png";
const UNCONFIRMED = {
  success: false,
  error: "OCR_PROVIDER_SAVE_UNCONFIRMED",
  message: "Penyimpanan belum dapat dipastikan. Muat ulang dasbor sebelum mencoba lagi.",
};
const AUDIT_KEYS = [
  "is_enabled", "priority", "has_api_key", "has_api_secret", "api_key_changed", "api_secret_changed", "credentials_encrypted",
];
const TERMS = `free_quota_limit, free_quota_period, quota_unit, trial_ends_at, quota_used, quota_reset_at,
  rate_limit_window_seconds, rate_limit_max_requests`;
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

const tally = counter();
let seed = "";

type World = {
  db: any;
  D: any;
  hooks: Hooks;
  row: (key?: string) => any;
  terms: () => any;
  audits: () => any[];
  save: (extra?: Record<string, unknown>, env?: Record<string, unknown>) => Promise<{ status: number; body: any; cache: string | null }>;
};

const input = (extra: Record<string, unknown> = {}) =>
  DashboardActionSchema.parse({
    action: "update_ocr_provider_config",
    provider_key: "ocr_space",
    priority: 10,
    is_enabled: true,
    ...extra,
  });

async function check(name: string, extraSql: string, run: (world: World) => Promise<void>) {
  const db = makeDb();
  const budget = writeLimits.budgetMs;
  try {
    db.exec(seed + extraSql);
    const hooks: Hooks = {};
    const D: any = d1(db, hooks);
    await run({
      db,
      D,
      hooks,
      row: (key = "ocr_space") => db.prepare("SELECT * FROM ocr_provider_configs WHERE provider_key=?").get(key),
      terms: () => db.prepare(`SELECT ${TERMS} FROM ocr_provider_configs WHERE provider_key='ocr_space'`).get(),
      audits: () => db.prepare("SELECT * FROM audit_events WHERE action='dashboard.ocr_provider.update'").all(),
      save: async (extra = {}, env = { OCR_KEY: rootKey }) => {
        const reply = await handleUpdateOcrProviderConfig(D, admin, input(extra), env);
        return { status: reply.status, body: await reply.json(), cache: reply.headers.get("Cache-Control") };
      },
    });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_foreign_key_check").get()!.n, 0);
    tally.check(name, true);
  } catch (error) {
    tally.check(name, false, String((error as Error).message).replace(/\s+/g, " ").slice(0, 200));
  } finally {
    writeLimits.budgetMs = budget;
    db.close();
  }
}

/** Runs `then` once, just before the next batch: after the handler's read and before its writes. */
const beforeNextBatch = (world: World, then: () => void) => {
  world.hooks.beforeBatch = () => {
    world.hooks.beforeBatch = undefined;
    then();
  };
};

/** Lets the real batch commit, then hands the handler `change(replies)` instead of what the database said. */
const replying = (world: World, change: (replies: any[]) => any) => {
  const batch = world.D.batch;
  let batches = 0;
  world.D.batch = async (items: any[]) => {
    batches += 1;
    return change(structuredClone(await batch(items)));
  };
  return () => batches;
};

async function metadataChecks() {
  assert.deepEqual(Object.keys(OCR_PROVIDER_METADATA).sort(), [
    "api4ai", "aws_textract", "azure_vision", "cloudflare_workers_ai", "google_vision", "groq_vision", "mindee",
    "ocr_space", "pdf_co", "veryfi",
  ]);
  assert.deepEqual(OCR_PROVIDER_METADATA.aws_textract.fields, ["api_key", "api_secret", "region"]);
  assert.deepEqual(OCR_PROVIDER_METADATA.azure_vision.fields, ["api_key", "endpoint_url"]);
  assert.equal(
    getOcrProviderRequirementError("cloudflare_workers_ai", { apiKeyPresent: true }),
    "Masukkan Cloudflare account ID sebelum mengaktifkan provider ini.",
  );
  assert.equal(
    getOcrProviderRequirementError("aws_textract", { apiKeyPresent: true, apiSecretPresent: true }),
    "Masukkan region sebelum mengaktifkan provider ini.",
  );
  const encrypted = await encryptCredentialValue(rootKey, marker, credentialAad("ocr_space", "api_key"));
  assert.equal(credentialLooksEncrypted(encrypted), true);
  assert.ok(!encrypted.includes(marker), "Encrypted credential envelope must not contain plaintext");
  assert.equal(await decryptCredentialValue(rootKey, encrypted, credentialAad("ocr_space", "api_key")), marker);
}

async function main() {
  await metadataChecks();
  const apiKey = await encryptCredentialValue(rootKey, "dummy-api-key", credentialAad("ocr_space", "api_key"));
  seed = `INSERT INTO users(id,clerk_user_id,primary_email) VALUES('u','u1','one@example.invalid'),('w','w1','two@example.invalid');
    INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES('role_w','w','admin','network','network');
    INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES('a','Alpha','alpha','site_franchisee_id','free','u');
    INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,public_url,mime_type,status) VALUES('page','a','proposal','FRANCHISE_ASSETS','unique/page.png','${image}','image/png','active');
    INSERT INTO ocr_jobs(id,asset_id,franchise_id,status,source_url,mime_type) VALUES('o','page','a','pending','${image}','image/png');
    INSERT OR IGNORE INTO ocr_provider_configs(provider_key,display_name) VALUES('ocr_space','s'),('groq_vision','g'),('azure_vision','z');
    UPDATE ocr_provider_configs SET priority=99, is_enabled=1, api_key='${apiKey}', health_status='ready', cooldown_until=NULL,
      free_quota_limit=5, free_quota_period='daily', quota_unit='requests', quota_used=1, quota_reset_at='2098-01-01T00:00:00.000Z',
      trial_ends_at='2096-01-01T00:00:00.000Z', rate_limit_max_requests=NULL WHERE provider_key='ocr_space';`;

  await check("a save changes the priority and nothing the form does not own", "", async (world) => {
    const before = world.row();
    const other = world.row("groq_vision");
    const terms = world.terms();
    const reply = await world.save();
    assert.deepEqual([reply.status, reply.body.success, reply.cache], [200, true, "no-store"]);
    const after = world.row();
    assert.deepEqual(
      [after.priority, after.is_enabled, after.health_status, after.updated_by_user_id, after.api_key, after.api_secret],
      [10, 1, "ready", "w", before.api_key, before.api_secret],
    );
    assert.deepEqual(world.terms(), terms);
    assert.deepEqual(world.row("groq_vision"), other);
    const provider = reply.body.provider;
    assert.deepEqual(
      [provider.priority, provider.is_enabled, provider.has_api_key, provider.has_api_secret, provider.free_quota_limit, provider.quota_used],
      [10, true, true, false, 5, 1],
    );
    assert.ok(!("api_key" in provider) && !("api_secret" in provider));
    assert.ok(!JSON.stringify(reply.body).includes(before.api_key));
    const list = await getOcrProviderConfigs(world.D, admin);
    assert.deepEqual(list.providers.find((item: any) => item.provider_key === "ocr_space"), provider);
    assert.ok(!JSON.stringify(list).includes(before.api_key));
    const audits = world.audits();
    assert.equal(audits.length, 1);
    assert.deepEqual(
      [audits[0].actor_user_id, audits[0].source_site_id, audits[0].entity_type, audits[0].entity_id, /^audit_[0-9a-f]{16}$/.test(audits[0].id)],
      ["w", "site_franchisee_id", "ocr_provider_configs", "ocr_space", true],
    );
    assert.deepEqual(Object.keys(JSON.parse(audits[0].metadata)), AUDIT_KEYS);
  });

  const conflicting = {
    free_quota_limit: 999,
    free_quota_period: "monthly",
    quota_unit: "pages",
    trial_ends_at: "2099-01-01T00:00:00.000Z",
  };
  for (const [name, change] of [
    ["a zero limit", "free_quota_limit=0"],
    ["no limit", "free_quota_limit=NULL"],
    ["an empty trial", "trial_ends_at=''"],
    ["no trial", "trial_ends_at=NULL"],
    ["an unreadable trial", "trial_ends_at='soon'"],
  ] as const) {
    for (const [sent, extra] of [["no terms", {}], ["other terms", conflicting]] as const) {
      await check(`${name} stays as stored when the save sends ${sent}`, `UPDATE ocr_provider_configs SET ${change} WHERE provider_key='ocr_space';`, async (world) => {
        const terms = world.terms();
        assert.equal((await world.save(extra)).status, 200);
        assert.deepEqual(world.terms(), terms);
      });
    }
  }

  await check("terms changed between the read and the batch win, and the used-up provider is not called", "UPDATE ocr_provider_configs SET free_quota_limit=1, quota_used=0 WHERE provider_key='ocr_space';", async (world) => {
    beforeNextBatch(world, () => world.db.exec(
      `UPDATE ocr_provider_configs SET free_quota_limit=2, free_quota_period='monthly', quota_unit='pages', quota_used=2,
         quota_reset_at='2098-06-01T00:00:00.000Z' WHERE provider_key='ocr_space'`,
    ));
    const reply = await world.save();
    assert.equal(reply.status, 200);
    const newer = [2, "monthly", "pages", 2, "2098-06-01T00:00:00.000Z"];
    const stored = () => {
      const terms = world.terms();
      return [terms.free_quota_limit, terms.free_quota_period, terms.quota_unit, terms.quota_used, terms.quota_reset_at];
    };
    assert.deepEqual(stored(), newer);
    const shown = reply.body.provider;
    assert.deepEqual([shown.free_quota_limit, shown.free_quota_period, shown.quota_unit, shown.quota_used, shown.quota_reset_at], newer);
    let calls = 0;
    const puts: string[] = [];
    const env = { OCR_KEY: rootKey, FRANCHISE_ASSETS: { get: async () => null, put: async (key: string) => void puts.push(key) } };
    const result = await runOcrJobs(world.D, env, admin, {
      jobId: "o",
      fetchImpl: async (address: string) => {
        if (address === image) return new Response(PNG, { headers: { "content-type": "image/png" } });
        calls += 1;
        return Response.json({});
      },
    });
    assert.equal(result.processed[0]?.note, "OCR_PAUSED_QUOTA", JSON.stringify(result.processed));
    assert.deepEqual([calls, puts.length, world.db.prepare("SELECT COUNT(*) AS n FROM ocr_provider_usage_events").get().n], [0, 0, 0]);
    assert.deepEqual(stored(), newer);
  });

  // Catches a copy-back even when the copied value happens to equal the stored one.
  await check("neither the save nor the toggle assigns a protected column", `CREATE TEMP TRIGGER forbid_settings_terms
    BEFORE UPDATE OF free_quota_limit, free_quota_period, quota_unit, trial_ends_at,
                     quota_used, quota_reset_at, rate_limit_window_seconds, rate_limit_max_requests
    ON ocr_provider_configs BEGIN SELECT RAISE(ABORT, 'settings wrote provider terms'); END;`, async (world) => {
    assert.equal((await world.save()).status, 200);
    for (const is_enabled of [false, true]) {
      const reply = await handleToggleOcrProviderEnabled(world.D, admin, { provider_key: "ocr_space", is_enabled }, { OCR_KEY: rootKey });
      assert.equal(reply.status, 200);
    }
  });

  for (const failAt of [0, 1, 2]) {
    await check(`a failure at batch step ${failAt} leaves no change and no audit`, "", async (world) => {
      const before = snapshot(world.db);
      world.hooks.failAt = failAt;
      const reply = await world.save();
      assert.deepEqual([reply.status, reply.body], [503, UNCONFIRMED]);
      assert.equal(snapshot(world.db), before);
      assert.equal(world.D.state.batches, 1);
    });
  }

  await check("a provider removed before the batch gets no audit and no success", "", async (world) => {
    const other = world.row("groq_vision");
    beforeNextBatch(world, () => world.db.exec("DELETE FROM ocr_provider_configs WHERE provider_key='ocr_space'"));
    const reply = await world.save();
    assert.deepEqual([reply.status, reply.body], [503, UNCONFIRMED]);
    assert.deepEqual([world.audits().length, world.row(), world.row("groq_vision")], [0, undefined, other]);
    assert.equal(world.D.state.batches, 1);
  });

  const patched = (change: (replies: any[]) => void) => (replies: any[]) => {
    change(replies);
    return replies;
  };
  const rowPatch = (patch: Record<string, unknown>) => patched((replies) => Object.assign(replies[2].results[0], patch));
  for (const [field, value] of Object.entries({
    has_api_key: 1, has_api_secret: 1, model: "old", account_id: "other",
    region: "other", endpoint_url: "https://other.invalid",
  })) {
    await check("contradictory saved " + field, "", async (world) => {
      const batches = replying(world, rowPatch({ [field]: value }));
      const reply = await world.save({
        is_enabled: false, clear_api_key: true, clear_api_secret: true, model: "new",
      });
      assert.deepEqual([batches(), world.audits().length], [1, 1]);
      assert.deepEqual([reply.status, reply.body, reply.cache], [503, UNCONFIRMED, "no-store"]);
    });
  }

  // Both credentials are stored and kept; every value the save assigns must come back as assigned.
  const filled = { account_id: "acc", endpoint_url: "https://api.invalid/ocr", region: "asia", model: "new" };
  for (const [name, patch] of [
    ["a lost key", { has_api_key: 0 }],
    ["a lost secret", { has_api_secret: 0 }],
    ["another health status", { health_status: "disabled" }],
    ["a kept error", { last_error: "old failure" }],
    ["an empty error", { last_error: "" }],
    ["a kept cooldown", { cooldown_until: "2098-01-01T00:00:00.000Z" }],
    ["a lost account", { account_id: null }],
    ["a lost endpoint", { endpoint_url: null }],
    ["a lost region", { region: null }],
    ["a lost model", { model: null }],
  ] as const) {
    await check(`a readback with ${name} is unconfirmed, silent and not repeated`, "UPDATE ocr_provider_configs SET api_secret=api_key, last_error='old failure', cooldown_until='2098-01-01T00:00:00.000Z' WHERE provider_key='ocr_space';", async (world) => {
      const logged: string[] = [];
      const real = { log: console.log, warn: console.warn, error: console.error, info: console.info };
      const batches = replying(world, rowPatch(patch));
      let reply: any;
      try {
        for (const level of Object.keys(real) as Array<keyof typeof real>) console[level] = (...args) => void logged.push(args.map(String).join(" "));
        reply = await world.save(filled);
      } finally {
        Object.assign(console, real);
      }
      assert.deepEqual([reply.status, reply.body, reply.cache], [503, UNCONFIRMED, "no-store"]);
      const written = snapshot(world.db);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual([batches(), world.audits().length, snapshot(world.db) === written], [1, 1, true]);
      const seen = JSON.stringify([reply, logged, world.audits()]);
      assert.ok(!seen.includes(world.row().api_key), "a credential leaked");
    });
  }

  for (const field of ["account_id", "endpoint_url", "region", "model"]) {
    await check(`an empty string read back for a blank ${field} is unconfirmed`, "", async (world) => {
      replying(world, rowPatch({ [field]: "" }));
      assert.equal((await world.save()).status, 503);
    });
  }

  await check("filled and then blank settings are each confirmed", "", async (world) => {
    const first = await world.save(filled);
    assert.equal(first.status, 200);
    assert.deepEqual(
      [first.body.provider.account_id, first.body.provider.endpoint_url, first.body.provider.region, first.body.provider.model],
      Object.values(filled),
    );
    assert.equal((await world.save({ account_id: "  ", endpoint_url: "", region: "", model: "" })).status, 200);
    const stored = world.row();
    assert.deepEqual([stored.account_id, stored.endpoint_url, stored.region, stored.model], [null, null, null, null]);
  });

  await check("the dashboard POST reports a contradictory reply as unconfirmed", "", async (world) => {
    const post = async () => {
      const response = await onRequestPost({
        request: new Request("https://home.invalid/dashboard-data", {
          method: "POST",
          body: JSON.stringify({ action: "update_ocr_provider_config", provider_key: "ocr_space", priority: 10, is_enabled: false, clear_api_key: true, model: "new" }),
        }),
        env: { franchise_db: world.D, OCR_KEY: rootKey },
      });
      return [response.status, await response.json()] as const;
    };
    const good = await post();
    assert.deepEqual([good[0], good[1].success], [200, true]);
    replying(world, rowPatch({ has_api_key: 1 }));
    assert.deepEqual(await post(), [503, UNCONFIRMED]);
  });

  const bad: Array<[string, (replies: any[]) => any]> = [
    ["no reply", () => undefined],
    ["an empty reply", () => []],
    ["a short reply", (replies) => replies.slice(0, 2)],
    ["an extra reply", (replies) => [...replies, replies[2]]],
    ["a reply with a hole", patched((replies) => delete replies[1])],
    ["a reply without a change count", patched((replies) => delete replies[0].meta)],
    ["no updated row", patched((replies) => (replies[0].meta.changes = 0))],
    ["two updated rows", patched((replies) => (replies[0].meta.changes = 2))],
    ["no audit row", patched((replies) => (replies[1].meta.changes = 0))],
    ["a readback without results", patched((replies) => delete replies[2].results)],
    ["no readback row", patched((replies) => (replies[2].results = []))],
    ["a null readback row", patched((replies) => (replies[2].results = [null]))],
    ["a duplicate readback row", patched((replies) => replies[2].results.push(replies[2].results[0]))],
    ["another provider's row", rowPatch({ provider_key: "groq_vision" })],
    ["another priority", rowPatch({ priority: 99 })],
    ["a text priority", rowPatch({ priority: "10" })],
    ["the provider still off", rowPatch({ is_enabled: 0 })],
    ["a boolean enablement", rowPatch({ is_enabled: true })],
    ["a text key flag", rowPatch({ has_api_key: "1" })],
    ["a null secret flag", rowPatch({ has_api_secret: null })],
    ["an out-of-range key flag", rowPatch({ has_api_key: 2 })],
  ];
  for (const index of [0, 1, 2]) {
    bad.push([`statement ${index} reported as failed`, patched((replies) => (replies[index].success = false))]);
  }
  for (const [name, change] of bad) {
    await check(`${name} is not success and is not replayed`, "", async (world) => {
      const batches = replying(world, change);
      const reply = await world.save();
      assert.deepEqual([reply.status, reply.body, reply.cache], [503, UNCONFIRMED, "no-store"]);
      assert.deepEqual([batches(), world.row().priority, world.audits().length], [1, 10, 1]);
    });
  }

  // Every field of the real row is required, so this list cannot drift from the statement that reads it.
  await check("a readback row missing any one field is not success", "", async (world) => {
    let fields: string[] = [];
    const real = world.D.batch;
    world.D.batch = async (items: any[]) => {
      const replies = structuredClone(await real(items));
      fields = Object.keys(replies[2].results[0]);
      return replies;
    };
    assert.equal((await world.save()).status, 200);
    assert.equal(fields.length, 24);
    for (const field of [...fields]) {
      world.D.batch = async (items: any[]) => {
        const replies = structuredClone(await real(items));
        delete replies[2].results[0][field];
        return replies;
      };
      assert.equal((await world.save()).status, 503, `accepted without ${field}`);
    }
  });

  await check("a lost or stalled reply is unconfirmed and nothing private is written down", "", async (world) => {
    const logged: string[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    const batch = world.D.batch;
    let batches = 0;
    const replies: any[] = [];
    try {
      for (const level of Object.keys(real) as Array<keyof typeof real>) console[level] = (...args) => void logged.push(args.map(String).join(" "));
      world.D.batch = async (items: any[]) => {
        batches += 1;
        await batch(items);
        throw new Error(`lost ${marker}`);
      };
      replies.push(await world.save({ api_key: marker, api_secret: `${marker}-2` }));
      writeLimits.budgetMs = 100;
      world.D.batch = () => {
        batches += 1;
        return new Promise(() => {});
      };
      let timer: any;
      const stalled = await Promise.race([
        world.save({ api_key: marker }),
        new Promise((resolve) => (timer = setTimeout(() => resolve(null), 3000))),
      ]);
      clearTimeout(timer);
      assert.ok(stalled, "the save has no deadline");
      replies.push(stalled);
    } finally {
      Object.assign(console, real);
    }
    assert.deepEqual(replies.map((reply) => [reply.status, reply.body]), [[503, UNCONFIRMED], [503, UNCONFIRMED]]);
    assert.equal(batches, 2);
    const written = JSON.stringify([replies, logged, world.audits()]);
    assert.ok(!written.includes(marker) && !written.includes(world.row().api_key), "a credential leaked");
  });

  await check("saved credentials are encrypted, kept when blank and removed when cleared", "", async (world) => {
    const first = await world.save({ api_key: marker, api_secret: `${marker}-2`, account_id: " ", model: "m1" });
    assert.equal(first.status, 200);
    const stored = world.row();
    assert.equal(await decryptCredentialValue(rootKey, stored.api_key, credentialAad("ocr_space", "api_key")), marker);
    assert.equal(await decryptCredentialValue(rootKey, stored.api_secret, credentialAad("ocr_space", "api_secret")), `${marker}-2`);
    assert.deepEqual([stored.account_id, stored.model], [null, "m1"]);
    const seen = JSON.stringify([first.body, world.audits()]);
    assert.ok(!seen.includes(marker) && !seen.includes(stored.api_key) && !seen.includes(stored.api_secret));
    assert.equal((await world.save({ is_enabled: false })).status, 200);
    assert.deepEqual([world.row().api_key, world.row().api_secret, world.row().health_status], [stored.api_key, stored.api_secret, "disabled"]);
    const cleared = await world.save({ is_enabled: false, clear_api_key: true, clear_api_secret: true });
    assert.deepEqual([cleared.status, cleared.body.provider.has_api_key, cleared.body.provider.has_api_secret], [200, false, false]);
    assert.deepEqual([world.row().api_key, world.row().api_secret, world.row().health_status], [null, null, "unconfigured"]);
  });

  await check("a plaintext credential is encrypted by the next save", "UPDATE ocr_provider_configs SET api_key='dummy-plain' WHERE provider_key='ocr_space';", async (world) => {
    assert.equal((await world.save()).status, 200);
    assert.equal(await decryptCredentialValue(rootKey, world.row().api_key, credentialAad("ocr_space", "api_key")), "dummy-plain");
  });

  await check("refusals happen before any write", "DELETE FROM ocr_provider_configs WHERE provider_key='groq_vision';", async (world) => {
    const before = snapshot(world.db);
    let prepared = 0;
    world.hooks.beforePrepare = () => void (prepared += 1);
    for (const auth of [{ id: "u", roles: [] }, { id: "u", roles: [{ role: "staff" }] }]) {
      await assert.rejects(handleUpdateOcrProviderConfig(world.D, auth, input(), { OCR_KEY: rootKey }), (error: any) => error.code === "ADMIN_REQUIRED");
    }
    assert.equal(prepared, 0);
    const missing = await world.save({ provider_key: "groq_vision" });
    assert.deepEqual([missing.status, missing.body.error], [404, "OCR_PROVIDER_NOT_FOUND"]);
    const incomplete = await world.save({ provider_key: "azure_vision", api_key: "dummy-azure" });
    assert.deepEqual([incomplete.status, incomplete.body.error], [400, "OCR_PROVIDER_CONFIG_INCOMPLETE"]);
    const keyless = await world.save({}, {});
    assert.deepEqual([keyless.status, keyless.body.error], [400, "OCR_KEY_REQUIRED"]);
    const unsealed = await world.save({ api_key: "dummy-new", is_enabled: false }, {});
    assert.deepEqual([unsealed.status, unsealed.body.error], [400, "OCR_KEY_REQUIRED"]);
    assert.deepEqual([world.D.state.batches, snapshot(world.db) === before], [0, true]);
  });

  await check("every provider statement of a save finds its row by the primary key", "", async (world) => {
    const statements: string[] = [];
    world.hooks.beforePrepare = (sql) => void statements.push(sql);
    assert.equal((await world.save()).status, 200);
    const provider = statements.filter((sql) => !sql.includes("audit_events"));
    assert.equal(provider.length, 3);
    for (const sql of provider) {
      const plan = world.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step: any) => step.detail).join(" / ");
      assert.equal(plan, "SEARCH ocr_provider_configs USING INDEX sqlite_autoindex_ocr_provider_configs_1 (provider_key=?)");
    }
  });

  tally.done();
  if (!tally.state.failed) console.log("OCR provider configuration check passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
