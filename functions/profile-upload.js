import { authErrorResponse, requireD1User } from "./_clerk-auth.js";
import { uploadCapReached } from "./_request-limits.js";
import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import { logOperationEvent } from "./_telemetry.js";
import { OWNER_REVIEW_REASON, queueOwnerReview } from "./_profile-owner-review.js";
import { ownableFranchiseSql } from "./_ownership.js";
import { extractProposalKnowledge, proposalKnowledgeStatements } from "./_proposal-knowledge.js";
import { activeActorCondition, ownedListingCondition } from "./_active-actor.js";
import { linkedWriteStatements, putOnce, reserveObjectWrite, writeClock, writeSettled } from "./_object-writes.js";

const ASSET_TYPES = {
  logo: {
    column: "logo_url",
    directory: "logos",
    maxBytes: 5 * 1024 * 1024,
    mimeTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  cover: {
    column: "cover_url",
    directory: "covers",
    maxBytes: 8 * 1024 * 1024,
    mimeTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  proposal: {
    column: "proposal_url",
    directory: "proposals",
    maxBytes: 15 * 1024 * 1024,
    mimeTypes: ["application/pdf"],
  },
};

export async function onRequestGet() {
  return methodNotAllowedResponse();
}

export async function onRequestPut() {
  return methodNotAllowedResponse();
}

export async function onRequestPatch() {
  return methodNotAllowedResponse();
}

export async function onRequestDelete() {
  return methodNotAllowedResponse();
}

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const db = getDb(env);
    const actor = await requireD1User(request, env, db);
    if (await uploadCapReached(request, env, actor)) {
      return jsonResponse({ success: false, message: "Batas unggah harian sudah tercapai. Coba lagi besok." }, { status: 429 });
    }
    const bucket = getBucket(env);
    const publicBaseUrl = getPublicBaseUrl(env);
    const form = await request.formData();
    const franchiseId = normalizeText(form.get("franchise_id"));
    const assetType = normalizeText(form.get("asset_type"));
    const file = form.get("file");
    const config = ASSET_TYPES[assetType];

    if (!config) return jsonResponse({ success: false, message: "Jenis file belum didukung." }, { status: 400 });
    if (!franchiseId) return jsonResponse({ success: false, message: "Pilih listing terlebih dahulu." }, { status: 400 });
    if (!isUploadFile(file)) return jsonResponse({ success: false, message: "Pilih file yang ingin diunggah." }, { status: 400 });
    if (!config.mimeTypes.includes(file.type)) {
      return jsonResponse({ success: false, message: supportedTypeMessage(assetType) }, { status: 400 });
    }
    if (file.size > config.maxBytes) {
      return jsonResponse({ success: false, message: `Ukuran file maksimal ${formatMb(config.maxBytes)} MB.` }, { status: 400 });
    }

    const listing = await loadOwnedListing(db, actor, franchiseId);
    if (!listing) {
      return jsonResponse({ success: false, message: "Listing tidak ditemukan atau bukan milik akun ini." }, { status: 404 });
    }

    const published = await db.prepare(`SELECT 1 AS published FROM franchise_site_publications
      WHERE franchise_id = ? AND site_id = ? AND publication_status = 'published' LIMIT 1`)
      .bind(listing.id, SITE_FRANCHISEE_ID).first();    if (published && listing.owner_user_id !== actor.id) return jsonResponse({ success: false, message: 'Listing ini bukan milik akun Anda.' }, { status: 403 });
    if (published) {
      const pending = await db.prepare(`SELECT id FROM listing_edit_suggestions
        WHERE franchise_id = ? AND suggested_by_user_id = ? AND field_name = 'json_diff'
          AND status = 'pending' AND reason = ? LIMIT 1`)
        .bind(listing.id, actor.id, OWNER_REVIEW_REASON).first();
      if (pending) return jsonResponse({ success: false, message: 'Perubahan sebelumnya masih diperiksa admin. Tunggu keputusan sebelum mengunggah lagi.' }, { status: 409 });
    }
    const extension = extensionFor(file.name, file.type);
    const objectKey = `franchises/${slugPart(listing.slug || listing.id)}/${config.directory}/${Date.now()}-${randomId()}${extension}`;
    const publicUrl = joinUrl(publicBaseUrl, objectKey);

    const proposalBuffer = assetType === "proposal" ? await file.arrayBuffer() : null;
    const ownership = ownedListingCondition(listing.id, actor.id);
    // Recorded before the file is stored, so account erasure waits and the object is never untracked. One deadline
    // covers reservation, put, link and reconciliation.
    const run = writeClock();
    const reservation = await run(() => reserveObjectWrite(db, {
      key: objectKey,
      userId: actor.id,
      franchiseId: listing.id,
      requires: [activeActorCondition(actor.id), ownership],
    }));
    await run(() => putOnce(bucket, objectKey, proposalBuffer || file.stream(), file.size, {
      httpMetadata: {
        contentType: file.type || "application/octet-stream",
      },
      customMetadata: {
        franchise_id: listing.id,
        uploaded_by_user_id: actor.id,
        asset_type: assetType,
      },
    }));

    const assetId = `asset_${randomId()}`;
    const writes = [
      db
        .prepare(
          `INSERT INTO franchise_assets (
             id, franchise_id, uploaded_by_user_id, asset_type, r2_bucket, r2_key,
             public_url, mime_type, file_size_bytes, status
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .bind(assetId, listing.id, actor.id, assetType, "FRANCHISE_ASSETS", objectKey, publicUrl, file.type || null, file.size || null),
      ...(!published ? [db.prepare(`UPDATE franchises SET ${config.column} = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(publicUrl, listing.id)] : []),
      auditStatement(db, "profile.listing.media_upload", "franchise_assets", assetId, {
        franchise_id: listing.id,
        asset_type: assetType,
        field: config.column,
      }, actor.id),
      ...(!published ? siteRebuildStatements(db, {
        siteId: SITE_FRANCHISEE_ID,
        franchiseId: listing.id,
        reason: "owner_media_upload",
        entityType: "franchise_assets",
        entityId: assetId,
        actorUserId: actor.id,
        source: "profile",
        metadata: {
          slug: listing.slug,
          brand_name: listing.brand_name,
          asset_type: assetType,
          field: config.column,
        },
      }) : []),
    ];
    const pointer = {
      sql: `EXISTS (SELECT 1 FROM franchise_assets WHERE id = ? AND franchise_id = ? AND r2_bucket = 'FRANCHISE_ASSETS'
        AND r2_key = ? AND status = 'active')`,
      params: [assetId, listing.id, objectKey],
    };
    const linked = linkedWriteStatements(db, reservation, {
      // Nothing is attached for a deleted account, or to a listing that changed hands while the file uploaded.
      requires: [
        activeActorCondition(actor.id),
        ownership,
        {
          sql: "EXISTS (SELECT 1 FROM franchises WHERE id = ? AND owner_user_id IS ? AND status <> 'archived')",
          params: [listing.id, listing.owner_user_id ?? null],
        },
      ],
      writes,
      pointer,
    });
    let failure = null;
    try {
      await run(() => db.batch(linked));
    } catch (error) {
      failure = error;
    }
    // Only the records say whether it was attached; a reply can be lost after the commit.
    if (!(await run(() => writeSettled(db, reservation, pointer)))) {
      if (/review_commit_guards|CHECK constraint/.test(String(failure?.message || ""))) {
        return jsonResponse({ success: false, message: "Listing atau akun berubah saat file diunggah. Muat ulang lalu coba lagi." }, { status: 409 });
      }
      throw new Error("upload link unconfirmed");
    }
    if (published) {
      const review = await queueOwnerReview(db, actor, listing.id, { [config.column]: publicUrl }, listing, "json_diff");
      if (!review.pending) return jsonResponse({ success: false, message: review.refused ? review.message : "Usulan baru saja diputuskan. Muat ulang dan unggah lagi." }, { status: 409 });
    }

    let knowledgeStatus = null;
    if (proposalBuffer) {
      knowledgeStatus = "processing";
      const extraction = persistProposalKnowledge({
        ownership,
        db,
        env,
        buffer: proposalBuffer,
        listing,
        assetId,
        actorUserId: actor.id,
      });
      if (typeof context.waitUntil === "function") context.waitUntil(extraction);
      else await extraction;
    }

    return jsonResponse({
      success: true,
      status: published ? "pending" : "saved",
      message: published ? "File diunggah dan menunggu pemeriksaan admin sebelum ditampilkan publik." : "File tersimpan.",
      asset: {
        id: assetId,
        franchise_id: listing.id,
        asset_type: assetType,
        field: config.column,
        public_url: publicUrl,
        mime_type: file.type || "",
        file_size_bytes: file.size || 0,
        knowledge_status: knowledgeStatus,
      },
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    // Fixed wording only: a storage or database error can carry an object key or file content.
    await logOperationEvent(env.franchise_db, {
      eventType: "api.profile_upload.failed",
      severity: "error",
      route: "/profile-upload",
      message: "PROFILE_UPLOAD_FAILED",
    });
    return jsonResponse({ success: false, message: "File belum bisa diunggah. Silakan coba lagi." }, { status: 500 });
  }
}

async function loadOwnedListing(db, actor, franchiseId) {
  const franchisorProfile = await db
    .prepare("SELECT id FROM franchisor_profiles WHERE user_id = ? LIMIT 1")
    .bind(actor.id)
    .first();

  return await db
    .prepare(
      `SELECT id, owner_user_id, franchisor_profile_id, brand_name, slug,
              outlet_type, location_requirement, total_investment_idr, fee_license_idr,
              estimated_bep_months, royalty_percent, net_profit_percent, support_system
       FROM franchises f
       WHERE f.id = ?
         AND (f.owner_user_id = ? OR (? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       LIMIT 1`
    )
    .bind(franchiseId, actor.id, franchisorProfile?.id || null, franchisorProfile?.id || null)
    .first();
}

async function persistProposalKnowledge({ db, env, buffer, listing, assetId, actorUserId, ownership }) {
  try {
    const result = await extractProposalKnowledge(buffer, listing);
    const run = writeClock();
    const statements = await proposalKnowledgeStatements(db, {
      assetId,
      listing,
      result,
      env,
      actorUserId,
      siteId: SITE_FRANCHISEE_ID,
      requires: [ownership],
      run,
    });
    try {
      await run(() => db.batch(statements));
    } catch (error) {
      if (!(await run(() => writeSettled(db, statements.reservation, statements.proof)))) throw error;
    }
  } catch (error) {
    await logOperationEvent(db, {
      eventType: "proposal.knowledge.extract_failed",
      severity: "warning",
      route: "/profile-upload",
      message: "PROPOSAL_EXTRACT_FAILED",
      metadata: { franchise_id: listing.id, asset_id: assetId },
    }).catch(() => {});
  }
}

function getDb(env) {
  if (!env.franchise_db) throw new Error("Upload belum siap. Silakan coba lagi nanti.");
  return env.franchise_db;
}

function getBucket(env) {
  if (!env.FRANCHISE_ASSETS) throw new Error("Upload belum siap. Silakan coba lagi nanti.");
  return env.FRANCHISE_ASSETS;
}

function getPublicBaseUrl(env) {
  const value = normalizeText(env.FRANCHISE_ASSETS_PUBLIC_BASE_URL || env.R2_PUBLIC_BASE_URL);
  if (!value) throw new Error("Upload belum siap. Silakan coba lagi nanti.");
  return value;
}

function isUploadFile(value) {
  return value && typeof value === "object" && typeof value.name === "string" && typeof value.stream === "function";
}

function supportedTypeMessage(assetType) {
  if (assetType === "proposal") return "Proposal harus berupa file PDF.";
  return "Gambar harus berupa JPG, PNG, atau WebP.";
}

function formatMb(bytes) {
  return Math.round(bytes / 1024 / 1024);
}

function extensionFor(name, mimeType) {
  const match = String(name || "").toLowerCase().match(/\.[a-z0-9]{2,8}$/);
  if (match) return match[0];
  if (mimeType === "image/jpeg") return ".jpg";
  if (mimeType === "image/png") return ".png";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "application/pdf") return ".pdf";
  return "";
}

function joinUrl(baseUrl, key) {
  return `${baseUrl.replace(/\/+$/, "")}/${key.replace(/^\/+/, "")}`;
}

function slugPart(value) {
  return normalizeText(value).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "listing";
}

function normalizeText(value) {
  return (value ?? "").toString().trim().replace(/\s+/g, " ");
}

function auditStatement(db, action, entityType, entityId, metadata = {}, actorUserId = null) {
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(`audit_${randomId()}`, actorUserId, SITE_FRANCHISEE_ID, action, entityType, entityId, JSON.stringify(metadata));
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return Math.random().toString(36).slice(2, 12);
}

function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

function methodNotAllowedResponse() {
  return jsonResponse(
    {
      success: false,
      error: "METHOD_NOT_ALLOWED",
      message: "Upload hanya bisa dilakukan dari halaman profil. Muat ulang halaman lalu coba lagi.",
    },
    { status: 405, headers: { Allow: "POST" } },
  );
}
