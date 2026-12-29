import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import { unreservedObjectStatements } from "./_active-actor.js";
import {
  assertDeclarationFields,
  isTypedFormError,
  rejectForbiddenKeys,
  validateBrandSubmission,
  validateClosedFormKeys,
} from "./_listing-declarations.js";
import { DECLARATION_VERSION } from "../src/lib/listing-rules.js";
import {
  auditStatement,
  cleanPayload,
  duplicateResponse,
  findClaimSource,
  findExistingBrands,
  franchiseBindValues,
  hasDuplicateFranchisor,
  insertListingContactStatement,
  jakartaTimestamp,
  jsonResponse,
  legacySourceStatement,
  lowerOrNull,
  moneyOrNull,
  normalizeHakiStatus,
  normalizeText,
  normalizeWhatsapp,
  publicListingPayload,
  randomId,
  sha256Hex,
  shortPublicId,
  textOrNull,
  uniqueSlug,
} from "./_form-submit-utils.js";
import { TypedFormError } from "./_listing-declarations.js";
import { canonicalDialDestination, sqlCanonicalDialExpr } from "./_phone-dial.js";

const PROFILE_COLUMNS = `(
  id, user_id, source_site_id, company_name, pic_name, email_contact, country_code,
  whatsapp, website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url,
  nib_number, haki_status, haki_number,
  legacy_row_id, legacy_timestamp, raw_payload
)`;

const PROFILE_UPDATE_COLUMNS = [
  "company_name", "pic_name", "email_contact", "country_code", "whatsapp", "website_url",
  "instagram_url", "facebook_url", "tiktok_url", "youtube_url", "linkedin_url",
  "nib_number", "haki_status", "haki_number",
];

const SELF_PUBLISH_RECEIPT_MESSAGE =
  "Data tersimpan. Halaman usaha Anda akan tayang otomatis, biasanya dalam 24 jam. Lihat perkembangannya di Profil.";

function profileFieldValue(data, column) {
  switch (column) {
    case "company_name": return textOrNull(data.company_name);
    case "pic_name": return textOrNull(data.pic_name);
    case "email_contact": return lowerOrNull(data.email_contact);
    case "country_code": return textOrNull(data.country_code);
    case "whatsapp": return normalizeWhatsapp(data.whatsapp);
    case "website_url": return textOrNull(data.website_url);
    case "instagram_url": return textOrNull(data.instagram_url);
    case "facebook_url": return textOrNull(data.facebook_url);
    case "tiktok_url": return textOrNull(data.tiktok_url);
    case "youtube_url": return textOrNull(data.youtube_url);
    case "linkedin_url": return textOrNull(data.linkedin_url);
    case "nib_number": return textOrNull(data.nib_number);
    case "haki_status": return normalizeHakiStatus(data.haki_status);
    case "haki_number": return textOrNull(data.haki_number);
    default: return null;
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function claimFingerprintPayload(data, claimSource) {
  return {
    kind: "claim",
    brand_name: normalizeText(data.brand_name).toLowerCase(),
    email_contact: lowerOrNull(data.email_contact),
    whatsapp: normalizeWhatsapp(data.whatsapp),
    company_name: textOrNull(data.company_name),
    pic_name: textOrNull(data.pic_name),
    nib_number: textOrNull(data.nib_number),
    haki_number: textOrNull(data.haki_number),
    unclaimed_id: textOrNull(claimSource?.id || data.unclaimed_id),
  };
}

export function brandFingerprintPayload(normalized) {
  const skip = new Set(["form_type", "test_action", "is_test_data", "unclaimed_id"]);
  const payload = {};
  for (const key of Object.keys(normalized).sort()) {
    if (skip.has(key)) continue;
    payload[key] = normalized[key];
  }
  payload.wording_version = normalized.wording_version || DECLARATION_VERSION;
  return payload;
}

async function replayPublishedReceipt(db, actorId, fingerprint) {
  const row = await db
    .prepare(
      `SELECT a.id AS attempt_id, a.public_id, a.profile_id, a.franchise_id, a.status,
              d.wording_version, d.stpw_number
       FROM franchisor_submission_attempts a
       JOIN listing_declarations d
         ON d.attempt_id = a.id AND d.franchise_id = a.franchise_id AND d.user_id = a.user_id
       WHERE a.user_id = ? AND a.kind = 'brand' AND a.status = 'approved' AND a.fingerprint = ?
         AND d.site_id = ? AND d.authority = 1 AND d.truth = 1
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.status = 'active')
       ORDER BY a.created_at ASC, a.id ASC
       LIMIT 1`,
    )
    .bind(actorId, fingerprint, SITE_FRANCHISEE_ID)
    .first();
  if (!row) return null;
  return {
    success: true,
    status: "published",
    delivery_status: "pending",
    id: row.public_id,
    franchise_id: row.franchise_id,
    profile_id: row.profile_id,
    attempt_id: row.attempt_id,
    wording_version: row.wording_version,
    replayed: true,
    message: SELF_PUBLISH_RECEIPT_MESSAGE,
  };
}

async function replayPendingClaimReceipt(db, actorId, fingerprint) {
  const attempt = await db
    .prepare(
      `SELECT id, user_id, profile_id, franchise_id, claim_id, public_id, kind, brand_name,
              email_contact, whatsapp, company_name, pic_name, nib_number, haki_number, evidence_text,
              payload_json, fingerprint, status, created_at
       FROM franchisor_submission_attempts
       WHERE user_id = ? AND fingerprint = ? AND status = 'pending' AND kind = 'claim'
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .bind(actorId, fingerprint)
    .first();
  if (!attempt) return null;
  const claim = await db
    .prepare("SELECT id, franchise_id FROM franchise_claims WHERE id = ? AND status = 'pending' LIMIT 1")
    .bind(attempt.claim_id)
    .first();
  if (!claim) return null;
  return {
    success: true,
    status: "pending",
    id: attempt.public_id,
    claim_id: claim.id,
    franchise_id: claim.franchise_id,
    profile_id: attempt.profile_id,
    attempt_id: attempt.id,
    replayed: true,
    message: "Pengajuan yang sama sudah kami terima. Gunakan data ini untuk melanjutkan.",
  };
}

export async function handleFranchisorSubmit(db, data, isClaim, actor) {
  try {
    if (!isClaim) {
      validateClosedFormKeys(data);
      assertDeclarationFields(data);
    }
    const claimSource = isClaim ? await findClaimSource(db, data) : null;
    if (isClaim && !claimSource) {
      return jsonResponse({ success: false, error: "CLAIM_NOT_AVAILABLE", message: "Brand tidak tersedia untuk diklaim. Periksa nama dan pilih lagi listing yang belum diklaim." }, { status: 409 });
    }

    if (isClaim) {
      return await handleClaimSubmit(db, data, actor, claimSource);
    }
    return await handleBrandSelfPublish(db, data, actor);
  } catch (error) {
    if (isTypedFormError(error)) {
      return jsonResponse(
        {
          success: false,
          error: error.code,
          message: error.message,
          ...(error.field ? { field: error.field } : {}),
          ...(error.fieldErrors ? { fields: error.fieldErrors } : {}),
        },
        { status: error.status || 400 },
      );
    }
    throw error;
  }
}

async function handleClaimSubmit(db, data, actor, claimSource) {
  const payload = cleanPayload(data);
  delete payload.declare_authority;
  delete payload.declare_truth;
  delete payload.wording_version;
  const fingerprint = await sha256Hex(JSON.stringify(claimFingerprintPayload(data, claimSource)));
  const replay = await replayPendingClaimReceipt(db, actor.id, fingerprint);
  if (replay) return jsonResponse(replay);

  const pending = await db.prepare("SELECT id FROM franchise_claims WHERE franchise_id = ? AND status = 'pending' LIMIT 1").bind(claimSource.id).first();
  if (pending) return jsonResponse({ success: false, error: "CLAIM_PENDING", message: "Klaim brand ini sedang ditinjau admin." }, { status: 409 });

  const existingProfile = await db
    .prepare("SELECT id, user_id FROM franchisor_profiles WHERE user_id = ? LIMIT 1")
    .bind(actor.id)
    .first();
  const publicId = shortPublicId();
  const profileId = existingProfile?.id || `franchisor_profile_${randomId()}`;
  const now = jakartaTimestamp();
  const evidenceText = `Pengajuan klaim pengelolaan (belum diverifikasi): ${normalizeText(data.brand_name)}; perusahaan: ${normalizeText(data.company_name) || '-'}; PIC: ${normalizeText(data.pic_name) || '-'}; NIB: ${normalizeText(data.nib_number) || '-'}; HAKI: ${normalizeText(data.haki_number) || '-'}; kontak: ${lowerOrNull(data.email_contact) || '-'} / ${normalizeWhatsapp(data.whatsapp) || '-'}`;
  const profileValues = [
    profileId,
    actor.id,
    "site_franchisee_id",
    textOrNull(data.company_name),
    textOrNull(data.pic_name),
    lowerOrNull(data.email_contact),
    textOrNull(data.country_code),
    normalizeWhatsapp(data.whatsapp),
    textOrNull(data.website_url),
    textOrNull(data.instagram_url),
    textOrNull(data.facebook_url),
    textOrNull(data.tiktok_url),
    textOrNull(data.youtube_url),
    textOrNull(data.linkedin_url),
    textOrNull(data.nib_number),
    normalizeHakiStatus(data.haki_status),
    textOrNull(data.haki_number),
    publicId,
    now,
    JSON.stringify(payload),
  ];
  const profilePlaceholders = profileValues.map(() => "?").join(", ");

  const claimId = `claim_${randomId()}`;
  const attemptId = `attempt_${randomId()}`;
  const franchiseId = claimSource.id;
  const claimable = "SELECT id FROM franchises WHERE id = ? AND owner_user_id IS NULL AND status = 'unclaimed' AND source_sheet = 'UNCLAIMED'";
  const token = decisionToken();
  const statements = [];
  if (!existingProfile) {
    statements.push(
      db
        .prepare(`INSERT INTO franchisor_profiles ${PROFILE_COLUMNS} SELECT ${profilePlaceholders} WHERE EXISTS (${claimable})`)
        .bind(...profileValues, franchiseId),
    );
  }
  statements.push(
    // No NOT EXISTS guard here on purpose: the schema trigger raises
    // claim_already_pending and aborts the whole batch, including any profile row.
    db.prepare(
      `INSERT INTO franchise_claims (
        id, franchise_id, claimant_user_id, franchisor_profile_id, source_site_id,
        unclaimed_legacy_row_id, status, evidence_text
      ) SELECT ?, id, ?, ?, ?, ?, 'pending', ? FROM franchises
        WHERE id = ? AND owner_user_id IS NULL AND status = 'unclaimed' AND source_sheet = 'UNCLAIMED'`,
    ).bind(
      claimId, actor.id, profileId, SITE_FRANCHISEE_ID, textOrNull(claimSource.legacy_row_id), evidenceText, franchiseId,
    ),
    db.prepare(
      `INSERT INTO franchisor_submission_attempts (
        id, user_id, profile_id, franchise_id, claim_id, public_id, kind,
        brand_name, email_contact, whatsapp, company_name, pic_name, nib_number, haki_number,
        evidence_text, payload_json, fingerprint, status
      ) SELECT ?, ?, ?, ?, ?, ?, 'claim', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending'
        WHERE EXISTS (SELECT 1 FROM franchise_claims WHERE id = ? AND status = 'pending' AND franchise_id = ?)`,
    ).bind(
      attemptId, actor.id, profileId, franchiseId, claimId, publicId,
      normalizeText(data.brand_name), lowerOrNull(data.email_contact), normalizeWhatsapp(data.whatsapp),
      textOrNull(data.company_name), textOrNull(data.pic_name), textOrNull(data.nib_number), textOrNull(data.haki_number),
      evidenceText, JSON.stringify(payload), fingerprint, claimId, franchiseId,
    ),
    auditStatement(db, "franchise.claim_submit", "franchise_claims", claimId, {
      source: "form-submit",
      profile_id: profileId,
      attempt_id: attemptId,
    }, actor.id),
  );
  const won = `EXISTS (SELECT 1 FROM franchise_claims c WHERE c.id IS ? AND c.status = 'pending' AND c.franchise_id IS ?)`;
  statements.push(
    ...commitGuardStatements(
      db,
      token,
      `${won}
       AND EXISTS (SELECT 1 FROM franchisor_submission_attempts a WHERE a.id IS ? AND a.claim_id IS ? AND a.user_id IS ? AND a.status = 'pending')
       AND EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE fp.id IS ? AND fp.user_id IS ?)
       AND EXISTS (SELECT 1 FROM users u WHERE u.id IS ? AND u.status = 'active')`,
      [claimId, franchiseId, attemptId, claimId, actor.id, profileId, actor.id, actor.id],
    ),
  );
  try {
    const result = await db.batch(statements);
    if (result.find((item) => item?.meta?.changes === 1) === undefined) {
      return jsonResponse({ success: false, error: "CLAIM_NOT_AVAILABLE", message: "Brand sudah diklaim atau sedang ditinjau. Muat ulang dan pilih lagi." }, { status: 409 });
    }
  } catch (error) {
    const text = String(error);
    if (/claim_(already_pending|target_not_unclaimed|already_reviewed)/.test(text)) {
      return jsonResponse({ success: false, error: "CLAIM_NOT_AVAILABLE", message: "Brand sudah diklaim atau sedang ditinjau. Muat ulang dan pilih lagi." }, { status: 409 });
    }
    if (/UNIQUE|constraint/i.test(text) && /franchisor_submission_attempts/.test(text)) {
      const retryReplay = await replayPendingClaimReceipt(db, actor.id, fingerprint);
      if (retryReplay) return jsonResponse(retryReplay);
      return jsonResponse({ success: false, error: "CLAIM_NOT_AVAILABLE", message: "Pengajuan serupa sedang diproses. Muat ulang halaman." }, { status: 409 });
    }
    if (/review_commit_guards|CHECK constraint/.test(text)) {
      return jsonResponse({ success: false, error: "CLAIM_NOT_AVAILABLE", message: "Brand sudah diklaim atau sedang ditinjau. Muat ulang dan pilih lagi." }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({ success: true, status: "pending", id: publicId, claim_id: claimId, franchise_id: franchiseId, profile_id: profileId, attempt_id: attemptId });
}

async function handleBrandSelfPublish(db, data, actor) {
  const normalized = validateBrandSubmission(data);
  const payload = cleanPayload(normalized);
  delete payload.declare_authority;
  delete payload.declare_truth;
  const fingerprint = await sha256Hex(canonicalJson(brandFingerprintPayload(normalized)));
  const replay = await replayPublishedReceipt(db, actor.id, fingerprint);
  if (replay) return jsonResponse(replay);

  const existingBrands = await findExistingBrands(db, normalized.brand_name);
  if (existingBrands.length) {
    const first = existingBrands[0];
    return jsonResponse({
      success: false, error: "BRAND_ALREADY_LISTED",
      message: first.state === "pending_review" ? "Pendaftaran brand ini sedang diperiksa. Hubungi admin jika Anda berwenang mengelolanya." : "Brand ini sudah tercantum. Pilih klaim jika belum dikelola, atau lihat listing yang ada.",
      matches: existingBrands,
      action_url: first.claim_id ? `/daftar/?claim_id=${encodeURIComponent(first.claim_id)}` : first.public_url || null,
      action_label: first.claim_id ? 'Klaim listing' : first.public_url ? 'Lihat listing' : null,
    }, { status: 409 });
  }
  const canonicalWa = canonicalDialDestination(normalized.whatsapp, normalized.country_code || "");
  const duplicate = await hasDuplicateFranchisor(db, normalized.email_contact, normalized.whatsapp, actor.id, normalized.country_code);
  if (duplicate) return duplicateResponse();

  const existingProfile = await db
    .prepare("SELECT id, user_id FROM franchisor_profiles WHERE user_id = ? LIMIT 1")
    .bind(actor.id)
    .first();
  const publicId = shortPublicId();
  const profileId = existingProfile?.id || `franchisor_profile_${randomId()}`;
  const now = jakartaTimestamp();
  const franchiseId = `franchise_${randomId()}`;
  const slug = await uniqueSlug(db, normalized.brand_name, publicId);
  const investment = moneyOrNull(normalized.total_investment_value) || moneyOrNull(normalized.min_capital) || moneyOrNull(normalized.pkg_price_1);
  const attemptId = `attempt_${randomId()}`;
  const token = decisionToken();
  const statements = [];
  const profileValues = [
    profileId,
    actor.id,
    "site_franchisee_id",
    textOrNull(normalized.company_name),
    textOrNull(normalized.pic_name),
    lowerOrNull(normalized.email_contact),
    textOrNull(normalized.country_code),
    normalizeWhatsapp(normalized.whatsapp),
    textOrNull(normalized.website_url),
    textOrNull(normalized.instagram_url),
    textOrNull(normalized.facebook_url),
    textOrNull(normalized.tiktok_url),
    textOrNull(normalized.youtube_url),
    textOrNull(normalized.linkedin_url),
    textOrNull(normalized.nib_number),
    normalizeHakiStatus(normalized.haki_status),
    textOrNull(normalized.haki_number),
    publicId,
    now,
    JSON.stringify(payload),
  ];
  const profilePlaceholders = profileValues.map(() => "?").join(", ");

  if (existingProfile) {
    statements.push(
      db
        .prepare(
          `UPDATE franchisor_profiles
           SET ${PROFILE_UPDATE_COLUMNS.map((column) => `${column} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND user_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM franchises f
               JOIN franchise_site_publications p ON p.franchise_id = f.id
               WHERE f.franchisor_profile_id = franchisor_profiles.id AND p.publication_status = 'published'
             )`,
        )
        .bind(...PROFILE_UPDATE_COLUMNS.map((column) => profileFieldValue(normalized, column)), profileId, actor.id),
    );
  } else {
    statements.push(
      db
        .prepare(`INSERT INTO franchisor_profiles ${PROFILE_COLUMNS} SELECT ${profilePlaceholders} WHERE NOT EXISTS (SELECT 1 FROM franchisor_profiles WHERE user_id = ?)`)
        .bind(...profileValues, actor.id),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO franchises (
          id, owner_user_id, franchisor_profile_id, source_site_id, brand_name, slug, category,
          status, verification_tier, source_type, source_sheet, legacy_row_id,
          legacy_timestamp, year_established, city_origin, brand_country, outlet_type,
          target_market, location_requirement, min_area_sqm, min_staff_count, setup_duration_days,
          rent_cost_text, fee_license_idr, fee_capex_idr, fee_construction_idr,
          working_capital_idr, additional_cost_notes, total_investment_idr, min_investment_idr,
          estimated_bep_months, estimated_bep_min_months, estimated_bep_max_months,
          omzet_monthly_idr, omzet_monthly_min_idr, omzet_monthly_max_idr,
          net_profit_percent, net_profit_monthly_min_idr, net_profit_monthly_max_idr,
          royalty_percent, royalty_basis,
          short_desc, full_desc, support_system, phone, logo_url, cover_url,
          gallery_urls, video_url, proposal_url, raw_payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'free', 'free', 'franchisor_form', 'FRANCHISOR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(franchiseId, actor.id, profileId, "site_franchisee_id", normalizeText(normalized.brand_name), slug, textOrNull(normalized.category), ...franchiseBindValues(normalized, profileId, publicId, now, investment).slice(4)),
    db
      .prepare(
        `INSERT INTO franchise_site_publications (
          id, franchise_id, site_id, slug, canonical_url, publication_status, is_primary, first_published_at, last_synced_at
        ) VALUES (?, ?, ?, ?, ?, 'published', 1, CURRENT_TIMESTAMP, NULL)`,
      )
      .bind(`publication_${randomId()}`, franchiseId, "site_franchisee_id", slug, `https://franchisee.id/peluang-usaha/${slug}`),
    insertListingContactStatement(
      db,
      franchiseId,
      actor.id,
      normalized,
      "EXISTS (SELECT 1 FROM franchises WHERE id = ? AND owner_user_id = ?)",
      [franchiseId, actor.id],
    ),
    db
      .prepare(
        `INSERT INTO franchisor_submission_attempts (
          id, user_id, profile_id, franchise_id, claim_id, public_id, kind,
          brand_name, email_contact, whatsapp, company_name, pic_name, nib_number, haki_number,
          evidence_text, payload_json, fingerprint, status
        ) SELECT ?, ?, ?, ?, NULL, ?, 'brand', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'approved'
          WHERE EXISTS (SELECT 1 FROM franchises WHERE id = ? AND owner_user_id = ?)`,
      )
      .bind(
        attemptId, actor.id, profileId, franchiseId, publicId,
        normalizeText(normalized.brand_name), lowerOrNull(normalized.email_contact), normalizeWhatsapp(normalized.whatsapp),
        textOrNull(normalized.company_name), textOrNull(normalized.pic_name), textOrNull(normalized.nib_number), textOrNull(normalized.haki_number),
        JSON.stringify(payload), fingerprint, franchiseId, actor.id,
      ),
    db
      .prepare(
        `INSERT INTO listing_declarations (
          attempt_id, franchise_id, site_id, user_id, authority, truth, wording_version, stpw_number
        ) SELECT ?, ?, ?, ?, 1, 1, ?, ? WHERE EXISTS (SELECT 1 FROM franchisor_submission_attempts WHERE id = ? AND kind = 'brand')`,
      )
      .bind(attemptId, franchiseId, SITE_FRANCHISEE_ID, actor.id, DECLARATION_VERSION, normalized.stpw_number, attemptId),
  );
  const packagePrice = moneyOrNull(normalized.pkg_price_1) || investment;
  if (packagePrice) {
    statements.push(
      db
        .prepare(
          `INSERT INTO franchise_packages (
            id, franchise_id, package_name, package_label, price_idr, min_capital_idr, description, display_order
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .bind(
          `package_${randomId()}`,
          franchiseId,
          textOrNull(normalized.pkg_name_1) || "Paket Standard",
          textOrNull(normalized.pkg_name_1) || "Paket Standard",
          packagePrice,
          packagePrice,
          textOrNull(normalized.pkg_desc_1),
        ),
    );
  }
  statements.push(
    legacySourceStatement(db, "FRANCHISOR", publicId, normalized.brand_name, "franchises", franchiseId, publicListingPayload(normalized)),
    auditStatement(db, "franchise.self_publish", "franchises", franchiseId, {
      source: "form-submit",
      profile_id: profileId,
      attempt_id: attemptId,
      slug,
      wording_version: DECLARATION_VERSION,
    }, actor.id),
    ...siteRebuildStatements(db, {
      siteId: SITE_FRANCHISEE_ID,
      franchiseId,
      reason: "brand_self_published",
      entityType: "franchises",
      entityId: franchiseId,
      actorUserId: actor.id,
      source: "form-submit",
      metadata: { slug },
    }),
  );
  const guardCondition = `EXISTS (SELECT 1 FROM users u WHERE u.id IS ? AND u.status = 'active')
    AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id IS ? AND ur.role IN ('franchisor', 'admin'))
    AND EXISTS (SELECT 1 FROM franchises f WHERE f.id IS ? AND f.status = 'free' AND f.owner_user_id IS ? AND f.franchisor_profile_id IS ? AND f.verification_tier = 'free' AND f.source_sheet = 'FRANCHISOR' AND f.source_type = 'franchisor_form')
    AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.franchise_id IS ? AND p.site_id = ? AND p.publication_status = 'published' AND p.slug IS ? AND p.first_published_at IS NOT NULL)
    AND EXISTS (SELECT 1 FROM franchisor_submission_attempts a WHERE a.id IS ? AND a.franchise_id IS ? AND a.user_id IS ? AND a.kind = 'brand' AND a.status = 'approved')
    AND EXISTS (SELECT 1 FROM listing_declarations d WHERE d.attempt_id IS ? AND d.franchise_id IS ? AND d.user_id IS ? AND d.site_id = ? AND d.authority = 1 AND d.truth = 1 AND d.wording_version IS ?)
    AND EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE fp.id IS ? AND fp.user_id IS ?)
    AND EXISTS (SELECT 1 FROM listing_contacts lc WHERE lc.franchise_id IS ? AND lc.owner_user_id IS ? AND lc.company_name IS ? AND lc.pic_name IS ? AND lc.email_contact IS ? AND lc.country_code IS ? AND lc.whatsapp IS ?)
    AND EXISTS (SELECT 1 FROM audit_events au WHERE au.entity_type = 'franchises' AND au.entity_id IS ? AND au.action = 'franchise.self_publish' AND au.actor_user_id IS ?)
    AND EXISTS (SELECT 1 FROM site_rebuild_requests r WHERE r.site_id = ? AND r.franchise_id IS ? AND r.reason = 'brand_self_published' AND r.status IN ('pending', 'failed_retryable'))
    AND NOT EXISTS (SELECT 1 FROM franchises f WHERE LOWER(TRIM(f.brand_name)) = LOWER(?) AND f.id IS NOT ? AND NOT (f.status = 'archived' AND EXISTS (SELECT 1 FROM franchise_submission_reviews rr WHERE rr.franchise_id = f.id AND rr.status = 'rejected')))
    AND NOT EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE (LOWER(COALESCE(fp.email_contact, '')) = LOWER(?) OR (? IS NOT NULL AND (${sqlCanonicalDialExpr("fp.whatsapp", "fp.country_code")}) = ?)) AND COALESCE(fp.user_id, '') <> COALESCE(?, ''))
    AND NOT EXISTS (SELECT 1 FROM listing_contacts lc2 WHERE (LOWER(COALESCE(lc2.email_contact, '')) = LOWER(?) OR (? IS NOT NULL AND (${sqlCanonicalDialExpr("lc2.whatsapp", "lc2.country_code")}) = ?)) AND COALESCE(lc2.owner_user_id, '') <> COALESCE(?, '') AND lc2.franchise_id IS NOT ?)`;
  const guardParams = [
    actor.id, actor.id,
    franchiseId, actor.id, profileId,
    franchiseId, SITE_FRANCHISEE_ID, slug,
    attemptId, franchiseId, actor.id,
    attemptId, franchiseId, actor.id, SITE_FRANCHISEE_ID, DECLARATION_VERSION,
    profileId, actor.id,
    franchiseId, actor.id,
    textOrNull(normalized.company_name), textOrNull(normalized.pic_name), lowerOrNull(normalized.email_contact),
    textOrNull(normalized.country_code), normalizeWhatsapp(normalized.whatsapp),
    franchiseId, actor.id,
    SITE_FRANCHISEE_ID, franchiseId,
    normalizeText(normalized.brand_name), franchiseId,
    lowerOrNull(normalized.email_contact), canonicalWa, canonicalWa, actor.id,
    lowerOrNull(normalized.email_contact), canonicalWa, canonicalWa, actor.id, franchiseId,
  ];
  statements.push(
    ...commitGuardStatements(db, token, guardCondition, guardParams),
    ...unreservedObjectStatements(db, ["logo_url", "cover_url", "gallery_urls", "video_url", "proposal_url"].map((field) => normalized[field])),
  );
  try {
    await db.batch(statements);
  } catch (error) {
    const text = String(error);
    if (/UNIQUE|constraint|review_commit_guards|CHECK constraint|new_brand_/i.test(text)) {
      const retryReplay = await replayPublishedReceipt(db, actor.id, fingerprint);
      if (retryReplay) return jsonResponse(retryReplay);
      if (/idx_pending_new_brand_name/i.test(text)) {
        return jsonResponse({
          success: false,
          error: "BRAND_ALREADY_LISTED",
          message: "Pendaftaran brand ini sedang diperiksa. Hubungi admin jika Anda berwenang mengelolanya.",
          matches: await findExistingBrands(db, normalized.brand_name),
        }, { status: 409 });
      }
      if (await hasDuplicateFranchisor(db, normalized.email_contact, normalized.whatsapp, actor.id, normalized.country_code)) {
        return duplicateResponse();
      }
      if (/UNIQUE|constraint/i.test(text) && /slug|franchises/i.test(text)) {
        return jsonResponse({
          success: false,
          error: "SUBMISSION_CONFLICT",
          message: "Pengajuan belum bisa disimpan karena data berubah bersamaan. Muat ulang lalu coba lagi.",
        }, { status: 409 });
      }
      return jsonResponse({
        success: false,
        error: "SUBMISSION_CONFLICT",
        message: "Pengajuan belum bisa disimpan karena data berubah bersamaan. Muat ulang lalu coba lagi.",
      }, { status: 409 });
    }
    throw error;
  }
  return jsonResponse({
    success: true,
    status: "published",
    delivery_status: "pending",
    id: publicId,
    franchise_id: franchiseId,
    profile_id: profileId,
    attempt_id: attemptId,
    wording_version: DECLARATION_VERSION,
    message: SELF_PUBLISH_RECEIPT_MESSAGE,
  });
}
