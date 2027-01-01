import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireHelper = createRequire(__filename);
const { DatabaseSync } = requireHelper("node:sqlite");
const root = path.resolve(__dirname, "..");

// The hosted database refuses what a default SQLite accepts, so the tests use its limits.
function applyHostedLimits(db: any) {
  db.limits.column = 100;
  db.limits.variableNumber = 100;
}

export function createTestDb() {
  const db = new DatabaseSync(":memory:");
  applyHostedLimits(db);
  db.exec("PRAGMA foreign_keys=ON");
  for (const name of fs.readdirSync(path.join(root, "migrations")).filter((entry) => entry.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
  }
  return db;
}

export function liveSchemaCandidates(): string[] {
  return [
    process.env.FRANCHISEE_LIVE_SCHEMA,
    INTEGRATED_SCHEMA,
    // The snapshot supplied with the name-match job; it predates none of the additive files below.
    path.resolve(root, "..", "jobs", "part5-letter", "real", "live-schema.sql"),
    path.resolve(root, "fixtures", "live-schema.sql"),
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0);
}

// The snapshot supplied for the joined change. Integrated checks use it and fail without it.
export const INTEGRATED_SCHEMA = path.resolve(root, "..", "jobs", "part4-integrate", "real", "live-schema.sql");

// The additive migrations the joined change needs, in the order they apply.
export const REQUIRED_MIGRATIONS = [
  "0048_site_publish_attempts.sql",
  "0049_review_decision_guards_and_trademark_notice.sql",
  "0050_listing_declarations.sql",
  "0051_listing_reports.sql",
  "0052_legacy_queue_settlement.sql",
  "0053_publish_attempt_source_revision.sql",
  "0054_capture_legacy_declaration_holds.sql",
  "0055_report_operations.sql",
  "0056_listing_contacts.sql",
  "0057_legacy_settlement_date_guard.sql",
  "0058_franchise_packages_listing_index.sql",
  "0059_legacy_settlement_earlier_failures.sql",
  "0060_legacy_settlement_short_patterns.sql",
  "0061_brand_proofs.sql",
  "0062_receipt_asset_order_link.sql",
  "0063_site_page_history.sql",
  "0064_brand_proof_name_match.sql",
  "0065_brand_proof_settlement.sql",
];

function defaultLiveSchema(): string {
  // A path given explicitly is the one meant: a missing file fails instead of another snapshot taking its place.
  if (process.env.FRANCHISEE_LIVE_SCHEMA) return process.env.FRANCHISEE_LIVE_SCHEMA;
  return liveSchemaCandidates().find((candidate) => fs.existsSync(candidate)) || INTEGRATED_SCHEMA;
}

/** Loads a snapshot and every additive migration from 0048, each once, under the hosted ceilings, and checks the result. */
export function applySchema(db: any, liveSchema: string = defaultLiveSchema()) {
  if (!fs.existsSync(liveSchema)) throw new Error(`the supplied live schema fixture is required for this test: ${liveSchema}`);
  applyHostedLimits(db);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(fs.readFileSync(liveSchema, "utf8"));
  const additive = fs.readdirSync(path.join(root, "migrations"))
    .filter((entry) => entry.endsWith(".sql") && entry >= "0048")
    .sort();
  assert.deepEqual(additive.slice(0, REQUIRED_MIGRATIONS.length), REQUIRED_MIGRATIONS, "additive migrations missing or out of order");
  for (const name of additive) db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
  const names = new Set(db.prepare("SELECT name FROM sqlite_schema").all().map((row: any) => row.name));
  for (const name of [
    "brand_proofs",
    "brand_proof_files",
    "brand_proof_challenges",
    "brand_proof_rebuild_receipts",
    "idx_franchise_assets_order_id",
  ]) assert.ok(names.has(name), `schema object missing: ${name}`);
  assert.ok(db.prepare("PRAGMA table_info(franchise_assets)").all().some((column: any) => column.name === "order_id"), "franchise_assets.order_id missing");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  return db;
}

export function createSchemaDb(liveSchema: string = defaultLiveSchema()) {
  return applySchema(new DatabaseSync(":memory:"), liveSchema);
}

// For fixtures that hold grants made before migration 0064: it blocks only new incomplete grants, so rows granted
// earlier stay, and erasure and withdrawal must keep working on them.
export function allowEarlierGrantRows(db: InstanceType<typeof DatabaseSync>) {
  db.exec("DROP TRIGGER trg_bp_name_match_grant_insert; DROP TRIGGER trg_bp_name_match_grant_update;");
}

export function createRealSchemaDb() {
  const liveSchema = defaultLiveSchema();
  if (!fs.existsSync(liveSchema)) throw new Error(`the supplied live schema fixture (live-schema.sql) is required for this test: ${liveSchema}`);
  const db = createSchemaDb(liveSchema);
  const insertSite = db.prepare("INSERT OR IGNORE INTO network_sites (id, domain, name, site_type) VALUES (?, ?, ?, ?)");
  for (const site of [
    ["site_franchisee_id", "franchisee.id", "Franchisee.id", "franchisee"],
    ["site_franchisor_id", "franchisor.id", "Franchisor.id", "franchisor"],
  ] as Array<[string, string, string, string]>) insertSite.run(...site);
  db.prepare(
    `INSERT OR IGNORE INTO site_publish_state (site_id, publish_mode, daily_publish_limit, min_publish_interval_minutes, stale_queued_after_minutes)
     VALUES ('site_franchisee_id', 'cloudflare_deploy_hook', 12, 30, 120)`,
  ).run();
  return db;
}

function normalizeValues(values: unknown[]) {
  return values.map((value) => (value === undefined ? null : value));
}

// D1 refuses LIKE / GLOB patterns longer than 50 bytes.
function assertD1PatternLimits(sql: string, values: unknown[]) {
  const byteLen = (v: unknown) => (typeof v === "string" ? Buffer.byteLength(v, "utf8") : 0);
  const literalRe = /\b(?:LIKE|GLOB)\s+(?:LOWER\s*\(\s*)?'((?:''|[^'])*)'/gi;
  let m: RegExpExecArray | null;
  while ((m = literalRe.exec(sql)) !== null) {
    const pattern = m[1].replace(/''/g, "'");
    if (byteLen(pattern) > 50) {
      throw new Error(`D1_ERROR: LIKE or GLOB pattern too complex (exceeds 50 bytes: ${byteLen(pattern)})`);
    }
  }
  const paramRe = /\b(?:LIKE|GLOB)\s+(?:LOWER\s*\(\s*)?\?/gi;
  let idx = 0;
  const sqlUpTo = (pos: number) => sql.slice(0, pos);
  while ((m = paramRe.exec(sql)) !== null) {
    const qIndex = (sqlUpTo(m.index + m[0].length - 1).match(/\?/g) || []).length;
    if (qIndex >= 0 && qIndex < values.length && byteLen(values[qIndex]) > 50) {
      throw new Error(`D1_ERROR: LIKE or GLOB pattern too complex (exceeds 50 bytes: ${byteLen(values[qIndex])})`);
    }
    idx += 1;
  }
  void idx;
}

export function makeD1(db: any) {
  let txChain: Promise<unknown> = Promise.resolve();
  // D1 allows 1,000 requests in one invocation: each single statement, and a whole batch once.
  let requests = 0;
  const countRequest = () => {
    requests += 1;
    if (requests > 1000) throw new Error("D1_ERROR: too many API requests by single worker invocation");
  };
  const totalChanges = () => Number(db.prepare("SELECT total_changes() AS n").get().n);
  return {
    // A test marks the start of the next simulated request here.
    newInvocation() {
      requests = 0;
    },
    prepare(sql: string) {
      let values: unknown[] = [];
      const api: any = {
        sql,
        bind(...args: unknown[]) {
          values = args;
          return api;
        },
        // Uncounted: a batch runs its statements through this.
        execute() {
          const norm = normalizeValues(values);
          assertD1PatternLimits(sql, norm);
          const prepared = db.prepare(sql);
          // D1 reports rows changed by triggers too; node:sqlite's own `changes` does not.
          const before = totalChanges();
          let results: unknown[] = [];
          if (prepared.columns().length) results = prepared.all(...norm);
          else prepared.run(...norm);
          return { success: true, results, meta: { changes: totalChanges() - before } };
        },
        async first() {
          countRequest();
          const norm = normalizeValues(values);
          assertD1PatternLimits(sql, norm);
          return db.prepare(sql).get(...norm) ?? null;
        },
        async all() {
          countRequest();
          const norm = normalizeValues(values);
          assertD1PatternLimits(sql, norm);
          return { success: true, results: db.prepare(sql).all(...norm) };
        },
        async run() {
          countRequest();
          return api.execute();
        },
      };
      return api;
    },
    async batch(statements: any[]) {
      countRequest();
      const runBatch = async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const results = [];
          for (const statement of statements) results.push(statement.execute());
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      };
      const result = txChain.then(runBatch, runBatch);
      txChain = result.catch(() => {});
      return result;
    },
  };
}

export function seedUser(db: any, id: string, roles: string[] = [], status = "active") {
  db.prepare("INSERT INTO users (id, clerk_user_id, primary_email, display_name, status) VALUES (?, ?, ?, ?, ?)")
    .run(id, `${id}_clerk`, `${id}@example.invalid`, id, status);
  for (const role of roles) {
    db.prepare("INSERT INTO user_roles (id, user_id, role, scope_type, scope_id) VALUES (?, ?, ?, 'network', 'network')")
      .run(`role_${id}_${role}`, id, role);
  }
  return { id, primary_email: `${id}@example.invalid`, display_name: id, status, roles: roles.map((role) => ({ role })) };
}

export function resetSequence() {
  return { n: 0, next(prefix: string) { this.n += 1; return `${prefix}_${this.n}`; } };
}
