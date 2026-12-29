(function () {
  if (!window.FranchiseFetch || typeof window.FranchiseFetch.readJson !== "function") {
    throw new Error("FranchiseFetch belum dimuat.");
  }
  var statusEl = document.querySelector("[data-dashboard-status]");
  var userEl = document.querySelector("[data-dashboard-user]");
  var mainEl = document.querySelector("[data-dashboard-protected]");
  var loginEl = document.querySelector("[data-dashboard-login]");
  var loadingEl = document.querySelector("[data-dashboard-loading]");
  var authDebugSummary = document.querySelector("[data-auth-debug-summary]");
  var authDebugOutput = document.querySelector("[data-auth-debug-output]");
  var authDebugRefresh = document.querySelector("[data-auth-debug-refresh]");
  var authDebugCopy = document.querySelector("[data-auth-debug-copy]");
  var dashboardTabs = Array.from(document.querySelectorAll("[data-dashboard-tab]"));
  var dashboardPanels = Array.from(document.querySelectorAll("[data-dashboard-panel]"));
  var premiumFunnel = document.querySelector("[data-premium-funnel]");
  var premiumNotifications = document.querySelector("[data-premium-notifications]");
  var premiumReports = document.querySelector("[data-premium-reports]");
  var premiumExpiring = document.querySelector("[data-premium-expiring]");
  var premiumEmailQueue = document.querySelector("[data-premium-email-queue]");
  var paymentMethodForm = document.querySelector("[data-payment-method-form]");
  var premiumSettingsForm = document.querySelector("[data-premium-settings-form]");
  var ocrClient = window.FranchiseDashboardOcr;
  var DASHBOARD_CACHE_KEY = "franchise_dashboard_state_v1";
  var DASHBOARD_CACHE_TTL_MS = 90 * 1000;
var dashboardState = null;
var currentUserIsAdmin = false;
var dashboardGeneration = 0;
// The sign-in whose data is on screen. Nothing is merged, rendered or downloaded for any other.
var dashboardOwner = null;
  var DASHBOARD_READ_TIMEOUT_MS = 15000;
  var PROOF_ACTIONS = ["withdraw_brand_proof", "suspend_brand_proof_policy"];
  var dashboardUtils = window.FranchiseDashboardUtils;
  var escapeHtml = dashboardUtils.escapeHtml;
  var DASHBOARD_DEEP_LINK_TABS = {
    "dashboard-setup-guide": "integration",
    "google-contacts-setup": "integration",
    "ocr-provider-setup": "integration",
    "ocr-scheduler-setup": "integration",
    "email-delivery-setup": "integration",
    "publish-automation-setup": "integration"
  };
  var DASHBOARD_TAB_ALIASES = {
    operations: "system",
    kanban: "pipeline"
  };
  var dashboardOperations = window.FranchiseDashboardOperations.createOperations({
    outreachWorklist: document.querySelector("[data-outreach-worklist]"),
    outreachBoard: document.querySelector("[data-outreach-board]"),
    outreachStageSummary: document.querySelector("[data-outreach-stage-summary]"),
    outreachCount: document.querySelector("[data-outreach-count]"),
    outreachTabBadge: document.querySelector("[data-outreach-tab-badge]"),
    outreachActions: document.querySelector("[data-outreach-actions]"),
    googleContactsNotice: document.querySelector("[data-google-contacts-notice]"),
    premiumPaymentRows: document.querySelector("[data-premium-payment-rows]"),
    publishState: document.querySelector("[data-publish-state]"),
    publicationRows: document.querySelector("[data-publication-rows]"),
    publicationCount: document.querySelector("[data-publication-count]"),
    leadSummary: document.querySelector("[data-lead-summary]"),
    systemHealth: document.querySelector("[data-system-health]"),
    trafficGuardrails: document.querySelector("[data-traffic-guardrails]"),
    reconcileMigrationsButton: document.querySelector("[data-reconcile-d1-migrations]"),
    isAdmin: function () { return currentUserIsAdmin; },
    postDashboardAction: postDashboardAction,
    reloadDashboard: reloadDashboard,
    loadDetail: loadDetail,
    captureSignIn: captureSignIn,
    setStatus: setStatus
  });
  var premiumOperations = window.FranchiseDashboardPremium.createOperations({
    premiumFunnel: premiumFunnel,
    premiumNotifications: premiumNotifications,
    premiumReports: premiumReports,
    premiumExpiring: premiumExpiring,
    premiumEmailQueue: premiumEmailQueue,
    paymentMethodForm: paymentMethodForm,
    premiumSettingsForm: premiumSettingsForm,
    isAdmin: function () { return currentUserIsAdmin; },
    loadDetail: loadDetail,
    captureSignIn: captureSignIn,
    postDashboardAction: postDashboardAction,
    reloadDashboard: reloadDashboard,
    setStatus: setStatus
  });
  var reviewOperations = window.FranchiseDashboardReview.createOperations({
    qualityRows: document.querySelector("[data-quality-rows]"),
    refreshQualityButton: document.querySelector("[data-refresh-quality]"),
    claimRows: document.querySelector("[data-claim-rows]"),
    brandSubmissionRows: document.querySelector("[data-brand-submission-rows]"),
    listingReportRows: document.querySelector("[data-listing-report-rows]"),
    listingReportCount: document.querySelector("[data-listing-report-count]"),
    listingHoldRows: document.querySelector("[data-listing-hold-rows]"),
    listingHoldCount: document.querySelector("[data-listing-hold-count]"),
    brandProofSection: document.querySelector("#dash-brand-proofs"),
    brandProofRows: document.querySelector("[data-brand-proof-rows]"),
    brandProofSearch: document.querySelector("[data-bp-search]"),
    brandProofStateFilter: document.querySelector("[data-bp-state-filter]"),
    brandProofSearchBtn: document.querySelector("[data-bp-search-btn]"),
    brandProofReasonSelect: document.querySelector("[data-bp-reason-select]"),
    brandProofPrev: document.querySelector("[data-bp-prev]"),
    brandProofNext: document.querySelector("[data-bp-next]"),
    brandProofPageInfo: document.querySelector("[data-bp-page-info]"),
    editRows: document.querySelector("[data-edit-rows]"),
    ocrReviewRows: document.querySelector("[data-ocr-review-rows]"),
    editCount: document.querySelector("[data-edit-count]"),
    ocrReviewCount: document.querySelector("[data-ocr-review-count]"),
    editForm: document.querySelector("[data-edit-form]"),
    editPanelTitle: document.querySelector("[data-edit-panel-title]"),
    editPanelCopy: document.querySelector("[data-edit-panel-copy]"),
    listingSelect: document.querySelector("[data-listing-select]"),
    editReason: document.querySelector("[data-edit-reason]"),
    editFieldList: document.querySelector("[data-edit-field-list]"),
    addEditFieldButton: document.querySelector("[data-add-edit-field]"),
    editSubmitButton: document.querySelector("[data-edit-submit]"),
    editHelp: document.querySelector("[data-edit-help]"),
    locationForm: document.querySelector("[data-location-form]"),
    locationListingSelect: document.querySelector("[data-location-listing-select]"),
    locationText: document.querySelector("[data-location-text]"),
    locationSubmit: document.querySelector("[data-location-submit]"),
    locationCurrent: document.querySelector("[data-location-current]"),
    locationHelp: document.querySelector("[data-location-help]"),
    getDashboardState: function () { return dashboardState; },
    isAdmin: function () { return currentUserIsAdmin; },
    postDashboardAction: postDashboardAction,
    reloadDashboard: reloadDashboard,
    loadMoreBrands: loadMoreBrands,
    loadMoreExceptions: loadMoreExceptions,
    loadMoreClaims: loadMoreClaims,
    loadMoreReports: loadMoreReports,
    loadMoreHolds: loadMoreHolds,
    loadDetail: loadDetail,
    captureSignIn: captureSignIn,
    setStatus: setStatus
  });
  var ocrOperations = ocrClient.createOperations({
    subtabs: Array.from(document.querySelectorAll("[data-ocr-subtab]")),
    subpanels: Array.from(document.querySelectorAll("[data-ocr-subpanel]")),
    providerList: document.querySelector("[data-ocr-provider-list]"),
    jobStatus: document.querySelector("[data-ocr-job-status]"),
    jobLimitSelect: document.querySelector("[data-ocr-job-limit]"),
    jobRows: document.querySelector("[data-ocr-job-rows]"),
    resultRows: document.querySelector("[data-ocr-result-rows]"),
    ocrReviewRows: document.querySelector("[data-ocr-review-rows]"),
    resultFilterForm: document.querySelector("[data-ocr-result-filter-form]"),
    resultFilterStatus: document.querySelector("[data-ocr-result-filter-status]"),
    resultFranchiseLimitSelect: document.querySelector("[data-ocr-result-franchise-limit]"),
    resultLoadMoreButton: document.querySelector("[data-ocr-result-load-more]"),
    resultResetButton: document.querySelector("[data-ocr-result-reset]"),
    dryRunButton: document.querySelector("[data-ocr-dry-run]"),
    enqueueButton: document.querySelector("[data-ocr-enqueue]"),
    runButton: document.querySelector("[data-ocr-run]"),
    retryFailedButton: document.querySelector("[data-ocr-retry-failed]"),
    batchRows: document.querySelector("[data-ocr-batch-rows]"),
    providerSelect: document.querySelector("[data-ocr-provider-select]"),
    form: document.querySelector("[data-ocr-config-form]"),
    status: document.querySelector("[data-ocr-config-status]"),
    schedulerSelect: document.querySelector("[data-ocr-scheduler-select]"),
    schedulerForm: document.querySelector("[data-ocr-scheduler-form]"),
    schedulerStatus: document.querySelector("[data-ocr-scheduler-status]"),
    isAdmin: function () { return currentUserIsAdmin; },
    postDashboardAction: postDashboardAction,
    reloadDashboard: reloadDashboard,
    setStatus: setStatus
  });

  window.FRANCHISE_AUTH_DEBUG = true;
  bindDashboardTabs();
  bindDashboardDeepLinks();
  if (authDebugRefresh) {
    authDebugRefresh.addEventListener("click", function () {
      renderAuthDebug("manual_refresh");
    });
  }
  if (authDebugCopy) {
    authDebugCopy.addEventListener("click", copyAuthDebug);
  }
  reviewOperations.bind();
  ocrOperations.bind();
  if (paymentMethodForm) {
    paymentMethodForm.addEventListener("submit", premiumOperations.submitPaymentMethod);
  }
  if (premiumSettingsForm) {
    premiumSettingsForm.addEventListener("submit", premiumOperations.submitPremiumSettings);
  }
  activateDashboardTab(initialDashboardTab(), false);
  window.FranchiseDashboardAccount.configure({ clearCache: clearDashboardCache, setStatus: setStatus });
  boot();

  function bindDashboardTabs() {
    dashboardTabs.forEach(function (tab, index) {
      tab.addEventListener("click", function () {
        activateDashboardTab(tab.getAttribute("data-dashboard-tab"), true);
      });
      tab.addEventListener("keydown", function (event) {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        var nextIndex = index;
        if (event.key === "ArrowRight") nextIndex = (index + 1) % dashboardTabs.length;
        if (event.key === "ArrowLeft") nextIndex = (index - 1 + dashboardTabs.length) % dashboardTabs.length;
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = dashboardTabs.length - 1;
        dashboardTabs[nextIndex].focus();
        activateDashboardTab(dashboardTabs[nextIndex].getAttribute("data-dashboard-tab"), true);
      });
    });
  }

  function initialDashboardTab() {
    var hash = (window.location.hash || "").replace(/^#/, "");
    if (dashboardTabs.some(function (tab) {
      return tab.getAttribute("data-dashboard-tab") === hash;
    })) return hash;
    if (DASHBOARD_TAB_ALIASES[hash]) return DASHBOARD_TAB_ALIASES[hash];
    return DASHBOARD_DEEP_LINK_TABS[hash] || "outreach";
  }

  function activateDashboardTab(name, updateHash) {
    if (!name) name = "outreach";
    if (DASHBOARD_TAB_ALIASES[name]) name = DASHBOARD_TAB_ALIASES[name];
    dashboardTabs.forEach(function (tab) {
      var active = tab.getAttribute("data-dashboard-tab") === name;
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
    });
    dashboardPanels.forEach(function (panel) {
      panel.hidden = panel.getAttribute("data-dashboard-panel") !== name;
    });
    if (updateHash && window.history && window.history.replaceState) {
      window.history.replaceState(window.history.state, document.title, "#" + name);
    }
  }

  function bindDashboardDeepLinks() {
    document.addEventListener("click", function (event) {
      var link = event.target.closest && event.target.closest("a[href]");
      if (!link) return;
      var url;
      try {
        url = new URL(link.getAttribute("href"), window.location.href);
      } catch (_error) {
        return;
      }
      if (url.origin !== window.location.origin || url.pathname.replace(/\/+$/, "") !== window.location.pathname.replace(/\/+$/, "")) return;
      var targetId = (url.hash || "").replace(/^#/, "");
      if (!DASHBOARD_DEEP_LINK_TABS[targetId]) return;
      event.preventDefault();
      if (window.history && window.history.pushState) {
        window.history.pushState(window.history.state, document.title, url.pathname + url.search + url.hash);
      } else {
        window.location.hash = targetId;
      }
      activateDashboardDeepLink(targetId);
    });

    window.addEventListener("hashchange", function () {
      var targetId = (window.location.hash || "").replace(/^#/, "");
      if (dashboardTabs.some(function (tab) { return tab.getAttribute("data-dashboard-tab") === targetId; })) {
        activateDashboardTab(targetId, false);
        return;
      }
      activateDashboardDeepLink(targetId);
    });
  }

  function activateDashboardDeepLink(targetId) {
    var tabName = DASHBOARD_DEEP_LINK_TABS[targetId];
    if (!tabName) return;
    activateDashboardTab(tabName, false);
    scrollDashboardDeepLink(targetId);
  }

  function scrollDashboardDeepLink(targetId) {
    window.setTimeout(function () {
      var target = document.getElementById(targetId);
      if (!target) return;
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      target.scrollIntoView({ block: "start", behavior: "smooth" });
      target.focus({ preventScroll: true });
    }, 0);
  }

  function captureAuth() {
    var clerk = window.FranchiseAuth && window.FranchiseAuth.clerk;
    var session = clerk && clerk.session;
    return {
      generation: dashboardGeneration,
      user: (clerk && clerk.user && clerk.user.id) || null,
      session: (session && session.id) || null,
      active: Boolean(session && session.status === "active")
    };
  }

  function sameSignIn(ticket, other) {
    return Boolean(ticket && other && ticket.active && other.active && ticket.user && ticket.session
      && ticket.user === other.user && ticket.session === other.session);
  }

  function ticketCurrent(ticket) {
    var now = captureAuth();
    return ticket.generation === now.generation && sameSignIn(ticket, now);
  }

  // For panels that make their own request: returns a check to run again after every await.
  function captureSignIn() {
    var ticket = captureAuth();
    var rendered = sameSignIn(ticket, dashboardOwner);
    if (!rendered) endDashboardSession("Sesi login berubah. Data dashboard ditutup.");
    return function () {
      if (rendered && ticketCurrent(ticket)) return true;
      discardStale(ticket);
      return false;
    };
  }

  // A late answer for an older load is dropped. If the sign-in itself changed, what is on screen goes too.
  function discardStale(ticket) {
    if (ticket.generation === dashboardGeneration && !sameSignIn(ticket, captureAuth())) {
      endDashboardSession("Sesi login berubah. Data dashboard ditutup.");
    }
    return null;
  }

  function endDashboardSession(message) {
    var hadData = dashboardState !== null;
    clearDashboardCache();
    invalidateDashboardState();
    showLoginPanel(message, true);
    // The panels were emptied with their data; a fresh page rebuilds them for whoever is signed in now.
    if (hadData && window.location && typeof window.location.reload === "function") window.location.reload();
  }

  function watchSignIn() {
    var clerk = window.FranchiseAuth && window.FranchiseAuth.clerk;
    if (!clerk || typeof clerk.addListener !== "function") return;
    clerk.addListener(function () {
      if (dashboardState && !sameSignIn(dashboardOwner, captureAuth())) {
        endDashboardSession("Sesi login berubah. Data dashboard ditutup.");
      }
    });
  }

  async function boot() {
    var ticket = null;
    try {
      if (!window.FranchiseAuth) throw new Error("Auth runtime belum tersedia.");
      showLoadingPanel("Memeriksa sesi admin/staff...");
      clearDashboardCache();
      renderAuthDebug("boot:start");
      await window.FranchiseAuth.init();
      window.FranchiseDashboardAccount.setSession(Boolean(window.FranchiseAuth.clerk?.session));
      renderAuthDebug("boot:after_init");
      // Capture session, user and generation before anything is awaited for this load.
      dashboardGeneration += 1;
      ticket = captureAuth();
      // Cached roles cannot authorize access during a database outage.
      var headers = await window.FranchiseAuth.getAuthHeaders({ skipPendingRoleSync: true });
      renderAuthDebug("boot:after_headers", { hasAuthorization: Boolean(headers.Authorization) });
      if (!headers.Authorization) {
        clearDashboardCache();
        invalidateDashboardState();
        showLoginPanel(window.FranchiseAuth.clerk?.session ? "Sesi login tidak dapat dipakai. Gunakan Ganti akun di atas untuk masuk lagi." : "Login dengan akun admin/staff untuk membuka dashboard.", false);
        return;
      }
      if (!ticketCurrent(ticket)) return discardStale(ticket);

      var response = await fetch("/dashboard-data", { headers: headers, cache: "no-store" });
      renderAuthDebug("dashboard_data:response", { status: response.status, ok: response.ok });
      if (!ticketCurrent(ticket)) return discardStale(ticket);

      if (response.status === 401) {
        clearDashboardCache();
        invalidateDashboardState();
        showLoginPanel("Sesi login kedaluwarsa. Gunakan Ganti akun di atas untuk masuk lagi.", true);
        return;
      }
      var data = await readDashboardJson(response, "Dashboard gagal dimuat.");
      if (!ticketCurrent(ticket)) return discardStale(ticket);
      if (!response.ok || !data.success) throw dashboardLoadError(response, data, "Dashboard gagal dimuat.");

      dashboardOwner = ticket;
      renderDashboard(data, { generation: ticket.generation });
      watchSignIn();
    } catch (error) {
      // A failure that belongs to an earlier sign-in says nothing about the current one.
      if (ticket && !ticketCurrent(ticket)) return discardStale(ticket);
      clearDashboardCache();
      invalidateDashboardState();
      if (mainEl) mainEl.setAttribute("data-dashboard-protected", "locked");
      if (window.FranchiseAuth?.clerk?.session) {
        window.FranchiseDashboardAccount.setSession(true);
        if (loadingEl) loadingEl.hidden = true;
        if (loginEl) loginEl.hidden = true;
        userEl.textContent = "Anda sudah login. Akses dashboard belum dapat diperiksa.";
        setStatus('Data dashboard belum tersedia. Sesi login Anda tetap aktif. <button type="button" data-dashboard-retry>Coba lagi</button> atau gunakan Ganti akun di atas.', true);
        statusEl.querySelector("[data-dashboard-retry]").addEventListener("click", boot);
        return;
      }
      window.FranchiseDashboardAccount.setSession(false);
      if (loadingEl) loadingEl.hidden = true;
      if (loginEl) loginEl.hidden = false;
      mountDeferredLogin();
      if (userEl.textContent === "Memuat sesi...") userEl.textContent = "Akses belum diizinkan";
      setStatus(error.message, true);
      renderAuthDebug("boot:error", { message: error.message || String(error) });
    }
  }

  function renderDashboard(data, options) {
    options = options || {};
    // Discard late results if a newer load is in progress.
    if (options.generation !== undefined && options.generation !== dashboardGeneration) return;
    dashboardState = data;
    dashboardState.review_details = {};
    currentUserIsAdmin = (data.user.roles || []).indexOf("admin") >= 0;
    if (mainEl) mainEl.setAttribute("data-dashboard-protected", "ready");
    if (loadingEl) loadingEl.hidden = true;
    if (loginEl) loginEl.hidden = true;
    setStatus(options.cached ? "Dashboard dibuka dari cache sesi. Data sedang diperbarui..." : "Dashboard aktif untuk site franchisee.id.", false);
    renderAuthDebug(options.cached ? "dashboard:cache_ready" : "dashboard:ready", { roles: data.user.roles || [], cached: Boolean(options.cached) });
    userEl.textContent = (data.user.name || data.user.email || "Admin/staff") + " - " + data.user.roles.join(", ");
    var overview = data.overview || {};
    var publishState = data.publish_state || {};
    var publishStatuses = publishState.requests_by_status || {};
    setMetric("total_listings", overview.total_listings);
    setMetric("unclaimed_listings", overview.unclaimed_listings);
    setMetric("verified_listings", Number(overview.verified_listings || 0) + Number(overview.premium_listings || 0));
    setMetric("pending_publish", Number(publishStatuses.pending || 0) + Number(publishStatuses.failed_retryable || 0));
    var brandReviewSummary = (data.pending_brand_submissions && data.pending_brand_submissions.summary) || {};
    setMetric("pending_brand_review", brandReviewSummary.pending_count || 0);
    try { dashboardOperations.render(data); } catch (error) { setStatus((error && error.message) || "Panel operasional gagal dimuat.", true); }
    try { reviewOperations.render(data); } catch (error) { setStatus((error && error.message) || "Panel review gagal dimuat.", true); }
    if (data.review_error) setStatus("Sebagian data review belum bisa dimuat. Gunakan tombol muat ulang untuk mencoba lagi.", true);
    try { premiumOperations.render(data.premium_operations || {}, data.review_details); } catch (_error) { /* independent optional tab */ }
    try { ocrOperations.render(data.ocr_providers || {}, data.ocr_jobs || {}, data.ocr_schedulers || {}); } catch (_error) { /* independent optional tab */ }
    if (window.FranchiseTooltip && typeof window.FranchiseTooltip.refresh === "function") {
      window.FranchiseTooltip.refresh();
    }
    activateDashboardDeepLink((window.location.hash || "").replace(/^#/, ""));
    consumeGoogleContactsCallbackStatus();
  }

  // One path for every read: the sign-in on screen must be the one that asked, before and after every await.
  async function dashboardRead(url, fallbackMessage) {
    var ticket = captureAuth();
    if (!sameSignIn(ticket, dashboardOwner)) {
      endDashboardSession("Sesi login berubah. Data dashboard ditutup.");
      return null;
    }
    // One time limit over sign-in headers, request and body. After it ends nothing from this read is used.
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = null;
    var expiry = new Promise(function (_resolve, reject) {
      timer = window.setTimeout(function () {
        if (controller) controller.abort();
        reject(new Error("Dashboard tidak merespons. Coba lagi."));
      }, DASHBOARD_READ_TIMEOUT_MS);
    });
    function within(step) { return Promise.race([step, expiry]); }
    try {
      var headers = await within(window.FranchiseAuth.getAuthHeaders());
      if (!ticketCurrent(ticket)) return discardStale(ticket);
      var response = await within(fetch(url, { headers: headers, cache: "no-store", signal: controller ? controller.signal : undefined }));
      if (!ticketCurrent(ticket)) return discardStale(ticket);
      var data = await within(readDashboardJson(response, fallbackMessage));
      if (!ticketCurrent(ticket)) return discardStale(ticket);
      if (response.status === 401 || response.status === 403) {
        endDashboardSession(dashboardErrorMessage(response, data, fallbackMessage));
        return null;
      }
      if (!response.ok || !data.success) throw dashboardLoadError(response, data, fallbackMessage);
      return data;
    } catch (error) {
      if (!ticketCurrent(ticket)) return discardStale(ticket);
      throw error;
    } finally {
      window.clearTimeout(timer);
    }
  }

  function renderRecord(kind, id, version) {
    if (kind === "payment") dashboardOperations.renderPayments(dashboardState);
    else if (kind === "email") premiumOperations.renderEmails(dashboardState.premium_operations || {}, dashboardState.review_details, dashboardState.stale_details);
    else reviewOperations.renderDetail(kind, id, version);
  }

  async function loadDetail(kind, id, version) {
    var generation = dashboardGeneration;
    try {
      var data = await dashboardRead("/dashboard-data?detail_kind=" + encodeURIComponent(kind) + "&detail_id=" + encodeURIComponent(id) + "&detail_version=" + encodeURIComponent(version), "Detail gagal dimuat.");
      if (!data || !dashboardState) return;
      dashboardState.review_details[kind + ":" + id] = data.detail;
      renderRecord(kind, id, version);
    } catch (error) {
      // A failure for another sign-in or an older page never gets here or changes nothing.
      if (generation !== dashboardGeneration || !dashboardState) return;
      // Gone or changed since it was listed: only that record is marked. A reload would drop everything typed.
      if (error.dashboardStatus === 404 || error.dashboardStatus === 409) {
        delete dashboardState.review_details[kind + ":" + id];
        dashboardState.stale_details = dashboardState.stale_details || {};
        dashboardState.stale_details[kind + ":" + id] = { version: String(version || ""), gone: error.dashboardStatus === 404 };
        renderRecord(kind, id, version);
      }
      statusEl.textContent = error.message;
      statusEl.classList.toggle("dash-error", true);
    }
  }

  async function loadMoreBrands(cursor) {
    if (!cursor) return;
    var data = await dashboardRead("/dashboard-data?brand_cursor=" + encodeURIComponent(cursor), "Halaman review brand gagal dimuat.");
    if (data && dashboardState) {
      var current = dashboardState.pending_brand_submissions || {};
      var next = data.pending_brand_submissions || {};
      dashboardState.pending_brand_submissions = {
        summary: next.summary || current.summary,
        pending: (current.pending || []).concat(next.pending || []),
        history: next.history || current.history || [],
        next_cursor: next.next_cursor || null,
        exceptions: current.exceptions || next.exceptions || { count: 0, items: [], next_cursor: null }
      };
      reviewOperations.render(dashboardState);
    }
  }

  async function loadMoreExceptions(cursor) {
    if (!cursor) return;
    var data = await dashboardRead("/dashboard-data?exception_cursor=" + encodeURIComponent(cursor), "Halaman pengecualian gagal dimuat.");
    if (data && dashboardState) {
      var current = dashboardState.pending_brand_submissions || {};
      var currentEx = current.exceptions || { count: 0, items: [], next_cursor: null };
      var nextEx = (data.pending_brand_submissions && data.pending_brand_submissions.exceptions) || { count: currentEx.count || 0, items: [], next_cursor: null };
      var existing = Array.isArray(currentEx.items) ? currentEx.items.slice() : [];
      var seenIds = new Set(existing.map(function (item) { return item && (item.id || item.review_id); }));
      (Array.isArray(nextEx.items) ? nextEx.items : []).forEach(function (item) {
        var key = item && (item.id || item.review_id);
        if (key && seenIds.has(key)) return;
        if (key) seenIds.add(key);
        existing.push(item);
      });
      dashboardState.pending_brand_submissions = {
        summary: current.summary,
        pending: current.pending || [],
        history: current.history || [],
        next_cursor: current.next_cursor || null,
        exceptions: {
          count: Number(nextEx.count !== undefined ? nextEx.count : currentEx.count || existing.length),
          items: existing,
          next_cursor: nextEx.next_cursor || null
        }
      };
      reviewOperations.render(dashboardState);
    }
  }

  async function loadMoreClaims(cursor) {
    if (!cursor) return;
    var data = await dashboardRead("/dashboard-data?claim_cursor=" + encodeURIComponent(cursor), "Halaman review claim gagal dimuat.");
    if (data && dashboardState) {
      var current = dashboardState.pending_claims || {};
      var next = data.pending_claims || {};
      dashboardState.pending_claims = {
        summary: next.summary || current.summary,
        pending: (current.pending || []).concat(next.pending || []),
        history: next.history || current.history || [],
        next_cursor: next.next_cursor || null
      };
      reviewOperations.render(dashboardState);
    }
  }

  async function loadMoreReports(cursor) {
    if (!cursor) return;
    var data = await dashboardRead("/dashboard-data?report_cursor=" + encodeURIComponent(cursor), "Halaman laporan penawaran gagal dimuat.");
    if (data && dashboardState) {
      var current = dashboardState.listing_reports || {};
      var next = data.listing_reports || {};
      dashboardState.listing_reports = Object.assign({}, current, {
        summary: next.summary || current.summary,
        pending: (current.pending || []).concat(next.pending || []),
        history: next.history || current.history || [],
        next_cursor: next.next_cursor || null,
        holds: current.holds || [],
        next_hold_cursor: current.next_hold_cursor || null
      });
      reviewOperations.render(dashboardState);
    }
  }

  async function loadMoreHolds(cursor) {
    if (!cursor) return;
    var data = await dashboardRead("/dashboard-data?hold_cursor=" + encodeURIComponent(cursor), "Halaman penahanan aktif gagal dimuat.");
    if (data && dashboardState) {
      var current = dashboardState.listing_reports || {};
      var next = data.listing_reports || {};
      dashboardState.listing_reports = Object.assign({}, current, {
        summary: next.summary || current.summary,
        pending: current.pending || [],
        history: current.history || [],
        next_cursor: current.next_cursor || null,
        holds: (current.holds || []).concat(next.holds || []),
        next_hold_cursor: next.next_hold_cursor || null
      });
      reviewOperations.render(dashboardState);
    }
  }

  async function reloadDashboard() {
    var dashboard = dashboardState;
    var proofPage = dashboard && dashboard.brand_proofs;
    dashboardGeneration += 1;
    var ticket = captureAuth();
    try {
      var data = await dashboardRead("/dashboard-data", "Dashboard gagal dimuat ulang.");
      if (data) renderDashboard(data, { generation: dashboardGeneration });
    } catch (error) {
      // Starting this reload dropped any proof list read still out. Having failed, it replaces nothing, so the view
      // that was waiting for that read gets its retry back without depending on the dropped answer.
      if (ticketCurrent(ticket) && dashboard !== null && dashboardState === dashboard && currentUserIsAdmin
        && proofPage && proofPage.loading) reviewOperations.restoreProofRetry(dashboard, proofPage);
      throw error;
    }
  }

  async function postDashboardAction(payload) {
    var ticket = captureAuth();
    var actionDashboard = dashboardState;
    var isProofList = payload.action === "list_brand_proofs";
    function requireSignIn() {
      // A list read belongs to one dashboard. Once that is closed or replaced, its result is dropped before anything
      // here can touch what is on screen now.
      if (isProofList && dashboardState !== actionDashboard) throw new Error("Daftar bukti merek sudah tidak dipakai.");
      if (sameSignIn(ticket, dashboardOwner) && sameSignIn(ticket, captureAuth())) return;
      // A dashboard that has already closed keeps the message that closed it.
      if (dashboardState !== null) endDashboardSession("Sesi login berubah. Data dashboard ditutup.");
      throw new Error("Sesi login berubah. Muat ulang dashboard.");
    }
    requireSignIn();
    // The proof list only reads, so it has the read limit over sign-in headers, request and body. Actions that change
    // something are never cut off here, and nothing is sent again by itself.
    var controller = null;
    var timer = null;
    var expiry = null;
    var expired = null;
    if (isProofList) {
      controller = typeof AbortController === "function" ? new AbortController() : null;
      expiry = new Promise(function (_resolve, reject) {
        timer = window.setTimeout(function () {
          expired = new Error("Dashboard tidak merespons. Coba lagi.");
          // Reject before aborting, so this message wins over the abort error.
          reject(expired);
          if (controller) controller.abort();
        }, DASHBOARD_READ_TIMEOUT_MS);
      });
    }
    function within(step) { return expiry ? Promise.race([step, expiry]) : step; }
    // The list route answers 401 and 403 only for access, so the status decides and the body is never waited for.
    // Only the dashboard that sent the read is closed, whichever search or reload is under way.
    function refuseProofList(status, message) {
      var denied = new Error(message);
      denied.dashboardStatus = status;
      if (controller) controller.abort();
      if (actionDashboard !== null && dashboardState === actionDashboard) endDashboardSession(message);
      throw denied;
    }
    var response;
    var bodyFinished = false;
    var result;
    try {
      var headers = await within(window.FranchiseAuth.getAuthHeaders());
      requireSignIn();
      if (expired) throw expired;
      response = await within(fetch("/dashboard-data", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, headers),
        body: JSON.stringify(payload),
        signal: controller ? controller.signal : undefined
      }));
      if (isProofList && (response.status === 401 || response.status === 403)) {
        // The sign-in is checked only for the dashboard still on screen; a replaced one's refusal changes nothing.
        if (dashboardState === actionDashboard) requireSignIn();
        refuseProofList(response.status, response.status === 401
          ? "Sesi login kedaluwarsa. Gunakan Ganti akun di atas untuk masuk lagi."
          : "Akses admin Anda sudah berubah. Data dashboard ditutup.");
      }
      requireSignIn();
      result = await within(readDashboardJson(response, "Aksi dashboard gagal.").catch(function () { return {}; }));
      bodyFinished = true;
      requireSignIn();
    } finally {
      if (timer !== null) window.clearTimeout(timer);
      // A list answer left unread would outlive the time limit just cleared, so its transfer is stopped here.
      if (isProofList && response && !bodyFinished) {
        if (controller) {
          if (!controller.signal.aborted) controller.abort();
        } else if (response.body && !response.body.locked && typeof response.body.cancel === "function") {
          try { response.body.cancel().catch(function () {}); } catch (_) {}
        }
      }
    }
    if (response.status === 401 || result.error === "DASHBOARD_ACCESS_DENIED" || result.error === "ROLE_FORBIDDEN") {
      endDashboardSession(dashboardErrorMessage(response, result, "Aksi dashboard gagal."));
    }
    // A refused proof action means the admin grant is gone, whichever search is on screen by now. A reload under way
    // has replaced nothing yet; a refusal meant for a dashboard that has since been replaced changes nothing.
    if (response.status === 403 && result.error === "ADMIN_REQUIRED" && PROOF_ACTIONS.indexOf(payload.action) !== -1
      && actionDashboard !== null && dashboardState === actionDashboard) {
      endDashboardSession("Akses admin Anda sudah berubah. Data dashboard ditutup.");
    }
    if (!response.ok || !result.success) {
      var actionError = new Error(result.message || result.error || "Dashboard action failed.");
      actionError.dashboardResult = result;
      actionError.dashboardStatus = response.status;
      throw actionError;
    }
    return result;
  }

  async function readDashboardJson(response, fallbackMessage) {
    return window.FranchiseFetch.readJson(response, fallbackMessage || "Permintaan dashboard gagal.");
  }

  function dashboardLoadError(response, data, fallbackMessage) {
    var error = new Error(dashboardErrorMessage(response, data, fallbackMessage));
    error.dashboardCode = data && data.error;
    error.dashboardStatus = response.status;
    return error;
  }

  function dashboardErrorMessage(response, data, fallbackMessage) {
    var code = data && data.error;
    if (response.status === 403 || code === "ROLE_FORBIDDEN") return "Akun Anda sudah login, tetapi belum memiliki akses admin/staff ke dashboard. Keluar lalu masuk dengan akun yang memiliki akses.";
    if (response.status === 503 || code === "ACCOUNT_DATA_UNAVAILABLE") return "Sesi login Anda aktif, tetapi data akun sedang tidak tersedia. Ini biasanya berarti layanan database sedang pulih atau batas pemakaian sementara tercapai. Coba lagi setelah beberapa menit; jika tetap gagal, hubungi admin.";
    if (response.status >= 500) return "Sesi login Anda aktif, tetapi server dashboard mengalami gangguan saat mengambil data. Coba lagi setelah beberapa menit. Jika tetap gagal, kirim waktu kejadian kepada admin.";
    return (data && (data.message || data.error)) || fallbackMessage;
  }

  function setMetric(name, value) {
    var el = document.querySelector('[data-metric="' + name + '"]');
    if (el) el.textContent = Number(value || 0).toLocaleString("id-ID");
  }

  function setStatus(message, isError) {
    statusEl.innerHTML = message;
    statusEl.classList.toggle("dash-error", Boolean(isError));
  }

  function consumeGoogleContactsCallbackStatus() {
    var params = new URLSearchParams(window.location.search || "");
    var status = params.get("google_contacts");
    if (!status) return;
    var messages = {
      connected: ["Google Contacts terhubung. Tombol Simpan kontak sekarang memakai koneksi khusus staff ini.", false],
      denied: ["Koneksi Google Contacts dibatalkan. Hubungkan lagi dari tab Outreach saat siap.", true],
      forbidden: ["Akun Anda tidak lagi memiliki izin staf. Hubungi admin untuk memulihkan akses sebelum menghubungkan Google Contacts.", true],
      expired: ["Sesi koneksi Google Contacts kedaluwarsa. Coba hubungkan lagi dari tab Outreach.", true],
      invalid: ["Balikan Google Contacts tidak valid. Coba hubungkan lagi dari tab Outreach.", true],
      failed: ["Koneksi Google Contacts gagal. Cek konfigurasi OAuth dan coba lagi dari tab Outreach.", true],
    };
    var entry = messages[status] || messages.failed;
    setStatus(entry[0], entry[1]);
    params.delete("google_contacts");
    var clean = window.location.pathname + (params.toString() ? "?" + params.toString() : "") + (window.location.hash || "");
    window.history.replaceState({}, "", clean);
  }

  function showLoginPanel(message, isError) {
    dashboardState = null;
    currentUserIsAdmin = false;
    var hasSession = Boolean(window.FranchiseAuth?.clerk?.session);
    window.FranchiseDashboardAccount.setSession(hasSession);
    userEl.textContent = hasSession ? "Sesi perlu diperbarui" : "Belum login";
    if (mainEl) mainEl.setAttribute("data-dashboard-protected", "locked");
    if (loadingEl) loadingEl.hidden = true;
    if (loginEl) loginEl.hidden = false;
    mountDeferredLogin();
    setStatus(message, isError);
    renderAuthDebug("dashboard:login_panel", { message: message, isError: Boolean(isError) });
  }

  function showLoadingPanel(message) {
    userEl.textContent = "Memuat sesi...";
    if (loadingEl) loadingEl.hidden = false;
    if (loginEl) loginEl.hidden = true;
    setStatus(message || "Memeriksa akses admin/staff...", false);
  }

  function mountDeferredLogin() {
    var root = document.getElementById && document.getElementById("franchise-auth-root");
    if (!root || root.getAttribute("data-auth-rendered") === "true") return;
    if (window.FranchiseAuth && typeof window.FranchiseAuth.mountAuthPage === "function") {
      window.FranchiseAuth.mountAuthPage({ force: true });
    }
  }

  function clearDashboardCache() {
    try {
      if (window.sessionStorage) sessionStorage.removeItem(DASHBOARD_CACHE_KEY);
    } catch (_error) {
      // Ignore cache cleanup failures.
    }
  }

  function invalidateDashboardState() {
    dashboardState = null;
    currentUserIsAdmin = false;
    dashboardOwner = null;
    if (reviewOperations) reviewOperations.reset();
    dashboardGeneration += 1;
    // Clear rendered panels, in-memory rows and details, and old storage. Download URLs are revoked where made.
    dashboardPanels.forEach(function (panel) {
      panel.innerHTML = "";
    });
    try {
      if (window.sessionStorage) sessionStorage.removeItem(DASHBOARD_CACHE_KEY);
    } catch (_error) {
      // Ignore cache cleanup failures.
    }
    if (mainEl) mainEl.setAttribute("data-dashboard-protected", "locked");
  }

  function renderAuthDebug(stage, extra) {
    if (!authDebugOutput || !authDebugSummary) return;
    var snapshot = window.FranchiseAuth && typeof window.FranchiseAuth.getDebugSnapshot === "function"
      ? window.FranchiseAuth.getDebugSnapshot()
      : { generatedAt: new Date().toISOString(), events: [], note: "FranchiseAuth.getDebugSnapshot belum tersedia." };
    var clerk = snapshot.clerk || {};
    var view = {
      stage: stage,
      extra: extra || {},
      generatedAt: snapshot.generatedAt,
      location: snapshot.location,
      hasWindowClerk: snapshot.hasWindowClerk,
      hasAuthClerk: snapshot.hasAuthClerk,
      clerk: clerk,
      storage: snapshot.storage,
      browserState: snapshot.browserState,
      redirect: snapshot.redirect,
      syncedUser: snapshot.syncedUser,
      recentEvents: (snapshot.events || []).slice(-18)
    };
    authDebugSummary.textContent = [
      "stage=" + stage,
      "loaded=" + Boolean(clerk.loaded),
      "user=" + Boolean(clerk.hasUser),
      "session=" + Boolean(clerk.hasSession),
      "clientSessions=" + Number(clerk.clientSessionCount || 0)
    ].join(" | ");
    authDebugOutput.textContent = JSON.stringify(view, null, 2);
    if (window.console && console.info) console.info("[DashboardAuthDebug]", view);
  }

  async function copyAuthDebug() {
    if (!authDebugOutput) return;
    var text = authDebugOutput.textContent || "";
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        copyTextFallback(text);
      }
      if (authDebugSummary) authDebugSummary.textContent = "Auth debug copied. Paste it into the chat.";
    } catch (error) {
      copyTextFallback(text);
      if (authDebugSummary) authDebugSummary.textContent = "Auth debug copied with fallback. Paste it into the chat.";
    }
  }

  function copyTextFallback(text) {
    var textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "readonly");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }

}());
