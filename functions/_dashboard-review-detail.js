// Review queues come in two parts. Lists carry only identity, title, status, dates and a row version; the detail
// of ONE selected record is read here, after the caller's grant has been checked, and is refused when the record
// left the site or changed since it was listed.
import { SITE_ID } from "./_dashboard-schemas.js";
import { attachDocumentSuggestionEvidence } from "./_dashboard-review-evidence.js";
import { parseJson } from "./_dashboard-utils.js";
import { REVIEW_ROW_VERSION_KINDS, brandReviewVersion, claimReviewVersion, editReviewVersion, rowVersion } from "./_review-guards.js";
import { premiumReadinessForListing } from "./_premium-ops.js";

export const BRAND_REVIEW_COLUMNS = `r.id, r.franchise_id, r.applicant_user_id, r.status, r.review_notes,
  r.created_at AS review_created_at, r.updated_at AS review_updated_at,
  r.reviewed_by_user_id, r.reviewed_at,
  r.trademark_notice, r.trademark_notice_set_by, r.trademark_notice_set_at,
  f.brand_name, f.category, f.slug, f.status AS franchise_status, f.owner_user_id,
  f.source_sheet, f.verification_tier,
  p.id AS publication_id, p.site_id AS publication_site_id, p.slug AS publication_slug, p.publication_status,
  fp.id AS profile_id, fp.company_name, fp.legal_name, fp.pic_name, fp.nib_number, fp.haki_status, fp.haki_number,
  fp.email_contact, fp.whatsapp, fp.website_url, fp.instagram_url, fp.facebook_url, fp.tiktok_url, fp.youtube_url, fp.linkedin_url,
  u.primary_email AS applicant_email, u.display_name AS applicant_name, u.status AS applicant_status`;

export const BRAND_FLAG_COLUMNS = `EXISTS (SELECT 1 FROM listing_declarations ld WHERE ld.franchise_id = f.id AND ld.site_id = 'site_franchisee_id' AND ld.authority = 1 AND ld.truth = 1) AS has_declaration,
  EXISTS (SELECT 1 FROM legacy_declaration_holds lh WHERE lh.franchise_id = f.id AND lh.site_id = 'site_franchisee_id') AS legacy_held`;

export const BRAND_SUMMARY_COLUMNS = `r.id, r.franchise_id, r.status,
  r.created_at AS review_created_at, r.updated_at AS review_updated_at, r.reviewed_at, r.trademark_notice_set_at,
  f.brand_name, f.status AS franchise_status, f.updated_at AS franchise_updated_at,
  p.publication_status, p.updated_at AS publication_updated_at, fp.updated_at AS profile_updated_at,
  u.status AS applicant_status`;

export const CLAIM_REVIEW_COLUMNS = `fc.id, fc.franchise_id, fc.claimant_user_id, fc.franchisor_profile_id,
  fc.status, fc.evidence_text, fc.review_notes, fc.created_at AS claim_created_at, fc.updated_at AS claim_updated_at,
  fc.reviewed_by_user_id, fc.reviewed_at,
  f.brand_name, f.status AS franchise_status, f.owner_user_id, f.source_sheet, f.verification_tier,
  p.slug,
  fp.company_name, fp.pic_name, fp.nib_number, fp.haki_status, fp.haki_number,
  fp.email_contact, fp.whatsapp, fp.website_url,
  u.primary_email AS claimant_email, u.display_name AS claimant_name, u.status AS claimant_status`;

export const CLAIM_SUMMARY_COLUMNS = `fc.id, fc.franchise_id, fc.status,
  fc.created_at AS claim_created_at, fc.updated_at AS claim_updated_at, fc.reviewed_at,
  f.brand_name, f.status AS franchise_status, f.updated_at AS franchise_updated_at,
  fp.updated_at AS profile_updated_at, u.status AS claimant_status`;

export function summaryItem(kind, row, extra = {}) {
  return { ...row, kind, title: row.brand_name || "", version: rowVersion(kind, row), ...extra };
}

const DETAIL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const DETAIL_VERSION_PATTERN = /^rv1_[0-9a-f]{16}_\d{1,9}$/;
export const DETAIL_KINDS = REVIEW_ROW_VERSION_KINDS;
export const NETWORK_ADMIN_DETAIL_KINDS = Object.freeze(["payment", "email"]);

export function parseDetailRequest(params) {
  const kind = params.get("detail_kind");
  const id = params.get("detail_id") || "";
  const version = params.get("detail_version") || "";
  if (!DETAIL_KINDS.includes(kind) || !DETAIL_ID_PATTERN.test(id) || !DETAIL_VERSION_PATTERN.test(version)) return null;
  return { kind, id, version };
}

const DETAIL_QUERIES = Object.freeze({
  brand: {
    sql: `SELECT ${BRAND_REVIEW_COLUMNS}, ${BRAND_FLAG_COLUMNS}, f.updated_at AS franchise_updated_at,
            p.updated_at AS publication_updated_at, fp.updated_at AS profile_updated_at
          FROM franchise_submission_reviews r
          JOIN franchises f ON f.id = r.franchise_id
          LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
          LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
          LEFT JOIN users u ON u.id = r.applicant_user_id
          WHERE r.id = ? AND f.source_site_id = ?`,
    bind: (id) => [SITE_ID, id, SITE_ID],
    decisionVersion: brandReviewVersion,
  },
  claim: {
    sql: `SELECT ${CLAIM_REVIEW_COLUMNS}, f.updated_at AS franchise_updated_at, fp.updated_at AS profile_updated_at
          FROM franchise_claims fc
          JOIN franchises f ON f.id = fc.franchise_id
          LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
          LEFT JOIN users u ON u.id = fc.claimant_user_id
          LEFT JOIN franchisor_profiles fp ON fp.id = fc.franchisor_profile_id
          WHERE fc.id = ? AND fc.source_site_id = ?`,
    bind: (id) => [SITE_ID, id, SITE_ID],
    decisionVersion: claimReviewVersion,
  },
  report: {
    sql: `SELECT r.id, r.site_id, r.franchise_id, r.publication_id, r.reason, r.detail, r.created_at, r.handled_at,
            f.brand_name, p.slug, p.publication_status,
            EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = r.publication_id AND mh.site_id = r.site_id AND mh.cleared_at IS NULL) AS held
          FROM listing_reports r
          JOIN franchises f ON f.id = r.franchise_id
          JOIN franchise_site_publications p ON p.id = r.publication_id AND p.site_id = r.site_id
          WHERE r.id = ? AND r.site_id = ?`,
    bind: (id) => [id, SITE_ID],
  },
  edit: {
    sql: `SELECT les.id, les.franchise_id, les.site_id, les.suggested_by_user_id, les.status, les.field_name,
            les.old_value, les.suggested_value, les.reason, les.review_notes,
            les.created_at, les.created_at AS suggestion_created_at, les.updated_at,
            les.updated_at AS suggestion_updated_at,
            f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at,
            p.slug, p.publication_status,
            fp.id AS profile_id, fp.updated_at AS profile_updated_at,
            u.display_name AS suggested_by_name, u.primary_email AS suggested_by_email
          FROM listing_edit_suggestions les
          JOIN franchises f ON f.id = les.franchise_id
          LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = les.site_id
          LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
          LEFT JOIN users u ON u.id = les.suggested_by_user_id
          WHERE les.id = ? AND les.site_id = ?`,
    bind: (id) => [id, SITE_ID],
    decisionVersion: editReviewVersion,
    async shape(db, row) {
      const parsed = {
        ...row,
        old_value: parseJson(row.old_value, {}),
        suggested_value: parseJson(row.suggested_value, {}),
        public_url: row.slug ? `/peluang-usaha/${row.slug}` : "",
      };
      return (await attachDocumentSuggestionEvidence(db, [parsed]))[0];
    },
  },
  payment: {
    sql: `SELECT c.id, c.order_id, c.franchise_id, c.user_id, c.payer_name, c.payer_bank, c.submitted_amount,
            c.submitted_paid_at, c.review_status, c.updated_at,
            CASE WHEN c.proof_asset_id IS NOT NULL THEN 1 ELSE 0 END AS proof_available,
            c.notes, c.created_at,
            o.payable_amount, o.unique_code, o.expires_at, o.status AS order_status, o.updated_at AS order_updated_at,
            f.brand_name, f.logo_url, f.cover_url, f.short_desc, f.full_desc, f.phone,
            f.total_investment_idr, f.min_investment_idr, f.proposal_url,
            fp.whatsapp, fp.email_contact, u.primary_email, u.display_name
          FROM premium_payment_confirmations c
          JOIN premium_orders o ON o.id = c.order_id
          JOIN franchises f ON f.id = c.franchise_id
          LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
          LEFT JOIN users u ON u.id = c.user_id
          WHERE c.id = ?`,
    bind: (id) => [id],
    async shape(_db, row) {
      return { ...row, confirmation_id: row.id, readiness: premiumReadinessForListing(row) };
    },
  },
  email: {
    sql: `SELECT id, category, status, created_at, updated_at, attempt_count, to_email, subject, last_error
          FROM notification_email_queue WHERE id = ?`,
    bind: (id) => [id],
  },
});

/** Reads one selected record. The caller has already authorized the kind. */
export async function loadReviewDetail(db, { kind, id, version }) {
  const query = DETAIL_QUERIES[kind];
  const row = await db.prepare(query.sql).bind(...query.bind(id)).first();
  if (!row) return { state: "unavailable" };
  const current = rowVersion(kind, row);
  if (current !== version) return { state: "changed" };
  const shaped = query.shape ? await query.shape(db, row) : row;
  return {
    state: "ready",
    detail: { ...shaped, kind, row_version: current, version: query.decisionVersion ? query.decisionVersion(row) : current },
  };
}
