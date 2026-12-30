/**
 * The one set of input rules for every form on the site: the browser (js/form-sanitizer.js) and the
 * server (functions/_sanitize.js) both use this file. A new field gets a line in FIELD_RULES;
 * scripts/check-form-sanitizers.mjs fails the build for a field that has none.
 */

const KINDS = {
  // names
  name: "person", pic_name: "person", display_name: "person", payer_name: "person",
  licensee_name: "person", signer_full_name: "person", account_name: "person",
  brand_name: "brand", company_name: "company", payer_bank: "brand",
  // contact
  email: "email", email_contact: "email",
  whatsapp: "phone", phone: "phonelist",
  website_url: "url", instagram_url: "instagram", facebook_url: "facebook", tiktok_url: "tiktok",
  youtube_url: "youtube", linkedin_url: "linkedin",
  logo_url: "asset", cover_url: "asset", proposal_url: "asset", video_url: "url", gallery_urls: "lines",
  promo_cta_url: "url", endpoint_url: "url", request_url: "url",
  // places and choices
  city_origin: "city", kota: "choice", country_code: "choice", brand_country: "choice", target_market: "text",
  category: "choice", interest_category: "choice", budget_range: "choice", location_plan: "choice",
  outlet_type: "choice", royalty_basis: "choice", haki_status: "choice", permitted_operation: "choice",
  modal: "choice", sort: "choice", status: "choice", kategori: "choice", slug: "choice", franchise_id: "choice",
  method_type: "choice", provider_key: "choice", franchise_limit: "choice", job_limit: "choice",
  field_name: "choice", annual_report_enabled: "choice", grace_daily_email_enabled: "choice",
  multi_brand_discount_enabled: "choice", promo_enabled: "choice",
  // money
  min_capital: "money", fee_license: "money", fee_capex: "money", fee_construction: "money", rent_cost: "money",
  working_capital_idr: "money", omzet_monthly_idr: "money", omzet_monthly_min_idr: "money",
  omzet_monthly_max_idr: "money", net_profit_monthly_min_idr: "money", net_profit_monthly_max_idr: "money",
  total_investment_idr: "money", min_investment_idr: "money", max_investment_idr: "money",
  fee_license_idr: "money", fee_capex_idr: "money", fee_construction_idr: "money",
  budget_match: "money", bep_investment: "money", bep_revenue: "money", bep_fixed: "money",
  submitted_amount: "amount",
  // numbers
  year_established: "year", min_area_sqm: "int", min_staff_count: "int", setup_duration_days: "int",
  estimated_bep_months: "int", estimated_bep_min_months: "int", estimated_bep_max_months: "int",
  grace_period_days: "int", priority: "int", multi_brand_min_owned_brands: "int", promo_max_views_per_user: "int",
  royalty_percent: "percent", net_profit_percent: "percent", bep_margin: "percent",
  multi_brand_discount_percent: "percent", promo_discount_percent: "percent",
  // registrations
  nib_number: "nib", haki_number: "haki", stpw_number: "code", claimed_registration_number: "idm",
  claimed_class: "class", code: "text", account_number: "digits",
  // longer text
  message: "multiline", short_desc: "multiline", full_desc: "multiline", support_system: "multiline",
  office_address: "multiline", outlets_location: "multiline", location_requirement: "text",
  additional_cost_notes: "multiline", locations_text: "lines", notes: "multiline", detail: "multiline",
  instructions: "multiline", field_value: "multiline", reason: "multiline",
  // the contact form on the home page (WordPress field names)
  "wpforms[fields][0]": "person", "wpforms[fields][1]": "email", "wpforms[fields][2]": "multiline", "wpforms[fields][3]": "text",
  // never changed
  password: "secret", current_password: "secret", new_password: "secret", confirm_password: "secret",
  api_key: "secret", api_secret: "secret", signature: "secret", signature_data: "secret",
  // plain one-line text
  q: "text", s: "text", query: "text", confirm: "text", territory: "text", permission_end: "text",
  submitted_paid_at: "text", account_id: "text", region: "text", model: "text", label: "text",
  schedule_cron: "text", provider: "text", qris_image_alt: "text", promo_label: "text",
  promo_message: "text", promo_bonus_text: "text", promo_cta_label: "text", promo_starts_at: "text",
  promo_ends_at: "text",
};

/** The same choices wherever a field is edited: these lists match the sign-up form. */
export const CHOICES = {
  category: ["Makanan & Minuman", "Retail & Minimarket", "Jasa & Layanan", "Otomotif", "Kesehatan & Kecantikan"],
  interest_category: [["fb", "F&B (Makanan & Minuman)"], ["retail", "Retail & Minimarket"], ["service", "Jasa & Layanan"], ["edu", "Pendidikan"], ["beauty", "Kecantikan & Kesehatan"]],
  budget_range: [["<50jt", "< 50 Juta"], ["50-100jt", "50 - 100 Juta"], ["100-500jt", "100 - 500 Juta"], [">500jt", "> 500 Juta"]],
  location_plan: [["ready", "Sudah Ada Lokasi"], ["searching", "Masih Mencari"]],
  outlet_type: ["Booth / Gerobak", "Container / Booth Outdoor", "Island / Stand Mall", "Kiosk", "Ruko / Cafe / Resto", "Virtual / Cloud Kitchen"],
  royalty_basis: [["omzet", "Dari omzet"], ["profit", "Dari profit"], ["fixed", "Nominal tetap"], ["none", "Tidak ada royalty"]],
  haki_status: [["registered", "Terdaftar"], ["process", "Masih Proses"], ["none", "Belum Daftar"]],
};

export function kindOf(name) {
  const key = String(name || "");
  if (KINDS[key]) return KINDS[key];
  if (/^pkg_price_/.test(key)) return "money";
  if (/password|secret|token|api_key|signature/i.test(key)) return "secret";
  return "text";
}

export function hasRule(name) {
  return Boolean(KINDS[String(name || "")]) || /^pkg_price_/.test(name);
}

const SOCIAL = {
  instagram: "https://instagram.com/", facebook: "https://facebook.com/", tiktok: "https://www.tiktok.com/@",
  youtube: "https://youtube.com/@", linkedin: "https://linkedin.com/company/",
};

/** Removes control characters and HTML tags from anything typed or pasted. */
function strip(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u2028-\u202E\uFEFF]/g, "")
    .replace(/<\/?[a-zA-Z!][^<>]*>/g, "");
}

const oneLine = (value) => strip(value).replace(/\s+/g, " ").trim();
const manyLines = (value) => strip(value).replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
export const digitsOnly = (value) => String(value ?? "").replace(/\D/g, "");

/** Capitalises words typed all in lower case; anything already capitalised (KFC, McDonald's) is kept. */
function capitaliseWords(value, particles) {
  return value.split(" ").map((word, index) => {
    if (word !== word.toLowerCase()) return word;
    if (index > 0 && particles.includes(word)) return word;
    return word.charAt(0).toUpperCase() + word.slice(1);
  }).join(" ");
}

export function groupThousands(value) {
  const digits = digitsOnly(value).replace(/^0+(?=\d)/, "");
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** "5" means 5 juta and "150" means 150 ribu, as on the original sign-up form. */
export function scaleShortMoney(value) {
  const number = Number(digitsOnly(value));
  if (number > 0 && number < 100) return String(number * 1000000);
  if (number >= 100 && number < 1000) return String(number * 1000);
  return digitsOnly(value);
}

/** Indonesian mobile shape: 812-3456-7890 (the +62 is chosen separately). */
export function maskIndonesianPhone(value) {
  let digits = digitsOnly(value);
  if (digits.startsWith("62")) digits = digits.slice(2);
  digits = digits.replace(/^0+/, "").slice(0, 13);
  return [digits.slice(0, 3), digits.slice(3, 7), digits.slice(7)].filter(Boolean).join("-");
}

function cleanUrl(value) {
  let url = oneLine(value).replace(/\s/g, "");
  if (!url) return "";
  if (/^(javascript|data|vbscript|file):/i.test(url)) return "";
  if (!/^https?:\/\//i.test(url) && url.includes(".")) url = "https://" + url.replace(/^\/+/, "");
  return url;
}

/** The value as it is stored: the same result in the browser and on the server. */
export function clean(kind, value) {
  if (value === null || value === undefined) return value;
  const text = String(value);
  switch (kind) {
    case "secret": return text;
    case "choice": return strip(text).trim();
    case "multiline":
    case "lines": return manyLines(text);
    case "person": return capitaliseWords(oneLine(text), ["bin", "binti", "al", "van", "de", "von"]);
    case "brand": return capitaliseWords(oneLine(text), []);
    case "company": return capitaliseWords(oneLine(text), []).replace(/\b(pt|cv|ud)\b\.?/gi, (match) => match.replace(".", "").toUpperCase() + ".");
    case "email": return oneLine(text).replace(/\s/g, "").toLowerCase();
    case "phone": return text.replace(/[^\d+\- ]/g, "").trim();
    case "phonelist": return oneLine(text.replace(/[^\d+\-(),\/.; ]/g, " "));
    case "url": return cleanUrl(text);
    case "asset": return /^(\/|https?:\/\/)/i.test(text.trim()) ? text.trim().replace(/\s/g, "%20") : "";
    case "instagram": case "facebook": case "tiktok": case "youtube": case "linkedin": {
      const raw = oneLine(text).replace(/\s/g, "");
      if (!raw) return "";
      if (/[./]/.test(raw.replace(/^@/, "")) && /(\.com|\.co|\.id|\/)/i.test(raw)) return cleanUrl(raw);
      return SOCIAL[kind] + raw.replace(/^@/, "");
    }
    case "city": return oneLine(text);
    case "money": case "amount": return digitsOnly(text);
    case "int": return digitsOnly(text).slice(0, 7);
    case "year": return digitsOnly(text).slice(0, 4);
    case "percent": {
      const [whole, ...rest] = text.replace(",", ".").replace(/[^\d.]/g, "").split(".");
      return rest.length ? `${whole}.${rest.join("").slice(0, 2)}` : whole;
    }
    case "nib": return digitsOnly(text).slice(0, 13);
    case "haki": case "idm": return oneLine(text).replace(/\s/g, "").toUpperCase();
    case "code": return oneLine(text).toUpperCase();
    case "class": return digitsOnly(text).slice(0, 2);
    case "digits": return digitsOnly(text);
    default: return oneLine(text);
  }
}

/** A message for the person when a filled-in value cannot be right; "" when it is fine. */
export function problem(kind, value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  switch (kind) {
    case "email": return /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(text) ? "" : "Format email salah. Contoh yang benar: nama@domain.com";
    case "phone": return digitsOnly(text).length >= 8 && digitsOnly(text).length <= 15 ? "" : "Nomor WhatsApp harus 8-15 digit angka.";
    case "phonelist": return digitsOnly(text).length >= 6 ? "" : "Isi nomor telepon dengan angka, contoh: 0812-3456-7890";
    case "url": case "instagram": case "facebook": case "tiktok": case "youtube": case "linkedin":
      return /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(text) ? "" : "Alamat tautan belum benar. Contoh: https://namabrand.com";
    case "money": case "amount": {
      const number = Number(digitsOnly(text));
      if (number > 0 && number < 100000 && kind === "money") return "Nominal terlalu kecil. Minimal Rp 100.000, atau isi 0 bila gratis.";
      return "";
    }
    case "year": return /^\d{4}$/.test(text) && Number(text) >= 1900 && Number(text) <= new Date().getFullYear() ? "" : "Tahun tidak valid.";
    case "percent": return Number(text) <= 100 ? "" : "Persentase tidak boleh lebih dari 100.";
    case "nib": return /^\d{13}$/.test(text) ? "" : "NIB harus 13 digit angka.";
    case "haki": return /^(IDM|DID|JID|IDP|IPT|J0|D0)/.test(text) ? "" : "Format harus diawali IDM, DID, JID, IDP atau IPT.";
    case "idm": return /^IDM\d{6,12}$/.test(text) ? "" : "Contoh nomor merek: IDM000123456";
    case "class": return Number(text) >= 1 && Number(text) <= 45 ? "" : "Kelas merek adalah angka 1 sampai 45.";
    default: return "";
  }
}

const ONE_LINE = new Set(["person", "brand", "company", "city", "choice", "phone", "phonelist", "nib", "haki", "idm", "code", "class", "digits", "int", "year", "percent"]);

/**
 * The server's cleaning removes what is never wanted (tags, control characters, script links, stray
 * spaces) and does not restyle words: the browser does that while the person can still see it, and a
 * server that restyled would change records nobody edited.
 */
export function serverClean(kind, value) {
  if (kind === "secret") return value;
  if (kind === "email") return clean(kind, value);
  if (kind === "url" || kind === "instagram" || kind === "facebook" || kind === "tiktok" || kind === "youtube" || kind === "linkedin") return clean(kind, value);
  if (kind === "asset") return /^\s*(javascript|data|vbscript|file):/i.test(value) ? "" : strip(value).trim();
  if ((kind === "money" || kind === "amount") && /^[\sRr][\sRrp.\d]*$|^\d[\d.\s]*$/.test(value)) return digitsOnly(value);
  return ONE_LINE.has(kind) ? oneLine(value) : manyLines(value);
}

/** Server side: every text value of a submitted object, cleaned by its field name. */
export function cleanRecord(input, key = "") {
  if (typeof input === "string") return serverClean(kindOf(key), input);
  if (Array.isArray(input)) return input.map((item) => cleanRecord(item, key));
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).map(([name, value]) => [name, cleanRecord(value, name)]));
  }
  return input;
}
