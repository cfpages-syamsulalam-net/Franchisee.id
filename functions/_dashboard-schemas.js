import { z } from "zod";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import {
  DashboardDecisionSchema,
  EDITABLE_LISTING_FIELD_DEFS,
  sanitizeListingChanges,
} from "./_shared-schemas.js";
import { OWNER_PROFILE_FIELDS } from "./_profile-owner-review.js";
import { DASHBOARD_OCR_ACTION_SCHEMAS } from "./_dashboard-ocr-schemas.js";
import { OUTREACH_BURNED_REASON_VALUES, OUTREACH_PIPELINE_STATUS_VALUES } from "../src/lib/outreach-pipeline.js";

export const SITE_ID = SITE_FRANCHISEE_ID;
export const EDIT_FIELD_NAME = "json_diff";
export { EDITABLE_LISTING_FIELD_DEFS };

// Fields an admin may approve on a review suggestion. A listing proposal carries
// listing field names; an owner profile proposal carries `profile_<field>` names.
// Both spaces come from their own authoritative list, so the schema can never reject
// a field the server handler is willing to apply.
const ReviewableFieldSchema = z.enum([
  ...EDITABLE_LISTING_FIELD_DEFS.map((definition) => definition.name),
  ...OWNER_PROFILE_FIELDS.map((field) => `profile_${field}`),
]);

const OutreachEventSchema = z.object({
  action: z.literal("log_outreach"),
  franchise_id: z.string().trim().min(1),
  contact_label: z.string().trim().max(80).optional().default("WhatsApp"),
  contact_value: z.string().trim().max(120).optional().default(""),
  message_text: z.string().trim().max(1200).optional().default(""),
  outcome: z
    .enum(["queued", "contacted", "replied", "claim_started", "claimed", "invalid_contact", "no_response", "note"])
    .optional()
    .default("contacted"),
  notes: z.string().trim().max(1000).optional().default(""),
});

const SaveOutreachGoogleContactsSchema = z.object({
  action: z.literal("save_outreach_google_contacts"),
  franchise_ids: z.array(z.string().trim().min(1)).max(200).optional().default([]),
  limit: z.coerce.number().int().min(1).max(200).optional().default(200),
});

const DisconnectGoogleContactsSchema = z.object({
  action: z.literal("disconnect_google_contacts"),
});

const ReconcileD1MigrationLedgerSchema = z.object({
  action: z.literal("reconcile_d1_migration_ledger"),
});

const UpdateOutreachStatusSchema = z.object({
  action: z.literal("update_outreach_status"),
  franchise_id: z.string().trim().min(1),
  status: z.enum(OUTREACH_PIPELINE_STATUS_VALUES),
  notes: z.string().trim().max(1000).optional().default(""),
  burned_reason: z.enum(OUTREACH_BURNED_REASON_VALUES).optional().or(z.literal("")).default(""),
  next_follow_up_at: z.string().trim().max(40).optional().or(z.literal("")).default(""),
});

const SuggestEditSchema = z.object({
  action: z.literal("suggest_edit"),
  franchise_id: z.string().trim().min(1),
  changes: z.record(z.unknown()),
  reason: z.string().trim().max(1200).optional().default(""),
});

const ReviewEditSuggestionSchema = z.object({
  action: z.literal("review_edit_suggestion"),
  suggestion_id: z.string().trim().min(1),
  decision: DashboardDecisionSchema,
  approved_fields: z.array(ReviewableFieldSchema).max(80).optional(),
  notes: z.string().trim().max(1200).optional().default(""),
  expected_version: z.string().trim().min(1).max(256).optional(),
});

const ReviewBrandSubmissionSchema = z.object({
  action: z.literal("review_brand_submission"),
  review_id: z.string().trim().min(1),
  decision: DashboardDecisionSchema,
  notes: z.string().trim().min(1).max(1200),
  expected_version: z.string().trim().min(1).max(256).optional(),
});

const ReviewClaimSchema = z.object({
  action: z.literal("review_claim"),
  claim_id: z.string().trim().min(1),
  decision: DashboardDecisionSchema,
  notes: z.string().trim().max(1200).optional().default(""),
  expected_version: z.string().trim().min(1).max(256).optional(),
});

const RequestTrademarkProofSchema = z.object({
  action: z.literal("request_trademark_proof"),
  review_id: z.string().trim().min(1),
  notice: z.string().max(2000).optional(),
  expected_version: z.string().trim().min(1).max(256).optional(),
});

const ClearTrademarkProofSchema = z.object({
  action: z.literal("clear_trademark_proof"),
  review_id: z.string().trim().min(1),
  expected_version: z.string().trim().min(1).max(256).optional(),
});

const RefreshQualityChecksSchema = z.object({
  action: z.literal("refresh_quality_checks"),
});

const UpdatePublicationSchema = z.object({
  action: z.literal("update_publication"),
  franchise_id: z.string().trim().min(1),
  site_id: z.string().trim().min(1),
  publication_status: z.enum(["draft", "published", "hidden", "archived"]),
});

const ListingLocationSchema = z.object({
  city: z.string().trim().min(2).max(100),
  province: z.string().trim().max(100).optional().or(z.literal("")).default(""),
  location_type: z.enum(["head_office", "outlet", "available_area", "origin"]).default("available_area"),
});

const ResolveListingReportSchema = z.object({
  action: z.literal("resolve_listing_report"),
  report_id: z.string().trim().min(1).max(120),
  publication_id: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(200),
  expected_publication_status: z.enum(["published", "hidden", "draft"]),
  decision: z.enum(["hide", "dismiss"]),
});

const RestoreModeratedListingSchema = z.object({
  action: z.literal("restore_moderated_listing"),
  publication_id: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(200),
  expected_publication_status: z.enum(["hidden", "published"]),
  expected_report_id: z.string().trim().min(1).max(120),
}).strict();

const WithdrawBrandProofSchema = z.object({
  action: z.literal("withdraw_brand_proof"),
  proof_id: z.string().trim().min(1).max(120),
  expected_version: z.string().trim().min(1).max(64),
  reason_code: z.enum([
    "mark_cancelled_or_transferred",
    "forged_or_invalid_evidence",
    "authorization_revoked",
    "policy_compromised",
    "dispute_pending",
    "admin_error",
  ]),
}).strict();

const SuspendBrandProofPolicySchema = z.object({
  action: z.literal("suspend_brand_proof_policy"),
  policy_version: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(3).max(200),
}).strict();

const ListBrandProofsSchema = z.object({
  action: z.literal("list_brand_proofs"),
  query: z.string().trim().max(80).optional().default(""),
  state: z.string().trim().max(40).optional().default(""),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
  offset: z.coerce.number().int().min(0).max(5000).optional().default(0),
}).strict();

const UpdateListingLocationsSchema = z.object({
  action: z.literal("update_listing_locations"),
  franchise_id: z.string().trim().min(1),
  locations: z.array(ListingLocationSchema).max(24).default([]),
});

const ReviewPremiumPaymentSchema = z.object({
  action: z.literal("review_premium_payment"),
  confirmation_id: z.string().trim().min(1),
  decision: DashboardDecisionSchema,
  notes: z.string().trim().max(1200).optional().default(""),
});

const UpdatePaymentMethodSchema = z.object({
  action: z.literal("update_payment_method"),
  code: z.string().trim().min(2).max(80).default("manual_bca"),
  method_type: z.enum(["bank_transfer", "qris", "ewallet", "gateway", "other"]).optional().default("bank_transfer"),
  label: z.string().trim().min(2).max(120),
  provider: z.string().trim().min(2).max(80),
  account_name: z.string().trim().min(2).max(160),
  account_number: z.string().trim().min(2).max(80),
  instructions: z.string().trim().max(600).optional().default(""),
  qris_image_url: z.string().trim().url().max(500).optional().or(z.literal("")).default(""),
  qris_image_alt: z.string().trim().max(160).optional().default(""),
  is_active: z.boolean().optional().default(true),
});

const ManageNotificationEmailSchema = z.object({
  action: z.literal("manage_notification_email"),
  email_id: z.string().trim().min(1),
  email_action: z.enum(["retry", "cancel"]),
});

const UpdatePremiumSettingsSchema = z.object({
  action: z.literal("update_premium_settings"),
  grace_period_days: z.coerce.number().min(0).max(30).default(3),
  grace_daily_email_enabled: z.boolean().optional().default(true),
  annual_report_enabled: z.boolean().optional().default(true),
  multi_brand_discount_enabled: z.boolean().optional().default(false),
  multi_brand_discount_percent: z.coerce.number().min(0).max(90).default(0),
  multi_brand_min_owned_brands: z.coerce.number().int().min(2).max(50).default(2),
  promo_enabled: z.boolean().optional().default(false),
  promo_discount_percent: z.coerce.number().min(0).max(90).default(0),
  promo_label: z.string().trim().max(120).optional().default(""),
  promo_message: z.string().trim().max(220).optional().default(""),
  promo_bonus_text: z.string().trim().max(220).optional().default(""),
  promo_cta_label: z.string().trim().max(80).optional().default("Lihat Premium"),
  promo_cta_url: z.string().trim().max(220).optional().default("/premium/"),
  promo_starts_at: z.string().trim().max(40).optional().default(""),
  promo_ends_at: z.string().trim().max(40).optional().default(""),
  promo_max_views_per_user: z.coerce.number().int().min(0).max(30).default(1),
});

export const DashboardActionSchema = z.discriminatedUnion("action", [
  OutreachEventSchema,
  SaveOutreachGoogleContactsSchema,
  DisconnectGoogleContactsSchema,
  ReconcileD1MigrationLedgerSchema,
  UpdateOutreachStatusSchema,
  SuggestEditSchema,
  ReviewEditSuggestionSchema,
  ReviewClaimSchema,
  ReviewBrandSubmissionSchema,
  RequestTrademarkProofSchema,
  ClearTrademarkProofSchema,
  RefreshQualityChecksSchema,
  UpdatePublicationSchema,
  ResolveListingReportSchema,
  RestoreModeratedListingSchema,
  WithdrawBrandProofSchema,
  SuspendBrandProofPolicySchema,
  ListBrandProofsSchema,
  UpdateListingLocationsSchema,
  ReviewPremiumPaymentSchema,
  UpdatePaymentMethodSchema,
  ManageNotificationEmailSchema,
  UpdatePremiumSettingsSchema,
  ...DASHBOARD_OCR_ACTION_SCHEMAS,
]).superRefine((data, context) => {
  if (data.action === "update_outreach_status" && data.status === "burned" && !data.burned_reason) {
    context.addIssue({ code: "custom", path: ["burned_reason"], message: "Pilih alasan Burned." });
  }
});

export function sanitizeChanges(changes) {
  return sanitizeListingChanges(changes);
}

export function updateListingStatement(db, franchiseId, changes) {
  const fields = Object.keys(changes);
  return db
    .prepare(
      `UPDATE franchises
       SET ${fields.map((field) => `${field} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    )
    .bind(...fields.map((field) => changes[field]), franchiseId);
}
