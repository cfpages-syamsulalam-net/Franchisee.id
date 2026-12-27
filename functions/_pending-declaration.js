import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import { DECLARATION_VERSION } from "../src/lib/listing-rules.js";
import {
  LISTING_CONTACT_KEYS,
  activePackageIdSubquerySql,
  canonicalProjectionJson,
  pendingSnapshotJsonSql,
  structuredLocationsSubquerySql,
  unexpectedListingContactExistsSql,
} from "../src/lib/listing-projection-sql.mjs";
import { validateBrandSubmission, isTypedFormError } from "./_listing-declarations.js";
import { decideListingPhoneSync, resolvePendingWhatsappPair } from "./_phone-dial.js";

export const PENDING_DATA_CHANGED_MESSAGE =
  "Data pengajuan berubah. Periksa kembali dan centang ulang kedua pernyataan.";
export const INELIGIBLE_PENDING_MESSAGE = "Data pengajuan perlu diperiksa pengelola.";
export const UNEXPECTED_CONTACT_MESSAGE = "Kontak pengajuan perlu diperiksa pengelola";
export const PROFILE_MISMATCH_MESSAGE = "Profil tidak sesuai dengan akun pemohon";

export const FIELD_LABELS_ID = Object.freeze({
  brand_name: "Nama brand",
  company_name: "Nama perusahaan",
  pic_name: "Nama PIC",
  email_contact: "Email kontak",
  country_code: "Kode negara",
  whatsapp: "WhatsApp",
  phone: "Telepon",
  office_address: "Alamat kantor",
  contract_duration_months: "Durasi kontrak",
  category: "Kategori",
  year_established: "Tahun berdiri",
  haki_status: "Status HAKI",
  haki_number: "Nomor HAKI",
  nib_number: "Nomor NIB",
  stpw_number: "Nomor STPW",
  min_capital: "Modal minimum",
  total_investment_value: "Total investasi",
  fee_license: "Biaya lisensi",
  fee_capex: "Biaya modal awal",
  fee_construction: "Biaya renovasi/konstruksi",
  working_capital_idr: "Modal kerja",
  additional_cost_notes: "Catatan biaya tambahan",
  location_requirement: "Kriteria lokasi",
  min_area_sqm: "Luas lokasi minimum",
  min_staff_count: "Jumlah staf minimum",
  setup_duration_days: "Durasi persiapan",
  rent_cost: "Estimasi biaya sewa",
  estimated_bep_months: "Estimasi balik modal",
  estimated_bep_min_months: "Estimasi balik modal minimum",
  estimated_bep_max_months: "Estimasi balik modal maksimum",
  omzet_monthly_idr: "Estimasi omzet bulanan",
  omzet_monthly_min_idr: "Estimasi omzet minimum",
  omzet_monthly_max_idr: "Estimasi omzet maksimum",
  net_profit_percent: "Persentase laba bersih",
  net_profit_monthly_min_idr: "Estimasi laba minimum",
  net_profit_monthly_max_idr: "Estimasi laba maksimum",
  royalty_percent: "Persentase royalti",
  royalty_basis: "Dasar royalti",
  royalty_period: "Periode royalti",
  short_desc: "Deskripsi singkat",
  full_desc: "Deskripsi lengkap",
  support_system: "Dukungan kemitraan",
  logo_url: "Logo",
  cover_url: "Gambar sampul",
  gallery_urls: "Galeri foto",
  video_url: "Tautan video",
  proposal_url: "Proposal",
  city_origin: "Kota asal",
  brand_country: "Negara asal brand",
  target_market: "Target pasar",
  outlet_type: "Tipe outlet",
  outlets_location: "Sebaran outlet",
  website_url: "Situs web",
  instagram_url: "Instagram",
  facebook_url: "Facebook",
  tiktok_url: "TikTok",
  youtube_url: "YouTube",
  linkedin_url: "LinkedIn",
  pkg_name_1: "Nama paket",
  pkg_price_1: "Harga paket",
  pkg_desc_1: "Deskripsi paket",
  data: "Data pengajuan",
});

export function fieldLabelId(field) {
  return FIELD_LABELS_ID[field] || field;
}

const PENDING_SNAPSHOT_EXPR_SQL = pendingSnapshotJsonSql({
  reviewAlias: "r",
  franchiseAlias: "f",
  publicationAlias: "p",
  profileAlias: "fp",
  packageAlias: "pkg",
});

function nullish(value) {
  return value === undefined ? null : value;
}

export function pendingSnapshot(row) {
  if (!row || typeof row !== "object") return null;
  if (typeof row.snapshot_json === "string" && row.snapshot_json.length > 0) {
    try {
      return JSON.parse(row.snapshot_json);
    } catch (_error) {
      // fall through to structured object assembly
    }
  }
  return {
    details: {
      brand_country: nullish(row.brand_country),
      city_origin: nullish(row.city_origin),
      contract_duration_months: nullish(row.contract_duration_months),
      full_desc: nullish(row.full_desc),
      location_requirement: nullish(row.location_requirement),
      min_area_sqm: nullish(row.min_area_sqm),
      min_staff_count: nullish(row.min_staff_count),
      office_address: nullish(row.office_address),
      outlet_type: nullish(row.outlet_type),
      rent_cost_text: nullish(row.rent_cost_text),
      setup_duration_days: nullish(row.setup_duration_days),
      short_desc: nullish(row.short_desc),
      support_system: nullish(row.support_system),
      target_market: nullish(row.target_market),
      year_established: nullish(row.year_established),
    },
    figures: {
      additional_cost_notes: nullish(row.additional_cost_notes),
      estimated_bep_max_months: nullish(row.estimated_bep_max_months),
      estimated_bep_min_months: nullish(row.estimated_bep_min_months),
      estimated_bep_months: nullish(row.estimated_bep_months),
      fee_capex_idr: nullish(row.fee_capex_idr),
      fee_construction_idr: nullish(row.fee_construction_idr),
      fee_license_idr: nullish(row.fee_license_idr),
      hpp_percent: nullish(row.hpp_percent),
      max_investment_idr: nullish(row.max_investment_idr),
      min_investment_idr: nullish(row.min_investment_idr),
      net_profit_monthly_max_idr: nullish(row.net_profit_monthly_max_idr),
      net_profit_monthly_min_idr: nullish(row.net_profit_monthly_min_idr),
      net_profit_percent: nullish(row.net_profit_percent),
      omzet_monthly_idr: nullish(row.omzet_monthly_idr),
      omzet_monthly_max_idr: nullish(row.omzet_monthly_max_idr),
      omzet_monthly_min_idr: nullish(row.omzet_monthly_min_idr),
      royalty_basis: nullish(row.royalty_basis),
      royalty_percent: nullish(row.royalty_percent),
      royalty_period: nullish(row.royalty_period),
      total_investment_idr: nullish(row.total_investment_idr),
      working_capital_idr: nullish(row.working_capital_idr),
    },
    identity: {
      brand_name: nullish(row.brand_name),
      category: nullish(row.category),
      franchise_status: nullish(row.franchise_status),
      franchise_updated_at: nullish(row.franchise_updated_at),
      franchisor_profile_id: nullish(row.franchisor_profile_id),
      id: nullish(row.franchise_id),
      label: nullish(row.label),
      owner_user_id: nullish(row.owner_user_id),
      slug: nullish(row.slug),
      source_sheet: nullish(row.source_sheet),
      source_site_id: nullish(row.source_site_id),
      subcategory: nullish(row.subcategory),
      verification_tier: nullish(row.verification_tier),
    },
    media_locations: {
      cover_url: nullish(row.cover_url),
      gallery_urls: nullish(row.gallery_urls),
      logo_url: nullish(row.logo_url),
      outlets_location: nullish(row.outlets_location),
      phone: nullish(row.phone),
      proposal_url: nullish(row.proposal_url),
      structured_locations: row.structured_locations ?? "[]",
      video_url: nullish(row.video_url),
    },
    package: {
      package_description: nullish(row.package_description),
      package_id: nullish(row.package_id),
      package_max_capital_idr: nullish(row.package_max_capital_idr),
      package_min_capital_idr: nullish(row.package_min_capital_idr),
      package_name: nullish(row.package_name),
      package_price_idr: nullish(row.package_price_idr),
      package_updated_at: nullish(row.package_updated_at),
    },
    profile: {
      company_name: nullish(row.company_name),
      country_code: nullish(row.country_code),
      email_contact: nullish(row.email_contact),
      facebook_url: nullish(row.facebook_url),
      haki_number: nullish(row.haki_number),
      haki_status: nullish(row.haki_status),
      instagram_url: nullish(row.instagram_url),
      linkedin_url: nullish(row.linkedin_url),
      nib_number: nullish(row.nib_number),
      pic_name: nullish(row.pic_name),
      profile_id: nullish(row.profile_id),
      profile_updated_at: nullish(row.profile_updated_at),
      profile_user_id: nullish(row.profile_user_id),
      tiktok_url: nullish(row.tiktok_url),
      website_url: nullish(row.website_url),
      whatsapp: nullish(row.whatsapp),
      youtube_url: nullish(row.youtube_url),
    },
    publication: {
      publication_canonical_url: nullish(row.publication_canonical_url),
      publication_first_published_at: nullish(row.publication_first_published_at),
      publication_id: nullish(row.publication_id),
      publication_site_id: nullish(row.publication_site_id),
      publication_slug: nullish(row.publication_slug),
      publication_status: nullish(row.publication_status),
      publication_updated_at: nullish(row.publication_updated_at),
    },
    review: {
      applicant_user_id: nullish(row.applicant_user_id),
      franchise_id: nullish(row.franchise_id),
      review_created_at: nullish(row.review_created_at),
      review_id: nullish(row.review_id),
      review_notes: nullish(row.review_notes),
      review_status: nullish(row.review_status),
      review_updated_at: nullish(row.review_updated_at),
      reviewed_at: nullish(row.reviewed_at),
      reviewed_by_user_id: nullish(row.reviewed_by_user_id),
      trademark_notice: nullish(row.trademark_notice),
      trademark_notice_set_at: nullish(row.trademark_notice_set_at),
      trademark_notice_set_by: nullish(row.trademark_notice_set_by),
    },
  };
}

export async function pendingSnapshotVersion(row) {
  const text = row && typeof row.snapshot_json === "string" && row.snapshot_json.length > 0
    ? row.snapshot_json
    : canonicalProjectionJson(pendingSnapshot(row));
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const PENDING_PROJECTION_COLUMNS_SQL = `r.id AS review_id, r.franchise_id, r.applicant_user_id, r.status AS review_status,
              r.review_notes, r.reviewed_by_user_id, r.reviewed_at,
              r.created_at AS review_created_at, r.updated_at AS review_updated_at,
              r.trademark_notice, r.trademark_notice_set_at, r.trademark_notice_set_by,
              f.brand_name, f.category, f.subcategory, f.label, f.slug, f.status AS franchise_status,
              f.owner_user_id, f.source_site_id, f.source_sheet,
              f.verification_tier, f.franchisor_profile_id, f.updated_at AS franchise_updated_at,
              f.year_established, f.city_origin, f.brand_country, f.outlet_type, f.target_market,
              f.location_requirement, f.min_area_sqm, f.min_staff_count, f.setup_duration_days,
              f.rent_cost_text, f.contract_duration_months, f.fee_license_idr, f.fee_capex_idr,
              f.fee_construction_idr, f.working_capital_idr, f.additional_cost_notes,
              f.total_investment_idr, f.min_investment_idr, f.max_investment_idr,
              f.estimated_bep_months, f.estimated_bep_min_months, f.estimated_bep_max_months,
              f.omzet_monthly_idr, f.omzet_monthly_min_idr, f.omzet_monthly_max_idr,
              f.hpp_percent, f.net_profit_percent,
              f.net_profit_monthly_min_idr, f.net_profit_monthly_max_idr,
              f.royalty_percent, f.royalty_basis, f.royalty_period,
              f.short_desc, f.full_desc, f.support_system, f.phone, f.office_address, f.outlets_location,
              f.logo_url, f.cover_url, f.gallery_urls, f.video_url, f.proposal_url,
              ${structuredLocationsSubquerySql("f")} AS structured_locations,
              p.id AS publication_id, p.slug AS publication_slug, p.publication_status,
              p.site_id AS publication_site_id, p.updated_at AS publication_updated_at,
              p.canonical_url AS publication_canonical_url,
              p.first_published_at AS publication_first_published_at,
              fp.id AS profile_id, fp.user_id AS profile_user_id,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.updated_at ELSE NULL END AS profile_updated_at,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.company_name ELSE NULL END AS company_name,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.pic_name ELSE NULL END AS pic_name,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.email_contact ELSE NULL END AS email_contact,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.country_code ELSE NULL END AS country_code,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.whatsapp ELSE NULL END AS whatsapp,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.website_url ELSE NULL END AS website_url,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.instagram_url ELSE NULL END AS instagram_url,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.facebook_url ELSE NULL END AS facebook_url,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.tiktok_url ELSE NULL END AS tiktok_url,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.youtube_url ELSE NULL END AS youtube_url,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.linkedin_url ELSE NULL END AS linkedin_url,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.nib_number ELSE NULL END AS nib_number,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.haki_status ELSE NULL END AS haki_status,
              CASE WHEN fp.user_id = r.applicant_user_id THEN fp.haki_number ELSE NULL END AS haki_number,
              pkg.id AS package_id, pkg.package_name, pkg.price_idr AS package_price_idr,
              pkg.min_capital_idr AS package_min_capital_idr, pkg.max_capital_idr AS package_max_capital_idr,
              pkg.description AS package_description, pkg.updated_at AS package_updated_at,
              ${unexpectedListingContactExistsSql("f")} AS has_unexpected_contact`;

export async function readPendingReview(db, reviewId, actorId, options = {}) {
  const eligibleOnly = options && options.eligibleOnly === true;
  const eligibleWhere = eligibleOnly
    ? `AND r.status = 'pending'
       AND f.status = 'pending_review'
       AND f.owner_user_id IS NULL
       AND p.id IS NOT NULL
       AND p.publication_status = 'draft'
       AND (f.franchisor_profile_id IS NULL OR (fp.id IS NOT NULL AND fp.user_id = r.applicant_user_id))
       AND NOT ${unexpectedListingContactExistsSql("f")}`
    : "";
  const activePkgSql = activePackageIdSubquerySql("f", "pkg2");
  return db
    .prepare(
      `SELECT ${PENDING_PROJECTION_COLUMNS_SQL},
              ${PENDING_SNAPSHOT_EXPR_SQL} AS snapshot_json
       FROM franchise_submission_reviews r
       JOIN franchises f ON f.id = r.franchise_id
       LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
       LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
       LEFT JOIN franchise_packages pkg ON pkg.id = (${activePkgSql})
       WHERE r.id = ? AND r.applicant_user_id = ? AND f.source_site_id = ?
         ${eligibleWhere}
       LIMIT 1`,
    )
    .bind(SITE_FRANCHISEE_ID, reviewId, actorId, SITE_FRANCHISEE_ID)
    .first();
}

export async function readEligiblePendingReview(db, reviewId, actorId) {
  return readPendingReview(db, reviewId, actorId, { eligibleOnly: true });
}

export function buildListingInput(row) {
  const packagePrice = row.package_price_idr ?? row.min_investment_idr ?? row.total_investment_idr ?? "";
  let whatsappInput = row.whatsapp ?? "";
  let countryCodeInput = row.country_code ?? "";
  if (
    typeof row.whatsapp === "string" && row.whatsapp.trim()
    && typeof row.country_code === "string" && row.country_code.trim()
  ) {
    const resolvedWa = resolvePendingWhatsappPair(row.whatsapp, row.country_code, row.phone);
    if (resolvedWa.ok) {
      const phoneDecision = decideListingPhoneSync(row.phone, resolvedWa, resolvedWa.whatsapp, "pending");
      if (phoneDecision.kind === "unresolved") {
        whatsappInput = "";
      } else {
        whatsappInput = `+${resolvedWa.whatsapp}`;
        countryCodeInput = resolvedWa.country_code;
      }
    } else if (resolvedWa.field === "country_code") {
      countryCodeInput = "";
    } else {
      whatsappInput = "";
    }
  }
  return {
    brand_name: row.brand_name,
    company_name: row.company_name,
    pic_name: row.pic_name,
    category: row.category,
    year_established: row.year_established,
    haki_status: row.haki_status,
    haki_number: row.haki_number ?? "",
    nib_number: row.nib_number ?? "",
    min_capital: row.min_investment_idr ?? row.total_investment_idr ?? row.package_min_capital_idr,
    total_investment_value: row.total_investment_idr ?? "",
    fee_license: row.fee_license_idr ?? "",
    fee_capex: row.fee_capex_idr ?? "",
    fee_construction: row.fee_construction_idr ?? "",
    working_capital_idr: row.working_capital_idr ?? "",
    additional_cost_notes: row.additional_cost_notes ?? "",
    location_requirement: row.location_requirement ?? "",
    min_area_sqm: row.min_area_sqm ?? "",
    min_staff_count: row.min_staff_count ?? "",
    setup_duration_days: row.setup_duration_days ?? "",
    rent_cost: row.rent_cost_text ?? "",
    estimated_bep_months: row.estimated_bep_months ?? "",
    estimated_bep_min_months: row.estimated_bep_min_months ?? "",
    estimated_bep_max_months: row.estimated_bep_max_months ?? "",
    omzet_monthly_idr: row.omzet_monthly_idr ?? "",
    omzet_monthly_min_idr: row.omzet_monthly_min_idr ?? "",
    omzet_monthly_max_idr: row.omzet_monthly_max_idr ?? "",
    net_profit_percent: row.net_profit_percent ?? "",
    net_profit_monthly_min_idr: row.net_profit_monthly_min_idr ?? "",
    net_profit_monthly_max_idr: row.net_profit_monthly_max_idr ?? "",
    royalty_percent: row.royalty_percent ?? "",
    royalty_basis: row.royalty_basis ?? "",
    short_desc: row.short_desc ?? "",
    full_desc: row.full_desc ?? "",
    support_system: row.support_system ?? "",
    logo_url: row.logo_url ?? "",
    cover_url: row.cover_url ?? "",
    gallery_urls: row.gallery_urls ?? "",
    video_url: row.video_url ?? "",
    proposal_url: row.proposal_url ?? "",
    city_origin: row.city_origin ?? "",
    brand_country: row.brand_country ?? "",
    target_market: row.target_market ?? "",
    outlet_type: row.outlet_type ?? "",
    website_url: row.website_url ?? "",
    instagram_url: row.instagram_url ?? "",
    facebook_url: row.facebook_url ?? "",
    tiktok_url: row.tiktok_url ?? "",
    youtube_url: row.youtube_url ?? "",
    linkedin_url: row.linkedin_url ?? "",
    email_contact: row.email_contact ?? "",
    whatsapp: whatsappInput,
    country_code: countryCodeInput,
    stpw_number: undefined,
    pkg_name_1: row.package_name ?? "Paket Standard",
    pkg_price_1: packagePrice,
    pkg_desc_1: row.package_description ?? "",
    declare_authority: true,
    declare_truth: true,
    wording_version: DECLARATION_VERSION,
  };
}

// Compares the exact SQLite-computed grouped JSON snapshot against the single bound
// JSON value captured during readPendingReview, avoiding a growing per-field bind list.
export function pendingSnapshotGuard(row) {
  const activePkgGuardSql = activePackageIdSubquerySql("f_g", "pkg_gcur");
  const guardExpr = pendingSnapshotJsonSql({
    reviewAlias: "r_g",
    franchiseAlias: "f_g",
    publicationAlias: "p_g",
    profileAlias: "fp_g",
    packageAlias: "pkg_g",
  });
  const snapshotJson = typeof row.snapshot_json === "string" && row.snapshot_json.length > 0
    ? row.snapshot_json
    : JSON.stringify(pendingSnapshot(row));
  const sql = `EXISTS (
    SELECT 1
    FROM franchise_submission_reviews r_g
    JOIN franchises f_g ON f_g.id = r_g.franchise_id
    LEFT JOIN franchise_site_publications p_g ON p_g.franchise_id = f_g.id AND p_g.site_id = ?
    LEFT JOIN franchisor_profiles fp_g ON fp_g.id = f_g.franchisor_profile_id
    LEFT JOIN franchise_packages pkg_g ON pkg_g.id = (${activePkgGuardSql})
    WHERE r_g.id = ?
      AND r_g.applicant_user_id = ?
      AND r_g.status = 'pending'
      AND f_g.source_site_id = ?
      AND f_g.status = 'pending_review'
      AND f_g.owner_user_id IS NULL
      AND p_g.id IS NOT NULL
      AND p_g.publication_status = 'draft'
      AND (f_g.franchisor_profile_id IS NULL OR (fp_g.id IS NOT NULL AND fp_g.user_id = r_g.applicant_user_id))
      AND NOT ${unexpectedListingContactExistsSql("f_g")}
      AND (${guardExpr}) = ?
  )`;
  const params = [
    SITE_FRANCHISEE_ID,
    row.review_id,
    row.applicant_user_id,
    SITE_FRANCHISEE_ID,
    snapshotJson,
  ];
  return { sql, params };
}

function parseStructuredLocations(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
}

export async function pendingDeclarationSummary(row, version) {
  if (!row) return null;
  if (Number(row.has_unexpected_contact || 0) === 1) return null;
  if (row.franchisor_profile_id && (!row.profile_id || row.profile_user_id !== row.applicant_user_id)) {
    return null;
  }
  let missingFields = [];
  try {
    validateBrandSubmission(buildListingInput(row));
  } catch (error) {
    if (isTypedFormError(error)) {
      const fields = error.fieldErrors && typeof error.fieldErrors === "object" ? Object.keys(error.fieldErrors) : [];
      missingFields = fields.length ? fields : (error.field ? [error.field] : []);
    } else {
      missingFields = ["data"];
    }
  }
  const locations = parseStructuredLocations(row.structured_locations);
  const contact = {
    ...Object.fromEntries(LISTING_CONTACT_KEYS.map((col) => [col, row[col] ?? null])),
    country_code: row.country_code ?? null,
    phone: row.phone ?? null,
    office_address: row.office_address ?? null,
  };
  return {
    review_id: row.review_id,
    franchise_id: row.franchise_id,
    brand_name: row.brand_name,
    version,
    missing_fields: missingFields,
    missing_field_labels: missingFields.map(fieldLabelId),
    contact,
    investment: {
      min_investment_idr: row.min_investment_idr ?? null,
      max_investment_idr: row.max_investment_idr ?? null,
      total_investment_idr: row.total_investment_idr ?? null,
      min_capital: row.min_investment_idr ?? row.total_investment_idr ?? null,
      fee_license_idr: row.fee_license_idr ?? null,
      fee_capex_idr: row.fee_capex_idr ?? null,
      fee_construction_idr: row.fee_construction_idr ?? null,
      working_capital_idr: row.working_capital_idr ?? null,
      estimated_bep_months: row.estimated_bep_months ?? null,
      estimated_bep_min_months: row.estimated_bep_min_months ?? null,
      estimated_bep_max_months: row.estimated_bep_max_months ?? null,
      omzet_monthly_idr: row.omzet_monthly_idr ?? null,
      omzet_monthly_min_idr: row.omzet_monthly_min_idr ?? null,
      omzet_monthly_max_idr: row.omzet_monthly_max_idr ?? null,
      net_profit_percent: row.net_profit_percent ?? null,
      net_profit_monthly_min_idr: row.net_profit_monthly_min_idr ?? null,
      net_profit_monthly_max_idr: row.net_profit_monthly_max_idr ?? null,
      hpp_percent: row.hpp_percent ?? null,
      royalty_percent: row.royalty_percent ?? null,
      royalty_basis: row.royalty_basis ?? null,
      royalty_period: row.royalty_period ?? null,
    },
    descriptions: {
      short_desc: row.short_desc ?? null,
      full_desc: row.full_desc ?? null,
      support_system: row.support_system ?? null,
      location_requirement: row.location_requirement ?? null,
      additional_cost_notes: row.additional_cost_notes ?? null,
      outlet_type: row.outlet_type ?? null,
      city_origin: row.city_origin ?? null,
      brand_country: row.brand_country ?? null,
      target_market: row.target_market ?? null,
      year_established: row.year_established ?? null,
      min_area_sqm: row.min_area_sqm ?? null,
      min_staff_count: row.min_staff_count ?? null,
      setup_duration_days: row.setup_duration_days ?? null,
      rent_cost_text: row.rent_cost_text ?? null,
      contract_duration_months: row.contract_duration_months ?? null,
      outlets_location: row.outlets_location ?? null,
    },
    media: {
      logo_url: row.logo_url ?? null,
      cover_url: row.cover_url ?? null,
      gallery_urls: row.gallery_urls ?? null,
      video_url: row.video_url ?? null,
      proposal_url: row.proposal_url ?? null,
    },
    package: {
      package_id: row.package_id ?? null,
      package_name: row.package_name ?? null,
      price_idr: row.package_price_idr ?? null,
      min_capital_idr: row.package_min_capital_idr ?? null,
      max_capital_idr: row.package_max_capital_idr ?? null,
      description: row.package_description ?? null,
    },
    locations,
  };
}
