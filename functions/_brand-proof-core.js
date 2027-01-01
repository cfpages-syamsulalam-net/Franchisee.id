// Part 2b core domain logic (F01, F02, F05, F06, F07, F08, F09, F10, F12, F13).
// ZERO ASN.1/CMS/X.509/CRL/PDF parsing or letter generation here — all document
// verification and letter creation run inside the isolated pyHanko GitHub Actions
// verifier (`.github/scripts/brand_proof_verifier.py`).
// Uses native Web Crypto (`crypto.subtle.digest`) for all SHA-256 digests.

import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import { adminActorPredicate, commitGuardStatements, decisionToken, guardedAuditStatement, isEffectiveAdminGrant } from "./_review-guards.js";
import { PUBLIC_LISTING_PREDICATE } from "../src/lib/public-predicate.mjs";
import { LETTER_PROFILE, isQualifiedPolicyRow, policyVersions, qualifiedVersionsSql } from "../src/lib/brand-proof-versions.mjs";
import { UPLOAD_LIMITS, megabytes } from "./_upload-limits.js";

export const BRAND_PROOF_SITE_ID = SITE_FRANCHISEE_ID;
// The one evidence mode: a mark holder's name compared with the name on a certified personal signature.
export const EVIDENCE_MODE = "personal_name_match_v1";
export const LINKAGE_METHOD = "certified_name_match";
export { LETTER_PROFILE };
export const EVIDENCE_COVERAGE = "ENTIRE_SIGNED_REVISION_WITH_DSS";

// Official DJKI register search destination (never scraped; manual verification per O3).
export const DJKI_REGISTER_SEARCH_BASE = "https://pdki-indonesia.dgip.go.id/search";

// Free-plan hard budget constants (Architecture table, findings-1.md / findings-3.md).
export const BUDGET = Object.freeze({
  STARTS_PER_ACCOUNT_DAY: 2,
  STARTS_GLOBAL_DAY: 20,
  REQUESTS_GLOBAL_DAY: 1000, // every proof request, refused ones included
  REQUESTS_RESERVE_DAY: 100, // of those, kept back from intake for scheduled maintenance and signed-in cancellation
  REQUESTS_MAINT_FLOOR_DAY: 60, // of the reserve, for scheduled cleanup (maintenance_tick) alone, 48 a day
  D1_READS_DAY: 100000,
  D1_WRITES_DAY: 5000,
  R2_BYTES_NEW_DAY: 200 * 1024 * 1024, // 200 MiB
  R2_BYTES_HARD_CAP: 512 * 1024 * 1024, // 512 MiB
  MAX_FILE_BYTES: UPLOAD_LIMITS.certificate,
  MAX_PAIR_BYTES: 2 * UPLOAD_LIMITS.certificate,
  MAX_CONCURRENT_JOBS: 1, // single scheduled worker at a time
  RETENTION_FILE_HOURS: 24,
  RETENTION_SUMMARY_DAYS: 30,
  UPLOAD_WINDOW_HOURS: 24,
  LEASE_SECONDS: 120,
  RESERVE_CLEANUP_WRITES: 500, // D1 writes only maintenance may use
  RESERVE_MAINT_READS: 5000, // D1 reads only maintenance may use
  RESERVE_CANCEL_WRITES: 100, // D1 writes kept from intake for signed-in cancellation
  RESERVE_CANCEL_READS: 500,
  CLEANUP_PAGE_LIMIT: 6, // keeps R2 deletes + batched DB updates well under Pages 20-subrequest target
  EXPIRY_PAGE_LIMIT: 10,
  TIMEOUT_PAGE_LIMIT: 10,
  PUT_STUCK_SECONDS: 300, // legacy diagnostic threshold
  PUT_LIFECYCLE_HOURS: 24, // confirmed storage abort/lifecycle bound for unsettled put_in_flight recovery (F12)
  INFRA_MAX_RETRIES: 3, // bounded infrastructure retries before unverified refusal (F01)
  INFRA_RETRY_BACKOFF_SECONDS: 900, // 15 minutes backoff on transient parser failure
  MAINT_MAX_D1_CALLS: 12,
  MAINT_MAX_R2_CALLS: 6,
  MAINT_MAX_TOTAL_CALLS: 18,
});

export const INFRA_REASON_CODES = new Set([
  "timeout",
  "verifier_subprocess_failed",
  "verifier_output_too_large",
  "verifier_error",
  "verifier_rlimit_failed",
  "verifier_malformed_output",
  "unknown_verifier_op",
  "verifier_trust_config_invalid",
  "brand_reader_unavailable",
]);

// Failures that only put a certificate check off to a later run: no retry is charged, and the revision's own hard end
// still closes it. A picture reader that is busy, over its limit or unreachable is not the applicant's failure.
export const DEFER_REASON_CODES = new Set(["brand_reader_unavailable"]);

export const WITHDRAWAL_REASON_CODES = Object.freeze([
  "mark_cancelled_or_transferred",
  "forged_or_invalid_evidence",
  "authorization_revoked",
  "policy_compromised",
  "dispute_pending",
  "admin_error",
]);

const messageFor = (message, codes) => codes.trim().split(/\s+/).map((code) => [code, message]);
export const REASON_USER_MESSAGES = Object.freeze(Object.fromEntries([
  ...messageFor("Pemeriksaan nama pemegang merek belum dibuka.", "disabled"),
  ...messageFor("Pemeriksaan ini hanya tersedia untuk merek atas nama perorangan.", "djki_organization_holder"),
  ...messageFor("Merek dengan beberapa pemegang belum dapat diperiksa.", "djki_multiple_holders"),
  ...messageFor("Kami belum dapat memastikan apakah merek ini atas nama perorangan.",
    "djki_holder_type_unknown djki_holder_ambiguous djki_holder_name_invalid djki_missing_holder"),
  ...messageFor("Nama penanda tangan berbeda dari nama pada sertifikat merek.", "letter_holder_name_mismatch"),
  ...messageFor("Isi surat berubah. Unduh dan tanda tangani surat baru.",
    `letter_base_modified letter_postsign_modified letter_xref_invalid letter_xref_conflict letter_xref_duplicate
     letter_revision_profile letter_unsigned_revision letter_unaccounted_content letter_parser_disagreement
     letter_annotation_forbidden letter_widget_invalid letter_stamp_overlap letter_resource_invalid
     letter_multiple_signatures letter_unsigned_gap letter_signed_revision_incomplete`),
  ...messageFor("Tanda tangan belum dapat diperiksa. Gunakan akun pribadi VIDA.",
    `cms_algorithm_mismatch cms_ambiguous_signer cms_bad_content_type cms_digest_mismatch cms_duplicate_signed_attr
     cms_invalid_signature cms_malformed cms_missing_required_attr cms_missing_signed_attrs cms_missing_signer_cert
     cms_multiple_signers cms_not_signed_data cms_spare_certificate cms_unsupported_digest cms_unsupported_key_type
     letter_personal_profile_required letter_policy_unsupported letter_untrusted_issuer letter_chain_invalid
     letter_pdf_profile letter_appearance_unsupported letter_appearance_bounds letter_signature_profile
     letter_stamp_profile letter_signed_attrs_unsupported letter_weak_hash letter_missing_key_usage
     letter_invalid_key_usage letter_invalid_extended_usage letter_cert_extension_unsupported
     letter_signer_name_invalid letter_signing_area_occupied pdf_bad_byterange pdf_contents_bad_der
     pdf_contents_bad_hex pdf_contents_bad_padding pdf_contents_gap_mismatch`),
  ...messageFor("Tanda tangan belum dapat dipastikan. Tanda tangani surat baru.",
    `letter_revocation_missing letter_revocation_unknown letter_revocation_conflict
     letter_revocation_time_invalid letter_cert_revoked letter_cert_expired letter_cert_not_yet_valid
     letter_ocsp_invalid letter_ocsp_responder_invalid letter_ocsp_target_invalid letter_crl_invalid
     letter_crl_issuer_invalid letter_dss_missing letter_dss_invalid letter_dss_catalog_invalid
     letter_dss_evidence_invalid letter_dss_limit letter_timestamp_missing letter_timestamp_invalid
     letter_timestamp_profile letter_timestamp_usage_invalid letter_timestamp_time_invalid
     letter_timestamp_imprint_mismatch letter_unverified`),
  ...messageFor("Masa perlindungan merek pada sertifikat sudah berakhir.", "trademark_expired"),
  ...messageFor("Masa perlindungan merek pada sertifikat belum dimulai.", "trademark_not_yet_active"),
  ...messageFor("Waktu unggah sudah habis. Mulai lagi.", "letter_expired timeout"),
  ...messageFor("Batas harian pemeriksaan bukti merek tercapai. Silakan coba lagi besok.", "quota_exceeded"),
  ...messageFor("Pemeriksaan tertunda. Kami akan mencoba lagi.",
    `verifier_error verifier_subprocess_failed verifier_output_too_large verifier_rlimit_failed
     verifier_malformed_output verifier_trust_config_invalid unknown_verifier_op brand_reader_unavailable`),
  ...messageFor("Pemeriksaan belum berhasil. Silakan mulai lagi nanti.", "infra_retry_exhausted base_letter_unrecoverable"),
  ...messageFor("Tanda tangan digital tidak ditemukan. Unggah file asli tanpa mengompres atau menggabungkannya.",
    "pdf_unsigned pdf_sig_incomplete"),
  ...messageFor("File sudah diubah atau disimpan ulang setelah ditandatangani. Unggah file asli.",
    "pdf_incremental_update pdf_multiple_signatures"),
  ...messageFor(`Ukuran file melebihi batas ${megabytes(UPLOAD_LIMITS.certificate)} MB.`, "pdf_too_large"),
  ...messageFor("File PDF kosong.", "pdf_empty"),
  ...messageFor("File yang diunggah bukan PDF yang valid.", "pdf_bad_magic pdf_invalid_type"),
  ...messageFor("File PDF belum dapat diperiksa. Unggah file asli tanpa diubah.",
    `pdf_malformed pdf_duplicate_object pdf_too_deep pdf_too_many_objects pdf_decoded_limit_exceeded
     pdf_unsupported_filter pdf_unsupported_font pdf_ambiguous_transform pdf_hidden_text pdf_clipped_text
     pdf_overlapping_text pdf_forbidden_encrypt pdf_forbidden_javascript pdf_forbidden_js pdf_forbidden_openaction
     pdf_forbidden_aa pdf_forbidden_launch pdf_forbidden_uri pdf_forbidden_gotor pdf_forbidden_submitform
     pdf_forbidden_importdata pdf_forbidden_embeddedfiles pdf_forbidden_filespec pdf_forbidden_richmedia
     pdf_forbidden_xfa`),
  ...messageFor("Tanda tangan pada sertifikat belum dapat dikenali. Unggah sertifikat merek asli dari DJKI.",
    "djki_signer_not_pinned djki_unsupported_profile certificate_invalid unverified"),
  ...messageFor("Format sertifikat ini belum dapat diperiksa.",
    `djki_unknown_heading djki_unsupported_version djki_unexpected_page_count djki_ambiguous_field djki_invalid_class
     djki_invalid_dates djki_missing_brand djki_missing_goods djki_picture_ambiguous djki_picture_unreadable
     invalid_date`),
  ...messageFor("Merek berupa gambar atau logo belum dapat diperiksa.", "djki_figurative_mark"),
  ...messageFor("Nomor permohonan merek belum merupakan sertifikat terdaftar.", "djki_pending_application"),
  ...messageFor("Kelas atau barang/jasa pada sertifikat tidak cocok dengan usaha pada penawaran.", "class_activity_mismatch"),
  ...messageFor("Nama merek pada gambar sertifikat tidak terbaca sama dengan nama merek pada penawaran.",
    "brand_name_mismatch"),
  ...messageFor("Nomor registrasi atau kelas pada sertifikat berbeda dengan yang Anda isi.",
    "claimed_registration_mismatch claimed_class_mismatch"),
  ...messageFor("Nomor registrasi pada sertifikat berbeda dengan nomor yang tercatat pada penawaran.", "declaration_conflict"),
  ...messageFor("Surat ini tidak dapat dibuat. Mulai lagi.",
    "letter_content_overflow letter_unsupported_char letter_template_unsupported letter_base_missing grant_type_unsupported"),
  ...messageFor("Nomor registrasi ini sedang ditahan. Hubungi kami lewat halaman kontak.", "registration_blocked"),
  ...messageFor("Data penawaran berubah selama pemeriksaan. Mulai lagi.", "stale_snapshot"),
  ...messageFor("Waktu pemeriksaan habis. Mulai lagi dan segera unggah surat baru setelah ditandatangani.",
    "return_window_closed letter_revocation_stale"),
]));

export const ALLOWED_UNVERIFIED_REASONS = new Set(Object.keys(REASON_USER_MESSAGES));

// Exact 1:1 reviewed (category, subcategory) -> Nice class + exact service phrases.
export const REVIEWED_CLASS_ACTIVITY_MAP = Object.freeze([
  { category: "makanan & minuman", subcategory: "restoran", niceClass: "43", phrases: ["restoran", "jasa penyediaan makanan"] },
  { category: "makanan & minuman", subcategory: "kafe", niceClass: "43", phrases: ["kafe", "kedai kopi", "jasa penyediaan makanan dan minuman"] },
  { category: "makanan & minuman", subcategory: "cafe", niceClass: "43", phrases: ["kafe", "cafe", "kedai kopi", "jasa penyediaan makanan dan minuman"] },
  { category: "makanan & minuman", subcategory: "minuman", niceClass: "43", phrases: ["kedai kopi", "kedai minuman", "jasa penyediaan minuman", "penyediaan makanan dan minuman"] },
  { category: "makanan & minuman", subcategory: "kopi", niceClass: "43", phrases: ["kedai kopi", "warung kopi", "kafe", "jasa penyediaan kopi", "jasa penyediaan minuman kopi", "penyediaan makanan dan minuman"] },
  { category: "makanan & minuman", subcategory: "katering", niceClass: "43", phrases: ["katering", "jasa boga"] },
  { category: "makanan & minuman", subcategory: "warung makan", niceClass: "43", phrases: ["warung makan", "restoran", "jasa penyediaan makanan"] },
  { category: "makanan & minuman", subcategory: "roti & kue", niceClass: "30", phrases: ["roti", "kue", "bakery"] },
  { category: "makanan & minuman", subcategory: "makanan ringan", niceClass: "30", phrases: ["makanan ringan", "camilan", "snack"] },
  { category: "pendidikan & kursus", subcategory: "kursus bahasa", niceClass: "41", phrases: ["kursus bahasa", "pengajaran bahasa", "pendidikan bahasa"] },
  { category: "pendidikan & kursus", subcategory: "bimbingan belajar", niceClass: "41", phrases: ["bimbingan belajar", "jasa bimbingan belajar"] },
  { category: "pendidikan & kursus", subcategory: "pelatihan", niceClass: "41", phrases: ["pelatihan kerja", "pelatihan bisnis", "jasa pelatihan"] },
  { category: "kesehatan & kecantikan", subcategory: "salon", niceClass: "44", phrases: ["salon kecantikan", "perawatan rambut", "jasa salon"] },
  { category: "kesehatan & kecantikan", subcategory: "barbershop", niceClass: "44", phrases: ["barbershop", "cukur rambut", "pangkas rambut"] },
  { category: "kesehatan & kecantikan", subcategory: "spa", niceClass: "44", phrases: ["jasa spa", "perawatan spa", "spa"] },
  { category: "kesehatan & kecantikan", subcategory: "klinik", niceClass: "44", phrases: ["klinik kesehatan", "layanan kesehatan", "klinik"] },
  { category: "retail & minimarket", subcategory: "minimarket", niceClass: "35", phrases: ["minimarket", "toko swalayan", "jasa penjualan eceran barang kebutuhan sehari-hari"] },
  { category: "retail & minimarket", subcategory: "toko sembako", niceClass: "35", phrases: ["toko sembako", "penjualan eceran sembako", "bahan pangan pokok"] },
  { category: "jasa & layanan", subcategory: "laundry", niceClass: "37", phrases: ["laundry", "pencucian pakaian", "binatu"] },
  { category: "jasa & layanan", subcategory: "cuci mobil", niceClass: "37", phrases: ["cuci mobil", "pencucian kendaraan", "perawatan kendaraan"] },
  { category: "jasa & layanan", subcategory: "cleaning", niceClass: "37", phrases: ["jasa kebersihan", "pembersihan bangunan", "cleaning service"] },
  { category: "ekspedisi & logistik", subcategory: "kurir", niceClass: "39", phrases: ["jasa kurir", "pengiriman paket", "kurir"] },
  { category: "ekspedisi & logistik", subcategory: "logistik", niceClass: "39", phrases: ["jasa logistik", "jasa kargo", "pengangkutan barang"] },
]);

export function normalizeName(value) {
  return String(value ?? "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

export function isRealIsoDate(value) {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function computeEffectiveEndAtIso(protectionEnd, permissionEnd = null) {
  const candidates = [protectionEnd, permissionEnd].filter((v) => v !== null && v !== undefined && String(v).trim() !== "");
  if (!candidates.length) return null;
  for (const c of candidates) {
    if (!isRealIsoDate(String(c).trim())) return null;
  }
  const earliest = candidates.map((c) => String(c).trim()).sort()[0];
  const [y, m, day] = earliest.split("-").map(Number);
  // Inclusive Jakarta calendar day -> exclusive next midnight in UTC+7.
  const exclusiveMs = Date.UTC(y, m - 1, day + 1) - 7 * 3600 * 1000;
  return new Date(exclusiveMs).toISOString().replace("T", " ").slice(0, 19);
}

// Closed grammar (F05): the WHOLE goods/services text must be a list of reviewed phrases of one Nice class,
// each optionally prefixed "jasa ", joined by "," ";" "dan" or "serta", and at least one must belong to the
// listing's own (category, subcategory) rule. Exclusions, negations and unknown wording therefore never match.
const SERVICE_SEPARATOR = /^(?:\s*[,;]\s*(?:(?:dan|serta)\s+)?|\s+(?:dan|serta)\s+)/;

function describesOnlyReviewedServices(goods, rule) {
  const text = String(goods ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim().replace(/\s*\.$/, "");
  if (!text || text.length > 2000) return false;
  const vocabulary = [...new Set(REVIEWED_CLASS_ACTIVITY_MAP
    .filter((r) => r.niceClass === rule.niceClass)
    .flatMap((r) => r.phrases))];
  const failed = new Set();
  const parse = (start, matched) => {
    if (failed.has(`${start}:${matched}`)) return false;
    for (const prefix of ["", "jasa "]) {
      if (!text.startsWith(prefix, start)) continue;
      for (const phrase of vocabulary) {
        if (!text.startsWith(phrase, start + prefix.length)) continue;
        const end = start + prefix.length + phrase.length;
        const found = matched || rule.phrases.includes(phrase) || rule.phrases.includes(prefix + phrase);
        if (end === text.length) {
          if (found) return true;
          continue;
        }
        const separator = SERVICE_SEPARATOR.exec(text.slice(end));
        if (separator && parse(end + separator[0].length, found)) return true;
      }
    }
    failed.add(`${start}:${matched}`);
    return false;
  };
  return parse(0, false);
}

export function matchListingToCertificateFields(listing, certFields, claimed = {}, options = {}) {
  const failures = [];
  if (!listing || !certFields) return { ok: false, reason: "invalid_matching_input", failures: ["invalid_matching_input"] };

  const claimedReg = String(claimed.registrationNumber ?? "").trim();
  const claimedClass = String(claimed.trademarkClass ?? "").trim();
  if (!claimedReg) failures.push("claimed_registration_missing");
  else if (claimedReg.toUpperCase() !== certFields.registrationCanonical) failures.push("claimed_registration_mismatch");
  else if (claimedReg !== certFields.registrationNumber) failures.push("claimed_registration_format_mismatch");

  if (!claimedClass || !/^\d{1,2}$/.test(claimedClass)) failures.push("claimed_class_missing");
  else {
    const clsNum = Number(claimedClass);
    if (clsNum < 1 || clsNum > 45 || claimedClass.padStart(2, "0") !== certFields.trademarkClass) {
      failures.push("claimed_class_mismatch");
    }
  }

  if (options.purpose !== "takedown") {
    const declaredHaki = String(listing.declared_haki_number ?? "").trim();
    if (declaredHaki && declaredHaki.toUpperCase() !== certFields.registrationCanonical) {
      failures.push("declaration_conflict");
    }
  }

  const listingBrandNorm = normalizeName(listing.brand_name);
  const certBrandNorm = normalizeName(certFields.brandName);
  if (!listingBrandNorm || !certBrandNorm || listingBrandNorm !== certBrandNorm) {
    failures.push("brand_name_mismatch");
  }

  const catNorm = String(listing.category ?? "").trim().toLowerCase();
  const subNorm = String(listing.subcategory ?? "").trim().toLowerCase();

  const matchingRule = REVIEWED_CLASS_ACTIVITY_MAP.find(
    (rule) => rule.category === catNorm && rule.subcategory === subNorm && rule.niceClass === certFields.trademarkClass,
  );
  if (!matchingRule || !describesOnlyReviewedServices(certFields.goodsServices, matchingRule)) {
    failures.push("class_activity_mismatch");
  }

  return { ok: failures.length === 0, reason: failures[0] || null, failures };
}

export function buildDjkiLookupInfo(registrationNumber) {
  const reg = String(registrationNumber ?? "").trim();
  if (!/^IDM\d{6,12}$/i.test(reg)) return null;
  return {
    registration_number: reg,
    url: `${DJKI_REGISTER_SEARCH_BASE}?type=trademark&keyword=${encodeURIComponent(reg)}`,
    mode: "search_and_copy",
    note: "Buka halaman pencarian resmi DJKI, lalu tempel atau cari nomor registrasi persis termasuk angka nol di depan.",
  };
}

export function utcDayString(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10);
}

export function jakartaTodayString(now = new Date()) {
  const ms = (now instanceof Date ? now.getTime() : Number(now)) + 7 * 3600 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

// Single remaining-call budget tracker shared across bounded maintenance work (F13).
export function createCallBudget({
  maxD1 = BUDGET.MAINT_MAX_D1_CALLS,
  maxR2 = BUDGET.MAINT_MAX_R2_CALLS,
  maxTotal = BUDGET.MAINT_MAX_TOTAL_CALLS,
} = {}) {
  let d1Used = 0;
  let r2Used = 0;
  return {
    canD1(n = 1) { return (d1Used + n) <= maxD1 && (d1Used + r2Used + n) <= maxTotal; },
    canR2(n = 1) { return (r2Used + n) <= maxR2 && (d1Used + r2Used + n) <= maxTotal; },
    useD1(n = 1) { d1Used += n; },
    useR2(n = 1) { r2Used += n; },
    remainingR2() { return Math.max(0, Math.min(maxR2 - r2Used, maxTotal - d1Used - r2Used)); },
    stats() { return { d1Used, r2Used, totalUsed: d1Used + r2Used, maxD1, maxR2, maxTotal }; },
  };
}

// Keyed SQL policy qualification guard reused in EVERY winning transition (F03/F07/F09).
export function qualifiedPolicyGuardSql(controlAlias = "c", policyVersion = "?") {
  return `EXISTS (
    SELECT 1 FROM brand_proof_policies bpp
    WHERE bpp.policy_version = ${controlAlias}.active_policy_version
      AND bpp.policy_version = ${policyVersion}
      AND bpp.enabled = 1
      AND bpp.suspended_at IS NULL
      AND ${qualifiedVersionsSql("bpp")}
      AND (bpp.is_test_policy = 0 OR ? = 1)
      AND instr(${controlAlias}.suspended_policy_versions_json, '"' || bpp.policy_version || '"') = 0
  )`;
}

// An unrevoked block stops an account even while users.status still says active (F03). Every transaction that
// attaches evidence or makes something public carries this; bind the acting account's user id.
export const ACCOUNT_NOT_BLOCKED_SQL = "NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.user_id = ? AND ub.revoked_at IS NULL)";

// ── Worker result contract (F07) ──
// One operation per piece of work: derived from the evidence and policy under decision, so a renewed lease
// offers the same id and a lost reply can be reconciled. A policy this code does not know has no operation: null,
// which equals no id a caller sends.
export async function leaseOperationId(proof) {
  const versions = policyVersions(proof.policy_version);
  if (!versions) return null;
  const letter = proof.state === "letter_check";
  const digest = await sha256HexAsync(JSON.stringify([
    "bp-op-v2", EVIDENCE_MODE, versions.receipt_version, proof.state, proof.id, proof.certificate_sha256,
    letter ? proof.base_pdf_sha256 : null, letter ? proof.signed_letter_sha256 : null,
    letter ? proof.statement_digest : null,
    proof.policy_version, Number(proof.activation_version), Number(proof.material_generation),
  ]));
  return `op_${digest.slice(0, 32)}`;
}

// The listing as it is now, digested the way it was when the revision started.
export async function currentSnapshotDigest(db, proof) {
  const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
  if (!listing) return null;
  return canonicalSnapshotDigest({
    ...listing,
    policy_version: proof.policy_version,
    activation_version: Number(proof.activation_version),
    purpose: proof.purpose,
  });
}

const isText = (max) => (v) => typeof v === "string" && v.length > 0 && v.length <= max;
const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isOneOf = (...values) => (v) => values.includes(v);
// A real UTC instant written as YYYY-MM-DDTHH:MM:SSZ; the round trip refuses 30 February and hour 24.
const isUtcInstant = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v)
  && !Number.isNaN(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v.replace("Z", ".000Z");
const DJKI_FIELD_SPEC = Object.freeze({
  registration_number: isText(40),
  registration_canonical: isText(40),
  brand_name: isText(200),
  trademark_class: (v) => typeof v === "string" && /^\d{2}$/.test(v),
  goods_services: isText(2000),
  holder_display_name: isText(300),
  protection_start: isRealIsoDate,
  protection_end: isRealIsoDate,
});
const DJKI_FIELD_EXTRAS = Object.freeze({ jurisdiction: (v) => v === "ID", mark_type: isText(40), effective_end_at: isText(40) });
const RESULT_SPECS = Object.freeze({
  certificate_check: {
    certificate_sha256: isHex64,
    fields: (v) => matchesSpec(v, DJKI_FIELD_SPEC, DJKI_FIELD_EXTRAS)
      && v.registration_canonical === v.registration_number.toUpperCase(),
    challenge_hash: isHex64,
    base_file_id: isText(80),
    base_pdf_sha256: isHex64,
    statement_digest: isHex64,
    signer_fingerprint_sha256: isHex64,
    digest_alg: isOneOf("sha1", "sha256", "sha384", "sha512"),
    holder_kind: isOneOf("individual", "unknown"),
  },
  letter_check: {
    evidence_mode: isOneOf(EVIDENCE_MODE),
    letter_profile: isOneOf(LETTER_PROFILE),
    linkage_method: isOneOf(LINKAGE_METHOD),
    holder_kind: isOneOf("individual"),
    name_match: (v) => v === true,
    coverage: isOneOf(EVIDENCE_COVERAGE),
    snapshot_digest: isHex64,
    certificate_sha256: isHex64,
    base_pdf_sha256: isHex64,
    signed_letter_sha256: isHex64,
    statement_digest: isHex64,
    challenge_hash: isHex64,
    signer_fingerprint: isHex64,
    hash_alg: isOneOf("sha256"),
    evidence_valid_until: isUtcInstant,
    timestamp_status: isOneOf("present_untrusted_time"),
  },
});
const RESULT_ENVELOPE = Object.freeze(["action", "proof_id", "lease_token", "stage", "ok", "operation_id"]);

function matchesSpec(value, required, optional = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(required).every(([key, valid]) => valid(value[key]))
    && Object.keys(value).every((key) => Object.hasOwn(required, key)
      || (Object.hasOwn(optional, key) && (value[key] === null || optional[key](value[key]))));
}

// The only accepted shapes. Unknown, missing or wrongly typed members refuse the whole result.
export function isValidLeaseResult(body) {
  if (!body || !isText(80)(body.proof_id) || !isText(80)(body.lease_token) || !isText(80)(body.operation_id)) return false;
  const spec = Object.hasOwn(RESULT_SPECS, body.stage) ? RESULT_SPECS[body.stage] : null;
  if (!spec || typeof body.ok !== "boolean") return false;
  const rest = Object.fromEntries(Object.entries(body).filter(([key]) => !RESULT_ENVELOPE.includes(key)));
  if (!body.ok) return matchesSpec(rest, { reason_code: isText(80) });
  return matchesSpec(rest, spec, body.stage === "certificate_check" ? { signing_time_untrusted: isText(64) } : {});
}

// The verifier's receipt: the certificate facts, statement and challenge behind one base letter. The verifier
// sends it with the letter upload; issuance and decision must present the same facts (F07).
const RECEIPT_FIELDS = Object.freeze([
  "registration_number", "registration_canonical", "brand_name", "trademark_class",
  "goods_services", "holder_display_name", "protection_start", "protection_end",
]);

export async function certificateReceipt({ certificate_sha256, base_pdf_sha256, statement_digest, challenge_hash, fields, policy_version, holder_kind }) {
  const versions = policyVersions(policy_version);
  // No receipt for a policy this code does not know: null matches no stored or sent receipt.
  if (!versions) return null;
  return sha256HexAsync(JSON.stringify([
    versions.receipt_version, EVIDENCE_MODE, policy_version ?? null, versions.template_version,
    versions.wording_version, versions.field_map_version,
    certificate_sha256, base_pdf_sha256, statement_digest, challenge_hash,
    ...RECEIPT_FIELDS.map((name) => fields?.[name] ?? null),
    holder_kind ?? null,
  ]));
}

// The canonical registration of a proof. A name match keeps it apart from registration_canonical, whose unique
// index reserves a registration for one publication.
export function canonicalRegistration(proof) {
  return (proof?.evidence_mode === EVIDENCE_MODE ? proof.name_match_registration : proof?.registration_canonical) ?? null;
}

// The one mapping from verifier field names to the matcher's and the grant's names.
function toCertFields(fields) {
  return {
    jurisdiction: "ID",
    registrationNumber: fields.registration_number,
    registrationCanonical: fields.registration_canonical,
    brandName: fields.brand_name,
    trademarkClass: fields.trademark_class,
    goodsServices: fields.goods_services,
    holderDisplayName: fields.holder_display_name,
    protectionStart: fields.protection_start,
    protectionEnd: fields.protection_end,
  };
}

function storedFields(proof) {
  return {
    registration_number: proof.registration_number,
    registration_canonical: canonicalRegistration(proof),
    brand_name: proof.cert_brand_name,
    trademark_class: proof.cert_class,
    goods_services: proof.cert_goods_services,
    holder_display_name: proof.holder_display_name,
    protection_start: proof.protection_start,
    protection_end: proof.protection_end,
  };
}

// The certificate facts must still describe what the applicant claimed and what the listing says.
async function certificateFactsRefusal(db, proof, certFields) {
  const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
  const match = matchListingToCertificateFields(
    listing,
    certFields,
    { registrationNumber: proof.claimed_registration_number, trademarkClass: proof.claimed_class },
    { purpose: proof.purpose },
  );
  return match.ok ? null : { ok: false, status: 409, error: "CERTIFICATE_FACTS_MISMATCH", reason: match.reason };
}

// The facts a decision acts on: the stored ones, only while they still hash to the base letter's receipt.
async function decisionFacts(db, proof) {
  const fields = storedFields(proof);
  const receipt = await certificateReceipt({ ...proof, fields });
  const base = await db
    .prepare(`SELECT 1 AS ok FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter' AND sha256 = ? AND receipt_sha256 = ? LIMIT 1`)
    .bind(proof.id, proof.base_pdf_sha256, receipt)
    .first();
  if (!base) return { refusal: { ok: false, status: 409, error: "CERTIFICATE_RECEIPT_MISMATCH", reason: "stale_snapshot" } };
  const certFields = toCertFields(fields);
  const refusal = await certificateFactsRefusal(db, proof, certFields);
  return refusal ? { refusal } : { certFields, receipt };
}

// Everything the result asserts, independent of which lease delivered it.
export async function leaseResultFingerprint(body) {
  const canonical = (value) => (value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value);
  const { action: _action, lease_token: _leaseToken, ...asserted } = body;
  return sha256HexAsync(JSON.stringify(canonical(asserted)));
}

// Keyed operation-to-rebuild receipt helper (F02/F10): uses idx_site_rebuild_requests_bp_pending
// with exact column equality — ZERO json_extract, ZERO TEMP B-TREE!
export function rebuildReceiptStatement(db, { proofId, operationToken, effect, reason, franchiseId = null, entityType = null, entityId = null }) {
  return db
    .prepare(
      `INSERT OR REPLACE INTO brand_proof_rebuild_receipts (proof_id, operation_token, site_id, rebuild_request_id, effect, created_at)
       SELECT ?, ?, ?, sr.id, ?, CURRENT_TIMESTAMP
       FROM site_rebuild_requests sr
       WHERE sr.site_id = ?
         AND sr.reason = ?
         AND sr.franchise_id IS ?
         AND sr.entity_type IS ?
         AND sr.entity_id IS ?
         AND sr.status IN ('pending', 'failed_retryable')
       LIMIT 1`,
    )
    .bind(proofId, operationToken, BRAND_PROOF_SITE_ID, effect, BRAND_PROOF_SITE_ID, reason, franchiseId, entityType, entityId);
}

// Batched keyed delivery lookup across proof IDs via brand_proof_rebuild_receipts (F02/F10).
// Only the receipt of the proof's CURRENT operation counts; every state change that needs a build stores its
// token on the proof (including trigger invalidations and erasure), so an earlier deployment never confirms.
export async function lookupDeliveryStatusBatch(db, proofIds) {
  const result = new Map();
  const ids = Array.isArray(proofIds) ? [...new Set(proofIds.filter(Boolean))] : [];
  if (!ids.length) return result;
  const ph = ids.map(() => "?").join(", ");
  try {
    const rows = await db
      .prepare(
        `SELECT r.proof_id, r.operation_token AS receipt_op, r.effect,
                bp.state AS proof_state, bp.operation_token AS proof_op,
                sr.status, sr.deployed_at
         FROM brand_proof_rebuild_receipts r
         JOIN brand_proofs bp ON bp.id = r.proof_id
         LEFT JOIN site_rebuild_requests sr ON sr.id = r.rebuild_request_id
         WHERE r.site_id = ? AND r.proof_id IN (${ph})`,
      )
      .bind(BRAND_PROOF_SITE_ID, ...ids)
      .all();
    for (const row of rows.results || []) {
      const current = Boolean(row.proof_op) && row.receipt_op === row.proof_op && (
        row.effect === row.proof_state || (row.proof_state === "withdrawn" && row.effect === "policy_suspended")
      );
      if (current) result.set(row.proof_id, row.status === "deployed" && row.deployed_at ? "confirmed" : "pending");
      else if (!result.has(row.proof_id)) result.set(row.proof_id, "pending");
    }
  } catch {
    // Graceful when table unavailable on pre-0061 schema
  }
  return result;
}

export function addHoursIso(now, hours) {
  const ms = (now instanceof Date ? now.getTime() : Number(now)) + hours * 3600 * 1000;
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

export function addDaysIso(now, days) {
  return addHoursIso(now, days * 24);
}

export function sqlNowIso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString().replace("T", " ").slice(0, 19);
}

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256HexAsync(input) {
  const data = typeof input === "string"
    ? new TextEncoder().encode(input)
    : (input instanceof Uint8Array ? input : new Uint8Array(input));
  const buf = await globalThis.crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(buf));
}

export async function leaseDigestHex(leaseToken) {
  // Digest only; raw lease token never stored.
  return sha256HexAsync(String(leaseToken || ""));
}


export function sanitizeBoundedReasonCode(value, fallback = "unverified") {
  const s = String(value || "").trim().toLowerCase();
  return ALLOWED_UNVERIFIED_REASONS.has(s) ? s : fallback;
}

export async function canonicalSnapshotDigest(input) {
  const canonical = {
    schema: "bp-snapshot-v1",
    site_id: String(input.site_id || BRAND_PROOF_SITE_ID),
    publication_id: String(input.publication_id || ""),
    franchise_id: String(input.franchise_id || ""),
    slug: String(input.slug || ""),
    brand_name: String(input.brand_name || ""),
    category: input.category ?? null,
    subcategory: input.subcategory ?? null,
    status: input.status ?? null,
    owner_user_id: input.owner_user_id ?? null,
    franchisor_profile_id: input.franchisor_profile_id ?? null,
    phone: input.phone ?? null,
    office_address: input.office_address ?? null,
    company_name: input.company_name ?? null,
    pic_name: input.pic_name ?? null,
    email_contact: input.email_contact ?? null,
    whatsapp: input.whatsapp ?? null,
    website_url: input.website_url ?? null,
    instagram_url: input.instagram_url ?? null,
    facebook_url: input.facebook_url ?? null,
    tiktok_url: input.tiktok_url ?? null,
    youtube_url: input.youtube_url ?? null,
    linkedin_url: input.linkedin_url ?? null,
    material_generation: Number(input.material_generation || 1),
    policy_version: String(input.policy_version || ""),
    activation_version: Number(input.activation_version || 0),
    purpose: String(input.purpose || "badge"),
  };
  const sorted = {};
  for (const k of Object.keys(canonical).sort()) sorted[k] = canonical[k];
  return sha256HexAsync(JSON.stringify(sorted));
}

export async function proofVersionToken(row) {
  return (await sha256HexAsync(JSON.stringify({
    id: row.id,
    state: row.state,
    material_generation: Number(row.material_generation || 0),
    activation_version: Number(row.activation_version || 0),
    operation_token: row.operation_token ?? null,
    updated_at: row.updated_at ?? null,
  }))).slice(0, 24);
}

// Strict policy qualification (F01): ONLY actions_pyhanko + exact approved verifier version
// are eligible. `pages`, `actions_fallback`, unknown versions, and test policies are rejected
// in production!
// Shared free-plan headroom is confirmed only by a real UTC instant ('YYYY-MM-DD HH:MM:SS') still ahead.
// the julian-day round trip returns another string for anything else (2099-02-30, hour 24, 'now'), or NULL. One rule for the
// early refusal and for the reservation and attachment transactions (F13). Binds the site id.
export const CAPACITY_CONFIRMED_SQL = `EXISTS (SELECT 1 FROM brand_proof_control cap WHERE cap.control_key = ?
  AND datetime(julianday(cap.capacity_confirmed_until)) = cap.capacity_confirmed_until AND cap.capacity_confirmed_until > datetime('now'))`;

export async function isCapacityConfirmed(db) {
  return Boolean(await db.prepare(`SELECT 1 AS ok WHERE ${CAPACITY_CONFIRMED_SQL}`).bind(BRAND_PROOF_SITE_ID).first());
}

export async function loadActiveProofControl(db, env = {}) {
  const control = await db
    .prepare(
      `SELECT control_key, active_policy_version, activation_version, auto_enabled,
              suspended_policy_versions_json, max_build_refresh_window_hours
       FROM brand_proof_control
       WHERE control_key = ?
       LIMIT 1`,
    )
    .bind(BRAND_PROOF_SITE_ID)
    .first();
  if (!control) {
    return {
      ok: false,
      autoEnabled: false,
      activationVersion: 0,
      policy: null,
      suspendedPolicies: [],
      maxRefreshWindowHours: 24,
      reason: "control_missing",
    };
  }
  let suspendedPolicies = [];
  try {
    const parsed = JSON.parse(control.suspended_policy_versions_json || "[]");
    if (Array.isArray(parsed)) suspendedPolicies = parsed.map(String);
  } catch {
    suspendedPolicies = [];
  }
  let policy = null;
  if (control.active_policy_version) {
    policy = await db
      .prepare(`SELECT * FROM brand_proof_policies WHERE policy_version = ? LIMIT 1`)
      .bind(control.active_policy_version)
      .first();
  }
  const envAutoOn = env.BRAND_PROOF_AUTO_ENABLED === "1" || env.BRAND_PROOF_AUTO_ENABLED === "true";
  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1";
  const isTestPolicyBlocked = Boolean(policy && Number(policy.is_test_policy) === 1 && !allowTestPins);
  let letterProfile = null;
  try {
    letterProfile = JSON.parse(policy?.provider_policy_json || "{}")?.letter_profile ?? null;
  } catch {
    letterProfile = null;
  }
  const routeApproved = Boolean(policy && isQualifiedPolicyRow({ ...policy, letter_profile: letterProfile }));
  const policyActive = Boolean(
    policy
    && Number(policy.enabled) === 1
    && !policy.suspended_at
    && !isTestPolicyBlocked
    && !suspendedPolicies.includes(policy.policy_version)
    && routeApproved,
  );
  const autoEnabled = Boolean(envAutoOn && Number(control.auto_enabled) === 1 && policyActive);
  // Without that confirmation new work stops (F13).
  const capacityConfirmed = await isCapacityConfirmed(db);
  return {
    ok: true,
    capacityConfirmed,
    autoEnabled,
    activationVersion: Number(control.activation_version || 0),
    policy,
    suspendedPolicies,
    maxRefreshWindowHours: Number(control.max_build_refresh_window_hours || 24),
    reason: autoEnabled ? null : (!routeApproved && policy ? "verifier_unqualified" : "disabled"),
  };
}

// Shared admission budget charged on every proof request before origin/auth/storage work (F13).
// Fails closed on unknown headroom for intake; maintenance/withdrawal bypass intake cap.
// Daily ceilings by lane: intake stops first, signed-in cancellation next, maintenance last. Neither intake
// nor cancellation, failed attempts included, can use the maintenance floor.
function laneCaps(lane) {
  const maintenance = { requests: BUDGET.REQUESTS_GLOBAL_DAY, reads: BUDGET.D1_READS_DAY, writes: BUDGET.D1_WRITES_DAY };
  if (lane === "maintenance") return maintenance;
  const cancel = {
    requests: maintenance.requests - BUDGET.REQUESTS_MAINT_FLOOR_DAY,
    reads: maintenance.reads - BUDGET.RESERVE_MAINT_READS,
    writes: maintenance.writes - BUDGET.RESERVE_CLEANUP_WRITES,
  };
  if (lane === "cancel") return cancel;
  return {
    requests: maintenance.requests - BUDGET.REQUESTS_RESERVE_DAY,
    reads: cancel.reads - BUDGET.RESERVE_CANCEL_READS,
    writes: cancel.writes - BUDGET.RESERVE_CANCEL_WRITES,
  };
}

export async function consumeAdmissionBudget(db, {
  now = new Date(),
  estimatedReads = 5,
  estimatedWrites = 1,
  lane = "intake",
} = {}) {
  const day = utcDayString(now);
  const globalKey = `global:${day}`;
  const { requests: reqCap, reads: readCap, writes: writeCap } = laneCaps(lane);
  try {
    const res = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'global_day')`).bind(globalKey, day),
      db.prepare(
        `UPDATE brand_proof_quota_buckets
         SET requests_used = requests_used + 1,
             d1_reads_used = d1_reads_used + ?,
             d1_writes_used = d1_writes_used + ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE bucket_key = ?
           AND requests_used < ?
           AND (d1_reads_used + ?) <= ?
           AND (d1_writes_used + ?) <= ?`,
      ).bind(estimatedReads, estimatedWrites, globalKey, reqCap, estimatedReads, readCap, estimatedWrites, writeCap),
    ]);
    if (Number(res[1]?.meta?.changes || 0) !== 1) {
      return { ok: false, status: 429, error: "ADMISSION_BUDGET_EXCEEDED", retryAt: `${day}T23:59:59Z` };
    }
    return { ok: true };
  } catch {
    return { ok: false, status: 503, error: "ADMISSION_UNAVAILABLE" };
  }
}

// Judged by the database clock when the statement runs, not by when the request began. A stored time that is not
// canonical UTC counts as past. Both fragments read `bp`.
export const UPLOAD_OPEN_SQL = `(bp.upload_deadline_at IS NULL
  OR (datetime(julianday(bp.upload_deadline_at)) = bp.upload_deadline_at AND bp.upload_deadline_at >= datetime('now')))`;
export const LEASE_LIVE_SQL = `(datetime(julianday(bp.lease_expires_at)) = bp.lease_expires_at AND bp.lease_expires_at >= datetime('now'))`;

// A file slot is opened only for a proof that is still open, inside its upload deadline, with its people still active.
// `expected` pins what the caller read: state, requester, identity, target and, for the generated base letter, the
// lease, which must still be running.
function fileSlotProofCondition(proofId, expected) {
  let sql = `EXISTS (SELECT 1 FROM brand_proofs bp JOIN users u ON u.id = bp.requester_user_id
     WHERE bp.id = ? AND u.status = 'active'
       AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')
       AND ${UPLOAD_OPEN_SQL}
       AND (bp.target_owner_user_id IS NULL
            OR EXISTS (SELECT 1 FROM users t WHERE t.id = bp.target_owner_user_id AND t.status = 'active'))`;
  const params = [proofId];
  if (expected) {
    sql += ` AND bp.state = ? AND bp.requester_user_id = ? AND bp.requester_identity_id = ? AND bp.target_owner_user_id IS ?
       AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = bp.requester_identity_id AND ui.user_id = bp.requester_user_id AND ui.revoked_at IS NULL)`;
    params.push(expected.state, expected.requesterUserId, expected.identityId, expected.targetOwnerUserId ?? null);
    if (expected.leaseToken !== undefined) {
      sql += ` AND bp.lease_token = ? AND ${LEASE_LIVE_SQL}`;
      params.push(expected.leaseToken);
    }
  }
  return { sql: `${sql})`, params };
}

// The unattached base letter a caller read and means to replace must still be exactly that one.
function replacedSlotCondition(proofId, replacement) {
  return {
    sql: `EXISTS (
  SELECT 1 FROM brand_proof_files f
  WHERE f.id = ? AND f.proof_id = ? AND f.role = 'base_letter'
    AND f.state IN ('reserved','stored') AND f.state = ?
    AND f.sha256 IS ? AND f.receipt_sha256 IS ? AND f.object_version IS ?
    AND NOT EXISTS (SELECT 1 FROM brand_proof_challenges c WHERE c.proof_id = f.proof_id)
)`,
    params: [replacement.id, proofId, replacement.state, replacement.sha256, replacement.receiptSha256, replacement.objectVersion],
  };
}

// Atomically reserve storage bytes AND insert the put_in_flight file slot in ONE batch (F13).
// On UNIQUE slot conflict or cap exhaustion, the entire batch rolls back -> ZERO leaked bytes!
export async function reserveAndCreateFileSlot(db, {
  fileId,
  proofId,
  role,
  objectKey,
  sizeBytes,
  sha256,
  purgeDueAt,
  now = new Date(),
  dailyByteCap = BUDGET.R2_BYTES_NEW_DAY,
  hardCap = BUDGET.R2_BYTES_HARD_CAP,
  receiptSha256 = null,
  requireCapacity = false,
  expected = null,
  replacement = null,
  linked = null,
}) {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > BUDGET.MAX_FILE_BYTES) {
    return { ok: false, reason: "invalid_file_size" };
  }
  // Only a base letter under a running lease may replace a slot.
  if (replacement && (role !== "base_letter" || expected?.leaseToken === undefined)) {
    return { ok: false, reason: "invalid_replacement" };
  }
  const day = utcDayString(now);
  const nowIso = sqlNowIso(now);
  const globalKey = `global:${day}`;
  const storageKey = "storage:global";
  const guardToken = decisionToken();
  const live = fileSlotProofCondition(proofId, expected);
  const replaced = replacement ? replacedSlotCondition(proofId, replacement) : null;
  // The old slot is retired only together with the admission of its replacement.
  const retirement = replaced
    ? [
      ...commitGuardStatements(db, decisionToken(), replaced.sql, replaced.params),
      db.prepare(
        `UPDATE brand_proof_files SET state = 'superseded', purge_due_at = ?, updated_at = ?
         WHERE id = ? AND proof_id = ? AND role = 'base_letter' AND state = ?`,
      ).bind(nowIso, nowIso, replacement.id, proofId, replacement.state),
      ...commitGuardStatements(
        db,
        decisionToken(),
        `EXISTS (SELECT 1 FROM brand_proof_files WHERE id = ? AND proof_id = ? AND state = 'superseded')`,
        [replacement.id, proofId],
      ),
    ]
    : [];

  try {
    await db.batch([
      // Stale work is refused before any charge or insert.
      ...commitGuardStatements(db, decisionToken(), live.sql, live.params),
      // `linked` is what the caller records with the slot: statements before and after it, under its own guards.
      ...(linked?.before || []),
      db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'global_day')`).bind(globalKey, day),
      db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'storage')`).bind(storageKey, day),
      // Capacity is asserted before any charge or insert: a full cap aborts the whole transaction.
      ...commitGuardStatements(
        db,
        guardToken,
        `EXISTS (SELECT 1 FROM brand_proof_quota_buckets WHERE bucket_key = ? AND (r2_bytes_reserved + ?) <= ?)
         AND EXISTS (SELECT 1 FROM brand_proof_quota_buckets WHERE bucket_key = ? AND (r2_bytes_outstanding + ?) <= ?)
         ${requireCapacity ? `AND ${CAPACITY_CONFIRMED_SQL}` : ""}`,
        [globalKey, sizeBytes, dailyByteCap, storageKey, sizeBytes, hardCap, ...(requireCapacity ? [BRAND_PROOF_SITE_ID] : [])],
      ),
      ...retirement,
      db.prepare(
        `UPDATE brand_proof_quota_buckets SET r2_bytes_reserved = r2_bytes_reserved + ?, updated_at = CURRENT_TIMESTAMP WHERE bucket_key = ?`,
      ).bind(sizeBytes, globalKey),
      db.prepare(
        `UPDATE brand_proof_quota_buckets SET r2_bytes_outstanding = r2_bytes_outstanding + ?, updated_at = CURRENT_TIMESTAMP WHERE bucket_key = ?`,
      ).bind(sizeBytes, storageKey),
      db.prepare(
        `INSERT INTO brand_proof_files (id, proof_id, role, object_key, size_bytes, sha256, receipt_sha256, state, purge_due_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'put_in_flight', ?, ?, ?)`,
      ).bind(fileId, proofId, role, objectKey, sizeBytes, sha256, receiptSha256, purgeDueAt, nowIso, nowIso),
      ...(linked?.after || []),
    ]);
    return { ok: true, globalKey, storageKey, sizeBytes, fileId };
  } catch (err) {
    if (/UNIQUE|uq_brand_proof_files_active_slot/i.test(String(err))) {
      return { ok: false, reason: "duplicate_file_slot" };
    }
    if (/review_commit_guards|CHECK constraint/i.test(String(err))) {
      const stillLive = await db.prepare(`SELECT CASE WHEN ${live.sql} THEN 1 ELSE 0 END AS ok`).bind(...live.params).first();
      if (Number(stillLive?.ok) !== 1) return { ok: false, reason: "stale_proof" };
      if (replaced) {
        // A changed old slot or a new challenge is a conflict over the slot, not a full cap.
        const unchanged = await db.prepare(`SELECT CASE WHEN ${replaced.sql} THEN 1 ELSE 0 END AS ok`).bind(...replaced.params).first();
        if (Number(unchanged?.ok) !== 1) return { ok: false, reason: "duplicate_file_slot" };
      }
      if (linked && !(await linked.holds())) return { ok: false, reason: "stale_proof" };
      if (requireCapacity && !(await isCapacityConfirmed(db))) return { ok: false, reason: "capacity_unconfirmed" };
      return { ok: false, reason: "storage_cap_exceeded" };
    }
    throw err;
  }
}

// ── History of claimed checks (0065). The claim, release and recovery logic is in _brand-proof-attempts.js. ──
export const OPEN_ATTEMPT_SQL = "('leased', 'reconciling')";

// A batch lost a race: a guard or a unique open attempt refused it. Anything else is a fault.
export const isContention = (err) => /review_commit_guards|CHECK constraint|UNIQUE/i.test(String(err?.message || err));

// The history row of one assignment, named by the SHA-256 of its lease token.
export function openAttemptStatement(db, { proof, digest, operationId, dueAt, nowIso, orIgnore = false }) {
  return db
    .prepare(
      `INSERT ${orIgnore ? "OR IGNORE " : ""}INTO brand_proof_settlements
         (proof_id, stage, lease_digest, operation_id, activation_version, material_generation, policy_version, due_at, outcome, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?, ?)`,
    )
    .bind(
      proof.id, proof.state, digest, operationId, Number(proof.activation_version), Number(proof.material_generation),
      proof.policy_version, dueAt, nowIso, nowIso,
    );
}

// Part of every decision batch (issuance, grant, document refusal): the assignment closes as committed, with the
// fingerprint of the exact result, or the whole batch rolls back. A lease made before 0065 gets its row here.
export async function commitAttemptStatements(db, { proof, leaseToken, fingerprint, nowIso, baseFileId = null }) {
  const digest = await leaseDigestHex(leaseToken);
  const operationId = await leaseOperationId(proof);
  const key = [proof.id, proof.state, digest];
  return [
    openAttemptStatement(db, { proof, digest, operationId, dueAt: proof.lease_expires_at, nowIso, orIgnore: true }),
    db.prepare(
      `UPDATE brand_proof_settlements SET outcome = 'committed', result_fingerprint = ?, settled_at = ?, updated_at = ?,
         base_file_id = COALESCE(?, base_file_id)
       WHERE proof_id = ? AND stage = ? AND lease_digest = ? AND outcome IN ${OPEN_ATTEMPT_SQL}`,
    ).bind(fingerprint, nowIso, nowIso, baseFileId, ...key),
    ...commitGuardStatements(
      db,
      decisionToken(),
      `EXISTS (SELECT 1 FROM brand_proof_settlements WHERE proof_id = ? AND stage = ? AND lease_digest = ?
         AND outcome = 'committed' AND result_fingerprint = ? AND settled_at = ?)`,
      [...key, fingerprint, nowIso],
    ),
  ];
}

// Removes the prepared stage-one result (0065) of the proofs that `proofs` selects from brand_proofs `bp`.
export function dropPreparationStatement(db, { proofs, params }) {
  return db
    .prepare(`DELETE FROM brand_proof_preparations WHERE proof_id IN (SELECT bp.id FROM brand_proofs bp WHERE ${proofs})`)
    .bind(...params);
}

// Closes, without a charge, the open attempts of proofs that the same batch ended. `proofs` selects them from
// brand_proofs `bp`.
export function obsoleteAttemptStatement(db, { proofs, params, nowIso }) {
  return db
    .prepare(
      `UPDATE brand_proof_settlements SET outcome = 'obsolete', settled_at = ?, updated_at = ?
       WHERE proof_id IN (SELECT bp.id FROM brand_proofs bp WHERE ${proofs}) AND outcome IN ${OPEN_ATTEMPT_SQL}`,
    )
    .bind(nowIso, nowIso, ...params);
}

// A base-letter write that is no longer in flight stops marking its attempt as uncertain.
export function confirmedWriteStatement(db, { proofId, fileId, nowIso }) {
  return db
    .prepare(
      `UPDATE brand_proof_settlements SET outcome = 'leased', updated_at = ?
       WHERE proof_id = ? AND stage = 'certificate_check' AND base_file_id = ? AND outcome = 'reconciling'
         AND NOT EXISTS (SELECT 1 FROM brand_proof_files f WHERE f.id = ? AND f.state = 'put_in_flight')`,
    )
    .bind(nowIso, proofId, fileId, fileId);
}

// Atomically reserve quota for starting a proof revision (F13).
// The guard and writes of one start in the shared quota, for the batch that books the revision.
export function startQuotaStatements(db, accountUserId, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const day = utcDayString(now);
  const globalKey = `global:${day}`;
  const accountKey = `account:${accountUserId}:${day}`;
  const storageKey = "storage:global";
  const estReads = Number(options.estimatedReads ?? 50);
  const estWrites = Number(options.estimatedWrites ?? 15);
  const globalCap = Number(options.globalStartsCap ?? BUDGET.STARTS_GLOBAL_DAY);
  const accountCap = Number(options.accountStartsCap ?? BUDGET.STARTS_PER_ACCOUNT_DAY);
  const caps = laneCaps("intake");
  const statements = [
    db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'global_day')`).bind(globalKey, day),
    db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'account_day')`).bind(accountKey, day),
    db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'storage')`).bind(storageKey, day),
    ...commitGuardStatements(
      db,
      decisionToken(),
      `EXISTS (SELECT 1 FROM brand_proof_quota_buckets WHERE bucket_key = ? AND starts_used < ? AND (d1_reads_used + ?) <= ? AND (d1_writes_used + ?) <= ?)
       AND EXISTS (SELECT 1 FROM brand_proof_quota_buckets WHERE bucket_key = ? AND starts_used < ?)
       AND EXISTS (SELECT 1 FROM brand_proof_quota_buckets WHERE bucket_key = ? AND r2_bytes_outstanding < ?)
       AND ${CAPACITY_CONFIRMED_SQL}`,
      [
        globalKey, globalCap, estReads, caps.reads, estWrites, caps.writes,
        accountKey, accountCap,
        storageKey, BUDGET.R2_BYTES_HARD_CAP,
        BRAND_PROOF_SITE_ID,
      ],
    ),
    db.prepare(
      `UPDATE brand_proof_quota_buckets
       SET starts_used = starts_used + 1, d1_reads_used = d1_reads_used + ?, d1_writes_used = d1_writes_used + ?, updated_at = CURRENT_TIMESTAMP
       WHERE bucket_key = ?`,
    ).bind(estReads, estWrites, globalKey),
    db.prepare(`UPDATE brand_proof_quota_buckets SET starts_used = starts_used + 1, updated_at = CURRENT_TIMESTAMP WHERE bucket_key = ?`).bind(accountKey),
  ];
  return { statements, day, globalKey, accountKey, storageKey, estReads, estWrites, globalCap, accountCap, caps };
}

// After a refused batch: which quota was used up, or null when the quota was not the reason.
export async function startQuotaRefusal(db, quota) {
  const read = (key) => db.prepare(
    "SELECT starts_used, d1_reads_used, d1_writes_used, r2_bytes_outstanding FROM brand_proof_quota_buckets WHERE bucket_key = ?",
  ).bind(key).first();
  const account = await read(quota.accountKey);
  if (Number(account?.starts_used || 0) >= quota.accountCap) return "account_starts_exceeded";
  const global = await read(quota.globalKey);
  const storage = await read(quota.storageKey);
  const full = Number(global?.starts_used || 0) >= quota.globalCap
    || Number(global?.d1_reads_used || 0) + quota.estReads > quota.caps.reads
    || Number(global?.d1_writes_used || 0) + quota.estWrites > quota.caps.writes
    || Number(storage?.r2_bytes_outstanding || 0) >= BUDGET.R2_BYTES_HARD_CAP;
  return full ? "global_starts_exceeded" : null;
}

export async function reserveStartQuota(db, accountUserId, options = {}) {
  const quota = startQuotaStatements(db, accountUserId, options);
  const { day, globalKey, accountKey, storageKey, estReads, estWrites } = quota;
  try {
    await db.batch(quota.statements);
    return { ok: true, globalKey, accountKey, storageKey, day, estReads, estWrites };
  } catch (err) {
    if (!/review_commit_guards|CHECK constraint/i.test(String(err))) {
      return { ok: false, reason: "quota_exceeded", retryAt: `${day}T23:59:59Z` };
    }
    if (!(await isCapacityConfirmed(db))) return { ok: false, reason: "capacity_unconfirmed" };
    return { ok: false, reason: (await startQuotaRefusal(db, quota)) || "global_starts_exceeded", retryAt: `${day}T23:59:59Z` };
  }
}

export async function loadListingForProof(db, { publicationId = null, slug = null } = {}) {
  const where = publicationId ? "p.id = ?" : "p.slug = ?";
  const param = publicationId || slug;
  if (!param) return null;
  const row = await db
    .prepare(
      `SELECT f.id AS franchise_id, f.brand_name, f.category, f.subcategory, f.outlet_type,
              f.short_desc, f.status, f.verification_tier, f.owner_user_id, f.franchisor_profile_id,
              f.phone, f.office_address,
              p.id AS publication_id, p.site_id, p.slug, p.publication_status,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.company_name ELSE fp.company_name END AS company_name,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.pic_name ELSE fp.pic_name END AS pic_name,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.email_contact ELSE fp.email_contact END AS email_contact,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.whatsapp ELSE fp.whatsapp END AS whatsapp,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.website_url ELSE fp.website_url END AS website_url,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.instagram_url ELSE fp.instagram_url END AS instagram_url,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.facebook_url ELSE fp.facebook_url END AS facebook_url,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.tiktok_url ELSE fp.tiktok_url END AS tiktok_url,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.youtube_url ELSE fp.youtube_url END AS youtube_url,
              CASE WHEN lc.franchise_id IS NOT NULL THEN lc.linkedin_url ELSE fp.linkedin_url END AS linkedin_url,
              COALESCE((SELECT g.generation FROM brand_proof_generations g WHERE g.site_id = p.site_id AND g.publication_id = p.id), 1) AS material_generation,
              (SELECT a.haki_number FROM franchisor_submission_attempts a WHERE a.franchise_id = f.id AND a.user_id = f.owner_user_id AND a.kind = 'brand' AND a.status = 'approved' ORDER BY a.created_at DESC LIMIT 1) AS declared_haki_number,
              CASE WHEN (${PUBLIC_LISTING_PREDICATE}) THEN 1 ELSE 0 END AS is_public_listing
       FROM franchise_site_publications p
       JOIN franchises f ON f.id = p.franchise_id
       LEFT JOIN listing_contacts lc ON lc.franchise_id = f.id AND lc.owner_user_id = f.owner_user_id
       LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id AND fp.user_id = f.owner_user_id
       WHERE p.site_id = ? AND ${where}
       LIMIT 1`,
    )
    .bind(BRAND_PROOF_SITE_ID, param)
    .first();
  return row || null;
}

export function isFullPublicListing(listing) {
  if (!listing) return false;
  return Number(listing.is_public_listing) === 1;
}

// Guarded certificate-stage transition (F07): consumes lease, uses the streamed, tracked base letter upload
// (F01), creates one-use challenge, records untrusted signing_time & request fingerprint, and transitions
// atomically to `awaiting_signature`.
export async function commitCertificateStageResult(db, {
  proofId,
  leaseToken,
  operationId = null,
  requestFingerprint = null,
  certificateSha256,
  fields,
  challengeHash,
  baseFileId = null,
  signerFingerprint = "",
  holderKind = null,
  basePdfSha256,
  statementDigest,
  signingTimeUntrusted = null,
  now = new Date(),
  env = {},
}) {
  const control = await loadActiveProofControl(db, env);
  if (!control.autoEnabled || !control.policy) {
    return { ok: false, status: 409, error: "PROOF_AUTO_DISABLED", reason: "disabled" };
  }
  const proof = await db.prepare(`SELECT * FROM brand_proofs WHERE id = ? LIMIT 1`).bind(proofId).first();
  if (!proof) return { ok: false, status: 404, error: "PROOF_NOT_FOUND" };

  // Strict idempotent replay reconciliation (F07): requires matching operationId + fingerprint/digests!
  if (proof.state === "awaiting_signature") {
    const exactMatch = proof.base_pdf_sha256 === basePdfSha256
      && proof.challenge_hash === challengeHash
      && proof.certificate_sha256 === certificateSha256
      && proof.statement_digest === statementDigest
      && (!operationId || !proof.stage1_operation_id || proof.stage1_operation_id === operationId)
      && (!requestFingerprint || !proof.stage1_fingerprint || proof.stage1_fingerprint === requestFingerprint);
    if (exactMatch) {
      return { ok: true, replayed: true, proofId, state: "awaiting_signature", operationToken: proof.operation_token };
    }
    return { ok: false, status: 409, error: "PROOF_REPLAY_CONFLICT" };
  }
  if (proof.state !== "certificate_check") {
    return { ok: false, status: 409, error: "PROOF_STATE_CONFLICT", state: proof.state };
  }
  if (!leaseToken || proof.lease_token !== leaseToken) {
    return { ok: false, status: 409, error: "INVALID_LEASE" };
  }
  const nowIso = sqlNowIso(now);
  if (!proof.lease_expires_at || nowIso > proof.lease_expires_at) {
    return { ok: false, status: 409, error: "LEASE_EXPIRED" };
  }
  if (control.activationVersion !== Number(proof.activation_version)) {
    return { ok: false, status: 409, error: "POLICY_CHANGED" };
  }
  if (!proof.requester_identity_id) {
    return { ok: false, status: 409, error: "IDENTITY_MISSING" };
  }
  if (proof.purpose !== "badge" || proof.grant_type !== "owner" || proof.evidence_mode !== EVIDENCE_MODE
    || proof.policy_version !== control.policy.policy_version) {
    return { ok: false, status: 409, error: "POLICY_CHANGED" };
  }
  // v1 stores a stated person; v2 stores "unknown" until the signed name is matched at the grant.
  if (holderKind !== policyVersions(proof.policy_version)?.candidate_kind) {
    return { ok: false, status: 409, error: "HOLDER_NOT_ELIGIBLE", reason: "djki_holder_type_unknown" };
  }
  if (proof.certificate_sha256 !== certificateSha256) {
    return { ok: false, status: 409, error: "CERTIFICATE_DIGEST_MISMATCH" };
  }
  if (!fields || !fields.registration_canonical || !isRealIsoDate(fields.protection_start) || !isRealIsoDate(fields.protection_end)) {
    return { ok: false, status: 400, error: "INVALID_CERT_FIELDS" };
  }
  if (!challengeHash || !/^[0-9a-f]{64}$/.test(challengeHash) || !statementDigest || !/^[0-9a-f]{64}$/.test(statementDigest)) {
    return { ok: false, status: 400, error: "INVALID_CHALLENGE_FIELDS" };
  }
  if (!basePdfSha256 || !/^[0-9a-f]{64}$/.test(basePdfSha256)) {
    return { ok: false, status: 400, error: "INVALID_BASE_PDF" };
  }
  // Enforce active mark dates (F06)
  const todayJakarta = jakartaTodayString(now);
  if (todayJakarta < fields.protection_start) {
    return { ok: false, status: 409, error: "TRADEMARK_NOT_YET_ACTIVE", reason: "trademark_not_yet_active" };
  }
  const markEndIso = computeEffectiveEndAtIso(fields.protection_end, null);
  if (!markEndIso || nowIso >= markEndIso) {
    return { ok: false, status: 409, error: "TRADEMARK_EXPIRED", reason: "trademark_expired" };
  }
  // Check minimal withdrawal block before issuing letter
  const regBlock = await db
    .prepare(
      `SELECT reason_code FROM brand_proof_registration_blocks
       WHERE jurisdiction = 'ID' AND registration_canonical = ? AND site_id = ? AND resolved_at IS NULL
       LIMIT 1`,
    )
    .bind(fields.registration_canonical, BRAND_PROOF_SITE_ID)
    .first();
  if (regBlock) {
    return { ok: false, status: 409, error: "REGISTRATION_BLOCKED", reason: "registration_blocked" };
  }

  let pins = [];
  try {
    pins = JSON.parse(control.policy.signer_pins_json || "[]");
  } catch {
    pins = [];
  }
  if (!signerFingerprint || !pins.some((pin) => String(pin).replace(/:/g, "").toLowerCase() === signerFingerprint)) {
    return { ok: false, status: 409, error: "SIGNER_NOT_PINNED" };
  }
  // The base letter is the worker's tracked upload for this revision.
  const existingBase = baseFileId && await db
    .prepare(`SELECT sha256, state, object_version, receipt_sha256 FROM brand_proof_files WHERE id = ? AND proof_id = ? AND role = 'base_letter' LIMIT 1`)
    .bind(baseFileId, proofId)
    .first();
  if (!existingBase || existingBase.state !== "stored" || !existingBase.object_version || existingBase.sha256 !== basePdfSha256) {
    return { ok: false, status: 409, error: "BASE_FILE_RECEIPT_MISSING" };
  }
  const factsRefusal = await certificateFactsRefusal(db, proof, toCertFields(fields));
  if (factsRefusal) return factsRefusal;
  const receipt = await certificateReceipt({
    certificate_sha256: certificateSha256, base_pdf_sha256: basePdfSha256,
    statement_digest: statementDigest, challenge_hash: challengeHash, fields,
    policy_version: proof.policy_version, holder_kind: holderKind,
  });
  if (existingBase.receipt_sha256 !== receipt) {
    return { ok: false, status: 409, error: "CERTIFICATE_RECEIPT_MISMATCH" };
  }
  // A letter uploaded with its result may only be issued with exactly that result, whichever lease submits it. A plain
  // PDF upload of an earlier worker saved none.
  const prepared = await db
    .prepare(`SELECT base_file_id, operation_id, object_version, receipt_sha256, result_json FROM brand_proof_preparations WHERE proof_id = ?`)
    .bind(proofId)
    .first();
  if (prepared && (prepared.base_file_id !== baseFileId || prepared.operation_id !== operationId
    || prepared.object_version !== existingBase.object_version || prepared.receipt_sha256 !== receipt
    || requestFingerprint !== await leaseResultFingerprint({
      ...JSON.parse(prepared.result_json), proof_id: proofId, stage: "certificate_check", ok: true, base_file_id: baseFileId,
    }))) {
    return { ok: false, status: 409, error: "PREPARED_RESULT_MISMATCH" };
  }

  const commitNowIso = sqlNowIso();
  const effectiveNowIso = commitNowIso > nowIso ? commitNowIso : nowIso;
  const candidateExpiry = addHoursIso(now, BUDGET.UPLOAD_WINDOW_HOURS);
  const challengeExpiresAt = (proof.upload_deadline_at && candidateExpiry > proof.upload_deadline_at)
    ? proof.upload_deadline_at
    : candidateExpiry;
  const opToken = operationId || decisionToken();
  const guardToken = decisionToken();
  const safeSigningTime = typeof signingTimeUntrusted === "string" ? signingTimeUntrusted.trim().slice(0, 64) : null;

  const validOwnerRoleSql = `AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = ? AND ur.role = 'franchisor' AND (ur.scope_type = 'network' OR ur.site_id = ?))
       AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id = ? AND ${PUBLIC_LISTING_PREDICATE})`;
  const validOwnerRoleParams = [proof.requester_user_id, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.publication_id, BRAND_PROOF_SITE_ID, proof.requester_user_id];

  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;
  // Judged by the database when the batch runs, before the lease is cleared: the captured lease and the upload are
  // still open, the stored letter is the same unexpired version, and its saved result has not changed.
  const stillOpen = commitGuardStatements(
    db,
    decisionToken(),
    `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'certificate_check' AND bp.lease_token = ?
       AND bp.lease_expires_at = ? AND ${LEASE_LIVE_SQL} AND ${UPLOAD_OPEN_SQL})
     AND EXISTS (SELECT 1 FROM brand_proof_files f WHERE f.id = ? AND f.proof_id = ? AND f.role = 'base_letter'
       AND f.state = 'stored' AND f.object_version = ? AND f.sha256 = ? AND f.receipt_sha256 = ?
       AND datetime(julianday(f.purge_due_at)) = f.purge_due_at AND f.purge_due_at >= datetime('now'))
     AND ${prepared
    ? `EXISTS (SELECT 1 FROM brand_proof_preparations p WHERE p.proof_id = ? AND p.base_file_id = ? AND p.operation_id = ?
         AND p.object_version = ? AND p.receipt_sha256 = ? AND p.result_json = ?)`
    : "NOT EXISTS (SELECT 1 FROM brand_proof_preparations p WHERE p.proof_id = ?)"}`,
    [
      proofId, leaseToken, proof.lease_expires_at, baseFileId, proofId, existingBase.object_version, basePdfSha256, receipt,
      ...(prepared
        ? [proofId, baseFileId, operationId, existingBase.object_version, receipt, prepared.result_json]
        : [proofId]),
    ],
  );
  const statements = [
    ...stillOpen,
    db.prepare(
      `INSERT INTO brand_proof_challenges (
         challenge_hash, proof_id, purpose, site_id, publication_id, requester_user_id,
         base_pdf_sha256, statement_digest, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      challengeHash, proofId, proof.purpose, BRAND_PROOF_SITE_ID, proof.publication_id,
      proof.requester_user_id, basePdfSha256, statementDigest, challengeExpiresAt, effectiveNowIso,
    ),
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'awaiting_signature',
           operation_token = ?,
           stage1_operation_id = ?,
           stage1_fingerprint = ?,
           signing_time_untrusted = ?,
           challenge_hash = ?,
           statement_digest = ?,
           base_pdf_sha256 = ?,
           challenge_expires_at = ?,
           jurisdiction = 'ID',
           registration_number = ?,
           name_match_registration = ?,
           holder_kind = ?,
           cert_brand_name = ?,
           cert_class = ?,
           cert_goods_services = ?,
           holder_display_name = ?,
           protection_start = ?,
           protection_end = ?,
           lease_token = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_eligible_at = NULL,
           reason_code = NULL,
           updated_at = ?
       WHERE id = ?
         AND state = 'certificate_check'
         AND lease_token = ?
         AND lease_expires_at >= ?
         AND material_generation = ?
         AND activation_version = ?`,
    ).bind(
      opToken, operationId || opToken, requestFingerprint || null, safeSigningTime,
      challengeHash, statementDigest, basePdfSha256, challengeExpiresAt,
      fields.registration_number, fields.registration_canonical, holderKind,
      fields.brand_name, fields.trademark_class, fields.goods_services,
      fields.holder_display_name, fields.protection_start, fields.protection_end,
      effectiveNowIso, proofId, leaseToken, nowIso,
      Number(proof.material_generation), control.activationVersion,
    ),
    ...commitGuardStatements(
      db,
      guardToken,
      `${ACCOUNT_NOT_BLOCKED_SQL}
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
       AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = ? AND ui.user_id = ? AND ui.revoked_at IS NULL)
       AND EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = ? AND c.auto_enabled = 1 AND c.activation_version = ? AND c.active_policy_version = ? AND ${qualifiedPolicyGuardSql("c")})
       AND EXISTS (SELECT 1 FROM brand_proof_generations g WHERE g.site_id = ? AND g.publication_id = ? AND g.generation = ?)
       AND EXISTS (SELECT 1 FROM brand_proof_files f WHERE f.proof_id = ? AND f.role = 'certificate' AND f.state = 'stored' AND f.sha256 = ? AND f.object_version IS NOT NULL)
       AND EXISTS (SELECT 1 FROM brand_proof_files f2 WHERE f2.id = ? AND f2.state = 'stored' AND f2.sha256 = ? AND f2.receipt_sha256 = ? AND f2.object_version IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM brand_proof_registration_blocks b WHERE b.jurisdiction = 'ID' AND b.registration_canonical = ? AND b.site_id = ? AND b.resolved_at IS NULL)
       AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'awaiting_signature' AND bp.operation_token = ? AND bp.base_pdf_sha256 = ? AND bp.challenge_hash = ?)
       ${validOwnerRoleSql}`,
      [
        proof.requester_user_id,
        proof.requester_user_id,
        proof.requester_identity_id, proof.requester_user_id,
        BRAND_PROOF_SITE_ID, control.activationVersion, control.policy.policy_version,
        control.policy.policy_version, allowTestPins,
        BRAND_PROOF_SITE_ID, proof.publication_id, Number(proof.material_generation),
        proofId, certificateSha256,
        baseFileId, basePdfSha256, receipt,
        fields.registration_canonical, BRAND_PROOF_SITE_ID,
        proofId, opToken, basePdfSha256, challengeHash,
        ...validOwnerRoleParams,
      ],
    ),
    ...await commitAttemptStatements(db, { proof, leaseToken, fingerprint: requestFingerprint || opToken, nowIso: effectiveNowIso, baseFileId }),
    dropPreparationStatement(db, { proofs: "bp.id = ?", params: [proofId] }),
  ];

  try {
    const res = await db.batch(statements);
    const [inserted, moved] = res.slice(stillOpen.length);
    // The queue trigger of 0065 adds to the count of a proof write, so "one row moved" is "at least one".
    if (Number(inserted?.meta?.changes || 0) !== 1 || Number(moved?.meta?.changes || 0) < 1) {
      return { ok: false, status: 409, error: "CERT_STAGE_CONFLICT" };
    }
    return { ok: true, replayed: false, proofId, state: "awaiting_signature", operationToken: opToken, baseFileId };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/review_commit_guards|CHECK constraint|UNIQUE/i.test(msg)) {
      return { ok: false, status: 409, error: "CERT_STAGE_CONFLICT" };
    }
    // Uncertain batch outcome (F07): reconcile state BEFORE scheduling deletion!
    try {
      const reconciled = await db.prepare(`SELECT state, base_pdf_sha256, challenge_hash, operation_token, stage1_fingerprint FROM brand_proofs WHERE id = ? LIMIT 1`).bind(proofId).first();
      if (reconciled && reconciled.state === "awaiting_signature" && reconciled.base_pdf_sha256 === basePdfSha256 && reconciled.challenge_hash === challengeHash
        && (!requestFingerprint || reconciled.stage1_fingerprint === requestFingerprint)) {
        return { ok: true, replayed: true, proofId, state: "awaiting_signature", operationToken: reconciled.operation_token, baseFileId };
      }
    } catch {
      // Do NOT delete base PDF while outcome remains uncertain!
    }
    throw err;
  }
}

// Atomically record a name match (F07/F10). Requires an active unexpired `letter_check` lease, and a result that
// says exactly what the lease handed out. It grants a label about two names, never ownership or a licence.
export async function commitBadgeGrant(db, {
  proofId,
  actorUserId,
  leaseToken = null,
  operationId = null,
  requestFingerprint = null,
  expectedOperationToken = null,
  certificateSha256,
  basePdfSha256 = null,
  statementDigest = null,
  signedLetterSha256,
  snapshotDigest = null,
  challengeHash = null,
  evidenceMode = null,
  letterProfile = null,
  linkageMethod = null,
  holderKind = null,
  nameMatch = false,
  coverage = null,
  evidenceValidUntil = null,
  privateSummary,
  now = new Date(),
  env = {},
}) {
  const control = await loadActiveProofControl(db, env);
  if (!control.autoEnabled || !control.policy) {
    return { ok: false, status: 409, error: "PROOF_AUTO_DISABLED", reason: "disabled" };
  }
  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;
  const proof = await db.prepare(`SELECT * FROM brand_proofs WHERE id = ? LIMIT 1`).bind(proofId).first();
  if (!proof) return { ok: false, status: 404, error: "PROOF_NOT_FOUND" };
  if (proof.purpose !== "badge" || proof.grant_type !== "owner" || proof.evidence_mode !== EVIDENCE_MODE) {
    return { ok: false, status: 409, error: "INVALID_PURPOSE" };
  }

  if (proof.state === "granted") {
    const exactMatch = proof.signed_letter_sha256 === signedLetterSha256
      && proof.certificate_sha256 === certificateSha256
      && (!basePdfSha256 || proof.base_pdf_sha256 === basePdfSha256)
      && (!statementDigest || proof.statement_digest === statementDigest)
      && (!snapshotDigest || proof.snapshot_digest === snapshotDigest)
      && (!operationId || !proof.stage2_operation_id || proof.stage2_operation_id === operationId)
      && Boolean(requestFingerprint && proof.stage2_fingerprint && proof.stage2_fingerprint === requestFingerprint);
    if (exactMatch) {
      return { ok: true, replayed: true, proofId, state: "granted", operationToken: proof.operation_token };
    }
    return { ok: false, status: 409, error: "PROOF_REPLAY_CONFLICT" };
  }
  if (proof.state !== "letter_check") {
    return { ok: false, status: 409, error: "PROOF_STATE_CONFLICT", state: proof.state };
  }
  if (!proof.requester_identity_id) {
    return { ok: false, status: 409, error: "IDENTITY_MISSING" };
  }
  if (proof.policy_version !== control.policy.policy_version
    || Number(proof.activation_version) !== control.activationVersion) {
    return { ok: false, status: 409, error: "POLICY_CHANGED" };
  }
  if (expectedOperationToken && proof.operation_token && proof.operation_token !== expectedOperationToken) {
    return { ok: false, status: 409, error: "OPERATION_TOKEN_MISMATCH" };
  }
  const nowIso = sqlNowIso(now);
  if (!leaseToken || proof.lease_token !== leaseToken) {
    return { ok: false, status: 409, error: "INVALID_LEASE" };
  }
  if (!proof.lease_expires_at || nowIso > proof.lease_expires_at) {
    return { ok: false, status: 409, error: "LEASE_EXPIRED" };
  }
  if (proof.upload_deadline_at && nowIso > proof.upload_deadline_at) {
    return { ok: false, status: 409, error: "UPLOAD_DEADLINE_EXPIRED", reason: "letter_expired" };
  }
  if (proof.challenge_expires_at && nowIso > proof.challenge_expires_at) {
    return { ok: false, status: 409, error: "CHALLENGE_EXPIRED", reason: "letter_expired" };
  }
  if (evidenceMode !== EVIDENCE_MODE || letterProfile !== LETTER_PROFILE || coverage !== EVIDENCE_COVERAGE
    || linkageMethod !== LINKAGE_METHOD) {
    return { ok: false, status: 409, error: "LINKAGE_METHOD_MISMATCH" };
  }
  if (holderKind !== "individual" || proof.holder_kind !== policyVersions(proof.policy_version)?.candidate_kind
    || nameMatch !== true) {
    return { ok: false, status: 409, error: "HOLDER_NOT_ELIGIBLE" };
  }
  // The revocation evidence the worker relied on must still be fresh when the decision is written.
  const validUntil = isUtcInstant(evidenceValidUntil) ? sqlNowIso(new Date(evidenceValidUntil)) : null;
  if (!validUntil || nowIso >= validUntil) {
    return { ok: false, status: 409, error: "EVIDENCE_STALE", reason: "letter_revocation_stale" };
  }
  if (!proof.certificate_sha256 || proof.certificate_sha256 !== certificateSha256) {
    return { ok: false, status: 409, error: "CERTIFICATE_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  if (!proof.signed_letter_sha256 || proof.signed_letter_sha256 !== signedLetterSha256) {
    return { ok: false, status: 409, error: "SIGNED_LETTER_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  if (!proof.base_pdf_sha256 || !proof.statement_digest || !proof.challenge_hash) {
    return { ok: false, status: 409, error: "EVIDENCE_BINDING_MISSING" };
  }
  if (proof.base_pdf_sha256 !== basePdfSha256) {
    return { ok: false, status: 409, error: "BASE_PDF_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  if (proof.statement_digest !== statementDigest) {
    return { ok: false, status: 409, error: "STATEMENT_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  if (proof.challenge_hash !== challengeHash) {
    return { ok: false, status: 409, error: "CHALLENGE_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  const todayJakarta = jakartaTodayString(now);
  const certFields = toCertFields(storedFields(proof));
  if (!isRealIsoDate(certFields.protectionStart) || todayJakarta < certFields.protectionStart) {
    return { ok: false, status: 409, error: "TRADEMARK_NOT_YET_ACTIVE", reason: "trademark_not_yet_active" };
  }
  // The label ends with the mark's protection; nobody chooses an end date.
  const effectiveEndAt = computeEffectiveEndAtIso(certFields.protectionEnd);
  if (!effectiveEndAt) {
    return { ok: false, status: 400, error: "INVALID_EXPIRY_DATE" };
  }
  if (nowIso >= effectiveEndAt) {
    return { ok: false, status: 409, error: "TRADEMARK_EXPIRED", reason: "trademark_expired" };
  }
  // The result must name exactly what the lease handed out, and the listing must still be the one snapshotted.
  if (!snapshotDigest || snapshotDigest !== proof.snapshot_digest || await currentSnapshotDigest(db, proof) !== proof.snapshot_digest) {
    return { ok: false, status: 409, error: "SNAPSHOT_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  const facts = await decisionFacts(db, proof);
  if (facts.refusal) return facts.refusal;

  const opToken = decisionToken();
  const guardToken = decisionToken();
  const summaryPurgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);

  const statements = [
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'superseded', summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
       WHERE site_id = ? AND publication_id = ? AND requester_user_id = ? AND purpose = 'badge' AND state = 'granted' AND id <> ?`,
    ).bind(summaryPurgeAt, nowIso, BRAND_PROOF_SITE_ID, proof.publication_id, proof.requester_user_id, proofId),
    db.prepare(
      `UPDATE brand_proof_challenges
       SET consumed_at = ?, consumed_operation_token = ?
       WHERE proof_id = ? AND challenge_hash = ? AND consumed_at IS NULL AND expires_at >= ?
         AND base_pdf_sha256 = ? AND statement_digest = ?`,
    ).bind(nowIso, opToken, proofId, proof.challenge_hash, nowIso, proof.base_pdf_sha256, proof.statement_digest),
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'granted',
           reason_code = NULL,
           operation_token = ?,
           stage2_operation_id = ?,
           stage2_fingerprint = ?,
           certificate_sha256 = ?,
           signed_letter_sha256 = ?,
           jurisdiction = 'ID',
           holder_kind = 'individual',
           linkage_method = ?,
           letter_profile = ?,
           evidence_valid_until = ?,
           effective_end_at = ?,
           private_summary_json = ?,
           summary_purge_due_at = NULL,
           decision_at = ?,
           actor_user_id = ?,
           lease_token = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_eligible_at = NULL,
           updated_at = ?
       WHERE id = ?
         AND state = 'letter_check'
         AND lease_token = ?
         AND lease_expires_at >= ?
         AND material_generation = ?
         AND activation_version = ?
         AND (upload_deadline_at IS NULL OR upload_deadline_at >= ?)`,
    ).bind(
      opToken, operationId || opToken, requestFingerprint || null,
      certificateSha256, signedLetterSha256,
      LINKAGE_METHOD, LETTER_PROFILE, validUntil, effectiveEndAt,
      JSON.stringify(privateSummary || { verified: true }),
      nowIso, actorUserId || proof.requester_user_id, nowIso,
      proofId, leaseToken, nowIso,
      Number(proof.material_generation), control.activationVersion, nowIso,
    ),
    guardedAuditStatement(
      db,
      `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'granted' AND bp.operation_token = ?)`,
      [proofId, opToken],
      "brand_proof.granted",
      "brand_proofs",
      proofId,
      { proof_id: proofId, publication_id: proof.publication_id, franchise_id: proof.franchise_id, operation_token: opToken, evidence_mode: EVIDENCE_MODE, registration_canonical: certFields.registrationCanonical },
      actorUserId || proof.requester_user_id,
    ),
    ...siteRebuildStatements(db, {
      siteId: BRAND_PROOF_SITE_ID,
      franchiseId: proof.franchise_id,
      reason: "brand_proof_granted",
      entityType: "brand_proofs",
      entityId: proofId,
      actorUserId: actorUserId || proof.requester_user_id,
      source: "brand_proof",
      exactCoalesce: true,
      metadata: { proof_id: proofId, publication_id: proof.publication_id, operation_token: opToken },
      guardSql: `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'granted' AND bp.operation_token = ?)`,
      guardParams: [proofId, opToken],
    }),
    rebuildReceiptStatement(db, {
      proofId,
      operationToken: opToken,
      effect: "granted",
      reason: "brand_proof_granted",
      franchiseId: proof.franchise_id,
      entityType: "brand_proofs",
      entityId: proofId,
    }),
    db.prepare(
      `UPDATE brand_proof_files
       SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
       WHERE proof_id = ? AND state IN ('reserved', 'stored')`,
    ).bind(nowIso, nowIso, proofId),
    db.prepare(
      `UPDATE brand_proof_files
       SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
       WHERE proof_id = ? AND state = 'put_in_flight'`,
    ).bind(nowIso, nowIso, proofId),
    ...commitGuardStatements(
      db,
      guardToken,
      [
        ACCOUNT_NOT_BLOCKED_SQL,
        `EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')`,
        `EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = ? AND ur.role = 'franchisor' AND (ur.scope_type = 'network' OR ur.site_id = ?))`,
        `EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = ? AND ui.user_id = ? AND ui.revoked_at IS NULL)`,
        `EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id = ? AND ${PUBLIC_LISTING_PREDICATE})`,
        `EXISTS (SELECT 1 FROM brand_proof_generations g WHERE g.site_id = ? AND g.publication_id = ? AND g.generation = ?)`,
        `EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = ? AND c.auto_enabled = 1 AND c.activation_version = ? AND c.active_policy_version = ? AND ${qualifiedPolicyGuardSql("c")})`,
        `NOT EXISTS (SELECT 1 FROM brand_proof_registration_blocks b WHERE b.jurisdiction = 'ID' AND b.registration_canonical = ? AND b.site_id = ? AND b.resolved_at IS NULL)`,
        `EXISTS (SELECT 1 FROM brand_proof_files fc WHERE fc.proof_id = ? AND fc.role = 'certificate' AND fc.sha256 = ? AND fc.object_version IS NOT NULL AND fc.state IN ('stored','delete_pending','delete_failed','deleted'))`,
        `EXISTS (SELECT 1 FROM brand_proof_files fb WHERE fb.proof_id = ? AND fb.role = 'base_letter' AND fb.sha256 = ? AND fb.receipt_sha256 = ? AND fb.object_version IS NOT NULL AND fb.state IN ('stored','delete_pending','delete_failed','deleted'))`,
        `EXISTS (SELECT 1 FROM brand_proof_files fs WHERE fs.proof_id = ? AND fs.role = 'signed_letter' AND fs.sha256 = ? AND fs.object_version IS NOT NULL AND fs.state IN ('stored','delete_pending','delete_failed','deleted'))`,
        // The database clock, independently of the time this request started.
        `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'granted' AND bp.operation_token = ? AND bp.lease_token IS NULL AND bp.jurisdiction = 'ID' AND bp.holder_kind = 'individual' AND bp.name_match_registration = ? AND bp.certificate_sha256 = ? AND bp.statement_digest = ? AND bp.base_pdf_sha256 = ? AND bp.signed_letter_sha256 = ? AND bp.snapshot_digest = ?
           AND bp.evidence_valid_until > datetime('now') AND bp.effective_end_at > datetime('now')
           AND (bp.upload_deadline_at IS NULL OR bp.upload_deadline_at >= datetime('now'))
           AND (bp.challenge_expires_at IS NULL OR bp.challenge_expires_at >= datetime('now')))`,
        `EXISTS (SELECT 1 FROM brand_proof_challenges ch WHERE ch.proof_id = ? AND ch.consumed_operation_token = ? AND ch.base_pdf_sha256 = ? AND ch.statement_digest = ?)`,
        `EXISTS (SELECT 1 FROM audit_events ae WHERE ae.entity_type = 'brand_proofs' AND ae.entity_id = ? AND ae.action = 'brand_proof.granted' AND json_extract(ae.metadata, '$.operation_token') = ?)`,
        `EXISTS (SELECT 1 FROM site_rebuild_requests sr WHERE sr.site_id = ? AND sr.reason = 'brand_proof_granted' AND sr.franchise_id IS ? AND sr.entity_type IS 'brand_proofs' AND sr.entity_id IS ? AND sr.status IN ('pending', 'failed_retryable'))`,
        `EXISTS (SELECT 1 FROM brand_proof_rebuild_receipts rr WHERE rr.proof_id = ? AND rr.operation_token = ? AND rr.effect = 'granted')`,
      ].join(" AND "),
      [
        proof.requester_user_id,
        proof.requester_user_id,
        proof.requester_user_id, BRAND_PROOF_SITE_ID,
        proof.requester_identity_id, proof.requester_user_id,
        proof.franchise_id, proof.publication_id, BRAND_PROOF_SITE_ID, proof.requester_user_id,
        BRAND_PROOF_SITE_ID, proof.publication_id, Number(proof.material_generation),
        BRAND_PROOF_SITE_ID, control.activationVersion, control.policy.policy_version,
        control.policy.policy_version, allowTestPins,
        certFields.registrationCanonical, BRAND_PROOF_SITE_ID,
        proofId, certificateSha256,
        proofId, proof.base_pdf_sha256, facts.receipt,
        proofId, signedLetterSha256,
        proofId, opToken, certFields.registrationCanonical, certificateSha256, proof.statement_digest, proof.base_pdf_sha256, signedLetterSha256, snapshotDigest,
        proofId, opToken, proof.base_pdf_sha256, proof.statement_digest,
        proofId, opToken,
        BRAND_PROOF_SITE_ID, proof.franchise_id, proofId,
        proofId, opToken,
      ],
    ),
    ...await commitAttemptStatements(db, { proof, leaseToken, fingerprint: requestFingerprint || opToken, nowIso }),
  ];

  try {
    const res = await db.batch(statements);
    if (
      Number(res[1]?.meta?.changes || 0) !== 1
      || Number(res[2]?.meta?.changes || 0) < 1
      || Number(res[3]?.meta?.changes || 0) < 1
      || Number(res[7]?.meta?.changes || 0) !== 1
    ) {
      return { ok: false, status: 409, error: "PROOF_COMMIT_CONFLICT", reason: "stale_snapshot" };
    }
    return { ok: true, replayed: false, proofId, state: "granted", operationToken: opToken };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/review_commit_guards|CHECK constraint|BRAND_PROOF_GRANT_INCOMPLETE|UNIQUE/i.test(msg)) {
      return { ok: false, status: 409, error: "PROOF_COMMIT_CONFLICT", reason: "stale_snapshot" };
    }
    throw err;
  }
}

// Admin withdrawal (F08). Active home/network admin only; deny staff and self-action.
export async function withdrawBrandProof(db, {
  proofId,
  adminUserId,
  adminRoles = [],
  expectedVersion,
  reasonCode,
  now = new Date(),
}) {
  const isScopedAdmin = Array.isArray(adminRoles) && adminRoles.some(isEffectiveAdminGrant);
  if (!isScopedAdmin) return { ok: false, status: 403, error: "ADMIN_REQUIRED" };
  if (!WITHDRAWAL_REASON_CODES.includes(reasonCode)) {
    return { ok: false, status: 400, error: "INVALID_WITHDRAWAL_REASON" };
  }
  const proof = await db.prepare(`SELECT * FROM brand_proofs WHERE id = ? LIMIT 1`).bind(proofId).first();
  if (!proof) return { ok: false, status: 404, error: "PROOF_NOT_FOUND" };
  if (proof.requester_user_id === adminUserId || proof.target_owner_user_id === adminUserId) {
    return { ok: false, status: 403, error: "SELF_WITHDRAWAL_FORBIDDEN" };
  }
  if (proof.state !== "granted") {
    return { ok: false, status: 409, error: "PROOF_NOT_GRANTED", state: proof.state };
  }
  const currentVersion = await proofVersionToken(proof);
  if (!expectedVersion || expectedVersion !== currentVersion) {
    return { ok: false, status: 409, error: "PROOF_VERSION_CONFLICT" };
  }

  const nowIso = sqlNowIso(now);
  const opToken = decisionToken();
  const guardToken = decisionToken();
  const summaryPurgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);

  const statements = [
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'withdrawn',
           withdrawal_reason = ?,
           withdrawn_at = ?,
           withdrawn_by_user_id = ?,
           operation_token = ?,
           summary_purge_due_at = ?,
           updated_at = ?
       WHERE id = ? AND state = 'granted' AND operation_token IS ?`,
    ).bind(reasonCode, nowIso, adminUserId, opToken, summaryPurgeAt, nowIso, proofId, proof.operation_token ?? null),
    dropPreparationStatement(db, {
      proofs: `bp.site_id = ? AND bp.publication_id = ? AND (? IS NULL OR bp.requester_user_id = ?)
        AND bp.state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')`,
      params: [
        BRAND_PROOF_SITE_ID, proof.publication_id,
        proof.evidence_mode === EVIDENCE_MODE ? proof.requester_user_id : null, proof.requester_user_id,
      ],
    }),
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'cancelled', reason_code = 'withdrawn_parent',
           lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
           summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
       WHERE site_id = ? AND publication_id = ? AND (? IS NULL OR requester_user_id = ?)
         AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')`,
    ).bind(
      summaryPurgeAt, nowIso, BRAND_PROOF_SITE_ID, proof.publication_id,
      proof.evidence_mode === EVIDENCE_MODE ? proof.requester_user_id : null, proof.requester_user_id,
    ),
    // Only the older exclusive evidence reserves a registration, so only it can block one.
    ...(proof.evidence_mode !== EVIDENCE_MODE && proof.registration_canonical ? [
      db.prepare(
        `INSERT INTO brand_proof_registration_blocks (
           jurisdiction, registration_canonical, site_id, reason_code, source_proof_id, blocked_at, blocked_by_user_id, resolved_at, resolved_by_user_id
         ) VALUES ('ID', ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(jurisdiction, registration_canonical, site_id) DO UPDATE SET
           reason_code = excluded.reason_code, source_proof_id = excluded.source_proof_id,
           blocked_at = excluded.blocked_at, blocked_by_user_id = excluded.blocked_by_user_id,
           resolved_at = NULL, resolved_by_user_id = NULL`,
      ).bind(proof.registration_canonical, BRAND_PROOF_SITE_ID, reasonCode, proofId, nowIso, adminUserId),
    ] : []),
    guardedAuditStatement(
      db,
      `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'withdrawn' AND bp.operation_token = ?)
       AND ${adminActorPredicate("actor")}`,
      [proofId, opToken, adminUserId],
      "brand_proof.withdrawn",
      "brand_proofs",
      proofId,
      { proof_id: proofId, publication_id: proof.publication_id, franchise_id: proof.franchise_id, reason_code: reasonCode, operation_token: opToken },
      adminUserId,
    ),
    db.prepare(
      `UPDATE brand_proof_files
       SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
       WHERE proof_id = ? AND state IN ('reserved', 'stored')`,
    ).bind(nowIso, nowIso, proofId),
    db.prepare(
      `UPDATE brand_proof_files
       SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
       WHERE proof_id = ? AND state = 'put_in_flight'`,
    ).bind(nowIso, nowIso, proofId),
    ...siteRebuildStatements(db, {
      siteId: BRAND_PROOF_SITE_ID,
      franchiseId: proof.franchise_id,
      reason: "brand_proof_withdrawn",
      entityType: "brand_proofs",
      entityId: proofId,
      actorUserId: adminUserId,
      source: "dashboard",
      exactCoalesce: true,
      metadata: { proof_id: proofId, publication_id: proof.publication_id, reason_code: reasonCode, operation_token: opToken },
      guardSql: `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'withdrawn' AND bp.operation_token = ?)`,
      guardParams: [proofId, opToken],
    }),
    rebuildReceiptStatement(db, {
      proofId,
      operationToken: opToken,
      effect: "withdrawn",
      reason: "brand_proof_withdrawn",
      franchiseId: proof.franchise_id,
      entityType: "brand_proofs",
      entityId: proofId,
    }),
    ...commitGuardStatements(
      db,
      guardToken,
      `${adminActorPredicate("actor")}
       AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'withdrawn' AND bp.operation_token = ?)
       AND EXISTS (SELECT 1 FROM site_rebuild_requests sr WHERE sr.site_id = ? AND sr.reason = 'brand_proof_withdrawn' AND sr.franchise_id IS ? AND sr.entity_type IS 'brand_proofs' AND sr.entity_id IS ? AND sr.status IN ('pending', 'failed_retryable'))`,
      [adminUserId, proofId, opToken, BRAND_PROOF_SITE_ID, proof.franchise_id, proofId],
    ),
  ];

  try {
    const res = await db.batch(statements);
    if (Number(res[0]?.meta?.changes || 0) !== 1) {
      return { ok: false, status: 409, error: "PROOF_WITHDRAWAL_CONFLICT" };
    }
    return { ok: true, proofId, state: "withdrawn", reasonCode, operationToken: opToken };
  } catch (err) {
    if (/review_commit_guards|CHECK constraint/i.test(String(err))) {
      return { ok: false, status: 409, error: "PROOF_WITHDRAWAL_CONFLICT" };
    }
    throw err;
  }
}

// Set-based bounded indexed sweep for expired grants and stalled revisions (F02/F08/F12/F13).
// Runs in at most 4 D1 calls regardless of backlog size!
export async function expireDueBrandProofs(db, now = new Date(), limit = BUDGET.EXPIRY_PAGE_LIMIT, budget = null) {
  const nowIso = sqlNowIso(now);
  const purgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);
  const expiredIds = [];
  let timedOutRevisions = 0;

  if (!budget || budget.canD1(2)) {
    if (budget) budget.useD1(1);
    const dueGrants = await db
      .prepare(
        `SELECT id, franchise_id, publication_id FROM brand_proofs
         WHERE purpose = 'badge' AND state = 'granted'
           AND effective_end_at IS NOT NULL AND effective_end_at <= ?
         ORDER BY effective_end_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(nowIso, Math.min(limit, BUDGET.EXPIRY_PAGE_LIMIT))
      .all();
    const grantRows = dueGrants.results || [];
    if (grantRows.length > 0 && (!budget || budget.canD1(1))) {
      if (budget) budget.useD1(1);
      const opToken = decisionToken();
      const ids = grantRows.map((r) => r.id);
      const ph = ids.map(() => "?").join(", ");
      const rebuildId = `rebuild_${opToken.slice(0, 24)}`;
      await db.batch([
        db.prepare(
          `UPDATE brand_proofs
           SET state = 'expired', reason_code = 'expired', operation_token = ?,
               summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
           WHERE id IN (${ph}) AND state = 'granted' AND effective_end_at <= ?`,
        ).bind(opToken, purgeAt, nowIso, ...ids, nowIso),
        db.prepare(
          `UPDATE brand_proof_files
           SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
           WHERE proof_id IN (${ph}) AND state IN ('reserved', 'stored')`,
        ).bind(nowIso, nowIso, ...ids),
        db.prepare(
          `UPDATE brand_proof_files
           SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
           WHERE proof_id IN (${ph}) AND state = 'put_in_flight'`,
        ).bind(nowIso, nowIso, ...ids),
        db.prepare(
          `INSERT INTO site_rebuild_requests (id, site_id, franchise_id, reason, entity_type, entity_id, metadata)
           SELECT ?, ?, ?, 'brand_proof_expired', 'brand_proofs', ?, ?
           WHERE EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id IN (${ph}) AND bp.state = 'expired' AND bp.operation_token = ?)`,
        ).bind(
          rebuildId, BRAND_PROOF_SITE_ID, grantRows[0].franchise_id, grantRows[0].id,
          JSON.stringify({ proof_ids: ids, operation_token: opToken, source: "brand_proof_sweep" }),
          ...ids, opToken,
        ),
        db.prepare(
          `INSERT OR REPLACE INTO brand_proof_rebuild_receipts (proof_id, operation_token, site_id, rebuild_request_id, effect, created_at)
           SELECT bp.id, ?, ?, ?, 'expired', CURRENT_TIMESTAMP
           FROM brand_proofs bp
           WHERE bp.id IN (${ph}) AND bp.state = 'expired' AND bp.operation_token = ?`,
        ).bind(opToken, BRAND_PROOF_SITE_ID, rebuildId, ...ids, opToken),
        db.prepare(
          `INSERT INTO site_publish_state (site_id, dirty_since, last_change_at, pending_count, queued_count, updated_at)
           SELECT ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP,
                  (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status IN ('pending', 'failed_retryable')),
                  (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = ? AND status = 'queued'),
                  CURRENT_TIMESTAMP
           WHERE EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id IN (${ph}) AND bp.state = 'expired' AND bp.operation_token = ?)
           ON CONFLICT(site_id) DO UPDATE SET
             dirty_since = COALESCE(site_publish_state.dirty_since, excluded.dirty_since),
             last_change_at = CURRENT_TIMESTAMP,
             pending_count = (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = excluded.site_id AND status IN ('pending', 'failed_retryable')),
             queued_count = (SELECT COUNT(*) FROM site_rebuild_requests WHERE site_id = excluded.site_id AND status = 'queued'),
             updated_at = CURRENT_TIMESTAMP`,
        ).bind(BRAND_PROOF_SITE_ID, BRAND_PROOF_SITE_ID, BRAND_PROOF_SITE_ID, ...ids, opToken),
      ]);
      for (const id of ids) expiredIds.push(id);
    }
  }

  if (!budget || budget.canD1(2)) {
    if (budget) budget.useD1(1);
    const timedOutRows = await db
      .prepare(
        `SELECT id FROM brand_proofs
         WHERE state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')
           AND upload_deadline_at IS NOT NULL AND upload_deadline_at < ?
         ORDER BY upload_deadline_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(nowIso, BUDGET.TIMEOUT_PAGE_LIMIT)
      .all();
    const tRows = timedOutRows.results || [];
    if (tRows.length > 0 && (!budget || budget.canD1(1))) {
      if (budget) budget.useD1(1);
      const tIds = tRows.map((r) => r.id);
      const tPh = tIds.map(() => "?").join(", ");
      const res = await db.batch([
        db.prepare(
          `UPDATE brand_proofs
           SET state = 'unverified', reason_code = 'timeout',
               lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
               summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
           WHERE id IN (${tPh}) AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')
           RETURNING id`,
        ).bind(purgeAt, nowIso, ...tIds),
        db.prepare(
          `UPDATE brand_proof_files
           SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
           WHERE proof_id IN (${tPh}) AND state IN ('reserved', 'stored')`,
        ).bind(nowIso, nowIso, ...tIds),
        db.prepare(
          `UPDATE brand_proof_files
           SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
           WHERE proof_id IN (${tPh}) AND state = 'put_in_flight'`,
        ).bind(nowIso, nowIso, ...tIds),
        obsoleteAttemptStatement(db, { proofs: `bp.id IN (${tPh}) AND bp.state = 'unverified'`, params: tIds, nowIso }),
        dropPreparationStatement(db, { proofs: `bp.id IN (${tPh}) AND bp.state = 'unverified'`, params: tIds }),
      ]);
      timedOutRevisions = (res[0]?.results || []).length;
    }
  }

  return { expiredGrants: expiredIds.length, expiredIds, timedOutRevisions };
}

// Private R2 deletion outbox consumer (F02/F12/F13). ONLY operates on the private proof bucket!
// Splits due deletions and lifecycle-bound stuck put_in_flight writes into separately indexed
// bounded queries sharing one limit (no OR scan!). NEVER closes active put_in_flight before the
// confirmed storage lifecycle bound (`PUT_LIFECYCLE_HOURS`). Propagates accounting batch failure.
export async function drainBrandProofFileCleanup(db, privateBucket, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const nowIso = sqlNowIso(now);
  const lifecycleCutoffIso = sqlNowIso(new Date(now.getTime() - BUDGET.PUT_LIFECYCLE_HOURS * 3600 * 1000));
  const budget = options.budget || null;
  const requestedLimit = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(options.limit, 25)
    : BUDGET.CLEANUP_PAGE_LIMIT;
  const limit = budget ? Math.min(requestedLimit, budget.remainingR2()) : requestedLimit;

  if (!privateBucket || typeof privateBucket.delete !== "function" || limit <= 0) {
    return { attempted: 0, deleted: 0, failed: 0, pending: 0, accounting_failed: false };
  }
  if (budget && !budget.canD1(1)) {
    return { attempted: 0, deleted: 0, failed: 0, pending: 0, accounting_failed: false };
  }

  // Query 1: indexed due deletions (excludes put_in_flight).
  if (budget) budget.useD1(1);
  const dueSettled = await db
    .prepare(
      `SELECT id, object_key, size_bytes, state, attempts, cancel_requested_at, updated_at
       FROM brand_proof_files
       WHERE state IN ('reserved', 'stored', 'superseded', 'delete_pending', 'delete_failed')
         AND purge_due_at <= ?
       ORDER BY purge_due_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(nowIso, limit)
    .all();

  const rows = [...(dueSettled.results || [])];
  const remaining = limit - rows.length;

  // Query 2: indexed stuck put_in_flight past confirmed storage lifecycle bound (only if room remains).
  if (remaining > 0 && (!budget || budget.canD1(2))) {
    if (budget) budget.useD1(1);
    const dueStuck = await db
      .prepare(
        `SELECT id, object_key, size_bytes, state, attempts, cancel_requested_at, updated_at
         FROM brand_proof_files
         WHERE state = 'put_in_flight'
           AND updated_at <= ?
         ORDER BY updated_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(lifecycleCutoffIso, remaining)
      .all();
    for (const r of dueStuck.results || []) rows.push(r);
  }

  if (!rows.length) return { attempted: 0, deleted: 0, failed: 0, pending: 0, accounting_failed: false };

  const deletedRows = [];
  const failedIds = [];

  for (const row of rows) {
    if (budget && !budget.canR2(1)) break;
    if (budget) budget.useR2(1);
    try {
      await privateBucket.delete(row.object_key);
      deletedRows.push(row);
    } catch {
      failedIds.push(row.id);
    }
  }

  const updateStmts = [];
  if (deletedRows.length > 0) {
    const deletedIds = deletedRows.map((r) => r.id);
    const ph = deletedIds.map(() => "?").join(", ");
    // Release bytes strictly for rows that have NOT yet been marked deleted in this atomic batch (F12).
    updateStmts.push(
      db.prepare(
        `UPDATE brand_proof_quota_buckets
         SET r2_bytes_outstanding = MAX(0, r2_bytes_outstanding - COALESCE((
           SELECT SUM(size_bytes) FROM brand_proof_files
           WHERE id IN (${ph}) AND state <> 'deleted'
         ), 0)),
             updated_at = CURRENT_TIMESTAMP
         WHERE bucket_key = 'storage:global'`,
      ).bind(...deletedIds),
      // The acknowledged deletion also drops the file's digest and version unless a stage still needs them (F12).
      db.prepare(
        `UPDATE brand_proof_files
         SET state = 'deleted', deleted_at = ?, last_error = NULL, updated_at = ?,
             sha256 = CASE WHEN EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = brand_proof_files.proof_id AND bp.state IN ${FILE_EVIDENCE_STAGES_SQL}) THEN sha256 ELSE 'purged' END,
             receipt_sha256 = CASE WHEN EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = brand_proof_files.proof_id AND bp.state IN ${FILE_EVIDENCE_STAGES_SQL}) THEN receipt_sha256 ELSE NULL END,
             object_version = CASE WHEN EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = brand_proof_files.proof_id AND bp.state IN ${FILE_EVIDENCE_STAGES_SQL}) THEN object_version ELSE NULL END
         WHERE id IN (${ph}) AND state <> 'deleted'`,
      ).bind(nowIso, nowIso, ...deletedIds),
    );
  }
  if (failedIds.length > 0) {
    const fPh = failedIds.map(() => "?").join(", ");
    updateStmts.push(
      db.prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_failed', attempts = attempts + 1,
             last_error = 'delete_failed', updated_at = ?
         WHERE id IN (${fPh}) AND state <> 'deleted'`,
      ).bind(nowIso, ...failedIds),
    );
  }
  let accountingFailed = false;
  if (updateStmts.length > 0) {
    if (!budget || budget.canD1(1)) {
      if (budget) budget.useD1(1);
      try {
        await db.batch(updateStmts);
      } catch {
        accountingFailed = true;
      }
    } else {
      accountingFailed = true;
    }
  }

  return {
    attempted: deletedRows.length + failedIds.length,
    deleted: accountingFailed ? 0 : deletedRows.length,
    failed: failedIds.length + (accountingFailed ? deletedRows.length : 0),
    pending: failedIds.length + (accountingFailed ? deletedRows.length : 0),
    accounting_failed: accountingFailed,
  };
}

// Stages that still compare a stored file's digest and version. Outside them that evidence is not needed.
const FILE_EVIDENCE_STAGES_SQL = "('started', 'certificate_check', 'awaiting_signature', 'letter_check')";

// Purge private summaries, holder markers, linked challenges, and residual evidence past 30 days (F02/F12/F13).
export async function purgeRetiredProofSummaries(db, now = new Date(), limit = 50, budget = null) {
  if (budget && !budget.canD1(2)) return { purged: 0 };
  const nowIso = sqlNowIso(now);
  if (budget) budget.useD1(1);
  const due = await db
    .prepare(
      `SELECT id FROM brand_proofs
       WHERE summary_purge_due_at IS NOT NULL AND summary_purge_due_at <= ?
       ORDER BY summary_purge_due_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(nowIso, limit)
    .all();
  const ids = (due.results || []).map((r) => r.id);
  if (!ids.length) return { purged: 0 };
  const ph = ids.map(() => "?").join(", ");
  if (budget) budget.useD1(1);
  const res = await db.batch([
    db.prepare(`DELETE FROM brand_proof_challenges WHERE proof_id IN (${ph})`).bind(...ids),
    db.prepare(
      `UPDATE brand_proof_files
       SET sha256 = 'purged', receipt_sha256 = NULL, object_version = NULL, last_error = NULL, updated_at = ?
       WHERE proof_id IN (${ph})
         AND NOT EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = brand_proof_files.proof_id AND bp.state IN ${FILE_EVIDENCE_STAGES_SQL})`,
    ).bind(nowIso, ...ids),
    db.prepare(
      `UPDATE brand_proofs
       SET private_summary_json = NULL,
           signing_time_untrusted = NULL,
           attestation_id = NULL,
           attestation_version = NULL,
           claimed_registration_number = NULL,
           claimed_class = NULL,
           holder_display_name = CASE WHEN state = 'granted' THEN holder_display_name ELSE NULL END,
           name_match_registration = CASE WHEN state = 'granted' THEN name_match_registration ELSE NULL END,
           grantee_account_ref = NULL,
           permitted_operation = NULL,
           territory = NULL,
           statement_digest = NULL,
           base_pdf_sha256 = NULL,
           certificate_sha256 = NULL,
           signed_letter_sha256 = NULL,
           challenge_hash = NULL,
           holder_kind = NULL,
           linkage_method = NULL,
           letter_profile = NULL,
           evidence_valid_until = NULL,
           stage1_operation_id = NULL,
           stage1_fingerprint = NULL,
           stage2_operation_id = NULL,
           stage2_fingerprint = NULL,
           summary_purge_due_at = NULL,
           updated_at = ?
       WHERE id IN (${ph})`,
    ).bind(nowIso, ...ids),
    db.prepare(`DELETE FROM brand_proof_settlements WHERE proof_id IN (${ph})`).bind(...ids),
    db.prepare(`DELETE FROM brand_proof_preparations WHERE proof_id IN (${ph})`).bind(...ids),
  ]);
  return { purged: Number(res[2]?.meta?.changes || 0) };
}

// Account-erasure statements for brand proofs (F12). Builds statements only, for exactly the proof rows the caller
// captured and guards: nothing is read, committed or deleted here. Keeps unsettled `put_in_flight` writes charged with
// `cancel_requested_at` until settlement; scrubs evidence digests (every file row), challenge links, holder markers,
// and identity refs while preserving independent holds and minimal registration blocks.
// `grants` are the captured granted badges, each with its own fresh `operationToken`.
export function brandProofErasureStatements(db, { proofIds, grants, nowIso }) {
  if (!proofIds.length) return [];
  const ids = JSON.stringify(proofIds);
  const captured = "IN (SELECT value FROM json_each(?))";
  const statements = [
    // A published mark is removed by this erasure: give it its own operation before the generic scrub.
    ...grants.map((r) => db.prepare(
      `UPDATE brand_proofs
       SET state = 'erased', reason_code = 'account_erased', operation_token = ?, updated_at = ?
       WHERE id = ? AND state = 'granted'`,
    ).bind(r.operationToken, nowIso, r.id)),
    db.prepare(
      `UPDATE brand_proof_files
       SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
       WHERE proof_id ${captured} AND state IN ('reserved', 'stored', 'superseded')`,
    ).bind(nowIso, nowIso, ids),
    db.prepare(
      `UPDATE brand_proof_files
       SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
       WHERE proof_id ${captured} AND state = 'put_in_flight'`,
    ).bind(nowIso, nowIso, ids),
    db.prepare(
      `UPDATE brand_proof_files
       SET sha256 = 'purged', receipt_sha256 = NULL, object_version = NULL, last_error = NULL, updated_at = ?
       WHERE proof_id ${captured}`,
    ).bind(nowIso, ids),
    db.prepare(`DELETE FROM brand_proof_challenges WHERE proof_id ${captured}`).bind(ids),
    // The check history and prepared letter result go with this update (trigger trg_bp_erased_drop, 0065): the erasure
    // batch is bounded and takes no statement for them.
    db.prepare(
      `UPDATE brand_proofs
       SET state = CASE WHEN state IN ('started','certificate_check','awaiting_signature','letter_check','granted') THEN 'erased' ELSE state END,
           reason_code = CASE WHEN state IN ('started','certificate_check','awaiting_signature','letter_check','granted') THEN 'account_erased' ELSE reason_code END,
           requester_identity_id = NULL,
           private_summary_json = NULL,
           signing_time_untrusted = NULL,
           attestation_id = NULL,
           attestation_version = NULL,
           summary_purge_due_at = NULL,
           holder_display_name = NULL,
           grantee_account_ref = NULL,
           permitted_operation = NULL,
           territory = NULL,
           claimed_registration_number = NULL,
           claimed_class = NULL,
           challenge_hash = NULL,
           statement_digest = NULL,
           base_pdf_sha256 = NULL,
           certificate_sha256 = NULL,
           signed_letter_sha256 = NULL,
           holder_kind = NULL,
           name_match_registration = NULL,
           linkage_method = NULL,
           letter_profile = NULL,
           evidence_valid_until = NULL,
           stage1_operation_id = NULL,
           stage1_fingerprint = NULL,
           stage2_operation_id = NULL,
           stage2_fingerprint = NULL,
           cert_brand_name = CASE WHEN state = 'hidden' THEN cert_brand_name ELSE NULL END,
           lease_token = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_eligible_at = NULL,
           updated_at = ?
       WHERE id ${captured}`,
    ).bind(nowIso, ids),
  ];

  for (const row of grants) {
    statements.push(
      ...siteRebuildStatements(db, {
        siteId: BRAND_PROOF_SITE_ID,
        franchiseId: row.franchise_id,
        reason: "brand_proof_erased",
        entityType: "brand_proofs",
        entityId: row.id,
        source: "account_erasure",
        exactCoalesce: true,
        metadata: { proof_id: row.id, publication_id: row.publication_id, operation_token: row.operationToken },
        guardSql: `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.operation_token = ?)`,
        guardParams: [row.id, row.operationToken],
      }),
      rebuildReceiptStatement(db, {
        proofId: row.id,
        operationToken: row.operationToken,
        effect: "erased",
        reason: "brand_proof_erased",
        franchiseId: row.franchise_id,
        entityType: "brand_proofs",
        entityId: row.id,
      }),
    );
  }
  return statements;
}
