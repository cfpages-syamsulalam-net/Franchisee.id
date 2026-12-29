import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import { commitGuardStatements, decisionToken, guardedAuditStatement } from "./_review-guards.js";
import { validateBrandSubmission, isTypedFormError } from "./_listing-declarations.js";
import { DECLARATION_VERSION } from "../src/lib/listing-rules.js";
import { PENDING_DATA_CHANGED_MESSAGE, PROFILE_MISMATCH_MESSAGE, buildListingInput, pendingSnapshotGuard, pendingSnapshotVersion, readPendingReview } from "./_pending-declaration.js";
import { brandFingerprintPayload } from "./_form-submit-franchisor.js";
import { INVALID_WHATSAPP_PAIR_MESSAGE, decideListingPhoneSync } from "./_phone-dial.js";
import {
  cleanPayload,
  insertListingContactStatement,
  jsonResponse,
  lowerOrNull,
  normalizeHakiStatus,
  normalizeWhatsapp,
  randomId,
  sha256Hex,
  shortPublicId,
  textOrNull,
} from "./_form-submit-utils.js";

export const AUTO_PUBLISH_NOTE = "Diterbitkan otomatis setelah pernyataan pemohon";
const AUTO_MESSAGE = "Data tersimpan. Halaman usaha Anda akan tayang otomatis, biasanya dalam 24 jam. Lihat perkembangannya di Profil.";

async function replayDeclared(db, reviewId, actorId, row) {
  if (!row || row.review_status !== "approved" || row.review_notes !== AUTO_PUBLISH_NOTE || row.reviewed_by_user_id !== actorId) {
    return null;
  }
  const attempt = await db
    .prepare(
      `SELECT a.id AS attempt_id, a.public_id, a.profile_id, a.franchise_id
       FROM franchisor_submission_attempts a
       JOIN listing_declarations d ON d.attempt_id = a.id AND d.franchise_id = a.franchise_id AND d.user_id = a.user_id
       WHERE a.user_id = ? AND a.franchise_id = ? AND a.kind = 'brand' AND a.status = 'approved'
         AND d.site_id = ? AND d.authority = 1 AND d.truth = 1
       ORDER BY a.created_at ASC, a.id ASC
       LIMIT 1`,
    )
    .bind(actorId, row.franchise_id, SITE_FRANCHISEE_ID)
    .first();
  if (!attempt) return null;
  return {
    success: true,
    status: "published",
    delivery_status: "pending",
    id: attempt.public_id,
    review_id: reviewId,
    franchise_id: attempt.franchise_id,
    profile_id: attempt.profile_id,
    attempt_id: attempt.attempt_id,
    wording_version: DECLARATION_VERSION,
    replayed: true,
    automatic: true,
    message: AUTO_MESSAGE,
  };
}

export async function declarePendingBrand(db, actor, data) {
  const row = await readPendingReview(db, data.review_id, actor.id);
  if (!row) {
    return jsonResponse({ success: false, error: "REVIEW_NOT_AVAILABLE", message: "Pengajuan ini tidak ditemukan untuk akun Anda." }, { status: 404 });
  }
  const replay = await replayDeclared(db, data.review_id, actor.id, row);
  if (replay) return jsonResponse(replay);
  if (row.review_status !== "pending") {
    return jsonResponse({ success: false, error: "REVIEW_NOT_PENDING", message: "Pengajuan ini sudah diputuskan." }, { status: 409 });
  }
  if (
    row.franchise_status !== "pending_review"
    || row.owner_user_id
    || !row.publication_id
    || row.publication_status !== "draft"
    || row.publication_site_id !== SITE_FRANCHISEE_ID
  ) {
    return jsonResponse({ success: false, error: "PENDING_BRAND_NOT_ELIGIBLE", message: "Pengajuan ini tidak memenuhi syarat untuk diterbitkan otomatis." }, { status: 409 });
  }
  if (row.franchisor_profile_id && (!row.profile_id || row.profile_user_id !== actor.id)) {
    return jsonResponse({ success: false, error: "PROFILE_CONFLICT", message: PROFILE_MISMATCH_MESSAGE }, { status: 409 });
  }
  if (Number(row.has_unexpected_contact || 0) === 1) {
    return jsonResponse(
      { success: false, error: "DECLARATION_DATA_CHANGED", message: PENDING_DATA_CHANGED_MESSAGE },
      { status: 409 },
    );
  }
  const currentVersion = await pendingSnapshotVersion(row);
  if (typeof data.declaration_version !== "string" || data.declaration_version !== currentVersion) {
    return jsonResponse(
      { success: false, error: "DECLARATION_DATA_CHANGED", message: PENDING_DATA_CHANGED_MESSAGE },
      { status: 409 },
    );
  }

  let normalized;
  try {
    normalized = validateBrandSubmission(buildListingInput(row));
  } catch (error) {
    if (isTypedFormError(error)) {
      return jsonResponse(
        {
          success: false,
          error: error.code,
          field: error.field || null,
          fields: error.fieldErrors || {},
          message: error.message,
        },
        { status: error.status || 400 },
      );
    }
    throw error;
  }

  let profileId = row.franchisor_profile_id || null;
  let actorProfile = null;
  if (!profileId) {
    actorProfile = await db.prepare("SELECT id, user_id FROM franchisor_profiles WHERE user_id = ? LIMIT 1").bind(actor.id).first();
    profileId = actorProfile?.id || `franchisor_profile_${randomId()}`;
  }
  const insertProfile = !row.franchisor_profile_id && !actorProfile;

  const existingAttempt = await db
    .prepare(
      `SELECT id, public_id, profile_id
       FROM franchisor_submission_attempts
       WHERE user_id = ? AND franchise_id = ? AND kind = 'brand' AND status = 'pending'
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .bind(actor.id, row.franchise_id)
    .first();
  const attemptId = existingAttempt?.id || `attempt_${randomId()}`;
  const publicId = existingAttempt?.public_id || shortPublicId();
  const payload = cleanPayload(normalized);
  delete payload.declare_authority;
  delete payload.declare_truth;
  const fingerprint = await sha256Hex(JSON.stringify(brandFingerprintPayload(normalized)));
  const token = decisionToken();
  const snapshot = pendingSnapshotGuard(row);
  const statements = [];

  if (insertProfile) {
    statements.push(
      db
        .prepare(
          `INSERT INTO franchisor_profiles (
             id, user_id, source_site_id, company_name, pic_name, email_contact, country_code, whatsapp,
             website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url,
             nib_number, haki_status, haki_number, legacy_row_id, legacy_timestamp, raw_payload
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)`,
        )
        .bind(
          profileId, actor.id, SITE_FRANCHISEE_ID,
          textOrNull(normalized.company_name), textOrNull(normalized.pic_name), lowerOrNull(normalized.email_contact),
          textOrNull(normalized.country_code), normalizeWhatsapp(normalized.whatsapp),
          textOrNull(normalized.website_url), textOrNull(normalized.instagram_url), textOrNull(normalized.facebook_url),
          textOrNull(normalized.tiktok_url), textOrNull(normalized.youtube_url), textOrNull(normalized.linkedin_url),
          textOrNull(normalized.nib_number), normalizeHakiStatus(normalized.haki_status), textOrNull(normalized.haki_number),
          publicId, JSON.stringify(payload),
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE franchise_submission_reviews
         SET status = 'approved', review_notes = ?, reviewed_by_user_id = ?, reviewed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP, decision_token = ?,
             trademark_notice = NULL, trademark_notice_set_by = NULL, trademark_notice_set_at = NULL
         WHERE id = ? AND franchise_id = ? AND applicant_user_id = ? AND status = 'pending'
           AND updated_at IS ? AND created_at IS ?
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
           AND (${snapshot.sql})`,
      )
      .bind(
        AUTO_PUBLISH_NOTE, actor.id, token,
        row.review_id, row.franchise_id, actor.id,
        row.review_updated_at, row.review_created_at,
        actor.id,
        ...snapshot.params,
      ),
  );
  const reviewWon = `EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.id IS ? AND r.franchise_id IS ? AND r.status = 'approved' AND r.decision_token IS ? AND r.reviewed_by_user_id IS ? AND r.review_notes IS ?)`;
  const reviewWonParams = [row.review_id, row.franchise_id, token, actor.id, AUTO_PUBLISH_NOTE];

  statements.push(
    db
      .prepare(
        `UPDATE franchises
         SET status = 'free', owner_user_id = ?, franchisor_profile_id = ?, verification_tier = 'free',
             source_type = 'franchisor_form', source_sheet = 'FRANCHISOR', updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'pending_review' AND owner_user_id IS NULL
           AND franchisor_profile_id IS ?
           AND updated_at IS ? AND brand_name IS ? AND category IS ? AND logo_url IS ? AND full_desc IS ?
           AND source_site_id IS ?
           AND ${reviewWon}`,
      )
      .bind(
        actor.id, profileId, row.franchise_id,
        row.franchisor_profile_id ?? null,
        row.franchise_updated_at, row.brand_name, row.category, row.logo_url, row.full_desc,
        SITE_FRANCHISEE_ID,
        ...reviewWonParams,
      ),
  );
  const franchiseWon = `EXISTS (SELECT 1 FROM franchises f WHERE f.id IS ? AND f.status = 'free' AND f.owner_user_id IS ? AND f.franchisor_profile_id IS ?)`;
  const franchiseWonParams = [row.franchise_id, actor.id, profileId];

  statements.push(
    db
      .prepare(
        `UPDATE franchise_site_publications
         SET publication_status = 'published',
             first_published_at = COALESCE(first_published_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND franchise_id = ? AND site_id = ? AND publication_status = 'draft'
           AND slug IS ? AND updated_at IS ?
           AND ${franchiseWon}`,
      )
      .bind(row.publication_id, row.franchise_id, SITE_FRANCHISEE_ID, row.publication_slug, row.publication_updated_at, ...franchiseWonParams),
  );
  const publicationWon = `EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id IS ? AND p.franchise_id IS ? AND p.site_id IS ? AND p.publication_status = 'published')`;
  const publicationWonParams = [row.publication_id, row.franchise_id, SITE_FRANCHISEE_ID];
  const contactWhatsapp = normalizeWhatsapp(normalized.whatsapp);
  const contactCountryCode = textOrNull(normalized.country_code);
  const phoneDecision = decideListingPhoneSync(
    row.phone,
    { country_code: contactCountryCode, whatsapp: contactWhatsapp },
    contactWhatsapp,
    "pending",
  );
  if (phoneDecision.kind === "unresolved") {
    return jsonResponse(
      {
        success: false,
        error: "VALIDATION_ERROR",
        field: "whatsapp",
        fields: { whatsapp: INVALID_WHATSAPP_PAIR_MESSAGE },
        message: INVALID_WHATSAPP_PAIR_MESSAGE,
      },
      { status: 400 },
    );
  }
  const shouldSyncPhone = phoneDecision.kind === "copy" && phoneDecision.after !== phoneDecision.before;

  statements.push(
    insertListingContactStatement(
      db,
      row.franchise_id,
      actor.id,
      normalized,
      `${reviewWon} AND ${franchiseWon}`,
      [...reviewWonParams, ...franchiseWonParams],
    ),
  );
  if (shouldSyncPhone) {
    statements.push(
      db
        .prepare(
          `UPDATE franchises
           SET phone = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND owner_user_id = ? AND phone IS ? AND ${reviewWon} AND ${franchiseWon}`,
        )
        .bind(phoneDecision.after, row.franchise_id, actor.id, phoneDecision.before, ...reviewWonParams, ...franchiseWonParams),
    );
  }

  if (existingAttempt) {
    statements.push(
      db
        .prepare(
          `UPDATE franchisor_submission_attempts
           SET status = 'approved', profile_id = COALESCE(profile_id, ?), whatsapp = ?, fingerprint = ?, payload_json = ?,
               evidence_text = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND user_id = ? AND franchise_id = ? AND kind = 'brand' AND status = 'pending'
             AND ${publicationWon}`,
        )
        .bind(profileId, contactWhatsapp, fingerprint, JSON.stringify(payload), attemptId, actor.id, row.franchise_id, ...publicationWonParams),
    );
  } else {
    statements.push(
      db
        .prepare(
          `INSERT INTO franchisor_submission_attempts (
             id, user_id, profile_id, franchise_id, claim_id, public_id, kind,
             brand_name, email_contact, whatsapp, company_name, pic_name, nib_number, haki_number,
             evidence_text, payload_json, fingerprint, status
           ) SELECT ?, ?, ?, ?, NULL, ?, 'brand', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'approved'
             WHERE ${publicationWon}`,
        )
        .bind(
          attemptId, actor.id, profileId, row.franchise_id, publicId,
          textOrNull(normalized.brand_name), lowerOrNull(normalized.email_contact), normalizeWhatsapp(normalized.whatsapp),
          textOrNull(normalized.company_name), textOrNull(normalized.pic_name), textOrNull(normalized.nib_number), textOrNull(normalized.haki_number),
          JSON.stringify(payload), fingerprint, ...publicationWonParams,
        ),
    );
  }
  const attemptWon = `EXISTS (SELECT 1 FROM franchisor_submission_attempts a WHERE a.id IS ? AND a.franchise_id IS ? AND a.user_id IS ? AND a.kind = 'brand' AND a.status = 'approved')`;
  const attemptWonParams = [attemptId, row.franchise_id, actor.id];

  statements.push(
    db
      .prepare(
        `INSERT INTO listing_declarations (
           attempt_id, franchise_id, site_id, user_id, authority, truth, wording_version, stpw_number
         ) SELECT ?, ?, ?, ?, 1, 1, ?, ?
           WHERE ${attemptWon}`,
      )
      .bind(attemptId, row.franchise_id, SITE_FRANCHISEE_ID, actor.id, DECLARATION_VERSION, normalized.stpw_number, ...attemptWonParams),
    guardedAuditStatement(
      db,
      `${attemptWon} AND EXISTS (SELECT 1 FROM listing_declarations d WHERE d.attempt_id IS ? AND d.franchise_id IS ?)`,
      [...attemptWonParams, attemptId, row.franchise_id],
      "franchise.self_publish",
      "franchises",
      row.franchise_id,
      {
        source: "profile_declaration",
        automatic: true,
        profile_id: profileId,
        attempt_id: attemptId,
        review_id: row.review_id,
        wording_version: DECLARATION_VERSION,
      },
      actor.id,
    ),
    ...siteRebuildStatements(db, {
      siteId: SITE_FRANCHISEE_ID,
      franchiseId: row.franchise_id,
      reason: "brand_self_published",
      entityType: "franchises",
      entityId: row.franchise_id,
      actorUserId: actor.id,
      source: "profile",
      metadata: { slug: row.publication_slug, review_id: row.review_id },
      guardSql: attemptWon,
      guardParams: attemptWonParams,
    }),
  );
  const guardCondition = `EXISTS (SELECT 1 FROM users u WHERE u.id IS ? AND u.status = 'active')
    AND EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.id IS ? AND r.franchise_id IS ? AND r.status = 'approved' AND r.decision_token IS ? AND r.reviewed_by_user_id IS ? AND r.review_notes IS ?)
    AND EXISTS (SELECT 1 FROM franchises f WHERE f.id IS ? AND f.status = 'free' AND f.owner_user_id IS ? AND f.franchisor_profile_id IS ?)
    AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id IS ? AND p.franchise_id IS ? AND p.site_id = ? AND p.publication_status = 'published')
    AND EXISTS (SELECT 1 FROM listing_contacts lc WHERE lc.franchise_id IS ? AND lc.owner_user_id IS ? AND lc.company_name IS ? AND lc.pic_name IS ? AND lc.email_contact IS ? AND lc.country_code IS ? AND lc.whatsapp IS ?)
    AND EXISTS (SELECT 1 FROM franchises fp_chk WHERE fp_chk.id IS ? AND fp_chk.owner_user_id IS ? AND fp_chk.phone IS ?)
    AND EXISTS (SELECT 1 FROM franchisor_submission_attempts a WHERE a.id IS ? AND a.franchise_id IS ? AND a.user_id IS ? AND a.kind = 'brand' AND a.status = 'approved')
    AND EXISTS (SELECT 1 FROM listing_declarations d WHERE d.attempt_id IS ? AND d.franchise_id IS ? AND d.site_id = ? AND d.user_id IS ? AND d.authority = 1 AND d.truth = 1 AND d.wording_version IS ?)
    AND EXISTS (SELECT 1 FROM audit_events ae WHERE ae.entity_type = 'franchises' AND ae.entity_id IS ? AND ae.action = 'franchise.self_publish' AND ae.actor_user_id IS ?)
    AND EXISTS (SELECT 1 FROM site_rebuild_requests sr WHERE sr.site_id = ? AND sr.franchise_id IS ? AND sr.reason = 'brand_self_published' AND sr.status IN ('pending', 'failed_retryable'))`;
  const guardParams = [
    actor.id,
    row.review_id, row.franchise_id, token, actor.id, AUTO_PUBLISH_NOTE,
    row.franchise_id, actor.id, profileId,
    row.publication_id, row.franchise_id, SITE_FRANCHISEE_ID,
    row.franchise_id, actor.id,
    textOrNull(normalized.company_name), textOrNull(normalized.pic_name), lowerOrNull(normalized.email_contact),
    contactCountryCode, contactWhatsapp,
    row.franchise_id, actor.id, phoneDecision.after,
    attemptId, row.franchise_id, actor.id,
    attemptId, row.franchise_id, SITE_FRANCHISEE_ID, actor.id, DECLARATION_VERSION,
    row.franchise_id, actor.id,
    SITE_FRANCHISEE_ID, row.franchise_id,
  ];
  statements.push(...commitGuardStatements(db, token, guardCondition, guardParams));
  try {
    const result = await db.batch(statements);
    const reviewUpdateIndex = insertProfile ? 1 : 0;
    if (result[reviewUpdateIndex]?.meta?.changes !== 1) {
      return jsonResponse({ success: false, error: "DECLARATION_DATA_CHANGED", message: PENDING_DATA_CHANGED_MESSAGE }, { status: 409 });
    }
  } catch (error) {
    const text = String(error);
    if (/UNIQUE|constraint|review_commit_guards|CHECK constraint|new_brand_|claim_/i.test(text)) {
      const retry = await replayDeclared(db, data.review_id, actor.id, await readPendingReview(db, data.review_id, actor.id));
      if (retry) return jsonResponse(retry);
      return jsonResponse({ success: false, error: "DECLARATION_DATA_CHANGED", message: PENDING_DATA_CHANGED_MESSAGE }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({
    success: true,
    status: "published",
    delivery_status: "pending",
    id: publicId,
    review_id: row.review_id,
    franchise_id: row.franchise_id,
    profile_id: profileId,
    attempt_id: attemptId,
    wording_version: DECLARATION_VERSION,
    automatic: true,
    message: AUTO_MESSAGE,
  });
}
