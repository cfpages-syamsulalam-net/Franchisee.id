import { AuthError, authErrorResponse, requireD1User, requireD1UserFast } from "./_clerk-auth.js";
import {
  handleLogOutreach,
  handleManageNotificationEmail,
  handleRefreshQualityChecks,
  handleReviewPremiumPayment,
  handleReviewClaim,
  handleReviewBrandSubmission,
  handleRequestTrademarkProof,
  handleClearTrademarkProof,
  handleReviewEditSuggestion,
  handleSuggestEdit,
  handleUpdatePaymentMethod,
  handleUpdatePremiumSettings,
  handleUpdateListingLocations,
  handleUpdateOutreachStatus,
  handleUpdatePublication,
  handleResolveListingReport,
  handleRestoreModeratedListing,
  handleListBrandProofs,
  handleWithdrawBrandProof,
  handleSuspendBrandProofPolicy,
} from "./_dashboard-actions.js";
import { handleSaveOutreachGoogleContacts } from "./_google-contacts.js";
import { getStaffGoogleContactsState, revokeStaffGoogleContactsConnection } from "./_google-contacts-oauth.js";
import {
  getDataQuality,
  getEditableListings,
  getEditSuggestions,
  getLeadSummary,
  getOverview,
  getPendingClaims,
  getPendingBrandSubmissions,
  getListingReports,
  parseReviewCursor,
  getPendingPremiumPayments,
  getPremiumOperations,
  getPublishState,
  getPublicationControls,
  getRecentOutreach,
  getSystemHealth,
  getUnclaimedOutreachQueue,
  getUnclaimedOutreachSummary,
} from "./_dashboard-queries.js";
import { purgeReplacedReceipts } from "./_receipt-assets.js";
import { NETWORK_ADMIN_DETAIL_KINDS, loadReviewDetail, parseDetailRequest } from "./_dashboard-review-detail.js";
import { DashboardActionSchema, EDITABLE_LISTING_FIELD_DEFS, SITE_ID } from "./_dashboard-schemas.js";
import { assertNetworkAdmin, isAdmin, isNetworkAdmin, jsonResponse } from "./_dashboard-utils.js";
import { getOcrProviderConfigs, handleToggleOcrProviderEnabled, handleUpdateOcrProviderConfig } from "./_ocr-provider-config.js";
import { getOcrSchedulerState, handleToggleOcrSchedulerEnabled, handleUpdateOcrSchedulerConfig } from "./_ocr-scheduler-config.js";
import { handleRetryOcrBatchRun, handleStartOcrBatchRun } from "./_ocr-batch-runs.js";
import { handleMarkOcrJobNoText, handleRetryFailedOcrJobs, handleRetryOcrJob } from "./_ocr-job-actions.js";
import { getOcrJobState, handleEnqueueOcrJobs, handleRunOcrDryRun, handleRunOcrJobs, handleSearchOcrJobs, handleSearchOcrResults } from "./_ocr-job-runner.js";
import { handleCreateOcrEnrichmentSuggestion } from "./_ocr-enrichment-review.js";
import { handleAcquireOcrRunLease, handleHeartbeatOcrRunLease, handleReleaseOcrRunLease } from "./_ocr-run-lease.js";
import { handleReconcileD1MigrationLedger } from "./_d1-maintenance.js";
import { logOperationEvent } from "./_telemetry.js";
import { grantReachesThisSite } from "./_review-guards.js";
import { OUTREACH_PIPELINE_STATUSES } from "../src/lib/outreach-pipeline.js";

export async function onRequestPut() {
  return methodNotAllowedResponse();
}

export async function onRequestPatch() {
  return methodNotAllowedResponse();
}

export async function onRequestDelete() {
  return methodNotAllowedResponse();
}

export async function onRequestGet({ request, env, waitUntil }) {
  try {
    const auth = await requireDashboardAccess(request, env, { fast: true });
    const db = env.franchise_db;
    const url = new URL(request.url);
    if (url.searchParams.has("detail_kind")) return await reviewDetailResponse(db, auth, url.searchParams);
    const brandCursorRaw = url.searchParams.get("brand_cursor");
    const exceptionCursorRaw = url.searchParams.get("exception_cursor");
    const claimCursorRaw = url.searchParams.get("claim_cursor");
    const reportCursorRaw = url.searchParams.get("report_cursor");
    const holdCursorRaw = url.searchParams.get("hold_cursor");
    if (
      (brandCursorRaw !== null && !parseReviewCursor(brandCursorRaw))
      || (exceptionCursorRaw !== null && !parseReviewCursor(exceptionCursorRaw))
      || (claimCursorRaw !== null && !parseReviewCursor(claimCursorRaw))
      || (reportCursorRaw !== null && !parseReviewCursor(reportCursorRaw))
      || (holdCursorRaw !== null && !parseReviewCursor(holdCursorRaw))
    ) {
      return jsonResponse({ success: false, error: "INVALID_REVIEW_CURSOR" }, { status: 400 });
    }
    const fallback = (value) => Promise.resolve(value).catch(() => null);
    // Review data loads independently of the other dashboard tabs: a failure in an
    // unrelated feature must not hide pending review work.
    let pendingBrandSubmissions = { summary: { pending_count: 0, oldest_pending_at: null, oldest_age_minutes: null }, pending: [], history: [], next_cursor: null, exceptions: { count: 0, items: [], next_cursor: null } };
    let pendingClaims = { summary: { pending_count: 0, oldest_pending_at: null, oldest_age_minutes: null }, pending: [], history: [], next_cursor: null };
    let reviewError = null;
    let listingReports = { summary: { pending_count: 0, oldest_pending_at: null, oldest_age_minutes: null, hold_count: 0 }, pending: [], history: [], next_cursor: null, holds: [], next_hold_cursor: null };
    let brandProofs = null;
    if (isAdmin(auth)) {
      const [brandResult, claimResult, reportResult, bpResult] = await Promise.allSettled([
        getPendingBrandSubmissions(db, { cursor: brandCursorRaw, exceptionCursor: exceptionCursorRaw }),
        getPendingClaims(db, { cursor: claimCursorRaw }),
        getListingReports(db, { cursor: reportCursorRaw, holdCursor: holdCursorRaw }),
        handleListBrandProofs(db, auth, { query: "", state: "", limit: 20, offset: 0 }).then((r) => r.json()),
      ]);
      if (brandResult.status === "fulfilled") pendingBrandSubmissions = brandResult.value;
      else reviewError = "BRAND_REVIEW_LOAD_FAILED";
      if (claimResult.status === "fulfilled") pendingClaims = claimResult.value;
      else reviewError = reviewError || "CLAIM_REVIEW_LOAD_FAILED";
      if (reportResult.status === "fulfilled") listingReports = reportResult.value;
      else reviewError = reviewError || "LISTING_REPORT_LOAD_FAILED";
      // A failed or misshapen read is shown as unavailable, never as an empty list.
      const page = bpResult.status === "fulfilled" ? bpResult.value : null;
      brandProofs = page && page.success === true && Array.isArray(page.items) && Number.isSafeInteger(page.total)
        ? { items: page.items, total: page.total, limit: page.limit, offset: page.offset }
        : { unavailable: true };
    }

     const isStaff = !isAdmin(auth);
     let overview, dataQuality, publishState, publicationControls, outreachQueue, outreachSummary, googleContacts;
     let pendingPremiumPayments = [];
     let premiumOperations = null;
     let recentOutreach = [];
     let editSuggestions = [];
     let editableListings = null;
     let leadSummary = null;
     let systemHealth = null;
     let ocrProviders = null;
     let ocrJobs = null;
     let ocrSchedulers = null;

     if (isStaff) {
        // Staff only load what the staff panel shows: counts, public listing fields,
        // permitted outreach, own connection state. Payment, admin history, private
        // edit/OCR evidence, publication controls and detailed operations queries are
        // never constructed for a staff actor.
        [overview, dataQuality, publishState, outreachQueue, outreachSummary, googleContacts, editableListings, leadSummary] = await Promise.all([
          fallback(getOverview(db)),
          fallback(getDataQuality(db, { staff: true })),
          fallback(getPublishState(db)),
          fallback(getUnclaimedOutreachQueue(db, { staff: true })),
          fallback(getUnclaimedOutreachSummary(db, { staff: true })),
          fallback(getStaffGoogleContactsState(db, auth, env)),
          fallback(getEditableListings(db, { staff: true })),
          fallback(getLeadSummary(db, { staff: true })),
        ]);
        publicationControls = null;
      } else {
        const networkAdmin = isNetworkAdmin(auth);
        // Retries failed receipt deletes without making the payment queue wait.
        if (networkAdmin) {
          const purge = purgeReplacedReceipts(db, env.FRANCHISE_ASSETS_PRIVATE).catch(() => {});
          waitUntil?.(purge);
        }
        [overview, dataQuality, publishState, publicationControls, outreachQueue, outreachSummary, googleContacts, pendingPremiumPayments, premiumOperations, recentOutreach, editSuggestions, editableListings, leadSummary, systemHealth, ocrProviders, ocrJobs, ocrSchedulers] = await Promise.all([
          fallback(getOverview(db)),
          fallback(getDataQuality(db)),
          fallback(getPublishState(db)),
          fallback(getPublicationControls(db)),
          fallback(getUnclaimedOutreachQueue(db)),
          fallback(getUnclaimedOutreachSummary(db)),
          fallback(getStaffGoogleContactsState(db, auth, env)),
          fallback(networkAdmin ? getPendingPremiumPayments(db) : null),
          fallback(networkAdmin ? getPremiumOperations(db) : null),
          fallback(getRecentOutreach(db)),
          fallback(getEditSuggestions(db, isAdmin(auth))),
          fallback(getEditableListings(db, { staff: isStaff })),
          fallback(getLeadSummary(db)),
          fallback(getSystemHealth(db, env)),
          fallback(getOcrProviderConfigs(db, auth)),
          fallback(getOcrJobState(db, auth, env)),
          fallback(getOcrSchedulerState(db, auth, env)),
        ]);
      }

    return jsonResponse({
      success: true,
      site: {
        id: SITE_ID,
        domain: "franchisee.id",
        scope: "site",
      },
      user: {
        id: auth.id,
        email: auth.primary_email,
        name: auth.display_name,
        roles: auth.roles.map((role) => role.role),
      },
      overview,
      data_quality: dataQuality,
      publish_state: publishState,
      publication_controls: publicationControls,
      outreach_queue: outreachQueue,
      outreach_summary: outreachSummary,
      outreach_pipeline: OUTREACH_PIPELINE_STATUSES,
      google_contacts: googleContacts,
      review_ready: !reviewError,
      review_error: reviewError,
      pending_claims: pendingClaims,
      pending_brand_submissions: pendingBrandSubmissions,
      listing_reports: isAdmin(auth) ? listingReports : null,
      brand_proofs: isAdmin(auth) ? brandProofs : null,
      // null means the read failed; an empty list means there is nothing to review.
      pending_premium_payments: !isStaff && isNetworkAdmin(auth) ? pendingPremiumPayments : [],
      premium_operations: premiumOperations,
      recent_outreach: recentOutreach,
      edit_suggestions: editSuggestions,
      editable_listings: editableListings,
      editable_fields: EDITABLE_LISTING_FIELD_DEFS,
      lead_summary: leadSummary,
      system_health: systemHealth,
      ocr_providers: ocrProviders,
      ocr_jobs: ocrJobs,
      ocr_schedulers: ocrSchedulers,
      generated_at: new Date().toISOString(),
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    await logOperationEvent(env.franchise_db, {
      eventType: "api.dashboard.get.failed",
      severity: "error",
      route: "/dashboard-data",
      message: "DASHBOARD_GET_FAILED",
    });
    return jsonResponse({ success: false, error: "DASHBOARD_ERROR", message: "Dashboard tidak bisa dimuat. Coba lagi." }, { status: 500 });
  }
}

// One selected review record. The grant is read from the database for this request, never from the list.
async function reviewDetailResponse(db, auth, params) {
  const detailRequest = parseDetailRequest(params);
  if (!detailRequest) return jsonResponse({ success: false, error: "INVALID_DETAIL_REQUEST" }, { status: 400 });
  const allowed = NETWORK_ADMIN_DETAIL_KINDS.includes(detailRequest.kind) ? isNetworkAdmin(auth) : isAdmin(auth);
  if (!allowed) {
    return jsonResponse({ success: false, error: "DETAIL_DENIED", message: "Akun Anda tidak boleh membuka detail ini." }, { status: 403 });
  }
  const result = await loadReviewDetail(db, detailRequest);
  if (result.state === "unavailable") {
    return jsonResponse({ success: false, error: "DETAIL_UNAVAILABLE", message: "Data ini sudah tidak tersedia. Muat ulang dashboard." }, { status: 404 });
  }
  if (result.state === "changed") {
    return jsonResponse({ success: false, error: "DETAIL_CHANGED", message: "Data berubah sejak daftar dimuat. Muat ulang dashboard." }, { status: 409 });
  }
  return jsonResponse({ success: true, detail: result.detail });
}

export async function onRequestPost({ request, env }) {
  try {
    const auth = await requireDashboardAccess(request, env);
    const parsed = DashboardActionSchema.safeParse(await request.json());
    if (!parsed.success) {
      return jsonResponse(
        { success: false, error: "INVALID_DASHBOARD_ACTION", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const data = parsed.data;
    if (data.action === "log_outreach") return handleLogOutreach(env.franchise_db, auth, data);
    if (data.action === "save_outreach_google_contacts") return handleSaveOutreachGoogleContacts(env.franchise_db, auth, data, env);
    if (data.action === "disconnect_google_contacts") return revokeStaffGoogleContactsConnection(env.franchise_db, auth);
    if (data.action === "reconcile_d1_migration_ledger") return handleReconcileD1MigrationLedger(env.franchise_db, auth);
    if (data.action === "update_outreach_status") return handleUpdateOutreachStatus(env.franchise_db, auth, data);
    if (data.action === "suggest_edit") return handleSuggestEdit(env.franchise_db, auth, data);
    if (data.action === "review_edit_suggestion") return handleReviewEditSuggestion(env.franchise_db, auth, data);
    if (data.action === "review_claim") return handleReviewClaim(env.franchise_db, auth, data);
    if (data.action === "review_brand_submission") return handleReviewBrandSubmission(env.franchise_db, auth, data);
    if (data.action === "request_trademark_proof") return handleRequestTrademarkProof(env.franchise_db, auth, data);
    if (data.action === "clear_trademark_proof") return handleClearTrademarkProof(env.franchise_db, auth, data);
    if (data.action === "review_premium_payment") { assertNetworkAdmin(auth); return handleReviewPremiumPayment(env.franchise_db, auth, data, env); }
    if (data.action === "update_payment_method") { assertNetworkAdmin(auth); return handleUpdatePaymentMethod(env.franchise_db, auth, data); }
    if (data.action === "manage_notification_email") { assertNetworkAdmin(auth); return handleManageNotificationEmail(env.franchise_db, auth, data); }
    if (data.action === "update_premium_settings") { assertNetworkAdmin(auth); return handleUpdatePremiumSettings(env.franchise_db, auth, data); }
    if (data.action === "refresh_quality_checks") return handleRefreshQualityChecks(env.franchise_db, auth);
    if (data.action === "update_publication") return handleUpdatePublication(env.franchise_db, auth, data);
    if (data.action === "resolve_listing_report") return handleResolveListingReport(env.franchise_db, auth, data);
    if (data.action === "restore_moderated_listing") return handleRestoreModeratedListing(env.franchise_db, auth, data);
    // Awaited here so that a refused grant reaches the 403 answer below.
    if (data.action === "list_brand_proofs") return await handleListBrandProofs(env.franchise_db, auth, data);
    if (data.action === "withdraw_brand_proof") return await handleWithdrawBrandProof(env.franchise_db, auth, data);
    if (data.action === "suspend_brand_proof_policy") return await handleSuspendBrandProofPolicy(env.franchise_db, auth, data);
    if (data.action === "update_listing_locations") return handleUpdateListingLocations(env.franchise_db, auth, data);
    if (data.action === "update_ocr_provider_config") return handleUpdateOcrProviderConfig(env.franchise_db, auth, data, env);
    if (data.action === "toggle_ocr_provider_enabled") return handleToggleOcrProviderEnabled(env.franchise_db, auth, data, env);
    if (data.action === "enqueue_ocr_jobs") return handleEnqueueOcrJobs(env.franchise_db, auth, data);
    if (data.action === "run_ocr_dry_run") return handleRunOcrDryRun(env.franchise_db, auth, data, env);
    if (data.action === "acquire_ocr_run_lease") return handleAcquireOcrRunLease(env.franchise_db, auth, data);
    if (data.action === "heartbeat_ocr_run_lease") return handleHeartbeatOcrRunLease(env.franchise_db, auth, data);
    if (data.action === "release_ocr_run_lease") return handleReleaseOcrRunLease(env.franchise_db, auth, data);
    if (data.action === "run_ocr_jobs") return handleRunOcrJobs(env.franchise_db, auth, data, env);
    if (data.action === "retry_ocr_job") return handleRetryOcrJob(env.franchise_db, auth, data, env);
    if (data.action === "mark_ocr_job_no_text") return handleMarkOcrJobNoText(env.franchise_db, auth, data);
    if (data.action === "retry_failed_ocr_jobs") return handleRetryFailedOcrJobs(env.franchise_db, auth, data);
    if (data.action === "update_ocr_scheduler_config") return handleUpdateOcrSchedulerConfig(env.franchise_db, auth, data, env);
    if (data.action === "toggle_ocr_scheduler_enabled") return handleToggleOcrSchedulerEnabled(env.franchise_db, auth, data);
    if (data.action === "start_ocr_batch_run") return handleStartOcrBatchRun(env.franchise_db, auth, data, env);
    if (data.action === "retry_ocr_batch_run") return handleRetryOcrBatchRun(env.franchise_db, auth, data, env);
    if (data.action === "search_ocr_results") return handleSearchOcrResults(env.franchise_db, auth, data);
    if (data.action === "search_ocr_jobs") return handleSearchOcrJobs(env.franchise_db, auth, data);
    if (data.action === "create_ocr_enrichment_suggestion") return handleCreateOcrEnrichmentSuggestion(env.franchise_db, auth, data);

    return jsonResponse({ success: false, error: "UNKNOWN_DASHBOARD_ACTION" }, { status: 400 });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    await logOperationEvent(env.franchise_db, {
      eventType: "api.dashboard.post.failed",
      severity: "error",
      route: "/dashboard-data",
      message: "DASHBOARD_ACTION_FAILED",
    });
    return jsonResponse({ success: false, error: "DASHBOARD_ACTION_FAILED", message: "Aksi dashboard gagal diproses. Coba lagi." }, { status: 500 });
  }
}

/**
 * Keep only role grants that actually reach this dashboard's site or network.
 *
 * Absent, malformed and sibling-only grants are dropped. Network grants require
 * network scope; site grants require the matching scope id with no contradictory
 * site id. Role name alone is never enough — scope decides whether the grant is
 * effective here.
 */
export function effectiveDashboardRoles(roles) {
  return (roles || []).filter((role) => (role?.role === "admin" || role?.role === "staff") && grantReachesThisSite(role));
}

async function requireDashboardAccess(request, env, options = {}) {
  if (!env.franchise_db) {
    throw new Error("Cloudflare D1 binding `franchise_db` is required for dashboard data.");
  }
  const user = options.fast
    ? await requireD1UserFast(request, env, env.franchise_db, { requiredRole: "staff" })
    : await requireD1User(request, env, env.franchise_db, { requiredRole: "staff" });
  const effectiveRoles = effectiveDashboardRoles(user.roles);
  if (effectiveRoles.length === 0) {
    throw new AuthError("Akun Anda tidak memiliki izin dashboard yang valid.", 403, "DASHBOARD_ACCESS_DENIED");
  }
  return { ...user, roles: effectiveRoles };
}

function methodNotAllowedResponse() {
  return jsonResponse(
    {
      success: false,
      error: "METHOD_NOT_ALLOWED",
      message: "Permintaan dashboard tidak dikenali. Muat ulang halaman lalu coba lagi.",
    },
    { status: 405, headers: { Allow: "GET, POST" } }
  );
}
