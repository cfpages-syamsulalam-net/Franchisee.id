import { activeActorStatements, ownedListingStatements } from "./_active-actor.js";
import { z } from "zod";
import { ownableFranchiseSql } from "./_ownership.js";
import { RECEIPT_BUCKET, receiptAssetKey, verifyReceiptAsset } from "./_receipt-assets.js";
import { commitGuardStatements } from "./_review-guards.js";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import {
  PREMIUM_BASE_AMOUNT,
  PREMIUM_ORDER_WINDOW_HOURS,
  PREMIUM_PLAN_CODE,
  PREMIUM_RENEWAL_WINDOW_DAYS,
  nextPremiumUniqueCode,
  normalizeSubmittedAmount,
  payableAmount,
  paymentInstructions,
  premiumConfirmationId,
  premiumOrderId,
} from "./_premium.js";
import {
  createPremiumNotification,
  loadActivePaymentMethod,
  loadPremiumNotifications,
  notifyAdmins,
  premiumOrderPricing,
  premiumReadinessForListing,
  queueAdminPremiumEmails,
  queueNotificationEmail,
  recordPremiumEvent,
  textOrNull,
} from "./_premium-ops.js";
import { auditStatement, jsonResponse, randomId } from "./_dashboard-utils.js";

const PREMIUM_MEMBERSHIP_QUERY_CHUNK_SIZE = 80;

export const CreatePremiumOrderSchema = z.object({
  action: z.literal("create_premium_order"),
  franchise_id: z.string().trim().min(3).max(120),
});

export const ConfirmPremiumPaymentSchema = z.object({
  action: z.literal("confirm_premium_payment"),
  order_id: z.string().trim().min(3).max(160),
  payer_name: optionalText(160),
  payer_bank: optionalText(80),
  submitted_amount: z.union([z.string(), z.number()]),
  submitted_paid_at: optionalText(80),
  notes: optionalText(1200),
  proof_asset_id: optionalText(180),
});

export async function createPremiumOrder(db, actor, data) {
  const listing = await loadOwnedListingForPremium(db, actor, data.franchise_id);
  if (!listing) {
    return jsonResponse({ success: false, message: "Listing tidak ditemukan atau belum terhubung dengan akun Anda." }, { status: 404 });
  }

  const active = await db
    .prepare(
      `SELECT id, status, ends_at
       FROM franchise_subscriptions
       WHERE franchise_id = ? AND status = 'active' AND ends_at > CURRENT_TIMESTAMP
       ORDER BY ends_at DESC
       LIMIT 1`,
    )
    .bind(listing.id)
    .first();
  if (active && !isRenewableSubscription(active)) {
    return jsonResponse({
      success: false,
      message: `Premium masih aktif sampai ${active.ends_at}. Renewal bisa dibuat mendekati masa berakhir.`,
      active_subscription: active,
    }, { status: 409 });
  }

  const existing = await db
    .prepare(
      `SELECT o.*, f.brand_name
       FROM premium_orders o
       JOIN franchises f ON f.id = o.franchise_id
       WHERE o.user_id = ?
         AND o.franchise_id = ?
         AND o.status IN ('pending_payment', 'confirmation_submitted')
         AND o.expires_at > CURRENT_TIMESTAMP
       ORDER BY o.created_at DESC
       LIMIT 1`,
    )
    .bind(actor.id, listing.id)
    .first();
  if (existing) {
    return jsonResponse({ success: true, order: await serializePremiumOrder(db, existing), reused: true });
  }

  const code = await nextPremiumUniqueCode(db);
  const pricing = await premiumOrderPricing(db, actor, listing);
  const amount = payableAmount(code, pricing.base_amount, pricing.discount_amount);
  const orderId = premiumOrderId(randomId);
  await db.batch([
    db
      .prepare(
        `INSERT INTO premium_orders (
          id, user_id, franchise_id, plan_code, base_amount, unique_code, payable_amount,
          currency, status, payment_method, payment_provider, expires_at, discount_amount, discount_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'IDR', 'pending_payment', 'bank_transfer', 'manual_bca', datetime('now', ?), ?, ?)`,
      )
      .bind(
        orderId,
        actor.id,
        listing.id,
        PREMIUM_PLAN_CODE,
        pricing.base_amount,
        code,
        amount,
        `+${PREMIUM_ORDER_WINDOW_HOURS} hours`,
        pricing.discount_amount,
        pricing.discount_reason,
      ),
    auditStatement(db, "premium.order.create", "premium_orders", orderId, {
      franchise_id: listing.id,
      brand_name: listing.brand_name,
      payable_amount: amount,
      discount_amount: pricing.discount_amount,
      discount_reason: pricing.discount_reason,
      renewal_for_subscription_id: active?.id || null,
    }, actor.id),
    ...activeActorStatements(db, actor.id),
    ...ownedListingStatements(db, listing.id, actor.id),
  ]);

  await recordPremiumEvent(db, {
    event_type: "premium_order_created",
    user_id: actor.id,
    franchise_id: listing.id,
    order_id: orderId,
    surface: "profile",
    metadata: { brand_name: listing.brand_name },
  });

  const order = await db
    .prepare(
      `SELECT o.*, f.brand_name
       FROM premium_orders o
       JOIN franchises f ON f.id = o.franchise_id
       WHERE o.id = ?
       LIMIT 1`,
    )
    .bind(orderId)
    .first();
  return jsonResponse({ success: true, order: await serializePremiumOrder(db, order), reused: false });
}

export async function confirmPremiumPayment(db, actor, data) {
  const amount = normalizeSubmittedAmount(data.submitted_amount);
  if (!amount) return jsonResponse({ success: false, message: "Isi nominal transfer yang sudah dibayar." }, { status: 400 });

  const order = await db
    .prepare(
      `SELECT o.*, f.brand_name,
              CASE WHEN o.expires_at > CURRENT_TIMESTAMP THEN 1 ELSE 0 END AS is_unexpired
       FROM premium_orders o
       JOIN franchises f ON f.id = o.franchise_id
       WHERE o.id = ? AND o.user_id = ?
       LIMIT 1`,
    )
    .bind(data.order_id, actor.id)
    .first();
  if (!order) return jsonResponse({ success: false, message: "Order Premium tidak ditemukan." }, { status: 404 });
  if (!["pending_payment", "confirmation_submitted"].includes(order.status)) {
    return jsonResponse({ success: false, message: "Order ini sudah selesai atau tidak aktif." }, { status: 409 });
  }
  if (Number(order.is_unexpired) !== 1) {
    return jsonResponse({ success: false, code: "PREMIUM_ORDER_EXPIRED", message: "Order ini sudah kedaluwarsa. Buat tagihan baru terlebih dahulu." }, { status: 409 });
  }

  const proofAssetId = textOrNull(data.proof_asset_id);
  let proof = null;
  let proofKey = null;
  if (proofAssetId) {
    const asset = await db
      .prepare(
        `SELECT id, franchise_id, uploaded_by_user_id, asset_type, r2_bucket, r2_key,
                public_url, legacy_url, status, mime_type, file_size_bytes
         FROM franchise_assets
         WHERE id = ?
         LIMIT 1`,
      )
      .bind(proofAssetId)
      .first();
    const verdict = verifyReceiptAsset(asset, {
      orderId: order.id,
      franchiseId: order.franchise_id,
      uploaderUserId: actor.id,
    });
    if (!verdict.ok) {
      return jsonResponse({ success: false, code: "PREMIUM_PROOF_INVALID", message: "Bukti pembayaran tidak valid untuk tagihan ini." }, { status: 400 });
    }
    proof = verdict;
    proofKey = receiptAssetKey(order.id, proofAssetId, verdict.extension);
  }

  const existing = await db
    .prepare(
      `SELECT id
       FROM premium_payment_confirmations
       WHERE order_id = ? AND review_status = 'pending'
       LIMIT 1`,
    )
    .bind(order.id)
    .first();
  if (existing) {
    return jsonResponse({ success: false, code: "PREMIUM_CONFIRMATION_PENDING", message: "Konfirmasi pembayaran sudah masuk dan sedang dicek." }, { status: 409 });
  }

  const confirmationId = premiumConfirmationId(randomId);
  const baseWhere = `EXISTS (
      SELECT 1 FROM premium_orders o
      JOIN users u ON u.id = o.user_id
      WHERE o.id = ? AND o.user_id = ? AND o.franchise_id = ?
        AND u.status = 'active'
        AND o.status IN ('pending_payment', 'confirmation_submitted')
        AND o.expires_at > CURRENT_TIMESTAMP
    )
    AND NOT EXISTS (
      SELECT 1 FROM premium_payment_confirmations pc
      WHERE pc.order_id = ? AND pc.review_status = 'pending'
    )`;
  const proofWhere = `EXISTS (
      SELECT 1 FROM franchise_assets a
      WHERE a.id = ? AND a.uploaded_by_user_id = ? AND a.franchise_id = ?
        AND a.asset_type = 'document' AND a.r2_bucket = ?
        AND a.r2_key = ? AND a.public_url IS NULL AND a.legacy_url IS NULL
        AND a.status = 'active' AND a.mime_type = ? AND a.file_size_bytes = ?
    )`;
  const versionWhere = `EXISTS (
      SELECT 1 FROM premium_orders o
      JOIN users u ON u.id = o.user_id
      WHERE o.id = ? AND o.user_id = ? AND o.franchise_id = ?
        AND o.status = ? AND o.updated_at IS ?
        AND o.expires_at > CURRENT_TIMESTAMP
        AND u.status = 'active'
    )`;
  const versionParams = [order.id, actor.id, order.franchise_id, order.status, order.updated_at];
  const insertSql = proof
    ? `INSERT INTO premium_payment_confirmations (
         id, order_id, user_id, franchise_id, payer_name, payer_bank,
         submitted_amount, submitted_paid_at, proof_asset_id, notes
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${baseWhere} AND ${proofWhere}`
    : `INSERT INTO premium_payment_confirmations (
         id, order_id, user_id, franchise_id, payer_name, payer_bank,
         submitted_amount, submitted_paid_at, proof_asset_id, notes
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${baseWhere}`;
  const insertParams = [
    confirmationId,
    order.id,
    actor.id,
    order.franchise_id,
    textOrNull(data.payer_name),
    textOrNull(data.payer_bank),
    amount,
    textOrNull(data.submitted_paid_at),
    proofAssetId,
    textOrNull(data.notes),
    order.id,
    actor.id,
    order.franchise_id,
    order.id,
    ...(proof
      ? [proofAssetId, actor.id, order.franchise_id, RECEIPT_BUCKET, proofKey, proof.mimeType, proof.fileSizeBytes]
      : []),
  ];
  const updateOrder = db
    .prepare(
      `UPDATE premium_orders
       SET status = 'confirmation_submitted', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND user_id = ? AND franchise_id = ?
         AND status = ? AND updated_at IS ?
         AND status IN ('pending_payment', 'confirmation_submitted')
         AND expires_at > CURRENT_TIMESTAMP
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = premium_orders.user_id AND u.status = 'active')`,
    )
    .bind(...versionParams);
  const auditId = `audit_${randomId()}`;
  const audit = db
    .prepare(
      `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
       SELECT ?, ?, ?, 'premium.payment.confirm', 'premium_orders', ?, ?
       WHERE EXISTS (
         SELECT 1 FROM premium_payment_confirmations c
         JOIN premium_orders o ON o.id = c.order_id
         WHERE c.id = ? AND c.order_id = ? AND c.user_id = ? AND o.status = 'confirmation_submitted'
       )`,
    )
    .bind(
      auditId,
      actor.id,
      SITE_FRANCHISEE_ID,
      order.id,
      JSON.stringify({
        confirmation_id: confirmationId,
        franchise_id: order.franchise_id,
        submitted_amount: amount,
        expected_amount: order.payable_amount,
        has_proof: Boolean(proofAssetId),
      }),
      confirmationId,
      order.id,
      actor.id,
    );
  const commitToken = `premium_confirm_${confirmationId}`;
  const invariantSql = proof ? `${versionWhere} AND ${baseWhere} AND ${proofWhere}` : `${versionWhere} AND ${baseWhere}`;
  const invariantParams = [
    ...versionParams,
    order.id,
    actor.id,
    order.franchise_id,
    order.id,
    ...(proof ? [proofAssetId, actor.id, order.franchise_id, RECEIPT_BUCKET, proofKey, proof.mimeType, proof.fileSizeBytes] : []),
  ];
  // Checked again after the writes: this one pending confirmation, the submitted order and the audit all exist,
  // or none of them is kept.
  const committedSql = `EXISTS (
      SELECT 1 FROM premium_payment_confirmations c
      WHERE c.id = ? AND c.order_id = ? AND c.user_id = ? AND c.franchise_id = ?
        AND c.submitted_amount = ? AND c.proof_asset_id IS ? AND c.review_status = 'pending'
    )
    AND (SELECT COUNT(*) FROM premium_payment_confirmations pc WHERE pc.order_id = ? AND pc.review_status = 'pending') = 1
    AND EXISTS (
      SELECT 1 FROM premium_orders o
      WHERE o.id = ? AND o.user_id = ? AND o.franchise_id = ? AND o.status = 'confirmation_submitted'
    )
    AND EXISTS (
      SELECT 1 FROM audit_events e
      WHERE e.id = ? AND e.action = 'premium.payment.confirm' AND e.entity_type = 'premium_orders'
        AND e.entity_id = ? AND e.actor_user_id = ?
    )${proof ? ` AND ${proofWhere}` : ""}`;
  const committedParams = [
    confirmationId, order.id, actor.id, order.franchise_id, amount, proofAssetId,
    order.id,
    order.id, actor.id, order.franchise_id,
    auditId, order.id, actor.id,
    ...(proof ? [proofAssetId, actor.id, order.franchise_id, RECEIPT_BUCKET, proofKey, proof.mimeType, proof.fileSizeBytes] : []),
  ];
  let results;
  try {
    results = await db.batch([
      ...commitGuardStatements(db, commitToken, invariantSql, invariantParams),
      db.prepare(insertSql).bind(...insertParams),
      updateOrder,
      audit,
      ...commitGuardStatements(db, `${commitToken}_done`, committedSql, committedParams),
    ]);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint|constraint failed/i.test(String(error?.message || ""))) {
      return jsonResponse({ success: false, code: "PREMIUM_CONFIRMATION_CONFLICT", message: "Status tagihan berubah. Muat ulang halaman lalu coba lagi." }, { status: 409 });
    }
    throw error;
  }
  const inserted = Number(results?.[2]?.meta?.changes) === 1;
  const updated = Number(results?.[3]?.meta?.changes) === 1;
  const audited = Number(results?.[4]?.meta?.changes) === 1;
  if (!inserted || !updated || !audited) {
    return jsonResponse({ success: false, code: "PREMIUM_CONFIRMATION_CONFLICT", message: "Status tagihan berubah. Muat ulang halaman lalu coba lagi." }, { status: 409 });
  }

  await Promise.all([
    recordPremiumEvent(db, {
      event_type: "premium_confirmation_submitted",
      user_id: actor.id,
      franchise_id: order.franchise_id,
      order_id: order.id,
      surface: "profile",
      metadata: { has_proof: Boolean(proofAssetId) },
    }),
    createPremiumNotification(db, {
      user_id: actor.id,
      franchise_id: order.franchise_id,
      order_id: order.id,
      notification_type: "payment_submitted",
      title: "Konfirmasi pembayaran diterima",
      message: "Pembayaran Premium Anda sudah masuk antrean pengecekan.",
      action_url: "/profil/?tab=membership",
    }),
    queueNotificationEmail(db, {
      user_id: actor.id,
      to_email: actor.primary_email,
      category: "premium_payment",
      subject: "Konfirmasi pembayaran Premium diterima",
      body_text: `${order.brand_name || "Listing"}: pembayaran Premium sudah masuk antrean pengecekan. Buka profil untuk melihat status terbaru.`,
      related_entity_type: "premium_order",
      related_entity_id: order.id,
    }),
    notifyAdmins(db, {
      franchise_id: order.franchise_id,
      order_id: order.id,
      notification_type: "payment_submitted",
      title: "Konfirmasi Premium baru",
      message: `${order.brand_name || "Listing"} mengirim konfirmasi pembayaran Premium.`,
      action_url: "/dashboard/#operations",
    }),
    queueAdminPremiumEmails(db, {
      category: "premium_payment",
      subject: "Konfirmasi Premium baru",
      body_text: `${order.brand_name || "Listing"} mengirim konfirmasi pembayaran Premium. Buka dashboard untuk mengecek pembayaran.`,
      related_entity_type: "premium_order",
      related_entity_id: order.id,
    }),
  ]);

  return jsonResponse({
    success: true,
    message: "Konfirmasi pembayaran sudah masuk. Tim kami akan mengecek pembayaran Anda.",
    premium_membership: await loadPremiumMembershipData(db, actor.id, [order.franchise_id]),
  });
}

export async function loadPremiumMembershipData(db, userId, franchiseIds) {
  const ids = Array.from(new Set((franchiseIds || []).filter(Boolean)));
  const paymentMethod = await loadActivePaymentMethod(db);
  const plan = {
    code: PREMIUM_PLAN_CODE,
    yearly_price: PREMIUM_BASE_AMOUNT,
    network_sites: ["franchisee.id", "franchise.id", "franchisor.id", "waralaba.id"],
    payment_method: paymentMethod,
  };
  if (!ids.length) return { plan, orders: [], subscriptions: [], notifications: await loadPremiumNotifications(db, userId) };

  try {
    const orderRows = [];
    const subscriptionRows = [];
    const readinessRows = [];
    const notificationsPromise = loadPremiumNotifications(db, userId);

    for (const chunk of chunkList(ids, PREMIUM_MEMBERSHIP_QUERY_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => "?").join(",");
      const [ordersResult, subsResult, readinessResult] = await Promise.all([
        db
          .prepare(
            `SELECT o.*, f.brand_name,
                    c.id AS confirmation_id,
                    c.review_status AS confirmation_status,
                    c.submitted_amount,
                    c.created_at AS confirmation_created_at,
                    CASE WHEN c.proof_asset_id IS NOT NULL THEN 1 ELSE 0 END AS proof_available
             FROM premium_orders o
             JOIN franchises f ON f.id = o.franchise_id
             LEFT JOIN premium_payment_confirmations c
               ON c.order_id = o.id
              AND c.review_status = 'pending'
             WHERE o.user_id = ?
               AND o.franchise_id IN (${placeholders})
               AND o.status IN ('pending_payment', 'confirmation_submitted', 'paid')
             ORDER BY o.created_at DESC
             LIMIT 20`,
          )
          .bind(userId, ...chunk)
          .all(),
        db
          .prepare(
            `SELECT s.*, f.brand_name
             FROM franchise_subscriptions s
             JOIN franchises f ON f.id = s.franchise_id
             WHERE s.user_id = ?
               AND s.franchise_id IN (${placeholders})
             ORDER BY s.ends_at DESC
             LIMIT 20`,
          )
          .bind(userId, ...chunk)
          .all(),
        db
          .prepare(
            `SELECT f.id, f.logo_url, f.cover_url, f.short_desc, f.full_desc, f.phone,
                    f.total_investment_idr, f.min_investment_idr, f.proposal_url,
                    fp.whatsapp, fp.email_contact
             FROM franchises f
             LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
             WHERE f.id IN (${placeholders})`,
          )
          .bind(...chunk)
          .all(),
      ]);
      orderRows.push(...(ordersResult.results || []));
      subscriptionRows.push(...(subsResult.results || []));
      readinessRows.push(...(readinessResult.results || []));
    }

    const notifications = await notificationsPromise;
    orderRows.sort((left, right) => String(right.created_at || "").localeCompare(String(left.created_at || "")));
    subscriptionRows.sort((left, right) => String(right.ends_at || "").localeCompare(String(left.ends_at || "")));

    const readiness = {};
    for (const row of readinessRows) readiness[row.id] = premiumReadinessForListing(row);

    return {
      plan,
      orders: await Promise.all(orderRows.slice(0, 20).map((order) => serializePremiumOrder(db, order, paymentMethod))),
      subscriptions: subscriptionRows.slice(0, 20),
      readiness,
      notifications,
    };
  } catch (_error) {
    return { plan, orders: [], subscriptions: [], notifications: [], unavailable: true };
  }
}

function chunkList(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function loadOwnedListingForPremium(db, actor, franchiseId) {
  const franchisorProfile = await loadFranchisorProfile(db, actor.id);
  return await db
    .prepare(
      `SELECT id, brand_name, owner_user_id, franchisor_profile_id
       FROM franchises f
       WHERE f.id = ?
         AND (f.owner_user_id = ? OR (? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       LIMIT 1`,
    )
    .bind(franchiseId, actor.id, franchisorProfile?.id || null, franchisorProfile?.id || null)
    .first();
}

async function loadFranchisorProfile(db, userId) {
  return await db.prepare("SELECT id FROM franchisor_profiles WHERE user_id = ? LIMIT 1").bind(userId).first();
}

async function serializePremiumOrder(db, order, method = null) {
  if (!order) return null;
  return {
    ...order,
    payment: paymentInstructions(order, method || await loadActivePaymentMethod(db, order.payment_provider || "manual_bca")),
  };
}

function optionalText(max) {
  return z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((value) => textOrNull(value));
}

function isRenewableSubscription(subscription) {
  const text = String(subscription?.ends_at || "");
  const endsAt = new Date(text.includes("T") ? text : text.replace(" ", "T") + "Z");
  if (Number.isNaN(endsAt.getTime())) return false;
  const msLeft = endsAt.getTime() - Date.now();
  const daysLeft = msLeft / (24 * 60 * 60 * 1000);
  return daysLeft <= PREMIUM_RENEWAL_WINDOW_DAYS;
}
