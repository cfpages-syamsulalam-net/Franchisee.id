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
import { INELIGIBLE_PENDING_MESSAGE, UNEXPECTED_CONTACT_MESSAGE, pendingDeclarationSummary, pendingSnapshotVersion, readEligiblePendingReview, readPendingReview } from "./_pending-declaration.js";
import { PUBLIC_LISTING_PREDICATE, PUBLIC_LISTING_STATUSES } from "../src/lib/public-listing.js";

const RECOMMENDATION_LIMIT = 6;

export const profileLoaders = {
  loadFranchiseeInquiryHistory,
  loadFranchiseeLead,
  loadFranchiseeProfile,
  loadPublicOpportunity,
  loadSavedOpportunities,
};

export async function loadProfileData(db, actor, options = {}) {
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
      `SELECT f.id, f.owner_user_id, f.brand_name, COALESCE(p.slug, f.slug) AS slug, f.category, f.status, f.verification_tier,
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
              p.id AS publication_id, p.publication_status, p.canonical_url, p.last_synced_at,
              lc.franchise_id AS lc_franchise_id, lc.company_name AS lc_company_name, lc.pic_name AS lc_pic_name,
              lc.email_contact AS lc_email_contact, lc.country_code AS lc_country_code, lc.whatsapp AS lc_whatsapp,
              lc.website_url AS lc_website_url, lc.instagram_url AS lc_instagram_url, lc.facebook_url AS lc_facebook_url,
              lc.tiktok_url AS lc_tiktok_url, lc.youtube_url AS lc_youtube_url, lc.linkedin_url AS lc_linkedin_url,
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
       LEFT JOIN listing_contacts lc
         ON lc.franchise_id = f.id
        AND lc.owner_user_id = ?
        AND f.owner_user_id = ?
       WHERE (f.owner_user_id = ?
          OR (f.owner_user_id IS NULL AND ? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       ORDER BY f.updated_at DESC, f.brand_name ASC`,
    )
    .bind(
      actor.id,
      actor.id,
      `-${OWNER_LISTING_EDIT_INTERVAL_HOURS} hours`,
      SITE_FRANCHISEE_ID,
      actor.id,
      actor.id,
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
      `SELECT r.id AS review_id, r.franchise_id, f.brand_name, r.status
       FROM franchise_submission_reviews r
       JOIN franchises f ON f.id = r.franchise_id
       WHERE r.applicant_user_id = ?
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 200`,
    )
    .bind(actor.id)
    .all();
  const declaredNoticeResult = await db
    .prepare(
      `SELECT a.id AS attempt_id, a.franchise_id, f.brand_name
       FROM franchisor_submission_attempts a
       JOIN listing_declarations d
         ON d.attempt_id = a.id AND d.franchise_id = a.franchise_id AND d.user_id = a.user_id
       JOIN franchises f ON f.id = a.franchise_id
       WHERE a.user_id = ? AND a.kind = 'brand' AND a.status = 'approved'
         AND d.site_id = ? AND d.authority = 1 AND d.truth = 1
         AND NOT EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = a.franchise_id)
       ORDER BY a.created_at ASC, a.id ASC
       LIMIT 200`,
    )
    .bind(actor.id, SITE_FRANCHISEE_ID)
    .all();
  const seenNoticeBrands = new Set();
  const applicantNotices = [];
  let brandProofAutoEnabled = false;
  let brandProofHidesEnabled = false;
  let brandProofs = [];
  const grantedFranchiseIds = new Set();
  try {
    const bpControl = await db
      .prepare(
        `SELECT c.auto_enabled, c.hides_enabled, c.active_policy_version, c.suspended_policy_versions_json,
                p.enabled AS policy_enabled, p.suspended_at AS policy_suspended_at,
                p.verifier_route, p.verifier_version, p.is_test_policy
         FROM brand_proof_control c
         LEFT JOIN brand_proof_policies p ON p.policy_version = c.active_policy_version
         WHERE c.control_key = ?
         LIMIT 1`,
      )
      .bind(SITE_FRANCHISEE_ID)
      .first();
    let suspendedList = [];
    try {
      const parsedSusp = JSON.parse(bpControl?.suspended_policy_versions_json || "[]");
      if (Array.isArray(parsedSusp)) suspendedList = parsedSusp.map(String);
    } catch { suspendedList = []; }
    const envAuto = options?.env?.BRAND_PROOF_AUTO_ENABLED === "1" || options?.env?.BRAND_PROOF_AUTO_ENABLED === "true";
    const allowTest = options?.env?.BRAND_PROOF_ALLOW_TEST_PINS === "1";
    const policyOk = Boolean(
      bpControl
      && bpControl.active_policy_version
      && Number(bpControl.policy_enabled) === 1
      && !bpControl.policy_suspended_at
      && !suspendedList.includes(bpControl.active_policy_version)
      && bpControl.verifier_route === "actions_pyhanko"
      && bpControl.verifier_version === "pyhanko-0.38.2-v1"
      && (Number(bpControl.is_test_policy) === 0 || allowTest),
    );
    brandProofAutoEnabled = Boolean(envAuto && Number(bpControl?.auto_enabled) === 1 && policyOk);
    brandProofHidesEnabled = Boolean(brandProofAutoEnabled && Number(bpControl?.hides_enabled) === 1);
    const activeGrantsRes = await db
      .prepare(
        `SELECT DISTINCT bp.franchise_id
         FROM brand_proofs bp
         JOIN brand_proof_generations bpg ON bpg.site_id = bp.site_id AND bpg.publication_id = bp.publication_id
         JOIN brand_proof_policies bpp ON bpp.policy_version = bp.policy_version
         LEFT JOIN brand_proof_control bpc ON bpc.control_key = bp.site_id
         JOIN users bpu ON bpu.id = bp.target_owner_user_id
         WHERE bp.requester_user_id = ? AND bp.site_id = ? AND bp.purpose = 'badge' AND bp.state = 'granted'
           AND bpg.generation = bp.material_generation
           AND bpp.enabled = 1 AND bpp.suspended_at IS NULL
           AND bpp.verifier_route = 'actions_pyhanko' AND bpp.verifier_version = 'pyhanko-0.38.2-v1'
           AND (bpp.is_test_policy = 0 OR ? = 1)
           AND (bpc.control_key IS NULL OR instr(bpc.suspended_policy_versions_json, '"' || bp.policy_version || '"') = 0)
           AND bpu.status = 'active'
           AND bp.requester_identity_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM user_identities bpui WHERE bpui.id = bp.requester_identity_id AND bpui.user_id = bp.requester_user_id AND bpui.revoked_at IS NULL)
           AND EXISTS (SELECT 1 FROM user_roles bpr WHERE bpr.user_id = bp.target_owner_user_id AND bpr.role = 'franchisor' AND (bpr.scope_type = 'network' OR bpr.site_id = bp.site_id))
           AND bp.protection_start <= date('now')
           AND ((bp.effective_end_at IS NOT NULL AND datetime('now', '+' || COALESCE(bpc.max_build_refresh_window_hours, 24) || ' hours') <= bp.effective_end_at AND datetime('now') < bp.effective_end_at)
                OR (bp.effective_end_at IS NULL AND date('now') < bp.protection_end AND (bp.permission_end IS NULL OR date('now') < bp.permission_end)))`,
      )
      .bind(actor.id, SITE_FRANCHISEE_ID, allowTest ? 1 : 0)
      .all();
    for (const g of activeGrantsRes.results || []) {
      grantedFranchiseIds.add(g.franchise_id);
    }
    const bpRows = await db
      .prepare(
        `SELECT id, purpose, grant_type, publication_id, franchise_id, target_slug, state, reason_code,
                registration_number, cert_brand_name, cert_class, holder_display_name, protection_end,
                permission_end, upload_deadline_at, decision_at, withdrawal_reason, withdrawn_at, updated_at
         FROM brand_proofs
         WHERE requester_user_id = ? AND site_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
      )
      .bind(actor.id, SITE_FRANCHISEE_ID)
      .all();
    const rawProofs = bpRows.results || [];
    const deliveryIds = rawProofs
      .filter((r) => ["granted", "withdrawn", "expired", "invalidated", "hidden", "erased"].includes(r.state))
      .map((r) => r.id);
    let deliveryMap = new Map();
    if (deliveryIds.length > 0) {
      const { lookupDeliveryStatusBatch } = await import("./_brand-proof-core.js");
      deliveryMap = await lookupDeliveryStatusBatch(db, deliveryIds);
    }
    brandProofs = rawProofs.map((r) => ({ ...r, delivery_status: deliveryMap.get(r.id) || "none" }));
  } catch {
    // Graceful when running against a schema prior to migration 0061
  }

  for (const row of noticesResult.results || []) {
    if (seenNoticeBrands.has(row.franchise_id) || grantedFranchiseIds.has(row.franchise_id)) continue;
    seenNoticeBrands.add(row.franchise_id);
    const notice = applicantNotice(null, { franchiseId: row.franchise_id });
    applicantNotices.push({
      review_id: row.review_id,
      franchise_id: row.franchise_id,
      brand_name: row.brand_name,
      set_at: null,
      ...notice,
    });
  }
  for (const row of declaredNoticeResult.results || []) {
    if (seenNoticeBrands.has(row.franchise_id) || grantedFranchiseIds.has(row.franchise_id)) continue;
    seenNoticeBrands.add(row.franchise_id);
    const notice = applicantNotice(null, { franchiseId: row.franchise_id });
    applicantNotices.push({
      review_id: null,
      attempt_id: row.attempt_id,
      franchise_id: row.franchise_id,
      brand_name: row.brand_name,
      set_at: null,
      ...notice,
    });
  }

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
    brand_proof_auto_enabled: brandProofAutoEnabled,
    brand_proof_hides_enabled: brandProofHidesEnabled,
    brand_proofs: brandProofs,
    owned_franchises: ownedRows.map((row) => {
      const {
        lc_franchise_id, lc_company_name, lc_pic_name, lc_email_contact, lc_country_code,
        lc_whatsapp, lc_website_url, lc_instagram_url, lc_facebook_url, lc_tiktok_url,
        lc_youtube_url, lc_linkedin_url,
        ...cleanRow
      } = row;
      const isOwned = cleanRow.owner_user_id === actor.id;
      return {
        ...cleanRow,
        listing_contact: isOwned && lc_franchise_id ? {
          company_name: lc_company_name,
          pic_name: lc_pic_name,
          email_contact: lc_email_contact,
          country_code: lc_country_code,
          whatsapp: lc_whatsapp,
          website_url: lc_website_url,
          instagram_url: lc_instagram_url,
          facebook_url: lc_facebook_url,
          tiktok_url: lc_tiktok_url,
          youtube_url: lc_youtube_url,
          linkedin_url: lc_linkedin_url,
        } : null,
        publication_distribution: publicationDistribution.get(row.id) || [],
        structured_locations: structuredLocations.get(row.id) || [],
        location_override_active: (structuredLocations.get(row.id) || []).some((item) => item.source_field === "owner_profile"),
        edit_locked: isOwned ? Number(row.owner_edits_window || 0) > 0 : true,
        edit_interval_hours: OWNER_LISTING_EDIT_INTERVAL_HOURS,
        can_edit: isOwned,
      };
    }),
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
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 50`,
    )
    .bind(userId)
    .all();
  const reviews = (reviewsResult.results || []).map((row) => ({ ...row, source: "review" }));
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
  const declaredResult = await db
    .prepare(
      `SELECT a.id AS attempt_id, a.franchise_id, a.public_id, a.created_at,
              f.brand_name, f.slug, f.status AS franchise_status, f.owner_user_id
       FROM franchisor_submission_attempts a
       JOIN listing_declarations d
         ON d.attempt_id = a.id AND d.franchise_id = a.franchise_id AND d.user_id = a.user_id
       JOIN franchises f ON f.id = a.franchise_id
       WHERE a.user_id = ? AND a.kind = 'brand' AND a.status = 'approved'
         AND d.authority = 1 AND d.truth = 1
         AND NOT EXISTS (SELECT 1 FROM franchise_submission_reviews r WHERE r.franchise_id = a.franchise_id)
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT 50`,
    )
    .bind(userId)
    .all();
  const declared = (declaredResult.results || []).map((row) => ({
    review_id: null,
    franchise_id: row.franchise_id,
    status: "published",
    created_at: row.created_at,
    reviewed_at: null,
    trademark_notice_set_at: null,
    brand_name: row.brand_name,
    slug: row.slug,
    franchise_status: row.franchise_status,
    owner_user_id: row.owner_user_id,
    source: "declared",
    attempt_id: row.attempt_id,
    public_id: row.public_id,
  }));
  const combined = [...reviews, ...declared]
    .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || ""))
      || String(b.review_id || b.attempt_id || b.franchise_id || "").localeCompare(String(a.review_id || a.attempt_id || a.franchise_id || "")))
    .slice(0, 50);
  if (!combined.length) return [];
  const franchiseIds = [...new Set(combined.map((row) => row.franchise_id))];
  const placeholders = franchiseIds.map(() => "?").join(",");
  const declResult = await db
    .prepare(
      `SELECT franchise_id FROM listing_declarations
       WHERE site_id = ? AND authority = 1 AND truth = 1 AND franchise_id IN (${placeholders})`,
    )
    .bind(SITE_FRANCHISEE_ID, ...franchiseIds)
    .all();
  const declaredSet = new Set((declResult.results || []).map((row) => row.franchise_id));
  const heldResult = await db
    .prepare(
      `SELECT franchise_id FROM legacy_declaration_holds
       WHERE site_id = ? AND franchise_id IN (${placeholders})`,
    )
    .bind(SITE_FRANCHISEE_ID, ...franchiseIds)
    .all();
  const heldSet = new Set((heldResult.results || []).map((row) => row.franchise_id));
  const publicationsResult = await db
    .prepare(
      `SELECT p.franchise_id, p.site_id, p.slug, p.publication_status, p.first_published_at,
              ns.domain, ns.name,
              EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = p.id AND mh.site_id = p.site_id AND mh.cleared_at IS NULL) AS moderation_held,
              EXISTS (SELECT 1 FROM franchise_submission_reviews sr WHERE sr.franchise_id = p.franchise_id AND sr.status <> 'approved') AS review_blocked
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

  const historyEntries = [];
  for (const review of combined) {
    const attempt = review.source === "declared"
      ? (attempts.find((item) => item.id === review.attempt_id) || null)
      : (attempts.find((item) => item.franchise_id === review.franchise_id) || null);
    const hasDeclaration = declaredSet.has(review.franchise_id);
    const siteRows = publications.filter((pub) => pub.franchise_id === review.franchise_id);
    const approvedLike = review.status === "approved" || review.status === "published";
    const perSite = siteRows.map((pub) => {
      const siteRebuilds = rebuilds.filter((item) => item.franchise_id === review.franchise_id && item.site_id === pub.site_id);
      const openRebuild = siteRebuilds.find((item) => ["pending", "queued", "failed_retryable"].includes(item.status)) || null;
      const latestDeployed = siteRebuilds.find((item) => item.status === "deployed") || null;
      const latest = openRebuild || latestDeployed;
      const heldWithoutDeclaration = pub.site_id === SITE_FRANCHISEE_ID && heldSet.has(review.franchise_id) && !hasDeclaration;
      const moderationHeld = pub.site_id === SITE_FRANCHISEE_ID && Number(pub.moderation_held || 0) === 1;
      const reviewBlocked = pub.site_id === SITE_FRANCHISEE_ID && Number(pub.review_blocked || 0) === 1;
      if (!approvedLike || heldWithoutDeclaration || moderationHeld || reviewBlocked || !PUBLIC_LISTING_STATUSES.includes(String(review.franchise_status || "").toLowerCase())) {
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
    if (approvedLike) {
      if (perSite.length > 0 && perSite.every((item) => item.verified)) deliveryState = "verified";
      else if (perSite.length > 0 && perSite.every((item) => item.delivery_status === "not_published")) deliveryState = "not_displayed";
      else deliveryState = "delivery_unresolved";
    }
    const isPending = review.status === "pending";
    let awaitingDeclaration = isPending && !hasDeclaration;
    let declarationSummary = null;
    let unexpectedContact = false;
    if (awaitingDeclaration && review.review_id) {
      const pendingRow = await readEligiblePendingReview(db, review.review_id, userId);
      if (pendingRow) {
        const version = await pendingSnapshotVersion(pendingRow);
        declarationSummary = await pendingDeclarationSummary(pendingRow, version);
      } else {
        const rawPending = await readPendingReview(db, review.review_id, userId);
        unexpectedContact = Number(rawPending?.has_unexpected_contact || 0) === 1;
      }
      if (!declarationSummary) {
        awaitingDeclaration = false;
      }
    }
    const statusLabel = isPending
      ? (awaitingDeclaration
        ? "Menunggu pernyataan pemohon"
        : (unexpectedContact ? UNEXPECTED_CONTACT_MESSAGE : (!hasDeclaration ? INELIGIBLE_PENDING_MESSAGE : "Diterima, menunggu verifikasi")))
      : review.status === "rejected"
        ? "Ditolak"
        : deliveryState === "verified"
          ? "Sudah tayang"
          : deliveryState === "not_displayed"
            ? "Tidak ditampilkan"
            : "Menunggu penerbitan";
    historyEntries.push({
      review_id: review.review_id,
      franchise_id: review.franchise_id,
      brand_name: review.brand_name,
      status: review.status,
      status_label: statusLabel,
      submitted_at: review.created_at,
      decided_at: review.reviewed_at,
      delivery_state: deliveryState,
      awaiting_declaration: awaitingDeclaration,
      has_declaration: hasDeclaration,
      self_published: review.source === "declared",
      receipt: attempt?.public_id || review.review_id,
      attempt_id: attempt?.id || review.attempt_id || null,
      correction_url: review.status === "rejected" ? "/daftar/?role=franchisor&continue=1&correction=1" : null,
      notice_cleared: isPending ? (review.trademark_notice_set_at ? false : null) : true,
      per_site_delivery: perSite,
      declaration_summary: declarationSummary,
      declaration_version: declarationSummary ? declarationSummary.version : null,
    });
  }
  return historyEntries;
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
