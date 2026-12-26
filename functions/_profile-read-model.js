import {
  OWNER_LISTING_EDIT_INTERVAL_HOURS,
  loadFranchisorLeadInbox,
  loadOwnedPublicationDistribution,
  loadOwnedStructuredLocations,
} from "./_profile-franchisor-actions.js";
import { loadPremiumMembershipData } from "./_profile-premium.js";
import { loadOwnerAnalytics } from "./_profile-owner-analytics.js";
import { loadFranchiseeRecommendations } from "./_profile-recommendations.js";
import { getPrimaryEmail, isMissingSavedTableError } from "./_profile-utils.js";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";
import { ownableFranchiseSql } from "./_ownership.js";
import { applicantNotice } from "./_trademark-notice.js";
import { PUBLIC_LISTING_PREDICATE, PUBLIC_LISTING_STATUSES } from "../src/lib/public-listing.js";

const RECOMMENDATION_LIMIT = 6;

export const profileLoaders = {
  loadFranchiseeInquiryHistory,
  loadFranchiseeLead,
  loadFranchiseeProfile,
  loadPublicOpportunity,
  loadSavedOpportunities,
};

export async function loadProfileData(db, actor) {
  const franchiseeProfile = await loadFranchiseeProfile(db, actor.id);
  const franchisorProfile = await db
    .prepare(
      `SELECT id, user_id, company_name, pic_name, email_contact, country_code, whatsapp,
              website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url,
              nib_number, haki_status, haki_number, created_at, updated_at
       FROM franchisor_profiles
       WHERE user_id = ?
       LIMIT 1`,
    )
    .bind(actor.id)
    .first();

  const owned = await db
    .prepare(
      `SELECT f.id, f.brand_name, COALESCE(p.slug, f.slug) AS slug, f.category, f.status, f.verification_tier,
              f.year_established, f.city_origin, f.brand_country, f.outlet_type, f.target_market, f.location_requirement,
              f.min_area_sqm, f.min_staff_count, f.setup_duration_days,
              f.rent_cost_text, f.fee_license_idr, f.fee_capex_idr, f.fee_construction_idr,
              f.working_capital_idr, f.additional_cost_notes,
              f.total_investment_idr, f.min_investment_idr, f.max_investment_idr,
              f.estimated_bep_months, f.estimated_bep_min_months, f.estimated_bep_max_months,
              f.omzet_monthly_idr, f.omzet_monthly_min_idr, f.omzet_monthly_max_idr,
              f.net_profit_percent, f.net_profit_monthly_min_idr, f.net_profit_monthly_max_idr,
              f.royalty_percent, f.royalty_basis,
              f.short_desc, f.full_desc, f.support_system, f.phone, f.office_address,
              f.outlets_location, f.logo_url, f.cover_url, f.gallery_urls, f.video_url,
              f.proposal_url, f.updated_at,
              p.publication_status, p.canonical_url, p.last_synced_at,
              (SELECT MAX(a.created_at)
                 FROM audit_events a
                WHERE a.actor_user_id = ?
                  AND a.action = 'profile.listing.update'
                  AND a.entity_type = 'franchises'
                  AND a.entity_id = f.id) AS last_owner_edit_at,
              (SELECT COUNT(*)
                 FROM audit_events a
                WHERE a.actor_user_id = ?
                  AND a.action = 'profile.listing.update'
                  AND a.entity_type = 'franchises'
                  AND a.entity_id = f.id
                  AND a.created_at >= datetime('now', ?)) AS owner_edits_window
       FROM franchises f
       LEFT JOIN franchise_site_publications p
         ON p.franchise_id = f.id
        AND p.site_id = ?
       WHERE (f.owner_user_id = ?
          OR (? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       ORDER BY f.updated_at DESC, f.brand_name ASC`,
    )
    .bind(
      actor.id,
      actor.id,
      `-${OWNER_LISTING_EDIT_INTERVAL_HOURS} hours`,
      SITE_FRANCHISEE_ID,
      actor.id,
      franchisorProfile?.id || null,
      franchisorProfile?.id || null,
    )
    .all();

  const claims = await db
    .prepare(
      `SELECT c.id, c.franchise_id, c.status, c.created_at, c.reviewed_at,
              f.brand_name, f.slug
       FROM franchise_claims c
       LEFT JOIN franchises f ON f.id = c.franchise_id
       WHERE c.claimant_user_id = ?
       ORDER BY c.created_at DESC
       LIMIT 20`,
    )
    .bind(actor.id)
    .all();

  const ownedRows = owned.results || [];
  const publicationDistribution = await loadOwnedPublicationDistribution(db, ownedRows.map((row) => row.id));
  const structuredLocations = await loadOwnedStructuredLocations(db, ownedRows.map((row) => row.id));
  const inquiryHistory = await loadFranchiseeInquiryHistory(db, actor.id, franchiseeProfile?.id || null);
  const savedOpportunities = await loadSavedOpportunities(db, actor.id);
  const franchisorLeads = await loadFranchisorLeadInbox(db, actor.id, franchisorProfile?.id || null);
  const premiumMembership = await loadPremiumMembershipData(db, actor.id, ownedRows.map((row) => row.id));
  const ownerAnalytics = await loadOwnerAnalytics(db, ownedRows);
  const recommendations = franchiseeProfile
    ? await loadFranchiseeRecommendations(db, franchiseeProfile, new Set(ownedRows.map((row) => row.id)), RECOMMENDATION_LIMIT)
    : [];

  const roles = (actor.roles || []).map((role) => role.role).filter(Boolean);
  const email = actor.primary_email || getPrimaryEmail(actor.clerk_user) || "";
  const displayName = actor.display_name || actor.clerk_user?.fullName || actor.clerk_user?.firstName || email.split("@")[0] || "";

  const noticesResult = await db
    .prepare(
      `SELECT r.id AS review_id, r.franchise_id, r.trademark_notice, r.trademark_notice_set_at,
              f.brand_name
       FROM franchise_submission_reviews r
       JOIN franchises f ON f.id = r.franchise_id
       WHERE r.applicant_user_id = ? AND r.status = 'pending'
         AND r.trademark_notice IS NOT NULL AND TRIM(r.trademark_notice) <> ''
         AND f.status = 'pending_review' AND f.owner_user_id IS NULL
       ORDER BY r.created_at ASC
       LIMIT 10`,
    )
    .bind(actor.id)
    .all();
  const applicantNotices = (noticesResult.results || [])
    .map((row) => {
      const notice = applicantNotice(row.trademark_notice);
      if (!notice) return null;
      return {
        review_id: row.review_id,
        franchise_id: row.franchise_id,
        brand_name: row.brand_name,
        set_at: row.trademark_notice_set_at,
        ...notice,
      };
    })
    .filter(Boolean);

  const applicationHistory = await loadApplicantApplicationHistory(db, actor.id);

  return {
    user: {
      id: actor.id,
      email,
      display_name: displayName,
      status: actor.status || "active",
      roles,
      is_staff_access: roles.includes("admin") || roles.includes("staff"),
    },
    completion: {
      franchisee: Boolean(franchiseeProfile),
      franchisor: Boolean(franchisorProfile && ownedRows.length),
    },
    franchisee_profile: franchiseeProfile || null,
    franchisor_profile: franchisorProfile || null,
    owned_franchises: ownedRows.map((row) => ({
      ...row,
      publication_distribution: publicationDistribution.get(row.id) || [],
      structured_locations: structuredLocations.get(row.id) || [],
      location_override_active: (structuredLocations.get(row.id) || []).some((item) => item.source_field === "owner_profile"),
      edit_locked: Number(row.owner_edits_window || 0) > 0,
      edit_interval_hours: OWNER_LISTING_EDIT_INTERVAL_HOURS,
    })),
    claims: claims.results || [],
    applicant_notices: applicantNotices,
    application_history: applicationHistory,
    franchisee_recommendations: recommendations,
    saved_opportunities: savedOpportunities,
    inquiry_history: inquiryHistory,
    franchisor_leads: franchisorLeads,
    premium_membership: premiumMembership,
    owner_analytics: ownerAnalytics,
  };
}

async function loadApplicantApplicationHistory(db, userId) {
  const reviewsResult = await db
    .prepare(
      `SELECT r.id AS review_id, r.franchise_id, r.status, r.created_at, r.reviewed_at,
              r.trademark_notice_set_at, f.brand_name, f.slug, f.status AS franchise_status,
              f.owner_user_id
       FROM franchise_submission_reviews r
       JOIN franchises f ON f.id = r.franchise_id
       WHERE r.applicant_user_id = ?
       ORDER BY r.created_at DESC
       LIMIT 50`,
    )
    .bind(userId)
    .all();
  const reviews = reviewsResult.results || [];
  if (!reviews.length) return [];
  const attemptsResult = await db
    .prepare(
      `SELECT id, franchise_id, claim_id, public_id, kind, status, created_at
       FROM franchisor_submission_attempts
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
    )
    .bind(userId)
    .all();
  const attempts = attemptsResult.results || [];
  const franchiseIds = reviews.map((row) => row.franchise_id);
  const placeholders = franchiseIds.map(() => "?").join(",");
  const publicationsResult = await db
    .prepare(
      `SELECT p.franchise_id, p.site_id, p.slug, p.publication_status, p.first_published_at,
              ns.domain, ns.name
       FROM franchise_site_publications p
       LEFT JOIN network_sites ns ON ns.id = p.site_id
       WHERE p.franchise_id IN (${placeholders})
       ORDER BY p.is_primary DESC, p.site_id ASC`,
    )
    .bind(...franchiseIds)
    .all();
  const publications = publicationsResult.results || [];
  const rebuildsResult = await db
    .prepare(
      `SELECT franchise_id, site_id, status, created_at, updated_at, deployed_at, metadata
       FROM site_rebuild_requests
       WHERE franchise_id IN (${placeholders}) AND status IN ('pending', 'queued', 'deployed', 'failed_retryable')
       ORDER BY CASE WHEN status IN ('pending', 'queued', 'failed_retryable') THEN 0 ELSE 1 END ASC,
                created_at DESC, rowid DESC`,
    )
    .bind(...franchiseIds)
    .all();
  const rebuilds = rebuildsResult.results || [];

  return reviews.map((review) => {
    const attempt = attempts.find((item) => item.franchise_id === review.franchise_id) || null;
    const siteRows = publications.filter((pub) => pub.franchise_id === review.franchise_id);
    const perSite = siteRows.map((pub) => {
      const siteRebuilds = rebuilds.filter((item) => item.franchise_id === review.franchise_id && item.site_id === pub.site_id);
      const openRebuild = siteRebuilds.find((item) => ["pending", "queued", "failed_retryable"].includes(item.status)) || null;
      const latestDeployed = siteRebuilds.find((item) => item.status === "deployed") || null;
      const latest = openRebuild || latestDeployed;
      if (review.status !== "approved" || !PUBLIC_LISTING_STATUSES.includes(String(review.franchise_status || "").toLowerCase())) {
        return {
          site_id: pub.site_id,
          domain: pub.domain || pub.name || pub.site_id,
          delivery_status: "not_published",
          verified: false,
          verified_at: null,
          public_url: null,
        };
      }
      if (pub.publication_status !== "published") {
        return {
          site_id: pub.site_id,
          domain: pub.domain || pub.name || pub.site_id,
          delivery_status: "not_published",
          verified: false,
          verified_at: null,
          public_url: null,
        };
      }
      if (!latest) {
        return {
          site_id: pub.site_id,
          domain: pub.domain || pub.name || pub.site_id,
          delivery_status: "unverified",
          verified: false,
          verified_at: null,
          public_url: null,
        };
      }
      if (!openRebuild && latest.status === "deployed" && latest.deployed_at) {
        let receiptDigest = null;
        try {
          const meta = JSON.parse(latest.metadata || "{}");
          if (meta && typeof meta.publish_receipt_digest === "string" && meta.publish_receipt_digest.length > 0 && meta.publish_receipt_digest.length <= 200) {
            receiptDigest = meta.publish_receipt_digest;
          }
        } catch (_error) {
          receiptDigest = null;
        }
        if (receiptDigest) {
          return {
            site_id: pub.site_id,
            domain: pub.domain || pub.name || pub.site_id,
            delivery_status: "verified",
            verified: true,
            verified_at: latest.deployed_at,
            public_url: `https://${pub.domain || "franchisee.id"}/peluang-usaha/${pub.slug}`,
          };
        }
        return {
          site_id: pub.site_id,
          domain: pub.domain || pub.name || pub.site_id,
          delivery_status: "unverified",
          verified: false,
          verified_at: null,
          public_url: null,
        };
      }
      return {
        site_id: pub.site_id,
        domain: pub.domain || pub.name || pub.site_id,
        delivery_status: openRebuild ? openRebuild.status : "unverified",
        verified: false,
        verified_at: null,
        public_url: null,
      };
    });
    let deliveryState = "not_applicable";
    if (review.status === "approved") {
      if (perSite.length > 0 && perSite.every((item) => item.verified)) deliveryState = "verified";
      else deliveryState = "delivery_unresolved";
    }
    const statusLabel = review.status === "pending"
      ? "Diterima, menunggu verifikasi"
      : review.status === "rejected"
        ? "Ditolak"
        : deliveryState === "verified"
          ? "Sudah tayang"
          : "Disetujui, menunggu penerbitan";
    return {
      review_id: review.review_id,
      franchise_id: review.franchise_id,
      brand_name: review.brand_name,
      status: review.status,
      status_label: statusLabel,
      submitted_at: review.created_at,
      decided_at: review.reviewed_at,
      delivery_state: deliveryState,
      receipt: attempt?.public_id || review.review_id,
      attempt_id: attempt?.id || null,
      correction_url: review.status === "rejected" ? "/daftar/?role=franchisor&continue=1&correction=1" : null,
      notice_cleared: review.status !== "pending" ? true : review.trademark_notice_set_at ? false : null,
      per_site_delivery: perSite,
    };
  });
}

async function loadFranchiseeProfile(db, userId) {
  return await db
    .prepare(
      `SELECT id, user_id, name, email, country_code, whatsapp, city_origin, interest_category,
              budget_range, location_plan, message, created_at, updated_at
       FROM franchisee_profiles
       WHERE user_id = ?
       LIMIT 1`,
    )
    .bind(userId)
    .first();
}

async function loadPublicOpportunity(db, franchiseId) {
  return await db
    .prepare(
      `SELECT f.id, f.brand_name, p.slug AS slug, f.category, f.city_origin, f.status, f.verification_tier,
              f.min_investment_idr, f.max_investment_idr, f.total_investment_idr,
              f.estimated_bep_months, f.short_desc, f.logo_url, f.cover_url,
              p.canonical_url, p.publication_status
       FROM franchises f
       INNER JOIN franchise_site_publications p
          ON p.franchise_id = f.id
         AND p.site_id = ?
       WHERE f.id = ? AND ${PUBLIC_LISTING_PREDICATE}
       LIMIT 1`,
    )
    .bind(SITE_FRANCHISEE_ID, franchiseId)
    .first();
}

async function loadSavedOpportunities(db, userId) {
  try {
    const result = await db
      .prepare(
        `SELECT s.id AS saved_id, s.note, s.created_at AS saved_at,
                f.id, f.brand_name, p.slug AS slug, f.category, f.city_origin, f.status, f.verification_tier,
                f.min_investment_idr, f.max_investment_idr, f.total_investment_idr,
                f.estimated_bep_months, f.short_desc, f.logo_url, f.cover_url,
                p.canonical_url, p.publication_status
         FROM franchise_saved_opportunities s
         INNER JOIN franchises f ON f.id = s.franchise_id
         INNER JOIN franchise_site_publications p
           ON p.franchise_id = f.id
          AND p.site_id = s.source_site_id
         WHERE s.user_id = ?
           AND s.source_site_id = ?
           AND ${PUBLIC_LISTING_PREDICATE}
         ORDER BY s.updated_at DESC, s.created_at DESC
         LIMIT 24`,
      )
      .bind(userId, SITE_FRANCHISEE_ID)
      .all();

    return (result.results || []).map((row) => ({
      ...row,
      canonical_url: row.canonical_url || (row.slug ? `/peluang-usaha/${row.slug}` : ""),
      budget_fit: "unknown",
      budget_label: "Tersimpan",
      reasons: ["Tersimpan di akun Anda"],
    }));
  } catch (error) {
    if (isMissingSavedTableError(error)) return [];
    throw error;
  }
}

async function loadFranchiseeInquiryHistory(db, userId, franchiseeProfileId) {
  const result = await db
    .prepare(
      `SELECT fl.id, fl.franchise_id, fl.status, fl.message, fl.created_at, fl.updated_at,
              f.brand_name, f.slug, f.category,
              p.canonical_url
       FROM franchise_leads fl
       LEFT JOIN franchises f ON f.id = fl.franchise_id
       LEFT JOIN franchise_site_publications p
         ON p.franchise_id = fl.franchise_id
        AND p.site_id = ?
       WHERE fl.franchisee_user_id = ?
          OR (? IS NOT NULL AND fl.franchisee_profile_id = ?)
       ORDER BY fl.created_at DESC
       LIMIT 20`,
    )
    .bind(SITE_FRANCHISEE_ID, userId, franchiseeProfileId || null, franchiseeProfileId || null)
    .all();
  return result.results || [];
}

async function loadFranchiseeLead(db, leadId) {
  return await db
    .prepare(
      `SELECT fl.id, fl.franchise_id, fl.status, fl.message, fl.created_at, fl.updated_at,
              f.brand_name, f.slug, f.category,
              p.canonical_url
       FROM franchise_leads fl
       LEFT JOIN franchises f ON f.id = fl.franchise_id
       LEFT JOIN franchise_site_publications p
         ON p.franchise_id = fl.franchise_id
        AND p.site_id = ?
       WHERE fl.id = ?
       LIMIT 1`,
    )
    .bind(SITE_FRANCHISEE_ID, leadId)
    .first();
}
