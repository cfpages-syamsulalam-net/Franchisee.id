// @ts-nocheck -- offline test fixture, run with tsx
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { applySchema } from "./db-fixtures";

const SITE = "site_franchisee_id";
const SITES = ["site_franchisee_id", "site_franchise_id", "site_franchisor_id", "site_waralaba_id"];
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

let beforeBatch: (() => void) | null = null;
let postHookSnapshot: string | null = null;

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
    if (beforeBatch) {
      const fn = beforeBatch;
      beforeBatch = null;
      fn();
    }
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

const SNAPSHOT_TABLES = [
  "audit_events",
  "payment_methods",
  "notification_email_queue",
  "premium_settings",
  "premium_payment_confirmations",
  "premium_orders",
  "franchise_subscriptions",
  "franchise_site_publications",
  "franchises",
  "premium_notifications",
  "premium_funnel_events",
  "site_rebuild_requests",
  "site_publish_state",
];

function snapshot() {
  const data: Record<string, string[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    data[table] = rows(`SELECT * FROM ${table}`)
      .map((r) => JSON.stringify(r))
      .sort();
  }
  return JSON.stringify(data);
}

function arm(mutation: () => void) {
  postHookSnapshot = null;
  beforeBatch = () => {
    mutation();
    postHookSnapshot = snapshot();
  };
}

const networkAdmin = { id: "v", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
let identity: any = networkAdmin;

const authId = require.resolve("../functions/_clerk-auth.js");
const realAuth = require(authId);
const fake = async () => identity;
require.cache[authId]!.exports = { ...realAuth, requireD1User: fake, requireD1UserFast: fake };
const { onRequestPost } = require("../functions/dashboard-data.js");

const env = {
  franchise_db: D,
  FRANCHISE_ASSETS_PRIVATE: {
    async get(key: string) {
      if (key !== "premium-receipts/v1/order_1/proof_1.png") return null;
      return { size: 123, body: new Response(new Uint8Array(123)).body };
    },
  },
};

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

function clearAll() {
  for (const table of [
    "audit_events",
    "site_rebuild_requests",
    "site_publish_state",
    "premium_funnel_events",
    "premium_notifications",
    "notification_email_queue",
    "franchise_site_publications",
    "franchise_subscriptions",
    "premium_payment_confirmations",
    "premium_orders",
    "premium_settings",
    "payment_methods",
    "franchise_assets",
    "franchises",
    "user_roles",
    "users",
  ]) {
    db.exec(`DELETE FROM ${table}`);
  }
}

function seedIdentity() {
  db.exec(`
    INSERT INTO users(id, clerk_user_id, primary_email, status)
      VALUES ('v', 'v1', 'admin@example.invalid', 'active');
    INSERT INTO user_roles(id, user_id, role, scope_type, scope_id)
      VALUES ('ur_v', 'v', 'admin', 'network', 'network');
    INSERT INTO franchises(id, brand_name, slug, source_site_id, status, source_sheet, raw_payload)
      VALUES ('fr1', 'Alpha', 'alpha', '${SITE}', 'free', 'FRANCHISOR', '{}');
  `);
}

function resetPaymentMethod() {
  clearAll();
  seedIdentity();
  db.exec(`
    INSERT INTO payment_methods(id, code, method_type, label, account_name, account_number, provider, instructions, sort_order, is_active, updated_at)
      VALUES ('payment_method_manual_bca', 'manual_bca', 'bank_transfer', 'Transfer BCA', 'PT Dummy', '1234567890', 'BCA', '', 10, 1, '2026-01-01 00:00:00');
  `);
}

function resetEmail(status = "pending") {
  clearAll();
  seedIdentity();
  db.exec(`
    INSERT INTO notification_email_queue(id, to_email, subject, body_text, category, status, updated_at)
      VALUES ('mail_1', 'to@example.invalid', 'Hello', 'Body', 'premium', '${status}', '2026-01-01 00:00:00');
  `);
}

function resetSettings() {
  clearAll();
  seedIdentity();
  db.exec(`
    INSERT INTO premium_settings(setting_key, value_number, value_text, updated_by_user_id, updated_at)
      VALUES ('grace_period_days', 3, NULL, 'v', '2026-01-01 00:00:00');
  `);
}

function resetPaymentReview() {
  clearAll();
  seedIdentity();
  db.exec(`
    INSERT INTO premium_orders(id, user_id, franchise_id, unique_code, payable_amount, status, expires_at, updated_at)
      VALUES ('order_1', 'v', 'fr1', 991, 3000000, 'confirmation_submitted', datetime('now', '+1 day'), '2026-01-01 00:00:00');
    INSERT INTO franchise_assets(id, franchise_id, uploaded_by_user_id, asset_type, r2_bucket, r2_key, mime_type, file_size_bytes, status)
      VALUES ('proof_1', 'fr1', 'v', 'document', 'FRANCHISE_ASSETS_PRIVATE', 'premium-receipts/v1/order_1/proof_1.png', 'image/png', 123, 'active');
    INSERT INTO premium_payment_confirmations(
      id, order_id, franchise_id, user_id, submitted_amount, proof_asset_id, review_status, payer_name, updated_at
    ) VALUES ('conf_1', 'order_1', 'fr1', 'v', 3000000, 'proof_1', 'pending', 'Dummy Payer', '2026-01-01 00:00:00');
  `);
}

const paymentPayload = {
  action: "update_payment_method",
  code: "manual_bca",
  label: "Transfer BCA Baru",
  provider: "BCA",
  account_name: "PT Dummy",
  account_number: "1234567890",
  is_active: true,
};
const emailCancelPayload = { action: "manage_notification_email", email_id: "mail_1", email_action: "cancel" };
const settingsPayload = { action: "update_premium_settings", grace_period_days: 7 };
const reviewApprovePayload = { action: "review_premium_payment", confirmation_id: "conf_1", decision: "approve", notes: "verified" };

type ActionCase = {
  name: string;
  reset: () => void;
  payload: Record<string, unknown>;
  conflictError: string;
  staleMutation: () => void;
  assertSuccess: () => boolean;
};

const actions: ActionCase[] = [
  {
    name: "update_payment_method",
    reset: resetPaymentMethod,
    payload: paymentPayload,
    conflictError: "PAYMENT_METHOD_CONFLICT",
    staleMutation: () => {
      db.exec(`UPDATE payment_methods SET label = 'Concurrent', updated_at = '2000-01-01 00:00:00' WHERE code = 'manual_bca'`);
    },
    assertSuccess: () =>
      row("SELECT label FROM payment_methods WHERE code = 'manual_bca'")?.label === "Transfer BCA Baru" &&
      row("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'dashboard.payment_method.update'")?.n === 1,
  },
  {
    name: "manage_notification_email",
    reset: () => resetEmail("pending"),
    payload: emailCancelPayload,
    conflictError: "EMAIL_QUEUE_CONFLICT",
    staleMutation: () => {
      db.exec(`UPDATE notification_email_queue SET status = 'sent', updated_at = '2000-01-01 00:00:00' WHERE id = 'mail_1'`);
    },
    assertSuccess: () =>
      row("SELECT status FROM notification_email_queue WHERE id = 'mail_1'")?.status === "cancelled" &&
      row("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'premium.email.cancel'")?.n === 1,
  },
  {
    name: "update_premium_settings",
    reset: resetSettings,
    payload: settingsPayload,
    conflictError: "PREMIUM_SETTINGS_CONFLICT",
    staleMutation: () => {
      db.exec(`UPDATE premium_settings SET value_number = 5, updated_at = '2000-01-01 00:00:00' WHERE setting_key = 'grace_period_days'`);
    },
    assertSuccess: () =>
      Number(row("SELECT value_number FROM premium_settings WHERE setting_key = 'grace_period_days'")?.value_number) === 7 &&
      row("SELECT updated_by_user_id FROM premium_settings WHERE setting_key = 'grace_period_days'")?.updated_by_user_id === "v" &&
      row("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'premium.settings.update'")?.n === 1,
  },
  {
    name: "review_premium_payment",
    reset: resetPaymentReview,
    payload: reviewApprovePayload,
    conflictError: "PREMIUM_CONFIRMATION_CONFLICT",
    staleMutation: () => {
      db.exec(`UPDATE premium_orders SET status = 'cancelled', updated_at = '2000-01-01 00:00:00' WHERE id = 'order_1'`);
    },
    assertSuccess: () => {
      const conf = row("SELECT review_status, reviewed_by_user_id FROM premium_payment_confirmations WHERE id = 'conf_1'");
      const order = row("SELECT status FROM premium_orders WHERE id = 'order_1'");
      return (
        conf?.review_status === "approved" &&
        conf?.reviewed_by_user_id === "v" &&
        order?.status === "paid" &&
        row("SELECT COUNT(*) AS n FROM franchise_subscriptions WHERE source_order_id = 'order_1'")?.n === 1 &&
        row("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'premium.payment.approve'")?.n === 1 &&
        row("SELECT COUNT(*) AS n FROM premium_funnel_events")?.n === 2 &&
        row("SELECT COUNT(*) AS n FROM premium_notifications")?.n === 2 &&
        row("SELECT COUNT(*) AS n FROM notification_email_queue")?.n === 1
      );
    },
  },
];

async function main() {
  applySchema(db);
  for (const siteId of SITES) {
    run(
      "INSERT INTO network_sites(id, domain, name, site_type) VALUES (?, ?, ?, 'franchisee') ON CONFLICT(id) DO NOTHING",
      siteId,
      `${siteId}.invalid`,
      siteId,
    );
  }

  for (const action of actions) {
    for (const [label, mutation] of [
      ["revoked grant", () => db.exec(`DELETE FROM user_roles WHERE id = 'ur_v'`)],
      ["suspended user", () => db.exec(`UPDATE users SET status = 'suspended' WHERE id = 'v'`)],
    ] as const) {
      action.reset();
      identity = networkAdmin;
      arm(mutation);
      const res = await post(action.payload);
      const body = await res.json();
      const unchanged = postHookSnapshot !== null && snapshot() === postHookSnapshot;
      check(
        `${action.name} refuses ${label} before commit with 403 ADMIN_ACCESS_REVOKED and no effects`,
        res.status === 403 && body?.error === "ADMIN_ACCESS_REVOKED" && unchanged,
      );
    }

    action.reset();
    identity = networkAdmin;
    arm(action.staleMutation);
    const staleRes = await post(action.payload);
    const staleBody = await staleRes.json();
    const staleUnchanged = postHookSnapshot !== null && snapshot() === postHookSnapshot;
    check(
      `${action.name} refuses unchanged/stale target with 409 ${action.conflictError} and no effects`,
      staleRes.status === 409 && staleBody?.error === action.conflictError && staleUnchanged,
    );

    action.reset();
    identity = networkAdmin;
    beforeBatch = null;
    postHookSnapshot = null;
    const okRes = await post(action.payload);
    const okBody = await okRes.json();
    check(
      `${action.name} succeeds for active network admin`,
      okRes.status === 200 && okBody?.success === true && action.assertSuccess(),
    );
  }

  resetEmail("failed");
  identity = networkAdmin;
  arm(() => db.exec(`UPDATE users SET status = 'suspended' WHERE id = 'v'`));
  const retryRes = await post({ action: "manage_notification_email", email_id: "mail_1", email_action: "retry" });
  const retryBody = await retryRes.json();
  check(
    "manage_notification_email retry refuses suspended user with 403 ADMIN_ACCESS_REVOKED and no effects",
    retryRes.status === 403 &&
      retryBody?.error === "ADMIN_ACCESS_REVOKED" &&
      postHookSnapshot !== null &&
      snapshot() === postHookSnapshot,
  );

  console.log(`failures=${failures}`);
  if (failures > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
