import { authErrorResponse, requireD1User } from "./_clerk-auth.js";
import { uploadCapReached } from "./_request-limits.js";
import { ownableFranchiseSql } from "./_ownership.js";
import { commitGuardStatements, decisionToken, networkAdminActorPredicate } from "./_review-guards.js";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import { logOperationEvent } from "./_telemetry.js";
import {
  MAX_RECEIPT_BYTES,
  RECEIPT_BUCKET,
  RECEIPT_MIME_TYPES,
  ReceiptRequestError,
  extensionFor,
  isValidReceipt,
  normalizeText,
  parseReceiptUpload,
  receiptAssetKey,
  verifyReceiptAsset,
  purgeReplacedReceipts,
} from "./_receipt-assets.js";

export { isValidReceipt, extensionFor, normalizeText };

export async function onRequestGet({ request, env }) {
  try {
    const db = getDb(env);
    const actor = await requireD1User(request, env, db);
    const url = new URL(request.url);
    const confirmationId = normalizeText(url.searchParams.get("confirmation_id") || url.searchParams.get("id") || "");
    if (!confirmationId || confirmationId.length > 180) {
      return receiptError("RECEIPT_INVALID_REQUEST", 400, "Permintaan bukti transfer tidak valid.");
    }
    const bucket = env.FRANCHISE_ASSETS_PRIVATE;
    if (!bucket) {
      return receiptError("RECEIPT_STORAGE_UNAVAILABLE", 503, "Penyimpanan bukti transfer tidak tersedia. Silakan coba lagi nanti.");
    }
    const row = await db
      .prepare(
        `SELECT c.id AS confirmation_id, c.order_id, c.user_id AS payer_user_id,
                c.franchise_id AS confirmation_franchise_id, c.proof_asset_id,
                o.user_id AS order_user_id, o.franchise_id AS order_franchise_id,
                a.id AS asset_id, a.franchise_id AS asset_franchise_id,
                a.uploaded_by_user_id AS asset_uploader_user_id, a.asset_type,
                a.r2_bucket, a.r2_key, a.public_url, a.legacy_url,
                a.status AS asset_status, a.mime_type, a.file_size_bytes,
                CASE WHEN ${networkAdminActorPredicate("viewer_role")} THEN 1 ELSE 0 END AS viewer_is_network_admin
         FROM premium_payment_confirmations c
         JOIN premium_orders o ON o.id = c.order_id
         LEFT JOIN franchise_assets a ON a.id = c.proof_asset_id
         WHERE c.id = ?
         LIMIT 1`,
      )
      .bind(actor.id, confirmationId)
      .first();
    if (!row) {
      return receiptError("RECEIPT_NOT_FOUND", 404, "Bukti transfer tidak ditemukan.");
    }
    const isPayer = row.payer_user_id === actor.id && row.order_user_id === actor.id;
    const isNetworkReviewer = Number(row.viewer_is_network_admin) === 1;
    if (!isPayer && !isNetworkReviewer) {
      return receiptError("RECEIPT_ACCESS_DENIED", 403, "Anda tidak berhak mengunduh bukti transfer ini.");
    }
    if (!row.proof_asset_id || row.payer_user_id !== row.order_user_id || row.confirmation_franchise_id !== row.order_franchise_id) {
      return receiptError("RECEIPT_UNAVAILABLE", 409, "Bukti transfer tidak dapat diakses.");
    }
    const verdict = verifyReceiptAsset(
      {
        id: row.asset_id,
        franchise_id: row.asset_franchise_id,
        uploaded_by_user_id: row.asset_uploader_user_id,
        asset_type: row.asset_type,
        r2_bucket: row.r2_bucket,
        r2_key: row.r2_key,
        public_url: row.public_url,
        legacy_url: row.legacy_url,
        status: row.asset_status,
        asset_status: row.asset_status,
        mime_type: row.mime_type,
        file_size_bytes: row.file_size_bytes,
      },
      {
        orderId: row.order_id,
        franchiseId: row.order_franchise_id,
        uploaderUserId: row.order_user_id,
      },
    );
    if (!verdict.ok) {
      return receiptError("RECEIPT_UNAVAILABLE", 409, "Bukti transfer tidak dapat diakses.");
    }

    let object;
    try {
      object = await bucket.get(row.r2_key);
    } catch {
      return receiptError("RECEIPT_STORAGE_UNAVAILABLE", 503, "Penyimpanan bukti transfer sedang tidak tersedia. Silakan coba lagi nanti.");
    }
    if (!object) {
      return receiptError("RECEIPT_NOT_FOUND", 404, "Bukti transfer tidak ditemukan.");
    }
    if (object.size !== undefined && Number(object.size) !== verdict.fileSizeBytes) {
      return receiptError("RECEIPT_UNAVAILABLE", 409, "Bukti transfer tidak dapat diakses.");
    }

    let payload;
    try {
      if (object.body && typeof object.body.getReader === "function") {
        payload = object.body;
      } else if (object.body && typeof object.body[Symbol.asyncIterator] === "function") {
        payload = object.body;
      } else if (object.body instanceof ArrayBuffer || ArrayBuffer.isView(object.body)) {
        payload = object.body;
      } else if (typeof object.arrayBuffer === "function") {
        payload = await object.arrayBuffer();
      } else if (typeof object.text === "function") {
        payload = await object.text();
      } else {
        return receiptError("RECEIPT_UNAVAILABLE", 409, "Bukti transfer tidak dapat diakses.");
      }
    } catch {
      return receiptError("RECEIPT_STORAGE_UNAVAILABLE", 503, "Penyimpanan bukti transfer sedang tidak tersedia. Silakan coba lagi nanti.");
    }

    const safeId = /^[A-Za-z0-9_-]{1,120}$/.test(confirmationId) ? confirmationId : "receipt";
    const filename = `bukti-transfer-${safeId}${verdict.extension}`;
    return new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": verdict.mimeType,
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(verdict.fileSizeBytes),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    await logOperationEvent(env.franchise_db, {
      eventType: "api.premium_receipt_download.failed",
      severity: "error",
      route: "/premium-receipt-upload",
      message: "RECEIPT_DOWNLOAD_FAILED",
    });
    return receiptError("RECEIPT_UNAVAILABLE", 500, "Bukti transfer belum bisa diunduh.");
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const db = getDb(env);
    const actor = await requireD1User(request, env, db);
    if (!env.FRANCHISE_ASSETS_PRIVATE) {
      return receiptError("RECEIPT_STORAGE_UNAVAILABLE", 503, "Penyimpanan bukti transfer tidak tersedia. Silakan coba lagi nanti.");
    }
    if (await uploadCapReached(request, env, actor)) {
      return receiptError("REQUEST_LIMIT", 429, "Batas unggah harian sudah tercapai. Coba lagi besok.");
    }
    const bucket = env.FRANCHISE_ASSETS_PRIVATE;
    let upload;
    try {
      upload = await parseReceiptUpload(request);
    } catch (error) {
      if (error instanceof ReceiptRequestError) {
        return receiptError(error.code, error.status, error.message);
      }
      throw error;
    }

    const order = await findEligibleOrder(db, upload.orderId, actor.id);
    if (!order) {
      const existingOrder = await db
        .prepare("SELECT id, user_id FROM premium_orders WHERE id = ? LIMIT 1")
        .bind(upload.orderId)
        .first();
      if (!existingOrder || existingOrder.user_id !== actor.id) {
        return receiptError("RECEIPT_ORDER_NOT_FOUND", 404, "Tagihan Premium tidak ditemukan.");
      }
      return receiptError("RECEIPT_ORDER_INELIGIBLE", 409, "Tagihan Premium ini tidak bisa dilampiri bukti transfer.");
    }

    const pending = await db
      .prepare("SELECT id FROM premium_payment_confirmations WHERE order_id = ? AND review_status = 'pending' LIMIT 1")
      .bind(order.id)
      .first();
    if (pending) {
      return receiptError("RECEIPT_ORDER_INELIGIBLE", 409, "Konfirmasi pembayaran sudah masuk dan sedang dicek.");
    }

    const extension = extensionFor(upload.mimeType);
    const assetId = `asset_${randomId()}`;
    const objectKey = receiptAssetKey(order.id, assetId, extension);
    const orderPrefix = receiptAssetKey(order.id, "", "");
    const eligibleOrderSql = `SELECT 1 FROM premium_orders o
      JOIN franchises f ON f.id = o.franchise_id
      JOIN users u ON u.id = o.user_id
      WHERE o.id = ? AND o.user_id = ? AND o.franchise_id = ?
        AND u.status = 'active'
        AND o.status IN ('pending_payment', 'confirmation_submitted')
        AND o.expires_at > CURRENT_TIMESTAMP
        AND (f.owner_user_id = ? OR EXISTS (
          SELECT 1 FROM franchisor_profiles fp
          WHERE fp.id = f.franchisor_profile_id AND fp.user_id = ?
        ))
        AND ${ownableFranchiseSql("f")}`;
    const noPendingConfirmationSql = "NOT EXISTS (SELECT 1 FROM premium_payment_confirmations pc WHERE pc.order_id = ? AND pc.review_status = 'pending')";

    const insertResult = await db
      .prepare(
        `INSERT INTO franchise_assets (
           id, franchise_id, uploaded_by_user_id, asset_type, r2_bucket, r2_key,
           public_url, legacy_url, mime_type, file_size_bytes, status, order_id
         )
         SELECT ?, ?, ?, 'document', ?, ?, NULL, NULL, ?, ?, 'pending_review', ?
         WHERE EXISTS (${eligibleOrderSql})
           AND ${noPendingConfirmationSql}`,
      )
      .bind(
        assetId, order.franchise_id, actor.id, RECEIPT_BUCKET, objectKey,
        upload.mimeType, upload.fileBytes.length, order.id,
        order.id, actor.id, order.franchise_id, actor.id, actor.id,
        order.id,
      )
      .run();
    if (Number(insertResult?.meta?.changes) !== 1) {
      return receiptError("RECEIPT_ORDER_INELIGIBLE", 409, "Tagihan Premium ini tidak bisa dilampiri bukti transfer.");
    }

    let putResult;
    try {
      putResult = await bucket.put(objectKey, upload.fileBytes, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: upload.mimeType },
        customMetadata: {
          franchise_id: order.franchise_id,
          order_id: order.id,
          uploaded_by_user_id: actor.id,
          asset_type: "premium_receipt",
          asset_id: assetId,
        },
      });
    } catch (error) {
      await logOperationEvent(env.franchise_db, {
        eventType: "api.premium_receipt_upload.storage_failed",
        severity: "error",
        route: "/premium-receipt-upload",
        message: "RECEIPT_STORAGE_PUT_FAILED",
        entityType: "franchise_assets",
        entityId: assetId,
      });
      return receiptError("RECEIPT_STORAGE_UNAVAILABLE", 503, "Penyimpanan bukti transfer gagal. Silakan coba lagi.");
    }
    if (!putResult || putResult.key !== objectKey || Number(putResult.size) !== upload.fileBytes.length) {
      await logOperationEvent(env.franchise_db, {
        eventType: "api.premium_receipt_upload.storage_uncertain",
        severity: "error",
        route: "/premium-receipt-upload",
        message: "storage acknowledgement missing or mismatched",
        entityType: "franchise_assets",
        entityId: assetId,
      });
      return receiptError("RECEIPT_STORAGE_UNCERTAIN", 503, "Penyimpanan bukti transfer belum terkonfirmasi. Silakan coba lagi.");
    }

    const activate = db
      .prepare(
        `UPDATE franchise_assets
         SET status = 'active', updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'pending_review' AND asset_type = 'document'
           AND r2_bucket = ? AND r2_key = ? AND uploaded_by_user_id = ?
           AND franchise_id = ? AND mime_type = ? AND file_size_bytes = ?
           AND public_url IS NULL AND legacy_url IS NULL
           AND EXISTS (${eligibleOrderSql})
           AND ${noPendingConfirmationSql}`,
      )
      .bind(
        assetId, RECEIPT_BUCKET, objectKey, actor.id,
        order.franchise_id, upload.mimeType, upload.fileBytes.length,
        order.id, actor.id, order.franchise_id, actor.id, actor.id,
        order.id,
      );
    const auditId = `audit_${randomId()}`;
    const audit = db
      .prepare(
        `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
         SELECT ?, ?, ?, 'premium.receipt.upload', 'franchise_assets', ?, ?
         WHERE EXISTS (
           SELECT 1 FROM franchise_assets a
           WHERE a.id = ? AND a.status = 'active' AND a.r2_bucket = ? AND a.r2_key = ?
         )`,
      )
      .bind(
        auditId,
        actor.id,
        SITE_FRANCHISEE_ID,
        assetId,
        JSON.stringify({
          franchise_id: order.franchise_id,
          order_id: order.id,
          brand_name: order.brand_name,
          has_proof: true,
        }),
        assetId,
        RECEIPT_BUCKET,
        objectKey,
      );
    // The batch commits only if the whole result is there: this exact private asset, still payable, and its audit.
    const committed = `EXISTS (
        SELECT 1 FROM franchise_assets a
        WHERE a.id = ? AND a.uploaded_by_user_id = ? AND a.franchise_id = ? AND a.status = 'active'
          AND a.asset_type = 'document' AND a.r2_bucket = ? AND a.r2_key = ?
          AND a.public_url IS NULL AND a.legacy_url IS NULL AND a.mime_type = ? AND a.file_size_bytes = ?
      )
      AND EXISTS (${eligibleOrderSql})
      AND ${noPendingConfirmationSql}
      AND EXISTS (
        SELECT 1 FROM audit_events e
        WHERE e.id = ? AND e.action = 'premium.receipt.upload' AND e.entity_type = 'franchise_assets'
          AND e.entity_id = ? AND e.actor_user_id = ?
      )`;
    const supersedePrior = db
      .prepare(
        `UPDATE franchise_assets
         SET status = 'rejected', order_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE franchise_id = ? AND asset_type = 'document' AND r2_bucket = ? AND status = 'active'
           AND id <> ?
           AND (order_id = ? OR (order_id IS NULL AND substr(r2_key, 1, ?) = ?))
        `,
      )
      .bind(order.id, order.franchise_id, RECEIPT_BUCKET, assetId, order.id, orderPrefix.length, orderPrefix);
    let results = null;
    try {
      results = await db.batch([
        activate,
        audit,
        supersedePrior,
        ...commitGuardStatements(db, decisionToken(), committed, [
          assetId, actor.id, order.franchise_id, RECEIPT_BUCKET, objectKey, upload.mimeType, upload.fileBytes.length,
          order.id, actor.id, order.franchise_id, actor.id, actor.id,
          order.id,
          auditId, assetId, actor.id,
        ]),
      ]);
    } catch (error) {
      if (!/review_commit_guards|CHECK constraint/.test(String(error?.message || ""))) throw error;
    }
    const activated = Number(results?.[0]?.meta?.changes) === 1;
    const audited = Number(results?.[1]?.meta?.changes) === 1;
    if (!activated || !audited) {
      // Nothing was activated, so this upload is discarded like a replaced receipt.
      await db
        .prepare("UPDATE franchise_assets SET status = 'rejected', order_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_review'")
        .bind(order.id, assetId)
        .run()
        .then(() => purgeReplacedReceipts(db, bucket))
        .catch(() => {});
      await logOperationEvent(env.franchise_db, {
        eventType: "api.premium_receipt_upload.activation_conflict",
        severity: "error",
        route: "/premium-receipt-upload",
        message: "receipt activation conflict",
        entityType: "franchise_assets",
        entityId: assetId,
      });
      return receiptError("RECEIPT_ACTIVATION_CONFLICT", 409, "Bukti transfer tidak bisa diaktifkan karena tagihan sudah berubah. Silakan muat ulang halaman.");
    }
    await purgeReplacedReceipts(db, bucket).catch(() => {});

    return jsonResponse({
      success: true,
      asset: {
        id: assetId,
        franchise_id: order.franchise_id,
        order_id: order.id,
        mime_type: upload.mimeType,
        file_size_bytes: upload.fileBytes.length,
      },
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    await logOperationEvent(env.franchise_db, {
      eventType: "api.premium_receipt_upload.failed",
      severity: "error",
      route: "/premium-receipt-upload",
      message: "RECEIPT_UPLOAD_FAILED",
    });
    return receiptError("RECEIPT_STORAGE_FAILED", 500, "Bukti transfer belum bisa diunggah.");
  }
}

async function findEligibleOrder(db, orderId, userId) {
  return db
    .prepare(
      `SELECT o.id, o.franchise_id, f.brand_name, f.slug
       FROM premium_orders o
       JOIN franchises f ON f.id = o.franchise_id
       JOIN users u ON u.id = o.user_id
       WHERE o.id = ?
         AND o.user_id = ?
         AND u.status = 'active'
         AND o.status IN ('pending_payment', 'confirmation_submitted')
         AND o.expires_at > CURRENT_TIMESTAMP
         AND (f.owner_user_id = ? OR EXISTS (
           SELECT 1 FROM franchisor_profiles fp
           WHERE fp.id = f.franchisor_profile_id AND fp.user_id = ?
         ))
         AND ${ownableFranchiseSql("f")}
       LIMIT 1`,
    )
    .bind(orderId, userId, userId, userId)
    .first();
}

export async function onRequestPatch() {
  return methodNotAllowedResponse();
}

export async function onRequestDelete() {
  return methodNotAllowedResponse();
}

export async function onRequestPut() {
  return methodNotAllowedResponse();
}

function getDb(env) {
  if (!env.franchise_db) throw new Error("Upload belum siap. Silakan coba lagi nanti.");
  return env.franchise_db;
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return Math.random().toString(36).slice(2, 12);
}

function receiptError(code, status, message) {
  return jsonResponse(
    { success: false, error: code, code, message },
    { status },
  );
}

function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(init.headers || {}),
    },
  });
}

function methodNotAllowedResponse() {
  return jsonResponse(
    {
      success: false,
      error: "METHOD_NOT_ALLOWED",
      message: "Metode ini tidak didukung. Gunakan POST untuk mengunggah atau GET untuk mengunduh bukti transfer.",
    },
    { status: 405, headers: { Allow: "GET, POST" } },
  );
}
