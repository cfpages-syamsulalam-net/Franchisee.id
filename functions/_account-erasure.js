/**
 * Account erasure — plan step 0.7b, mapped against the live schema in the plan's §5.6b.
 *
 * This is not a mass delete, and not by preference. Three constraints fix the shape:
 *
 *   1. `franchise_submission_reviews.applicant_user_id` is NOT NULL with no ON DELETE, so a `users` row cannot be
 *      deleted once such a review exists.
 *   2. Letting `ON DELETE CASCADE` run would take `premium_orders`, `premium_payment_confirmations`,
 *      `franchise_subscriptions` and both event timelines — the financial and audit records we are obliged to
 *      keep, and the membership history the whole premium design depends on.
 *   3. The ownership-proof rows are what make brand removal trustworthy.
 *
 * So three different things happen to three kinds of row:
 *
 *   - **Content that is only theirs** is removed or cleared.
 *   - **Pointers that say "this person acted"** are nulled where the column allows it, so the record survives
 *     without the name.
 *   - **The `users` row becomes an anonymous shell**, never deleted. Orders, confirmations, subscriptions,
 *     timelines and ownership proofs keep pointing at it, and it identifies nobody.
 *
 * How it runs (findings-7, "Architecture change"):
 *
 *   1. `buildErasurePlan` only reads. Every group of records has one definition with a bounded read and fixed
 *      column list. It answers `ready`, `deferred` (something is pending, shared or unclear: nothing is written and
 *      the account stays usable) or `unavailable` (a read failed or came back malformed).
 *   2. `commitErasurePlan` runs one D1 batch. It starts with guards that compare every captured group with the live
 *      rows in both directions, changes only the captured IDs, and ends with guards on the required final state.
 *      Any difference aborts the whole batch.
 *   3. No object is deleted here. Exclusive public objects are queued in `asset_cleanup_outbox` for the one
 *      consumer in `_asset-cleanup.mjs`; private, linked, legacy, reserved, shared and unclear objects are kept.
 *
 * `user_blocks` is kept on purpose: a salted hash, a reason and a timestamp, which is what refuses their return.
 * The signed consent is kept as evidence. The account at the sign-in provider and the other site's cached copy of a
 * page are not touched from here.
 *
 * **Site-agnostic on purpose.** This file is a shared copy, so it must not know which site it runs on: the caller
 * passes `homeSiteId`, and every other site comes from the publication rows.
 */

import { isProviderMessageId } from "./_mail-outcome.js";
import { siteRebuildStatements } from "./_site-publish-queue.js";
import { BRAND_PROOF_SITE_ID, brandProofErasureStatements, sqlNowIso } from "./_brand-proof-core.js";
import {
  resolveBucket,
  validateCleanupKey,
  CLEANUP_READY_REASON,
  PUBLIC_BUCKET,
  PROTECTED_KEY_PREFIX,
  MAX_CLEANUP_ATTEMPTS,
  objectReferenceSelects,
  oddValuePaths,
  oddValueSelects,
  MAX_ODD_BYTES,
  MAX_ODD_VALUES,
  outboxInsertStatement,
  runCleanup,
  compound,
} from "./_asset-cleanup.mjs";
import { namesKey } from "./_object-paths.mjs";
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import { acknowledged } from "./_active-actor.js";

/**
 * Outer limits. Every read asks for one row more than its limit; any overflow defers before a write. The byte and
 * statement limits keep one plan inside one D1 batch.
 */
const ERASURE_LIMITS = Object.freeze({
  maxBrands: 50,
  maxAssets: 500,
  maxTexts: 500,
  maxRows: 500,
  // Audit and mail history grows with ordinary use; only identifying columns are captured.
  maxHistoryRows: 2000,
  maxTotalRows: 6000,
  maxBindingBytes: 1000000,
  maxTotalBytes: 4000000,
  maxGuardParams: 90,
  maxStatements: 400,
});

/**
 * Rows that exist only because of this person, and that no financial or audit obligation needs.
 * Each entry is [table, column]. Both are verified against the live database, not inferred.
 * Profiles that a retained record still points at are cleared in place instead of deleted.
 */
const PERSONAL_TABLES = [
  ["user_identities", "user_id"],
  ["user_roles", "user_id"],
  ["franchisee_profiles", "user_id"],
  ["franchisor_profiles", "user_id"],
  ["listing_contacts", "owner_user_id"],
  ["franchise_saved_opportunities", "user_id"],
  ["staff_google_connections", "user_id"],
  ["staff_google_oauth_states", "user_id"],
  ["premium_notifications", "user_id"],
  ["premium_grace_notifications", "user_id"],
  ["premium_subscription_reminders", "user_id"],
  ["premium_annual_reports", "user_id"],
];

/** Personal tables whose rows are handled by captured ID rather than by one DELETE per column. */
const HANDLED_BY_ID = new Set(["franchisee_profiles", "franchisor_profiles", "listing_contacts"]);

/**
 * Pointers sitting on records we keep. The record survives; the name attached to it does not.
 * Each entry is [table, column].
 *
 * **Every column here must be nullable — check with `pragma_table_info` before adding one.** Two that were
 * obvious candidates are deliberately absent because they are `TEXT NOT NULL`, and setting them to NULL raises
 * `NOT NULL constraint failed`, which aborts the *entire* batch:
 *
 *   - `listing_edit_suggestions.suggested_by_user_id`
 *   - `listing_outreach_events.staff_user_id`
 *
 * They are left pointing at the shell instead.
 */
const ACTOR_POINTERS = [
  ["audit_events", "actor_user_id"],
  ["email_role_grants", "applied_user_id"],
  ["franchise_product_events", "user_id"],
  ["franchise_quality_checks", "reviewer_user_id"],
  ["franchise_removals", "requested_by_user_id"],
  ["franchise_removals", "revoked_by_user_id"],
  ["listing_edit_suggestions", "reviewed_by_user_id"],
  ["listing_outreach_statuses", "assigned_staff_user_id"],
  ["ocr_batch_runs", "requested_by_user_id"],
  ["ocr_jobs", "requested_by_user_id"],
  ["ocr_provider_configs", "updated_by_user_id"],
  ["ocr_run_leases", "owner_user_id"],
  ["ocr_scheduler_configs", "updated_by_user_id"],
  ["premium_funnel_events", "user_id"],
  ["premium_payment_confirmations", "reviewed_by_user_id"],
  ["premium_settings", "updated_by_user_id"],
  ["site_rebuild_requests", "requested_by_user_id"],
  ["user_membership_events", "recorded_by_user_id"],
  ["user_status_events", "actor_user_id"],
];

/**
 * Which brands this person is authorised to have erased, and which are deliberately left standing.
 *
 * The rule is that brand data only goes once the person has *claimed* the brand and been approved as its owner.
 * `franchises.owner_user_id` alone does not establish that — nothing in the schema binds the column to a claim —
 * so this uses the same provenance predicate the brand-removal action does. A brand they merely have a profile
 * attached to is left alone and **reported**, so an operator can tell a decision from an oversight.
 */
export async function findErasureBrands(db, userId) {
  const rows = await db
    .prepare(
      `SELECT f.id,
              CASE WHEN EXISTS (
                     SELECT 1 FROM franchise_claims c
                     WHERE c.franchise_id = f.id AND c.status = 'approved' AND c.claimant_user_id = f.owner_user_id
                   )
                   OR EXISTS (
                     SELECT 1 FROM franchise_submission_reviews r
                     WHERE r.franchise_id = f.id AND r.status = 'approved' AND r.applicant_user_id = f.owner_user_id
                   )
                   OR (
                     f.owner_user_id = ?
                     AND EXISTS (
                       SELECT 1 FROM listing_declarations d
                       JOIN franchisor_submission_attempts a
                         ON a.id = d.attempt_id AND a.franchise_id = d.franchise_id AND a.user_id = d.user_id
                       JOIN franchise_site_publications p
                         ON p.franchise_id = d.franchise_id AND p.site_id = d.site_id
                       WHERE d.franchise_id = f.id AND d.site_id = 'site_franchisee_id'
                         AND d.user_id = f.owner_user_id AND d.authority = 1 AND d.truth = 1
                         AND a.kind = 'brand' AND a.status = 'approved'
                         AND a.franchise_id = f.id AND a.user_id = f.owner_user_id
                         AND p.franchise_id = f.id
                     )
                   )
               THEN 1 ELSE 0 END AS proven
         FROM franchises f
         WHERE f.owner_user_id = ?`
    )
    .bind(userId, userId)
    .all();

  const list = (rows && rows.results) || rows || [];
  return {
    proven: list.filter((row) => Number(row.proven) === 1).map((row) => row.id),
    unproven: list.filter((row) => Number(row.proven) !== 1).map((row) => row.id),
  };
}

/** The address written over the real one. Unique per user, so the partial email index stays satisfied. */
export function erasedEmailPlaceholder(userId) {
  return `deleted+${userId}@deleted.invalid`;
}

/**
 * The value written over `clerk_user_id`.
 *
 * Not NULL, because the column is `NOT NULL UNIQUE` and rewriting a SQLite table to relax that would be a far
 * larger operation than this problem deserves. A per-user tombstone value is unique, satisfies the constraint,
 * and cannot ever equal a real Clerk user id — so the owning application can no longer resolve this row, which is
 * the entire point.
 */
export function erasedClerkIdPlaceholder(userId) {
  return `deleted:${userId}`;
}

/** Whether an address is one an erasure wrote: nothing may be sent to it again. */
export const isErasedEmail = (address) => /^deleted\+.*@deleted\.invalid$/.test(String(address || ""));

/**
 * The personal tables and actor pointers an erasure covers, as data rather than side effects.
 *
 * Exposed separately so a test can assert the shape — which tables are touched, and in which way — without
 * running anything.
 */
export function erasurePlan(userId) {
  return {
    deletes: PERSONAL_TABLES.map(function (entry) {
      return { table: entry[0], column: entry[1], sql: `DELETE FROM ${entry[0]} WHERE ${entry[1]} = ?` };
    }),
    nulls: ACTOR_POINTERS.map(function (entry) {
      return {
        table: entry[0],
        column: entry[1],
        sql: `UPDATE ${entry[0]} SET ${entry[1]} = NULL WHERE ${entry[1]} = ? AND ${entry[1]} IS NOT NULL`,
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Relations: the fixed definitions the planner reads and the commit compares.
// ---------------------------------------------------------------------------------------------------------------

const inList = (column) => `${column} IN (SELECT value FROM json_each(?))`;
const encoder = new TextEncoder();
const utf8Bytes = (text) => encoder.encode(text).length;

/**
 * A value bound as JSON, refused when its UTF-8 size is over the binding budget. A string never takes fewer bytes
 * than its length or more than three times it, so only the range between is measured.
 */
function encode(value) {
  const text = JSON.stringify(value);
  const max = ERASURE_LIMITS.maxBindingBytes;
  if (text.length > max || (text.length * 3 > max && utf8Bytes(text) > max)) throw defer("too_large", { overflow: true });
  return text;
}

const list = (values) => encode([...values]);
const columns = (text) => Object.freeze(text.split(" "));

const BRAND_COLUMNS = columns(
  "id owner_user_id franchisor_profile_id status source_sheet slug logo_url cover_url gallery_urls video_url proposal_url phone office_address raw_payload updated_at"
);
const BRAND_PRIVATE = ["logo_url", "cover_url", "gallery_urls", "video_url", "proposal_url", "phone", "office_address", "raw_payload"];
const CLAIM_COLUMNS = columns(
  "id franchise_id claimant_user_id franchisor_profile_id status evidence_text review_notes decision_token updated_at"
);
const ATTEMPT_COLUMNS = columns(
  "id user_id profile_id franchise_id claim_id kind status fingerprint evidence_text email_contact whatsapp company_name pic_name nib_number haki_number payload_json updated_at"
);
const EDIT_COLUMNS = columns(
  "id franchise_id site_id suggested_by_user_id status field_name old_value suggested_value reason review_notes decision_token updated_at"
);
const LEAD_PERSONAL = ["name", "email", "country_code", "whatsapp", "city_origin", "budget_range", "message", "raw_payload"];
const LEAD_COLUMNS = columns(`id franchise_id franchisee_user_id franchisee_profile_id status ${LEAD_PERSONAL.join(" ")}`);
const ASSET_COLUMNS = columns("id franchise_id uploaded_by_user_id asset_type r2_bucket r2_key public_url legacy_url status");
const CONFIRMATION_COLUMNS = columns(
  "id order_id user_id franchise_id proof_asset_id review_status submitted_amount payer_name payer_bank notes review_notes"
);
const OUTREACH_PERSONAL = ["contact_label", "contact_value", "message_text", "notes"];
const PROFILE_PERSONAL = {
  franchisee_profiles: columns(
    "name email country_code whatsapp city_origin interest_category budget_range location_plan message legacy_row_id legacy_timestamp raw_payload"
  ),
  franchisor_profiles: columns(
    "company_name legal_name pic_name email_contact country_code whatsapp website_url instagram_url nib_number haki_status haki_number legacy_row_id legacy_timestamp raw_payload facebook_url tiktok_url youtube_url linkedin_url"
  ),
};
const JOB_COLUMNS = columns("id r2_bucket r2_key reason user_id status attempts");
const AUDIT_COLUMNS = columns("id actor_user_id source_site_id action entity_type entity_id created_at");
const MAIL_COLUMNS = columns("id user_id status locked_at provider_message_id to_email");
const REVIEW_COLUMNS = columns("id franchise_id applicant_user_id status review_notes decision_token updated_at");
const SENDABLE = new Set(["pending", "failed"]);

const PRIVATE_LABELS = "('FRANCHISE_ASSETS_PRIVATE', 'franchise-assets-private')";

/**
 * Brand-proof rows of this person, as requester or as target, and everything hanging off them. Every value the scrub
 * changes or relies on is captured. The proof row is split in two so that no projection passes D1's 32 arguments.
 */
const PROOF_COLUMNS = columns(
  "id purpose site_id publication_id franchise_id requester_user_id requester_identity_id target_owner_user_id target_slug state reason_code grant_type material_generation snapshot_digest policy_version activation_version operation_token lease_token lease_owner lease_expires_at next_eligible_at upload_deadline_at challenge_expires_at effective_end_at decision_at withdrawn_at withdrawal_reason created_at updated_at summary_purge_due_at"
);
const PROOF_PRIVATE_COLUMNS = columns(
  "id private_summary_json signing_time_untrusted attestation_id attestation_version holder_display_name grantee_account_ref permitted_operation territory claimed_registration_number claimed_class challenge_hash statement_digest base_pdf_sha256 certificate_sha256 signed_letter_sha256 stage1_operation_id stage1_fingerprint stage2_operation_id stage2_fingerprint cert_brand_name registration_canonical holder_kind name_match_registration linkage_method letter_profile evidence_valid_until"
);
const PROOF_FILE_COLUMNS = columns(
  "id proof_id role object_key object_version size_bytes sha256 receipt_sha256 state cancel_requested_at purge_due_at deleted_at attempts last_error created_at updated_at"
);
const PROOF_CHALLENGE_COLUMNS = columns(
  "challenge_hash proof_id purpose site_id publication_id requester_user_id base_pdf_sha256 statement_digest expires_at consumed_at consumed_operation_token created_at"
);
/** What the scrub clears on every captured proof, whatever its state. */
const PROOF_CLEARED = columns(
  "requester_identity_id private_summary_json signing_time_untrusted attestation_id attestation_version summary_purge_due_at holder_display_name grantee_account_ref permitted_operation territory claimed_registration_number claimed_class challenge_hash statement_digest base_pdf_sha256 certificate_sha256 signed_letter_sha256 stage1_operation_id stage1_fingerprint stage2_operation_id stage2_fingerprint lease_token lease_owner lease_expires_at next_eligible_at holder_kind name_match_registration linkage_method letter_profile evidence_valid_until"
);
const PROOF_OPEN_STATES = new Set(["started", "certificate_check", "awaiting_signature", "letter_check", "granted"]);

/**
 * Pending work of each kind, projected over every column the planner treats as material: a value that changes
 * under an unchanged timestamp is still a change. Each entry is [table, kind expression, person column, columns].
 */
const PENDING_SOURCES = [
  ["franchise_submission_reviews", "'review'", "applicant_user_id", REVIEW_COLUMNS],
  ["franchisor_submission_attempts", "'attempt:' || kind", "user_id", ATTEMPT_COLUMNS],
  ["franchise_claims", "'claim'", "claimant_user_id", CLAIM_COLUMNS],
  ["listing_edit_suggestions", "'edit'", "suggested_by_user_id", EDIT_COLUMNS],
];
const PENDING_SQL = PENDING_SOURCES.map(
  ([table, kind, user, cols]) =>
    `SELECT * FROM (SELECT ${kind} AS kind, json_array(${cols.join(", ")}) AS r
      FROM ${table} WHERE ${user} = ? AND status = 'pending' LIMIT ${ERASURE_LIMITS.maxRows + 1})`
).join(" UNION ALL ");
const PENDING_KINDS = new Map([
  ["review", REVIEW_COLUMNS],
  ["attempt:brand", ATTEMPT_COLUMNS],
  ["attempt:claim", ATTEMPT_COLUMNS],
  ["claim", CLAIM_COLUMNS],
  ["edit", EDIT_COLUMNS],
]);

const sortedTuples = (tuples) => tuples.map((tuple) => JSON.stringify(tuple.map((value) => value ?? null))).sort();

/**
 * What is still open for this person, read once as identified items. A pending brand application (`brand`) defers
 * erasure. A pending claim or edit can be cancelled inside a successful erasure; the caller keeps this early answer
 * so the planner can require that exactly these items, unchanged, are what it cancels.
 */
export async function readPendingWork(db, userId) {
  const result = await db.prepare(PENDING_SQL).bind(...PENDING_SOURCES.map(() => userId)).all();
  if (!result || result.success === false || !Array.isArray(result.results)) throw new Error("pending read failed");
  let bytes = 0;
  const tuples = result.results.map((row) => {
    const cols = PENDING_KINDS.get(row?.kind);
    if (!cols || typeof row.r !== "string") throw new Error("pending read malformed");
    bytes += utf8Bytes(row.r);
    const values = JSON.parse(row.r);
    if (!Array.isArray(values) || values.length !== cols.length || typeof values[0] !== "string") {
      throw new Error("pending read malformed");
    }
    return [row.kind, ...values];
  });
  return {
    brand: tuples.some(([kind]) => kind === "review" || kind === "attempt:brand"),
    overflow: tuples.length > ERASURE_LIMITS.maxRows || bytes > ERASURE_LIMITS.maxTotalBytes,
    items: sortedTuples(tuples),
  };
}

/** The same projections, taken from the rows the plan will actually cancel or refuse on. */
function plannedPending(data) {
  const open = (rows, cols, kind) =>
    rows.filter((row) => row.status === "pending").map((row) => [kind(row), ...cols.map((column) => row[column])]);
  return sortedTuples([
    ...open(data.reviews, REVIEW_COLUMNS, () => "review"),
    ...open(data.attempts, ATTEMPT_COLUMNS, (row) => `attempt:${row.kind}`),
    ...open(data.claims, CLAIM_COLUMNS, () => "claim"),
    ...open(data.edits, EDIT_COLUMNS, () => "edit"),
  ]);
}

/** One definition: fixed table, column list and predicate, with the bound values that scope it. */
function relation(name, from, cols, where, params, limit = ERASURE_LIMITS.maxRows) {
  return { name, from, columns: typeof cols === "string" ? columns(cols) : cols, where, params, limit };
}

const selectSql = (r) => `SELECT ${r.columns.join(", ")} FROM ${r.from} WHERE ${r.where}`;

class PlanStop extends Error {
  constructor(state, reason, extra) {
    super(reason);
    this.state = state;
    this.reason = reason;
    this.extra = extra || {};
  }
}
const defer = (reason, extra) => new PlanStop("deferred", reason, extra);
const unreadable = (reason) => new PlanStop("unavailable", reason);

/** The records whose audit rows describe this person, as exact (entity type, ID) pairs, by the writers' type names. */
function auditPairs(userId, data, franchiseeIds, franchisorIds, exclusiveIds) {
  const of = (types, ids) => ids.flatMap((id) => types.map((type) => [type, id]));
  const rowIds = (rows) => rows.map((row) => row.id);
  return [
    ...of(["user", "users"], [userId]),
    ...of(["franchisee_profiles"], franchiseeIds),
    ...of(["franchisor_profiles"], franchisorIds),
    ...of(["franchise", "franchises", "franchise_locations"], exclusiveIds),
    ...of(["franchise_submission_reviews"], rowIds(data.reviews)),
    ...of(["franchise_claims"], rowIds(data.claims)),
    ...of(["franchisor_submission_attempts"], rowIds(data.attempts)),
    ...of(["listing_edit_suggestions"], rowIds([...data.edits, ...data.listingEdits])),
    ...of(["premium_orders"], rowIds(data.orders)),
    ...of(["premium_payment_confirmations"], rowIds(data.confirmations)),
    ...of(["franchise_subscriptions"], rowIds(data.subscriptions)),
    ...of(["notification_email_queue"], rowIds(data.mail)),
  ];
}

/** One scan for what they did themselves, indexed lookups for what was done to their records. */
function auditRelation(userId, pairs) {
  return relation(
    "audit",
    "audit_events",
    AUDIT_COLUMNS,
    `id IN (SELECT id FROM audit_events WHERE actor_user_id = ?
       UNION SELECT a.id FROM json_each(?) p CROSS JOIN audit_events a
         ON a.entity_type = json_extract(p.value, '$[0]') AND a.entity_id = json_extract(p.value, '$[1]'))`,
    [userId, encode(pairs)],
    ERASURE_LIMITS.maxHistoryRows
  );
}

/**
 * Read several relations in one query. Each row comes back as the JSON array of its columns. A missing envelope,
 * an unknown group or a row of the wrong shape is unreadable evidence, never an empty set.
 */
async function readRelations(db, relations, budget) {
  const sql = compound(relations.map(
    (r) => `SELECT '${r.name}' AS g, json_array(${r.columns.join(", ")}) AS r FROM (${selectSql(r)} LIMIT ${r.limit + 1})`
  ));
  const result = await db
    .prepare(sql)
    .bind(...relations.flatMap((r) => r.params))
    .all();
  if (!result || result.success === false || !Array.isArray(result.results)) throw unreadable("read_failed");

  const byName = new Map(relations.map((r) => [r.name, r]));
  const found = Object.fromEntries(relations.map((r) => [r.name, []]));
  for (const row of result.results) {
    const r = byName.get(row?.g);
    if (!r || typeof row.r !== "string") throw unreadable("malformed_row");
    let values;
    try {
      values = JSON.parse(row.r);
    } catch {
      throw unreadable("malformed_row");
    }
    if (!Array.isArray(values) || values.length !== r.columns.length) throw unreadable("malformed_row");
    budget.rows += 1;
    budget.bytes += utf8Bytes(row.r);
    found[r.name].push(Object.fromEntries(r.columns.map((column, index) => [column, values[index]])));
  }
  for (const r of relations) {
    r.rows = found[r.name];
    if (r.rows.length > r.limit) throw defer("too_many_rows", { overflow: true, group: r.name, found });
  }
  if (budget.rows > ERASURE_LIMITS.maxTotalRows || budget.bytes > ERASURE_LIMITS.maxTotalBytes) {
    throw defer("too_large", { overflow: true, found });
  }
  return found;
}

/** A condition that is true only when the relation holds exactly `expected`, compared in both directions. */
function holds(r, expected) {
  const cols = r.columns;
  const actual = `SELECT json_array(${cols.join(", ")}) FROM (${selectSql(r)})`;
  const wanted = `SELECT json_array(${cols.map((_, index) => `json_extract(value, '$[${index}]')`).join(", ")}) FROM json_each(?)`;
  const bound = encode(expected.map((row) => cols.map((column) => row[column] ?? null)));
  return {
    sql: `NOT EXISTS (${actual} EXCEPT ${wanted}) AND NOT EXISTS (${wanted} EXCEPT ${actual})`,
    params: [...r.params, bound, bound, ...r.params],
  };
}

/** Fold conditions into as few guard statements as the bound-parameter limit allows, each with a new token. */
function guardStatements(db, conditions) {
  const statements = [];
  let sql = [];
  let params = [];
  const flush = () => {
    if (sql.length) statements.push(...commitGuardStatements(db, decisionToken(), sql.join(" AND "), params));
    sql = [];
    params = [];
  };
  for (const condition of conditions) {
    if (params.length + condition.params.length > ERASURE_LIMITS.maxGuardParams) flush();
    sql.push(`(${condition.sql})`);
    params.push(...condition.params);
  }
  flush();
  return statements;
}

/**
 * Which of the candidate keys something that is being kept still refers to, by the consumer's own definition. Open
 * jobs under either public alias are left to the conflict rule below; any other open job or reservation counts.
 */
function referenceQuery(keys, gone) {
  const refs = objectReferenceSelects(() => "c.k AS k", { ...gone, jobBuckets: ["FRANCHISE_ASSETS", PUBLIC_BUCKET] });
  const sql = `WITH cand(id, k) AS MATERIALIZED (SELECT value, value FROM json_each(?))
    ${compound(refs.selects, "UNION")}`;
  return { sql, params: [list(keys), ...refs.params] };
}

/**
 * The stored values the literal match cannot settle are exactly the ones classified at planning. `UNION` compares them
 * as sets, both ways, so a value that was added, changed or removed since then stops the batch.
 */
function oddUnchangedCondition(gone, odd) {
  const current = oddValueSelects(gone);
  const now = `SELECT odd FROM (${compound(current.selects)})`;
  return {
    sql: `NOT EXISTS (${now} EXCEPT SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT value FROM json_each(?) EXCEPT ${now})`,
    params: [...current.params, list(odd), list(odd), ...current.params],
  };
}

/** Every exceptional value, bounded in number and size, with the paths it names; defers when any is unsettled. */
async function classifiedValues(db, gone) {
  const current = oddValueSelects(gone);
  const sql = `WITH odd AS MATERIALIZED (SELECT DISTINCT odd FROM (${compound(current.selects)}) LIMIT ${MAX_ODD_VALUES + 1}),
    bound AS (SELECT CASE WHEN COUNT(*) <= ${MAX_ODD_VALUES} AND COALESCE(SUM(length(CAST(odd AS BLOB))), 0) <= ${MAX_ODD_BYTES}
      THEN 1 ELSE 0 END AS fits FROM odd)
    SELECT CASE WHEN bound.fits = 1 THEN odd.odd END AS odd FROM odd CROSS JOIN bound`;
  const result = await db.prepare(sql).bind(...current.params).all();
  if (!result || result.success === false || !Array.isArray(result.results)) throw unreadable("read_failed");
  const values = result.results.map((row) => row?.odd);
  if (values.includes(null)) throw defer("too_many_media_paths", { overflow: true });
  if (values.some((value) => typeof value !== "string")) throw unreadable("malformed_row");
  const paths = oddValuePaths(values);
  if (!paths) throw defer("unclear_media_path");
  return { values, paths };
}

/** The public object this pointer names, or null when it is private, protected, unknown or unaddressable. */
function disposableObject(bucketLabel, key) {
  const bucket = resolveBucket(bucketLabel);
  const clean = validateCleanupKey(key);
  if (bucket !== PUBLIC_BUCKET || !clean || clean.startsWith(PROTECTED_KEY_PREFIX)) return null;
  return clean;
}

const randomHex = () => globalThis.crypto.randomUUID().replace(/-/g, "");

/**
 * Sort the captured assets into disposable and kept, and find the objects to queue. Kept: linked proof,
 * reservation, legacy or external URL, private, protected, unknown or shared object. An object
 * found shared keeps every asset that points at it, so the check repeats until nothing more is withdrawn.
 */
async function sortObjects(db, data, goneBrands, goneEdits) {
  const linked = new Set(data.proofLinks.map((row) => row.proof_asset_id));
  let assets = data.assets.filter((asset) => {
    if (linked.has(asset.id) || asset.status === "pending_review" || asset.status === "deleted") return false;
    if (asset.legacy_url) return false;
    if (asset.r2_key) return Boolean(disposableObject(asset.r2_bucket, asset.r2_key));
    return !asset.public_url;
  });

  for (let pass = 0; pass < 5; pass += 1) {
    const goneAssets = new Set(assets.map((asset) => asset.id));
    const knowledge = data.knowledge.filter((row) => goneAssets.has(row.asset_id));
    // A cached extraction goes only when every job with that content hash belongs to a disposable asset.
    const keptHashes = new Set([
      ...data.otherJobs.map((job) => job.content_hash),
      ...data.jobs.filter((job) => !goneAssets.has(job.asset_id)).map((job) => job.content_hash),
    ]);
    const cache = data.cache.filter(
      (row) =>
        !keptHashes.has(row.content_hash) &&
        data.jobs.some((job) => goneAssets.has(job.asset_id) && job.content_hash === row.content_hash)
    );
    const gone = {
      assets: [...goneAssets],
      knowledge: knowledge.map((row) => row.id),
      cache: cache.map((row) => row.content_hash),
      brands: goneBrands,
      edits: goneEdits,
    };
    const assetKeys = assets.filter((asset) => asset.r2_key).map((asset) => asset.r2_key);
    const textKeys = [
      ...knowledge.map((row) => disposableObject(row.source_text_r2_bucket, row.source_text_r2_key)),
      ...cache.map((row) => disposableObject(row.text_r2_bucket, row.text_r2_key)),
    ].filter(Boolean);
    const keys = [...new Set([...assetKeys, ...textKeys])];

    const referenced = new Set();
    let odd = [];
    if (keys.length) {
      const classified = await classifiedValues(db, gone);
      odd = classified.values;
      for (const key of keys) if (namesKey(classified.paths, key)) referenced.add(key);
      const query = referenceQuery(keys, gone);
      const result = await db.prepare(query.sql).bind(...query.params).all();
      if (!result || result.success === false || !Array.isArray(result.results)) throw unreadable("read_failed");
      for (const row of result.results) {
        if (typeof row?.k !== "string") throw unreadable("malformed_row");
        referenced.add(row.k);
      }
    }
    if (assets.some((asset) => asset.r2_key && referenced.has(asset.r2_key))) {
      assets = assets.filter((asset) => !asset.r2_key || !referenced.has(asset.r2_key));
      continue;
    }
    // A row is removed only when its text object can be named for removal (or it names none). A private, protected,
    // unknown or missing bucket would lose the only record of that object.
    const unclear = [
      ...knowledge.map((row) => [row.source_text_r2_bucket, row.source_text_r2_key]),
      ...cache.map((row) => [row.text_r2_bucket, row.text_r2_key]),
    ].some(([bucket, key]) => key && !disposableObject(bucket, key));
    if (unclear) throw defer("unclear_text_object");
    if (textKeys.length > ERASURE_LIMITS.maxTexts) throw defer("too_many_texts", { overflow: true });
    return {
      assets,
      gone,
      keys: keys.filter((key) => !referenced.has(key)),
      assetKeys,
      textKeys: textKeys.filter((key) => !referenced.has(key)),
      odd,
    };
  }
  throw defer("unclear_sharing");
}

async function collectPlan(db, userId, options, plan) {
  const budget = { rows: 0, bytes: 0 };
  const identity = options.identity || null;
  const verified = new Set((identity?.verifiedEmails || []).map((email) => String(email).toLowerCase()));
  const hashes = options.block?.emailHashes || [];

  const early = options.early || (await readPendingWork(db, userId));
  if (early.brand) throw defer("pending_brand");
  if (early.overflow) throw defer("too_many_rows", { overflow: true });

  // Group 1: what is keyed by the person.
  const actorRow = await db
    .prepare("SELECT id, status, primary_email FROM users WHERE id = ?")
    .bind(userId)
    .first();
  if (!actorRow) throw defer("actor_missing");
  const addresses = [...new Set([...verified, String(actorRow.primary_email || "").toLowerCase()].filter(Boolean))];

  const person = [userId];
  const first = [
    relation("actor", "users", "id status clerk_user_id primary_email display_name", "id = ?", person),
    relation("identities", "user_identities", "id user_id provider app_key clerk_user_id email_at_link verified_email revoked_at", "user_id = ?", person),
    relation("blocks", "user_blocks", "id user_id email_hash revoked_at", inList("email_hash"), [list(hashes)]),
    relation("membershipEvents", "user_membership_events", "id user_id status effective_at", "user_id = ?", person),
    relation("statusEvents", "user_status_events", "id user_id status", "user_id = ?", person),
    relation("consents", "account_erasure_consents", "id user_id", "user_id = ?", person),
    relation("subscriptions", "franchise_subscriptions", "id user_id franchise_id status starts_at ends_at renewal_status source_order_id", "user_id = ?", person),
    relation("orders", "premium_orders", "id user_id franchise_id status payable_amount paid_at expires_at", "user_id = ?", person),
    relation("confirmations", "premium_payment_confirmations", CONFIRMATION_COLUMNS, "user_id = ?", person),
    relation("franchiseeProfiles", "franchisee_profiles", ["id", "user_id", ...PROFILE_PERSONAL.franchisee_profiles], "user_id = ?", person, 20),
    relation("franchisorProfiles", "franchisor_profiles", ["id", "user_id", ...PROFILE_PERSONAL.franchisor_profiles], "user_id = ?", person, 20),
  ];
  const second = [
    relation("claims", "franchise_claims", CLAIM_COLUMNS, "claimant_user_id = ?", person),
    relation("reviews", "franchise_submission_reviews", REVIEW_COLUMNS, "applicant_user_id = ?", person),
    relation("attempts", "franchisor_submission_attempts", ATTEMPT_COLUMNS, "user_id = ?", person),
    relation("declarations", "listing_declarations", "attempt_id franchise_id site_id user_id authority truth stpw_number", "user_id = ?", person),
    relation("ownContacts", "listing_contacts", "franchise_id owner_user_id email_contact whatsapp", "owner_user_id = ?", person),
    relation("owned", "franchises", BRAND_COLUMNS, "owner_user_id = ?", person, ERASURE_LIMITS.maxBrands),
    relation("edits", "listing_edit_suggestions", EDIT_COLUMNS, "suggested_by_user_id = ?", person),
    relation(
      "mail",
      "notification_email_queue",
      MAIL_COLUMNS,
      `user_id = ? OR ${inList("lower(to_email)")}`,
      [userId, list(addresses)],
      ERASURE_LIMITS.maxHistoryRows
    ),
    relation(
      "grants",
      "email_role_grants",
      "id email_normalized applied_user_id is_active",
      `applied_user_id = ? OR ${inList("email_normalized")}`,
      [userId, list(addresses)]
    ),
  ];
  const data = await readRelations(db, first, budget);
  // The addresses were chosen from an earlier read of the account; the captured row must agree with it.
  if (data.actor[0] && String(data.actor[0].primary_email || "") !== String(actorRow.primary_email || "")) {
    throw defer("changed_while_planning");
  }
  Object.assign(data, await readRelations(db, second, budget));
  plan.relations.push(...first, ...second);

  const actor = data.actor[0];
  if (!actor || actor.status !== "active") throw defer("actor_inactive");
  plan.actor = actor;

  // Identity: the block must be able to name every way back in, from addresses verified right now.
  const links = data.identities.filter((link) => !link.revoked_at);
  if (identity) {
    const primary = String(actor.primary_email || "").toLowerCase();
    if (!primary || primary !== identity.primaryEmail || !verified.has(primary)) throw defer("primary_unverified");
    if (actor.clerk_user_id !== identity.clerkUserId && !links.some((link) => link.clerk_user_id === identity.clerkUserId)) {
      throw defer("identity_mismatch");
    }
  }
  for (const link of links) {
    const covered =
      identity &&
      (link.clerk_user_id === identity.clerkUserId || (link.email_at_link && verified.has(String(link.email_at_link).toLowerCase())));
    if (!covered) throw defer("uncovered_identity");
  }
  if (data.blocks.some((block) => block.user_id && block.user_id !== userId)) throw defer("block_owned_by_another");

  // Money still open is settled before access is lost.
  if (data.orders.some((order) => order.status === "confirmation_submitted") || data.confirmations.some((c) => c.review_status === "pending")) {
    throw defer("open_payment");
  }
  for (const confirmation of data.confirmations) {
    const order = data.orders.find((row) => row.id === confirmation.order_id);
    if (!order || order.franchise_id !== confirmation.franchise_id) throw defer("payment_mismatch");
  }
  // Their address alone does not make mail or a grant theirs when it names another account.
  const another = (owner) => owner !== null && owner !== userId;
  if (data.mail.some((mail) => another(mail.user_id))) throw defer("mail_owned_by_another");
  if (data.grants.some((grant) => another(grant.applied_user_id))) throw defer("grant_owned_by_another");
  // A claimed row, or a sendable one the provider already answered for, may be on its way.
  if (data.mail.some((mail) => mail.locked_at !== null || (SENDABLE.has(mail.status) && mail.provider_message_id !== null))) {
    throw defer("mail_in_delivery");
  }
  // A retained provider id that is not an opaque token could hold an address or other text; it is reviewed by hand.
  if (data.mail.some((mail) => mail.provider_message_id !== null && !isProviderMessageId(mail.provider_message_id))) {
    throw defer("mail_history_unverified");
  }

  if (data.reviews.some((review) => review.status === "pending")) throw defer("pending_brand");
  for (const attempt of data.attempts.filter((row) => row.status === "pending")) {
    const matched =
      attempt.kind === "claim" &&
      data.claims.some(
        (claim) => claim.id === attempt.claim_id && claim.status === "pending" && claim.franchise_id === attempt.franchise_id
      );
    if (!matched) throw defer(attempt.kind === "brand" ? "pending_brand" : "unmatched_attempt");
  }
  // Exactly the items seen first, unchanged: nothing newer, replaced or reopened is cancelled unasked.
  if (JSON.stringify(plannedPending(data)) !== JSON.stringify(early.items)) throw defer("changed_while_planning");

  // Brand proofs where they asked or were asked about. The relations are kept even when empty, so a row that appears
  // before the commit stops the batch.
  const proofWhere = "requester_user_id = ? OR target_owner_user_id = ?";
  const proofRelations = [
    relation("proofs", "brand_proofs", PROOF_COLUMNS, proofWhere, [userId, userId]),
    relation("proofDetails", "brand_proofs", PROOF_PRIVATE_COLUMNS, proofWhere, [userId, userId]),
  ];
  Object.assign(data, await readRelations(db, proofRelations, budget));
  plan.relations.push(...proofRelations);
  if (data.proofs.some((proof) => typeof proof.id !== "string" || !proof.id || typeof proof.state !== "string")) {
    throw unreadable("malformed_row");
  }
  const proofIds = list(data.proofs.map((proof) => proof.id));
  const proofChildren = [
    relation("proofFiles", "brand_proof_files", PROOF_FILE_COLUMNS, inList("proof_id"), [proofIds]),
    relation("proofChallenges", "brand_proof_challenges", PROOF_CHALLENGE_COLUMNS, inList("proof_id"), [proofIds]),
  ];
  Object.assign(data, await readRelations(db, proofChildren, budget));
  plan.relations.push(...proofChildren);

  // Group 2: evidence about the listings and profiles the person is tied to.
  const ownedIds = data.owned.map((brand) => brand.id);
  const draftCandidates = data.reviews
    .filter((review) => review.status === "rejected" && !ownedIds.includes(review.franchise_id))
    .map((review) => review.franchise_id);
  const brandIds = [...ownedIds, ...draftCandidates];
  if (brandIds.length > ERASURE_LIMITS.maxBrands) throw defer("too_many_brands", { overflow: true });
  const franchiseeIds = data.franchiseeProfiles.map((profile) => profile.id);
  const franchisorIds = data.franchisorProfiles.map((profile) => profile.id);
  const brandList = [list(brandIds)];
  const other = [list(brandIds), userId];

  const evidence = [
    relation("drafts", "franchises", BRAND_COLUMNS, inList("id"), [list(draftCandidates)]),
    relation("publications", "franchise_site_publications", "id franchise_id site_id slug canonical_url publication_status updated_at", inList("franchise_id"), brandList),
    relation("removals", "franchise_removals", "id franchise_id basis reason_code previous_publications revoked_at", inList("franchise_id"), brandList),
    relation("otherClaims", "franchise_claims", "id franchise_id claimant_user_id status", `${inList("franchise_id")} AND claimant_user_id IS NOT ?`, other),
    relation("otherAttempts", "franchisor_submission_attempts", "id user_id franchise_id status", `${inList("franchise_id")} AND user_id <> ?`, other),
    relation("otherDeclarations", "listing_declarations", "attempt_id franchise_id user_id", `${inList("franchise_id")} AND user_id <> ?`, other),
    relation("profileBrands", "franchises", "id owner_user_id franchisor_profile_id", inList("franchisor_profile_id"), [list(franchisorIds)]),
    relation("profileClaims", "franchise_claims", "id claimant_user_id franchisor_profile_id", inList("franchisor_profile_id"), [list(franchisorIds)]),
    relation("profileAttempts", "franchisor_submission_attempts", "id user_id profile_id", inList("profile_id"), [list(franchisorIds)]),
    relation("profileSubscriptions", "subscriptions", "id owner_user_id franchisor_profile_id", inList("franchisor_profile_id"), [list(franchisorIds)]),
    // Their inquiries, whether linked to the account or only to one of their profiles.
    relation("leads", "franchise_leads", LEAD_COLUMNS, `franchisee_user_id = ? OR ${inList("franchisee_profile_id")}`, [userId, list(franchiseeIds)]),
    relation(
      "foreignLeadProfiles",
      "franchisee_profiles",
      "id user_id",
      "id IN (SELECT franchisee_profile_id FROM franchise_leads WHERE franchisee_user_id = ?) AND user_id IS NOT NULL AND user_id <> ?",
      [userId, userId]
    ),
    // An upload of theirs, or onto one of their listings, that has not been recorded yet.
    relation(
      "writes",
      "asset_cleanup_outbox",
      "id r2_key user_id franchise_id",
      `status IN ('pending', 'failed_retryable') AND reason = 'erasure:v1:writing' AND (user_id = ? OR ${inList("franchise_id")})`,
      [userId, list(brandIds)]
    ),
  ];
  Object.assign(data, await readRelations(db, evidence, budget));
  plan.relations.push(...evidence);
  if (data.writes.length) throw defer("processing");

  // Proof of ownership, from the captured rows only (the predicate of findErasureBrands).
  const provenIds = ownedIds.filter(
    (id) =>
      data.claims.some((claim) => claim.franchise_id === id && claim.status === "approved") ||
      data.reviews.some((review) => review.franchise_id === id && review.status === "approved") ||
      data.declarations.some(
        (d) =>
          d.franchise_id === id &&
          d.site_id === "site_franchisee_id" &&
          d.authority === 1 &&
          d.truth === 1 &&
          data.attempts.some((a) => a.id === d.attempt_id && a.franchise_id === id && a.kind === "brand" && a.status === "approved") &&
          data.publications.some((p) => p.franchise_id === id && p.site_id === d.site_id)
      )
  );
  const draftIds = data.drafts
    .filter(
      (draft) =>
        !draft.owner_user_id &&
        !data.publications.some((p) => p.franchise_id === draft.id && p.publication_status === "published") &&
        ![...data.otherClaims, ...data.otherAttempts, ...data.otherDeclarations].some((row) => row.franchise_id === draft.id)
    )
    .map((draft) => draft.id);
  const exclusiveIds = [...provenIds, ...draftIds];
  plan.brands = { proven: provenIds, unproven: ownedIds.filter((id) => !provenIds.includes(id)) };
  plan.draftIds = draftIds;

  // A profile someone else's record leans on cannot be classified as theirs alone.
  const foreign = (value) => Boolean(value) && value !== userId;
  if (
    data.profileBrands.some((b) => foreign(b.owner_user_id) || (!b.owner_user_id && !brandIds.includes(b.id))) ||
    data.profileClaims.some((c) => c.claimant_user_id !== userId) ||
    data.profileAttempts.some((a) => foreign(a.user_id)) ||
    data.profileSubscriptions.some((s) => foreign(s.owner_user_id)) ||
    data.leads.some((lead) => franchiseeIds.includes(lead.franchisee_profile_id) && foreign(lead.franchisee_user_id)) ||
    data.foreignLeadProfiles.length
  ) {
    throw defer("shared_profile");
  }

  // Group 3: everything hanging off the listings that are theirs alone.
  const exclusive = list(exclusiveIds);
  const third = [
    relation(
      "legacy",
      "legacy_source_rows",
      "id source_sheet target_table target_id",
      `(target_table = 'franchises' AND source_sheet = 'FRANCHISOR' AND ${inList("target_id")})
        OR (target_table = 'franchisee_profiles' AND source_sheet = 'FRANCHISEE' AND ${inList("target_id")})
        OR (target_table = 'franchisor_profiles' AND source_sheet = 'FRANCHISOR' AND ${inList("target_id")})`,
      [exclusive, list(franchiseeIds), list(franchisorIds)]
    ),
    relation("foreignContacts", "listing_contacts", "franchise_id owner_user_id", `${inList("franchise_id")} AND owner_user_id <> ?`, [exclusive, userId]),
    relation(
      "contacts",
      "franchise_contacts",
      "id franchise_id contact_type value normalized_value status",
      `${inList("franchise_id")} OR (${inList("franchise_id")} AND ${inList("lower(normalized_value)")})`,
      [exclusive, list(ownedIds), list(addresses)]
    ),
    relation("listingEdits", "listing_edit_suggestions", EDIT_COLUMNS, `${inList("franchise_id")} AND suggested_by_user_id <> ?`, [exclusive, userId]),
    relation("outreach", "listing_outreach_events", `id franchise_id staff_user_id ${OUTREACH_PERSONAL.join(" ")}`, inList("franchise_id"), [exclusive]),
    relation("outreachStatuses", "listing_outreach_statuses", "id franchise_id notes", inList("franchise_id"), [exclusive]),
    relation("assets", "franchise_assets", ASSET_COLUMNS, inList("franchise_id"), [exclusive], ERASURE_LIMITS.maxAssets),
  ];
  Object.assign(data, await readRelations(db, third, budget));
  plan.relations.push(...third);
  plan.assets = data.assets;
  if (data.foreignContacts.length) throw defer("shared_listing_contact");

  // Group 4: what was derived from those assets.
  const assetIds = list(data.assets.map((asset) => asset.id));
  const derived = [
    relation("knowledge", "franchise_asset_knowledge", "id asset_id franchise_id extraction_status source_text_r2_bucket source_text_r2_key source_text_length", inList("asset_id"), [assetIds], ERASURE_LIMITS.maxTexts),
    relation("jobs", "ocr_jobs", "id asset_id status content_hash attempt_count", inList("asset_id"), [assetIds]),
    relation("proofLinks", "premium_payment_confirmations", "id proof_asset_id", inList("proof_asset_id"), [assetIds]),
    auditRelation(userId, auditPairs(userId, data, franchiseeIds, franchisorIds, exclusiveIds)),
  ];
  Object.assign(data, await readRelations(db, derived, budget));
  plan.relations.push(...derived);
  if (data.jobs.some((job) => job.status === "running")) throw defer("processing");

  const hashList = list(new Set(data.jobs.map((job) => job.content_hash).filter(Boolean)));
  const cached = [
    relation("cache", "ocr_content_cache", "content_hash source_url text_r2_bucket text_r2_key", inList("content_hash"), [hashList]),
    relation("otherJobs", "ocr_jobs", "id asset_id content_hash", `${inList("content_hash")} AND NOT ${inList("asset_id")}`, [hashList, assetIds]),
  ];
  Object.assign(data, await readRelations(db, cached, budget));
  plan.relations.push(...cached);

  // Group 5: exclusivity and the removal jobs.
  const editIds = [...data.edits, ...data.listingEdits].map((edit) => edit.id);
  const sorted = await sortObjects(db, data, exclusiveIds, editIds);
  plan.sorted = sorted;
  plan.texts = sorted.textKeys;

  const openJobs = relation(
    "openJobs",
    "asset_cleanup_outbox",
    JOB_COLUMNS,
    `r2_bucket IN ('FRANCHISE_ASSETS', 'franchise-assets') AND r2_key IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'failed_retryable')`,
    [list(sorted.keys)]
  );
  openJobs.limit = sorted.keys.length + 1;
  Object.assign(data, await readRelations(db, [openJobs], budget));
  plan.relations.push(openJobs);

  const jobs = sorted.keys.map((key) => {
    const existing = data.openJobs.filter((job) => job.r2_key === key);
    if (!existing.length) {
      return { id: `cleanup_${randomHex()}`, r2Bucket: PUBLIC_BUCKET, r2Key: key, reason: CLEANUP_READY_REASON, userId, status: "pending", attempts: 0, isNew: true };
    }
    const job = existing[0];
    // An exhausted or malformed job would never be sent: the pointer must not be retired onto it.
    const usable = Number.isSafeInteger(job.attempts) && job.attempts >= 0 && job.attempts < MAX_CLEANUP_ATTEMPTS;
    if (existing.length > 1 || job.reason !== CLEANUP_READY_REASON || job.user_id !== userId || !usable) {
      throw defer("media_job_conflict");
    }
    return { id: job.id, r2Bucket: job.r2_bucket, r2Key: job.r2_key, reason: job.reason, userId, status: job.status, attempts: job.attempts, isNew: false };
  });
  plan.cleanupJobs = jobs;
  plan.data = data;

  // Pages: every site each archived brand is on, and the home site.
  plan.publications = {};
  plan.rebuilds = [];
  for (const id of provenIds) {
    const own = data.publications.filter((p) => p.franchise_id === id);
    plan.publications[id] = own.map((p) => ({ id: p.id, site_id: p.site_id, slug: p.slug, publication_status: p.publication_status }));
    for (const siteId of new Set([...own.map((p) => p.site_id), options.homeSiteId].filter(Boolean))) {
      plan.rebuilds.push([siteId, id]);
    }
  }
}

/**
 * Build one bounded erasure plan without writing anything.
 *
 * `options`: `homeSiteId`, `identity` ({ clerkUserId, primaryEmail, verifiedEmails }), `block` ({ emailHashes }),
 * `early` (the caller's first `readPendingWork` answer).
 *
 * Returns `{ state: 'ready' | 'deferred' | 'unavailable', reason, overflow, brands, assets, texts, cleanupJobs,
 * publications, rebuilds, ... }`. Only a `ready` plan may be committed.
 */
export async function buildErasurePlan(db, userId, options = {}) {
  if (!userId) {
    throw new Error("buildErasurePlan butuh userId.");
  }
  const plan = {
    state: "ready",
    reason: null,
    overflow: false,
    userId,
    actor: null,
    brands: { proven: [], unproven: [] },
    draftIds: [],
    assets: [],
    texts: [],
    cleanupJobs: [],
    publications: {},
    rebuilds: [],
    relations: [],
  };
  try {
    await collectPlan(db, userId, options, plan);
  } catch (error) {
    if (!(error instanceof PlanStop)) {
      return { ...plan, state: "unavailable", reason: "read_failed", cleanupJobs: [] };
    }
    if (error.extra.found?.assets) plan.assets = error.extra.found.assets;
    return { ...plan, state: error.state, reason: error.reason, overflow: Boolean(error.extra.overflow), cleanupJobs: [] };
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------
// Commit.
// ---------------------------------------------------------------------------------------------------------------

/** The rows each relation must hold after the writes. Relations not named here must be exactly as captured. */
function finalRows(plan, options) {
  const data = plan.data;
  const userId = plan.userId;
  const proven = new Set(plan.brands.proven);
  const drafts = new Set(plan.draftIds);
  const goneAssets = new Set(plan.sorted.gone.assets);
  const goneKnowledge = new Set(plan.sorted.gone.knowledge);
  const goneCache = new Set(plan.sorted.gone.cache);
  const clear = (row, names) => ({ ...row, ...Object.fromEntries(names.map((name) => [name, null])) });
  const cancel = (row) => (row.status === "pending" ? "cancelled" : row.status);
  const fingerprints = plan.fingerprints;
  const brand = (row) => {
    if (proven.has(row.id)) return { ...clear(row, BRAND_PRIVATE), owner_user_id: null, franchisor_profile_id: null, status: "archived" };
    if (drafts.has(row.id)) return { ...clear(row, BRAND_PRIVATE), franchisor_profile_id: null };
    return row;
  };
  const edit = (row) => ({ ...clear(row, ["old_value", "suggested_value", "reason", "review_notes"]), status: cancel(row) });
  // Both proof projections take their expected values from one merged, scrubbed row.
  const details = new Map(data.proofDetails.map((row) => [row.id, row]));
  const grants = new Map(plan.proofGrants.map((row) => [row.id, row.operationToken]));
  const proofs = data.proofs.map((row) => {
    const full = { ...details.get(row.id), ...row };
    const open = PROOF_OPEN_STATES.has(full.state);
    return {
      ...clear(full, PROOF_CLEARED),
      state: open ? "erased" : full.state,
      reason_code: open ? "account_erased" : full.reason_code,
      operation_token: grants.has(full.id) ? grants.get(full.id) : full.operation_token,
      cert_brand_name: full.state === "hidden" ? full.cert_brand_name : null,
    };
  });
  const proofFile = (row) => ({
    ...row,
    ...(["reserved", "stored", "superseded"].includes(row.state) ? { state: "delete_pending", purge_due_at: plan.proofNow } : {}),
    ...(row.state === "put_in_flight" ? { cancel_requested_at: row.cancel_requested_at ?? plan.proofNow } : {}),
    sha256: "purged",
    receipt_sha256: null,
    object_version: null,
    last_error: null,
  });
  return {
    proofs,
    proofDetails: proofs,
    proofFiles: data.proofFiles.map(proofFile),
    proofChallenges: [],
    actor: [
      {
        id: userId,
        status: "deleted",
        clerk_user_id: erasedClerkIdPlaceholder(userId),
        primary_email: erasedEmailPlaceholder(userId),
        display_name: "Akun dihapus",
      },
    ],
    identities: [],
    membershipEvents: [...data.membershipEvents, { id: options.terminal.membershipEventId, user_id: userId, status: "free", effective_at: null }],
    statusEvents: [...data.statusEvents, { id: options.terminal.statusEventId, user_id: userId, status: "blocked" }],
    consents: [...data.consents, { id: options.consent.id, user_id: userId }],
    confirmations: data.confirmations.map((row) => clear(row, ["payer_name", "payer_bank", "notes", "review_notes"])),
    franchiseeProfiles: data.franchiseeProfiles
      .filter((row) => plan.keptProfiles.franchisee_profiles.includes(row.id))
      .map((row) => clear(row, PROFILE_PERSONAL.franchisee_profiles)),
    franchisorProfiles: data.franchisorProfiles
      .filter((row) => plan.keptProfiles.franchisor_profiles.includes(row.id))
      .map((row) => clear(row, PROFILE_PERSONAL.franchisor_profiles)),
    claims: data.claims.map((row) => ({ ...clear(row, ["evidence_text", "review_notes"]), status: cancel(row) })),
    reviews: data.reviews.map((row) => ({ ...row, review_notes: "" })),
    attempts: data.attempts.map((row) => ({
      ...clear(row, ["evidence_text", "email_contact", "whatsapp", "company_name", "pic_name", "nib_number", "haki_number"]),
      status: cancel(row),
      fingerprint: fingerprints[row.id],
      payload_json: "{}",
    })),
    declarations: data.declarations.map((row) => clear(row, ["stpw_number"])),
    ownContacts: [],
    leads: data.leads.map((row) => clear(row, LEAD_PERSONAL)),
    edits: data.edits.map(edit),
    listingEdits: data.listingEdits.map(edit),
    grants: [],
    legacy: [],
    contacts: [],
    outreach: data.outreach.map((row) => clear(row, OUTREACH_PERSONAL)),
    outreachStatuses: data.outreachStatuses.map((row) => clear(row, ["notes"])),
    assets: data.assets.map((row) =>
      goneAssets.has(row.id)
        ? { ...clear(row, ["r2_bucket", "r2_key", "public_url", "legacy_url"]), status: "deleted" }
        : row
    ),
    knowledge: data.knowledge.filter((row) => !goneKnowledge.has(row.id)),
    jobs: data.jobs.filter((row) => !goneAssets.has(row.asset_id)),
    cache: data.cache.filter((row) => !goneCache.has(row.content_hash)),
    owned: data.owned.map(brand).filter((row) => row.owner_user_id === userId),
    archived: data.owned.filter((row) => proven.has(row.id)).map(brand),
    drafts: data.drafts.map(brand),
    publications: data.publications.map((row) => (proven.has(row.franchise_id) ? { ...row, publication_status: "hidden" } : row)),
    openJobs: plan.cleanupJobs.map((job) => ({
      id: job.id,
      r2_bucket: job.r2Bucket,
      r2_key: job.r2Key,
      reason: job.reason,
      user_id: userId,
      status: job.status,
      attempts: job.attempts,
    })),
  };
}

/** Columns the writes change by clock or by trigger are not part of the final comparison. */
const VOLATILE = { updated_at: true, effective_at: true };
/** Removal rows, and the pointers of retained profiles, are checked by their own conditions. */
/** Audit and mail are checked by the captured IDs, so clearing the pointer that selected them cannot hide a miss. */
const NOT_COMPARED_AFTER = new Set(["blocks", "removals", "profileBrands", "profileClaims", "profileAttempts", "audit", "mail"]);

function finalConditions(plan, options) {
  const userId = plan.userId;
  const expected = finalRows(plan, options);
  const conditions = [];
  const comparable = (r) => ({ ...r, columns: r.columns.filter((column) => !VOLATILE[column]) });
  for (const r of plan.relations) {
    if (NOT_COMPARED_AFTER.has(r.name)) continue;
    conditions.push(holds(comparable(r), expected[r.name] ?? plan.data[r.name]));
  }
  // An archived listing has left the "owned" selection, so it is compared by its captured ID.
  const archived = relation("archived", "franchises", BRAND_COLUMNS, inList("id"), [list(plan.brands.proven)]);
  conditions.push(holds(comparable(archived), expected.archived));

  // Audit rows keep action, date, entity and any other actor; their metadata and this person's pointer are gone.
  const auditIds = list(plan.data.audit.map((row) => row.id));
  const audited = relation("audit", "audit_events", AUDIT_COLUMNS, inList("id"), [auditIds], ERASURE_LIMITS.maxHistoryRows);
  conditions.push(
    holds(audited, plan.data.audit.map((row) => (row.actor_user_id === userId ? { ...row, actor_user_id: null } : row))),
    { sql: `NOT EXISTS (SELECT 1 FROM audit_events WHERE ${inList("id")} AND metadata IS NOT NULL)`, params: [auditIds] }
  );
  // Unsent rows end cancelled and unscheduled; sent history keeps its status. Both are required row by row.
  const mailStates = list(plan.data.mail.map((row) => [row.id, SENDABLE.has(row.status) ? "cancelled" : row.status]));
  conditions.push(
    {
      sql: `(SELECT COUNT(*) FROM json_each(?) w CROSS JOIN notification_email_queue m
               ON m.id = json_extract(w.value, '$[0]') AND m.status = json_extract(w.value, '$[1]')
             WHERE m.to_email = ? AND m.subject = '' AND m.body_text = '' AND m.body_html IS NULL AND m.last_error IS NULL
               AND m.user_id IS NULL AND m.next_attempt_at IS NULL AND m.locked_at IS NULL) = ?`,
      params: [mailStates, erasedEmailPlaceholder(userId), plan.data.mail.length],
    },
    {
      sql: `NOT EXISTS (SELECT 1 FROM notification_email_queue WHERE status IN ('pending', 'failed') AND (user_id = ? OR ${inList("lower(to_email)")}))`,
      params: [userId, erasureAddresses(plan, options)],
    }
  );
  // The terminal events must be the ones every reader picks, or the account would still read as before.
  const winner = (table) => `SELECT id FROM ${table} WHERE user_id = ? ORDER BY effective_at DESC, recorded_at DESC, rowid DESC LIMIT 1`;
  conditions.push(
    {
      sql: `(${winner("user_membership_events")}) IS ? AND EXISTS (SELECT 1 FROM user_membership_events
               WHERE id = ? AND status = 'free' AND reason = 'account_deleted')`,
      params: [userId, options.terminal.membershipEventId, options.terminal.membershipEventId],
    },
    {
      sql: `(${winner("user_status_events")}) IS ? AND EXISTS (SELECT 1 FROM user_status_events WHERE id = ? AND status = 'blocked')`,
      params: [userId, options.terminal.statusEventId, options.terminal.statusEventId],
    }
  );

  const hashes = options.block.emailHashes;
  conditions.push({
    sql: `(SELECT COUNT(*) FROM user_blocks WHERE ${inList("email_hash")} AND user_id = ? AND revoked_at IS NULL) = ?`,
    params: [list(hashes), userId, new Set(hashes).size],
  });
  for (const entry of erasurePlan(userId).deletes) {
    if (HANDLED_BY_ID.has(entry.table)) continue;
    conditions.push({ sql: `NOT EXISTS (SELECT 1 FROM ${entry.table} WHERE ${entry.column} = ?)`, params: [userId] });
  }
  for (const entry of erasurePlan(userId).nulls) {
    // The terminal status event records the person as its own actor: the shell, like every other kept pointer.
    const own = entry.table === "user_status_events";
    conditions.push({
      sql: `NOT EXISTS (SELECT 1 FROM ${entry.table} WHERE ${entry.column} = ?${own ? " AND id <> ?" : ""})`,
      params: own ? [userId, options.terminal.statusEventId] : [userId],
    });
  }
  conditions.push({
    sql: `NOT EXISTS (SELECT 1 FROM json_each(?) p WHERE NOT EXISTS (
            SELECT 1 FROM site_rebuild_requests r
            WHERE r.site_id = json_extract(p.value, '$[0]') AND r.franchise_id = json_extract(p.value, '$[1]')
              AND r.reason = 'brand_removed' AND r.status IN ('pending', 'failed_retryable', 'queued')))`,
    params: [list(plan.rebuilds)],
  });
  // Each removed badge has this erasure's receipt, linked to a rebuild still waiting that carries the same operation.
  conditions.push({
    sql: `NOT EXISTS (SELECT 1 FROM json_each(?) g WHERE NOT EXISTS (
            SELECT 1 FROM brand_proof_rebuild_receipts rr JOIN site_rebuild_requests r ON r.id = rr.rebuild_request_id
            WHERE rr.proof_id = json_extract(g.value, '$[0]') AND rr.operation_token = json_extract(g.value, '$[1]')
              AND rr.effect = 'erased' AND rr.site_id = ? AND r.site_id = rr.site_id AND r.reason = 'brand_proof_erased'
              AND r.franchise_id IS json_extract(g.value, '$[2]') AND r.entity_type = 'brand_proofs' AND r.entity_id = rr.proof_id
              AND r.status IN ('pending', 'failed_retryable')
              AND json_extract(r.metadata, '$.operation_token') = rr.operation_token
              AND json_extract(r.metadata, '$.publication_id') IS json_extract(g.value, '$[3]')))`,
    params: [list(plan.proofGrants.map((g) => [g.id, g.operationToken, g.franchise_id, g.publication_id])), BRAND_PROOF_SITE_ID],
  });
  conditions.push({
    sql: `(SELECT COUNT(*) FROM franchise_removals WHERE ${inList("franchise_id")} AND revoked_at IS NULL) = ?`,
    params: [list(plan.brands.proven), plan.brands.proven.length],
  });
  if (plan.sorted.keys.length) {
    const query = referenceQuery(plan.sorted.keys, plan.sorted.gone);
    conditions.push({ sql: `NOT EXISTS (${query.sql})`, params: query.params });
  }
  return conditions;
}

const erasureAddresses = (plan, options) =>
  list(new Set([...(options.identity.verifiedEmails || []), String(plan.actor.primary_email).toLowerCase()]));

/** `need` records how many rows a statement must report having changed. */
function writeStatements(db, plan, options, need) {
  const { userId, data, sorted } = plan;
  const provenIds = list(plan.brands.proven);
  const draftIds = list(plan.draftIds);
  const exclusiveIds = list([...plan.brands.proven, ...plan.draftIds]);
  const ids = (rows) => list(rows.map((row) => row.id));
  const run = (sql, ...params) => db.prepare(sql).bind(...params);
  const nulls = (names) => names.map((name) => `${name} = NULL`).join(", ");
  const expect = (statement, rule) => {
    need.set(statement, rule);
    return statement;
  };
  const byId = (table, assignments, rows) =>
    rows.length ? [expect(run(`UPDATE ${table} SET ${assignments} WHERE ${inList("id")}`, ids(rows)), { min: rows.length })] : [];
  const edits = [...data.edits, ...data.listingEdits];
  const pendingOnly = (rows) => rows.filter((row) => row.status === "pending");
  const statements = [];
  // Brand proofs come first: a later change to a listing, contact, declaration, role or account would let the
  // database's own invalidation claim a granted badge before this erasure records it.
  statements.push(
    ...brandProofErasureStatements(db, {
      proofIds: data.proofs.map((proof) => proof.id),
      grants: plan.proofGrants,
      nowIso: plan.proofNow,
    })
  );
  // Reserve the removal jobs first: the keys are recorded before anything that names them is cleared.
  for (const job of plan.cleanupJobs.filter((entry) => entry.isNew)) statements.push(outboxInsertStatement(db, job));

  // Applications, claims and edits. A terminal status is never assigned again.
  statements.push(
    ...byId("franchise_claims", "status = 'cancelled', updated_at = CURRENT_TIMESTAMP", pendingOnly(data.claims)),
    ...byId("franchise_claims", "evidence_text = NULL, review_notes = NULL, updated_at = CURRENT_TIMESTAMP", data.claims),
    ...byId("franchisor_submission_attempts", "status = 'cancelled', updated_at = CURRENT_TIMESTAMP", pendingOnly(data.attempts))
  );
  if (data.attempts.length) {
    statements.push(
      run(
        `UPDATE franchisor_submission_attempts
         SET payload_json = '{}', ${nulls(["evidence_text", "email_contact", "whatsapp", "company_name", "pic_name", "nib_number", "haki_number"])},
             fingerprint = (SELECT json_extract(value, '$[1]') FROM json_each(?)
                            WHERE json_extract(value, '$[0]') = franchisor_submission_attempts.id),
             updated_at = CURRENT_TIMESTAMP
         WHERE ${inList("id")}`,
        list(Object.entries(plan.fingerprints)),
        ids(data.attempts)
      )
    );
  }
  if (data.declarations.length) {
    statements.push(
      run(`UPDATE listing_declarations SET stpw_number = NULL WHERE ${inList("attempt_id")}`, list(data.declarations.map((d) => d.attempt_id)))
    );
  }
  statements.push(
    ...byId("franchise_submission_reviews", "review_notes = ''", data.reviews),
    ...byId("listing_edit_suggestions", "status = 'cancelled', updated_at = CURRENT_TIMESTAMP", pendingOnly(edits)),
    ...byId("listing_edit_suggestions", "old_value = NULL, suggested_value = NULL, reason = NULL, review_notes = NULL, updated_at = CURRENT_TIMESTAMP", edits)
  );

  // Copies of their details.
  if (data.legacy.length) statements.push(run(`DELETE FROM legacy_source_rows WHERE ${inList("id")}`, ids(data.legacy)));
  if (data.contacts.length) statements.push(run(`DELETE FROM franchise_contacts WHERE ${inList("id")}`, ids(data.contacts)));
  statements.push(run(`DELETE FROM listing_contacts WHERE owner_user_id = ? OR ${inList("franchise_id")}`, userId, exclusiveIds));
  statements.push(
    ...byId("franchise_leads", `${nulls(LEAD_PERSONAL)}, updated_at = CURRENT_TIMESTAMP`, data.leads),
    ...byId("listing_outreach_events", nulls(OUTREACH_PERSONAL), data.outreach),
    ...byId("listing_outreach_statuses", "notes = NULL", data.outreachStatuses)
  );
  if (data.audit.length) {
    statements.push(
      expect(
        run(
          `UPDATE audit_events SET metadata = NULL, actor_user_id = CASE WHEN actor_user_id = ? THEN NULL ELSE actor_user_id END
           WHERE ${inList("id")}`,
          userId,
          ids(data.audit)
        ),
        { min: data.audit.length }
      )
    );
  }
  // Metadata and pointer go in one statement, so a skipped write leaves the pointer the final guard looks for.
  statements.push(
    run("UPDATE franchise_product_events SET metadata = NULL, user_id = NULL WHERE user_id = ?", userId),
    run("UPDATE premium_funnel_events SET metadata = NULL, user_id = NULL WHERE user_id = ?", userId)
  );

  // Derivatives of exclusive documents, then the documents. A retired row keeps its ID (links stay intact and no
  // delete has to search the confirmations) but no longer names an object.
  if (sorted.gone.knowledge.length) {
    statements.push(run(`DELETE FROM franchise_asset_knowledge WHERE ${inList("id")}`, list(sorted.gone.knowledge)));
  }
  if (sorted.gone.cache.length) {
    statements.push(run(`DELETE FROM ocr_content_cache WHERE ${inList("content_hash")}`, list(sorted.gone.cache)));
  }
  if (sorted.gone.assets.length) {
    statements.push(
      run(`DELETE FROM ocr_jobs WHERE ${inList("asset_id")}`, list(sorted.gone.assets)),
      run(
        `UPDATE franchise_assets SET status = 'deleted', r2_bucket = NULL, r2_key = NULL, public_url = NULL,
             legacy_url = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE ${inList("id")}`,
        list(sorted.gone.assets)
      )
    );
  }

  // Amounts, dates, states and evidence links stay; who paid does not.
  statements.push(
    run("UPDATE premium_payment_confirmations SET payer_name = NULL, payer_bank = NULL, notes = NULL, review_notes = NULL WHERE user_id = ?", userId)
  );

  // Listings, pages and removal records.
  if (plan.brands.proven.length) {
    statements.push(
      run(
        `UPDATE franchises SET status = 'archived', owner_user_id = NULL, franchisor_profile_id = NULL,
             ${nulls(BRAND_PRIVATE)}, updated_at = CURRENT_TIMESTAMP
         WHERE ${inList("id")} AND owner_user_id = ?`,
        provenIds,
        userId
      )
    );
  }
  if (plan.draftIds.length) {
    statements.push(
      run(
        `UPDATE franchises SET franchisor_profile_id = NULL, ${nulls(BRAND_PRIVATE)}, updated_at = CURRENT_TIMESTAMP
         WHERE ${inList("id")} AND owner_user_id IS NULL`,
        draftIds
      )
    );
  }
  if (plan.brands.proven.length) {
    statements.push(
      run(
        `UPDATE franchise_site_publications SET publication_status = 'hidden',
             updated_at = CURRENT_TIMESTAMP
         WHERE ${inList("id")} AND publication_status <> 'hidden'`,
        list(Object.values(plan.publications).flat().map((p) => p.id))
      ),
      run(
        `INSERT INTO franchise_removals
           (id, franchise_id, requested_by_user_id, basis, reason_code, note, previous_publications, requested_at, effective_at)
         SELECT 'erm_' || json_extract(value, '$[0]'), json_extract(value, '$[0]'), NULL, 'owner_verified', 'other',
                'account erasure', json_extract(value, '$[1]'), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
         FROM json_each(?) WHERE true
         ON CONFLICT (franchise_id) DO UPDATE SET
           requested_by_user_id  = NULL,
           basis                 = 'owner_verified',
           reason_code           = 'other',
           note                  = 'account erasure',
           previous_publications = CASE WHEN franchise_removals.revoked_at IS NULL AND franchise_removals.previous_publications IS NOT NULL
                                        THEN franchise_removals.previous_publications ELSE excluded.previous_publications END,
           revoked_at            = NULL,
           revoked_by_user_id    = NULL,
           revoke_note           = NULL,
           effective_at          = CURRENT_TIMESTAMP`,
        list(plan.brands.proven.map((id) => [id, JSON.stringify(plan.publications[id] || [])]))
      )
    );
    for (const [siteId, franchiseId] of plan.rebuilds) {
      statements.push(
        ...siteRebuildStatements(db, {
          siteId,
          franchiseId,
          reason: "brand_removed",
          entityType: "franchise",
          entityId: franchiseId,
          metadata: { erasure_user: userId },
        })
      );
    }
  }

  // Personal rows. Their grants are retired and queued copies emptied.
  if (data.grants.length) {
    statements.push(
      ...byId(
        "email_role_grants",
        `email = 'deleted+' || id || '@deleted.invalid', email_normalized = 'deleted+' || id || '@deleted.invalid',
         is_active = 0, applied_user_id = NULL, note = NULL, updated_at = CURRENT_TIMESTAMP`,
        data.grants
      )
    );
  }
  if (data.mail.length) {
    statements.push(
      expect(
        run(
          `UPDATE notification_email_queue
           SET status = CASE WHEN status IN ('pending', 'failed') THEN 'cancelled' ELSE status END,
               next_attempt_at = NULL, to_email = ?, subject = '',
               body_text = '', body_html = NULL, last_error = NULL, user_id = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE ${inList("id")}`,
          erasedEmailPlaceholder(userId),
          ids(data.mail)
        ),
        { min: data.mail.length }
      )
    );
  }
  for (const table of Object.keys(PROFILE_PERSONAL)) {
    const rows = table === "franchisee_profiles" ? data.franchiseeProfiles : data.franchisorProfiles;
    const kept = rows.filter((row) => plan.keptProfiles[table].includes(row.id));
    const gone = rows.filter((row) => !plan.keptProfiles[table].includes(row.id));
    statements.push(...byId(table, `${nulls(PROFILE_PERSONAL[table])}, updated_at = CURRENT_TIMESTAMP`, kept));
    if (gone.length) statements.push(run(`DELETE FROM ${table} WHERE ${inList("id")} AND user_id = ?`, ids(gone), userId));
  }
  for (const entry of erasurePlan(userId).deletes) {
    if (!HANDLED_BY_ID.has(entry.table)) statements.push(run(entry.sql, userId));
  }
  for (const entry of erasurePlan(userId).nulls) {
    if (entry.table !== "audit_events") statements.push(run(entry.sql, userId));
  }

  // Evidence, terminal events, block, then the anonymous shell.
  for (const statement of [options.consent.statement, ...options.terminal.statements]) {
    statements.push(expect(statement, { exact: 1 }));
  }
  statements.push(...options.block.statements);
  statements.push(
    expect(
      run(
        `UPDATE users SET status = 'deleted', clerk_user_id = ?, primary_email = ?, display_name = 'Akun dihapus'
         WHERE id = ? AND status = 'active'`,
        erasedClerkIdPlaceholder(userId),
        erasedEmailPlaceholder(userId),
        userId
      ),
      { exact: 1 }
    )
  );
  return statements;
}

/** Names of the inputs a commit cannot run without. */
function missingInputs(options) {
  const missing = [];
  const identity = options?.identity;
  if (!identity?.clerkUserId || !identity?.primaryEmail || !identity?.verifiedEmails?.length) missing.push("identity");
  if (!options?.consent?.id || !options.consent.statement) missing.push("consent");
  if (!options?.terminal?.membershipEventId || !options.terminal.statusEventId || !options.terminal.statements?.length) {
    missing.push("terminal");
  }
  if (!options?.block?.emailHashes?.length || !options.block.statements?.length) missing.push("block");
  return missing;
}

/**
 * Commit exactly a `ready` plan in one D1 batch: fresh entry guards, the writes by captured ID, then guards on the
 * final state. Returns `committed` only when every statement is acknowledged.
 */
export async function commitErasurePlan(db, plan, options = {}) {
  const missing = missingInputs(options);
  if (missing.length) return { state: "unavailable", reason: "missing_input", missing, userId: plan.userId };
  if (plan.state !== "ready") return { state: plan.state, reason: plan.reason, userId: plan.userId };

  const data = plan.data;
  plan.fingerprints = Object.fromEntries(data.attempts.map((row) => [row.id, randomHex() + randomHex()]));
  // One timestamp for every proof change, and one operation per published badge.
  plan.proofNow = sqlNowIso();
  plan.proofGrants = data.proofs
    .filter((proof) => proof.purpose === "badge" && proof.state === "granted")
    .map((proof) => ({
      id: proof.id,
      franchise_id: proof.franchise_id,
      publication_id: proof.publication_id,
      operationToken: decisionToken(),
    }));
  const retainedBrands = data.profileBrands.filter((b) => !plan.brands.proven.includes(b.id) && !plan.draftIds.includes(b.id));
  const referenced = new Set(
    [...retainedBrands, ...data.profileClaims, ...data.profileAttempts, ...data.profileSubscriptions].map(
      (row) => row.franchisor_profile_id || row.profile_id
    )
  );
  const inquired = new Set(data.leads.map((row) => row.franchisee_profile_id));
  plan.keptProfiles = {
    franchisor_profiles: data.franchisorProfiles.map((row) => row.id).filter((id) => referenced.has(id)),
    franchisee_profiles: data.franchiseeProfiles.map((row) => row.id).filter((id) => inquired.has(id)),
  };

  let statements;
  const need = new Map();
  try {
    const entry = plan.relations.map((r) => holds(r, r.rows));
    if (plan.sorted.keys.length) {
      const query = referenceQuery(plan.sorted.keys, plan.sorted.gone);
      entry.push({ sql: `NOT EXISTS (${query.sql})`, params: query.params });
      entry.push(oddUnchangedCondition(plan.sorted.gone, plan.sorted.odd));
    }
    const before = [...(options.guardStatements || []), ...guardStatements(db, entry)];
    const writes = writeStatements(db, plan, options, need);
    const after = guardStatements(db, finalConditions(plan, options));
    // Both halves of every guard change exactly one row.
    for (const statement of [...before, ...after]) need.set(statement, { exact: 1 });
    statements = [...before, ...writes, ...after];
  } catch (error) {
    if (!(error instanceof PlanStop)) throw error;
    return { state: error.state, reason: error.reason, userId: plan.userId };
  }
  if (statements.length > ERASURE_LIMITS.maxStatements) {
    return { state: "deferred", reason: "too_large", userId: plan.userId };
  }

  const results = await db.batch(statements);
  if (!acknowledged(results, statements, need)) {
    return { state: "unavailable", reason: "unconfirmed_commit", userId: plan.userId };
  }

  return {
    state: "committed",
    userId: plan.userId,
    placeholderEmail: erasedEmailPlaceholder(plan.userId),
    deletedFrom: erasurePlan(plan.userId).deletes.length,
    unlinkedFrom: erasurePlan(plan.userId).nulls.length,
    brandsRemoved: plan.brands.proven,
    brandsLeftStanding: plan.brands.unproven,
    assetKeys: plan.cleanupJobs.map((job) => job.r2Key),
    objectsDeleted: 0,
    cleanupPending: plan.cleanupJobs.length,
    pagesPending: plan.rebuilds.length,
  };
}

/**
 * Erase a person while keeping the business records that point at them: one bounded read-only plan, then one batch
 * for exactly that plan. A caller that cannot supply the identity, consent, terminal and block inputs is refused
 * before anything is read or written.
 */
export async function eraseAccount(db, userId, options = {}) {
  if (!userId) {
    throw new Error("eraseAccount butuh userId.");
  }
  const missing = missingInputs(options);
  if (missing.length) return { state: "unavailable", reason: "missing_input", missing, userId };

  // Phase 1: bounded read-only plan.
  const plan = await buildErasurePlan(db, userId, options);
  if (plan.state !== "ready") return { state: plan.state, reason: plan.reason, userId };

  // Phase 2: commit exactly that plan in one D1 batch.
  return await commitErasurePlan(db, plan, options);
}

/**
 * Programmatic entry to the one outbox consumer (`runCleanup`), with the database and storage bindings.
 * The scheduled consumer is `scripts/asset-cleanup-drain.mjs`. Without storage nothing is claimed or recorded.
 */
export async function drainAssetCleanup(db, bucket, limit = 50) {
  if (!bucket || typeof bucket.delete !== "function") {
    return { attempted: 0, deleted: 0, stillPending: 0, unavailable: true };
  }
  const summary = await runCleanup({
    async read(sql, params) {
      const result = await db.prepare(sql).bind(...params).all();
      if (!result || result.success === false || !Array.isArray(result.results)) {
        throw new Error("cleanup read failed");
      }
      return result.results;
    },
    async write(sql, params) {
      const result = await db.prepare(sql).bind(...params).run();
      const changes = result?.meta?.changes;
      if (result?.success === false || !Number.isSafeInteger(changes) || changes < 0) throw new Error("cleanup write failed");
      return changes;
    },
    async remove(_bucket, key) {
      await bucket.delete(key);
      return { deleted: true };
    },
  }, { limit });
  return { attempted: summary.attempted, deleted: summary.deleted, stillPending: summary.attempted - summary.deleted, unresolved: summary.unresolved };
}
