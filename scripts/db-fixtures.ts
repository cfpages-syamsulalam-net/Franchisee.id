import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const requireHelper = createRequire(import.meta.url);
const { DatabaseSync } = requireHelper("node:sqlite");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

export function createTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const name of fs.readdirSync(path.join(root, "migrations")).filter((entry) => entry.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
  }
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
          const result = db.prepare(sql).run(...normalizeValues(values));
          return { meta: { changes: Number(result.changes || 0) } };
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
