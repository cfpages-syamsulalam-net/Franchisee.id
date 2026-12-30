import { z } from "zod";
import { ConfirmPremiumPaymentSchema, CreatePremiumOrderSchema } from "./_profile-premium.js";

/**
 * The consent versions the server currently accepts. These must match the constants on the delete-account page
 * (`src/pages/pengaturan/hapus-akun/index.astro`): when the consequence text or the contract changes, bump all
 * three together — the page and both literals here — or the page's own submissions start failing validation.
 */
export const CURRENT_ACKNOWLEDGEMENT_VERSION = "2026-09-28.1";
export const CURRENT_CONTRACT_VERSION = "2026-09-28.1";

const AccountSchema = z.object({
  action: z.literal("update_account"),
  display_name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254),
});

const FranchiseeProfileSchema = z.object({
  action: z.literal("update_franchisee_profile"),
  country_code: optionalText(12),
  whatsapp: optionalText(40),
  city_origin: optionalText(120),
  interest_category: optionalText(120),
  budget_range: optionalText(120),
  location_plan: optionalText(120),
  message: optionalText(1200),
});

const FranchisorProfileSchema = z.object({
  action: z.literal("update_franchisor_profile"),
  franchise_id: optionalText(120),
  company_name: optionalText(180),
  country_code: optionalText(12),
  whatsapp: optionalText(40),
  website_url: optionalText(500),
  instagram_url: optionalText(500),
  facebook_url: optionalText(500),
  tiktok_url: optionalText(500),
  youtube_url: optionalText(500),
  linkedin_url: optionalText(500),
  nib_number: optionalText(32),
  haki_status: z.enum(["registered", "process", "none", ""]).optional(),
  haki_number: optionalText(80),
});

const ListingSchema = z.object({
  action: z.literal("update_listing"),
  franchise_id: z.string().trim().min(3).max(120),
  brand_name: optionalText(180),
  category: optionalText(120),
  year_established: optionalInt(),
  city_origin: optionalText(120),
  brand_country: optionalText(80),
  outlet_type: optionalText(120),
  target_market: optionalText(180),
  location_requirement: optionalText(240),
  min_area_sqm: optionalInt(),
  min_staff_count: optionalInt(),
  setup_duration_days: optionalInt(),
  rent_cost_text: optionalText(240),
  fee_license_idr: optionalMoney(),
  fee_capex_idr: optionalMoney(),
  fee_construction_idr: optionalMoney(),
  working_capital_idr: optionalMoney(),
  additional_cost_notes: optionalText(800),
  total_investment_idr: optionalMoney(),
  min_investment_idr: optionalMoney(),
  max_investment_idr: optionalMoney(),
  estimated_bep_months: optionalInt(),
  estimated_bep_min_months: optionalInt(),
  estimated_bep_max_months: optionalInt(),
  omzet_monthly_idr: optionalMoney(),
  omzet_monthly_min_idr: optionalMoney(),
  omzet_monthly_max_idr: optionalMoney(),
  net_profit_percent: optionalNumber(),
  net_profit_monthly_min_idr: optionalMoney(),
  net_profit_monthly_max_idr: optionalMoney(),
  royalty_percent: optionalNumber(),
  royalty_basis: optionalText(80),
  short_desc: optionalText(280),
  full_desc: optionalText(5000),
  support_system: optionalText(2000),
  phone: optionalText(80),
  office_address: optionalText(800),
  outlets_location: optionalText(800),
  logo_url: optionalText(500),
  cover_url: optionalText(500),
  gallery_urls: optionalText(2000),
  video_url: optionalText(500),
  proposal_url: optionalText(500),
});

const ListingLocationSchema = z.object({
  city: z.string().trim().min(2).max(100),
  province: optionalText(100),
  location_type: z.enum(["head_office", "outlet", "available_area", "origin"]).default("available_area"),
});

const ListingLocationsSchema = z.object({
  action: z.literal("update_listing_locations"),
  franchise_id: z.string().trim().min(3).max(120),
  locations: z.array(ListingLocationSchema).max(24).default([]),
});

const SIGNATURE_BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const SIGNATURE_PAYLOAD_MAX = 8000;
const SIGNATURE_MAX_POINTS = 512;
const SIGNATURE_MAX_DIMENSION = 2000;
const SIGNATURE_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Manual canonical base64 encoder. `Buffer` is absent on Workers, and `btoa` alone is only used to decode so a
 * non-canonical alphabet or padding cannot be normalised away uncounted. Re-encoding with an explicit alphabet and
 * comparing the result is what pins the stored payload to one byte-for-byte spelling.
 */
function encodeBase64(bytes) {
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index];
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
    encoded += SIGNATURE_BASE64_ALPHABET[b0 >> 2];
    encoded += SIGNATURE_BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    encoded += index + 1 < bytes.length ? SIGNATURE_BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    encoded += index + 2 < bytes.length ? SIGNATURE_BASE64_ALPHABET[b2 & 63] : "=";
  }
  return encoded;
}

function decodeCanonicalBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > SIGNATURE_PAYLOAD_MAX || value.length % 4 !== 0) return null;
  if (!SIGNATURE_BASE64_PATTERN.test(value)) return null;
  let binary;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return encodeBase64(bytes) === value ? bytes : null;
}

function validatePathSignature(payload, declaredPointCount) {
  const bytes = decodeCanonicalBase64(payload);
  if (!bytes) {
    return { ok: false, field: "signature_payload", message: "signature_payload bukan base64 standar yang kanonik" };
  }
  if (bytes.length < 4 || (bytes.length - 4) % 4 !== 0) {
    return { ok: false, field: "signature_payload", message: "signature_payload is not a whole number of path/v1 points" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getInt16(0, true);
  const height = view.getInt16(2, true);
  if (width < 1 || height < 1 || width > SIGNATURE_MAX_DIMENSION || height > SIGNATURE_MAX_DIMENSION) {
    return { ok: false, field: "signature_payload", message: "signature_payload canvas size is not usable" };
  }
  const points = (bytes.length - 4) / 4;
  if (points < 2 || points > SIGNATURE_MAX_POINTS) {
    return { ok: false, field: "signature_payload", message: "signature_payload holds no usable gesture" };
  }
  if (declaredPointCount === undefined || declaredPointCount === null) {
    return { ok: false, field: "signature_point_count", message: "signature_point_count must declare the number of signed points" };
  }
  if (declaredPointCount !== points) {
    return { ok: false, field: "signature_point_count", message: "signature_point_count does not match the payload" };
  }
  let x = 0;
  let y = 0;
  let previousX = null;
  let previousY = null;
  let visibleSegments = 0;
  for (let index = 0; index < points; index += 1) {
    const offset = 4 + index * 4;
    x += view.getInt16(offset, true);
    y += view.getInt16(offset + 2, true);
    if (x < 0 || y < 0 || x >= width || y >= height) {
      return { ok: false, field: "signature_payload", message: "signature_payload point is outside the canvas" };
    }
    if (previousX !== null && (x !== previousX || y !== previousY)) visibleSegments += 1;
    previousX = x;
    previousY = y;
  }
  if (visibleSegments < 1) {
    return { ok: false, field: "signature_payload", message: "signature_payload holds no visible stroke" };
  }
  return { ok: true };
}

export const DeleteAccountSchema = z
  .object({
    action: z.literal("delete_account"),
    // The same literal the page tells the person to type, so a stray click or a replayed request cannot remove an
    // account. Normalised because the phrase contains spaces and people paste it.
    confirm: z.literal("HAPUS AKUN SAYA"),
    // Which consequence text was on screen. Stored on the block row so we can show what they agreed to. Bound to
    // the server-owned current version, not merely nonempty: a stale page or a direct request carrying a fabricated
    // version would otherwise record consent against text the person never saw.
    acknowledgement_version: z.literal(CURRENT_ACKNOWLEDGEMENT_VERSION),

    // The signed contract, required from everyone rather than only paid members: the wording covers both cases, and
    // a conditional requirement on the most destructive page in the application is exactly where the client and the
    // server would end up disagreeing about whether a signature is needed.
    contract_version: z.literal(CURRENT_CONTRACT_VERSION),
    signer_full_name: z.string().trim().min(3).max(120),
    signature_format: z.enum(["path/v1", "image/webp", "image/png"]),
    // The cap is the point. This is a retained-for-years artefact in a database with a hard 500 MB ceiling shared
    // with the whole network, so an unbounded payload is not an option — and a gesture encodes to well under a
    // kilobyte, which makes 8 000 characters generous rather than tight. Untrimmed on purpose: canonical base64
    // rejects whitespace rather than silently accepting a padded spelling.
    signature_payload: z.string().min(1).max(SIGNATURE_PAYLOAD_MAX),
    signature_point_count: z.number().int().min(2).max(SIGNATURE_MAX_POINTS).optional(),
  })
  .strict()
  .superRefine((data, context) => {
    // Structural validation for the gesture format, before any destructive statement runs. A `path/v1` payload is
    // width, height, then signed 16-bit deltas; the checks below are the decode failing loudly rather than the
    // erasure proceeding on evidence nothing can read. Opaque raster encodings are refused: the server cannot
    // decode them without an image pipeline on the hot path, so a raster payload has to be redrawn as a path.
    if (data.signature_format !== "path/v1") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Format tanda tangan gambar tidak dapat diverifikasi secara aman. Tandatangani ulang dengan gerakan pada kanvas.",
        path: ["signature_format"],
      });
      return;
    }
    const verdict = validatePathSignature(data.signature_payload, data.signature_point_count);
    if (!verdict.ok) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: verdict.message, path: [verdict.field] });
    }
  });

const AddPublicRoleSchema = z.object({
  action: z.literal("add_public_role"),
  role: z.enum(["franchisee", "franchisor"]),
});

const FranchiseInquirySchema = z.object({
  action: z.literal("create_franchise_inquiry"),
  franchise_id: z.string().trim().min(3).max(120),
  message: optionalText(1200),
  buyer_context: z.record(z.unknown()).optional().default({}),
});

const SaveOpportunitySchema = z.object({
  action: z.literal("save_franchise_opportunity"),
  franchise_id: z.string().trim().min(3).max(120),
  note: optionalText(500),
});

const RemoveOpportunitySchema = z.object({
  action: z.literal("remove_franchise_opportunity"),
  franchise_id: z.string().trim().min(3).max(120),
});

const LeadStatusSchema = z.object({
  action: z.literal("update_franchise_lead_status"),
  lead_id: z.string().trim().min(3).max(120),
  status: z.enum(["new", "sent", "viewed", "contacted", "qualified", "closed", "archived"]),
});

const DeclarePendingBrandSchema = z.object({
  action: z.literal("declare_pending_brand"),
  review_id: z.string().trim().min(1).max(120),
  declare_authority: z.boolean(),
  declare_truth: z.boolean(),
  wording_version: z.string().trim().min(1).max(80),
  declaration_version: z.string().trim().regex(/^[0-9a-f]{64}$/),
}).strict();

export const MutationSchema = z.discriminatedUnion("action", [
  AccountSchema,
  FranchiseeProfileSchema,
  FranchisorProfileSchema,
  ListingSchema,
  ListingLocationsSchema,
  DeleteAccountSchema,
  AddPublicRoleSchema,
  FranchiseInquirySchema,
  SaveOpportunitySchema,
  RemoveOpportunitySchema,
  LeadStatusSchema,
  CreatePremiumOrderSchema,
  ConfirmPremiumPaymentSchema,
  DeclarePendingBrandSchema,
]);

function optionalText(max) {
  return z.string().trim().max(max).optional().or(z.literal(""));
}

function optionalInt() {
  return z.preprocess((value) => (value === "" || value === null || value === undefined ? undefined : Number(value)), z.number().int().optional());
}

function optionalNumber() {
  return z.preprocess((value) => (value === "" || value === null || value === undefined ? undefined : Number(value)), z.number().optional());
}

function optionalMoney() {
  return z.preprocess((value) => {
    if (value === "" || value === null || value === undefined) return undefined;
    return Number(String(value).replace(/\D/g, "")); // "150.000.000" is grouped digits, not a decimal
  }, z.number().int().optional());
}
