import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireHelper = createRequire(__filename);
const { DatabaseSync } = requireHelper("node:sqlite");
const root = path.resolve(__dirname, "..");

export function createTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const name of fs.readdirSync(path.join(root, "migrations")).filter((entry) => entry.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
  }
  return db;
}

export function liveSchemaCandidates(): string[] {
  return [
    process.env.FRANCHISEE_LIVE_SCHEMA,
    path.resolve(root, "..", "jobs", "part2a-publish-labels", "real", "live-schema.sql"),
    path.resolve(root, "fixtures", "live-schema.sql"),
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0);
}

export function createRealSchemaDb() {
  const liveSchema = liveSchemaCandidates().find((candidate) => fs.existsSync(candidate));
  if (!liveSchema) throw new Error("the supplied live schema fixture (live-schema.sql) is required for this test");
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(fs.readFileSync(liveSchema, "utf8"));
  const additive = fs.readdirSync(path.join(root, "migrations"))
    .filter((entry) => entry.endsWith(".sql") && entry >= "0048")
    .sort();
  for (const name of additive) db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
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

export function makeD1(db: any) {
  return {
    prepare(sql: string) {
      let values: unknown[] = [];
      const api: any = {
        sql,
        bind(...args: unknown[]) {
          values = args;
          return api;
        },
        async first() {
          return db.prepare(sql).get(...normalizeValues(values)) ?? null;
        },
        async all() {
          return { results: db.prepare(sql).all(...normalizeValues(values)) };
        },
        async run() {
          // D1 reports rows changed by triggers too; node:sqlite's own `changes` does not.
          const before = Number(db.prepare("SELECT total_changes() AS n").get().n);
          db.prepare(sql).run(...normalizeValues(values));
          return { meta: { changes: Number(db.prepare("SELECT total_changes() AS n").get().n) - before } };
        },
      };
      return api;
    },
    async batch(statements: any[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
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
