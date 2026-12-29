// @ts-nocheck -- offline test fixture, run with tsx
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { applySchema } from "./db-fixtures";

const SITE = "site_franchisee_id";
const db = new DatabaseSync(":memory:");
const row = (q: string, ...a: any[]) => db.prepare(q).get(...a) as any;
const run = (q: string, ...a: any[]) => db.prepare(q).run(...a);
const rows = (q: string, ...a: any[]) => db.prepare(q).all(...a) as any[];
let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(ok ? "OK" : "FAIL", name);
  if (!ok) failures++;
};

globalThis.fetch = (async () => {
  throw new Error("offline");
}) as any;

const D = {
  prepare(sql: string) {
    let args: any[] = [];
    return {
      bind(...params: any[]) {
        args = params;
        return this;
      },
      async first() {
        return row(sql, ...args) ?? null;
      },
      async all() {
        return { success: true, results: rows(sql, ...args) };
      },
      async run() {
        return { success: true, meta: run(sql, ...args) };
      },
    };
  },
  async batch(items: any[]) {
    db.exec("SAVEPOINT stage");
    try {
      const result = [];
      for (const item of items) result.push(await item.run());
      db.exec("RELEASE stage");
      return result;
    } catch (error) {
      db.exec("ROLLBACK TO stage; RELEASE stage");
      throw error;
    }
  },
};

const networkAdmin = { id: "v", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
const siteAdmin = { id: "v", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] };
const staff = { id: "v", roles: [{ role: "staff", scope_type: "site", scope_id: SITE, site_id: SITE }] };
let identity: any = networkAdmin;

const authId = require.resolve("../functions/_clerk-auth.js");
const realAuth = require(authId);
const fake = async () => identity;
require.cache[authId]!.exports = { ...realAuth, requireD1User: fake, requireD1UserFast: fake };
const { onRequestPost } = require("../functions/dashboard-data.js");

const env = { franchise_db: D };

async function post(payload: Record<string, unknown>) {
  return onRequestPost({
    request: new Request("https://local.invalid/dashboard-data", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    env,
  });
}

const actions = [
  {
    name: "update_payment_method",
    payload: {
      action: "update_payment_method",
      code: "manual_bca",
      label: "Transfer BCA",
      provider: "BCA",
      account_name: "PT Dummy",
      account_number: "1234567890",
      is_active: true,
    },
    changed: () => row("SELECT label FROM payment_methods WHERE code = 'manual_bca'")?.label === "Transfer BCA",
    before: () => row("SELECT label FROM payment_methods WHERE code = 'manual_bca'")?.label ?? null,
  },
  {
    name: "manage_notification_email",
    payload: { action: "manage_notification_email", email_id: "mail_1", email_action: "cancel" },
    changed: () => row("SELECT status FROM notification_email_queue WHERE id = 'mail_1'")?.status === "cancelled",
    before: () => row("SELECT status FROM notification_email_queue WHERE id = 'mail_1'")?.status ?? null,
  },
  {
    name: "update_premium_settings",
    payload: { action: "update_premium_settings", grace_period_days: 7 },
    changed: () =>
      Number(row("SELECT value_number FROM premium_settings WHERE setting_key = 'grace_period_days'")?.value_number) === 7,
    before: () => row("SELECT value_number FROM premium_settings WHERE setting_key = 'grace_period_days'")?.value_number ?? null,
  },
  {
    name: "review_premium_payment",
    payload: { action: "review_premium_payment", confirmation_id: "conf_1", decision: "reject", notes: "dummy" },
    changed: () => row("SELECT review_status FROM premium_payment_confirmations WHERE id = 'conf_1'")?.review_status === "rejected",
    before: () => row("SELECT review_status FROM premium_payment_confirmations WHERE id = 'conf_1'")?.review_status ?? null,
  },
];

async function resetFixtures() {
  db.exec(`
    DELETE FROM payment_methods WHERE code = 'manual_bca';
    DELETE FROM notification_email_queue WHERE id = 'mail_1';
    DELETE FROM premium_settings;
    DELETE FROM premium_payment_confirmations WHERE id = 'conf_1';
    DELETE FROM user_roles;
  `);
  db.exec(`
    INSERT INTO network_sites(id, domain, name, site_type) VALUES ('${SITE}', 'home.invalid', 'home', 'franchisee')
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO users(id, clerk_user_id, primary_email) VALUES ('v', 'v1', 'admin@example.invalid')
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO user_roles(id, user_id, role, scope_type, scope_id)
      VALUES ('ur_v', 'v', 'admin', 'network', 'network');
    INSERT INTO franchises(id, brand_name, slug, source_site_id, status, source_sheet, raw_payload)
      VALUES ('fr1', 'Alpha', 'alpha', '${SITE}', 'free', 'FRANCHISOR', '{}')
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO notification_email_queue(id, to_email, subject, body_text, category, status)
      VALUES ('mail_1', 'to@example.invalid', 'Hello', 'Body', 'premium', 'pending');
    INSERT INTO premium_orders(id, user_id, franchise_id, unique_code, payable_amount, status, expires_at)
      VALUES ('order_1', 'v', 'fr1', 991, 3000000, 'confirmation_submitted', datetime('now', '+1 day'))
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO franchise_assets(id, franchise_id, uploaded_by_user_id, asset_type, r2_bucket, r2_key, mime_type, file_size_bytes, status)
      VALUES ('proof_1', 'fr1', 'v', 'document', 'FRANCHISE_ASSETS_PRIVATE', 'premium-receipts/v1/order_1/proof_1.png', 'image/png', 123, 'active')
      ON CONFLICT(id) DO NOTHING;
    INSERT INTO premium_payment_confirmations(
      id, order_id, franchise_id, user_id, submitted_amount, proof_asset_id, review_status, payer_name
    ) VALUES ('conf_1', 'order_1', 'fr1', 'v', 3000000, 'proof_1', 'pending', 'Dummy Payer');
  `);
}

async function main() {
  applySchema(db);

  const requiredTables = ["payment_methods", "notification_email_queue", "premium_settings", "audit_events"];
  for (const table of requiredTables) {
    const found = rows("SELECT name FROM sqlite_master WHERE type='table' AND name=?", table);
    assert.equal(found.length, 1, `missing table ${table}`);
  }

  for (const action of actions) {
    for (const [label, actor] of [
      ["site admin", siteAdmin],
      ["staff", staff],
    ] as const) {
      await resetFixtures();
      const before = action.before();
      identity = actor;
      const res = await post(action.payload);
      const body = await res.json();
      check(
        `${action.name} refuses ${label} with 403 NETWORK_ADMIN_REQUIRED before effects`,
        res.status === 403 && body?.error === "NETWORK_ADMIN_REQUIRED" && action.before() === before,
      );
    }

    await resetFixtures();
    identity = networkAdmin;
    const res = await post(action.payload);
    const body = await res.json();
    check(
      `${action.name} succeeds for network admin`,
      res.status === 200 && body?.success === true && action.changed() === true,
    );
  }

  await resetFixtures();
  identity = networkAdmin;
  const okSettings = await post({ action: "update_premium_settings", grace_period_days: 9 });
  check(
    "local premium settings change commits for network admin",
    okSettings.status === 200 && Number(row("SELECT value_number FROM premium_settings WHERE setting_key = 'grace_period_days'")?.value_number) === 9,
  );
  identity = siteAdmin;
  const revoked = await post({ action: "update_premium_settings", grace_period_days: 4 });
  check(
    "revoked grant (site admin) is refused and leaves committed value",
    revoked.status === 403 &&
      (await revoked.json())?.error === "NETWORK_ADMIN_REQUIRED" &&
      Number(row("SELECT value_number FROM premium_settings WHERE setting_key = 'grace_period_days'")?.value_number) === 9,
  );

  console.log(`failures=${failures}`);
  if (failures > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
