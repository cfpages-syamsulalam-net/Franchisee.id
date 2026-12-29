// Part 2b core domain logic (F01, F02, F05, F06, F07, F08, F09, F10, F12, F13).
// ZERO ASN.1/CMS/X.509/CRL/PDF parsing or letter generation here — all document
// verification and letter creation run inside the isolated pyHanko GitHub Actions
// verifier (`.github/scripts/brand_proof_verifier.py`).
// Uses native Web Crypto (`crypto.subtle.digest`) for all SHA-256 digests.

import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import { adminActorPredicate, commitGuardStatements, decisionToken, guardedAuditStatement, isEffectiveAdminGrant } from "./_review-guards.js";
import { PUBLIC_LISTING_PREDICATE } from "../src/lib/public-predicate.mjs";

export const BRAND_PROOF_SITE_ID = SITE_FRANCHISEE_ID;
export const BRAND_PROOF_WORDING_VERSION = "bp-id-2026-12-27-v1";
export const BRAND_PROOF_TEMPLATE_VERSION = "bp-letter-1.0";
export const BRAND_PROOF_FIELD_MAP_VERSION = "djki-jasper-2p-v1";
export const APPROVED_VERIFIER_ROUTE = "actions_pyhanko";
export const APPROVED_VERIFIER_VERSION = "pyhanko-0.38.2-v1";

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
  MAX_FILE_BYTES: 5 * 1024 * 1024, // 5 MiB
  MAX_PAIR_BYTES: 10 * 1024 * 1024, // 10 MiB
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

export const ALLOWED_LICENSE_TERRITORIES = new Set([
  "indonesia",
  "seluruh indonesia",
  "republik indonesia",
  "id",
]);

export const INFRA_REASON_CODES = new Set([
  "timeout",
  "verifier_subprocess_failed",
  "verifier_output_too_large",
  "verifier_error",
  "verifier_rlimit_failed",
  "verifier_malformed_output",
  "unknown_verifier_op",
]);

export const WITHDRAWAL_REASON_CODES = Object.freeze([
  "mark_cancelled_or_transferred",
  "forged_or_invalid_evidence",
  "authorization_revoked",
  "policy_compromised",
  "dispute_pending",
  "admin_error",
]);

export const REASON_USER_MESSAGES = Object.freeze({
  disabled: "Pemeriksaan otomatis bukti merek sedang dinonaktifkan.",
  pdf_unsigned: "Tanda tangan digital tidak ditemukan. Unduh PDF asli dari akun DJKI Anda tanpa mengompres atau menggabungkannya.",
  pdf_incremental_update: "File sudah diubah atau disimpan ulang setelah ditandatangani. Unggah PDF asli dari akun DJKI.",
  pdf_too_large: "Ukuran file melebihi batas 5 MiB.",
  pdf_empty: "File PDF kosong.",
  pdf_bad_magic: "File yang diunggah bukan PDF yang valid.",
  pdf_decoded_limit_exceeded: "Isi PDF terkompresi melebihi batas keamanan 16 MiB.",
  pdf_forbidden_encrypt: "PDF terenkripsi tidak dapat diperiksa otomatis.",
  pdf_forbidden_javascript: "PDF dengan skrip aktif tidak diizinkan.",
  djki_signer_not_pinned: "Penanda tangan sertifikat belum dikenali. Ajukan pemeriksaan format manual.",
  djki_unknown_heading: "Format sertifikat baru belum didukung otomatis. Ajukan pemeriksaan format manual.",
  djki_figurative_mark: "Merek figuratif atau logo memerlukan pemeriksaan manual.",
  djki_multiple_holders: "Merek dengan lebih dari satu pemegang memerlukan pemeriksaan manual.",
  djki_pending_application: "Nomor permohonan merek belum merupakan sertifikat terdaftar.",
  djki_unsupported_profile: "Profil tanda tangan sertifikat belum didukung otomatis.",
  djki_unsupported_version: "Versi PDF sertifikat tidak sesuai profil resmi DJKI yang didukung.",
  trademark_expired: "Masa perlindungan merek pada sertifikat sudah berakhir.",
  trademark_not_yet_active: "Masa perlindungan merek pada sertifikat belum dimulai.",
  class_activity_mismatch: "Kelas atau barang/jasa pada sertifikat tidak cocok dengan aktivitas usaha pada listing.",
  brand_name_mismatch: "Nama merek pada sertifikat tidak cocok persis dengan nama merek pada listing.",
  declaration_conflict: "Nomor registrasi pada sertifikat berbeda dengan nomor HAKI yang tercatat pada listing.",
  letter_holder_link_missing: "Tanda tangan belum memuat tautan identitas pemegang merek yang dapat diverifikasi.",
  letter_company_authority_missing: "Sertifikat pribadi karyawan belum membuktikan kewenangan atas badan usaha pemegang merek.",
  letter_holder_name_mismatch: "Nama penanda tangan tersertifikasi tidak cocok persis dengan pemegang merek.",
  letter_revocation_unknown: "Status pencabutan sertifikat penanda tangan belum tersedia.",
  letter_cert_revoked: "Sertifikat penanda tangan telah dicabut.",
  letter_cert_expired: "Sertifikat penanda tangan sudah kedaluwarsa.",
  letter_weak_hash: "Algoritma tanda tangan surat otorisasi terlalu lemah.",
  letter_missing_key_usage: "Sertifikat penanda tangan tidak memiliki izin digitalSignature.",
  letter_invalid_key_usage: "Penggunaan kunci sertifikat penanda tangan tidak diizinkan.",
  letter_untrusted_issuer: "Penerbit sertifikat penanda tangan tidak termasuk penyedia tersertifikasi.",
  letter_base_modified: "Isi surat otorisasi berubah sebelum atau saat ditandatangani.",
  letter_expired: "Batas waktu unggah surat bertanda tangan sudah berakhir.",
  quota_exceeded: "Batas harian pemeriksaan bukti merek tercapai. Silakan coba lagi besok.",
  registration_blocked: "Nomor registrasi ini sedang ditahan karena sengketa atau pencabutan sebelumnya.",
  registration_conflict: "Nomor registrasi ini sudah terpasang pada penawaran lain.",
  stale_snapshot: "Data listing berubah selama pemeriksaan. Mulai ulang revisi baru.",
  timeout: "Pemeriksaan melebihi batas waktu. Mulai ulang revisi baru.",
  dispute_requested: "Permintaan pemeriksaan format atau sengketa telah dicatat.",
});

export const ALLOWED_UNVERIFIED_REASONS = new Set(Object.keys(REASON_USER_MESSAGES).concat([
  "unverified", "certificate_invalid", "letter_unverified", "letter_base_missing",
  "claimed_registration_mismatch", "claimed_class_mismatch", "djki_ambiguous_field",
  "djki_invalid_class", "djki_invalid_dates", "djki_missing_brand", "djki_missing_goods",
  "djki_missing_holder", "djki_unexpected_page_count", "pdf_malformed", "pdf_duplicate_object",
  "pdf_bad_byterange", "pdf_contents_bad_der", "pdf_contents_bad_hex", "pdf_contents_bad_padding",
  "pdf_contents_gap_mismatch", "pdf_hidden_text", "pdf_clipped_text", "pdf_overlapping_text",
  "pdf_too_deep", "pdf_too_many_objects", "pdf_unsupported_filter", "cms_malformed",
  "cms_multiple_signers", "cms_digest_mismatch", "cms_invalid_signature", "cms_ambiguous_signer",
  "cms_spare_certificate", "pdf_unsupported_font", "pdf_ambiguous_transform",
  "letter_content_overflow", "letter_unsupported_char", "verifier_subprocess_failed",
  "verifier_output_too_large", "verifier_error", "verifier_rlimit_failed",
  "verifier_malformed_output", "attestation_revoked", "territory_not_covered",
  "invalid_license_scope", "invalid_date",
]));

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

// Licence operations are a closed set: the applicant chooses one; free text is never interpreted (F06).
export const LICENSE_OPERATIONS = Object.freeze(["Operasional waralaba", "Pengoperasian gerai waralaba"]);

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

// Exact structured licensee scope validator (F06).
// Rejects excluded/ambiguous territories, unrelated operations, and unbound grantees.
export function validateLicenseScope({
  licenseeName,
  permittedOperation,
  territory,
  permissionEnd,
  actorDisplayName = "",
  actorCompanyNames = [],
  todayJakarta = jakartaTodayString(),
}) {
  const licNorm = normalizeName(licenseeName);
  const operation = String(permittedOperation || "").trim();
  const terrNorm = String(territory || "").trim().toLowerCase().replace(/\s+/g, " ");
  const endStr = String(permissionEnd || "").trim();

  if (!licNorm || licNorm.length < 2 || !operation || !terrNorm || !isRealIsoDate(endStr)) {
    return {
      ok: false,
      error: "INCOMPLETE_LICENSE_SCOPE",
      message: "Untuk penerima lisensi, lengkapi nama penerima lisensi, ruang lingkup operasi, wilayah, dan tanggal berakhir izin yang valid.",
    };
  }
  if (endStr < todayJakarta) {
    return {
      ok: false,
      error: "PERMISSION_EXPIRED",
      message: "Tanggal berakhir izin lisensi sudah lewat.",
    };
  }
  if (!ALLOWED_LICENSE_TERRITORIES.has(terrNorm)) {
    return {
      ok: false,
      error: "TERRITORY_NOT_COVERED",
      message: "Wilayah lisensi harus bernilai tepat Indonesia (bukan wilayah lain atau pengecualian).",
    };
  }
  // Bind grantee strictly to the requester's verified account display name or listing/profile company name.
  const allowedGrantees = [actorDisplayName, ...(Array.isArray(actorCompanyNames) ? actorCompanyNames : [])]
    .map((v) => normalizeName(v))
    .filter(Boolean);
  if (!allowedGrantees.length || !allowedGrantees.includes(licNorm)) {
    return {
      ok: false,
      error: "GRANTEE_MISMATCH",
      message: "Nama penerima lisensi harus cocok dengan identitas akun atau badan usaha listing yang diajukan.",
    };
  }
  if (!LICENSE_OPERATIONS.includes(operation)) {
    return {
      ok: false,
      error: "INVALID_LICENSE_OPERATION",
      message: "Pilih ruang lingkup operasi lisensi dari daftar yang tersedia.",
    };
  }
  return { ok: true, licenseeName: String(licenseeName).trim(), permittedOperation: operation, territory: "Indonesia", permissionEnd: endStr };
}

// Keyed SQL policy qualification guard reused in EVERY winning transition (F03/F07/F09).
export function qualifiedPolicyGuardSql(controlAlias = "c") {
  return `EXISTS (
    SELECT 1 FROM brand_proof_policies bpp
    WHERE bpp.policy_version = ${controlAlias}.active_policy_version
      AND bpp.policy_version = ?
      AND bpp.enabled = 1
      AND bpp.suspended_at IS NULL
      AND bpp.verifier_route = '${APPROVED_VERIFIER_ROUTE}'
      AND bpp.verifier_version = '${APPROVED_VERIFIER_VERSION}'
      AND (bpp.is_test_policy = 0 OR ? = 1)
      AND instr(${controlAlias}.suspended_policy_versions_json, '"' || bpp.policy_version || '"') = 0
  )`;
}

// An unrevoked block stops an account even while users.status still says active (F03). Every transaction that
// attaches evidence or makes something public carries this; bind the acting account's user id.
export const ACCOUNT_NOT_BLOCKED_SQL = "NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.user_id = ? AND ub.revoked_at IS NULL)";

// ── Worker result contract (F07) ──
// One operation per piece of work: derived from the evidence and policy under decision, so a renewed lease
// offers the same id and a lost reply can be reconciled.
export async function leaseOperationId(proof) {
  const letter = proof.state === "letter_check";
  const digest = await sha256HexAsync(JSON.stringify([
    "bp-op-v1", proof.state, proof.id, proof.certificate_sha256,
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
  },
  letter_check: {
    snapshot_digest: isHex64,
    certificate_sha256: isHex64,
    statement_digest: isHex64,
    signed_letter_sha256: isHex64,
    base_pdf_sha256: isHex64,
    attestation_id: isText(80),
    attestation_version: isText(40),
    signer_fingerprint: isHex64,
    hash_alg: isOneOf("sha256", "sha384", "sha512"),
    linkage_method: isOneOf("attested_holder_id", "certified_company_authority"),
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

export async function certificateReceipt({ certificate_sha256, base_pdf_sha256, statement_digest, challenge_hash, fields }) {
  return sha256HexAsync(JSON.stringify([
    "bp-receipt-v1", certificate_sha256, base_pdf_sha256, statement_digest, challenge_hash,
    ...RECEIPT_FIELDS.map((name) => fields?.[name] ?? null),
  ]));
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
    registration_canonical: proof.registration_canonical,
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

// Independently attested holder-ID / corporate-authority link resolver (F06/F07).
// Never derives the link from registration_canonical or name alone.
export async function resolveAttestedHolderLink(db, env, proof, now = new Date(), requiredBinding = null) {
  if (!proof || !proof.registration_canonical || !proof.holder_display_name) {
    return { ok: false, reason: "letter_holder_link_missing" };
  }
  const todayJakarta = jakartaTodayString(now);
  try {
    const querySql = requiredBinding && requiredBinding.attestationId
      ? `SELECT id, attested_holder_id, holder_display_name, attestation_source, attestation_version,
                company_authority_ref, valid_from, valid_until
         FROM brand_proof_holder_attestations
         WHERE id = ? AND site_id = ? AND jurisdiction = 'ID' AND registration_canonical = ?
           AND revoked_at IS NULL
           AND valid_from <= ?
           AND (valid_until IS NULL OR valid_until >= ?)
         LIMIT 1`
      : `SELECT id, attested_holder_id, holder_display_name, attestation_source, attestation_version,
                company_authority_ref, valid_from, valid_until
         FROM brand_proof_holder_attestations
         WHERE site_id = ? AND jurisdiction = 'ID' AND registration_canonical = ?
           AND revoked_at IS NULL
           AND valid_from <= ?
           AND (valid_until IS NULL OR valid_until >= ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 1`;
    const params = requiredBinding && requiredBinding.attestationId
      ? [requiredBinding.attestationId, BRAND_PROOF_SITE_ID, proof.registration_canonical, todayJakarta, todayJakarta]
      : [BRAND_PROOF_SITE_ID, proof.registration_canonical, todayJakarta, todayJakarta];
    const row = await db.prepare(querySql).bind(...params).first();
    if (row && row.attested_holder_id) {
      if (requiredBinding && requiredBinding.attestationVersion && String(row.attestation_version || "v1") !== String(requiredBinding.attestationVersion)) {
        return { ok: false, reason: "attestation_revoked" };
      }
      if (normalizeName(row.holder_display_name) !== normalizeName(proof.holder_display_name)) {
        return { ok: false, reason: "letter_holder_name_mismatch" };
      }
      return {
        ok: true,
        attestation_id: String(row.id),
        attested_holder_id: String(row.attested_holder_id).trim(),
        attestation_source: String(row.attestation_source || "attested_db"),
        attestation_version: String(row.attestation_version || "v1"),
        company_authority_ref: row.company_authority_ref || null,
      };
    }
    if (requiredBinding && requiredBinding.attestationId) {
      return { ok: false, reason: "attestation_revoked" };
    }
  } catch {
    if (requiredBinding && requiredBinding.attestationId) {
      return { ok: false, reason: "attestation_revoked" };
    }
  }
  return { ok: false, reason: "letter_holder_link_missing" };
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
      `SELECT control_key, active_policy_version, activation_version, auto_enabled, hides_enabled,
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
      hidesEnabled: false,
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
  const routeApproved = Boolean(
    policy
    && policy.verifier_route === APPROVED_VERIFIER_ROUTE
    && policy.verifier_version === APPROVED_VERIFIER_VERSION,
  );
  const policyActive = Boolean(
    policy
    && Number(policy.enabled) === 1
    && !policy.suspended_at
    && !isTestPolicyBlocked
    && !suspendedPolicies.includes(policy.policy_version)
    && routeApproved,
  );
  const autoEnabled = Boolean(envAutoOn && Number(control.auto_enabled) === 1 && policyActive);
  const hidesEnabled = Boolean(autoEnabled && Number(control.hides_enabled) === 1);
  // Without that confirmation new work stops (F13).
  const capacityConfirmed = await isCapacityConfirmed(db);
  return {
    ok: true,
    capacityConfirmed,
    autoEnabled,
    hidesEnabled,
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
      if (requireCapacity && !(await isCapacityConfirmed(db))) return { ok: false, reason: "capacity_unconfirmed" };
      return { ok: false, reason: "storage_cap_exceeded" };
    }
    throw err;
  }
}

// Reconcile a lease after an infrastructure/parser failure with bounded retries (F01).
export async function releaseLeaseForInfraRetry(db, proofId, leaseToken, reasonCode, now = new Date()) {
  const safeCode = INFRA_REASON_CODES.has(String(reasonCode || "").trim().toLowerCase())
    ? String(reasonCode).trim().toLowerCase()
    : "verifier_subprocess_failed";
  const nowIso = sqlNowIso(now);
  const backoffIso = new Date(now.getTime() + BUDGET.INFRA_RETRY_BACKOFF_SECONDS * 1000).toISOString().replace("T", " ").slice(0, 19);
  const purgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);

  const proof = await db
    .prepare(`SELECT id, state, lease_token, infra_retry_count FROM brand_proofs WHERE id = ? LIMIT 1`)
    .bind(proofId)
    .first();
  if (!proof || proof.lease_token !== leaseToken || !["certificate_check", "letter_check"].includes(proof.state)) {
    return { ok: false, reason: "lease_conflict" };
  }
  const nextCount = Number(proof.infra_retry_count || 0) + 1;
  if (nextCount >= BUDGET.INFRA_MAX_RETRIES) {
    const res = await db.batch([
      db.prepare(
        `UPDATE brand_proofs
         SET state = 'unverified', reason_code = ?, infra_retry_count = ?,
             lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
             summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
         WHERE id = ? AND lease_token = ? AND state IN ('certificate_check', 'letter_check')`,
      ).bind(safeCode, nextCount, purgeAt, nowIso, proofId, leaseToken),
      db.prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
         WHERE proof_id = ? AND state IN ('reserved', 'stored')
           AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'unverified' AND bp.lease_token IS NULL)`,
      ).bind(nowIso, nowIso, proofId, proofId),
    ]);
    return { ok: Number(res[0]?.meta?.changes || 0) === 1, exhausted: true, retryCount: nextCount };
  }
  const upd = await db
    .prepare(
      `UPDATE brand_proofs
       SET reason_code = ?, infra_retry_count = ?,
           lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = ?,
           updated_at = ?
       WHERE id = ? AND lease_token = ? AND state IN ('certificate_check', 'letter_check')`,
    )
    .bind(safeCode, nextCount, backoffIso, nowIso, proofId, leaseToken)
    .run();
  return { ok: Number(upd?.meta?.changes || 0) === 1, exhausted: false, retryCount: nextCount, nextEligibleAt: backoffIso };
}

// Atomically reserve quota for starting a proof revision (F13).
export async function reserveStartQuota(db, accountUserId, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const day = utcDayString(now);
  const globalKey = `global:${day}`;
  const accountKey = `account:${accountUserId}:${day}`;
  const storageKey = "storage:global";
  const estReads = Number(options.estimatedReads ?? 50);
  const estWrites = Number(options.estimatedWrites ?? 15);
  const globalCap = Number(options.globalStartsCap ?? BUDGET.STARTS_GLOBAL_DAY);
  const accountCap = Number(options.accountStartsCap ?? BUDGET.STARTS_PER_ACCOUNT_DAY);

  const guardToken = decisionToken();
  const caps = laneCaps("intake");
  const stmts = [
    db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'global_day')`).bind(globalKey, day),
    db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'account_day')`).bind(accountKey, day),
    db.prepare(`INSERT OR IGNORE INTO brand_proof_quota_buckets (bucket_key, bucket_date, scope) VALUES (?, ?, 'storage')`).bind(storageKey, day),
    ...commitGuardStatements(
      db,
      guardToken,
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

  try {
    await db.batch(stmts);
    return { ok: true, globalKey, accountKey, storageKey, day, estReads, estWrites };
  } catch (err) {
    if (!/review_commit_guards|CHECK constraint/i.test(String(err))) {
      return { ok: false, reason: "quota_exceeded", retryAt: `${day}T23:59:59Z` };
    }
    if (!(await isCapacityConfirmed(db))) return { ok: false, reason: "capacity_unconfirmed" };
    const account = await db.prepare("SELECT starts_used FROM brand_proof_quota_buckets WHERE bucket_key = ?").bind(accountKey).first();
    const reason = Number(account?.starts_used || 0) >= accountCap ? "account_starts_exceeded" : "global_starts_exceeded";
    return { ok: false, reason, retryAt: `${day}T23:59:59Z` };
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

// Refund a start quota reservation when inserting the brand_proofs row fails (e.g. UNIQUE open revision; F13).
export async function refundStartQuota(db, quota) {
  if (!quota || !quota.ok) return;
  const estReads = Number(quota.estReads ?? 50);
  const estWrites = Number(quota.estWrites ?? 15);
  await db.batch([
    db.prepare(
      `UPDATE brand_proof_quota_buckets
       SET starts_used = MAX(0, starts_used - 1),
           d1_reads_used = MAX(0, d1_reads_used - ?),
           d1_writes_used = MAX(0, d1_writes_used - ?),
           updated_at = CURRENT_TIMESTAMP
       WHERE bucket_key = ?`,
    ).bind(estReads, estWrites, quota.globalKey),
    db.prepare(
      `UPDATE brand_proof_quota_buckets
       SET starts_used = MAX(0, starts_used - 1),
           updated_at = CURRENT_TIMESTAMP
       WHERE bucket_key = ?`,
    ).bind(quota.accountKey),
  ]).catch(() => {});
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
  // Enforce active mark dates & future permission_end for licensees (F06)
  const todayJakarta = jakartaTodayString(now);
  if (todayJakarta < fields.protection_start) {
    return { ok: false, status: 409, error: "TRADEMARK_NOT_YET_ACTIVE", reason: "trademark_not_yet_active" };
  }
  const markEndIso = computeEffectiveEndAtIso(fields.protection_end, null);
  if (!markEndIso || nowIso >= markEndIso) {
    return { ok: false, status: 409, error: "TRADEMARK_EXPIRED", reason: "trademark_expired" };
  }
  if (proof.grant_type === "licensee") {
    const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
    const reqUser = await db.prepare(`SELECT display_name FROM users WHERE id = ? LIMIT 1`).bind(proof.requester_user_id).first();
    const licCheck = validateLicenseScope({
      licenseeName: proof.grantee_account_ref,
      permittedOperation: proof.permitted_operation,
      territory: proof.territory,
      permissionEnd: proof.permission_end,
      actorDisplayName: reqUser?.display_name || "",
      actorCompanyNames: [listing?.company_name].filter(Boolean),
      todayJakarta,
    });
    if (!licCheck.ok) {
      return { ok: false, status: 409, error: licCheck.error, reason: licCheck.error === "PERMISSION_EXPIRED" ? "letter_expired" : "invalid_license_scope" };
    }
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
  });
  if (existingBase.receipt_sha256 !== receipt) {
    return { ok: false, status: 409, error: "CERTIFICATE_RECEIPT_MISMATCH" };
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

  const validOwnerRoleSql = proof.purpose === "badge"
    ? `AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = ? AND ur.role = 'franchisor' AND (ur.scope_type = 'network' OR ur.site_id = ?))
       AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id = ? AND ${PUBLIC_LISTING_PREDICATE})`
    : `AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id IS ? AND ${PUBLIC_LISTING_PREDICATE})`;
  const validOwnerRoleParams = proof.purpose === "badge"
    ? [proof.requester_user_id, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.publication_id, BRAND_PROOF_SITE_ID, proof.requester_user_id]
    : [proof.franchise_id, proof.publication_id, BRAND_PROOF_SITE_ID, proof.target_owner_user_id ?? null];

  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;
  const statements = [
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
           registration_canonical = ?,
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
      fields.registration_number, fields.registration_canonical,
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
  ];

  try {
    const res = await db.batch(statements);
    if (Number(res[0]?.meta?.changes || 0) !== 1 || Number(res[1]?.meta?.changes || 0) !== 1) {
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
      const reconciled = await db.prepare(`SELECT state, base_pdf_sha256, challenge_hash, operation_token FROM brand_proofs WHERE id = ? LIMIT 1`).bind(proofId).first();
      if (reconciled && reconciled.state === "awaiting_signature" && reconciled.base_pdf_sha256 === basePdfSha256 && reconciled.challenge_hash === challengeHash) {
        return { ok: true, replayed: true, proofId, state: "awaiting_signature", operationToken: reconciled.operation_token, baseFileId };
      }
    } catch {
      // Do NOT delete base PDF while outcome remains uncertain!
    }
    throw err;
  }
}

// Atomically commit a positive badge grant (F07/F10).
// Requires an active unexpired `letter_check` lease — never accepts unleased `awaiting_signature`!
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
  attestationId = null,
  attestationVersion = null,
  permissionEnd,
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
  if (proof.purpose !== "badge") return { ok: false, status: 409, error: "INVALID_PURPOSE" };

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
  const todayJakarta = jakartaTodayString(now);
  const certFields = toCertFields(storedFields(proof));
  if (!isRealIsoDate(certFields.protectionStart) || todayJakarta < certFields.protectionStart) {
    return { ok: false, status: 409, error: "TRADEMARK_NOT_YET_ACTIVE", reason: "trademark_not_yet_active" };
  }
  const effectiveEndAt = computeEffectiveEndAtIso(certFields.protectionEnd, permissionEnd || certFields.protectionEnd);
  if (!effectiveEndAt) {
    return { ok: false, status: 400, error: "INVALID_EXPIRY_DATE" };
  }
  if (nowIso >= effectiveEndAt) {
    return { ok: false, status: 409, error: "TRADEMARK_EXPIRED", reason: "trademark_expired" };
  }
  // Re-validate licensee scope at decision time (F06).
  if (proof.grant_type === "licensee") {
    const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
    const reqUser = await db.prepare(`SELECT display_name FROM users WHERE id = ? LIMIT 1`).bind(proof.requester_user_id).first();
    const licCheck = validateLicenseScope({
      licenseeName: proof.grantee_account_ref,
      permittedOperation: proof.permitted_operation,
      territory: proof.territory,
      permissionEnd: proof.permission_end,
      actorDisplayName: reqUser?.display_name || "",
      actorCompanyNames: [listing?.company_name].filter(Boolean),
      todayJakarta,
    });
    if (!licCheck.ok) {
      return { ok: false, status: 409, error: licCheck.error, reason: "invalid_license_scope" };
    }
  }
  // The result must name exactly what the lease handed out, and the listing must still be the one snapshotted.
  if (!snapshotDigest || snapshotDigest !== proof.snapshot_digest || await currentSnapshotDigest(db, proof) !== proof.snapshot_digest) {
    return { ok: false, status: 409, error: "SNAPSHOT_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  if (!attestationId || attestationId !== proof.attestation_id || !attestationVersion || attestationVersion !== proof.attestation_version) {
    return { ok: false, status: 409, error: "ATTESTATION_BINDING_MISMATCH", reason: "stale_snapshot" };
  }
  const facts = await decisionFacts(db, proof);
  if (facts.refusal) return facts.refusal;
  // Re-verify live non-revoked holder attestation at commit time (F07)!
  const holderLink = await resolveAttestedHolderLink(
    db,
    env,
    { ...proof, registration_canonical: certFields.registrationCanonical, holder_display_name: certFields.holderDisplayName },
    now,
    { attestationId, attestationVersion },
  );
  if (!holderLink.ok) {
    return { ok: false, status: 409, error: "ATTESTATION_REVOKED", reason: holderLink.reason || "attestation_revoked" };
  }
  const boundAttId = holderLink.attestation_id || null;
  const boundAttVer = holderLink.attestation_version || null;
  const attGuardSql = boundAttId
    ? `EXISTS (SELECT 1 FROM brand_proof_holder_attestations bpa WHERE bpa.id = ? AND bpa.attestation_version = ? AND bpa.site_id = ? AND bpa.jurisdiction = 'ID' AND bpa.registration_canonical = ? AND bpa.revoked_at IS NULL AND bpa.valid_from <= ? AND (bpa.valid_until IS NULL OR bpa.valid_until >= ?))`
    : "1 = 1";
  const attGuardParams = boundAttId
    ? [boundAttId, boundAttVer, BRAND_PROOF_SITE_ID, certFields.registrationCanonical, todayJakarta, todayJakarta]
    : [];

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
           attestation_id = COALESCE(?, attestation_id),
           attestation_version = COALESCE(?, attestation_version),
           certificate_sha256 = ?,
           signed_letter_sha256 = ?,
           jurisdiction = 'ID',
           registration_number = ?,
           registration_canonical = ?,
           cert_brand_name = ?,
           cert_class = ?,
           cert_goods_services = ?,
           holder_display_name = ?,
           protection_start = ?,
           protection_end = ?,
           permission_end = ?,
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
      boundAttId, boundAttVer,
      certificateSha256, signedLetterSha256,
      certFields.registrationNumber, certFields.registrationCanonical,
      certFields.brandName, certFields.trademarkClass, certFields.goodsServices,
      certFields.holderDisplayName, certFields.protectionStart, certFields.protectionEnd,
      permissionEnd || certFields.protectionEnd, effectiveEndAt,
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
      { proof_id: proofId, publication_id: proof.publication_id, franchise_id: proof.franchise_id, operation_token: opToken, registration_canonical: certFields.registrationCanonical },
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
        attGuardSql,
        `NOT EXISTS (SELECT 1 FROM brand_proof_registration_blocks b WHERE b.jurisdiction = 'ID' AND b.registration_canonical = ? AND b.site_id = ? AND b.resolved_at IS NULL)`,
        `EXISTS (SELECT 1 FROM brand_proof_files fc WHERE fc.proof_id = ? AND fc.role = 'certificate' AND fc.sha256 = ? AND fc.object_version IS NOT NULL AND fc.state IN ('stored','delete_pending','delete_failed','deleted'))`,
        `EXISTS (SELECT 1 FROM brand_proof_files fb WHERE fb.proof_id = ? AND fb.role = 'base_letter' AND fb.sha256 = ? AND fb.receipt_sha256 = ? AND fb.object_version IS NOT NULL AND fb.state IN ('stored','delete_pending','delete_failed','deleted'))`,
        `EXISTS (SELECT 1 FROM brand_proof_files fs WHERE fs.proof_id = ? AND fs.role = 'signed_letter' AND fs.sha256 = ? AND fs.object_version IS NOT NULL AND fs.state IN ('stored','delete_pending','delete_failed','deleted'))`,
        `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'granted' AND bp.operation_token = ? AND bp.lease_token IS NULL AND bp.jurisdiction = 'ID' AND bp.registration_canonical = ? AND bp.certificate_sha256 = ? AND bp.statement_digest = ? AND bp.base_pdf_sha256 = ? AND bp.signed_letter_sha256 = ? AND bp.snapshot_digest = ?)`,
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
        ...attGuardParams,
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
  ];

  try {
    const res = await db.batch(statements);
    if (
      Number(res[1]?.meta?.changes || 0) !== 1
      || Number(res[2]?.meta?.changes || 0) !== 1
      || Number(res[3]?.meta?.changes || 0) < 1
      || Number(res[7]?.meta?.changes || 0) !== 1
    ) {
      return { ok: false, status: 409, error: "PROOF_COMMIT_CONFLICT", reason: "stale_snapshot" };
    }
    return { ok: true, replayed: false, proofId, state: "granted", operationToken: opToken };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/UNIQUE|uq_brand_proofs_active_badge_reg/i.test(msg)) {
      return { ok: false, status: 409, error: "REGISTRATION_CONFLICT", reason: "registration_conflict" };
    }
    if (/review_commit_guards|CHECK constraint/i.test(msg)) {
      return { ok: false, status: 409, error: "PROOF_COMMIT_CONFLICT", reason: "stale_snapshot" };
    }
    throw err;
  }
}

// Atomically commit a proven-owner impostor takedown with full F07 + expiry guards (F09/F10).
export async function commitTakedownHide(db, {
  proofId,
  leaseToken = null,
  operationId = null,
  requestFingerprint = null,
  certificateSha256,
  basePdfSha256 = null,
  statementDigest = null,
  signedLetterSha256,
  snapshotDigest = null,
  attestationId = null,
  attestationVersion = null,
  now = new Date(),
  env = {},
}) {
  const control = await loadActiveProofControl(db, env);
  if (!control.hidesEnabled || !control.policy) {
    return { ok: false, status: 409, error: "PROOF_HIDES_DISABLED", reason: "disabled" };
  }
  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;
  const proof = await db.prepare(`SELECT * FROM brand_proofs WHERE id = ? LIMIT 1`).bind(proofId).first();
  if (!proof) return { ok: false, status: 404, error: "PROOF_NOT_FOUND" };
  if (proof.purpose !== "takedown" || proof.grant_type !== "takedown_owner") {
    return { ok: false, status: 409, error: "INVALID_TAKEDOWN_PURPOSE" };
  }
  if (!proof.requester_identity_id) {
    return { ok: false, status: 409, error: "IDENTITY_MISSING" };
  }
  const existingLock = await db.prepare(`SELECT proof_id, report_id, operation_token FROM brand_proof_takedown_locks WHERE proof_id = ? LIMIT 1`).bind(proofId).first();
  if (existingLock) {
    return { ok: false, status: 409, error: "TAKEDOWN_ALREADY_CONSUMED", reason: "replay" };
  }
  if (proof.state !== "letter_check") {
    return { ok: false, status: 409, error: "PROOF_STATE_CONFLICT", state: proof.state };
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
  const todayJakarta = jakartaTodayString(now);
  const certFields = toCertFields(storedFields(proof));
  if (!isRealIsoDate(certFields.protectionStart) || !isRealIsoDate(certFields.protectionEnd)) {
    return { ok: false, status: 400, error: "INVALID_EXPIRY_DATE" };
  }
  if (todayJakarta < certFields.protectionStart) {
    return { ok: false, status: 409, error: "TRADEMARK_NOT_YET_ACTIVE", reason: "trademark_not_yet_active" };
  }
  const markEndIso = computeEffectiveEndAtIso(certFields.protectionEnd, null);
  if (!markEndIso || nowIso >= markEndIso) {
    return { ok: false, status: 409, error: "TRADEMARK_EXPIRED", reason: "trademark_expired" };
  }
  // Check unresolved registration blocks BEFORE automatic hide (F09)!
  const regBlock = await db
    .prepare(
      `SELECT reason_code FROM brand_proof_registration_blocks
       WHERE jurisdiction = 'ID' AND registration_canonical = ? AND site_id = ? AND resolved_at IS NULL
       LIMIT 1`,
    )
    .bind(certFields.registrationCanonical, BRAND_PROOF_SITE_ID)
    .first();
  if (regBlock) {
    return { ok: false, status: 409, error: "REGISTRATION_BLOCKED", reason: "registration_blocked" };
  }
  // The result must name exactly what the lease handed out, and the listing must still be the one snapshotted.
  if (!snapshotDigest || snapshotDigest !== proof.snapshot_digest || await currentSnapshotDigest(db, proof) !== proof.snapshot_digest) {
    return { ok: false, status: 409, error: "SNAPSHOT_DIGEST_MISMATCH", reason: "stale_snapshot" };
  }
  if (!attestationId || attestationId !== proof.attestation_id || !attestationVersion || attestationVersion !== proof.attestation_version) {
    return { ok: false, status: 409, error: "ATTESTATION_BINDING_MISMATCH", reason: "stale_snapshot" };
  }
  const facts = await decisionFacts(db, proof);
  if (facts.refusal) return facts.refusal;
  // Re-verify live non-revoked holder attestation at hide time (F07/F09)!
  const holderLink = await resolveAttestedHolderLink(
    db,
    env,
    { ...proof, registration_canonical: certFields.registrationCanonical, holder_display_name: certFields.holderDisplayName },
    now,
    { attestationId, attestationVersion },
  );
  if (!holderLink.ok) {
    return { ok: false, status: 409, error: "ATTESTATION_REVOKED", reason: holderLink.reason || "attestation_revoked" };
  }
  const boundAttId = holderLink.attestation_id || null;
  const boundAttVer = holderLink.attestation_version || null;
  const attGuardSql = boundAttId
    ? `EXISTS (SELECT 1 FROM brand_proof_holder_attestations bpa WHERE bpa.id = ? AND bpa.attestation_version = ? AND bpa.site_id = ? AND bpa.jurisdiction = 'ID' AND bpa.registration_canonical = ? AND bpa.revoked_at IS NULL AND bpa.valid_from <= ? AND (bpa.valid_until IS NULL OR bpa.valid_until >= ?))`
    : "1 = 1";
  const attGuardParams = boundAttId
    ? [boundAttId, boundAttVer, BRAND_PROOF_SITE_ID, certFields.registrationCanonical, todayJakarta, todayJakarta]
    : [];

  const targetGrant = await db
    .prepare(`SELECT id FROM brand_proofs WHERE site_id = ? AND publication_id = ? AND purpose = 'badge' AND state = 'granted' LIMIT 1`)
    .bind(BRAND_PROOF_SITE_ID, proof.publication_id)
    .first();
  if (targetGrant) {
    return { ok: false, status: 409, error: "CONFLICTING_CHECKED_RIGHT", reason: "dispute_requested" };
  }

  const opToken = decisionToken();
  const guardToken = decisionToken();
  const reportId = `bp-rep-${opToken.slice(9, 29)}`;
  const safeDetail = `Penyembunyian otomatis berdasarkan bukti merek tersertifikasi (${certFields.registrationNumber}, kelas ${certFields.trademarkClass}).`;
  const summaryPurgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);

  const statements = [
    db.prepare(
      `UPDATE brand_proof_challenges
       SET consumed_at = ?, consumed_operation_token = ?
       WHERE proof_id = ? AND challenge_hash = ? AND consumed_at IS NULL AND expires_at >= ?
         AND base_pdf_sha256 = ? AND statement_digest = ?`,
    ).bind(nowIso, opToken, proofId, proof.challenge_hash, nowIso, proof.base_pdf_sha256, proof.statement_digest),
    db.prepare(
      `INSERT INTO listing_reports (id, site_id, franchise_id, publication_id, reason, detail, handled_at, handled_by, operation_token)
       SELECT ?, ?, ?, ?, 'merek_tanpa_izin', ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
         AND NOT EXISTS (
           SELECT 1 FROM brand_proofs bp_c
           WHERE bp_c.site_id = ? AND bp_c.publication_id = ? AND bp_c.purpose = 'badge' AND bp_c.state = 'granted'
         )
         AND EXISTS (
           SELECT 1 FROM franchise_site_publications p
           JOIN franchises f ON f.id = p.franchise_id
           WHERE p.id = ? AND p.site_id = ? AND p.franchise_id = ? AND p.slug = ?
             AND p.publication_status = 'published' AND f.owner_user_id IS ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM brand_proof_registration_blocks b
           WHERE b.jurisdiction = 'ID' AND b.registration_canonical = ? AND b.site_id = ? AND b.resolved_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM listing_moderation_holds mh
           WHERE mh.publication_id = ? AND mh.cleared_at IS NULL
         )`,
    ).bind(
      reportId, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.publication_id, safeDetail, nowIso, proof.requester_user_id, opToken,
      proof.requester_user_id,
      BRAND_PROOF_SITE_ID, proof.publication_id,
      proof.publication_id, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.target_slug, proof.target_owner_user_id ?? null,
      certFields.registrationCanonical, BRAND_PROOF_SITE_ID,
      proof.publication_id,
    ),
    db.prepare(
      `UPDATE franchise_site_publications
       SET publication_status = 'hidden',
           first_published_at = COALESCE(first_published_at, CURRENT_TIMESTAMP),
           updated_at = ?
       WHERE id = ? AND site_id = ? AND franchise_id = ? AND slug = ? AND publication_status = 'published'
         AND EXISTS (SELECT 1 FROM brand_proof_generations g WHERE g.site_id = ? AND g.publication_id = ? AND g.generation = ?)
         AND NOT EXISTS (SELECT 1 FROM brand_proofs bp_c WHERE bp_c.site_id = ? AND bp_c.publication_id = ? AND bp_c.purpose = 'badge' AND bp_c.state = 'granted')
         AND NOT EXISTS (SELECT 1 FROM brand_proof_registration_blocks b WHERE b.jurisdiction = 'ID' AND b.registration_canonical = ? AND b.site_id = ? AND b.resolved_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = ? AND mh.cleared_at IS NULL)`,
    ).bind(
      nowIso, proof.publication_id, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.target_slug,
      BRAND_PROOF_SITE_ID, proof.publication_id, Number(proof.material_generation),
      BRAND_PROOF_SITE_ID, proof.publication_id,
      certFields.registrationCanonical, BRAND_PROOF_SITE_ID,
      proof.publication_id,
    ),
    db.prepare(
      `INSERT INTO listing_moderation_holds (
         publication_id, site_id, franchise_id, report_id, reason, created_by, created_at, cleared_at, cleared_by, operation_token
       ) SELECT ?, ?, ?, ?, 'brand_proof_takedown_hidden', ?, ?, NULL, NULL, ?
         WHERE NOT EXISTS (SELECT 1 FROM listing_moderation_holds existing WHERE existing.publication_id = ? AND existing.cleared_at IS NULL)
           AND EXISTS (SELECT 1 FROM listing_reports lr WHERE lr.id = ? AND lr.operation_token = ?)
           AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id = ? AND p.publication_status = 'hidden')
       ON CONFLICT(publication_id) DO UPDATE SET
         site_id = excluded.site_id, franchise_id = excluded.franchise_id, report_id = excluded.report_id,
         reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at,
         cleared_at = NULL, cleared_by = NULL, operation_token = excluded.operation_token
       WHERE listing_moderation_holds.cleared_at IS NOT NULL`,
    ).bind(proof.publication_id, BRAND_PROOF_SITE_ID, proof.franchise_id, reportId, proof.requester_user_id, nowIso, opToken, proof.publication_id, reportId, opToken, proof.publication_id),
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'hidden',
           reason_code = NULL,
           operation_token = ?,
           stage2_operation_id = ?,
           stage2_fingerprint = ?,
           attestation_id = COALESCE(?, attestation_id),
           attestation_version = COALESCE(?, attestation_version),
           certificate_sha256 = ?,
           signed_letter_sha256 = ?,
           jurisdiction = 'ID',
           registration_number = ?,
           registration_canonical = ?,
           cert_brand_name = ?,
           cert_class = ?,
           cert_goods_services = ?,
           holder_display_name = ?,
           protection_start = ?,
           protection_end = ?,
           report_id = ?,
           decision_at = ?,
           actor_user_id = ?,
           lease_token = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_eligible_at = NULL,
           summary_purge_due_at = COALESCE(summary_purge_due_at, ?),
           updated_at = ?
       WHERE id = ? AND state = 'letter_check' AND lease_token = ? AND lease_expires_at >= ?
         AND material_generation = ? AND activation_version = ?
         AND EXISTS (SELECT 1 FROM listing_reports lr WHERE lr.id = ? AND lr.operation_token = ?)
         AND EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = ? AND mh.cleared_at IS NULL AND mh.operation_token = ?)`,
    ).bind(
      opToken, operationId || opToken, requestFingerprint || null,
      boundAttId, boundAttVer,
      certificateSha256, signedLetterSha256,
      certFields.registrationNumber, certFields.registrationCanonical,
      certFields.brandName, certFields.trademarkClass, certFields.goodsServices,
      certFields.holderDisplayName, certFields.protectionStart, certFields.protectionEnd,
      reportId, nowIso, proof.requester_user_id, summaryPurgeAt, nowIso,
      proofId, leaseToken, nowIso,
      Number(proof.material_generation), control.activationVersion,
      reportId, opToken, proof.publication_id, opToken,
    ),
    db.prepare(
      `INSERT INTO brand_proof_takedown_locks (proof_id, publication_id, site_id, report_id, operation_token, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM listing_reports lr WHERE lr.id = ? AND lr.operation_token = ?)
         AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'hidden' AND bp.operation_token = ?)`,
    ).bind(proofId, proof.publication_id, BRAND_PROOF_SITE_ID, reportId, opToken, nowIso, reportId, opToken, proofId, opToken),
    guardedAuditStatement(
      db,
      `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'hidden' AND bp.operation_token = ?)`,
      [proofId, opToken],
      "brand_proof.takedown_hidden",
      "brand_proofs",
      proofId,
      { proof_id: proofId, report_id: reportId, publication_id: proof.publication_id, franchise_id: proof.franchise_id, operation_token: opToken, provenance: "automatic_certified_holder" },
      proof.requester_user_id,
    ),
    ...siteRebuildStatements(db, {
      siteId: BRAND_PROOF_SITE_ID,
      franchiseId: proof.franchise_id,
      reason: "moderation_listing_hidden",
      entityType: "franchise_site_publications",
      entityId: proof.publication_id,
      actorUserId: proof.requester_user_id,
      source: "brand_proof_takedown",
      exactCoalesce: true,
      metadata: { proof_id: proofId, report_id: reportId, publication_id: proof.publication_id, slug: proof.target_slug, operation_token: opToken },
      guardSql: `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'hidden' AND bp.operation_token = ?)`,
      guardParams: [proofId, opToken],
    }),
    rebuildReceiptStatement(db, {
      proofId,
      operationToken: opToken,
      effect: "hidden",
      reason: "moderation_listing_hidden",
      franchiseId: proof.franchise_id,
      entityType: "franchise_site_publications",
      entityId: proof.publication_id,
    }),
    db.prepare(
      `UPDATE brand_proof_files SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
       WHERE proof_id = ? AND state IN ('reserved', 'stored')`,
    ).bind(nowIso, nowIso, proofId),
    db.prepare(
      `UPDATE brand_proof_files SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
       WHERE proof_id = ? AND state = 'put_in_flight'`,
    ).bind(nowIso, nowIso, proofId),
    ...commitGuardStatements(
      db,
      guardToken,
      `${ACCOUNT_NOT_BLOCKED_SQL}
       AND EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = ? AND c.auto_enabled = 1 AND c.hides_enabled = 1 AND c.activation_version = ? AND c.active_policy_version = ? AND ${qualifiedPolicyGuardSql("c")})
       AND ${attGuardSql}
       AND NOT EXISTS (SELECT 1 FROM brand_proof_registration_blocks b WHERE b.jurisdiction = 'ID' AND b.registration_canonical = ? AND b.site_id = ? AND b.resolved_at IS NULL)
       AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = ? AND ui.user_id = ? AND ui.revoked_at IS NULL)
       AND EXISTS (SELECT 1 FROM brand_proof_files fc WHERE fc.proof_id = ? AND fc.role = 'certificate' AND fc.sha256 = ? AND fc.object_version IS NOT NULL AND fc.state IN ('stored','delete_pending','delete_failed','deleted'))
       AND EXISTS (SELECT 1 FROM brand_proof_files fb WHERE fb.proof_id = ? AND fb.role = 'base_letter' AND fb.sha256 = ? AND fb.receipt_sha256 = ? AND fb.object_version IS NOT NULL AND fb.state IN ('stored','delete_pending','delete_failed','deleted'))
       AND EXISTS (SELECT 1 FROM brand_proof_files fs WHERE fs.proof_id = ? AND fs.role = 'signed_letter' AND fs.sha256 = ? AND fs.object_version IS NOT NULL AND fs.state IN ('stored','delete_pending','delete_failed','deleted'))
       AND EXISTS (SELECT 1 FROM listing_reports lr WHERE lr.id = ? AND lr.operation_token = ?)
       AND EXISTS (SELECT 1 FROM franchise_site_publications p WHERE p.id = ? AND p.publication_status = 'hidden')
       AND EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = ? AND mh.cleared_at IS NULL AND mh.operation_token = ?)
       AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'hidden' AND bp.operation_token = ? AND bp.lease_token IS NULL AND bp.certificate_sha256 = ? AND bp.base_pdf_sha256 = ? AND bp.statement_digest = ? AND bp.signed_letter_sha256 = ? AND bp.snapshot_digest = ?)
       AND EXISTS (SELECT 1 FROM brand_proof_challenges ch WHERE ch.proof_id = ? AND ch.consumed_operation_token = ? AND ch.base_pdf_sha256 = ? AND ch.statement_digest = ?)
       AND EXISTS (SELECT 1 FROM site_rebuild_requests sr WHERE sr.site_id = ? AND sr.reason = 'moderation_listing_hidden' AND sr.franchise_id IS ? AND sr.entity_type IS 'franchise_site_publications' AND sr.entity_id IS ? AND sr.status IN ('pending', 'failed_retryable'))
       AND EXISTS (SELECT 1 FROM brand_proof_rebuild_receipts rr WHERE rr.proof_id = ? AND rr.operation_token = ? AND rr.effect = 'hidden')`,
      [
        proof.requester_user_id,
        BRAND_PROOF_SITE_ID, control.activationVersion, control.policy.policy_version,
        control.policy.policy_version, allowTestPins,
        ...attGuardParams,
        certFields.registrationCanonical, BRAND_PROOF_SITE_ID,
        proof.requester_identity_id, proof.requester_user_id,
        proofId, certificateSha256,
        proofId, proof.base_pdf_sha256, facts.receipt,
        proofId, signedLetterSha256,
        reportId, opToken,
        proof.publication_id,
        proof.publication_id, opToken,
        proofId, opToken, certificateSha256, proof.base_pdf_sha256, proof.statement_digest, signedLetterSha256, snapshotDigest,
        proofId, opToken, proof.base_pdf_sha256, proof.statement_digest,
        BRAND_PROOF_SITE_ID, proof.franchise_id, proof.publication_id,
        proofId, opToken,
      ],
    ),
  ];

  try {
    const res = await db.batch(statements);
    if (
      Number(res[0]?.meta?.changes || 0) !== 1
      || Number(res[1]?.meta?.changes || 0) !== 1
      || Number(res[2]?.meta?.changes || 0) < 1
      || Number(res[3]?.meta?.changes || 0) !== 1
      || Number(res[4]?.meta?.changes || 0) !== 1
      || Number(res[10]?.meta?.changes || 0) !== 1
    ) {
      return { ok: false, status: 409, error: "TAKEDOWN_CONFLICT", reason: "stale_snapshot" };
    }
    return { ok: true, proofId, reportId, state: "hidden", operationToken: opToken };
  } catch (err) {
    if (/review_commit_guards|CHECK constraint|UNIQUE/i.test(String(err))) {
      return { ok: false, status: 409, error: "TAKEDOWN_CONFLICT", reason: "stale_snapshot" };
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
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'cancelled', reason_code = 'withdrawn_parent',
           lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
           summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
       WHERE site_id = ? AND publication_id = ?
         AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')`,
    ).bind(summaryPurgeAt, nowIso, BRAND_PROOF_SITE_ID, proof.publication_id),
    ...(proof.registration_canonical ? [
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
           WHERE id IN (${tPh}) AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')`,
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
      ]);
      timedOutRevisions = Number(res[0]?.meta?.changes || 0);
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
           grantee_account_ref = NULL,
           permitted_operation = NULL,
           territory = NULL,
           statement_digest = NULL,
           base_pdf_sha256 = NULL,
           certificate_sha256 = NULL,
           signed_letter_sha256 = NULL,
           challenge_hash = NULL,
           stage1_operation_id = NULL,
           stage1_fingerprint = NULL,
           stage2_operation_id = NULL,
           stage2_fingerprint = NULL,
           summary_purge_due_at = NULL,
           updated_at = ?
       WHERE id IN (${ph})`,
    ).bind(nowIso, ...ids),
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
