// Part 4: one admin test for reading, withdrawing and suspending brand proofs, through the real dashboard route
// with only sign-in stubbed (review finding P1-04). Real schema in memory. Test data only. No network access.
// Run from app/:  pnpm exec tsx scripts/check-part4-proof-admin.ts
import { createRequire } from "node:module";
import { allowEarlierGrantRows } from "./db-fixtures";

import { counter, d1, makeDb, snapshot, type Hooks } from "./_review-fixture";

const req = createRequire(__filename);
const Module = req("node:module");

const { check, done } = counter();
const SITE = "site_franchisee_id";
const SIBLING = "site_franchisor_id";
const ORIGIN = "https://franchisee.id";

let current: any = null;

// Sign-in reads the live account and grants, as the shipped one does.
function loadRoute() {
  const routePath = req.resolve("../functions/dashboard-data.js");
  const real = req("../functions/_clerk-auth.js");
  const requireUser = async (request: Request) => {
    const userId = request.headers.get("x-test-user");
    const user = current.prepare("SELECT id, status, primary_email FROM users WHERE id = ?").get(userId) as any;
    if (!user || user.status !== "active") throw new real.AuthError("Akun tidak aktif.", 403, "ACCOUNT_INACTIVE");
    const roles = current.prepare("SELECT role, scope_type, scope_id, site_id FROM user_roles WHERE user_id = ?").all(userId);
    return { ...user, roles };
  };
  const realLoad = Module._load;
  Module._load = function (request: string, parent: any) {
    if (request === "./_clerk-auth.js" && parent?.filename === routePath) return { ...real, requireD1User: requireUser, requireD1UserFast: requireUser };
    // eslint-disable-next-line prefer-rest-params
    return realLoad.apply(this, arguments);
  };
  try {
    return req(routePath);
  } finally {
    Module._load = realLoad;
  }
}
const route = loadRoute();

type Grant = [string, string, string | null, string | null];
const ADMINS: Record<string, Grant[]> = {
  net: [["admin", "network", "network", null]],
  site: [["admin", "site", SITE, SITE]],
  nosite: [["admin", "site", SITE, null]],
};
const DENIED: Record<string, Grant[]> = {
  staff: [["staff", "network", "network", null]],
  mixed: [["staff", "site", SITE, SITE], ["admin", "site", SIBLING, SIBLING]],
  wrongscope: [["staff", "site", SITE, SITE], ["admin", "site", SIBLING, null]],
  contradict: [["staff", "site", SITE, SITE], ["admin", "site", SITE, SIBLING]],
  badnetwork: [["staff", "site", SITE, SITE], ["admin", "network", SITE, null]],
};

function seed() {
  const db = makeDb();
  allowEarlierGrantRows(db);
  db.exec(`INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES ('${SIBLING}','sibling.invalid','sibling','franchisor')`);
  const user = (id: string) => db.exec(`INSERT INTO users(id, clerk_user_id, primary_email, status) VALUES ('${id}','${id}1','${id}@example.invalid','active')`);
  for (const id of ["owner", "other"]) user(id);
  for (const [id, grants] of Object.entries({ ...ADMINS, ...DENIED })) {
    user(id);
    grants.forEach(([role, type, scope, site], index) => db.prepare(
      "INSERT INTO user_roles(id, user_id, role, scope_type, scope_id, site_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(`${id}_${index}`, id, role, type, scope, site));
  }
  db.exec(`INSERT INTO brand_proof_policies (policy_version, enabled, template_version, wording_version, field_map_version,
      verifier_route, verifier_version, signer_pins_json, provider_policy_json) VALUES ('pol', 1, 't', 'w', 'm', 'disabled', 'v', '{}', '{}')`);
  for (const [id, target] of [["p1", "owner"], ["p2", "other"]]) {
    db.exec(`INSERT INTO franchises(id, brand_name, slug, source_sheet, status, owner_user_id) VALUES ('fr_${id}','Dummy ${id}','dummy-${id}','FRANCHISOR','free','${target}')`);
    db.exec(`INSERT INTO franchise_site_publications(id, franchise_id, site_id, slug, publication_status) VALUES ('pub_${id}','fr_${id}','${SITE}','dummy-${id}','published')`);
    db.exec(`INSERT INTO brand_proofs (id, purpose, site_id, publication_id, franchise_id, requester_user_id, target_owner_user_id,
        target_slug, material_generation, snapshot_digest, grant_type, state, policy_version, cert_brand_name, registration_number,
        holder_display_name, private_summary_json)
      VALUES ('${id}','badge','${SITE}','pub_${id}','fr_${id}','${target}','${target}','dummy-${id}',1,'dummy','owner','started','pol',
        'Dummy Brand ${id}','IDM0000000${id.slice(1)}','PRIVATE-HOLDER','{"nib":"PRIVATE-MARKER"}')`);
    db.exec(`UPDATE brand_proofs SET state = 'granted', operation_token = 'bp_secret_${id}' WHERE id = '${id}'`);
  }
  return db;
}

async function call(db: any, userId: string, body: any, hooks: Hooks = {}, adapterChange?: (adapter: any) => void) {
  current = db;
  const adapter = d1(db, hooks);
  adapterChange?.(adapter);
  const request = body
    ? new Request(`${ORIGIN}/dashboard-data`, { method: "POST", headers: { "Content-Type": "application/json", "x-test-user": userId }, body: JSON.stringify(body) })
    : new Request(`${ORIGIN}/dashboard-data`, { headers: { "x-test-user": userId } });
  const handler = body ? route.onRequestPost : route.onRequestGet;
  const response = await handler({ request, env: { franchise_db: adapter } });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text, cache: response.headers.get("cache-control") || "" };
}

const LIST = { action: "list_brand_proofs" };
const SUSPEND = { action: "suspend_brand_proof_policy", policy_version: "pol", reason: "dummy reason" };
const withdrawal = (id: string, version: string) => ({ action: "withdraw_brand_proof", proof_id: id, expected_version: version, reason_code: "admin_error" });
const untouched = (db: any) => snapshot(db);
const state = (db: any, id: string) => (db.prepare("SELECT state FROM brand_proofs WHERE id = ?").get(id) as any).state;

// Shapes the database itself would refuse are judged by the shared predicate.
async function predicate() {
  const { isEffectiveAdminGrant } = req("../functions/_review-guards.js");
  const site = { role: "admin", scope_type: "site", scope_id: SITE };
  for (const grant of [site, { ...site, site_id: "" }, { ...site, site_id: SITE }, { role: "admin", scope_type: "network", scope_id: "network" }]) {
    check(`accepted ${JSON.stringify(grant)}`, isEffectiveAdminGrant(grant) === true);
  }
  for (const grant of ["admin", null, {}, { role: "admin" }, { role: "admin", site_id: SITE }, { role: "admin", scope_type: "network" },
    { role: "admin", scope_type: "site", site_id: SITE }, { ...site, scope_id: SIBLING }, { ...site, site_id: SIBLING }, { ...site, role: "staff" }]) {
    check(`refused ${JSON.stringify(grant)}`, isEffectiveAdminGrant(grant) === false);
  }
}

async function admins() {
  for (const id of Object.keys(ADMINS)) {
    const db = seed();
    const get = await call(db, id, null);
    check(`${id}: GET returns the proofs`, get.status === 200 && get.body.brand_proofs?.items?.length === 2, `${get.status} ${JSON.stringify(get.body.brand_proofs)}`);
    const list = await call(db, id, LIST);
    check(`${id}: list is allowed`, list.status === 200 && list.body.items.length === 2, `${list.status} ${list.text.slice(0, 200)}`);
    const item = list.body.items?.find((row: any) => row.id === "p1");
    check(`${id}: only the shown fields are sent`, JSON.stringify(Object.keys(item || {}).sort())
      === JSON.stringify(["cert_brand_name", "decision_at", "id", "registration_number", "state", "target_slug", "updated_at", "version"]), JSON.stringify(item));
    check(`${id}: no holder, private data or token`, !/PRIVATE|bp_secret/.test(list.text + JSON.stringify(get.body.brand_proofs)));
    const stale = await call(db, id, withdrawal("p1", "stale-version"));
    check(`${id}: stale version is refused`, stale.status === 409 && state(db, "p1") === "granted", `${stale.status} ${stale.text}`);
    const withdrawn = await call(db, id, withdrawal("p1", item.version));
    check(`${id}: withdrawal works with the listed version`, withdrawn.status === 200 && state(db, "p1") === "withdrawn", `${withdrawn.status} ${withdrawn.text}`);
    const suspended = await call(db, id, SUSPEND);
    check(`${id}: suspension works`, suspended.status === 200 && suspended.body.retired_grants === 1 && state(db, "p2") === "withdrawn", `${suspended.status} ${suspended.text}`);
  }
}

async function denials() {
  for (const id of Object.keys(DENIED)) {
    const db = seed();
    const before = untouched(db);
    const get = await call(db, id, null);
    check(`${id}: GET carries no proofs`, get.status === 200 && get.body.brand_proofs === null && !/PRIVATE|bp_secret|Dummy Brand/.test(get.text), `${get.status} ${JSON.stringify(get.body.brand_proofs)}`);
    for (const action of [LIST, withdrawal("p1", "any"), SUSPEND]) {
      const answer = await call(db, id, action);
      check(`${id}: ${action.action} is a typed 403`, answer.status === 403 && answer.body.success === false && answer.cache.includes("no-store"), `${answer.status} ${answer.text}`);
    }
    check(`${id}: nothing changed`, untouched(db) === before);
  }
  for (const [label, change] of [
    ["revoked", "DELETE FROM user_roles WHERE user_id = 'site'"],
    ["inactive", "UPDATE users SET status = 'suspended' WHERE id = 'site'"],
  ]) {
    const db = seed();
    db.exec(change);
    const before = untouched(db);
    for (const action of [null, LIST, withdrawal("p1", "any"), SUSPEND]) {
      const answer = await call(db, "site", action);
      check(`${label}: ${action?.action || "GET"} is refused`, answer.status === 403 && !/Dummy Brand/.test(answer.text), `${answer.status} ${answer.text.slice(0, 200)}`);
    }
    check(`${label}: nothing changed`, untouched(db) === before);
  }
}

// The grant is taken away after sign-in and before the write.
async function revokedBeforeWrite() {
  for (const [label, change] of [
    ["revoked", "DELETE FROM user_roles WHERE user_id = 'site'"],
    ["suspended", "UPDATE users SET status = 'suspended' WHERE id = 'site'"],
  ]) {
    for (const kind of ["withdraw", "suspend"]) {
      const db = seed();
      const version = (await call(db, "site", LIST)).body.items.find((row: any) => row.id === "p1").version;
      let expected = "";
      const answer = await call(db, "site", kind === "withdraw" ? withdrawal("p1", version) : SUSPEND, {
        beforeBatch: () => {
          if (expected) return;
          db.exec(change);
          expected = untouched(db);
        },
      });
      check(`${label} before ${kind}: refused`, answer.status === 409, `${answer.status} ${answer.text}`);
      check(`${label} before ${kind}: no audit, receipt, rebuild or policy change`, expected !== "" && untouched(db) === expected);
    }
  }
}

async function others() {
  const db = seed();
  db.exec("INSERT INTO user_roles(id, user_id, role, scope_type, scope_id) VALUES ('own_admin','owner','admin','network','network')");
  const version = (await call(db, "owner", LIST)).body.items.find((row: any) => row.id === "p1").version;
  const self = await call(db, "owner", withdrawal("p1", version));
  check("an admin cannot withdraw their own proof", self.status === 403 && state(db, "p1") === "granted", `${self.status} ${self.text}`);

  const failRead = (adapter: any) => {
    const prepare = adapter.prepare;
    adapter.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (/FROM brand_proofs\b/.test(sql)) {
        statement.first = async () => { throw new Error("read failed"); };
        statement.all = async () => { throw new Error("read failed"); };
      }
      return statement;
    };
  };
  const failed = await call(db, "net", null, {}, failRead);
  check("a failed proof read is marked unavailable, not empty", failed.status === 200 && failed.body.brand_proofs?.unavailable === true, JSON.stringify(failed.body.brand_proofs));
  check("the rest of the dashboard still loads", failed.body.success === true && !!failed.body.pending_claims);
  const staff = await call(db, "staff", null, {}, failRead);
  check("staff never read proofs", staff.status === 200 && staff.body.brand_proofs === null);
  const page = await call(db, "net", { ...LIST, limit: 1, offset: 1 });
  check("paging returns one row of two", page.body.items.length === 1 && page.body.total === 2, page.text);
}

// A list answer that is failed or incomplete is never shown as data: not in the page load, not in a search.
async function malformedLists() {
  const complete = {
    id: "p1", target_slug: "dummy-p1", state: "granted", registration_number: null, cert_brand_name: "Dummy", decision_at: null,
    operation_token: null, material_generation: 1, activation_version: 0, updated_at: "2026-01-01 00:00:00",
  };
  const page = (...rows: any[]) => ({ success: true, results: rows });
  const change = (part: Record<string, unknown>) => page({ ...complete, ...part });
  const without = (key: string) => {
    const row: any = { ...complete };
    delete row[key];
    return page(row);
  };
  const cases: Array<[string, any, any?]> = [
    ["a failed read", { success: false, results: [] }],
    ["a read with no success flag", { results: [complete] }],
    ["no results array", { success: true }],
    ["an incomplete row", page({ id: "incomplete", state: "granted" })],
    ["more rows than asked for", page(...Array.from({ length: 21 }, (_, i) => ({ ...complete, id: `p${i}` })))],
    ["a null row", page(null)],
    ["a blank id", change({ id: "  " })],
    ["a blank slug", change({ target_slug: "" })],
    ["an unknown state", change({ state: "approved" })],
    ["no update time", change({ updated_at: null })],
    ["an impossible update time", change({ updated_at: "2026-02-30 00:00:00" })],
    ["generation zero", change({ material_generation: 0 })],
    ["a generation in text", change({ material_generation: "1" })],
    ["an unsafe generation", change({ material_generation: Number.MAX_SAFE_INTEGER + 1 })],
    ["a negative activation version", change({ activation_version: -1 })],
    ["a missing registration field", without("registration_number")],
    ["a missing brand field", without("cert_brand_name")],
    ["a missing decision field", without("decision_at")],
    ["a missing token field", without("operation_token")],
    ["a number as brand", change({ cert_brand_name: 5 })],
    ["a negative count", page(complete), { n: -1 }],
    ["no count row", page(complete), null],
  ];
  const answering = (rows: any, count?: any) => (adapter: any) => {
    const prepare = adapter.prepare;
    adapter.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (/FROM brand_proofs\b/.test(sql)) {
        statement.all = async () => rows;
        if (count !== undefined) statement.first = async () => count;
      }
      return statement;
    };
  };
  const db = seed();
  for (const [label, rows, count] of cases) {
    const posted = await call(db, "net", LIST, {}, answering(rows, count));
    check(`search with ${label} fails`, posted.status === 500 && posted.body.success === false && !("items" in posted.body), `${posted.status} ${posted.text.slice(0, 160)}`);
    const got = await call(db, "net", null, {}, answering(rows, count));
    check(`page load with ${label} is unavailable and keeps the other tabs`,
      got.status === 200 && got.body.success === true && got.body.brand_proofs?.unavailable === true && !("items" in got.body.brand_proofs)
      && !!got.body.pending_claims && !!got.body.pending_brand_submissions, JSON.stringify(got.body.brand_proofs)?.slice(0, 160));
  }
  const empty = answering({ success: true, results: [] }, { n: 0 });
  const posted = await call(db, "net", LIST, {}, empty);
  const got = await call(db, "net", null, {}, empty);
  check("a real empty page is an empty list", posted.status === 200 && posted.body.total === 0 && posted.body.items.length === 0
    && got.body.brand_proofs?.total === 0 && got.body.brand_proofs.items.length === 0, `${posted.text} ${JSON.stringify(got.body.brand_proofs)}`);
  for (const [label, updatedAt] of [["a SQL time", "2026-01-01 00:00:00"], ["a publisher time", "2026-01-01T00:00:00.000Z"]]) {
    const ok = await call(db, "net", LIST, {}, answering(change({ updated_at: updatedAt }), { n: 1 }));
    check(`a complete row with ${label} is listed`, ok.status === 200 && ok.body.items.length === 1 && ok.body.items[0].id === "p1", ok.text.slice(0, 160));
  }
}

async function main() {
  for (const test of [predicate, admins, denials, revokedBeforeWrite, others, malformedLists]) {
    try {
      await test();
    } catch (error: any) {
      check(`${test.name} ran`, false, String(error?.stack || error).slice(0, 600));
    }
  }
  done();
}
main();
