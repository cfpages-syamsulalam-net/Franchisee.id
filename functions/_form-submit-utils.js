import {
  normalizeHakiStatusValue,
  normalizeRoyaltyBasisValue,
} from "./_shared-schemas.js";
import { DEFAULT_COUNTRY_NAME, countryNameFromDialCode } from "./_country-metadata.js";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import { isValidListingSlug, PUBLIC_LISTING_PREDICATE } from "../src/lib/public-listing.js";
import { TypedFormError } from "./_listing-declarations.js";
import { canonicalDialDestination, sqlCanonicalDialExpr } from "./_phone-dial.js";

const PUBLIC_LISTING_PAYLOAD_FIELDS = [
  "brand_name", "category", "city_origin", "brand_country", "outlet_type", "target_market",
  "location_requirement", "min_area_sqm", "min_staff_count", "setup_duration_days", "rent_cost",
  "fee_license", "fee_capex", "fee_construction", "working_capital_idr", "additional_cost_notes",
  "total_investment_value", "min_capital", "pkg_name_1", "pkg_price_1", "pkg_desc_1",
  "estimated_bep_months", "estimated_bep_min_months", "estimated_bep_max_months",
  "omzet_monthly_idr", "omzet_monthly_min_idr", "omzet_monthly_max_idr", "net_profit_percent",
  "net_profit_monthly_min_idr", "net_profit_monthly_max_idr", "royalty_percent", "royalty_basis",
  "short_desc", "full_desc", "support_system", "logo_url", "cover_url", "gallery_urls",
  "video_url", "proposal_url",
];

export function franchiseBindValues(data, profileId, publicId, now, investment) {
  return [
    profileId,
    "site_franchisee_id",
    normalizeText(data.brand_name),
    textOrNull(data.category),
    publicId,
    now,
    intOrNull(data.year_established),
    textOrNull(data.city_origin),
    listingBrandCountry(data),
    textOrNull(data.outlet_type),
    listingTargetMarket(data),
    textOrNull(data.location_requirement),
    intOrNull(data.min_area_sqm),
    intOrNull(data.min_staff_count),
    intOrNull(data.setup_duration_days),
    textOrNull(data.rent_cost),
    moneyOrNull(data.fee_license),
    moneyOrNull(data.fee_capex),
    moneyOrNull(data.fee_construction),
    moneyOrNull(data.working_capital_idr),
    textOrNull(data.additional_cost_notes),
    investment,
    investment,
    intOrNull(data.estimated_bep_months),
    intOrNull(data.estimated_bep_min_months),
    intOrNull(data.estimated_bep_max_months),
    moneyOrNull(data.omzet_monthly_idr),
    moneyOrNull(data.omzet_monthly_min_idr),
    moneyOrNull(data.omzet_monthly_max_idr),
    numberOrNull(data.net_profit_percent),
    moneyOrNull(data.net_profit_monthly_min_idr),
    moneyOrNull(data.net_profit_monthly_max_idr),
    numberOrNull(data.royalty_percent),
    normalizeRoyaltyBasis(data.royalty_basis),
    textOrNull(data.short_desc),
    textOrNull(data.full_desc),
    textOrNull(data.support_system),
    normalizeWhatsapp(data.whatsapp),
    textOrNull(data.logo_url),
    textOrNull(data.cover_url),
    textOrNull(data.gallery_urls),
    textOrNull(data.video_url),
    textOrNull(data.proposal_url),
    JSON.stringify(publicListingPayload(data)),
  ];
}

export function publicListingPayload(data) {
  const payload = {};
  for (const key of PUBLIC_LISTING_PAYLOAD_FIELDS) {
    if (data && data[key] !== undefined) payload[key] = data[key];
  }
  return payload;
}

function listingBrandCountry(data) {
  return textOrNull(data.brand_country) || countryNameFromDialCode(data.country_code) || DEFAULT_COUNTRY_NAME;
}

function listingTargetMarket(data) {
  return textOrNull(data.target_market) || DEFAULT_COUNTRY_NAME;
}

export async function hasDuplicateFranchisee(db, email, whatsapp) {
  const cleanWhatsapp = digitsOnly(whatsapp);
  const result = await db
    .prepare("SELECT email, whatsapp FROM franchisee_profiles WHERE LOWER(COALESCE(email, '')) = LOWER(?) OR whatsapp = ? LIMIT 20")
    .bind(lowerOrNull(email), normalizeWhatsapp(whatsapp))
    .all();

  return (result.results || []).some((row) => lowerOrNull(row.email) === lowerOrNull(email) || digitsOnly(row.whatsapp) === cleanWhatsapp);
}

export async function hasDuplicateFranchisor(db, email, whatsapp, actorUserId = null, countryCode = null) {
  const cleanEmail = lowerOrNull(email);
  const canonicalWa = canonicalDialDestination(whatsapp, countryCode || "");
  const profileDialExpr = sqlCanonicalDialExpr("whatsapp", "country_code");
  const contactDialExpr = sqlCanonicalDialExpr("whatsapp", "country_code");
  const profileResult = await db
    .prepare(
      `SELECT email_contact, whatsapp, country_code, user_id FROM franchisor_profiles
       WHERE (LOWER(COALESCE(email_contact, '')) = LOWER(?)
              OR (? IS NOT NULL AND (${profileDialExpr}) = ?))
         AND COALESCE(user_id, '') <> COALESCE(?, '')
       LIMIT 20`,
    )
    .bind(cleanEmail, canonicalWa, canonicalWa, actorUserId)
    .all();
  if ((profileResult.results || []).some((row) => (
    (cleanEmail && lowerOrNull(row.email_contact) === cleanEmail)
    || (canonicalWa && canonicalDialDestination(row.whatsapp, row.country_code || "") === canonicalWa)
  ))) {
    return true;
  }
  const listingContactResult = await db
    .prepare(
      `SELECT email_contact, whatsapp, country_code, owner_user_id FROM listing_contacts
       WHERE (LOWER(COALESCE(email_contact, '')) = LOWER(?)
              OR (? IS NOT NULL AND (${contactDialExpr}) = ?))
         AND COALESCE(owner_user_id, '') <> COALESCE(?, '')
       LIMIT 20`,
    )
    .bind(cleanEmail, canonicalWa, canonicalWa, actorUserId)
    .all();
  return (listingContactResult.results || []).some((row) => (
    (cleanEmail && lowerOrNull(row.email_contact) === cleanEmail)
    || (canonicalWa && canonicalDialDestination(row.whatsapp, row.country_code || "") === canonicalWa)
  ));
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// One projection for the early form notice and the final duplicate guard.
// Never return raw_payload, account identity or unpublished contact details.
export async function findExistingBrands(db, brandName) {
  const result = await db.prepare(`
    SELECT f.brand_name, f.category, f.city_origin, f.source_sheet, f.status,
           f.id, f.owner_user_id, f.legacy_row_id, f.verification_tier,
           p.slug AS public_slug,
           CASE WHEN lc.franchise_id IS NOT NULL THEN lc.pic_name ELSE fp.pic_name END AS pic_name,
           COALESCE(NULLIF(TRIM(CASE WHEN lc.franchise_id IS NOT NULL THEN lc.whatsapp ELSE fp.whatsapp END), ''), f.phone) AS public_phone,
           EXISTS (SELECT 1 FROM franchise_claims c WHERE c.franchise_id = f.id AND c.status = 'pending') AS claim_pending,
           EXISTS (SELECT 1 FROM franchise_claims c WHERE c.franchise_id = f.id
                   AND c.claimant_user_id = f.owner_user_id AND c.status = 'approved') AS claim_approved
    FROM franchises f
    LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id
      AND p.site_id = ? AND ${PUBLIC_LISTING_PREDICATE}
    LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
    LEFT JOIN listing_contacts lc ON lc.franchise_id = f.id AND lc.owner_user_id = f.owner_user_id
    WHERE LOWER(TRIM(f.brand_name)) = LOWER(?)
      AND NOT (f.status = 'archived' AND EXISTS (
        SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = f.id AND r.status = 'rejected'
      ))
    ORDER BY CASE WHEN f.owner_user_id IS NOT NULL THEN 0 ELSE 1 END, f.created_at DESC
    LIMIT 8
  `).bind(SITE_FRANCHISEE_ID, normalizeText(brandName)).all();
  return (result.results || []).map((row) => {
    const publicUrl = !['archived', 'suspended'].includes(row.status)
      && /^[a-z0-9-]+$/.test(row.public_slug || '')
      ? `/peluang-usaha/${row.public_slug}` : null;
    const managed = Boolean(row.owner_user_id) && Boolean(publicUrl);
    const unclaimed = !row.owner_user_id && Boolean(publicUrl)
      && row.source_sheet === 'UNCLAIMED' && row.status === 'unclaimed';
    const claimable = unclaimed && !row.claim_pending && Boolean(row.id);
    const confirmed = managed && Boolean(row.claim_approved);
    return {
      brand_name: row.brand_name,
      category: publicUrl ? row.category || null : null,
      city_origin: publicUrl ? row.city_origin || null : null,
      state: row.status === 'pending_review' ? 'pending_review' : unclaimed ? 'unclaimed' : managed ? 'managed' : 'listed',
      claim_pending: unclaimed && Boolean(row.claim_pending),
      claim_id: claimable ? row.id : null,
      public_url: publicUrl,
      ownership_confirmed: confirmed,
      contact_person: confirmed && publicUrl ? row.pic_name || null : null,
      contact_phone: confirmed && publicUrl ? row.public_phone || null : null,
    };
  });
}

export async function findClaimSource(db, data) {
  if (!data.unclaimed_id) return null;
  const row = await db.prepare(
    "SELECT id, slug, legacy_row_id, brand_name FROM franchises WHERE source_sheet = 'UNCLAIMED' AND status = 'unclaimed' AND owner_user_id IS NULL AND (id = ? OR legacy_row_id = ?) LIMIT 1"
  ).bind(data.unclaimed_id, data.unclaimed_id).first();
  if (!row) return null;
  return normalizeText(row.brand_name).toLowerCase() === normalizeText(data.brand_name).toLowerCase() ? row : null;
}

const MAX_SLUG_LENGTH = 200;
const MAX_SLUG_ATTEMPTS = 100;

export async function uniqueSlug(db, brandName, fallbackId) {
  const fallback = `brand-${String(fallbackId || "").toLowerCase()}`;
  let base = slugify(brandName) || fallback;
  if (base.length > MAX_SLUG_LENGTH) base = base.slice(0, MAX_SLUG_LENGTH).replace(/-+$/g, "") || fallback;
  let candidate = base;
  let suffix = 2;

  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
    if (candidate.length <= MAX_SLUG_LENGTH && isValidListingSlug(candidate) && !(await slugExists(db, candidate))) {
      return candidate;
    }
    const tail = `-${suffix}`;
    const trimmed = base.slice(0, MAX_SLUG_LENGTH - tail.length).replace(/-+$/g, "");
    candidate = `${trimmed}${tail}`;
    suffix += 1;
  }
  throw new TypedFormError(
    "SLUG_UNAVAILABLE",
    409,
    "Alamat halaman usaha tidak dapat dibuat dari nama ini. Coba nama brand yang lain.",
    "brand_name",
  );
}

async function slugExists(db, slug) {
  const row = await db
    .prepare(
      `SELECT slug FROM franchises WHERE slug = ?
       UNION ALL
       SELECT slug FROM franchise_site_publications WHERE slug = ?
       LIMIT 1`
    )
    .bind(slug, slug)
    .first();
  return Boolean(row);
}

export function insertListingContactStatement(db, franchiseId, ownerUserId, normalized, guardSql, guardParams) {
  return db
    .prepare(
      `INSERT INTO listing_contacts (
        franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp,
        website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ${guardSql}`,
    )
    .bind(
      franchiseId, ownerUserId,
      textOrNull(normalized.company_name), textOrNull(normalized.pic_name), lowerOrNull(normalized.email_contact),
      textOrNull(normalized.country_code), normalizeWhatsapp(normalized.whatsapp),
      textOrNull(normalized.website_url), textOrNull(normalized.instagram_url), textOrNull(normalized.facebook_url),
      textOrNull(normalized.tiktok_url), textOrNull(normalized.youtube_url), textOrNull(normalized.linkedin_url),
      ...guardParams,
    );
}

export function legacySourceStatement(db, source, legacyId, normalizedKey, targetTable, targetId, payload) {
  return db
    .prepare(
      `INSERT INTO legacy_source_rows (
        id, source_sheet, legacy_row_id, normalized_key, target_table, target_id, raw_payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_sheet, normalized_key) DO UPDATE SET
        legacy_row_id = excluded.legacy_row_id,
        target_table = excluded.target_table,
        target_id = excluded.target_id,
        raw_payload = excluded.raw_payload`
    )
    .bind(`legacy_${randomId()}`, source, legacyId, normalizeText(normalizedKey).toLowerCase() || legacyId, targetTable, targetId, JSON.stringify(payload));
}

export function auditStatement(db, action, entityType, entityId, metadata, actorUserId = null) {
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(`audit_${randomId()}`, actorUserId, "site_franchisee_id", action, entityType, entityId, JSON.stringify(metadata));
}

export function validationError(error) {
  return jsonResponse(
    {
      success: false,
      error: "VALIDATION_ERROR",
      message: "Data form belum valid.",
      details: error.flatten(),
    },
    { status: 400 }
  );
}

export function duplicateResponse() {
  return jsonResponse(
    {
      success: false,
      error: "DUPLICATE_ENTRY",
      message: "Email atau Nomor WhatsApp ini sudah terdaftar sebelumnya.",
    },
    { status: 409 }
  );
}

export function cleanPayload(data) {
  const payload = { ...data };
  delete payload.form_type;
  delete payload.test_action;
  return payload;
}

export function textOrNull(value) {
  const normalized = normalizeText(value);
  return normalized || null;
}

export function lowerOrNull(value) {
  const normalized = normalizeText(value).toLowerCase();
  return normalized || null;
}

export function normalizeText(value) {
  return (value || "").toString().replace(/\s+/g, " ").trim();
}

export function normalizeWhatsapp(value) {
  const digits = digitsOnly(value);
  return digits || null;
}

export function digitsOnly(value) {
  return (value || "").toString().replace(/\D/g, "");
}

export function moneyOrNull(value) {
  const digits = digitsOnly(value);
  if (!digits) return null;
  const amount = Number(digits);
  return Number.isFinite(amount) ? amount : null;
}

export function intOrNull(value) {
  const amount = Number.parseInt((value || "").toString(), 10);
  return Number.isFinite(amount) ? amount : null;
}

export function numberOrNull(value) {
  const amount = Number.parseFloat((value || "").toString().replace(",", "."));
  return Number.isFinite(amount) ? amount : null;
}

export function normalizeHakiStatus(value) {
  return normalizeHakiStatusValue(value);
}

export function normalizeRoyaltyBasis(value) {
  return normalizeRoyaltyBasisValue(value);
}

function slugify(value) {
  return normalizeText(value)
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function randomId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export function shortPublicId() {
  return randomId().slice(0, 8).toUpperCase();
}

export function jakartaTimestamp() {
  return new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
}

export function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}
