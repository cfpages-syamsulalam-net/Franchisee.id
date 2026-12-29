// Offline check for Flow B: franchisor uploads a premium receipt, opens it again, staff reviews it.
// Run with: pnpm exec tsx scripts/check-receipt-flow.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { FIXTURES } from "./_receipt-fixtures";
import { createSchemaDb } from "./db-fixtures";
import { d1, testActor } from "./_review-fixture";

function makeDb() {
  const db = createSchemaDb(path.resolve(__dirname, "..", "fixtures", "live-schema.sql"));
  db.exec("INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES ('site_franchisee_id','home.invalid','home','franchisee')");
  return db;
}

const authPath = require.resolve("../functions/_clerk-auth.js");
const realAuth = require(authPath);
let identity: any = testActor();
const fakeRequireD1User = async () => {
  if (!identity) throw new realAuth.AuthError("Silakan login terlebih dahulu.", 401, "AUTH_REQUIRED");
  return identity;
};
require.cache[authPath]!.exports = { ...realAuth, requireD1User: fakeRequireD1User, requireD1UserFast: fakeRequireD1User };

const receipts = require("../functions/premium-receipt-upload.js");
const { confirmPremiumPayment } = require("../functions/_profile-premium.js");
const { handleReviewPremiumPayment } = require("../functions/_dashboard-actions.js");
const { getPendingPremiumPayments } = require("../functions/_dashboard-queries.js");
const { loadReviewDetail } = require("../functions/_dashboard-review-detail.js");
const { loadProfileData } = require("../functions/_profile-read-model.js");

const png = FIXTURES.png;
const admin = { id: "v", primary_email: "two@example.invalid", status: "active", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
const staff = { id: "s", primary_email: "staff@example.invalid", status: "active", roles: [{ role: "staff", scope_type: "network", scope_id: "network" }] };

function seed() {
  const db = makeDb();
  db.exec(`
    INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES
      ('site_franchisee_id','home.invalid','home','franchisee'),
      ('site_franchise_id','a.invalid','a','directory'),
      ('site_franchisor_id','b.invalid','b','franchisor'),
      ('site_waralaba_id','c.invalid','c','waralaba');
    INSERT INTO users(id,clerk_user_id,primary_email,status) VALUES
      ('u','u1','one@example.invalid','active'),
      ('w','w1','three@example.invalid','active'),
      ('v','v1','two@example.invalid','active'),
      ('s','s1','staff@example.invalid','active');
    INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES
      ('role_v','v','admin','network','network'),
      ('role_s','s','staff','network','network');
    INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id) VALUES
      ('a','Alpha','alpha','site_franchisee_id','free','FRANCHISOR','u'),
      ('other','Other','other','site_franchisee_id','free','FRANCHISOR','w');
    INSERT INTO premium_orders(id,user_id,franchise_id,plan_code,unique_code,payable_amount,expires_at) VALUES
      ('one','u','a','p1',1,3000001,datetime('now','+1 day')),
      ('two','u','a','p2',2,3000002,datetime('now','+1 day')),
      ('old','u','a','p3',3,3000003,datetime('now','+1 day')),
      ('erased','u','a','p4',4,3000004,datetime('now','+1 day'));
  `);
  return db;
}

function makeBucket() {
  const writes: string[] = [];
  const deleted: string[] = [];
  const objects = new Map<string, Uint8Array>();
  return {
    writes,
    deleted,
    objects,
    async put(key: string, bytes: Uint8Array) {
      writes.push(key);
      objects.set(key, bytes);
      return { key, size: bytes.length };
    },
    async get(key: string) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return { body: new Response(bytes as Uint8Array<ArrayBuffer>).body, size: bytes.length };
    },
    async delete(keys: string | string[]) {
      for (const key of [keys].flat()) {
        deleted.push(key);
        objects.delete(key);
      }
    },
  };
}

function uploadForm(orderId: string, bytes: Uint8Array = png) {
  const form = new FormData();
  form.set("order_id", orderId);
  form.set("receipt", new File([bytes as Uint8Array<ArrayBuffer>], "receipt.png", { type: "image/png" }));
  return new Request("https://local.invalid/premium-receipt-upload", { method: "POST", body: form });
}

async function upload(env: any, orderId: string, bytes: Uint8Array = png) {
  identity = testActor();
  const response = await receipts.onRequestPost({ request: uploadForm(orderId, bytes), env });
  return { status: response.status, body: (await response.json()) as any };
}

async function download(env: any, confirmationId: string, actor: any) {
  identity = actor;
  const response = await receipts.onRequestGet({
    request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmationId),
    env,
  });
  return {
    status: response.status,
    response,
    body: response.headers.get("content-type")?.includes("json") ? await response.clone().json() : null,
  };
}

async function checkHappyPath() {
  const db = seed();
  const bucket = makeBucket();
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const up = await upload(env, "one");
  assert.equal(up.status, 200);
  const assetId = up.body.asset.id;
  const assetRow = db.prepare("SELECT * FROM franchise_assets WHERE id = ?").get(assetId) as any;
  assert.equal(assetRow.r2_bucket, "FRANCHISE_ASSETS_PRIVATE");
  assert.equal(assetRow.public_url, null);
  assert.equal(assetRow.order_id, "one", "receipt asset must store its order_id link");

  const confirm = await confirmPremiumPayment(wrapped, testActor(), {
    order_id: "one",
    submitted_amount: 3000001,
    proof_asset_id: assetId,
    payer_name: "Payer",
  });
  const confirmBody = (await confirm.json()) as any;
  assert.equal(confirm.status, 200, JSON.stringify(confirmBody));
  const confirmation = db.prepare("SELECT id FROM premium_payment_confirmations WHERE order_id = 'one'").get() as any;
  assert.ok(confirmation?.id);

  const profileBeforeReview = await loadProfileData(wrapped, testActor() as never);
  const profileOrder = profileBeforeReview.premium_membership.orders.find((order: any) => order.id === "one");
  assert.equal(profileOrder.confirmation_id, confirmation.id);
  assert.equal(Number(profileOrder.proof_available), 1);
  assert.ok(!JSON.stringify(profileBeforeReview.premium_membership).includes("proof_asset_id"));
  assert.ok(!JSON.stringify(profileBeforeReview.premium_membership).includes("premium-receipts/"));

  const payerGet = await download(env, confirmation.id, testActor());
  assert.equal(payerGet.status, 200);
  const bytes = new Uint8Array(await payerGet.response.arrayBuffer());
  assert.equal(bytes.length, png.length);
  assert.equal((await download(env, confirmation.id, testActor("w", "three@example.invalid"))).status, 403);
  assert.equal((await download(env, confirmation.id, admin)).status, 200);
  assert.equal((await download(env, confirmation.id, staff)).status, 403);

  const pending = await getPendingPremiumPayments(wrapped);
  const summary = pending.find((row: any) => row.confirmation_id === confirmation.id);
  assert.ok(summary, "pending payment row missing from dashboard list");
  const detailResult = await loadReviewDetail(wrapped, { kind: "payment", id: summary.id, version: summary.version });
  assert.equal(detailResult.state, "ready");
  assert.equal(Number(detailResult.detail.proof_available), 1);

  let staffError: any = null;
  try {
    await handleReviewPremiumPayment(wrapped, staff, { confirmation_id: confirmation.id, decision: "approve", notes: "" }, env);
  } catch (error) {
    staffError = error;
  }
  assert.equal(staffError?.status, 403);

  const approved = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "approve", notes: "checked" }, env);
  assert.equal(approved.status, 200);
  assert.equal(db.prepare("SELECT status FROM premium_orders WHERE id = 'one'").get()!.status, "paid");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM franchise_subscriptions WHERE source_order_id = 'one'").get()!.n, 1);
  assert.equal(db.prepare("SELECT verification_tier FROM franchises WHERE id = 'a'").get()!.verification_tier, "premium");
  console.log("OK Flow B happy path upload -> confirm -> payer/admin download -> approve");

  // Browser contract.
  const windowObj: any = {};
  const sandbox: any = { window: windowObj, console, Number, Date };
  runInNewContext(fs.readFileSync("js/profile-premium.js", "utf8"), sandbox);
  const renderer = windowObj.FranchiseProfilePremium.createProfileRenderer(
    {
      selectedFranchiseId: "a",
      premiumBusyId: "",
      data: {
        owned_franchises: [{ id: "a", brand_name: "Alpha" }],
        premium_membership: {
          plan: { yearly_price: 3000000, network_sites: ["franchisee.id"] },
          orders: [
            {
              id: "premium_order_1",
              franchise_id: "a",
              status: "confirmation_submitted",
              payable_amount: 3000001,
              unique_code: 1,
              payment: { payable_amount: 3000001, unique_code: "001" },
              confirmation_id: confirmation.id,
              confirmation_status: "pending",
              proof_available: 1,
            },
          ],
          subscriptions: [],
        },
      },
    },
    {
      attr: (v: any) => String(v ?? ""),
      escapeHtml: (v: any) => String(v ?? ""),
      formatFullRupiah: (v: any) => String(v ?? ""),
      emptyInline: () => "",
    },
  );
  assert.ok(renderer.membershipPanel().includes(`data-download-receipt="${confirmation.id}"`));
  const rendererForm = windowObj.FranchiseProfilePremium.createProfileRenderer(
    {
      selectedFranchiseId: "a",
      premiumBusyId: "",
      data: {
        owned_franchises: [{ id: "a", brand_name: "Alpha" }],
        premium_membership: {
          plan: { yearly_price: 3000000, network_sites: ["franchisee.id"] },
          orders: [
            {
              id: "premium_order_2",
              franchise_id: "a",
              status: "pending_payment",
              payable_amount: 3000002,
              unique_code: 2,
              payment: { payable_amount: 3000002, unique_code: "002" },
            },
          ],
          subscriptions: [],
        },
      },
    },
    {
      attr: (v: any) => String(v ?? ""),
      escapeHtml: (v: any) => String(v ?? ""),
      formatFullRupiah: (v: any) => String(v ?? ""),
      emptyInline: () => "",
    },
  );
  const formHtml = rendererForm.membershipPanel();
  for (const field of ['name="order_id"', 'name="payer_name"', 'name="payer_bank"', 'name="submitted_amount"', 'name="submitted_paid_at"', 'name="notes"', 'name="receipt"']) {
    assert.ok(formHtml.includes(field), `profile form missing ${field}`);
  }
  assert.equal((await download(env, confirmation.id, null)).status, 401);
  console.log("OK Flow B profile receipt UI render and signed-out boundary");
}

// B4: a second upload before confirmation replaces the first (one active receipt, old object removed).
async function checkReplacementUpload() {
  const db = seed();
  const bucket = makeBucket();
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const first = await upload(env, "two");
  assert.equal(first.status, 200);
  const firstId = first.body.asset.id;
  const second = await upload(env, "two");
  assert.equal(second.status, 200);
  const secondId = second.body.asset.id;
  assert.notEqual(firstId, secondId);

  const rows = db.prepare("SELECT id, status, order_id FROM franchise_assets WHERE franchise_id = 'a' AND asset_type = 'document' ORDER BY id").all() as any[];
  const active = rows.filter((row) => row.status === "active");
  assert.equal(active.length, 1, "only the replacement receipt may stay active");
  assert.equal(active[0].id, secondId);
  assert.equal(active[0].order_id, "two");
  assert.equal(rows.find((row) => row.id === firstId)!.status, "deleted");
  const firstKey = `premium-receipts/v1/two/${firstId}.png`;
  assert.ok(bucket.deleted.includes(firstKey), "replaced receipt object is removed from private storage");
  assert.equal(bucket.objects.has(firstKey), false);

  const confirm = await confirmPremiumPayment(wrapped, testActor(), {
    order_id: "two",
    submitted_amount: 3000002,
    proof_asset_id: secondId,
  });
  assert.equal(confirm.status, 200, "replacement receipt can be confirmed");
  const confirmation = db.prepare("SELECT id FROM premium_payment_confirmations WHERE order_id = 'two'").get() as any;
  const rejected = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "reject", notes: "not found" }, env);
  assert.equal(rejected.status, 200);
  assert.equal(db.prepare("SELECT status FROM premium_orders WHERE id = 'two'").get()!.status, "rejected");
  console.log("OK Flow B replacement upload leaves one active receipt and confirms; valid reject works");
}

// A failed delete of a replaced receipt is remembered and retried by the next step on the same order.
async function checkFailedDeleteIsRetried() {
  const db = seed();
  const bucket = makeBucket();
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const first = await upload(env, "two");
  const firstKey = `premium-receipts/v1/two/${first.body.asset.id}.png`;
  const remove = bucket.delete.bind(bucket);
  bucket.delete = async () => { throw new Error("storage down"); };
  const second = await upload(env, "two");
  assert.equal(second.status, 200, "a failed delete must not fail the upload");
  const status = () => (db.prepare("SELECT status FROM franchise_assets WHERE id = ?").get(first.body.asset.id) as any).status;
  assert.equal(status(), "rejected");
  assert.equal(bucket.objects.has(firstKey), true);

  bucket.delete = remove;
  await confirmPremiumPayment(wrapped, testActor(), { order_id: "two", submitted_amount: 3000002, proof_asset_id: second.body.asset.id });
  const confirmation = db.prepare("SELECT id FROM premium_payment_confirmations WHERE order_id = 'two'").get() as any;
  const decided = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "reject", notes: "x" }, env);
  assert.equal(decided.status, 200);
  assert.equal(status(), "deleted");
  assert.equal(bucket.objects.has(firstKey), false);
  assert.equal(bucket.objects.size, 1, "the current receipt is kept");
  console.log("OK Flow B failed receipt delete is retried");
}

// The first receipt is confirmed while a second upload is still writing: the second is refused and leaves nothing.
async function checkConfirmDuringSecondUpload() {
  const db = seed();
  const bucket = makeBucket();
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const first = await upload(env, "two");
  const put = bucket.put.bind(bucket);
  bucket.put = async (key: string, bytes: Uint8Array) => {
    const result = await put(key, bytes);
    const confirmed = await confirmPremiumPayment(wrapped, testActor(), { order_id: "two", submitted_amount: 3000002, proof_asset_id: first.body.asset.id });
    assert.equal(confirmed.status, 200);
    return result;
  };
  const second = await upload(env, "two");
  assert.equal(second.status, 409);
  assert.equal(bucket.objects.size, 1, "the refused upload leaves no stored file");
  assert.equal(bucket.objects.has(`premium-receipts/v1/two/${first.body.asset.id}.png`), true);
  const rows = db.prepare("SELECT status FROM franchise_assets WHERE franchise_id = 'a' AND asset_type = 'document' ORDER BY status").all() as any[];
  assert.deepEqual(rows.map((row) => row.status), ["active", "deleted"]);
  console.log("OK Flow B upload refused by a confirmation leaves no file");
}

// Six replacements during a storage outage are all deleted by the next step after it recovers.
async function checkOutageBacklogIsCleared() {
  const db = seed();
  const bucket = makeBucket();
  const env = { franchise_db: d1(db), FRANCHISE_ASSETS_PRIVATE: bucket };
  const remove = bucket.delete.bind(bucket);
  bucket.delete = async () => { throw new Error("storage down"); };
  for (let i = 0; i < 7; i += 1) assert.equal((await upload(env, "two")).status, 200);
  assert.equal(bucket.objects.size, 7);
  bucket.delete = remove;
  assert.equal((await upload(env, "two")).status, 200);
  assert.equal(bucket.objects.size, 1, "the whole backlog is cleared, not only part of it");
  console.log("OK Flow B backlog of failed receipt deletes is cleared");
}

// B4 concurrency: two uploads both start before either activates; the second must delete the first object.
async function checkConcurrentReplacementUpload() {
  const db = seed();
  const bucket = makeBucket();
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const originalPut = bucket.put.bind(bucket);
  bucket.put = async (key: string, bytes: Uint8Array) => {
    const result = await originalPut(key, bytes);
    arrived += 1;
    if (arrived === 2) release();
    await gate;
    return result;
  };
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const [first, second] = await Promise.all([upload(env, "two"), upload(env, "two")]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const rows = db.prepare("SELECT id, r2_key, status FROM franchise_assets WHERE franchise_id = 'a' AND asset_type = 'document' ORDER BY id").all() as any[];
  const active = rows.filter((row) => row.status === "active");
  assert.equal(active.length, 1, "concurrent uploads must leave one active receipt row");
  assert.equal(bucket.objects.size, 1, "concurrent uploads must leave only the active receipt object in storage");
  assert.equal(bucket.objects.has(active[0].r2_key), true);
  // Both uploads may delete the same replaced object; deleting twice is harmless.
  assert.equal(new Set(bucket.deleted).size, 1, "only the superseded receipt object is deleted from storage");
  assert.equal(bucket.deleted.includes(active[0].r2_key), false);
  console.log("OK Flow B concurrent replacement upload keeps one active row and deletes the losing object");
}

// B1: approval must verify the private receipt object exists and matches its recorded size; reject stays independent.
async function checkApprovalRequiresStoredObject() {
  const db = seed();
  const bucket = makeBucket();
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const up = await upload(env, "one");
  assert.equal(up.status, 200);
  const assetId = up.body.asset.id;
  const asset = db.prepare("SELECT r2_key, file_size_bytes FROM franchise_assets WHERE id = ?").get(assetId) as any;
  const confirm = await confirmPremiumPayment(wrapped, testActor(), { order_id: "one", submitted_amount: 3000001, proof_asset_id: assetId });
  assert.equal(confirm.status, 200);
  const confirmation = db.prepare("SELECT id FROM premium_payment_confirmations WHERE order_id = 'one'").get() as any;

  bucket.objects.delete(asset.r2_key);
  const missing = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "approve", notes: "checked" }, env);
  const missingBody = (await missing.json()) as any;
  assert.equal(missing.status, 409, "approval refuses an active receipt row whose private object is missing");
  assert.equal(missingBody.error, "PREMIUM_PROOF_UNVERIFIED");
  assert.equal(db.prepare("SELECT status FROM premium_orders WHERE id = 'one'").get()!.status, "confirmation_submitted");
  assert.equal(db.prepare("SELECT review_status FROM premium_payment_confirmations WHERE id = ?").get(confirmation.id)!.review_status, "pending");

  bucket.objects.set(asset.r2_key, new Uint8Array(Math.max(1, Number(asset.file_size_bytes) - 1)));
  const sizeMismatch = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "approve", notes: "checked" }, env);
  assert.equal(sizeMismatch.status, 409, "approval refuses a private object whose size differs from the recorded size");
  assert.equal(db.prepare("SELECT status FROM premium_orders WHERE id = 'one'").get()!.status, "confirmation_submitted");

  const noBucket = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "approve", notes: "checked" }, {});
  assert.equal(noBucket.status, 503, "approval refuses when the private bucket is unavailable");

  const rejected = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmation.id, decision: "reject", notes: "missing object" }, env);
  assert.equal(rejected.status, 200, "rejection does not depend on storage");
  assert.equal(db.prepare("SELECT status FROM premium_orders WHERE id = 'one'").get()!.status, "rejected");
  assert.equal(db.prepare("SELECT review_status FROM premium_payment_confirmations WHERE id = ?").get(confirmation.id)!.review_status, "rejected");
  console.log("OK Flow B approval verifies stored object presence and size; reject ignores storage");
}

// B1: rejecting an unreadable/legacy/erased receipt works; approving still requires a readable one.
async function checkUnreadableReceiptReject() {
  const db = seed();
  const bucket = makeBucket();
  const wrapped = d1(db);
  const env = { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: bucket };
  const legacyKey = "premium-receipts/alpha/old/1700000000-old.png";
  db.exec(`
    INSERT INTO franchise_assets(id,franchise_id,uploaded_by_user_id,asset_type,r2_bucket,r2_key,public_url,legacy_url,mime_type,file_size_bytes,status,order_id)
    VALUES ('legacy_asset','a','u','document','FRANCHISE_ASSETS','${legacyKey}','https://assets.invalid/${legacyKey}',NULL,'image/png',${png.length},'active','old');
    INSERT INTO premium_payment_confirmations(id,order_id,user_id,franchise_id,payer_name,submitted_amount,proof_asset_id,review_status)
    VALUES ('c_old','old','u','a','Payer',3000003,'legacy_asset','pending');
    UPDATE premium_orders SET status='confirmation_submitted' WHERE id='old';

    INSERT INTO franchise_assets(id,franchise_id,uploaded_by_user_id,asset_type,r2_bucket,r2_key,public_url,legacy_url,mime_type,file_size_bytes,status,order_id)
    VALUES ('erased_asset','a','u','document','FRANCHISE_ASSETS_PRIVATE','premium-receipts/v1/erased/erased_asset.png',NULL,NULL,'image/png',${png.length},'deleted','erased');
    INSERT INTO premium_payment_confirmations(id,order_id,user_id,franchise_id,payer_name,submitted_amount,proof_asset_id,review_status)
    VALUES ('c_erased','erased','u','a','Payer',3000004,'erased_asset','pending');
    UPDATE premium_orders SET status='confirmation_submitted' WHERE id='erased';
  `);

  for (const [label, confirmationId, orderId] of [
    ["legacy public-shape receipt", "c_old", "old"],
    ["erased receipt asset", "c_erased", "erased"],
  ] as const) {
    const approve = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmationId, decision: "approve", notes: "checked" }, env);
    const approveBody = (await approve.json()) as any;
    assert.equal(approve.status, 409, `${label}: approve must still require a readable receipt`);
    assert.equal(approveBody.error, "PREMIUM_PROOF_UNVERIFIED");
    assert.equal(db.prepare("SELECT review_status FROM premium_payment_confirmations WHERE id = ?").get(confirmationId)!.review_status, "pending");

    const reject = await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: confirmationId, decision: "reject", notes: "cannot verify" }, env);
    assert.equal(reject.status, 200, `${label}: reject must not need a readable receipt`);
    assert.equal(db.prepare("SELECT review_status FROM premium_payment_confirmations WHERE id = ?").get(confirmationId)!.review_status, "rejected");
    assert.equal(db.prepare("SELECT status FROM premium_orders WHERE id = ?").get(orderId)!.status, "rejected");
  }
  console.log("OK Flow B unreadable legacy/erased receipt: reject works, approve still refused");
}

async function main() {
  await checkHappyPath();
  await checkReplacementUpload();
  await checkFailedDeleteIsRetried();
  await checkConfirmDuringSecondUpload();
  await checkOutageBacklogIsCleared();
  await checkConcurrentReplacementUpload();
  await checkApprovalRequiresStoredObject();
  await checkUnreadableReceiptReject();
  console.log("receipt flow checks passed");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    require.cache[authPath]!.exports = realAuth;
  });
