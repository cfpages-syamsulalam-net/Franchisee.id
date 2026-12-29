import { SITE_ID } from "./_dashboard-schemas.js";
import { EDITABLE_LISTING_FIELD_DEFS } from "./_shared-schemas.js";
import {
  BRAND_FLAG_COLUMNS,
  BRAND_SUMMARY_COLUMNS,
  CLAIM_SUMMARY_COLUMNS,
  summaryItem,
} from "./_dashboard-review-detail.js";
import { PENDING_PROJECTION_COLUMNS_SQL, PROFILE_MISMATCH_MESSAGE, UNEXPECTED_CONTACT_MESSAGE, buildListingInput, expandPendingRow, fieldLabelId } from "./_pending-declaration.js";
import { activePackageIdSubquerySql } from "../src/lib/listing-projection-sql.mjs";
import { isTypedFormError, validateBrandSubmission } from "./_listing-declarations.js";
import { computeQualityChecks } from "./_quality-checks.js";
import {
  normalizeGroupedCounts,
  normalizeNumberObject,
} from "./_dashboard-utils.js";
import { PUBLIC_LISTING_PREDICATE } from "../src/lib/public-predicate.mjs";
export { getUnclaimedOutreachQueue, getUnclaimedOutreachSummary } from "./_dashboard-outreach-queries.js";
import {
  loadAdminPremiumNotifications,
  loadExpiringPremiumSubscriptions,
  loadNotificationEmailQueueRows,
  loadNotificationEmailQueueSummary,
  loadPaymentMethods,
  loadPremiumAnnualReports,
  loadPremiumFunnelSummary,
  loadPremiumSettings,
} from "./_premium-ops.js";

const LOCATION_QUERY_CHUNK_SIZE = 80;

export async function getOverview(db) {
  const row = await db
    .prepare(
      `SELECT
        COUNT(*) AS total_listings,
        SUM(CASE WHEN f.source_sheet = 'UNCLAIMED' OR f.verification_tier = 'unclaimed' OR f.status = 'unclaimed' THEN 1 ELSE 0 END) AS unclaimed_listings,
        SUM(CASE WHEN f.verification_tier = 'verified' THEN 1 ELSE 0 END) AS verified_listings,
        SUM(CASE WHEN f.verification_tier = 'premium' THEN 1 ELSE 0 END) AS premium_listings,
        SUM(CASE WHEN p.publication_status = 'published' THEN 1 ELSE 0 END) AS published_listings,
        SUM(CASE WHEN COALESCE(f.logo_url, '') = '' AND COALESCE(f.cover_url, '') = '' THEN 1 ELSE 0 END) AS missing_images,
        SUM(CASE WHEN COALESCE(f.phone, '') = '' AND COALESCE(fp.whatsapp, '') = '' THEN 1 ELSE 0 END) AS missing_contact,
        SUM(CASE WHEN COALESCE(f.full_desc, f.short_desc, '') = '' THEN 1 ELSE 0 END) AS missing_description
      FROM franchise_site_publications p
      JOIN franchises f ON f.id = p.franchise_id
      LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
      WHERE p.site_id = ?`,
    )
    .bind(SITE_ID)
    .first();

  return normalizeNumberObject(row);
}

export async function getDataQuality(db, options = {}) {
  const staff = Boolean(options.staff);
  const persisted = await getPersistedDataQuality(db, staff);
  if (persisted) return persisted;
  return getComputedDataQuality(db, staff);
}

// Staff see quality warnings only for listings the public can already see. No message text or listing copy leaves here.
function qualityScope(staff) {
  return staff ? ` AND ${PUBLIC_LISTING_PREDICATE}` : "";
}

async function getPersistedDataQuality(db, staff) {
  try {
    const result = await db
      .prepare(
        `SELECT
          f.id,
          p.slug,
          f.brand_name,
          f.category,
          f.verification_tier,
          f.updated_at,
          GROUP_CONCAT(q.check_type) AS warning_list,
          SUM(CASE WHEN q.severity = 'critical' THEN 1 ELSE 0 END) AS critical_count,
          COUNT(q.id) AS warning_count,
          MAX(q.last_seen_at) AS last_seen_at
         FROM franchise_quality_checks q
         JOIN franchises f ON f.id = q.franchise_id
         ${staff ? "JOIN" : "LEFT JOIN"} franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = q.site_id
         WHERE q.site_id = ? AND q.status = 'open'${qualityScope(staff)}
         GROUP BY f.id, p.slug
         ORDER BY critical_count DESC, warning_count DESC, last_seen_at DESC
         LIMIT 20`,
      )
      .bind(SITE_ID)
      .all();

    const rows = result.results || [];
    if (!rows.length) return null;

    return rows.map(({ warning_list: warningList, ...row }) => ({
      ...row,
      public_url: row.slug ? `/peluang-usaha/${row.slug}` : "",
      warnings: String(warningList || "").split(",").filter(Boolean),
    }));
  } catch (_error) {
    return null;
  }
}

async function getComputedDataQuality(db, staff) {
  const result = await db
    .prepare(
      `SELECT
        f.id,
        p.slug,
        f.brand_name,
        f.category,
        f.verification_tier,
        f.updated_at,
        f.logo_url,
        f.cover_url,
        f.short_desc,
        f.full_desc
      FROM franchise_site_publications p
      JOIN franchises f ON f.id = p.franchise_id
      WHERE p.site_id = ?${qualityScope(staff)}
      ORDER BY
        f.updated_at DESC
      LIMIT 80`,
    )
    .bind(SITE_ID)
    .all();

  return (result.results || [])
    .map((row) => {
      const warnings = computeQualityChecks(row).map((check) => check.check_type);
      return {
        id: row.id,
        slug: row.slug,
        brand_name: row.brand_name,
        category: row.category,
        verification_tier: row.verification_tier,
        updated_at: row.updated_at,
        likely_all_caps: warnings.includes("likely_all_caps") ? 1 : 0,
        public_url: `/peluang-usaha/${row.slug}`,
        warnings,
        warning_count: warnings.length,
      };
    })
    .sort((left, right) => {
      const warningDiff = right.warnings.length - left.warnings.length;
      if (warningDiff) return warningDiff;
      return String(right.updated_at || "").localeCompare(String(left.updated_at || ""));
    })
    .slice(0, 20);
}

export async function getPublishState(db) {
  const state = await db.prepare("SELECT * FROM site_publish_state WHERE site_id = ? LIMIT 1").bind(SITE_ID).first();
  const pending = await db
    .prepare(
      `SELECT status, COUNT(*) AS count
       FROM site_rebuild_requests
       WHERE site_id = ?
       GROUP BY status`,
    )
    .bind(SITE_ID)
    .all();

  return {
    ...(state || { site_id: SITE_ID, is_enabled: 0, pending_count: 0, queued_count: 0 }),
    requests_by_status: normalizeGroupedCounts(pending.results || [], "status"),
  };
}

export async function getPublicationControls(db) {
  const [sites, rows] = await Promise.all([
    safeAll(
      db,
      `SELECT id, domain, name, site_type, is_active
       FROM network_sites
       ORDER BY is_active DESC, domain ASC`,
    ),
    safeAll(
      db,
      `SELECT
        f.id AS franchise_id,
        f.brand_name,
        f.owner_user_id,
        p.id AS publication_id,
        p.site_id,
        p.slug,
        p.canonical_url,
        p.publication_status,
        p.is_primary,
        p.updated_at
       FROM franchise_site_publications p
       JOIN franchises f ON f.id = p.franchise_id
       ORDER BY f.updated_at DESC, f.brand_name ASC, p.site_id ASC
       LIMIT 300`,
    ),
  ]);

  const grouped = new Map();
  for (const row of rows || []) {
    const item = grouped.get(row.franchise_id) || {
      franchise_id: row.franchise_id,
      brand_name: row.brand_name,
      publications: [],
    };
    item.publications.push({
      publication_id: row.publication_id,
      site_id: row.site_id,
      slug: row.slug,
      canonical_url: row.canonical_url,
      publication_status: row.publication_status,
      is_primary: row.is_primary,
      updated_at: row.updated_at,
    });
    grouped.set(row.franchise_id, item);
  }

  return {
    sites: sites || [],
    listings: Array.from(grouped.values()).slice(0, 80),
  };
}

export async function getPendingPremiumPayments(db) {
  const result = await db
    .prepare(
      `SELECT c.id, c.order_id, c.franchise_id, c.review_status, c.created_at, c.updated_at, c.submitted_paid_at,
        o.expires_at, o.status AS order_status, o.updated_at AS order_updated_at, f.brand_name
      FROM premium_payment_confirmations c
      JOIN premium_orders o ON o.id = c.order_id
      JOIN franchises f ON f.id = c.franchise_id
      WHERE c.review_status = 'pending'
      ORDER BY c.created_at ASC
      LIMIT 50`,
    )
    .all();
  return (result.results || []).map((row) => summaryItem("payment", row, { confirmation_id: row.id, status: row.review_status }));
}

export async function getPremiumOperations(db) {
  const [funnel, paymentMethods, notifications, expiringSubscriptions, emailQueue, emailQueueRows, settings, annualReports] = await Promise.all([
    loadPremiumFunnelSummary(db),
    loadPaymentMethods(db),
    loadAdminPremiumNotifications(db),
    loadExpiringPremiumSubscriptions(db),
    loadNotificationEmailQueueSummary(db),
    loadNotificationEmailQueueRows(db),
    loadPremiumSettings(db),
    loadPremiumAnnualReports(db),
  ]);
  return {
    funnel,
    payment_methods: paymentMethods,
    notifications,
    expiring_subscriptions: expiringSubscriptions,
    email_queue: emailQueue,
    email_queue_rows: emailQueueRows,
    settings,
    annual_reports: annualReports,
  };
}

const REVIEW_PAGE_SIZE = 50;
const CLAIM_PAGE_SIZE = 25;

export function encodeReviewCursor(createdAt, id) {
  if (typeof createdAt !== "string" || typeof id !== "string") return null;
  return `${createdAt}|${id}`;
}

export function parseReviewCursor(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 200) return null;
  const separator = raw.lastIndexOf("|");
  if (separator <= 0) return null;
  const createdAt = raw.slice(0, separator);
  const id = raw.slice(separator + 1);
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z)?$/.test(createdAt)) return null;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return null;
  return { createdAt, id };
}

function cursorFilter(alias, cursor, params) {
  if (!cursor) return "";
  params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  return ` AND (${alias}.created_at > ? OR (${alias}.created_at = ? AND ${alias}.id > ?))`;
}

function reviewAgeMinutes(oldestAt) {
  if (!oldestAt) return null;
  const normalized = String(oldestAt).includes("T") ? String(oldestAt) : `${String(oldestAt).replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((Date.now() - ms) / 60000));
}

export async function getPendingBrandSubmissions(db, options = {}) {
  const cursor = parseReviewCursor(options.cursor);
  const exceptionCursor = parseReviewCursor(options.exceptionCursor);
  const pageSize = Number.isInteger(options.limit) && options.limit > 0 && options.limit <= 100 ? options.limit : REVIEW_PAGE_SIZE;
  const pendingParams = [SITE_ID];
  const cursorSql = cursorFilter("r", cursor, pendingParams);
  const pendingSql = `
    SELECT ${BRAND_SUMMARY_COLUMNS}, ${BRAND_FLAG_COLUMNS}
    FROM franchise_submission_reviews r
    JOIN franchises f ON f.id = r.franchise_id
    LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
    LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
    LEFT JOIN users u ON u.id = r.applicant_user_id
    WHERE f.source_site_id = ? AND r.status = 'pending' AND f.status = 'pending_review' AND f.owner_user_id IS NULL${cursorSql}
    ORDER BY r.created_at ASC, r.id ASC
    LIMIT ?`;
  pendingParams.splice(1, 0, SITE_ID);
  pendingParams.push(pageSize + 1);
  const pendingResult = await db.prepare(pendingSql).bind(...pendingParams).all();
  const fetchedPending = pendingResult.results || [];
  const hasMore = fetchedPending.length > pageSize;
  const pendingRows = fetchedPending.slice(0, pageSize).map((row) => summaryItem("brand", row, {
    age_minutes: reviewAgeMinutes(row.review_created_at),
    cursor: encodeReviewCursor(row.review_created_at, row.id),
  }));
  const nextCursor = hasMore && pendingRows.length ? pendingRows[pendingRows.length - 1].cursor : null;
  const summary = await db
    .prepare(
      `SELECT COUNT(*) AS pending_count, MIN(r.created_at) AS oldest_pending_at
       FROM franchise_submission_reviews r
       JOIN franchises f ON f.id = r.franchise_id
       WHERE f.source_site_id = ? AND r.status = 'pending' AND f.status = 'pending_review' AND f.owner_user_id IS NULL`,
    )
    .bind(SITE_ID)
    .first();
  const historyResult = await db
    .prepare(
      `SELECT ${BRAND_SUMMARY_COLUMNS}, ${BRAND_FLAG_COLUMNS}
       FROM franchise_submission_reviews r
       JOIN franchises f ON f.id = r.franchise_id
       LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
       LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
       LEFT JOIN users u ON u.id = r.applicant_user_id
       WHERE f.source_site_id = ? AND r.status IN ('approved', 'rejected')
       ORDER BY COALESCE(r.reviewed_at, r.updated_at) DESC, r.id DESC
       LIMIT 50`,
    )
    .bind(SITE_ID, SITE_ID)
    .all();
  const activePkgIdSql = activePackageIdSubquerySql("f", "pkg2");
  // Only what classification reads: the applicant's account name and email play no part in it.
  const candidateColumns = `r.id,
    ${PENDING_PROJECTION_COLUMNS_SQL},
    CASE WHEN fp.user_id = r.applicant_user_id THEN fp.legal_name ELSE NULL END AS legal_name`;

  // Walk home pending and unresolved legacy hold candidates in ordered chunks,
  // deduplicate by review ID, and run the exact same structural checks and
  // validateBrandSubmission(buildListingInput(row)) before counting and paging.
  const CHUNK_SIZE = 100;
  const seenReviewIds = new Set();
  let exceptionTotal = 0;
  const exceptionPageItems = [];
  let hasMoreExceptions = false;

  function classifyExceptionRow(row, source) {
    const unexpectedContact = Number(row.has_unexpected_contact || 0) === 1;
    const profileMismatch = Boolean(row.franchisor_profile_id && (!row.profile_id || row.profile_user_id !== row.applicant_user_id));
    const structuralInvalid = !row.publication_id
      || row.publication_status !== "draft"
      || Boolean(row.owner_user_id)
      || row.franchise_status !== "pending_review"
      || (source === "hold" && row.review_status !== "pending");
    let missingFields = [];
    if (!unexpectedContact && !profileMismatch) {
      try {
        validateBrandSubmission(buildListingInput(row));
      } catch (error) {
        if (isTypedFormError(error)) {
          const fields = error.fieldErrors && typeof error.fieldErrors === "object" ? Object.keys(error.fieldErrors) : [];
          missingFields = fields.length ? fields : (error.field ? [error.field] : []);
        } else {
          missingFields = ["data"];
        }
      }
    }
    if (!unexpectedContact && !profileMismatch && !structuralInvalid && !missingFields.length) return null;
    const missingFieldLabels = missingFields.map(fieldLabelId);
    const baseReason = unexpectedContact
      ? "unexpected_listing_contact"
      : profileMismatch
        ? "profile_mismatch"
        : !row.publication_id
          ? "publication_missing"
          : row.publication_status !== "draft"
            ? "publication_not_draft"
            : row.owner_user_id
              ? "owner_mismatch"
              : row.franchise_status !== "pending_review"
                ? "franchise_not_pending"
                : source === "hold" && row.review_status !== "pending"
                  ? `held_${row.review_status}`
                  : "exception";
    const baseReasonLabel = unexpectedContact
      ? UNEXPECTED_CONTACT_MESSAGE
      : profileMismatch
        ? PROFILE_MISMATCH_MESSAGE
        : !row.publication_id
          ? "Data penayangan belum tersedia"
          : row.publication_status !== "draft"
            ? "Status penayangan bukan draf"
            : row.owner_user_id
              ? "Pemilik brand sudah ditetapkan"
              : row.franchise_status !== "pending_review"
                ? "Status brand bukan menunggu peninjauan"
                : source === "hold" && row.review_status !== "pending"
                  ? "Pengajuan lama sudah diputuskan tanpa pernyataan"
                  : "Data pengajuan perlu diperiksa pengelola";
    // The full projection is read only to classify the row. None of its values leave this function.
    return {
      id: row.id,
      review_id: row.id,
      kind: "brand",
      franchise_id: row.franchise_id,
      brand_name: row.brand_name,
      title: row.brand_name || "",
      review_created_at: row.review_created_at,
      status: row.review_status,
      exception_source: source,
      missing_fields: missingFields,
      missing_field_labels: missingFieldLabels,
      reason: unexpectedContact
        ? "unexpected_listing_contact"
        : (profileMismatch ? "profile_mismatch" : (missingFields.length ? `missing:${missingFields[0]}` : baseReason)),
      reason_label: unexpectedContact
        ? UNEXPECTED_CONTACT_MESSAGE
        : (profileMismatch
          ? PROFILE_MISMATCH_MESSAGE
          : (missingFieldLabels.length ? `Belum valid/lengkap: ${missingFieldLabels.join(", ")}` : baseReasonLabel)),
      cursor: encodeReviewCursor(row.review_created_at, row.id),
    };
  }

  function considerCandidate(row, source) {
    if (!row || !row.id || seenReviewIds.has(row.id)) return;
    seenReviewIds.add(row.id);
    const item = classifyExceptionRow(row, source);
    if (!item) return;
    exceptionTotal += 1;
    if (exceptionCursor) {
      const afterCursor = item.review_created_at > exceptionCursor.createdAt
        || (item.review_created_at === exceptionCursor.createdAt && item.id > exceptionCursor.id);
      if (!afterCursor) return;
    }
    if (exceptionPageItems.length < pageSize) {
      exceptionPageItems.push(item);
    } else {
      hasMoreExceptions = true;
    }
  }

  // Merge-walk home pending reviews and unresolved legacy holds in (created_at, id) order
  // so deduplication and paging order stay deterministic while retaining only one page.
  async function loadReviewChunk(afterCursor) {
    const params = [SITE_ID, SITE_ID];
    const whereCursor = afterCursor ? " AND (r.created_at > ? OR (r.created_at = ? AND r.id > ?))" : "";
    if (afterCursor) params.push(afterCursor.createdAt, afterCursor.createdAt, afterCursor.id);
    params.push(CHUNK_SIZE);
    const result = await db
      .prepare(
        `SELECT ${candidateColumns}
         FROM franchise_submission_reviews r
         JOIN franchises f ON f.id = r.franchise_id
         LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
         LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
         LEFT JOIN franchise_packages pkg ON pkg.id = (${activePkgIdSql})
         WHERE f.source_site_id = ? AND r.status = 'pending'${whereCursor}
         ORDER BY r.created_at ASC, r.id ASC
         LIMIT ?`,
      )
      .bind(...params)
      .all();
    return (result.results || []).map(expandPendingRow);
  }

  async function loadHoldChunk(afterCursor) {
    const params = [SITE_ID];
    const whereCursor = afterCursor ? " AND (r.created_at > ? OR (r.created_at = ? AND r.id > ?))" : "";
    if (afterCursor) params.push(afterCursor.createdAt, afterCursor.createdAt, afterCursor.id);
    params.push(CHUNK_SIZE);
    const result = await db
      .prepare(
        `SELECT ${candidateColumns}
         FROM legacy_declaration_holds lh
         JOIN franchise_submission_reviews r ON r.id = lh.review_id
         JOIN franchises f ON f.id = lh.franchise_id
         LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = lh.site_id
         LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
         LEFT JOIN franchise_packages pkg ON pkg.id = (${activePkgIdSql})
         WHERE lh.site_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM listing_declarations ld
             WHERE ld.franchise_id = lh.franchise_id AND ld.site_id = lh.site_id AND ld.authority = 1 AND ld.truth = 1
           )${whereCursor}
         ORDER BY r.created_at ASC, r.id ASC
         LIMIT ?`,
      )
      .bind(...params)
      .all();
    return (result.results || []).map(expandPendingRow);
  }

  const compareRowKey = (a, b) => {
    if (a.review_created_at < b.review_created_at) return -1;
    if (a.review_created_at > b.review_created_at) return 1;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  };

  let reviewBuf = await loadReviewChunk(null);
  let holdBuf = await loadHoldChunk(null);
  let reviewIdx = 0;
  let holdIdx = 0;
  let reviewDone = reviewBuf.length < CHUNK_SIZE;
  let holdDone = holdBuf.length < CHUNK_SIZE;

  while (reviewIdx < reviewBuf.length || holdIdx < holdBuf.length) {
    const rRow = reviewIdx < reviewBuf.length ? reviewBuf[reviewIdx] : null;
    const hRow = holdIdx < holdBuf.length ? holdBuf[holdIdx] : null;
    if (rRow && (!hRow || compareRowKey(rRow, hRow) <= 0)) {
      considerCandidate(rRow, "review");
      reviewIdx += 1;
      if (reviewIdx === reviewBuf.length && !reviewDone) {
        const last = reviewBuf[reviewBuf.length - 1];
        reviewBuf = await loadReviewChunk({ createdAt: last.review_created_at, id: last.id });
        reviewIdx = 0;
        reviewDone = reviewBuf.length < CHUNK_SIZE;
      }
    } else if (hRow) {
      considerCandidate(hRow, "hold");
      holdIdx += 1;
      if (holdIdx === holdBuf.length && !holdDone) {
        const last = holdBuf[holdBuf.length - 1];
        holdBuf = await loadHoldChunk({ createdAt: last.review_created_at, id: last.id });
        holdIdx = 0;
        holdDone = holdBuf.length < CHUNK_SIZE;
      }
    }
  }

  const exceptions = exceptionPageItems;
  const nextExceptionCursor = hasMoreExceptions && exceptions.length
    ? exceptions[exceptions.length - 1].cursor
    : null;
  return {
    summary: {
      pending_count: Number(summary?.pending_count || 0),
      oldest_pending_at: summary?.oldest_pending_at || null,
      oldest_age_minutes: reviewAgeMinutes(summary?.oldest_pending_at),
    },
    pending: pendingRows,
    history: (historyResult.results || []).map((row) => summaryItem("brand", row)),
    next_cursor: nextCursor,
    exceptions: { count: exceptionTotal, items: exceptions, next_cursor: nextExceptionCursor },
  };
}

export async function getListingReports(db, options = {}) {
  const cursor = parseReviewCursor(options.cursor);
  const holdCursor = parseReviewCursor(options.holdCursor);
  const pageSize = Number.isInteger(options.limit) && options.limit > 0 && options.limit <= 100 ? options.limit : 25;
  const params = [SITE_ID];
  const cursorSql = cursorFilter("r", cursor, params);
  const pendingSql = `
    SELECT r.id, r.site_id, r.franchise_id, r.publication_id, r.created_at, r.handled_at,
           f.brand_name, p.publication_status,
           EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = r.publication_id AND mh.site_id = r.site_id AND mh.cleared_at IS NULL) AS held
    FROM listing_reports r
    JOIN franchises f ON f.id = r.franchise_id
    JOIN franchise_site_publications p ON p.id = r.publication_id AND p.site_id = r.site_id
    WHERE r.site_id = ? AND r.handled_at IS NULL${cursorSql}
    ORDER BY r.created_at ASC, r.id ASC
    LIMIT ?`;
  params.push(pageSize + 1);
  const pendingResult = await db.prepare(pendingSql).bind(...params).all();
  const fetched = pendingResult.results || [];
  const hasMore = fetched.length > pageSize;
  const rows = fetched.slice(0, pageSize).map((row) => summaryItem("report", row, {
    status: row.held ? "held" : "open",
    cursor: encodeReviewCursor(row.created_at, row.id),
  }));
  const nextCursor = hasMore && rows.length ? rows[rows.length - 1].cursor : null;
  const summary = await db
    .prepare(
      `SELECT COUNT(*) AS pending_count, MIN(created_at) AS oldest_pending_at
       FROM listing_reports WHERE site_id = ? AND handled_at IS NULL`,
    )
    .bind(SITE_ID)
    .first();
  const handledResult = await db
    .prepare(
      `SELECT r.id, r.site_id, r.franchise_id, r.publication_id, r.created_at, r.handled_at,
              f.brand_name, p.publication_status,
              EXISTS (SELECT 1 FROM listing_moderation_holds mh WHERE mh.publication_id = r.publication_id AND mh.site_id = r.site_id AND mh.cleared_at IS NULL) AS held
       FROM listing_reports r
       JOIN franchises f ON f.id = r.franchise_id
       JOIN franchise_site_publications p ON p.id = r.publication_id AND p.site_id = r.site_id
       WHERE r.site_id = ? AND r.handled_at IS NOT NULL
       ORDER BY r.handled_at DESC, r.id DESC
       LIMIT 25`,
    )
    .bind(SITE_ID)
    .all();
  const holdParams = [SITE_ID];
  let holdCursorSql = "";
  if (holdCursor) {
    holdCursorSql = " AND (mh.created_at > ? OR (mh.created_at = ? AND mh.publication_id > ?))";
    holdParams.push(holdCursor.createdAt, holdCursor.createdAt, holdCursor.id);
  }
  holdParams.push(pageSize + 1);
  const holdResult = await db
    .prepare(
      `SELECT mh.publication_id, mh.site_id, mh.franchise_id, mh.report_id, mh.created_at,
              f.brand_name, p.slug, p.publication_status,
              sr.id AS removal_request_id,
              sr.status AS removal_status,
              sr.deployed_at AS removal_deployed_at,
              json_extract(sr.metadata, '$.publish_receipt_digest') AS removal_receipt_digest
       FROM listing_moderation_holds mh
       JOIN franchise_site_publications p ON p.id = mh.publication_id AND p.site_id = mh.site_id
       JOIN franchises f ON f.id = mh.franchise_id
       LEFT JOIN site_rebuild_requests sr ON sr.rowid = (
         SELECT sr2.rowid FROM site_rebuild_requests sr2
         WHERE sr2.site_id = mh.site_id AND sr2.franchise_id = mh.franchise_id
           AND sr2.entity_type = 'franchise_site_publications' AND sr2.entity_id = mh.publication_id
           AND sr2.reason = 'moderation_listing_hidden'
           AND json_extract(sr2.metadata, '$.report_id') = mh.report_id
           AND json_extract(sr2.metadata, '$.operation_token') = mh.operation_token
         ORDER BY sr2.created_at DESC, sr2.rowid DESC LIMIT 1
       )
       WHERE mh.site_id = ? AND mh.cleared_at IS NULL${holdCursorSql}
       ORDER BY mh.created_at ASC, mh.publication_id ASC
       LIMIT ?`,
    )
    .bind(...holdParams)
    .all();
  const fetchedHolds = (holdResult.results || []).filter((row) => {
    if (row.site_id !== SITE_ID || typeof row.publication_id !== "string") return false;
    return true;
  });
  const hasMoreHolds = fetchedHolds.length > pageSize;
  const holdRows = fetchedHolds.slice(0, pageSize).map((fetchedRow) => {
    const { removal_receipt_digest: _digest, ...row } = fetchedRow;
    const removed = row.removal_status === "deployed"
      && Boolean(row.removal_deployed_at)
      && typeof fetchedRow.removal_receipt_digest === "string"
      && fetchedRow.removal_receipt_digest.length > 0;
    return {
      ...row,
      delivery_state: removed ? "removed" : "processing",
      delivery_message: removed ? "Halaman sudah dihapus." : "Penghapusan halaman sedang diproses.",
      cursor: encodeReviewCursor(row.created_at, row.publication_id),
    };
  });
  const nextHoldCursor = hasMoreHolds && holdRows.length ? holdRows[holdRows.length - 1].cursor : null;
  const holdSummary = await db
    .prepare("SELECT COUNT(*) AS hold_count FROM listing_moderation_holds WHERE site_id = ? AND cleared_at IS NULL")
    .bind(SITE_ID)
    .first();
  return {
    summary: {
      pending_count: Number(summary?.pending_count || 0),
      oldest_pending_at: summary?.oldest_pending_at || null,
      oldest_age_minutes: reviewAgeMinutes(summary?.oldest_pending_at),
      hold_count: Number(holdSummary?.hold_count || 0),
    },
    pending: rows,
    history: (handledResult.results || []).map((row) => summaryItem("report", row, { status: "handled" })),
    next_cursor: nextCursor,
    holds: holdRows,
    next_hold_cursor: nextHoldCursor,
  };
}

export async function getPendingClaims(db, options = {}) {
  const cursor = parseReviewCursor(options.cursor);
  const pageSize = Number.isInteger(options.limit) && options.limit > 0 && options.limit <= 100 ? options.limit : CLAIM_PAGE_SIZE;
  const pendingParams = [SITE_ID, SITE_ID];
  const cursorSql = cursorFilter("fc", cursor, pendingParams);
  const pendingSql = `
    SELECT ${CLAIM_SUMMARY_COLUMNS}
    FROM franchise_claims fc
    JOIN franchises f ON f.id = fc.franchise_id
    LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
    LEFT JOIN users u ON u.id = fc.claimant_user_id
    LEFT JOIN franchisor_profiles fp ON fp.id = fc.franchisor_profile_id
    WHERE fc.source_site_id = ? AND fc.status = 'pending'${cursorSql}
    ORDER BY fc.created_at ASC, fc.id ASC
    LIMIT ?`;
  pendingParams.push(pageSize + 1);
  const pendingResult = await db.prepare(pendingSql).bind(...pendingParams).all();
  const fetchedPending = pendingResult.results || [];
  const hasMore = fetchedPending.length > pageSize;
  const pendingRows = fetchedPending.slice(0, pageSize).map((row) => summaryItem("claim", row, {
    age_minutes: reviewAgeMinutes(row.claim_created_at),
    cursor: encodeReviewCursor(row.claim_created_at, row.id),
  }));
  const nextCursor = hasMore && pendingRows.length ? pendingRows[pendingRows.length - 1].cursor : null;
  const summary = await db
    .prepare(
      `SELECT COUNT(*) AS pending_count, MIN(created_at) AS oldest_pending_at
       FROM franchise_claims WHERE source_site_id = ? AND status = 'pending'`,
    )
    .bind(SITE_ID)
    .first();
  const historyResult = await db
    .prepare(
      `SELECT ${CLAIM_SUMMARY_COLUMNS}
       FROM franchise_claims fc
       JOIN franchises f ON f.id = fc.franchise_id
       LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
       LEFT JOIN users u ON u.id = fc.claimant_user_id
       LEFT JOIN franchisor_profiles fp ON fp.id = fc.franchisor_profile_id
       WHERE fc.source_site_id = ? AND fc.status IN ('approved', 'rejected')
       ORDER BY COALESCE(fc.reviewed_at, fc.updated_at) DESC, fc.id DESC
       LIMIT 25`,
    )
    .bind(SITE_ID, SITE_ID)
    .all();
  return {
    summary: {
      pending_count: Number(summary?.pending_count || 0),
      oldest_pending_at: summary?.oldest_pending_at || null,
      oldest_age_minutes: reviewAgeMinutes(summary?.oldest_pending_at),
    },
    pending: pendingRows,
    history: (historyResult.results || []).map((row) => summaryItem("claim", row)),
    next_cursor: nextCursor,
  };
}

const EDITABLE_LISTING_COLUMN_SQL = Object.freeze({
  brand_name: "brand_name",
  category: "category",
  subcategory: "subcategory",
  label: "label",
  status: "status",
  verification_tier: "verification_tier",
  year_established: "year_established",
  city_origin: "city_origin",
  brand_country: "brand_country",
  outlet_type: "outlet_type",
  target_market: "target_market",
  location_requirement: "location_requirement",
  min_area_sqm: "min_area_sqm",
  min_staff_count: "min_staff_count",
  setup_duration_days: "setup_duration_days",
  rent_cost_text: "rent_cost_text",
  contract_duration_months: "contract_duration_months",
  fee_license_idr: "fee_license_idr",
  fee_capex_idr: "fee_capex_idr",
  fee_construction_idr: "fee_construction_idr",
  working_capital_idr: "working_capital_idr",
  additional_cost_notes: "additional_cost_notes",
  total_investment_idr: "total_investment_idr",
  min_investment_idr: "min_investment_idr",
  max_investment_idr: "max_investment_idr",
  estimated_bep_months: "estimated_bep_months",
  estimated_bep_min_months: "estimated_bep_min_months",
  estimated_bep_max_months: "estimated_bep_max_months",
  omzet_monthly_idr: "omzet_monthly_idr",
  omzet_monthly_min_idr: "omzet_monthly_min_idr",
  omzet_monthly_max_idr: "omzet_monthly_max_idr",
  hpp_percent: "hpp_percent",
  net_profit_percent: "net_profit_percent",
  net_profit_monthly_min_idr: "net_profit_monthly_min_idr",
  net_profit_monthly_max_idr: "net_profit_monthly_max_idr",
  royalty_percent: "royalty_percent",
  royalty_basis: "royalty_basis",
  royalty_period: "royalty_period",
  short_desc: "short_desc",
  full_desc: "full_desc",
  support_system: "support_system",
  phone: "phone",
  office_address: "office_address",
  outlets_location: "outlets_location",
  logo_url: "logo_url",
  cover_url: "cover_url",
  gallery_urls: "gallery_urls",
  video_url: "video_url",
  proposal_url: "proposal_url",
});

// Fixed definition names mapped to their allowed SQL columns. Unknown names never
// reach the query text; every selected value is read back under its definition name.
const EDITABLE_LISTING_FIELDS = EDITABLE_LISTING_FIELD_DEFS.filter((field) =>
  Object.prototype.hasOwnProperty.call(EDITABLE_LISTING_COLUMN_SQL, field.name));

const EDITABLE_LISTING_SELECT_SQL = EDITABLE_LISTING_FIELDS
  .map((field) => `f.${EDITABLE_LISTING_COLUMN_SQL[field.name]} AS ${field.name}`)
  .join(", ");

export async function getEditableListings(db, { staff = false } = {}) {
  let sql;
  const bindings = [SITE_ID];
  if (staff) {
    // Staff only see a public projection of published listings: no raw_payload, no owner IDs,
    // no private snapshots and no review data. Listings are limited to the public predicate.
    sql = `
      SELECT f.id, ${EDITABLE_LISTING_SELECT_SQL}, f.slug, f.updated_at,
             p.publication_status, p.slug AS publication_slug
      FROM franchise_site_publications p
      JOIN franchises f ON f.id = p.franchise_id
      WHERE p.site_id = ? AND ${PUBLIC_LISTING_PREDICATE}
      ORDER BY f.updated_at DESC, f.brand_name ASC
      LIMIT 250`;
  } else {
    sql = `
      SELECT
        f.id, ${EDITABLE_LISTING_SELECT_SQL}, f.slug, f.updated_at,
        p.publication_status, p.slug AS publication_slug
      FROM franchise_site_publications p
      JOIN franchises f ON f.id = p.franchise_id
      WHERE p.site_id = ?
      ORDER BY f.updated_at DESC, f.brand_name ASC
      LIMIT 250`;
  }
  const result = await db.prepare(sql).bind(...bindings).all();
  const rows = result.results || [];
  const locationsByFranchise = await getStructuredLocationsForListings(db, rows.map((row) => row.id));
  return rows.map((row) => ({
    ...row,
    structured_locations: locationsByFranchise.get(row.id) || [],
    location_override_active: (locationsByFranchise.get(row.id) || []).some((item) => item.source_field === "owner_profile"),
    public_url: `/peluang-usaha/${row.publication_slug || row.slug}`,
  }));
}

async function getStructuredLocationsForListings(db, franchiseIds) {
  const ids = Array.from(new Set((franchiseIds || []).filter(Boolean)));
  if (!ids.length) return new Map();
  const locationRows = [];
  for (const chunk of chunkList(ids, LOCATION_QUERY_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(",");
    const result = await db
      .prepare(
        `SELECT
          fl.franchise_id,
          fl.location_text,
          fl.location_type,
          fl.source_field,
          fl.confidence_score,
          l.city,
          l.slug,
          l.province
         FROM franchise_locations fl
         LEFT JOIN locations l ON l.id = fl.location_id
         WHERE fl.franchise_id IN (${placeholders})
           AND COALESCE(l.city, fl.location_text) IS NOT NULL
         ORDER BY
           CASE fl.source_field WHEN 'owner_profile' THEN 0 ELSE 1 END,
           CASE fl.location_type WHEN 'head_office' THEN 0 WHEN 'origin' THEN 1 WHEN 'outlet' THEN 2 ELSE 3 END,
           COALESCE(l.city, fl.location_text) ASC`,
      )
      .bind(...chunk)
      .all();
    locationRows.push(...(result.results || []));
  }
  const byFranchise = new Map();
  for (const row of locationRows) {
    const list = byFranchise.get(row.franchise_id) || [];
    list.push({
      ...row,
      city: row.city || row.location_text || "",
      source_label: row.source_field === "owner_profile" ? "Diatur pemilik/admin" : "Data awal",
    });
    byFranchise.set(row.franchise_id, list);
  }
  return byFranchise;
}

function chunkList(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export async function getRecentOutreach(db) {
  const result = await db
    .prepare(
      `SELECT
        loe.id,
        loe.outcome,
        loe.contact_label,
        loe.contact_value,
        loe.created_at,
        f.brand_name,
        p.slug,
        u.display_name AS staff_name,
        u.primary_email AS staff_email
      FROM listing_outreach_events loe
      JOIN franchises f ON f.id = loe.franchise_id
      LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = loe.site_id
      LEFT JOIN users u ON u.id = loe.staff_user_id
      WHERE loe.site_id = ?
      ORDER BY loe.created_at DESC
      LIMIT 20`,
    )
    .bind(SITE_ID)
    .all();
  return result.results || [];
}

export async function getEditSuggestions(db, canReviewProfiles = false) {
  const [summary, pending] = await Promise.all([
    db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM listing_edit_suggestions
         WHERE site_id = ?
         GROUP BY status`,
      )
      .bind(SITE_ID)
      .all(),
    db
      .prepare(
        `SELECT
          les.id,
          les.franchise_id,
          les.site_id,
          les.status,
          les.field_name,
          les.created_at,
          les.updated_at,
          f.brand_name,
          f.updated_at AS franchise_updated_at,
          p.slug,
          p.publication_status,
          fp.updated_at AS profile_updated_at
         FROM listing_edit_suggestions les
         JOIN franchises f ON f.id = les.franchise_id
         LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = les.site_id
         LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
         WHERE les.site_id = ? AND les.status = 'pending'
          AND (les.field_name <> 'franchisor_profile' OR ? = 1)
         ORDER BY les.created_at DESC
         LIMIT 50`,
      )
      .bind(SITE_ID, canReviewProfiles ? 1 : 0)
      .all(),
  ]);

  return {
    summary: normalizeGroupedCounts(summary.results || [], "status"),
    pending: (pending.results || []).map((row) => summaryItem("edit", row, {
      public_url: row.slug ? `/peluang-usaha/${row.slug}` : "",
    })),
  };
}

export async function getLeadSummary(db, options = {}) {
  const staff = Boolean(options.staff);
  const [statusRows, recentRows] = await Promise.all([
    db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM franchise_leads
         WHERE source_site_id = ?
         GROUP BY status`,
      )
      .bind(SITE_ID)
      .all(),
    staff
      ? { results: [] }
      : db
          .prepare(
            `SELECT
              fl.id,
              fl.status,
              fl.name,
              fl.email,
              fl.whatsapp,
              fl.created_at,
              f.brand_name
             FROM franchise_leads fl
             LEFT JOIN franchises f ON f.id = fl.franchise_id
             WHERE fl.source_site_id = ?
             ORDER BY fl.created_at DESC
             LIMIT 10`,
          )
          .bind(SITE_ID)
          .all(),
  ]);

  return {
    by_status: normalizeGroupedCounts(statusRows.results || [], "status"),
    recent: staff ? [] : (recentRows.results || []),
  };
}

export async function getSystemHealth(db, env = {}) {
  const [latestMigration, recentRebuild, qualityOpen, operationSummary, recentOperations, recentAudit, webhookSummary, analyticsSummary] = await Promise.all([
    safeFirst(db, "SELECT name, applied_at FROM d1_migrations ORDER BY applied_at DESC LIMIT 1"),
    safeFirst(
      db,
      `SELECT id, status, reason, error_message, created_at, updated_at
       FROM site_rebuild_requests
       WHERE site_id = ?
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
      [SITE_ID],
    ),
    safeFirst(
      db,
      `SELECT
        COUNT(*) AS open_checks,
        MAX(last_seen_at) AS last_seen_at
       FROM franchise_quality_checks
       WHERE site_id = ? AND status = 'open'`,
      [SITE_ID],
    ),
    safeAll(
      db,
      `SELECT severity, COUNT(*) AS count
       FROM operation_events
       WHERE source_site_id = ? AND created_at >= datetime('now', '-24 hours')
       GROUP BY severity`,
      [SITE_ID],
    ),
    safeAll(
      db,
      `SELECT event_type, severity, route, message, created_at
       FROM operation_events
       WHERE source_site_id = ?
       ORDER BY created_at DESC
       LIMIT 8`,
      [SITE_ID],
    ),
    safeAll(
      db,
      `SELECT action, entity_type, entity_id, created_at
       FROM audit_events
       WHERE source_site_id = ?
       ORDER BY created_at DESC
       LIMIT 8`,
      [SITE_ID],
    ),
    safeAll(
      db,
      `SELECT event_type, severity, COUNT(*) AS count, MAX(created_at) AS latest_at
       FROM operation_events
       WHERE source_site_id = ?
         AND event_type LIKE 'clerk.webhook.%'
       GROUP BY event_type, severity
       ORDER BY latest_at DESC`,
      [SITE_ID],
    ),
    safeAll(
      db,
      `SELECT event_type, COUNT(*) AS count
       FROM franchise_product_events
       WHERE site_id = ? AND created_at >= datetime('now', '-30 days')
       GROUP BY event_type`,
      [SITE_ID],
    ),
  ]);

  return {
    d1: { ok: true, latest_migration: latestMigration || null },
    clerk: { ok: true, note: "Dashboard session verified through Clerk before D1 queries run." },
    publish: { recent_rebuild: recentRebuild || null },
    quality: qualityOpen || null,
    operations: {
      last_24h_by_severity: normalizeGroupedCounts(Array.isArray(operationSummary) ? operationSummary : [], "severity"),
      recent: Array.isArray(recentOperations) ? recentOperations : [],
      recent_audit: Array.isArray(recentAudit) ? recentAudit : [],
    },
    webhooks: Array.isArray(webhookSummary) ? webhookSummary : [],
    analytics: {
      last_30d_by_type: normalizeGroupedCounts(Array.isArray(analyticsSummary) ? analyticsSummary : [], "event_type"),
    },
    traffic_guardrails: getTrafficGuardrails(env),
  };
}

function getTrafficGuardrails(env = {}) {
  const analyticsConfigured = Boolean(
    env.CLOUDFLARE_API_TOKEN &&
      env.CLOUDFLARE_ACCOUNT_ID &&
      (env.CLOUDFLARE_PAGES_PROJECT_NAME || env.CLOUDFLARE_WORKER_SCRIPT_NAME),
  );

  return {
    plan: "Cloudflare Workers / Pages Functions Free",
    daily_limit: 100000,
    warning_threshold: 90000,
    reset_utc: "00:00",
    actual_usage: {
      configured: analyticsConfigured,
      status: analyticsConfigured ? "Cloudflare analytics credentials are present, but automatic querying is intentionally disabled." : "Actual Cloudflare usage is not connected.",
      requirements: [
        "CLOUDFLARE_API_TOKEN with read-only analytics permission",
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_PAGES_PROJECT_NAME or CLOUDFLARE_WORKER_SCRIPT_NAME",
      ],
    },
    active_controls: [
      { label: "Listing detail view events", value: "3% sample + 6-hour per-listing dedupe" },
      { label: "Listing contact events", value: "1-hour per-listing/channel dedupe" },
      { label: "Browser event budget", value: "16 public product events per browser per day" },
      { label: "Premium promo config", value: "Only loaded on Premium/Profile surfaces, 30-minute browser cache, 15-minute response cache" },
      { label: "Premium promo visibility", value: "Dashboard-configured per-day view cap, default once per visitor/device/day" },
      { label: "Premium promo events", value: "24-hour per-promo dedupe" },
      { label: "Premium page events", value: "6-hour page-view dedupe + 10-minute CTA dedupe" },
    ],
    docs: [
      "https://developers.cloudflare.com/pages/functions/pricing/",
      "https://developers.cloudflare.com/pages/functions/metrics/",
    ],
  };
}

export async function getListingSnapshot(db, franchiseId, { publicOnly = false } = {}) {
  return db
    .prepare(
      `SELECT
        f.id,
        ${EDITABLE_LISTING_SELECT_SQL},
        f.owner_user_id,
        f.slug,
        f.updated_at,
        p.slug AS public_slug,
        p.publication_status
       FROM franchises f
       LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = ?
       WHERE f.id = ?${publicOnly ? ` AND ${PUBLIC_LISTING_PREDICATE}` : ""}
       LIMIT 1`,
    )
    .bind(SITE_ID, franchiseId)
    .first();
}

export async function hasAutoApproval(db, userId) {
  const row = await db
    .prepare(
      `SELECT id
       FROM staff_auto_approval_rules
       WHERE staff_user_id = ? AND site_id = ? AND scope = 'listing_suggestions' AND is_active = 1
       LIMIT 1`,
    )
    .bind(userId, SITE_ID)
    .first();
  return Boolean(row);
}

async function safeFirst(db, sql, bindings = []) {
  try {
    const statement = db.prepare(sql);
    return await (bindings.length ? statement.bind(...bindings).first() : statement.first());
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function safeAll(db, sql, bindings = []) {
  try {
    const statement = db.prepare(sql);
    const result = await (bindings.length ? statement.bind(...bindings).all() : statement.all());
    return result.results || [];
  } catch (_error) {
    return [];
  }
}
