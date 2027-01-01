import { AuthError } from "./_clerk-auth.js";
import { purgeReplacedReceipts, verifyReceiptAsset } from "./_receipt-assets.js";
import {
  PREMIUM_NETWORK_SITE_IDS,
  PREMIUM_PLAN_CODE,
  premiumCanonicalUrl,
  premiumPublicationId,
  premiumSubscriptionId,
} from "./_premium.js";
import { SITE_ID, EDIT_FIELD_NAME, sanitizeChanges, updateListingStatement } from "./_dashboard-schemas.js";
import { PUBLIC_LISTING_PREDICATE } from "../src/lib/public-predicate.mjs";
import { getListingSnapshot, hasAutoApproval } from "./_dashboard-queries.js";
import { auditStatement, assertAdmin, isAdmin, jsonResponse, parseJson, randomId } from "./_dashboard-utils.js";
import { manualLocationSummary, manualLocationWriteStatements } from "./_location-writes.js";
import {
  INVALID_WHATSAPP_PAIR_MESSAGE,
  OWNER_REVIEW_REASON,
  buildOwnerProfileApprovalPlan,
  prepareReviewedProfile,
} from "./_profile-owner-review.js";
import { refreshDashboardQualityChecks } from "./_quality-checks.js";
import { fanoutSiteRebuildStatements, getPublishedSiteIdsForFranchise, siteRebuildStatements } from "./_site-publish-queue.js";
import { createPremiumNotification, queueNotificationEmail, recordPremiumEvent } from "./_premium-ops.js";
import { normalizePremiumSettings, premiumSettingsStatements } from "./_premium-settings.js";
import { unreservedObjectStatements } from "./_active-actor.js";
import { isErasedEmail } from "./_account-erasure.js";
import { OUTREACH_EVENT_TO_PIPELINE_STATUS, normalizeOutreachPipelineStatus } from "../src/lib/outreach-pipeline.js";
import { outreachEventOutcomeForStatus, outreachStatusStatement } from "./_outreach-status.js";
import {
  adminActorPredicate,
  isEffectiveAdminGrant,
  brandReviewVersion,
  claimReviewVersion,
  commitGuardStatements,
  decisionToken,
  editReviewVersion,
  guardedAuditStatement,
  isVersionMatch,
  networkAdminActorPredicate,
} from "./_review-guards.js";
import {
  DEFAULT_TRADEMARK_NOTICE,
  normalizeTrademarkNotice,
} from "./_trademark-notice.js";

export async function handleLogOutreach(db, auth, data) {
  const eventId = `outreach_${randomId()}`;
  const status = OUTREACH_EVENT_TO_PIPELINE_STATUS[data.outcome] || "contacted";
  await db.batch([
    db
      .prepare(
        `INSERT INTO listing_outreach_events (
          id, franchise_id, site_id, staff_user_id, channel, contact_label, contact_value,
          message_template_key, message_text, outcome, notes
        ) VALUES (?, ?, ?, ?, 'whatsapp', ?, ?, 'unclaimed_claim_notice_v1', ?, ?, ?)`,
      )
      .bind(
        eventId,
        data.franchise_id,
        SITE_ID,
        auth.id,
        data.contact_label,
        data.contact_value,
        data.message_text,
        data.outcome,
        data.notes,
      ),
    outreachStatusStatement(db, {
      franchiseId: data.franchise_id,
      status,
      staffUserId: auth.id,
      notes: data.notes,
      burnedReason: data.burned_reason,
      nextFollowUpAt: data.next_follow_up_at || null,
    }),
    auditStatement(db, "dashboard.outreach.log", "franchise", data.franchise_id, {
      outcome: data.outcome,
      status,
      contact: data.contact_value,
    }, auth.id),
  ]);

  return jsonResponse({ success: true, event_id: eventId });
}

export async function handleUpdateOutreachStatus(db, auth, data) {
  const listing = await db
    .prepare("SELECT id, brand_name FROM franchises WHERE id = ? LIMIT 1")
    .bind(data.franchise_id)
    .first();
  if (!listing) return jsonResponse({ success: false, error: "LISTING_NOT_FOUND" }, { status: 404 });

  const status = normalizeOutreachPipelineStatus(data.status);
  const eventOutcome = outreachEventOutcomeForStatus(status);
  const eventId = `outreach_${randomId()}`;
  await db.batch([
    outreachStatusStatement(db, {
      franchiseId: data.franchise_id,
      status,
      staffUserId: auth.id,
      notes: data.notes,
    }),
    db
      .prepare(
        `INSERT INTO listing_outreach_events (
          id, franchise_id, site_id, staff_user_id, channel, contact_label, contact_value,
          message_template_key, message_text, outcome, notes
        ) VALUES (?, ?, ?, ?, 'note', 'Pipeline', ?, 'sales_pipeline_status', ?, ?, ?)`,
      )
      .bind(
        eventId,
        data.franchise_id,
        SITE_ID,
        auth.id,
        status,
        `Status pipeline diubah ke ${status}.`,
        eventOutcome,
        data.notes,
      ),
    auditStatement(db, "dashboard.outreach.status.update", "franchise", data.franchise_id, {
      status,
      notes: data.notes,
      burned_reason: data.burned_reason || "",
      next_follow_up_at: data.next_follow_up_at || "",
      brand_name: listing.brand_name,
    }, auth.id),
  ]);

  return jsonResponse({ success: true, franchise_id: data.franchise_id, status });
}

export async function handleSuggestEdit(db, auth, data) {
  const changes = sanitizeChanges(data.changes);
  const admin = isAdmin(auth);
  // Staff may only propose (or auto-apply) changes to a listing the public can already see.
  const listing = await getListingSnapshot(db, data.franchise_id, { publicOnly: !admin });
  if (!listing) return jsonResponse({ success: false, error: "LISTING_NOT_FOUND" }, { status: 404 });

  const oldValues = {};
  Object.keys(changes).forEach((field) => {
    oldValues[field] = listing[field] ?? null;
  });

  const autoApproved = admin || (await hasAutoApproval(db, auth.id));
  const status = admin ? "approved" : autoApproved ? "auto_approved" : "pending";
  const suggestionId = `suggestion_${randomId()}`;
  // Re-checked at commit: an active proposer and, for staff, a still-public listing and a still-active auto-approval.
  const conditions = ["EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')"];
  const conditionParams = [auth.id];
  if (!admin) {
    conditions.push(`EXISTS (SELECT 1 FROM franchise_site_publications p JOIN franchises f ON f.id = p.franchise_id
      WHERE p.site_id = ? AND f.id = ? AND ${PUBLIC_LISTING_PREDICATE})`);
    conditionParams.push(SITE_ID, data.franchise_id);
    if (autoApproved) {
      conditions.push(`EXISTS (SELECT 1 FROM staff_auto_approval_rules
        WHERE staff_user_id = ? AND site_id = ? AND scope = 'listing_suggestions' AND is_active = 1)`);
      conditionParams.push(auth.id, SITE_ID);
    }
  }
  const statements = [
    ...commitGuardStatements(db, decisionToken(), conditions.join(" AND "), conditionParams),
    db
      .prepare(
        `INSERT INTO listing_edit_suggestions (
          id, franchise_id, site_id, suggested_by_user_id, status, field_name,
          old_value, suggested_value, reason, reviewed_by_user_id, reviewed_at, review_notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        suggestionId,
        data.franchise_id,
        SITE_ID,
        auth.id,
        status,
        EDIT_FIELD_NAME,
        JSON.stringify(oldValues),
        JSON.stringify(changes),
        data.reason,
        autoApproved ? auth.id : null,
        autoApproved ? new Date().toISOString() : null,
        autoApproved ? "Applied from dashboard edit form." : null,
      ),
    // A pending proposal and its old snapshot name objects too, so both are held to the same rule as an applied value.
    ...unreservedObjectStatements(db, [...Object.values(changes), ...Object.values(oldValues)]),
    auditStatement(db, "dashboard.edit.suggest", "franchise", data.franchise_id, {
      suggestion_id: suggestionId,
      status,
      fields: Object.keys(changes),
    }, auth.id),
  ];

  if (autoApproved) {
    const targetSiteIds = await getPublishedSiteIdsForFranchise(db, data.franchise_id, SITE_ID);
    statements.push(
      updateListingStatement(db, data.franchise_id, changes),
      auditStatement(db, "dashboard.edit.apply", "franchise", data.franchise_id, {
        suggestion_id: suggestionId,
        fields: Object.keys(changes),
        auto_approved: !admin,
      }, auth.id),
      ...fanoutSiteRebuildStatements(db, targetSiteIds, {
        franchiseId: data.franchise_id,
        reason: "dashboard_listing_edit",
        entityType: "listing_edit_suggestions",
        entityId: suggestionId,
        actorUserId: auth.id,
        source: "dashboard",
        metadata: { fields: Object.keys(changes), status },
      }),
    );
  }

  try {
    await db.batch(statements);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint/.test(String(error))) {
      return jsonResponse({ success: false, error: "LISTING_CHANGED", message: "Listing atau izin Anda berubah. Muat ulang dashboard." }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, suggestion_id: suggestionId, status, applied: autoApproved });
}

export async function handleReviewEditSuggestion(db, auth, data) {
  assertAdmin(auth);
  const suggestion = await db
    .prepare(
      `SELECT les.*, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at,
              f.brand_name, f.owner_user_id, f.status AS franchise_status,
              f.updated_at AS franchise_updated_at, p.publication_status,
              fp.id AS profile_id, fp.updated_at AS profile_updated_at
       FROM listing_edit_suggestions les
       JOIN franchises f ON f.id = les.franchise_id
       LEFT JOIN franchise_site_publications p ON p.franchise_id = les.franchise_id AND p.site_id = les.site_id
       LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
       WHERE les.id = ? AND les.site_id = ?
       LIMIT 1`,
    )
    .bind(data.suggestion_id, SITE_ID)
    .first();

  if (!suggestion) return jsonResponse({ success: false, error: "SUGGESTION_NOT_FOUND" }, { status: 404 });
  if (suggestion.status !== "pending") {
    return jsonResponse({ success: false, error: "SUGGESTION_ALREADY_REVIEWED", status: suggestion.status }, { status: 409 });
  }
  if (typeof data.expected_version !== "string") {
    return jsonResponse({ success: false, error: "SUGGESTION_VERSION_REQUIRED", message: "Muat ulang daftar Review sebelum memutuskan." }, { status: 409 });
  }
  if (!isVersionMatch(data.expected_version, editReviewVersion(suggestion))) {
    return jsonResponse({ success: false, error: "SUGGESTION_STALE", message: "Data usulan atau listing berubah sejak Anda membukanya. Muat ulang daftar Review." }, { status: 409 });
  }

  const approved = data.decision === "approve";
  const status = approved ? "approved" : "rejected";
  const requestedFields = Array.isArray(data.approved_fields) ? [...new Set(data.approved_fields)] : null;
  if (approved && requestedFields && !requestedFields.length) {
    return jsonResponse({ success: false, error: "NO_FIELDS_SELECTED", message: "Pilih minimal satu field untuk disetujui." }, { status: 400 });
  }
  const isProfileSuggestion = suggestion.field_name === "franchisor_profile";
  const suggestedChanges = parseJson(suggestion.suggested_value, {});
  const previousListing = parseJson(suggestion.old_value, {});
  let profilePlan = null;
  if (approved && isProfileSuggestion) {
    profilePlan = buildOwnerProfileApprovalPlan(previousListing, suggestedChanges, requestedFields);
    if (!profilePlan.ok) {
      if (profilePlan.stale) {
        return jsonResponse({ success: false, error: profilePlan.error || "PROFILE_REVIEW_STALE", message: profilePlan.message }, { status: 409 });
      }
      return jsonResponse({
        success: false,
        error: profilePlan.error || "VALIDATION_ERROR",
        ...(profilePlan.field ? { field: profilePlan.field } : {}),
        message: profilePlan.message || INVALID_WHATSAPP_PAIR_MESSAGE,
      }, { status: profilePlan.status || 400 });
    }
  }
  const selectedSuggestedChanges = profilePlan
    ? Object.fromEntries(profilePlan.decisionFields.map((field) => [field, suggestedChanges[field]]))
    : (requestedFields
      ? Object.fromEntries(requestedFields.filter((field) => Object.prototype.hasOwnProperty.call(suggestedChanges, field)).map((field) => [field, suggestedChanges[field]]))
      : suggestedChanges);
  if (approved && !Object.keys(selectedSuggestedChanges).length) {
    return jsonResponse({ success: false, error: "NO_VALID_FIELDS_SELECTED", message: "Field yang dipilih tidak ada di suggestion ini." }, { status: 400 });
  }
  if (approved && suggestion.reason === OWNER_REVIEW_REASON && suggestion.field_name === EDIT_FIELD_NAME) {
    const current = await getListingSnapshot(db, suggestion.franchise_id);
    if (!current || current.owner_user_id !== suggestion.suggested_by_user_id ||
        Object.keys(selectedSuggestedChanges).some((field) => (current[field] ?? null) !== (previousListing[field] ?? null))) {
      return jsonResponse({ success: false, error: 'OWNER_REVIEW_STALE',
        message: 'Data listing berubah sejak usulan diajukan. Tolak usulan lama dan minta pengajuan baru.' }, { status: 409 });
    }
  }
  const skippedFields = profilePlan
    ? profilePlan.skippedFields
    : (requestedFields
      ? Object.keys(suggestedChanges).filter((field) => !Object.prototype.hasOwnProperty.call(selectedSuggestedChanges, field))
      : []);
  if (approved && suggestion.reason === OWNER_REVIEW_REASON && !String(data.notes || '').trim()) {
    return jsonResponse({ success: false, error: 'REVIEW_EVIDENCE_REQUIRED',
      message: 'Catat dasar pemeriksaan pemilik dan perubahan sebelum menyetujui.' }, { status: 400 });
  }
  const reviewNotes = [
    data.notes,
    approved && requestedFields ? `Approved fields: ${Object.keys(selectedSuggestedChanges).join(", ")}.` : "",
    approved && skippedFields.length ? `Skipped fields: ${skippedFields.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
  const token = decisionToken();
  const changes = approved && !isProfileSuggestion ? sanitizeChanges(selectedSuggestedChanges) : null;
  if (approved && !isProfileSuggestion && (!changes || Object.keys(changes).length === 0)) {
    return jsonResponse({ success: false, error: "NO_VALID_FIELDS_SELECTED", message: "Field yang dipilih tidak ada di suggestion ini." }, { status: 400 });
  }
  const selectedFields = approved ? (profilePlan ? profilePlan.decisionFields : Object.keys(changes || {})) : [];
  const suggestionUpdate = db
    .prepare(
      `UPDATE listing_edit_suggestions
       SET status = ?, reviewed_by_user_id = ?, reviewed_at = CURRENT_TIMESTAMP, review_notes = ?,
           updated_at = CURRENT_TIMESTAMP, decision_token = ?, decision_applied_fields = ?
       WHERE id = ? AND franchise_id = ? AND site_id = ? AND status = 'pending'
         AND suggested_by_user_id IS ? AND field_name IS ? AND reason IS ?
         AND old_value IS ? AND suggested_value IS ? AND created_at IS ? AND updated_at IS ?
         AND ${adminActorPredicate("actor")}
         AND EXISTS (
           SELECT 1 FROM franchises f
           WHERE f.id = listing_edit_suggestions.franchise_id AND f.brand_name IS ? AND f.status IS ?
             AND f.owner_user_id IS ? AND f.updated_at IS ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM franchise_site_publications p
           WHERE p.franchise_id = listing_edit_suggestions.franchise_id AND p.site_id = listing_edit_suggestions.site_id
             AND p.publication_status IS NOT ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM franchisor_profiles fp WHERE fp.id IS ? AND fp.updated_at IS NOT ?
         )${approved ? `
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = listing_edit_suggestions.suggested_by_user_id AND u.status = 'active')` : ""}`,
    )
    .bind(
      status, auth.id, reviewNotes, token, JSON.stringify(selectedFields),
      suggestion.id, suggestion.franchise_id, suggestion.site_id,
      nullish(suggestion.suggested_by_user_id), nullish(suggestion.field_name), nullish(suggestion.reason),
      nullish(suggestion.old_value), nullish(suggestion.suggested_value),
      nullish(suggestion.suggestion_created_at), nullish(suggestion.suggestion_updated_at),
      auth.id,
      nullish(suggestion.brand_name), nullish(suggestion.franchise_status),
      nullish(suggestion.owner_user_id), nullish(suggestion.franchise_updated_at),
      nullish(suggestion.publication_status),
      nullish(suggestion.profile_id), nullish(suggestion.profile_updated_at),
    );
  const suggestionWon = `EXISTS (SELECT 1 FROM listing_edit_suggestions s WHERE s.id = ? AND s.status = ? AND s.decision_token = ?)`;
  const suggestionWonParams = [suggestion.id, status, token];
  const editWon = `EXISTS (SELECT 1 FROM listing_edit_suggestions s WHERE s.id = ? AND s.status = 'approved' AND s.decision_token = ?)`;
  const editWonParams = [suggestion.id, token];
  const statements = [
    suggestionUpdate,
    guardedAuditStatement(
      db,
      suggestionWon,
      suggestionWonParams,
      approved ? "dashboard.edit.approve" : "dashboard.edit.reject",
      "listing_edit_suggestions",
      data.suggestion_id,
      {
        franchise_id: suggestion.franchise_id,
        notes: reviewNotes,
        fields: selectedFields,
        skipped_fields: skippedFields,
        decision_token: token,
      },
      auth.id,
    ),
  ];
  let invariant = "";
  let invariantParams = [];

  if (approved && isProfileSuggestion) {
    const preparedProfile = await prepareReviewedProfile(db, suggestion, selectedSuggestedChanges, auth.id, { token }, profilePlan);
    if (!preparedProfile) return jsonResponse({ success: false, error: 'PROFILE_REVIEW_STALE', message: 'Data pemilik sudah berubah. Tolak usulan lama dan minta pengajuan baru.' }, { status: 409 });
    if (preparedProfile.invalid) return jsonResponse({ success: false, error: 'VALIDATION_ERROR', field: preparedProfile.field, message: preparedProfile.message }, { status: 400 });
    if (preparedProfile.conflict) return jsonResponse({ success: false, error: 'DUPLICATE_ENTRY', message: 'Email atau Nomor WhatsApp ini sudah terdaftar sebelumnya.' }, { status: 409 });
    statements.push(...preparedProfile.statements);
    const { hasListingContact, phoneDecision } = preparedProfile;
    const contactEntries = Object.entries(profilePlan.expectedContact);
    const sharedEntries = Object.entries(profilePlan.expectedShared);
    const allEntries = profilePlan.writeChanges;
    const invariantClauses = [
      "EXISTS (SELECT 1 FROM listing_edit_suggestions s WHERE s.id IS ? AND s.status IS ? AND s.decision_token IS ? AND s.reviewed_by_user_id IS ?)",
    ];
    const invariantBinds = [suggestion.id, status, token, auth.id];
    if (hasListingContact) {
      if (contactEntries.length) {
        const lcChecks = contactEntries.map(([col]) => `lc.${col} IS ?`).join(" AND ");
        invariantClauses.push(`EXISTS (SELECT 1 FROM listing_contacts lc WHERE lc.franchise_id = ? AND lc.owner_user_id IS ? AND ${lcChecks})`);
        invariantBinds.push(suggestion.franchise_id, suggestion.suggested_by_user_id, ...contactEntries.map(([, val]) => nullish(val)));
      }
      if (phoneDecision) {
        invariantClauses.push(`EXISTS (SELECT 1 FROM franchises f WHERE f.id = ? AND f.owner_user_id IS ? AND f.phone IS ?)`);
        invariantBinds.push(suggestion.franchise_id, suggestion.suggested_by_user_id, phoneDecision.after);
      }
      if (sharedEntries.length) {
        const fpChecks = sharedEntries.map(([col]) => `fp.${col} IS ?`).join(" AND ");
        invariantClauses.push(`EXISTS (SELECT 1 FROM franchisor_profiles fp JOIN franchises f ON f.franchisor_profile_id = fp.id WHERE f.id = ? AND f.owner_user_id IS ? AND ${fpChecks})`);
        invariantBinds.push(suggestion.franchise_id, suggestion.suggested_by_user_id, ...sharedEntries.map(([, val]) => nullish(val)));
      }
    } else if (allEntries.length) {
      const profileChecks = allEntries.map(([col]) => `fp.${col} IS ?`).join(" AND ");
      invariantClauses.push(`EXISTS (SELECT 1 FROM franchisor_profiles fp JOIN franchises f ON f.franchisor_profile_id = fp.id WHERE f.id = ? AND f.owner_user_id IS ? AND ${profileChecks})`);
      invariantBinds.push(suggestion.franchise_id, suggestion.suggested_by_user_id, ...allEntries.map(([, val]) => nullish(val)));
    }
    invariantClauses.push(`EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type = 'franchisor_profiles' AND a.action IS ? AND json_extract(a.metadata, '$.decision_token') IS ?)`);
    invariantBinds.push("dashboard.profile.review_applied", token);
    invariant = invariantClauses.join("\n      AND ");
    invariantParams = invariantBinds;
  } else if (approved) {
    const fields = Object.keys(changes);
    const targetSiteIds = await getPublishedSiteIdsForFranchise(db, suggestion.franchise_id, SITE_ID);
    const oldFieldGuards = fields.map((field) => `${field} IS ?`).join(" AND ");
    const ownerGuard = suggestion.reason === OWNER_REVIEW_REASON ? " AND owner_user_id IS ?" : "";
    const updateSql = `UPDATE franchises SET ${fields.map((field) => `${field} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND ${oldFieldGuards}${ownerGuard} AND ${editWon}`;
    const updateBind = [
      ...fields.map((field) => changes[field]),
      suggestion.franchise_id,
      ...fields.map((field) => nullish(previousListing[field])),
      ...(suggestion.reason === OWNER_REVIEW_REASON ? [suggestion.suggested_by_user_id] : []),
      ...editWonParams,
    ];
    statements.push(
      db.prepare(updateSql).bind(...updateBind),
      ...unreservedObjectStatements(db, Object.values(changes)),
      guardedAuditStatement(
        db,
        editWon,
        editWonParams,
        "dashboard.edit.apply",
        "franchise",
        suggestion.franchise_id,
        { suggestion_id: data.suggestion_id, fields, skipped_fields: skippedFields, decision_token: token },
        auth.id,
      ),
      ...fanoutSiteRebuildStatements(db, targetSiteIds, {
        franchiseId: suggestion.franchise_id,
        reason: "dashboard_listing_edit_approved",
        entityType: "listing_edit_suggestions",
        entityId: data.suggestion_id,
        actorUserId: auth.id,
        source: "dashboard",
        metadata: { fields, skipped_fields: skippedFields },
        guardSql: editWon,
        guardParams: editWonParams,
      }),
    );
    const finalChecks = fields.map((field) => `f.${field} IS ?`).join(" AND ");
    invariant = `EXISTS (SELECT 1 FROM listing_edit_suggestions s WHERE s.id IS ? AND s.status IS ? AND s.decision_token IS ? AND s.reviewed_by_user_id IS ?)
      AND EXISTS (SELECT 1 FROM franchises f WHERE f.id = ? AND ${finalChecks})
      AND EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type = 'franchise' AND a.entity_id IS ? AND a.action IS ? AND json_extract(a.metadata, '$.decision_token') IS ?)`;
    invariantParams = [
      suggestion.id, status, token, auth.id,
      suggestion.franchise_id,
      ...fields.map((field) => nullish(changes[field])),
      suggestion.franchise_id, "dashboard.edit.apply", token,
    ];
  } else {
    invariant = `EXISTS (SELECT 1 FROM listing_edit_suggestions s WHERE s.id IS ? AND s.status IS ? AND s.decision_token IS ? AND s.reviewed_by_user_id IS ?)
      AND EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type = 'listing_edit_suggestions' AND a.entity_id IS ? AND a.action IS ? AND json_extract(a.metadata, '$.decision_token') IS ?)`;
    invariantParams = [
      suggestion.id, status, token, auth.id,
      data.suggestion_id, "dashboard.edit.reject", token,
    ];
  }
  statements.push(...commitGuardStatements(db, token, invariant, invariantParams));
  try {
    const results = await db.batch(statements);
    if (results[0]?.meta?.changes !== 1) {
      return jsonResponse({ success: false, error: 'SUGGESTION_ALREADY_REVIEWED',
        message: 'Usulan telah diputuskan. Muat ulang daftar Review.' }, { status: 409 });
    }
  } catch (error) {
    if (/owner_edit_|review_commit_guards|CHECK constraint|decision_token/.test(String(error))) {
      return jsonResponse({ success: false, error: 'SUGGESTION_ALREADY_REVIEWED',
        message: 'Usulan telah diputuskan, datanya berubah, atau catatan pemeriksaan belum lengkap. Muat ulang daftar Review.' }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, status });
}

const BRAND_REVIEW_SELECT = `SELECT r.id, r.franchise_id, r.applicant_user_id, r.status, r.review_notes,
    r.created_at AS review_created_at, r.updated_at AS review_updated_at,
    r.trademark_notice, r.trademark_notice_set_at, r.trademark_notice_set_by,
    f.brand_name, f.status AS franchise_status, f.owner_user_id, f.source_sheet, f.verification_tier, f.slug,
    p.id AS publication_id, p.site_id AS publication_site_id, p.slug AS publication_slug, p.publication_status,
    fp.id AS profile_id, fp.company_name, fp.legal_name, fp.pic_name, fp.nib_number, fp.haki_status, fp.haki_number,
    fp.email_contact, fp.whatsapp, fp.website_url, fp.instagram_url, fp.facebook_url, fp.tiktok_url, fp.youtube_url, fp.linkedin_url,
    u.primary_email AS applicant_email, u.status AS applicant_status
  FROM franchise_submission_reviews r
  JOIN franchises f ON f.id = r.franchise_id
  JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
  LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
  LEFT JOIN users u ON u.id = r.applicant_user_id
  WHERE r.id = ? AND f.source_site_id = ?
  LIMIT 1`;

const BRAND_PROFILE_EVIDENCE_COLUMNS = [
  "id", "company_name", "legal_name", "pic_name", "nib_number", "haki_status", "haki_number",
  "email_contact", "whatsapp", "website_url", "instagram_url", "facebook_url", "tiktok_url", "youtube_url", "linkedin_url",
];

function nullish(value) {
  return value === undefined ? null : value;
}

function brandProfilePredicate(review) {
  return BRAND_PROFILE_EVIDENCE_COLUMNS.map((column) => `fp.${column} IS ?`).join(" AND ");
}

function brandProfileParams(review) {
  return BRAND_PROFILE_EVIDENCE_COLUMNS.map((column) => {
    if (column === "id") return nullish(review.profile_id);
    return nullish(review[column]);
  });
}

async function readBrandReview(db, reviewId) {
  return db.prepare(BRAND_REVIEW_SELECT).bind(SITE_ID, reviewId, SITE_ID).first();
}

export async function handleReviewBrandSubmission(db, auth, data) {
  assertAdmin(auth);
  if (!data.notes?.trim()) return jsonResponse({ success: false, error: "BRAND_EVIDENCE_REQUIRED" }, { status: 400 });
  const review = await readBrandReview(db, data.review_id);
  if (!review) return jsonResponse({ success: false, error: "BRAND_REVIEW_NOT_FOUND" }, { status: 404 });
  if (review.status !== "pending") {
    return jsonResponse({ success: false, error: "BRAND_ALREADY_REVIEWED" }, { status: 409 });
  }
  if (review.franchise_status !== "pending_review" || review.owner_user_id || review.applicant_status !== "active") {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_CONFLICT" }, { status: 409 });
  }
  const approved = data.decision === "approve";
  const currentVersion = brandReviewVersion(review);
  if (typeof data.expected_version !== "string") {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_VERSION_REQUIRED", message: "Muat ulang antrean review sebelum memutuskan." }, { status: 409 });
  }
  if (!isVersionMatch(data.expected_version, currentVersion)) {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_STALE", message: "Data pengajuan berubah sejak Anda membukanya. Muat ulang antrean review." }, { status: 409 });
  }
  if (approved && review.publication_status !== "draft") {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_CONFLICT" }, { status: 409 });
  }
  if (approved) {
    const declaration = await db
      .prepare(
        `SELECT 1 FROM listing_declarations
         WHERE franchise_id = ? AND site_id = ? AND authority = 1 AND truth = 1
           AND EXISTS (SELECT 1 FROM franchisor_submission_attempts a WHERE a.id = listing_declarations.attempt_id AND a.kind = 'brand' AND a.status = 'approved')
         LIMIT 1`,
      )
      .bind(review.franchise_id, SITE_ID)
      .first();
    if (!declaration) {
      return jsonResponse(
        {
          success: false,
          error: "DECLARATIONS_REQUIRED",
          message: "Menunggu pernyataan pemohon. Listing hanya bisa diterbitkan setelah pemohon mengisi kedua pernyataan.",
        },
        { status: 409 },
      );
    }
  }
  if (!approved && !["draft", "hidden"].includes(review.publication_status)) {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_CONFLICT" }, { status: 409 });
  }
  const token = decisionToken();
  const status = approved ? "approved" : "rejected";
  const notes = data.notes.trim();
  const reviewUpdate = db
    .prepare(
      `UPDATE franchise_submission_reviews
       SET status = ?, review_notes = ?, reviewed_by_user_id = ?, reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP, decision_token = ?,
           trademark_notice = NULL, trademark_notice_set_by = NULL, trademark_notice_set_at = NULL
       WHERE id = ? AND franchise_id = ? AND status = 'pending' AND applicant_user_id IS ?
         AND review_notes IS ? AND created_at IS ? AND updated_at IS ?
         AND trademark_notice IS ? AND trademark_notice_set_at IS ? AND trademark_notice_set_by IS ?
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = franchise_submission_reviews.applicant_user_id AND u.status = 'active')
         AND ${adminActorPredicate("actor")}
         AND EXISTS (
           SELECT 1 FROM franchises f
           WHERE f.id = franchise_submission_reviews.franchise_id
             AND f.brand_name IS ? AND f.status = 'pending_review' AND f.owner_user_id IS NULL
             AND f.source_sheet = 'FRANCHISOR' AND f.verification_tier IS ? AND f.slug IS ?
         )
         AND EXISTS (
           SELECT 1 FROM franchise_site_publications p
           WHERE p.id IS ? AND p.franchise_id = franchise_submission_reviews.franchise_id
             AND p.site_id = ? AND p.slug IS ? AND p.publication_status IS ?
         )
         AND EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE ${brandProfilePredicate(review)})`,
    )
    .bind(
      status, notes, auth.id, token,
      review.id, review.franchise_id, nullish(review.applicant_user_id),
      nullish(review.review_notes), nullish(review.review_created_at), nullish(review.review_updated_at),
      nullish(review.trademark_notice), nullish(review.trademark_notice_set_at), nullish(review.trademark_notice_set_by),
      auth.id,
      nullish(review.brand_name), nullish(review.verification_tier), nullish(review.slug),
      nullish(review.publication_id), review.publication_site_id, nullish(review.publication_slug), nullish(review.publication_status),
      ...brandProfileParams(review),
    );
  const reviewWon = `EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.id = ? AND r.status = ? AND r.decision_token = ?)`;
  const reviewWonParams = [review.id, status, token];
  const statements = [reviewUpdate];
  if (approved) {
    statements.push(
      db
        .prepare(
          `UPDATE franchises SET status = 'free', owner_user_id = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'pending_review' AND owner_user_id IS NULL AND ${reviewWon}`,
        )
        .bind(review.applicant_user_id, review.franchise_id, ...reviewWonParams),
      db
        .prepare(
          `UPDATE franchise_site_publications
           SET publication_status = 'published', first_published_at = COALESCE(first_published_at, CURRENT_TIMESTAMP),
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND site_id = ? AND publication_status = 'draft' AND ${reviewWon}`,
        )
        .bind(review.publication_id, review.publication_site_id, ...reviewWonParams),
    );
  } else {
    statements.push(
      db
        .prepare(
          `UPDATE franchises SET status = 'archived', updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'pending_review' AND owner_user_id IS NULL AND ${reviewWon}`,
        )
        .bind(review.franchise_id, ...reviewWonParams),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE franchisor_submission_attempts SET status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE franchise_id = ? AND status = 'pending' AND ${reviewWon}`,
      )
      .bind(status, review.franchise_id, ...reviewWonParams),
    guardedAuditStatement(
      db,
      reviewWon,
      reviewWonParams,
      `dashboard.brand_submission.${status}`,
      "franchises",
      review.franchise_id,
      { brand_name: review.brand_name, review_id: review.id, verification_notes: notes, decision_token: token },
      auth.id,
    ),
  );
  if (approved) {
    statements.push(...siteRebuildStatements(db, {
      siteId: SITE_ID,
      franchiseId: review.franchise_id,
      reason: "brand_submission_approved",
      entityType: "franchises",
      entityId: review.franchise_id,
      actorUserId: auth.id,
      source: "dashboard",
      metadata: { review_id: review.id, brand_name: review.brand_name },
      guardSql: reviewWon,
      guardParams: reviewWonParams,
    }));
  }
  const expectedPublication = approved ? "published" : review.publication_status;
  const invariant = `EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.id IS ? AND r.status IS ? AND r.decision_token IS ? AND r.reviewed_by_user_id IS ? AND r.trademark_notice IS NULL)
    AND ${approved
      ? `EXISTS (SELECT 1 FROM franchises f WHERE f.id = ? AND f.status = 'free' AND f.owner_user_id IS ?)`
      : `EXISTS (SELECT 1 FROM franchises f WHERE f.id = ? AND f.status = 'archived' AND f.owner_user_id IS NULL)`}
    AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id IS ? AND p.site_id = ? AND p.publication_status IS ?)
    AND EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type = 'franchises' AND a.entity_id IS ? AND a.action IS ? AND json_extract(a.metadata, '$.decision_token') IS ?)`;
  const invariantParams = [
    review.id, status, token, auth.id,
    review.franchise_id,
    ...(approved ? [review.applicant_user_id] : []),
    review.publication_id,
    review.publication_site_id,
    expectedPublication,
    review.franchise_id,
    `dashboard.brand_submission.${status}`,
    token,
  ];
  statements.push(...commitGuardStatements(db, token, invariant, invariantParams));
  try {
    const results = await db.batch(statements);
    if (results[0]?.meta?.changes !== 1) {
      return jsonResponse({ success: false, error: "BRAND_REVIEW_CONFLICT" }, { status: 409 });
    }
  } catch (error) {
    if (/new_brand_|review_commit_guards|CHECK constraint|trademark_notice/.test(String(error))) {
      return jsonResponse({ success: false, error: "BRAND_REVIEW_CONFLICT", message: "Pengajuan berubah atau sudah diputuskan. Muat ulang antrean review." }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, status, franchise_id: review.franchise_id, version: brandReviewVersion({ ...review, status, review_notes: notes, trademark_notice: null, trademark_notice_set_at: null, trademark_notice_set_by: null }) });
}

export async function handleRequestTrademarkProof(db, auth, data) {
  assertAdmin(auth);
  // The applicant-facing notice is fixed guidance. Custom text is no longer accepted.
  const notice = DEFAULT_TRADEMARK_NOTICE;
  const review = await readBrandReview(db, data.review_id);
  if (!review) return jsonResponse({ success: false, error: "BRAND_REVIEW_NOT_FOUND" }, { status: 404 });
  if (review.status !== "pending") {
    return jsonResponse({ success: false, error: "BRAND_ALREADY_REVIEWED", message: "Pengajuan sudah diputuskan." }, { status: 409 });
  }
  if (review.franchise_status !== "pending_review" || review.owner_user_id) {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_CONFLICT" }, { status: 409 });
  }
  if (typeof data.expected_version !== "string" || !isVersionMatch(data.expected_version, brandReviewVersion(review))) {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_STALE", message: "Data pengajuan berubah. Muat ulang antrean review." }, { status: 409 });
  }
  const result = await db
    .prepare(
      `UPDATE franchise_submission_reviews
       SET trademark_notice = ?, trademark_notice_set_by = ?, trademark_notice_set_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND franchise_id = ? AND status = 'pending'
         AND review_notes IS ? AND created_at IS ? AND updated_at IS ?
         AND trademark_notice IS ? AND trademark_notice_set_at IS ? AND trademark_notice_set_by IS ?
         AND EXISTS (SELECT 1 FROM franchises f WHERE f.id = franchise_submission_reviews.franchise_id
               AND f.brand_name IS ? AND f.status = 'pending_review' AND f.owner_user_id IS NULL)
         AND ${adminActorPredicate("actor")}`,
    )
    .bind(
      notice, auth.id, review.id, review.franchise_id,
      nullish(review.review_notes), nullish(review.review_created_at), nullish(review.review_updated_at),
      nullish(review.trademark_notice), nullish(review.trademark_notice_set_at), nullish(review.trademark_notice_set_by),
      nullish(review.brand_name), auth.id,
    )
    .run();
  if (result?.meta?.changes !== 1) {
    return jsonResponse({ success: false, error: "TRADEMARK_NOTICE_STALE", message: "Pengajuan berubah atau sudah diputuskan." }, { status: 409 });
  }
  return jsonResponse({ success: true, review_id: review.id, trademark_notice: notice });
}

export async function handleClearTrademarkProof(db, auth, data) {
  assertAdmin(auth);
  const review = await readBrandReview(db, data.review_id);
  if (!review) return jsonResponse({ success: false, error: "BRAND_REVIEW_NOT_FOUND" }, { status: 404 });
  if (review.status !== "pending") {
    return jsonResponse({ success: false, error: "BRAND_ALREADY_REVIEWED", message: "Pengajuan sudah diputuskan." }, { status: 409 });
  }
  if (typeof data.expected_version !== "string" || !isVersionMatch(data.expected_version, brandReviewVersion(review))) {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_STALE", message: "Data pengajuan berubah. Muat ulang antrean review." }, { status: 409 });
  }
  const result = await db
    .prepare(
      `UPDATE franchise_submission_reviews
       SET trademark_notice = NULL, trademark_notice_set_by = NULL, trademark_notice_set_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND franchise_id = ? AND status = 'pending'
         AND review_notes IS ? AND created_at IS ? AND updated_at IS ?
         AND trademark_notice IS ? AND trademark_notice_set_at IS ? AND trademark_notice_set_by IS ?
         AND EXISTS (SELECT 1 FROM franchises f WHERE f.id = franchise_submission_reviews.franchise_id
               AND f.brand_name IS ? AND f.status = 'pending_review' AND f.owner_user_id IS NULL)
         AND ${adminActorPredicate("actor")}`,
    )
    .bind(
      review.id, review.franchise_id,
      nullish(review.review_notes), nullish(review.review_created_at), nullish(review.review_updated_at),
      nullish(review.trademark_notice), nullish(review.trademark_notice_set_at), nullish(review.trademark_notice_set_by),
      nullish(review.brand_name), auth.id,
    )
    .run();
  if (result?.meta?.changes !== 1) {
    return jsonResponse({ success: false, error: "TRADEMARK_NOTICE_STALE", message: "Pengajuan berubah atau sudah diputuskan." }, { status: 409 });
  }
  return jsonResponse({ success: true, review_id: review.id, trademark_notice: null });
}

const CLAIM_REVIEW_SELECT = `SELECT fc.id, fc.franchise_id, fc.claimant_user_id, fc.franchisor_profile_id,
    fc.status, fc.evidence_text, fc.review_notes,
    fc.created_at AS claim_created_at, fc.updated_at AS claim_updated_at,
    f.brand_name, f.status AS franchise_status, f.owner_user_id, f.source_sheet, f.verification_tier,
    fp.company_name, fp.pic_name, fp.nib_number, fp.haki_status, fp.haki_number,
    fp.email_contact, fp.whatsapp, fp.website_url,
    u.primary_email AS claimant_email, u.status AS claimant_status
  FROM franchise_claims fc
  JOIN franchises f ON f.id = fc.franchise_id
  LEFT JOIN franchisor_profiles fp ON fp.id = fc.franchisor_profile_id
  LEFT JOIN users u ON u.id = fc.claimant_user_id
  WHERE fc.id = ? AND fc.source_site_id = ?
  LIMIT 1`;

const CLAIM_PROFILE_EVIDENCE_COLUMNS = [
  "company_name", "pic_name", "nib_number", "haki_status", "haki_number", "email_contact", "whatsapp", "website_url",
];

export async function handleReviewClaim(db, auth, data) {
  assertAdmin(auth);
  const claim = await db.prepare(CLAIM_REVIEW_SELECT).bind(data.claim_id, SITE_ID).first();
  if (!claim) return jsonResponse({ success: false, error: "CLAIM_NOT_FOUND" }, { status: 404 });
  if (claim.status !== "pending") {
    return jsonResponse({ success: false, error: "CLAIM_ALREADY_REVIEWED", status: claim.status }, { status: 409 });
  }
  const approved = data.decision === "approve";
  if (approved && (!data.notes?.trim() || !claim.claimant_user_id || !claim.franchisor_profile_id)) {
    return jsonResponse({ success: false, error: "CLAIM_EVIDENCE_REQUIRED", message: "Catat bukti verifikasi independen sebelum menyetujui klaim." }, { status: 400 });
  }
  if (claim.claimant_status && claim.claimant_status !== "active") {
    return jsonResponse({ success: false, error: "CLAIM_OWNER_CONFLICT", message: "Akun pengaju tidak aktif. Klaim tidak dapat diputuskan." }, { status: 409 });
  }
  if (typeof data.expected_version !== "string") {
    return jsonResponse({ success: false, error: "CLAIM_VERSION_REQUIRED", message: "Muat ulang antrean klaim sebelum memutuskan." }, { status: 409 });
  }
  if (!isVersionMatch(data.expected_version, claimReviewVersion(claim))) {
    return jsonResponse({ success: false, error: "CLAIM_OWNER_CONFLICT", message: "Klaim atau data listing berubah sejak Anda membukanya. Muat ulang dashboard." }, { status: 409 });
  }
  if (approved && (claim.owner_user_id || claim.franchise_status !== "unclaimed" || claim.source_sheet !== "UNCLAIMED")) {
    return jsonResponse({ success: false, error: "CLAIM_OWNER_CONFLICT", message: "Listing tidak lagi tersedia untuk diklaim. Periksa pemilik dan statusnya." }, { status: 409 });
  }
  const token = decisionToken();
  const status = approved ? "approved" : "rejected";
  const notes = data.notes || "";
  const profileClause = CLAIM_PROFILE_EVIDENCE_COLUMNS.map((column) => `fp.${column} IS ?`).join(" AND ");
  const claimUpdate = db
    .prepare(
      `UPDATE franchise_claims
       SET status = ?, reviewed_by_user_id = ?, reviewed_at = CURRENT_TIMESTAMP, review_notes = ?,
           updated_at = CURRENT_TIMESTAMP, decision_token = ?
       WHERE id = ? AND franchise_id = ? AND status = 'pending'
         AND claimant_user_id IS ? AND franchisor_profile_id IS ?
         AND evidence_text IS ? AND review_notes IS ? AND created_at IS ? AND updated_at IS ?
         AND ${adminActorPredicate("actor")}
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = franchise_claims.claimant_user_id AND u.status = 'active')
         AND EXISTS (
           SELECT 1 FROM franchises f
           WHERE f.id = franchise_claims.franchise_id AND f.brand_name IS ? AND f.status IS ?
             AND f.owner_user_id IS ? AND f.source_sheet IS ? AND f.verification_tier IS ?
         )
         AND EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE fp.id IS ? AND ${profileClause})`,
    )
    .bind(
      status, auth.id, notes, token,
      claim.id, claim.franchise_id, nullish(claim.claimant_user_id), nullish(claim.franchisor_profile_id),
      nullish(claim.evidence_text), nullish(claim.review_notes), nullish(claim.claim_created_at), nullish(claim.claim_updated_at),
      auth.id,
      nullish(claim.brand_name), nullish(claim.franchise_status), nullish(claim.owner_user_id),
      nullish(claim.source_sheet), nullish(claim.verification_tier),
      nullish(claim.franchisor_profile_id), ...CLAIM_PROFILE_EVIDENCE_COLUMNS.map((column) => nullish(claim[column])),
    );
  const claimWon = `EXISTS (SELECT 1 FROM franchise_claims c WHERE c.id = ? AND c.status = ? AND c.decision_token = ?)`;
  const claimWonParams = [claim.id, status, token];
  const statements = [claimUpdate];
  if (approved) {
    statements.push(
      db
        .prepare(
          `UPDATE franchises
           SET owner_user_id = COALESCE(?, owner_user_id),
               franchisor_profile_id = COALESCE(?, franchisor_profile_id),
               status = CASE WHEN status = 'unclaimed' THEN 'free' ELSE status END,
               verification_tier = CASE WHEN verification_tier = 'unclaimed' THEN 'free' ELSE verification_tier END,
               source_sheet = 'FRANCHISOR',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND owner_user_id IS NULL AND status = 'unclaimed' AND source_sheet = 'UNCLAIMED' AND ${claimWon}`,
        )
        .bind(claim.claimant_user_id, claim.franchisor_profile_id, claim.franchise_id, ...claimWonParams),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE franchisor_submission_attempts SET status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE claim_id = ? AND status = 'pending' AND ${claimWon}`,
      )
      .bind(status, claim.id, ...claimWonParams),
    guardedAuditStatement(
      db,
      claimWon,
      claimWonParams,
      approved ? "dashboard.claim.approve" : "dashboard.claim.reject",
      "franchise_claims",
      data.claim_id,
      { franchise_id: claim.franchise_id, claimant_user_id: claim.claimant_user_id, notes: data.notes, decision_token: token },
      auth.id,
    ),
  );
  if (approved) {
    statements.push(
      guardedAuditStatement(
        db,
        claimWon,
        claimWonParams,
        "dashboard.claim.apply_owner",
        "franchise",
        claim.franchise_id,
        { claim_id: data.claim_id, claimant_user_id: claim.claimant_user_id, decision_token: token },
        auth.id,
      ),
      ...fanoutSiteRebuildStatements(db, await getPublishedSiteIdsForFranchise(db, claim.franchise_id, SITE_ID), {
        franchiseId: claim.franchise_id,
        reason: "dashboard_claim_approved",
        entityType: "franchise_claims",
        entityId: data.claim_id,
        actorUserId: auth.id,
        source: "dashboard",
        metadata: { claimant_user_id: claim.claimant_user_id },
        guardSql: claimWon,
        guardParams: claimWonParams,
      }),
    );
  }
  const expectedTier = approved && claim.verification_tier === "unclaimed" ? "free" : claim.verification_tier;
  const invariant = `EXISTS (SELECT 1 FROM franchise_claims c WHERE c.id IS ? AND c.status IS ? AND c.decision_token IS ? AND c.reviewed_by_user_id IS ?)
    AND ${approved
      ? `EXISTS (SELECT 1 FROM franchises f WHERE f.id = ? AND f.owner_user_id IS ? AND f.franchisor_profile_id IS ? AND f.status = 'free' AND f.source_sheet = 'FRANCHISOR' AND f.verification_tier IS ?)`
      : `EXISTS (SELECT 1 FROM franchises f WHERE f.id = ? AND f.owner_user_id IS ? AND f.status IS ? AND f.source_sheet IS ? AND f.verification_tier IS ?)`}
    AND EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type = 'franchise_claims' AND a.entity_id IS ? AND json_extract(a.metadata, '$.decision_token') IS ?)`;
  const invariantParams = approved
    ? [
        claim.id, status, token, auth.id,
        claim.franchise_id, claim.claimant_user_id, claim.franchisor_profile_id, expectedTier,
        claim.id, token,
      ]
    : [
        claim.id, status, token, auth.id,
        claim.franchise_id, claim.owner_user_id, claim.franchise_status, claim.source_sheet, claim.verification_tier,
        claim.id, token,
      ];
  statements.push(...commitGuardStatements(db, token, invariant, invariantParams));
  try {
    const result = await db.batch(statements);
    if (result[0]?.meta?.changes !== 1) {
      return jsonResponse({ success: false, error: "CLAIM_OWNER_CONFLICT", message: "Klaim atau pemilik berubah saat ditinjau. Muat ulang dashboard." }, { status: 409 });
    }
  } catch (error) {
    if (/claim_|review_commit_guards|CHECK constraint|owner_edit_/.test(String(error))) {
      return jsonResponse({ success: false, error: "CLAIM_OWNER_CONFLICT", message: "Klaim atau pemilik berubah saat ditinjau. Muat ulang dashboard." }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, status, version: claimReviewVersion({ ...claim, status, review_notes: notes }) });
}

export async function handleRefreshQualityChecks(db, auth) {
  const result = await refreshDashboardQualityChecks(db, auth);
  return jsonResponse({ success: true, result });
}

export async function handleUpdatePublication(db, auth, data) {
  assertAdmin(auth);
  const publication = await db
    .prepare(
      `SELECT p.*, f.brand_name, f.status AS franchise_status,
              (SELECT r.status FROM franchise_submission_reviews r WHERE r.franchise_id = f.id
                ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS brand_review_status
       FROM franchise_site_publications p
       JOIN franchises f ON f.id = p.franchise_id
       WHERE p.franchise_id = ? AND p.site_id = ?
       LIMIT 1`
    )
    .bind(data.franchise_id, data.site_id)
    .first();

  if (!publication) return jsonResponse({ success: false, error: "PUBLICATION_NOT_FOUND" }, { status: 404 });

  if (publication.brand_review_status === "pending") {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_REQUIRED", message: "Pengajuan brand masih menunggu kepemilikan. Selesaikan review brand sebelum mengubah publikasi." }, { status: 409 });
  }
  if (data.publication_status === "published" && publication.brand_review_status && publication.brand_review_status !== "approved") {
    return jsonResponse({ success: false, error: "BRAND_REVIEW_REQUIRED", message: "Verifikasi kepemilikan brand sebelum menerbitkan listing." }, { status: 409 });
  }
  if (data.publication_status === "published" && !["unclaimed", "free", "verified", "premium"].includes(String(publication.franchise_status || ""))) {
    return jsonResponse({ success: false, error: "PUBLICATION_NOT_ELIGIBLE", message: "Status listing tidak memenuhi syarat untuk tayang publik." }, { status: 409 });
  }
  const token = decisionToken();
  const guard = `EXISTS (SELECT 1 FROM review_commit_guards g WHERE g.token = ? AND g.ok = 1)`;
  const predicate = `franchise_id = ? AND site_id = ? AND publication_status IS ?
    AND NOT EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = ? AND r.status = 'pending' AND ? <> 'published')
    AND ${adminActorPredicate("actor")}
    AND NOT EXISTS (
      SELECT 1 FROM franchises f
      WHERE f.id = franchise_site_publications.franchise_id
        AND ? = 'published'
        AND (f.status NOT IN ('unclaimed', 'free', 'verified', 'premium')
             OR EXISTS (SELECT 1 FROM franchise_submission_reviews sr WHERE sr.franchise_id = f.id AND sr.status <> 'approved'))
    )`;
  const predicateParams = [data.franchise_id, data.site_id, publication.publication_status, data.franchise_id, data.publication_status, auth.id, data.publication_status];
  const statements = [
    db
      .prepare(`INSERT INTO review_commit_guards (token, ok) SELECT ?, CASE WHEN EXISTS (SELECT 1 FROM franchise_site_publications WHERE ${predicate}) THEN 1 ELSE 0 END`)
      .bind(token, ...predicateParams),
    db
      .prepare(
        `UPDATE franchise_site_publications
         SET publication_status = ?,
             first_published_at = CASE WHEN ? = 'published' AND first_published_at IS NULL THEN CURRENT_TIMESTAMP ELSE first_published_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE franchise_id = ? AND site_id = ? AND publication_status IS ?
           AND NOT EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = ? AND r.status = 'pending' AND ? <> 'published')
           AND NOT EXISTS (
             SELECT 1 FROM franchises f
             WHERE f.id = franchise_site_publications.franchise_id
               AND ? = 'published'
               AND (f.status NOT IN ('unclaimed', 'free', 'verified', 'premium')
                    OR EXISTS (SELECT 1 FROM franchise_submission_reviews sr WHERE sr.franchise_id = f.id AND sr.status <> 'approved'))
           )
           AND ${guard}`,
      )
      .bind(data.publication_status, data.publication_status, data.franchise_id, data.site_id, publication.publication_status, data.franchise_id, data.publication_status, data.publication_status, token),
    guardedAuditStatement(db, guard, [token], "dashboard.publication.update", "franchise_site_publications", publication.id, {
      franchise_id: data.franchise_id,
      site_id: data.site_id,
      from: publication.publication_status,
      to: data.publication_status,
      decision_token: token,
    }, auth.id),
  ];
  statements.push(
    ...siteRebuildStatements(db, {
      siteId: data.site_id,
      franchiseId: data.franchise_id,
      reason: "dashboard_publication_update",
      entityType: "franchise_site_publications",
      entityId: publication.id,
      actorUserId: auth.id,
      source: "dashboard",
      metadata: { from: publication.publication_status, to: data.publication_status, brand_name: publication.brand_name },
      guardSql: guard,
      guardParams: [token],
    }),
  );
  statements.push(
    ...commitGuardStatements(
      db,
      `${token}_commit`,
      `EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id IS ? AND p.franchise_id IS ? AND p.site_id IS ? AND p.publication_status IS ?)
       AND EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type = 'franchise_site_publications' AND a.entity_id IS ? AND json_extract(a.metadata, '$.decision_token') IS ?)`,
      [publication.id, data.franchise_id, data.site_id, data.publication_status, publication.id, token],
    ),
    db.prepare("DELETE FROM review_commit_guards WHERE token = ?").bind(token),
  );
  try {
    await db.batch(statements);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint|BRAND_REVIEW/.test(String(error))) {
      return jsonResponse({ success: false, error: "PUBLICATION_CONFLICT", message: "Publikasi berubah atau pengajuan brand masih belum diputuskan. Muat ulang dashboard." }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, publication_status: data.publication_status });
}

export async function handleResolveListingReport(db, auth, data) {
  assertAdmin(auth);
  const report = await db
    .prepare(
      `SELECT r.id, r.site_id, r.franchise_id, r.publication_id, r.reason, r.handled_at, r.created_at,
              p.slug, p.publication_status
       FROM listing_reports r
       JOIN franchise_site_publications p ON p.id = r.publication_id AND p.site_id = r.site_id
       JOIN franchises f ON f.id = r.franchise_id
       WHERE r.id = ? AND r.site_id = ?
       LIMIT 1`,
    )
    .bind(data.report_id, SITE_ID)
    .first();
  if (!report) return jsonResponse({ success: false, error: "REPORT_NOT_FOUND" }, { status: 404 });
  if (report.handled_at) return jsonResponse({ success: false, error: "REPORT_ALREADY_HANDLED", message: "Laporan ini sudah ditangani." }, { status: 409 });
  if (
    data.publication_id !== report.publication_id
    || data.slug !== report.slug
    || data.expected_publication_status !== report.publication_status
  ) {
    return jsonResponse({ success: false, error: "REPORT_CONFLICT", message: "Penawaran atau laporan berubah. Muat ulang antrean." }, { status: 409 });
  }

  const operationToken = decisionToken();
  const commitToken = decisionToken();
  if (data.decision === "dismiss") {
    const reportDone = `EXISTS (SELECT 1 FROM listing_reports r WHERE r.id IS ? AND r.site_id IS ? AND r.handled_at IS NOT NULL AND r.handled_by IS ? AND r.operation_token IS ?)`;
    const done = `${reportDone}
      AND EXISTS (SELECT 1 FROM audit_events ae WHERE ae.entity_type = 'listing_reports' AND ae.entity_id IS ? AND ae.action = 'dashboard.listing_report.dismissed' AND ae.actor_user_id IS ? AND json_extract(ae.metadata, '$.operation_token') IS ?)`;
    const doneParams = [report.id, SITE_ID, auth.id, operationToken, report.id, auth.id, operationToken];
    const statements = [
      db
        .prepare(
          `UPDATE listing_reports
           SET handled_at = CURRENT_TIMESTAMP, handled_by = ?, operation_token = ?
           WHERE id = ? AND site_id = ? AND publication_id IS ? AND handled_at IS NULL
             AND ${adminActorPredicate("actor")}`,
        )
        .bind(auth.id, operationToken, report.id, SITE_ID, report.publication_id, auth.id),
      guardedAuditStatement(
        db,
        reportDone,
        [report.id, SITE_ID, auth.id, operationToken],
        "dashboard.listing_report.dismissed",
        "listing_reports",
        report.id,
        { report_id: report.id, publication_id: report.publication_id, franchise_id: report.franchise_id, site_id: SITE_ID, operation_token: operationToken },
        auth.id,
      ),
      ...commitGuardStatements(db, commitToken, done, doneParams),
    ];
    try {
      const result = await db.batch(statements);
      if (result[0]?.meta?.changes !== 1) {
        return jsonResponse({ success: false, error: "REPORT_ALREADY_HANDLED", message: "Laporan ini sudah ditangani." }, { status: 409 });
      }
    } catch (error) {
      if (/review_commit_guards|CHECK constraint/.test(String(error))) {
        return jsonResponse({ success: false, error: "REPORT_CONFLICT", message: "Laporan berubah. Muat ulang antrean." }, { status: 409 });
      }
      throw error;
    }
    return jsonResponse({ success: true, status: "dismissed", message: "Laporan ditutup tanpa perubahan penawaran." });
  }

  if (report.publication_status !== "published") {
    return jsonResponse({ success: false, error: "REPORT_CONFLICT", message: "Penawaran atau laporan berubah. Muat ulang antrean." }, { status: 409 });
  }
  const reportDone = `EXISTS (SELECT 1 FROM listing_reports r WHERE r.id IS ? AND r.site_id IS ? AND r.handled_at IS NOT NULL AND r.handled_by IS ? AND r.operation_token IS ?)`;
  const reportDoneParams = [report.id, SITE_ID, auth.id, operationToken];
  const done = `${reportDone}
    AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id IS ? AND p.site_id IS ? AND p.franchise_id IS ? AND p.publication_status = 'hidden' AND p.slug IS ?)
    AND EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id IS ? AND mh.site_id IS ? AND mh.cleared_at IS NULL AND mh.created_by IS ? AND mh.operation_token IS ?)
    AND EXISTS (SELECT 1 FROM audit_events ae WHERE ae.entity_type = 'listing_reports' AND ae.entity_id IS ? AND ae.action = 'dashboard.listing_report.hidden' AND ae.actor_user_id IS ? AND json_extract(ae.metadata, '$.operation_token') IS ?)
    AND EXISTS (SELECT 1 FROM site_rebuild_requests sr WHERE sr.site_id = ? AND sr.franchise_id IS ? AND sr.reason = 'moderation_listing_hidden' AND sr.entity_id IS ? AND sr.status IN ('pending', 'failed_retryable') AND json_extract(sr.metadata, '$.operation_token') IS ?)`;
  const doneParams = [
    ...reportDoneParams,
    report.publication_id, SITE_ID, report.franchise_id, report.slug,
    report.publication_id, SITE_ID, auth.id, operationToken,
    report.id, auth.id, operationToken,
    SITE_ID, report.franchise_id, report.publication_id, operationToken,
  ];
  const statements = [
    db
      .prepare(
        `UPDATE listing_reports
         SET handled_at = CURRENT_TIMESTAMP, handled_by = ?, operation_token = ?
         WHERE id = ? AND site_id = ? AND publication_id IS ? AND handled_at IS NULL
           AND ${adminActorPredicate("actor")}`,
      )
      .bind(auth.id, operationToken, report.id, SITE_ID, report.publication_id, auth.id),
    db
      .prepare(
        `UPDATE franchise_site_publications
         SET publication_status = 'hidden', updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND site_id = ? AND franchise_id = ? AND publication_status IS ? AND slug IS ?
           AND ${adminActorPredicate("actor")}
           AND EXISTS (SELECT 1 FROM listing_reports r WHERE r.id = ? AND r.site_id = ? AND r.operation_token IS ? AND r.handled_at IS NOT NULL)`,
      )
      .bind(report.publication_id, SITE_ID, report.franchise_id, report.publication_status, report.slug, auth.id, report.id, SITE_ID, operationToken),
    db
      .prepare(
        `INSERT INTO listing_moderation_holds (
           publication_id, site_id, franchise_id, report_id, reason, created_by, created_at, cleared_at, cleared_by, operation_token
         ) SELECT ?, ?, ?, ?, 'reported_listing_hidden', ?, CURRENT_TIMESTAMP, NULL, NULL, ?
           WHERE EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id = ? AND p.site_id = ? AND p.publication_status = 'hidden')
             AND EXISTS (SELECT 1 FROM listing_reports r WHERE r.id = ? AND r.site_id = ? AND r.operation_token IS ?)
         ON CONFLICT(publication_id) DO UPDATE SET
           site_id = excluded.site_id,
           franchise_id = excluded.franchise_id,
           report_id = excluded.report_id,
           reason = excluded.reason,
           created_by = excluded.created_by,
           created_at = CURRENT_TIMESTAMP,
           cleared_at = NULL,
           cleared_by = NULL,
           operation_token = excluded.operation_token`,
      )
      .bind(
        report.publication_id, SITE_ID, report.franchise_id, report.id, auth.id, operationToken,
        report.publication_id, SITE_ID, report.id, SITE_ID, operationToken,
      ),
    guardedAuditStatement(
      db,
      `${reportDone} AND EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = ? AND mh.cleared_at IS NULL AND mh.operation_token IS ?)`,
      [...reportDoneParams, report.publication_id, operationToken],
      "dashboard.listing_report.hidden",
      "listing_reports",
      report.id,
      { report_id: report.id, publication_id: report.publication_id, franchise_id: report.franchise_id, site_id: SITE_ID, operation_token: operationToken },
      auth.id,
    ),
    ...siteRebuildStatements(db, {
      siteId: SITE_ID,
      franchiseId: report.franchise_id,
      reason: "moderation_listing_hidden",
      entityType: "franchise_site_publications",
      entityId: report.publication_id,
      actorUserId: auth.id,
      source: "dashboard",
      metadata: { publication_id: report.publication_id, franchise_id: report.franchise_id, report_id: report.id, slug: report.slug, operation_token: operationToken },
      guardSql: `${reportDone} AND EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = ? AND mh.cleared_at IS NULL AND mh.operation_token IS ?)`,
      guardParams: [...reportDoneParams, report.publication_id, operationToken],
    }),
    ...commitGuardStatements(db, commitToken, done, doneParams),
  ];
  try {
    const result = await db.batch(statements);
    // D1's reported row count includes rows modified by brand_proof_generations triggers,
    // while commitGuardStatements verifies the exact publication_status + operation_token.
    if (Number(result[0]?.meta?.changes || 0) < 1 || Number(result[1]?.meta?.changes || 0) < 1) {
      return jsonResponse({ success: false, error: "REPORT_CONFLICT", message: "Penawaran atau laporan berubah. Muat ulang antrean." }, { status: 409 });
    }
  } catch (error) {
    if (/review_commit_guards|CHECK constraint|moderation_hold/.test(String(error))) {
      return jsonResponse({ success: false, error: "REPORT_CONFLICT", message: "Penawaran atau laporan berubah. Muat ulang antrean." }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({
    success: true,
    status: "hidden",
    publication_status: "hidden",
    message: "Disembunyikan dari direktori. Penghapusan halaman sedang diproses.",
  });
}

export async function handleRestoreModeratedListing(db, auth, data) {
  assertAdmin(auth);
  const HOLD_CHANGED_MESSAGE = "Penahanan sudah berubah. Muat ulang daftar laporan.";
  if (typeof data.expected_report_id !== "string" || !data.expected_report_id.trim()) {
    return jsonResponse({ success: false, error: "HOLD_CONFLICT", message: HOLD_CHANGED_MESSAGE }, { status: 409 });
  }
  const hold = await db
    .prepare(
      `SELECT mh.publication_id, mh.site_id, mh.franchise_id, mh.report_id, mh.operation_token AS hide_operation_token,
              p.slug, p.publication_status
       FROM listing_moderation_holds mh
       JOIN franchise_site_publications p ON p.id = mh.publication_id AND p.site_id = mh.site_id
       WHERE mh.publication_id = ? AND mh.site_id = ? AND mh.report_id IS ? AND mh.cleared_at IS NULL
       LIMIT 1`,
    )
    .bind(data.publication_id, SITE_ID, data.expected_report_id)
    .first();
  if (!hold) {
    const existing = await db
      .prepare("SELECT publication_id, report_id FROM listing_moderation_holds WHERE publication_id = ? AND site_id = ? AND cleared_at IS NULL LIMIT 1")
      .bind(data.publication_id, SITE_ID)
      .first();
    if (existing) {
      return jsonResponse({ success: false, error: "HOLD_CONFLICT", message: HOLD_CHANGED_MESSAGE }, { status: 409 });
    }
    return jsonResponse({ success: false, error: "HOLD_NOT_FOUND", message: HOLD_CHANGED_MESSAGE }, { status: 404 });
  }
  if (data.slug !== hold.slug || data.expected_publication_status !== hold.publication_status || data.expected_report_id !== hold.report_id) {
    return jsonResponse({ success: false, error: "HOLD_CONFLICT", message: HOLD_CHANGED_MESSAGE }, { status: 409 });
  }
  const operationToken = decisionToken();
  const commitToken = decisionToken();
  const holdDone = `EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id IS ? AND mh.site_id IS ? AND mh.report_id IS ? AND mh.cleared_at IS NOT NULL AND mh.cleared_by IS ? AND mh.operation_token IS ?)`;
  const holdDoneParams = [hold.publication_id, SITE_ID, hold.report_id, auth.id, operationToken];
  const done = `${holdDone}
    AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id IS ? AND p.site_id IS ? AND p.franchise_id IS ? AND p.publication_status = 'published' AND p.slug IS ?)
    AND EXISTS (SELECT 1 FROM audit_events ae WHERE ae.entity_type = 'franchise_site_publications' AND ae.entity_id IS ? AND ae.action = 'dashboard.moderation_hold.clear' AND ae.actor_user_id IS ? AND json_extract(ae.metadata, '$.operation_token') IS ?)
    AND EXISTS (SELECT 1 FROM site_rebuild_requests sr WHERE sr.site_id = ? AND sr.franchise_id IS ? AND sr.reason = 'moderation_listing_restored' AND sr.entity_id IS ? AND sr.status IN ('pending', 'failed_retryable') AND json_extract(sr.metadata, '$.operation_token') IS ?)`;
  const doneParams = [
    ...holdDoneParams,
    hold.publication_id, SITE_ID, hold.franchise_id, hold.slug,
    hold.publication_id, auth.id, operationToken,
    SITE_ID, hold.franchise_id, hold.publication_id, operationToken,
  ];
  const statements = [
    db
      .prepare(
        `UPDATE listing_moderation_holds
         SET cleared_at = CURRENT_TIMESTAMP, cleared_by = ?, operation_token = ?
         WHERE publication_id = ? AND site_id = ? AND report_id IS ? AND cleared_at IS NULL
           AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id = ? AND p.site_id = ? AND p.publication_status IS ? AND p.slug IS ?)
           AND ${adminActorPredicate("actor")}`,
      )
      .bind(auth.id, operationToken, hold.publication_id, SITE_ID, hold.report_id, hold.publication_id, SITE_ID, hold.publication_status, hold.slug, auth.id),
    db
      .prepare(
        `UPDATE franchise_site_publications
         SET publication_status = 'published',
             first_published_at = COALESCE(first_published_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND site_id = ? AND franchise_id = ? AND publication_status IS ? AND slug IS ?
           AND EXISTS (SELECT 1 FROM franchises f WHERE f.id = franchise_site_publications.franchise_id AND f.status IN ('unclaimed', 'free', 'verified', 'premium'))
           AND NOT EXISTS (SELECT 1 FROM franchise_submission_reviews sr WHERE sr.franchise_id = franchise_site_publications.franchise_id AND sr.status <> 'approved')
           AND EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = franchise_site_publications.id AND mh.report_id IS ? AND mh.cleared_at IS NOT NULL AND mh.cleared_by = ? AND mh.operation_token IS ?)`,
      )
      .bind(hold.publication_id, SITE_ID, hold.franchise_id, hold.publication_status, hold.slug, hold.report_id, auth.id, operationToken),
    guardedAuditStatement(
      db,
      holdDone,
      holdDoneParams,
      "dashboard.moderation_hold.clear",
      "franchise_site_publications",
      hold.publication_id,
      { publication_id: hold.publication_id, franchise_id: hold.franchise_id, report_id: hold.report_id, site_id: SITE_ID, operation_token: operationToken },
      auth.id,
    ),
    ...siteRebuildStatements(db, {
      siteId: SITE_ID,
      franchiseId: hold.franchise_id,
      reason: "moderation_listing_restored",
      entityType: "franchise_site_publications",
      entityId: hold.publication_id,
      actorUserId: auth.id,
      source: "dashboard",
      metadata: { publication_id: hold.publication_id, franchise_id: hold.franchise_id, report_id: hold.report_id, slug: hold.slug, operation_token: operationToken },
      guardSql: holdDone,
      guardParams: holdDoneParams,
    }),
    ...commitGuardStatements(db, commitToken, done, doneParams),
  ];
  try {
    const result = await db.batch(statements);
    // D1's reported row count includes rows modified by brand_proof_generations triggers,
    // while commitGuardStatements verifies the exact publication_status + operation_token.
    if (Number(result[0]?.meta?.changes || 0) < 1 || Number(result[1]?.meta?.changes || 0) < 1) {
      return jsonResponse({ success: false, error: "HOLD_CONFLICT", message: HOLD_CHANGED_MESSAGE }, { status: 409 });
    }
  } catch (error) {
    if (/review_commit_guards|CHECK constraint|moderation_hold/.test(String(error))) {
      return jsonResponse({ success: false, error: "HOLD_CONFLICT", message: HOLD_CHANGED_MESSAGE }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, message: "Penawaran ditampilkan kembali di direktori." });
}

export async function handleUpdateListingLocations(db, auth, data) {
  assertAdmin(auth);
  const listing = await db
    .prepare("SELECT id, brand_name, slug FROM franchises WHERE id = ? LIMIT 1")
    .bind(data.franchise_id)
    .first();
  if (!listing) return jsonResponse({ success: false, error: "LISTING_NOT_FOUND" }, { status: 404 });

  const { locations, statements } = manualLocationWriteStatements(db, listing.id, data.locations || []);

  statements.push(
    auditStatement(db, "dashboard.listing.locations.update", "franchise_locations", listing.id, {
      count: locations.length,
      locations: manualLocationSummary(locations),
    }, auth.id),
    ...fanoutSiteRebuildStatements(db, await getPublishedSiteIdsForFranchise(db, listing.id, SITE_ID), {
      franchiseId: listing.id,
      reason: "dashboard_listing_locations_update",
      entityType: "franchise_locations",
      entityId: listing.id,
      actorUserId: auth.id,
      source: "dashboard",
      metadata: { brand_name: listing.brand_name, slug: listing.slug, count: locations.length },
    }),
  );

  await db.batch(statements);
  return jsonResponse({ success: true, location_count: locations.length });
}

async function commitConflictResponse(db, auth, errorCode, message) {
  let revoked = false;
  try {
    const active = await db
      .prepare(
        `SELECT 1 AS ok
         FROM users u
         WHERE u.id = ?
           AND u.status = 'active'
           AND EXISTS (
             SELECT 1 FROM user_roles ur
             WHERE ur.user_id = u.id AND ur.role = 'admin'
               AND ur.scope_type = 'network' AND ur.scope_id = 'network'
           )
         LIMIT 1`,
      )
      .bind(auth.id)
      .first();
    revoked = !active;
  } catch (_error) {
    revoked = false;
  }
  if (revoked) {
    return jsonResponse({ success: false, error: "ADMIN_ACCESS_REVOKED", message: "Izin admin Anda sudah dicabut. Perubahan ditolak." }, { status: 403 });
  }
  return jsonResponse({ success: false, error: errorCode, message }, { status: 409 });
}

export async function handleUpdatePaymentMethod(db, auth, data) {
  assertAdmin(auth);
  const code = data.code || "manual_bca";
  const methodType = data.method_type || "bank_transfer";
  const label = data.label ?? null;
  const accountName = data.account_name ?? null;
  const accountNumber = data.account_number ?? null;
  const provider = data.provider ?? null;
  const instructions = data.instructions || "";
  const isActive = data.is_active ? 1 : 0;
  const qrisImageUrl = data.qris_image_url || null;
  const qrisImageAlt = data.qris_image_alt || null;

  const existing = await db
    .prepare("SELECT updated_at FROM payment_methods WHERE code = ? LIMIT 1")
    .bind(code)
    .first();

  const preToken = decisionToken();
  const preCondition = existing
    ? `${networkAdminActorPredicate("guard_actor")} AND (SELECT updated_at FROM payment_methods WHERE code = ?) IS ?`
    : `${networkAdminActorPredicate("guard_actor")} AND NOT EXISTS (SELECT 1 FROM payment_methods WHERE code = ?)`;
  const preParams = existing ? [auth.id, code, existing.updated_at] : [auth.id, code];

  const postToken = decisionToken();
  const postCondition = `${networkAdminActorPredicate("guard_actor")} AND EXISTS (SELECT 1 FROM payment_methods WHERE code = ? AND method_type IS ? AND label IS ? AND account_name IS ? AND account_number IS ? AND provider IS ? AND instructions IS ? AND is_active IS ? AND qris_image_url IS ? AND qris_image_alt IS ?)`;
  const postParams = [auth.id, code, methodType, label, accountName, accountNumber, provider, instructions, isActive, qrisImageUrl, qrisImageAlt];

  try {
    await db.batch([
      ...commitGuardStatements(db, preToken, preCondition, preParams),
      db
        .prepare(
          `INSERT INTO payment_methods (
            id, code, method_type, label, account_name, account_number, provider, instructions,
            sort_order, is_active, qris_image_url, qris_image_alt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 10, ?, ?, ?)
          ON CONFLICT(code) DO UPDATE SET
            method_type = excluded.method_type,
            label = excluded.label,
            account_name = excluded.account_name,
            account_number = excluded.account_number,
            provider = excluded.provider,
            instructions = excluded.instructions,
            qris_image_url = excluded.qris_image_url,
            qris_image_alt = excluded.qris_image_alt,
            is_active = excluded.is_active,
            updated_at = CURRENT_TIMESTAMP`,
        )
        .bind(
          `payment_method_${code.replace(/[^a-zA-Z0-9_-]/g, "") || "manual_bca"}`,
          code,
          methodType,
          label,
          accountName,
          accountNumber,
          provider,
          instructions,
          isActive,
          qrisImageUrl,
          qrisImageAlt,
        ),
      auditStatement(db, "dashboard.payment_method.update", "payment_methods", code, {
        label,
        provider,
        method_type: methodType,
        has_qris_image: Boolean(qrisImageUrl),
        is_active: data.is_active,
      }, auth.id),
      ...commitGuardStatements(db, postToken, postCondition, postParams),
    ]);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint/.test(String(error))) {
      return commitConflictResponse(db, auth, "PAYMENT_METHOD_CONFLICT", "Metode pembayaran berubah atau izin Anda sudah tidak aktif. Muat ulang data.");
    }
    throw error;
  }
  return jsonResponse({ success: true, payment_method_code: code });
}

export async function handleManageNotificationEmail(db, auth, data) {
  assertAdmin(auth);
  const retry = data.email_action === "retry";
  const email = await db
    .prepare(
      `SELECT id, user_id, status, category, to_email, updated_at, locked_at
       FROM notification_email_queue
       WHERE id = ?
       LIMIT 1`,
    )
    .bind(data.email_id)
    .first();
  if (!email) return jsonResponse({ success: false, error: "EMAIL_QUEUE_ITEM_NOT_FOUND" }, { status: 404 });
  if (retry && isErasedEmail(email.to_email)) {
    return jsonResponse({
      success: false,
      error: "EMAIL_QUEUE_ITEM_ERASED",
      message: "Email ini sudah dikosongkan karena akun penerimanya dihapus, jadi tidak bisa dikirim ulang.",
    }, { status: 409 });
  }
  const conflict = "Status email berubah atau izin Anda sudah tidak aktif. Muat ulang antrean.";
  // A locked row is held by the mail worker, which already has the message; only that worker ends the claim.
  if (email.locked_at !== null) return commitConflictResponse(db, auth, "EMAIL_QUEUE_CONFLICT", conflict);

  const targetStatus = retry ? "pending" : "cancelled";
  const allowedStatuses = retry ? "('failed', 'cancelled')" : "('pending', 'failed')";
  const update = retry
    ? db
      .prepare(
        `UPDATE notification_email_queue
         SET status = 'pending',
             attempt_count = 0,
             next_attempt_at = CURRENT_TIMESTAMP,
             last_error = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = ? AND updated_at = ? AND locked_at IS NULL`,
      )
      .bind(data.email_id, email.status, email.updated_at)
    : db
      .prepare(
        `UPDATE notification_email_queue
         SET status = 'cancelled',
             next_attempt_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = ? AND updated_at = ? AND locked_at IS NULL`,
      )
      .bind(data.email_id, email.status, email.updated_at);

  const preToken = decisionToken();
  const preCondition = `${networkAdminActorPredicate("guard_actor")} AND EXISTS (SELECT 1 FROM notification_email_queue WHERE id = ? AND status IS ? AND updated_at IS ? AND user_id IS ? AND to_email IS ? AND status IN ${allowedStatuses} AND locked_at IS NULL)`;
  const preParams = [auth.id, data.email_id, email.status, email.updated_at, email.user_id, email.to_email];

  const postToken = decisionToken();
  const postCondition = `${networkAdminActorPredicate("guard_actor")} AND EXISTS (SELECT 1 FROM notification_email_queue WHERE id = ? AND status = ?)`;
  const postParams = [auth.id, data.email_id, targetStatus];

  try {
    await db.batch([
      ...commitGuardStatements(db, preToken, preCondition, preParams),
      update,
      auditStatement(db, retry ? "premium.email.retry" : "premium.email.cancel", "notification_email_queue", data.email_id, {
        status: email.status,
        category: email.category,
      }, auth.id),
      ...commitGuardStatements(db, postToken, postCondition, postParams),
    ]);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint/.test(String(error))) {
      return commitConflictResponse(db, auth, "EMAIL_QUEUE_CONFLICT", conflict);
    }
    throw error;
  }
  return jsonResponse({ success: true, email_id: data.email_id, email_action: data.email_action });
}

export async function handleUpdatePremiumSettings(db, auth, data) {
  assertAdmin(auth);
  const settings = normalizePremiumSettings(data);
  const keys = Object.keys(settings);
  let existingRows = [];
  try {
    const result = await db
      .prepare(`SELECT setting_key, updated_at FROM premium_settings WHERE setting_key IN (${keys.map(() => "?").join(", ")})`)
      .bind(...keys)
      .all();
    existingRows = result.results || [];
  } catch (_error) {
    existingRows = [];
  }
  const existingByKey = new Map(existingRows.map((item) => [item.setting_key, item.updated_at]));

  const preParts = [networkAdminActorPredicate("guard_actor")];
  const preParams = [auth.id];
  for (const key of keys) {
    if (existingByKey.has(key)) {
      preParts.push("(SELECT updated_at FROM premium_settings WHERE setting_key = ?) IS ?");
      preParams.push(key, existingByKey.get(key));
    } else {
      preParts.push("NOT EXISTS (SELECT 1 FROM premium_settings WHERE setting_key = ?)");
      preParams.push(key);
    }
  }
  const preToken = decisionToken();

  const postParts = [networkAdminActorPredicate("guard_actor")];
  const postParams = [auth.id];
  for (const key of keys) {
    const value = settings[key];
    if (typeof value === "number") {
      postParts.push("EXISTS (SELECT 1 FROM premium_settings WHERE setting_key = ? AND updated_by_user_id IS ? AND value_number IS ?)");
      postParams.push(key, auth.id, Number(value || 0));
    } else {
      postParts.push("EXISTS (SELECT 1 FROM premium_settings WHERE setting_key = ? AND updated_by_user_id IS ? AND value_text IS ?)");
      postParams.push(key, auth.id, value ?? "");
    }
  }
  const postToken = decisionToken();

  try {
    await db.batch([
      ...commitGuardStatements(db, preToken, preParts.join(" AND "), preParams),
      ...premiumSettingsStatements(db, settings, auth.id),
      db
        .prepare(
          `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
           VALUES (?, ?, ?, 'premium.settings.update', 'premium_settings', 'premium_settings', ?)`,
        )
        .bind(`audit_${randomId()}`, auth.id, SITE_ID, JSON.stringify(settings)),
      ...commitGuardStatements(db, postToken, postParts.join(" AND "), postParams),
    ]);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint/.test(String(error))) {
      return commitConflictResponse(db, auth, "PREMIUM_SETTINGS_CONFLICT", "Pengaturan Premium berubah atau izin Anda sudah tidak aktif. Muat ulang halaman.");
    }
    throw error;
  }
  return jsonResponse({ success: true, settings });
}

export async function handleReviewPremiumPayment(db, auth, data, env = {}) {
  assertAdmin(auth);
  const confirmation = await db
    .prepare(
      `SELECT c.*, o.payable_amount, o.status AS order_status, o.plan_code, o.updated_at AS order_updated_at,
              o.user_id AS order_user_id, o.franchise_id AS order_franchise_id,
              f.brand_name, f.slug, u.primary_email AS user_email
       FROM premium_payment_confirmations c
       JOIN premium_orders o ON o.id = c.order_id
       JOIN franchises f ON f.id = c.franchise_id
       LEFT JOIN users u ON u.id = c.user_id
       WHERE c.id = ?
       LIMIT 1`,
    )
    .bind(data.confirmation_id)
    .first();

  if (!confirmation) return jsonResponse({ success: false, error: "PREMIUM_CONFIRMATION_NOT_FOUND" }, { status: 404 });
  if (confirmation.review_status !== "pending") {
    return jsonResponse({ success: false, error: "PREMIUM_CONFIRMATION_ALREADY_REVIEWED", status: confirmation.review_status }, { status: 409 });
  }

  // Payer and listing must be the order's own, with or without a receipt.
  const sameParties = confirmation.user_id === confirmation.order_user_id
    && confirmation.franchise_id === confirmation.order_franchise_id;
  const approved = data.decision === "approve";
  // The exact receipt that was verified, or its explicit absence, is proven again inside the batch.
  // A rejection does not need a readable receipt; an approval still does.
  let proofSql = "";
  let proofParams = [];
  if (approved && confirmation.proof_asset_id) {
    const asset = await db
      .prepare(
        `SELECT id, franchise_id, uploaded_by_user_id, asset_type, r2_bucket, r2_key,
                public_url, legacy_url, status, mime_type, file_size_bytes
         FROM franchise_assets
         WHERE id = ?
         LIMIT 1`,
      )
      .bind(confirmation.proof_asset_id)
      .first();
    const verdict = verifyReceiptAsset(asset, {
      orderId: confirmation.order_id,
      franchiseId: confirmation.order_franchise_id,
      uploaderUserId: confirmation.order_user_id,
    });
    if (!verdict.ok || !sameParties) {
      return jsonResponse({
        success: false,
        error: "PREMIUM_PROOF_UNVERIFIED",
        message: "Bukti transfer tidak dapat diverifikasi. Minta pengguna mengunggah ulang bukti sebelum menyetujui.",
      }, { status: 409 });
    }
    const bucket = env && env.FRANCHISE_ASSETS_PRIVATE;
    if (!bucket || typeof bucket.get !== "function") {
      return jsonResponse({
        success: false,
        error: "RECEIPT_STORAGE_UNAVAILABLE",
        message: "Penyimpanan bukti transfer sedang tidak tersedia. Coba lagi nanti.",
      }, { status: 503 });
    }
    let stored = null;
    try {
      stored = await bucket.get(asset.r2_key);
    } catch (_error) {
      return jsonResponse({
        success: false,
        error: "RECEIPT_STORAGE_UNAVAILABLE",
        message: "Penyimpanan bukti transfer sedang tidak tersedia. Coba lagi nanti.",
      }, { status: 503 });
    }
    // Only the size is needed: close the download.
    await stored?.body?.cancel?.().catch(() => {});
    if (!stored || Number(stored.size) !== verdict.fileSizeBytes) {
      return jsonResponse({
        success: false,
        error: "PREMIUM_PROOF_UNVERIFIED",
        message: "Bukti transfer tidak dapat diverifikasi. Minta pengguna mengunggah ulang bukti sebelum menyetujui.",
      }, { status: 409 });
    }
    proofSql = ` AND EXISTS (SELECT 1 FROM franchise_assets a
      WHERE a.id = ? AND a.uploaded_by_user_id = ? AND a.franchise_id = ? AND a.asset_type = 'document'
        AND a.status = 'active' AND a.r2_bucket = ? AND a.r2_key = ? AND a.public_url IS NULL AND a.legacy_url IS NULL
        AND a.mime_type = ? AND a.file_size_bytes = ?)`;
    proofParams = [
      asset.id, asset.uploaded_by_user_id, asset.franchise_id, asset.r2_bucket, asset.r2_key,
      asset.mime_type, asset.file_size_bytes,
    ];
  }
  if (!sameParties) {
    return jsonResponse({
      success: false,
      error: "PREMIUM_CONFIRMATION_CONFLICT",
      message: "Konfirmasi ini tidak cocok dengan tagihannya. Periksa data sebelum memutuskan.",
    }, { status: 409 });
  }

  const status = approved ? "approved" : "rejected";
  const orderStatus = approved ? "paid" : "rejected";
  const preToken = decisionToken();
  const parties = [confirmation.order_id, confirmation.user_id, confirmation.franchise_id, confirmation.proof_asset_id];
  const confirmationSql = "SELECT 1 FROM premium_payment_confirmations c JOIN premium_orders o ON o.id = c.order_id AND o.user_id = c.user_id AND o.franchise_id = c.franchise_id WHERE c.id = ? AND c.order_id = ? AND c.user_id = ? AND c.franchise_id = ? AND c.proof_asset_id IS ?";
  const preCondition = `${networkAdminActorPredicate("guard_actor")} AND EXISTS (${confirmationSql} AND c.review_status = 'pending' AND c.updated_at IS ? AND o.status IS ? AND o.updated_at IS ?)${proofSql}`;
  const preParams = [auth.id, data.confirmation_id, ...parties, confirmation.updated_at, confirmation.order_status, confirmation.order_updated_at, ...proofParams];
  const statements = [
    ...commitGuardStatements(db, preToken, preCondition, preParams),
    db
      .prepare(
        `UPDATE premium_payment_confirmations
         SET review_status = ?, reviewed_by_user_id = ?, reviewed_at = CURRENT_TIMESTAMP,
             review_notes = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND review_status = 'pending' AND updated_at = ?`,
      )
      .bind(status, auth.id, data.notes ?? null, data.confirmation_id, confirmation.updated_at),
    db
      .prepare(
        `UPDATE premium_orders
         SET status = ?, paid_at = CASE WHEN ? = 'paid' THEN CURRENT_TIMESTAMP ELSE paid_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = ? AND updated_at = ?`,
      )
      .bind(orderStatus, orderStatus, confirmation.order_id, confirmation.order_status, confirmation.order_updated_at),
    auditStatement(db, approved ? "premium.payment.approve" : "premium.payment.reject", "premium_payment_confirmations", data.confirmation_id, {
      order_id: confirmation.order_id,
      franchise_id: confirmation.franchise_id,
      submitted_amount: confirmation.submitted_amount,
      expected_amount: confirmation.payable_amount,
      notes: data.notes,
    }, auth.id),
  ];

  // Nothing is announced unless the decision left its audit and, on approval, the subscription it promises.
  const activation = [];
  const activationParams = [];
  if (approved) {
    const currentSubscription = await db
      .prepare(
        `SELECT id, ends_at
         FROM franchise_subscriptions
         WHERE franchise_id = ? AND status = 'active' AND ends_at > CURRENT_TIMESTAMP
         ORDER BY ends_at DESC
         LIMIT 1`,
      )
      .bind(confirmation.franchise_id)
      .first();
    const renewalStartsAt = currentSubscription?.ends_at || null;
    const subscriptionId = premiumSubscriptionId(randomId);
    const premiumSitePlaceholders = PREMIUM_NETWORK_SITE_IDS.map(() => "?").join(", ");
    activation.push(`EXISTS (SELECT 1 FROM franchise_subscriptions s
      WHERE s.id = ? AND s.source_order_id = ? AND s.user_id = ? AND s.franchise_id = ? AND s.status = 'active'
        AND datetime(s.ends_at) > datetime(s.starts_at) AND datetime(s.ends_at) > datetime('now'))`);
    activationParams.push(subscriptionId, confirmation.order_id, confirmation.user_id, confirmation.franchise_id);
    statements.push(
      db
        .prepare(
          `INSERT INTO franchise_subscriptions (
            id, franchise_id, user_id, plan_code, status, starts_at, ends_at, renewal_status, source_order_id
          ) VALUES (
            ?, ?, ?, ?, 'active',
            COALESCE(?, CURRENT_TIMESTAMP),
            CASE WHEN ? IS NOT NULL THEN datetime(?, '+1 year') ELSE datetime('now', '+1 year') END,
            'none',
            ?
          )`,
        )
        .bind(
          subscriptionId,
          confirmation.franchise_id,
          confirmation.user_id,
          confirmation.plan_code || PREMIUM_PLAN_CODE,
          renewalStartsAt,
          renewalStartsAt,
          renewalStartsAt,
          confirmation.order_id,
        ),
      ...PREMIUM_NETWORK_SITE_IDS.map((siteId) =>
        db
          .prepare(
            `INSERT OR IGNORE INTO franchise_site_publications (
              id, franchise_id, site_id, slug, canonical_url, publication_status,
              is_primary, first_published_at, last_synced_at
            ) VALUES (?, ?, ?, ?, ?, 'published', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          )
          .bind(
            premiumPublicationId(confirmation.franchise_id, siteId),
            confirmation.franchise_id,
            siteId,
            confirmation.slug,
            premiumCanonicalUrl(siteId, confirmation.slug),
            siteId === SITE_ID ? 1 : 0,
          ),
      ),
      db
        .prepare(
          `UPDATE franchises
           SET verification_tier = 'premium',
               status = CASE WHEN status = 'unclaimed' THEN 'free' ELSE status END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
        .bind(confirmation.franchise_id),
      db
        .prepare(
          `UPDATE franchise_site_publications
           SET publication_status = 'published',
               first_published_at = CASE WHEN first_published_at IS NULL THEN CURRENT_TIMESTAMP ELSE first_published_at END,
               updated_at = CURRENT_TIMESTAMP
           WHERE franchise_id = ? AND site_id IN (${premiumSitePlaceholders})
             AND NOT EXISTS (
               SELECT 1 FROM listing_moderation_holds mh
               WHERE mh.publication_id = franchise_site_publications.id AND mh.cleared_at IS NULL
             )`,
        )
        .bind(confirmation.franchise_id, ...PREMIUM_NETWORK_SITE_IDS),
      auditStatement(db, "premium.subscription.activate", "franchise_subscriptions", subscriptionId, {
        order_id: confirmation.order_id,
        franchise_id: confirmation.franchise_id,
        brand_name: confirmation.brand_name,
        network_sites: PREMIUM_NETWORK_SITE_IDS,
        renewal_for_subscription_id: currentSubscription?.id || null,
      }, auth.id),
      ...PREMIUM_NETWORK_SITE_IDS.flatMap((siteId) => siteRebuildStatements(db, {
        siteId,
        franchiseId: confirmation.franchise_id,
        reason: "premium_payment_approved",
        entityType: "premium_payment_confirmations",
        entityId: data.confirmation_id,
        actorUserId: auth.id,
        source: "dashboard",
        metadata: { order_id: confirmation.order_id, brand_name: confirmation.brand_name },
      })),
    );
    if (currentSubscription) {
      statements.push(
        db
          .prepare(
            `UPDATE franchise_subscriptions
             SET renewal_status = 'renewed', updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
          )
          .bind(currentSubscription.id),
      );
    }
  }

  const postToken = decisionToken();
  activation.push("EXISTS (SELECT 1 FROM audit_events d WHERE d.entity_type = 'premium_payment_confirmations' AND d.entity_id = ? AND d.action = ? AND d.actor_user_id = ?)");
  activationParams.push(data.confirmation_id, approved ? "premium.payment.approve" : "premium.payment.reject", auth.id);
  const postCondition = `${networkAdminActorPredicate("guard_actor")} AND EXISTS (${confirmationSql} AND c.review_status IS ? AND c.reviewed_by_user_id IS ? AND o.status IS ?)${proofSql} AND ${activation.join(" AND ")}`;
  const postParams = [auth.id, data.confirmation_id, ...parties, status, auth.id, orderStatus, ...proofParams, ...activationParams];
  statements.push(...commitGuardStatements(db, postToken, postCondition, postParams));

  let results;
  try {
    results = await db.batch(statements);
  } catch (error) {
    if (/review_commit_guards|CHECK constraint/.test(String(error))) {
      return commitConflictResponse(db, auth, "PREMIUM_CONFIRMATION_CONFLICT", "Konfirmasi pembayaran berubah atau izin Anda sudah tidak aktif. Muat ulang antrean.");
    }
    throw error;
  }
  if (Number(results[2]?.meta?.changes) !== 1 || Number(results[3]?.meta?.changes) !== 1) {
    return commitConflictResponse(db, auth, "PREMIUM_CONFIRMATION_CONFLICT", "Konfirmasi pembayaran berubah atau izin Anda sudah tidak aktif. Muat ulang antrean.");
  }
  await Promise.all([
    recordPremiumEvent(db, {
      event_type: approved ? "premium_payment_approved" : "premium_payment_rejected",
      user_id: confirmation.user_id,
      franchise_id: confirmation.franchise_id,
      order_id: confirmation.order_id,
      surface: "dashboard",
      metadata: { brand_name: confirmation.brand_name },
    }),
    approved ? recordPremiumEvent(db, {
      event_type: "premium_activated",
      user_id: confirmation.user_id,
      franchise_id: confirmation.franchise_id,
      order_id: confirmation.order_id,
      surface: "dashboard",
      metadata: { brand_name: confirmation.brand_name },
    }) : null,
    createPremiumNotification(db, {
      user_id: confirmation.user_id,
      franchise_id: confirmation.franchise_id,
      order_id: confirmation.order_id,
      notification_type: approved ? "payment_approved" : "payment_rejected",
      title: approved ? "Pembayaran Premium disetujui" : "Pembayaran Premium perlu diperiksa",
      message: approved
        ? "Premium sudah aktif untuk listing Anda."
        : "Konfirmasi pembayaran belum bisa disetujui. Periksa catatan dan kirim ulang bila perlu.",
      action_url: "/profil/?tab=membership",
    }),
    approved ? createPremiumNotification(db, {
      user_id: confirmation.user_id,
      franchise_id: confirmation.franchise_id,
      order_id: confirmation.order_id,
      notification_type: "premium_activated",
      title: "Premium aktif",
      message: "Listing Anda sudah mendapat status Premium.",
      action_url: "/profil/?tab=membership",
    }) : null,
    queueNotificationEmail(db, {
      user_id: confirmation.user_id,
      to_email: confirmation.user_email,
      category: approved ? "premium_payment_approved" : "premium_payment_rejected",
      subject: approved ? "Premium Anda sudah aktif" : "Konfirmasi pembayaran Premium perlu diperiksa",
      body_text: approved
        ? `${confirmation.brand_name || "Listing"} sudah aktif Premium. Buka profil untuk melihat masa aktif dan status distribusi.`
        : `${confirmation.brand_name || "Listing"} belum bisa disetujui. Buka profil untuk melihat status dan kirim ulang konfirmasi bila perlu.`,
      related_entity_type: "premium_order",
      related_entity_id: confirmation.order_id,
    }),
  ]);
  await purgeReplacedReceipts(db, env?.FRANCHISE_ASSETS_PRIVATE).catch(() => {});
  return jsonResponse({ success: true, status });
}

function assertSiteOrNetworkAdmin(auth) {
  const ok = (auth?.roles || []).some(isEffectiveAdminGrant);
  if (!ok) throw new AuthError("Aksi ini hanya boleh dilakukan admin situs ini atau jaringan.", 403, "ADMIN_REQUIRED");
}

const PROOF_LIST_STATES = new Set([
  "started", "certificate_check", "awaiting_signature", "letter_check", "granted", "hidden", "unverified",
  "cancelled", "superseded", "expired", "withdrawn", "invalidated", "erased",
]);

// Stored times are UTC, as SQL or ISO text.
function isUtcTimestamp(value) {
  const match = typeof value === "string" && /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z?$/.exec(value);
  if (!match) return false;
  const exact = `${match[1]}T${match[2]}`;
  const time = Date.parse(`${exact}Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === exact;
}

// A row is used only when it carries every column the list and its version token are made from.
function isCompleteProofRow(row) {
  const named = (value) => typeof value === "string" && value.trim() !== "";
  return Boolean(row) && named(row.id) && named(row.target_slug) && PROOF_LIST_STATES.has(row.state)
    && isUtcTimestamp(row.updated_at)
    && Number.isSafeInteger(row.material_generation) && row.material_generation >= 1
    && Number.isSafeInteger(row.activation_version) && row.activation_version >= 0
    && ["registration_number", "cert_brand_name", "decision_at", "operation_token"]
      .every((key) => Object.hasOwn(row, key) && (row[key] === null || typeof row[key] === "string"));
}

export async function handleListBrandProofs(db, auth, data) {
  assertSiteOrNetworkAdmin(auth);
  const limit = Number.isInteger(data.limit) ? Math.min(Math.max(data.limit, 1), 50) : 20;
  const offset = Number.isInteger(data.offset) ? Math.max(data.offset, 0) : 0;
  const q = String(data.query || "").trim();
  // A whole registration number is looked up by key, in the old field and in the name match's own.
  const registration = /^IDM[0-9]{6,12}$/i.test(q) ? q.toUpperCase() : null;
  const where = registration
    ? ["((site_id = ? AND registration_canonical = ?) OR (site_id = ? AND evidence_mode = 'personal_name_match_v1' AND name_match_registration = ?))"]
    : ["site_id = ?"];
  const params = registration ? [SITE_ID, registration, SITE_ID, registration] : [SITE_ID];
  if (data.state) {
    where.push("state = ?");
    params.push(data.state);
  }
  if (!registration && q && new TextEncoder().encode(q).length <= 40) {
    // Keep LIKE pattern well under D1's 50-byte UTF-8 limit!
    where.push("(target_slug LIKE ? OR registration_canonical LIKE ? OR name_match_registration LIKE ?)");
    const pat = `%${q}%`;
    params.push(pat, pat, pat);
  }
  const countRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM brand_proofs WHERE ${where.join(" AND ")}`)
    .bind(...params)
    .first();
  const rows = await db
    .prepare(
      `SELECT id, target_slug, state, registration_number, cert_brand_name, decision_at,
              operation_token, material_generation, activation_version, updated_at
       FROM brand_proofs
       WHERE ${where.join(" AND ")}
       ORDER BY updated_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset)
    .all();
  const { proofVersionToken } = await import("./_brand-proof-core.js");
  // Nothing is projected until the whole answer has been read and checked.
  if (rows?.success !== true || !Array.isArray(rows.results) || rows.results.length > limit
    || !Number.isSafeInteger(countRow?.n) || countRow.n < 0) {
    throw new Error("brand proof list read failed");
  }
  if (!rows.results.every(isCompleteProofRow)) throw new Error("brand proof row malformed");
  const items = [];
  for (const row of rows.results) {
    // The version covers columns the list does not send.
    items.push({
      id: row.id,
      version: await proofVersionToken(row),
      cert_brand_name: row.cert_brand_name,
      target_slug: row.target_slug,
      registration_number: row.registration_number,
      state: row.state,
      decision_at: row.decision_at,
      updated_at: row.updated_at,
    });
  }
  return jsonResponse({
    success: true,
    items,
    total: countRow.n,
    limit,
    offset,
  });
}

export async function handleWithdrawBrandProof(db, auth, data) {
  assertSiteOrNetworkAdmin(auth);
  const { withdrawBrandProof } = await import("./_brand-proof-core.js");
  const res = await withdrawBrandProof(db, {
    proofId: data.proof_id,
    adminUserId: auth.id,
    adminRoles: auth.roles || [],
    expectedVersion: data.expected_version,
    reasonCode: data.reason_code,
  });
  if (!res.ok) {
    return jsonResponse({ success: false, error: res.error }, { status: res.status || 409 });
  }
  return jsonResponse({ success: true, proof_id: res.proofId, state: res.state, reason_code: res.reasonCode });
}

export async function handleSuspendBrandProofPolicy(db, auth, data) {
  assertSiteOrNetworkAdmin(auth);
  const existingPolicy = await db
    .prepare("SELECT policy_version FROM brand_proof_policies WHERE policy_version = ? LIMIT 1")
    .bind(data.policy_version)
    .first();
  if (!existingPolicy) {
    return jsonResponse({ success: false, error: "POLICY_NOT_FOUND" }, { status: 404 });
  }
  const control = await db.prepare("SELECT suspended_policy_versions_json, activation_version FROM brand_proof_control WHERE control_key = ? LIMIT 1").bind(SITE_ID).first();
  let list = [];
  try {
    const parsed = JSON.parse(control?.suspended_policy_versions_json || "[]");
    if (Array.isArray(parsed)) list = parsed.map(String);
  } catch { list = []; }
  if (!list.includes(data.policy_version)) list.push(data.policy_version);
  const { siteRebuildStatements } = await import("./_site-publish-queue.js");
  const { addDaysIso, BUDGET, dropPreparationStatement, sqlNowIso } = await import("./_brand-proof-core.js");
  const { decisionToken, guardedAuditStatement } = await import("./_review-guards.js");
  const now = new Date();
  const nowIso = sqlNowIso(now);
  const purgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);
  const opToken = decisionToken();
  const rebuildId = `rebuild_${opToken.slice(0, 24)}`;

  // Retire grants AND cancel open revisions bound to the suspended policy while
  // preserving explicit dispute/registration blocks and moderation holds (F08).
  const affectedGrants = await db
    .prepare(`SELECT id, franchise_id FROM brand_proofs WHERE site_id = ? AND policy_version = ? AND state = 'granted'`)
    .bind(SITE_ID, data.policy_version)
    .all();
  const affectedOpen = await db
    .prepare(`SELECT id FROM brand_proofs WHERE site_id = ? AND policy_version = ? AND state IN ('started','certificate_check','awaiting_signature','letter_check')`)
    .bind(SITE_ID, data.policy_version)
    .all();
  const allAffectedIds = [
    ...(affectedGrants.results || []).map((r) => r.id),
    ...(affectedOpen.results || []).map((r) => r.id),
  ];

  const batchStmts = [
    db.prepare(
      `UPDATE brand_proof_policies SET enabled = 0, suspended_at = ?, suspended_reason = ?, updated_by_user_id = ?, updated_at = ? WHERE policy_version = ?`,
    ).bind(nowIso, data.reason, auth.id, nowIso, data.policy_version),
    db.prepare(
      `UPDATE brand_proof_control SET auto_enabled = 0, hides_enabled = 0, activation_version = activation_version + 1, suspended_policy_versions_json = ?, updated_by_user_id = ?, updated_at = ? WHERE control_key = ?`,
    ).bind(JSON.stringify(list), auth.id, nowIso, SITE_ID),
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'withdrawn',
           withdrawal_reason = 'policy_compromised',
           withdrawn_at = ?,
           withdrawn_by_user_id = ?,
           operation_token = ?,
           lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
           summary_purge_due_at = COALESCE(summary_purge_due_at, ?),
           updated_at = ?
       WHERE site_id = ? AND policy_version = ? AND state = 'granted'`,
    ).bind(nowIso, auth.id, opToken, purgeAt, nowIso, SITE_ID, data.policy_version),
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'cancelled',
           reason_code = 'policy_compromised',
           operation_token = ?,
           lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
           summary_purge_due_at = COALESCE(summary_purge_due_at, ?),
           updated_at = ?
       WHERE site_id = ? AND policy_version = ? AND state IN ('started','certificate_check','awaiting_signature','letter_check')
       RETURNING id`,
    ).bind(opToken, purgeAt, nowIso, SITE_ID, data.policy_version),
    dropPreparationStatement(db, { proofs: "bp.operation_token = ?", params: [opToken] }),
  ];

  if (allAffectedIds.length > 0) {
    const ph = allAffectedIds.map(() => "?").join(", ");
    batchStmts.push(
      db.prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
         WHERE proof_id IN (${ph}) AND state IN ('reserved', 'stored')`,
      ).bind(nowIso, nowIso, ...allAffectedIds),
      db.prepare(
        `UPDATE brand_proof_files
         SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
         WHERE proof_id IN (${ph}) AND state = 'put_in_flight'`,
      ).bind(nowIso, nowIso, ...allAffectedIds),
    );
  }

  batchStmts.push(
    guardedAuditStatement(
      db,
      `EXISTS (SELECT 1 FROM brand_proof_policies WHERE policy_version = ? AND suspended_at IS NOT NULL)
       AND ${adminActorPredicate("actor")}`,
      [data.policy_version, auth.id],
      "brand_proof.policy_suspended",
      "brand_proof_policies",
      data.policy_version,
      {
        policy_version: data.policy_version,
        reason: data.reason,
        retired_grants: (affectedGrants.results || []).length,
        cancelled_open: (affectedOpen.results || []).length,
        operation_token: opToken,
      },
      auth.id,
    ),
    db.prepare(
      `INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, requested_by_user_id, metadata)
       VALUES (?, ?, NULL, 'brand_proof_policy_suspended', 'brand_proof_policies', ?, ?, ?)`,
    ).bind(
      rebuildId,
      SITE_ID,
      data.policy_version,
      auth.id,
      JSON.stringify({ policy_version: data.policy_version, reason: data.reason, operation_token: opToken, source: "dashboard" }),
    ),
    db.prepare(
      `INSERT INTO site_publish_state (site_id, dirty_since, last_change_at, pending_count, queued_count, updated_at)
       VALUES (?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP,
               (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status IN ('pending', 'failed_retryable')),
               (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status = 'queued'),
               CURRENT_TIMESTAMP)
       ON CONFLICT(site_id) DO UPDATE SET
         dirty_since = COALESCE(site_publish_state.dirty_since, excluded.dirty_since),
         last_change_at = CURRENT_TIMESTAMP,
         pending_count = (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = excluded.site_id AND status IN ('pending', 'failed_retryable')),
         queued_count = (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = excluded.site_id AND status = 'queued'),
         updated_at = CURRENT_TIMESTAMP`,
    ).bind(SITE_ID, SITE_ID, SITE_ID),
  );

  if ((affectedGrants.results || []).length > 0) {
    const gIds = (affectedGrants.results || []).map((r) => r.id);
    const gPh = gIds.map(() => "?").join(", ");
    batchStmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO brand_proof_rebuild_receipts (proof_id, operation_token, site_id, rebuild_request_id, effect, created_at)
         SELECT bp.id, ?, ?, ?, 'policy_suspended', CURRENT_TIMESTAMP
         FROM brand_proofs bp
         WHERE bp.id IN (${gPh}) AND bp.state = 'withdrawn' AND bp.operation_token = ?`,
      ).bind(opToken, SITE_ID, rebuildId, ...gIds, opToken),
    );
  }

  // Last, so the result positions above stay: a grant revoked since sign-in rolls the whole suspension back.
  batchStmts.push(...commitGuardStatements(db, decisionToken(), adminActorPredicate("actor"), [auth.id]));

  let res;
  try {
    res = await db.batch(batchStmts);
  } catch (error) {
    if (!/review_commit_guards|CHECK constraint/i.test(String(error))) throw error;
    return jsonResponse({ success: false, error: "POLICY_SUSPEND_CONFLICT" }, { status: 409 });
  }
  return jsonResponse({
    success: true,
    policy_version: data.policy_version,
    suspended: true,
    retired_grants: Number(res[2]?.meta?.changes || 0),
    cancelled_open: (res[3]?.results || []).length,
  });
}

export { AuthError };
