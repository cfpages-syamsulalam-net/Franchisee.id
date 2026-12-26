import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import {
  auditStatement,
  cleanPayload,
  duplicateResponse,
  findClaimSource,
  findExistingBrands,
  franchiseBindValues,
  hasDuplicateFranchisor,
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

function submissionFingerprintPayload(data, isClaim, claimSource) {
  return {
    kind: isClaim ? "claim" : "brand",
    brand_name: normalizeText(data.brand_name).toLowerCase(),
    email_contact: lowerOrNull(data.email_contact),
    whatsapp: normalizeWhatsapp(data.whatsapp),
    company_name: textOrNull(data.company_name),
    pic_name: textOrNull(data.pic_name),
    nib_number: textOrNull(data.nib_number),
    haki_number: textOrNull(data.haki_number),
    unclaimed_id: isClaim ? textOrNull(claimSource?.id || data.unclaimed_id) : null,
  };
}

async function replayPendingReceipt(db, actorId, fingerprint) {
  const attempt = await db
    .prepare(
      `SELECT id, user_id, profile_id, franchise_id, claim_id, public_id, kind, brand_name,
              email_contact, whatsapp, company_name, pic_name, nib_number, haki_number, evidence_text,
              payload_json, fingerprint, status, created_at
       FROM franchisor_submission_attempts
       WHERE user_id = ? AND fingerprint = ? AND status = 'pending'
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .bind(actorId, fingerprint)
    .first();
  if (!attempt) return null;
  if (attempt.kind === "claim") {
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
  const review = await db
    .prepare("SELECT id, status FROM franchise_submission_reviews WHERE franchise_id = ? AND status = 'pending' LIMIT 1")
    .bind(attempt.franchise_id)
    .first();
  if (!review) return null;
  return {
    success: true,
    status: "pending",
    id: attempt.public_id,
    franchise_id: attempt.franchise_id,
    profile_id: attempt.profile_id,
    review_id: review.id,
    attempt_id: attempt.id,
    replayed: true,
    message: "Pengajuan yang sama sudah kami terima. Gunakan data ini untuk melanjutkan.",
  };
}

export async function handleFranchisorSubmit(db, data, isClaim, actor) {
  const payload = cleanPayload(data);
  const claimSource = isClaim ? await findClaimSource(db, data) : null;
  if (isClaim && !claimSource) {
    return jsonResponse({ success: false, error: "CLAIM_NOT_AVAILABLE", message: "Brand tidak tersedia untuk diklaim. Periksa nama dan pilih lagi listing yang belum diklaim." }, { status: 409 });
  }
  const fingerprint = await sha256Hex(JSON.stringify(submissionFingerprintPayload(data, isClaim, claimSource)));
  const replay = await replayPendingReceipt(db, actor.id, fingerprint);
  if (replay) return jsonResponse(replay);

  if (!isClaim) {
    const existingBrands = await findExistingBrands(db, data.brand_name);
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
    const duplicate = await hasDuplicateFranchisor(db, data.email_contact, data.whatsapp, actor.id);
    if (duplicate) return duplicateResponse();
  } else {
    const pending = await db.prepare("SELECT id FROM franchise_claims WHERE franchise_id = ? AND status = 'pending' LIMIT 1").bind(claimSource.id).first();
    if (pending) return jsonResponse({ success: false, error: "CLAIM_PENDING", message: "Klaim brand ini sedang ditinjau admin." }, { status: 409 });
  }

  const existingProfile = await db
    .prepare("SELECT id, user_id FROM franchisor_profiles WHERE user_id = ? LIMIT 1")
    .bind(actor.id)
    .first();
  const publicId = shortPublicId();
  const profileId = existingProfile?.id || `franchisor_profile_${randomId()}`;
  const now = jakartaTimestamp();
  const evidenceText = isClaim
    ? `Pernyataan pengaju (belum diverifikasi): ${normalizeText(data.brand_name)}; perusahaan: ${normalizeText(data.company_name) || '-'}; PIC: ${normalizeText(data.pic_name) || '-'}; NIB: ${normalizeText(data.nib_number) || '-'}; HAKI: ${normalizeText(data.haki_number) || '-'}; kontak: ${lowerOrNull(data.email_contact) || '-'} / ${normalizeWhatsapp(data.whatsapp) || '-'}`
    : null;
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

  if (isClaim) {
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
         AND EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE fp.id IS ? AND fp.user_id IS ?)`,
        [claimId, franchiseId, attemptId, claimId, actor.id, profileId, actor.id],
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
        const retryReplay = await replayPendingReceipt(db, actor.id, fingerprint);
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

  const franchiseId = `franchise_${randomId()}`;
  const slug = await uniqueSlug(db, data.brand_name, publicId);
  const investment = moneyOrNull(data.total_investment_value) || moneyOrNull(data.min_capital) || moneyOrNull(data.pkg_price_1);
  const reviewId = `submission_${randomId()}`;
  const attemptId = `attempt_${randomId()}`;
  const token = decisionToken();
  const statements = [];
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
        .bind(...PROFILE_UPDATE_COLUMNS.map((column) => profileFieldValue(data, column)), profileId, actor.id),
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_review', 'free', 'franchisor_form', 'FRANCHISOR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(franchiseId, null, profileId, "site_franchisee_id", normalizeText(data.brand_name), slug, textOrNull(data.category), ...franchiseBindValues(data, profileId, publicId, now, investment).slice(4)),
    db
      .prepare(
        `INSERT INTO franchise_site_publications (
          id, franchise_id, site_id, slug, canonical_url, publication_status, is_primary, first_published_at, last_synced_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', 1, NULL, NULL)`,
      )
      .bind(`publication_${randomId()}`, franchiseId, "site_franchisee_id", slug, `https://franchisee.id/peluang-usaha/${slug}`),
    db
      .prepare(`INSERT INTO franchise_submission_reviews (id, franchise_id, applicant_user_id) VALUES (?, ?, ?)`)
      .bind(reviewId, franchiseId, actor.id),
  );
  const packagePrice = moneyOrNull(data.pkg_price_1) || investment;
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
          textOrNull(data.pkg_name_1) || "Paket Standard",
          textOrNull(data.pkg_name_1) || "Paket Standard",
          packagePrice,
          packagePrice,
          textOrNull(data.pkg_desc_1),
        ),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO franchisor_submission_attempts (
          id, user_id, profile_id, franchise_id, claim_id, public_id, kind,
          brand_name, email_contact, whatsapp, company_name, pic_name, nib_number, haki_number,
          evidence_text, payload_json, fingerprint, status
        ) SELECT ?, ?, ?, ?, NULL, ?, 'brand', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'pending'
          WHERE EXISTS (SELECT 1 FROM franchise_submission_reviews WHERE id = ? AND franchise_id = ? AND status = 'pending')`,
      )
      .bind(
        attemptId, actor.id, profileId, franchiseId, publicId,
        normalizeText(data.brand_name), lowerOrNull(data.email_contact), normalizeWhatsapp(data.whatsapp),
        textOrNull(data.company_name), textOrNull(data.pic_name), textOrNull(data.nib_number), textOrNull(data.haki_number),
        JSON.stringify(payload), fingerprint, reviewId, franchiseId,
      ),
    legacySourceStatement(db, "FRANCHISOR", publicId, data.brand_name, "franchises", franchiseId, publicListingPayload(data)),
    auditStatement(db, "franchise.submit", "franchises", franchiseId, {
      source: "form-submit",
      profile_id: profileId,
      attempt_id: attemptId,
    }, actor.id),
  );
  const won = `EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.id IS ? AND r.franchise_id IS ? AND r.status = 'pending')`;
  statements.push(
    ...commitGuardStatements(
      db,
      token,
      `${won}
       AND EXISTS (SELECT 1 FROM franchises f WHERE f.id IS ? AND f.status = 'pending_review' AND f.owner_user_id IS NULL)
       AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.franchise_id IS ? AND p.site_id IS ? AND p.publication_status = 'draft')
       AND EXISTS (SELECT 1 FROM franchisor_submission_attempts a WHERE a.id IS ? AND a.franchise_id IS ? AND a.user_id IS ? AND a.status = 'pending')
       AND EXISTS (SELECT 1 FROM franchisor_profiles fp WHERE fp.id IS ? AND fp.user_id IS ?)`,
      [reviewId, franchiseId, franchiseId, franchiseId, "site_franchisee_id", attemptId, franchiseId, actor.id, profileId, actor.id],
    ),
  );
  try {
    await db.batch(statements);
  } catch (error) {
    const text = String(error);
    if (/idx_pending_new_brand_name/.test(text)) {
      return jsonResponse({
        success: false,
        error: "BRAND_ALREADY_LISTED",
        message: "Pendaftaran brand ini sedang diperiksa. Hubungi admin jika Anda berwenang mengelolanya.",
        matches: await findExistingBrands(db, data.brand_name),
      }, { status: 409 });
    }
    if (/UNIQUE|constraint/i.test(text) && /franchisor_submission_attempts|franchisor_profiles/.test(text)) {
      const retryReplay = await replayPendingReceipt(db, actor.id, fingerprint);
      if (retryReplay) return jsonResponse(retryReplay);
      return jsonResponse({
        success: false,
        error: "SUBMISSION_IN_PROGRESS",
        message: "Pengajuan serupa sedang diproses. Muat ulang halaman untuk melihat statusnya.",
      }, { status: 409 });
    }
    if (/review_commit_guards|CHECK constraint|new_brand_/.test(text)) {
      return jsonResponse({ success: false, error: "SUBMISSION_CONFLICT", message: "Pengajuan belum bisa disimpan. Muat ulang lalu coba lagi." }, { status: 409 });
    }
    throw error;
  }

  return jsonResponse({
    success: true,
    status: "pending",
    id: publicId,
    franchise_id: franchiseId,
    profile_id: profileId,
    review_id: reviewId,
    attempt_id: attemptId,
  });
}
