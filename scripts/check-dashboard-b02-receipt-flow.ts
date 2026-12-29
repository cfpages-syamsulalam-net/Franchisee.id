// @ts-nocheck -- offline test fixture, run with tsx
import { DatabaseSync } from "node:sqlite";
import { applySchema } from "./db-fixtures";

const SITE = "site_franchisee_id";
const db = new DatabaseSync(":memory:");
let failures = 0;
const check = (name, ok) => {
  console.log(ok ? "OK" : "FAIL", name);
  if (!ok) failures += 1;
};
const row = (q, ...a) => db.prepare(q).get(...a);
const run = (q, ...a) => db.prepare(q).run(...a);
const count = (t) => row("SELECT count(*) n FROM " + t).n;

const D = {
  prepare(sql) {
    let a = [];
    return {
      bind(...p) { a = p; return this; },
      async first() { return row(sql, ...a) ?? null; },
      async all() { return { success: true, results: db.prepare(sql).all(...a) }; },
      async run() { return { success: true, meta: run(sql, ...a) }; },
    };
  },
  async batch(items) {
    db.exec("SAVEPOINT stage");
    try {
      const out = [];
      for (const item of items) out.push(await item.run());
      db.exec("RELEASE stage");
      return out;
    } catch (error) {
      db.exec("ROLLBACK TO stage; RELEASE stage");
      throw error;
    }
  },
};

const user = {
  id: "u",
  primary_email: "one@example.invalid",
  clerk_user_id: "u1",
  status: "active",
  roles: [],
};
const other = { id: "w", primary_email: "three@example.invalid", status: "active", roles: [] };
const admin = { id: "v", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
let identity = user;
const id = require.resolve("../functions/_clerk-auth.js");
const real = require(id);
const fake = async (request, env, dbArg) => {
  if (!identity) {
    const error = new Error("Silakan login terlebih dahulu.");
    error.name = "AuthError";
    error.status = 401;
    error.code = "AUTH_REQUIRED";
    throw error;
  }
  return identity;
};
require.cache[id].exports = { ...real, requireD1User: fake, requireD1UserFast: fake };

const { onRequestGet, onRequestPost, onRequestPatch, onRequestDelete, onRequestPut } = require("../functions/premium-receipt-upload.js");
const { confirmPremiumPayment } = require("../functions/_profile-premium.js");
const { handleReviewPremiumPayment } = require("../functions/_dashboard-actions.js");
const { getPendingPremiumPayments } = require("../functions/_dashboard-queries.js");
const { loadReviewDetail } = require("../functions/_dashboard-review-detail.js");

const png = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

function makeBucket() {
  const writes = [];
  const reads = [];
  const objects = new Map();
  let mode = "ok";
  let onPut = null;
  const bucket = {
    writes,
    reads,
    objects,
    setMode(next) { mode = next; },
    setOnPut(fn) { onPut = fn; },
    async put(key, bytes) {
      writes.push(key);
      if (onPut) await onPut(key);
      if (mode === "throw") throw new Error("storage down");
      if (mode === "badack") return { key: "wrong/key" };
      objects.set(key, bytes);
      return { key, size: bytes.length };
    },
    async get(key) {
      reads.push(key);
      const bytes = objects.get(key);
      if (!bytes) return null;
      return { body: new Response(bytes).body, size: bytes.length };
    },
    async delete() {},
  };
  return bucket;
}

function uploadForm(orderId) {
  const form = new FormData();
  form.set("order_id", orderId);
  form.set("receipt", new File([png], "receipt.png", { type: "image/png" }));
  return new Request("https://local.invalid/premium-receipt-upload", { method: "POST", body: form });
}

async function main() {
  applySchema(db);
  db.exec(`
    INSERT INTO network_sites(id,domain,name,site_type) VALUES ('${SITE}','home.invalid','home','franchisee');
    INSERT INTO users(id,clerk_user_id,primary_email,status) VALUES
      ('u','u1','one@example.invalid','active'),
      ('w','w1','three@example.invalid','active'),
      ('v','v1','two@example.invalid','active');
    INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES ('role_v','v','admin','network','network');
    INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id) VALUES
      ('a','Alpha','alpha','${SITE}','free','FRANCHISOR','u'),
      ('other','Other','other','${SITE}','free','FRANCHISOR','w');
    INSERT INTO premium_orders(id,user_id,franchise_id,plan_code,unique_code,payable_amount,expires_at) VALUES
      ('one','u','a','p1',1,3000001,datetime('now','+1 day')),
      ('two','u','a','p2',2,3000002,datetime('now','+1 day')),
      ('three','u','a','p3',3,3000003,datetime('now','+1 day')),
      ('expired','u','a','p4',4,3000004,datetime('now','-1 day')),
      ('foreign','w','other','p5',5,3000005,datetime('now','+1 day'));
  `);

  const bucket = makeBucket();
  const env = { franchise_db: D, FRANCHISE_ASSETS_PRIVATE: bucket };

  // Method contract: upload is POST, read is GET, everything else 405.
  for (const [name, fn] of [["PATCH", onRequestPatch], ["DELETE", onRequestDelete], ["PUT", onRequestPut]]) {
    const response = await fn({ request: new Request("https://local.invalid/x", { method: name }), env });
    check("method " + name + " refused 405", response.status === 405);
  }

  // Invalid image rejected before any DB row or storage write.
  const invalidForm = new FormData();
  invalidForm.set("order_id", "one");
  invalidForm.set("receipt", new File(["not-an-image"], "fake.png", { type: "image/png" }));
  const invalidUpload = await onRequestPost({
    request: new Request("https://local.invalid/premium-receipt-upload", { method: "POST", body: invalidForm }),
    env,
  });
  check("malformed image rejected before storage", invalidUpload.status === 400 && bucket.writes.length === 0 && !count("franchise_assets"));

  // Another user's order and expired orders are refused with zero storage writes.
  identity = user;
  const foreignUpload = await onRequestPost({ request: uploadForm("foreign"), env });
  check("other user's order hidden 404", foreignUpload.status === 404 && bucket.writes.length === 0);
  identity = user;
  const expiredUpload = await onRequestPost({ request: uploadForm("expired"), env });
  check("expired order refused 409", expiredUpload.status === 409 && bucket.writes.length === 0);

  // Successful upload: private key only, active row, audit row, no public URL.
  const upload = await onRequestPost({ request: uploadForm("one"), env });
  const uploadBody = await upload.json();
  const assetOne = uploadBody.asset;
  check("valid upload accepted", upload.status === 200 && assetOne && assetOne.order_id === "one");
  const storedOne = row("SELECT * FROM franchise_assets WHERE id = ?", assetOne.id);
  check("no public URL or legacy URL stored", !storedOne.public_url && !storedOne.legacy_url && storedOne.r2_bucket === "FRANCHISE_ASSETS_PRIVATE");
  check("object key is immutable private receipt key", storedOne.r2_key === "premium-receipts/v1/one/" + assetOne.id + ".png");
  check("upload audited", count("audit_events WHERE action = 'premium.receipt.upload' AND entity_id = '" + assetOne.id + "'") === 1);
  check("upload response leaks no URL or key", !JSON.stringify(uploadBody).includes("http") && !JSON.stringify(uploadBody).includes("premium-receipts"));

  // Lost or uncertain acknowledgements never activate the asset.
  bucket.setMode("badack");
  const badAck = await onRequestPost({ request: uploadForm("one"), env });
  check("mismatched storage ack refused 503", badAck.status === 503);
  bucket.setMode("throw");
  const failedPut = await onRequestPost({ request: uploadForm("one"), env });
  check("storage failure refused 503", failedPut.status === 503);
  bucket.setMode("ok");
  const pendingRows = count("franchise_assets WHERE status = 'pending_review'");
  check("unacknowledged uploads stay pending, not active", pendingRows === 2 && count("franchise_assets WHERE status = 'active'") === 1);

  // Order expiring during the storage put aborts activation and discards that upload.
  bucket.setOnPut(async () => run("UPDATE premium_orders SET status = 'expired' WHERE id = 'two'"));
  const raced = await onRequestPost({ request: uploadForm("two"), env });
  bucket.setOnPut(null);
  check("expiry during put conflicts 409", raced.status === 409);
  check("raced upload not activated or audited", count("franchise_assets WHERE status = 'active'") === 1 && count("audit_events WHERE action = 'premium.receipt.upload'") === 1);
  check("raced upload discarded", count("franchise_assets WHERE franchise_id = 'a' AND status = 'pending_review'") === 2 && count("franchise_assets WHERE franchise_id = 'a' AND status = 'deleted'") === 1);

  // Reset raced fixtures; create a clean second order and upload for payment confirmation.
  db.exec("DELETE FROM franchise_assets WHERE status = 'pending_review'; UPDATE premium_orders SET status = 'pending_payment' WHERE id = 'two';");
  const uploadTwo = await onRequestPost({ request: uploadForm("two"), env });
  const { asset: assetTwo } = await uploadTwo.json();
  check("second upload accepted", uploadTwo.status === 200 && !!assetTwo);

  // Cross-order proof is rejected by confirmation and review.
  const crossConfirm = await confirmPremiumPayment(D, user, {
    order_id: "three",
    submitted_amount: 3000003,
    proof_asset_id: assetTwo.id,
    payer_name: "private-payer",
  });
  check("proof of another order refused at confirmation", crossConfirm.status === 400);
  db.exec(`
    INSERT INTO premium_payment_confirmations
      (id, order_id, user_id, franchise_id, payer_name, submitted_amount, proof_asset_id)
    VALUES ('conf_cross', 'three', 'u', 'a', 'private-payer', 3000003, '${assetTwo.id}');
  `);
  const hold = await handleReviewPremiumPayment(D, admin, { confirmation_id: "conf_cross", decision: "approve", notes: "x" });
  const heldBody = await hold.json();
  check("review holds unverifiable/cross-order proof", hold.status === 409 && heldBody.error === "PREMIUM_PROOF_UNVERIFIED");
  check("review hold performs no writes", row("SELECT review_status s, reviewed_by_user_id r FROM premium_payment_confirmations WHERE id = 'conf_cross'").s === "pending" && row("SELECT review_status, reviewed_by_user_id r FROM premium_payment_confirmations WHERE id = 'conf_cross'").r === null);

  const confirm = await confirmPremiumPayment(D, user, {
    order_id: "two",
    submitted_amount: 3000002,
    proof_asset_id: assetTwo.id,
    payer_name: "private-payer",
  });
  const confirmBody = await confirm.json();
  check("matching proof accepted at confirmation", confirm.status === 200);
  const confirmation = row("SELECT id FROM premium_payment_confirmations WHERE order_id = 'two' AND user_id = 'u'");
  check("confirmation stores proof link and order moves to submitted", !!confirmation && row("SELECT proof_asset_id p FROM premium_payment_confirmations WHERE id = ?", confirmation.id).p === assetTwo.id && row("SELECT status s FROM premium_orders WHERE id = 'two'").s === "confirmation_submitted");

  // Dashboard query exposes only an availability flag and confirmation id, never URLs.
  const pending = await getPendingPremiumPayments(D);
  const pendingRow = pending.find((item) => item.confirmation_id === confirmation.id);
  // The list is a summary; the proof flag belongs to the selected record.
  const selectedPayment = pendingRow ? (await loadReviewDetail(D, { kind: "payment", id: pendingRow.id, version: pendingRow.version })).detail : null;
  const serialized = JSON.stringify([pending, selectedPayment]);
  check("dashboard payload has proof flag and confirmation id", !!selectedPayment && Number(selectedPayment.proof_available) === 1 && !("proof_available" in pendingRow) && !("proof_url" in selectedPayment) && !("proof_mime_type" in selectedPayment));
  check("dashboard payload leaks no proof URL or key", !serialized.includes("premium-receipts") && !serialized.includes("r2_key"));

  // GET: payer and network admin read the exact bytes; others are denied with zero reads.
  identity = other;
  bucket.reads.length = 0;
  const denied = await onRequestGet({ request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmation.id), env });
  check("other user denied 403 with zero bucket reads", denied.status === 403 && bucket.reads.length === 0);
  const deniedBody = await denied.json();
  check("denial leaks no key or URL", !JSON.stringify(deniedBody).includes("premium-receipts") && !JSON.stringify(deniedBody).includes("r2_key"));

  identity = user;
  bucket.reads.length = 0;
  const download = await onRequestGet({ request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmation.id), env });
  const bytes = new Uint8Array(await download.arrayBuffer());
  check("payer receives exact bytes", download.status === 200 && bytes.length === png.length && bytes.every((b, i) => b === png[i]));
  check("download headers are safe", download.headers.get("content-type") === "image/png" && download.headers.get("cache-control") === "private, no-store" && download.headers.get("x-content-type-options") === "nosniff" && (download.headers.get("content-disposition") || "").startsWith("attachment;") && download.headers.get("content-security-policy") === "default-src 'none'; sandbox" && download.headers.get("content-length") === String(png.length));
  check("download reads only the verified object", bucket.reads.length === 1 && bucket.reads[0] === storedOne.r2_key.replace("one", "two").replace(assetOne.id, assetTwo.id));

  identity = admin;
  bucket.reads.length = 0;
  const adminDownload = await onRequestGet({ request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmation.id), env });
  check("network admin may download for review", adminDownload.status === 200 && (await adminDownload.arrayBuffer()).byteLength === png.length && bucket.reads.length === 1);

  // Legacy/stale proof states are refused before any bucket read.
  identity = user;
  run("UPDATE franchise_assets SET public_url = 'https://public.invalid/leak.png' WHERE id = ?", assetTwo.id);
  bucket.reads.length = 0;
  const legacy = await onRequestGet({ request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmation.id), env });
  check("public proof refused 409 with zero reads", legacy.status === 409 && bucket.reads.length === 0);
  run("UPDATE franchise_assets SET public_url = NULL, status = 'rejected' WHERE id = ?", assetTwo.id);
  bucket.reads.length = 0;
  const stale = await onRequestGet({ request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmation.id), env });
  check("inactive proof refused 409 with zero reads", stale.status === 409 && bucket.reads.length === 0);
  run("UPDATE franchise_assets SET status = 'active' WHERE id = ?", assetTwo.id);

  // Missing private binding refuses upload before parsing/storage.
  const noBindingEnv = { franchise_db: D };
  const noBinding = await onRequestPost({ request: uploadForm("one"), env: noBindingEnv });
  check("missing private binding refused 503", noBinding.status === 503);
  const noReadBinding = await onRequestGet({ request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + confirmation.id), env: noBindingEnv });
  check("missing private binding refused on read 503", noReadBinding.status === 503);

  console.log("failed", failures);
  if (failures) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.close());
