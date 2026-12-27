import { DECLARATION_VERSION, ruleLink } from "../src/lib/listing-rules.js";
import { normalizeStpwNumber } from "../src/lib/listing-disclosure.js";
import { resolveWhatsappPair } from "./_phone-dial.js";
import { HAKI_STATUS_VALUES, ROYALTY_BASIS_VALUES } from "./_shared-schemas.js";

export const DECLARATION_MISSING_MESSAGE = "Centang kedua pernyataan sebelum mengirim.";

export class TypedFormError extends Error {
  constructor(code, status, message, field = null, fieldErrors = null) {
    super(message || code);
    this.name = "TypedFormError";
    this.code = code;
    this.status = status;
    this.field = field;
    this.fieldErrors = fieldErrors || (field ? { [field]: message } : null);
  }
}

export function isTypedFormError(error) {
  return error instanceof TypedFormError
    || Boolean(error && typeof error === "object" && error.name === "TypedFormError" && typeof error.code === "string" && typeof error.status === "number");
}

export const OFFERED_CATEGORIES = [
  "Makanan & Minuman",
  "Retail & Minimarket",
  "Jasa & Layanan",
  "Otomotif",
  "Kesehatan & Kecantikan",
];

export const BRAND_FORM_KEYS = new Set([
  "form_type", "test_action", "is_test_data",
  "brand_name", "company_name", "category", "pic_name", "email_contact", "country_code", "whatsapp",
  "brand_country", "target_market", "city_origin", "website_url", "instagram_url", "facebook_url", "tiktok_url",
  "youtube_url", "linkedin_url", "unclaimed_id",
  "year_established", "haki_status", "haki_number", "nib_number", "stpw_number",
  "outlet_type", "min_capital", "total_investment_value", "fee_license", "fee_capex", "fee_construction",
  "working_capital_idr", "additional_cost_notes", "location_requirement", "min_area_sqm", "min_staff_count",
  "setup_duration_days", "rent_cost", "estimated_bep_months", "estimated_bep_min_months", "estimated_bep_max_months",
  "omzet_monthly_idr", "omzet_monthly_min_idr", "omzet_monthly_max_idr", "net_profit_percent",
  "net_profit_monthly_min_idr", "net_profit_monthly_max_idr", "royalty_percent", "royalty_basis",
  "short_desc", "full_desc", "support_system", "logo_url", "cover_url", "gallery_urls", "video_url",
  "proposal_url", "pkg_name_1", "pkg_price_1", "pkg_desc_1",
  "declare_authority", "declare_truth", "wording_version",
]);

export const FORBIDDEN_BODY_KEYS = [
  "actor", "actor_id", "actor_user_id", "user", "user_id", "owner_user_id", "owner",
  "created_at", "updated_at", "declared_at", "now", "time", "timestamp",
  "tier", "verification_tier", "verification", "verified", "is_verified",
  "publication_status", "publication", "published", "published_at", "is_published", "first_published_at",
  "status", "review_status", "decision_token", "reviewed_by_user_id", "reviewed_at",
  "site_id", "source_site_id", "franchise_id", "profile_id", "public_id", "attempt_id",
];

const FORBIDDEN_SET = new Set(FORBIDDEN_BODY_KEYS);

function fieldError(field, message) {
  return new TypedFormError("VALIDATION_ERROR", 400, message, field, { [field]: message });
}

export function rejectForbiddenKeys(data) {
  for (const key of Object.keys(data)) {
    if (FORBIDDEN_SET.has(key)) {
      throw new TypedFormError("UNEXPECTED_FIELD", 400, `Kolom tidak diizinkan: ${key}`, key);
    }
  }
}

export function validateClosedFormKeys(data, options = {}) {
  const allowed = options.allowedKeys || BRAND_FORM_KEYS;
  for (const key of Object.keys(data)) {
    if (FORBIDDEN_SET.has(key)) {
      throw new TypedFormError("UNEXPECTED_FIELD", 400, `Kolom tidak diizinkan: ${key}`, key);
    }
    if (!allowed.has(key)) {
      throw new TypedFormError("UNEXPECTED_FIELD", 400, `Kolom tidak dikenali: ${key}`, key);
    }
    const value = data[key];
    if (value !== null && value !== undefined && !["string", "number", "boolean"].includes(typeof value)) {
      throw new TypedFormError("INVALID_FIELD_TYPE", 400, `Nilai kolom ${key} tidak valid.`, key);
    }
  }
}

export function assertDeclarationFields(data) {
  for (const [field, code] of [["declare_authority", "DECLARATION_REQUIRED"], ["declare_truth", "DECLARATION_REQUIRED"]]) {
    const value = data[field];
    if (value === undefined || value === null) {
      throw new TypedFormError(code, 400, DECLARATION_MISSING_MESSAGE, field);
    }
    if (typeof value !== "boolean") {
      throw new TypedFormError("DECLARATION_INVALID", 400, DECLARATION_MISSING_MESSAGE, field);
    }
    if (value !== true) {
      throw new TypedFormError(code, 400, DECLARATION_MISSING_MESSAGE, field);
    }
  }
  const version = data.wording_version;
  if (typeof version !== "string" || !version.trim()) {
    throw new TypedFormError("WORDING_VERSION_REQUIRED", 400, DECLARATION_MISSING_MESSAGE, "wording_version");
  }
  if (version !== DECLARATION_VERSION) {
    throw new TypedFormError(
      "WORDING_VERSION_CHANGED",
      409,
      "Teks pernyataan telah diperbarui. Centang ulang kedua pernyataan sebelum mengirim.",
      "wording_version",
    );
  }
  return { wording_version: DECLARATION_VERSION };
}

function asText(value, field, { max, min = 0, required = false }) {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") {
    throw fieldError(field, `Nilai ${field} harus berupa teks.`);
  }
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) {
    if (required) throw fieldError(field, `${field} wajib diisi.`);
    return "";
  }
  if (text.length < min) throw fieldError(field, `${field} minimal ${min} karakter.`);
  if (text.length > max) throw fieldError(field, `${field} maksimal ${max} karakter.`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw fieldError(field, `Nilai ${field} berisi karakter yang tidak diizinkan.`);
  }
  return text;
}

function parseRupiah(value, field, { required = false, positive = false, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null) value = "";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw fieldError(field, `Nilai ${field} harus angka bulat.`);
    if (value < 0 || (positive && value <= 0)) throw fieldError(field, `Nilai ${field} tidak valid.`);
    if (value > max) throw fieldError(field, `Nilai ${field} terlalu besar.`);
    return value;
  }
  if (typeof value !== "string") throw fieldError(field, `Nilai ${field} tidak valid.`);
  const text = value.trim();
  if (!text) {
    if (required) throw fieldError(field, `${field} wajib diisi.`);
    return null;
  }
  if (!/^(?:Rp\s?)?(?:\d+|\d{1,3}(?:\.\d{3})+)$/.test(text)) {
    throw fieldError(field, `Format rupiah ${field} tidak valid. Gunakan angka, contoh 1000000 atau 1.000.000.`);
  }
  const digits = text.replace(/^Rp\s?/i, "").replace(/\./g, "");
  const amount = Number(digits);
  if (!Number.isSafeInteger(amount) || amount < 0 || (positive && amount <= 0)) {
    throw fieldError(field, `Nilai ${field} tidak valid.`);
  }
  if (amount > max) throw fieldError(field, `Nilai ${field} terlalu besar.`);
  return amount;
}

function parseOptionalInt(value, field, { min = 0, max = 1_000_000_000 } = {}) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw fieldError(field, `Nilai ${field} harus angka bulat.`);
    if (value < min || value > max) throw fieldError(field, `Nilai ${field} di luar rentang.`);
    return value;
  }
  if (typeof value !== "string") throw fieldError(field, `Nilai ${field} tidak valid.`);
  const text = value.trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw fieldError(field, `Nilai ${field} harus angka bulat.`);
  const amount = Number(text);
  if (!Number.isSafeInteger(amount)) throw fieldError(field, `Nilai ${field} tidak valid.`);
  if (amount < min || amount > max) throw fieldError(field, `Nilai ${field} di luar rentang.`);
  return amount;
}

function parseOptionalPercent(value, field) {
  if (value === undefined || value === null || value === "") return null;
  let text;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw fieldError(field, `Nilai ${field} tidak valid.`);
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim().replace(",", ".");
    if (!text) return null;
  } else {
    throw fieldError(field, `Nilai ${field} tidak valid.`);
  }
  if (!/^-?\d{1,3}(?:\.\d{1,4})?$/.test(text)) throw fieldError(field, `Format ${field} tidak valid.`);
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount < 0 || amount > 100) throw fieldError(field, `Nilai ${field} harus antara 0 dan 100.`);
  return amount;
}

function normalizeHttpUrl(value, field, { required = false, max = 1000 } = {}) {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") throw fieldError(field, `URL ${field} tidak valid.`);
  const text = value.trim();
  if (!text) {
    if (required) throw fieldError(field, `URL ${field} wajib diisi.`);
    return "";
  }
  if (text.length > max) throw fieldError(field, `URL ${field} terlalu panjang.`);
  if (/[\u0000-\u001f\u007f"<>\\]/.test(text)) throw fieldError(field, `URL ${field} tidak valid.`);
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw fieldError(field, `URL ${field} tidak valid. Gunakan alamat http:// atau https://.`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw fieldError(field, `URL ${field} harus http:// atau https://.`);
  }
  return parsed.toString();
}

function normalizeEmail(value) {
  const text = asText(value, "email_contact", { max: 254, required: true }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text)) {
    throw fieldError("email_contact", "Format email tidak valid. Contoh: nama@domain.com.");
  }
  return text;
}

function normalizePhoneNumber(value, countryCode) {
  const resolved = resolveWhatsappPair(value, countryCode);
  if (!resolved.ok) {
    throw fieldError(resolved.field, resolved.message);
  }
  return { whatsapp: resolved.whatsapp, country_code: resolved.country_code };
}

function assertNoWaralabaClaim(fields, stpwNumber) {
  if (stpwNumber) return;
  const targets = [
    ["brand_name", "nama brand"],
    ["short_desc", "deskripsi singkat"],
    ["full_desc", "tentang brand"],
    ["support_system", "dukungan"],
    ["location_requirement", "kriteria lokasi"],
    ["additional_cost_notes", "catatan biaya"],
    ["outlet_type", "tipe outlet"],
    ["pkg_name_1", "nama paket"],
    ["pkg_desc_1", "deskripsi paket"],
  ];
  for (const [field, label] of targets) {
    const text = String(fields[field] || "");
    if (/\bwaralaba\b/i.test(text)) {
      throw fieldError(
        field,
        `Tanpa nomor STPW, ${label} tidak boleh memakai kata "waralaba". Tambahkan nomor STPW atau ganti kata tersebut. Lihat aturan di ${ruleLink("waralaba-dan-stpw")}.`,
      );
    }
  }
}

export function validateBrandSubmission(data, now = new Date()) {
  validateClosedFormKeys(data);
  const currentYear = Number.isInteger(now?.getFullYear?.()) ? now.getFullYear() : new Date().getFullYear();

  const brandName = asText(data.brand_name, "brand_name", { max: 180, min: 3, required: true });
  const companyName = asText(data.company_name, "company_name", { max: 180, min: 3, required: true });
  const picName = asText(data.pic_name, "pic_name", { max: 120, min: 3, required: true });

  const category = asText(data.category, "category", { max: 120, required: true });
  if (!OFFERED_CATEGORIES.includes(category)) {
    throw fieldError("category", "Pilih kategori yang tersedia di daftar.");
  }

  const year = parseOptionalInt(data.year_established, "year_established", { min: 1900, max: currentYear });
  if (year === null) throw fieldError("year_established", "Tahun berdiri wajib diisi.");
  if (year < 1900 || year > currentYear) throw fieldError("year_established", "Tahun berdiri tidak valid.");

  const hakiStatus = asText(data.haki_status, "haki_status", { max: 20 });
  if (!HAKI_STATUS_VALUES.includes(hakiStatus)) {
    throw fieldError("haki_status", "Pilih status HAKI yang tersedia.");
  }
  const hakiNumber = asText(data.haki_number, "haki_number", { max: 120 });
  const nibNumber = asText(data.nib_number, "nib_number", { max: 64 });

  const rawStpw = data.stpw_number;
  let stpwNumber = null;
  if (rawStpw !== undefined && rawStpw !== null && rawStpw !== "") {
    if (typeof rawStpw !== "string") throw fieldError("stpw_number", "Nomor STPW harus berupa teks.");
    if (rawStpw.trim() === "") throw fieldError("stpw_number", "Nomor STPW tidak boleh hanya spasi.");
    if (rawStpw.length > 100) throw fieldError("stpw_number", "Nomor STPW maksimal 100 karakter.");
    if (/[\u0000-\u001f\u007f<>"']/.test(rawStpw)) throw fieldError("stpw_number", "Nomor STPW berisi karakter yang tidak diizinkan.");
    stpwNumber = normalizeStpwNumber(rawStpw);
    if (!stpwNumber) throw fieldError("stpw_number", "Format nomor STPW tidak valid.");
  }

  const minCapital = parseRupiah(data.min_capital, "min_capital", { required: true, positive: true, max: 1_000_000_000_000_000 });
  const totalInvestment = parseRupiah(data.total_investment_value, "total_investment_value", { max: 1_000_000_000_000_000 });
  const feeLicense = parseRupiah(data.fee_license, "fee_license", { max: 1_000_000_000_000_000 });
  const feeCapex = parseRupiah(data.fee_capex, "fee_capex", { max: 1_000_000_000_000_000 });
  const feeConstruction = parseRupiah(data.fee_construction, "fee_construction", { max: 1_000_000_000_000_000 });
  const workingCapital = parseRupiah(data.working_capital_idr, "working_capital_idr", { max: 1_000_000_000_000_000 });
  const omzet = parseRupiah(data.omzet_monthly_idr, "omzet_monthly_idr", { max: 1_000_000_000_000_000 });
  const omzetMin = parseRupiah(data.omzet_monthly_min_idr, "omzet_monthly_min_idr", { max: 1_000_000_000_000_000 });
  const omzetMax = parseRupiah(data.omzet_monthly_max_idr, "omzet_monthly_max_idr", { max: 1_000_000_000_000_000 });
  const profitMin = parseRupiah(data.net_profit_monthly_min_idr, "net_profit_monthly_min_idr", { max: 1_000_000_000_000_000 });
  const profitMax = parseRupiah(data.net_profit_monthly_max_idr, "net_profit_monthly_max_idr", { max: 1_000_000_000_000_000 });
  if (omzetMin !== null && omzetMax !== null && omzetMin > omzetMax) {
    throw fieldError("omzet_monthly_min_idr", "Omzet minimum tidak boleh lebih besar dari maksimum.");
  }
  if (profitMin !== null && profitMax !== null && profitMin > profitMax) {
    throw fieldError("net_profit_monthly_min_idr", "Laba minimum tidak boleh lebih besar dari maksimum.");
  }

  const bep = parseOptionalInt(data.estimated_bep_months, "estimated_bep_months", { min: 0, max: 1200 });
  const bepMin = parseOptionalInt(data.estimated_bep_min_months, "estimated_bep_min_months", { min: 0, max: 1200 });
  const bepMax = parseOptionalInt(data.estimated_bep_max_months, "estimated_bep_max_months", { min: 0, max: 1200 });
  if (bepMin !== null && bepMax !== null && bepMin > bepMax) {
    throw fieldError("estimated_bep_min_months", "BEP minimum tidak boleh lebih besar dari maksimum.");
  }
  const area = parseOptionalInt(data.min_area_sqm, "min_area_sqm", { min: 0, max: 1_000_000 });
  const staff = parseOptionalInt(data.min_staff_count, "min_staff_count", { min: 0, max: 100_000 });
  const setupDays = parseOptionalInt(data.setup_duration_days, "setup_duration_days", { min: 0, max: 36_500 });
  const netProfitPercent = parseOptionalPercent(data.net_profit_percent, "net_profit_percent");
  const royaltyPercent = parseOptionalPercent(data.royalty_percent, "royalty_percent");
  let royaltyBasis = asText(data.royalty_basis, "royalty_basis", { max: 40 }).toLowerCase();
  if (royaltyBasis && !ROYALTY_BASIS_VALUES.includes(royaltyBasis)) {
    throw fieldError("royalty_basis", "Dasar royalti tidak dikenali.");
  }
  if (!royaltyBasis) royaltyBasis = "";

  const shortDesc = asText(data.short_desc, "short_desc", { max: 400 });
  const fullDesc = asText(data.full_desc, "full_desc", { max: 12000, required: true });
  const supportSystem = asText(data.support_system, "support_system", { max: 4000 });
  const locationRequirement = asText(data.location_requirement, "location_requirement", { max: 500 });
  const additionalCostNotes = asText(data.additional_cost_notes, "additional_cost_notes", { max: 1000 });
  const rentCost = asText(data.rent_cost, "rent_cost", { max: 240 });
  const cityOrigin = asText(data.city_origin, "city_origin", { max: 120 });
  const brandCountry = asText(data.brand_country, "brand_country", { max: 80 });
  const targetMarket = asText(data.target_market, "target_market", { max: 180 });
  const outletType = asText(data.outlet_type, "outlet_type", { max: 120 });
  const pkgName = asText(data.pkg_name_1, "pkg_name_1", { max: 180 });
  const pkgDesc = asText(data.pkg_desc_1, "pkg_desc_1", { max: 2000 });
  const pkgPrice = parseRupiah(data.pkg_price_1, "pkg_price_1", { max: 1_000_000_000_000_000 });

  const logoUrl = normalizeHttpUrl(data.logo_url, "logo_url", { required: true });
  const coverUrl = normalizeHttpUrl(data.cover_url, "cover_url");
  const videoUrl = normalizeHttpUrl(data.video_url, "video_url");
  const proposalUrl = normalizeHttpUrl(data.proposal_url, "proposal_url");
  const websiteUrl = normalizeHttpUrl(data.website_url, "website_url");
  const instagramUrl = normalizeHttpUrl(data.instagram_url, "instagram_url");
  const facebookUrl = normalizeHttpUrl(data.facebook_url, "facebook_url");
  const tiktokUrl = normalizeHttpUrl(data.tiktok_url, "tiktok_url");
  const youtubeUrl = normalizeHttpUrl(data.youtube_url, "youtube_url");
  const linkedinUrl = normalizeHttpUrl(data.linkedin_url, "linkedin_url");

  let galleryUrls = "";
  if (data.gallery_urls !== undefined && data.gallery_urls !== null && String(data.gallery_urls).trim() !== "") {
    if (typeof data.gallery_urls !== "string") throw fieldError("gallery_urls", "URL galeri tidak valid.");
    const lines = data.gallery_urls.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 20) throw fieldError("gallery_urls", "Maksimal 20 URL galeri.");
    const normalizedLines = lines.map((line) => normalizeHttpUrl(line, "gallery_urls", { max: 1000 }));
    galleryUrls = normalizedLines.join("\n");
    if (galleryUrls.length > 4000) throw fieldError("gallery_urls", "URL galeri terlalu panjang.");
  }

  const email = normalizeEmail(data.email_contact);
  const phone = normalizePhoneNumber(data.whatsapp, data.country_code);

  const normalized = {
    ...data,
    brand_name: brandName,
    company_name: companyName,
    pic_name: picName,
    category,
    year_established: year,
    haki_status: hakiStatus,
    haki_number: hakiNumber,
    nib_number: nibNumber,
    stpw_number: stpwNumber,
    min_capital: String(minCapital),
    total_investment_value: totalInvestment === null ? "" : String(totalInvestment),
    fee_license: feeLicense === null ? "" : String(feeLicense),
    fee_capex: feeCapex === null ? "" : String(feeCapex),
    fee_construction: feeConstruction === null ? "" : String(feeConstruction),
    working_capital_idr: workingCapital === null ? "" : String(workingCapital),
    omzet_monthly_idr: omzet === null ? "" : String(omzet),
    omzet_monthly_min_idr: omzetMin === null ? "" : String(omzetMin),
    omzet_monthly_max_idr: omzetMax === null ? "" : String(omzetMax),
    net_profit_monthly_min_idr: profitMin === null ? "" : String(profitMin),
    net_profit_monthly_max_idr: profitMax === null ? "" : String(profitMax),
    estimated_bep_months: bep === null ? "" : String(bep),
    estimated_bep_min_months: bepMin === null ? "" : String(bepMin),
    estimated_bep_max_months: bepMax === null ? "" : String(bepMax),
    min_area_sqm: area === null ? "" : String(area),
    min_staff_count: staff === null ? "" : String(staff),
    setup_duration_days: setupDays === null ? "" : String(setupDays),
    net_profit_percent: netProfitPercent === null ? "" : String(netProfitPercent),
    royalty_percent: royaltyPercent === null ? "" : String(royaltyPercent),
    royalty_basis: royaltyBasis,
    short_desc: shortDesc,
    full_desc: fullDesc,
    support_system: supportSystem,
    location_requirement: locationRequirement,
    additional_cost_notes: additionalCostNotes,
    rent_cost: rentCost,
    city_origin: cityOrigin,
    brand_country: brandCountry,
    target_market: targetMarket,
    outlet_type: outletType,
    pkg_name_1: pkgName,
    pkg_desc_1: pkgDesc,
    pkg_price_1: pkgPrice === null ? "" : String(pkgPrice),
    logo_url: logoUrl,
    cover_url: coverUrl,
    video_url: videoUrl,
    proposal_url: proposalUrl,
    website_url: websiteUrl,
    instagram_url: instagramUrl,
    facebook_url: facebookUrl,
    tiktok_url: tiktokUrl,
    youtube_url: youtubeUrl,
    linkedin_url: linkedinUrl,
    gallery_urls: galleryUrls,
    email_contact: email,
    whatsapp: phone.whatsapp,
    country_code: phone.country_code,
    declare_authority: true,
    declare_truth: true,
    wording_version: DECLARATION_VERSION,
  };
  assertNoWaralabaClaim(normalized, stpwNumber);
  return normalized;
}
