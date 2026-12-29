import { SITE_ID } from "./_dashboard-schemas.js";
import { randomId } from "./_dashboard-utils.js";

function canonicalValue(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Deterministic, dependency-free fingerprint of a reviewed snapshot. This is a
// version token for optimistic concurrency, not a secret or password hash.
export function reviewVersion(payload) {
  const text = canonicalValue(payload);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return `rv1_${hash.toString(16).padStart(16, "0")}_${text.length}`;
}

function normalize(value) {
  return value === undefined ? null : value;
}

export function brandReviewVersion(row) {
  return reviewVersion({
    review: {
      id: normalize(row.id),
      franchise_id: normalize(row.franchise_id),
      applicant_user_id: normalize(row.applicant_user_id),
      status: normalize(row.status),
      review_notes: normalize(row.review_notes),
      trademark_notice: normalize(row.trademark_notice),
      trademark_notice_set_at: normalize(row.trademark_notice_set_at),
      trademark_notice_set_by: normalize(row.trademark_notice_set_by),
      created_at: normalize(row.review_created_at ?? row.created_at),
      updated_at: normalize(row.review_updated_at ?? row.updated_at),
    },
    applicant: {
      user_id: normalize(row.applicant_user_id),
      status: normalize(row.applicant_status),
      email: normalize(row.applicant_email),
    },
    listing: {
      id: normalize(row.franchise_id),
      brand_name: normalize(row.brand_name),
      status: normalize(row.franchise_status),
      owner_user_id: normalize(row.owner_user_id),
      source_sheet: normalize(row.source_sheet),
      verification_tier: normalize(row.verification_tier),
      slug: normalize(row.slug),
    },
    publication: {
      id: normalize(row.publication_id),
      site_id: normalize(row.publication_site_id),
      slug: normalize(row.publication_slug),
      publication_status: normalize(row.publication_status),
    },
    evidence: {
      company_name: normalize(row.company_name),
      legal_name: normalize(row.legal_name),
      pic_name: normalize(row.pic_name),
      nib_number: normalize(row.nib_number),
      haki_status: normalize(row.haki_status),
      haki_number: normalize(row.haki_number),
      email_contact: normalize(row.email_contact),
      whatsapp: normalize(row.whatsapp),
      website_url: normalize(row.website_url),
      instagram_url: normalize(row.instagram_url),
      facebook_url: normalize(row.facebook_url),
      tiktok_url: normalize(row.tiktok_url),
      youtube_url: normalize(row.youtube_url),
      linkedin_url: normalize(row.linkedin_url),
    },
  });
}

export function claimReviewVersion(row) {
  return reviewVersion({
    claim: {
      id: normalize(row.id),
      franchise_id: normalize(row.franchise_id),
      claimant_user_id: normalize(row.claimant_user_id),
      franchisor_profile_id: normalize(row.franchisor_profile_id),
      status: normalize(row.status),
      evidence_text: normalize(row.evidence_text),
      review_notes: normalize(row.review_notes),
      created_at: normalize(row.claim_created_at ?? row.created_at),
      updated_at: normalize(row.claim_updated_at ?? row.updated_at),
    },
    claimant: {
      user_id: normalize(row.claimant_user_id),
      status: normalize(row.claimant_status),
      email: normalize(row.claimant_email),
    },
    listing: {
      id: normalize(row.franchise_id),
      brand_name: normalize(row.brand_name),
      status: normalize(row.franchise_status),
      owner_user_id: normalize(row.owner_user_id),
      source_sheet: normalize(row.source_sheet),
      verification_tier: normalize(row.verification_tier),
    },
    evidence: {
      company_name: normalize(row.company_name),
      pic_name: normalize(row.pic_name),
      nib_number: normalize(row.nib_number),
      haki_status: normalize(row.haki_status),
      haki_number: normalize(row.haki_number),
      email_contact: normalize(row.email_contact),
      whatsapp: normalize(row.whatsapp),
      website_url: normalize(row.website_url),
    },
  });
}

export function editReviewVersion(row) {
  return reviewVersion({
    suggestion: {
      id: normalize(row.id),
      franchise_id: normalize(row.franchise_id),
      site_id: normalize(row.site_id),
      suggested_by_user_id: normalize(row.suggested_by_user_id),
      status: normalize(row.status),
      field_name: normalize(row.field_name),
      old_value: normalize(row.old_value),
      suggested_value: normalize(row.suggested_value),
      reason: normalize(row.reason),
      review_notes: normalize(row.review_notes),
      created_at: normalize(row.suggestion_created_at ?? row.created_at),
      updated_at: normalize(row.suggestion_updated_at ?? row.updated_at),
    },
    listing: {
      id: normalize(row.franchise_id),
      brand_name: normalize(row.brand_name),
      status: normalize(row.franchise_status),
      owner_user_id: normalize(row.owner_user_id),
      franchise_updated_at: normalize(row.franchise_updated_at),
      publication_status: normalize(row.publication_status),
    },
    profile: {
      id: normalize(row.profile_id),
      updated_at: normalize(row.profile_updated_at),
    },
  });
}

// The columns a row version is computed from. Every list query and its detail query must select all of them.
const VERSION_KEYS = Object.freeze({
  brand: ["id", "status", "review_updated_at", "trademark_notice_set_at", "franchise_status", "franchise_updated_at",
    "publication_status", "publication_updated_at", "profile_updated_at", "applicant_status", "has_declaration"],
  claim: ["id", "status", "claim_updated_at", "franchise_status", "franchise_updated_at", "profile_updated_at", "claimant_status"],
  report: ["id", "created_at", "handled_at", "publication_status", "held"],
  edit: ["id", "status", "updated_at", "franchise_updated_at", "publication_status", "profile_updated_at"],
  payment: ["id", "review_status", "updated_at", "order_status", "order_updated_at"],
  email: ["id", "status", "updated_at", "attempt_count"],
});

export const REVIEW_ROW_VERSION_KINDS = Object.freeze(Object.keys(VERSION_KEYS));

export function rowVersion(kind, row) {
  return reviewVersion({ kind, values: VERSION_KEYS[kind].map((key) => row[key] ?? null) });
}

export function decisionToken() {
  return `decision_${randomId()}`;
}

// The second statement removes the temporary check row; the first one aborts
// the whole D1 batch through the CHECK constraint when the condition is false.
export function commitGuardStatements(db, token, conditionSql, params = []) {
  return [
    db
      .prepare(`INSERT INTO review_commit_guards (token, ok) SELECT ?, CASE WHEN (${conditionSql}) THEN 1 ELSE 0 END`)
      .bind(token, ...params),
    db.prepare("DELETE FROM review_commit_guards WHERE token = ?").bind(token),
  ];
}

export function guardedAuditStatement(db, conditionSql, conditionParams, action, entityType, entityId, metadata, actorUserId) {
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE (${conditionSql})`,
    )
    .bind(`audit_${randomId()}`, actorUserId || null, SITE_ID, action, entityType, entityId || null, JSON.stringify(metadata || {}), ...conditionParams);
}

export function networkAdminActorPredicate(alias = "actor") {
  return `EXISTS (SELECT 1 FROM user_roles ${alias} JOIN users ${alias}_user ON ${alias}_user.id = ${alias}.user_id WHERE ${alias}.user_id = ? AND ${alias}_user.status = 'active' AND ${alias}.role = 'admin' AND ${alias}.scope_type = 'network' AND ${alias}.scope_id = 'network')`;
}

// Whether a role grant reaches this site: network scope on the network, or site scope on this site with no other
// site named. The same reach as adminActorPredicate below.
export function grantReachesThisSite(grant) {
  if (!grant || typeof grant !== "object") return false;
  if (grant.scope_type === "network") return grant.scope_id === "network";
  return grant.scope_type === "site" && grant.scope_id === SITE_ID
    && (grant.site_id === undefined || grant.site_id === null || grant.site_id === "" || grant.site_id === SITE_ID);
}

/** The one effective-admin test for reading, withdrawing and suspending brand proofs. */
export function isEffectiveAdminGrant(grant) {
  return grantReachesThisSite(grant) && grant.role === "admin";
}

export function adminActorPredicate(alias = "actor") {
  return `EXISTS (SELECT 1 FROM user_roles ${alias} JOIN users ${alias}_user ON ${alias}_user.id = ${alias}.user_id WHERE ${alias}.user_id = ? AND ${alias}_user.status = 'active' AND ${alias}.role = 'admin' AND ((${alias}.scope_type = 'network' AND ${alias}.scope_id = 'network') OR (${alias}.scope_type = 'site' AND ${alias}.scope_id = '${SITE_ID}' AND (${alias}.site_id IS NULL OR ${alias}.site_id = '' OR ${alias}.site_id = '${SITE_ID}'))))`;
}

export function isVersionMatch(expected, actual) {
  return typeof expected === "string" && expected.length > 0 && expected.length <= 256 && expected === actual;
}
