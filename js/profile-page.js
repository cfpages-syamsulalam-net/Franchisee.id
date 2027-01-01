(function (window, document) {
  const Auth = window.FranchiseAuth;
  const PremiumClient = window.FranchiseProfilePremium || {};
  const OpportunityClient = window.FranchiseProfileOpportunities || {};
  const AccountClient = window.FranchiseProfileAccount || {};
  const RoleClient = window.FranchiseProfileRoles || {};
  const LeadsClient = window.FranchiseProfileLeads || {};
  const AnalyticsClient = window.FranchiseProfileAnalytics || {};
  const FranchiseeClient = window.FranchiseProfileFranchisee || {};
  const FranchisorClient = window.FranchiseProfileFranchisor || {};
  const ApplicantClient = window.FranchiseProfileApplicant || {};
  const ProfileUi = window.FranchiseProfileUi || {};
  const {
    attr,
    emptyInline,
    emptyState,
    errorBox,
    escapeHtml,
    field,
    formatFullRupiah,
    formatRupiah,
    hasGoogleAccount,
    leadStatusOptions,
    passwordHelperText,
    passwordHelperTip,
    readableClerkError,
    readonlyIdentity,
    roleBadges,
    setBusy,
    setMessage,
    statusLabel,
    textarea,
    whatsappLink,
  } = ProfileUi;
  const root = document.querySelector("[data-profile-root]");
  if (!root || !Auth) return;
  if (!window.FranchiseFetch || typeof window.FranchiseFetch.readJson !== "function") {
    root.innerHTML = errorBox("Runtime profil belum siap. Muat ulang halaman.");
    return;
  }

  const state = {
    data: null,
    activeTab: initialProfileTab(),
    selectedFranchiseId: "",
    accountEditingField: "",
    accountMessage: null,
    clerk: null,
    confirmRole: "",
    roleBusy: false,
    roleError: "",
    savedOpportunities: [],
    savedBusyId: "",
    opportunityBusyId: "",
    opportunityMessage: null,
    uploadBusyKey: "",
    uploadMessage: null,
    leadBusyId: "",
    leadMessage: null,
    premiumBusyId: "",
    premiumMessage: null,
  };
  const {
    clearSavedOpportunities,
    hasAskedInfo,
    isOpportunitySaved,
    loadSavedOpportunities,
    mergeSavedOpportunities,
    opportunityById,
    persistSavedOpportunities,
  } = OpportunityClient.create ? OpportunityClient.create(state) : {};
  const PremiumRenderer = PremiumClient.createProfileRenderer
    ? PremiumClient.createProfileRenderer(state, { attr, escapeHtml, formatFullRupiah, emptyInline })
    : {};
  const AccountRenderer = AccountClient.createRenderer
    ? AccountClient.createRenderer(state, { Auth, attr, escapeHtml, hasGoogleAccount, passwordHelperText, passwordHelperTip })
    : {};
  const accountPanel = AccountRenderer.accountPanel || function () {
    return errorBox("Pengaturan akun belum bisa ditampilkan. Muat ulang halaman.");
  };
  const membershipPanel = PremiumRenderer.membershipPanel || function () {
    return errorBox("Membership Premium belum bisa ditampilkan. Muat ulang halaman.");
  };
  const RoleRenderer = RoleClient.createRenderer
    ? RoleClient.createRenderer(state, { attr, escapeHtml, hasRole, isStaffAccess })
    : {};
  const roleAddOnPanel = RoleRenderer.roleAddOnPanel || function () {
    return "";
  };
  const roleConfirmModal = RoleRenderer.roleConfirmModal || function () {
    return "";
  };
  const LeadsRenderer = LeadsClient.createRenderer
    ? LeadsClient.createRenderer(state, { attr, emptyInline, escapeHtml, leadStatusOptions, whatsappLink })
    : {};
  const leadsPanel = LeadsRenderer.leadsPanel || function () {
    return errorBox("Lead belum bisa ditampilkan. Muat ulang halaman.");
  };
  const AnalyticsRenderer = AnalyticsClient.createRenderer
    ? AnalyticsClient.createRenderer(state, { attr, emptyInline, escapeHtml })
    : {};
  const analyticsPanel = AnalyticsRenderer.analyticsPanel || function () {
    return errorBox("Analytics belum bisa ditampilkan. Muat ulang halaman.");
  };
  const FranchiseeRenderer = FranchiseeClient.createRenderer
    ? FranchiseeClient.createRenderer(state, { attr, emptyInline, emptyState, escapeHtml, field, formatRupiah, readonlyIdentity, statusLabel, textarea, hasAskedInfo, isOpportunitySaved })
    : {};
  const franchiseePanel = FranchiseeRenderer.franchiseePanel || function () {
    return errorBox("Data franchisee belum bisa ditampilkan. Muat ulang halaman.");
  };
  const opportunitiesPanel = FranchiseeRenderer.opportunitiesPanel || function () {
    return errorBox("Peluang belum bisa ditampilkan. Muat ulang halaman.");
  };
  const FranchisorRenderer = FranchisorClient.createRenderer
    ? FranchisorClient.createRenderer(state, { attr, emptyState, escapeHtml, field, readonlyIdentity, textarea })
    : {};
  const franchisorPanel = FranchisorRenderer.franchisorPanel || function () {
    return errorBox("Data franchisor belum bisa ditampilkan. Muat ulang halaman.");
  };
  const listingPanel = FranchisorRenderer.listingPanel || function () {
    return errorBox("Listing belum bisa ditampilkan. Muat ulang halaman.");
  };
  const claimsPanel = FranchisorRenderer.claimsPanel || function () {
    return errorBox("Klaim brand belum bisa ditampilkan. Muat ulang halaman.");
  };
  const ApplicantRenderer = ApplicantClient.createRenderer
    ? ApplicantClient.createRenderer(state, {
      attr,
      escapeHtml,
      proofView: (purpose, slug) => proofSelection(resolveProofTarget(purpose, slug, null, state.data)),
    })
    : {};
  const applicantNoticesPanel = ApplicantRenderer.noticesPanel || function () {
    return "";
  };
  const applicantProofRow = ApplicantRenderer.proofRow || null;

  const TAB_DEFS = [
    ["summary", "fa-gauge-high", "Ringkasan"],
    ["account", "fa-user-gear", "Akun"],
    ["franchisee", "fa-user-tie", "Franchisee"],
    ["opportunities", "fa-heart", "Peluang Saya"],
    ["franchisor", "fa-store", "Franchisor"],
    ["listing", "fa-pen-to-square", "Listing"],
    ["leads", "fa-inbox", "Leads"],
    ["analytics", "fa-chart-line", "Analytics"],
    ["membership", "fa-crown", "Membership"],
    ["claims", "fa-certificate", "Klaim"],
  ];

  init();

  function initialProfileTab() {
    // Every link to the brand proof section lands on the tab that holds it.
    if (window.location.hash === "#bukti-merek") return "listing";
    const params = new URLSearchParams(window.location.search || "");
    const tab = params.get("tab");
    // A link that names a listing is about its proof, also when the anchor got lost on the way.
    if (params.get("listing") && (!tab || tab === "summary")) return "listing";
    return tab || "summary";
  }

  function awaitsDeclaration(data) {
    return (data?.application_history || []).some((item) => item.awaiting_declaration);
  }

  // Which role sees what, and where: docs/product/PROFILE_ROLES.md
  function applicantSlot(place) {
    const data = state.data || {};
    if (canSeeFranchisor()) return place === "tab" && state.activeTab === "listing" ? applicantNoticesPanel() : "";
    const hasOwnRecords = [data.applicant_notices, data.application_history, data.brand_proofs]
      .some((items) => items && items.length);
    return place === "tab" && state.activeTab === "summary" && hasOwnRecords ? applicantNoticesPanel() : "";
  }

  async function init() {
    try {
      const clerk = await Auth.init();
      state.clerk = clerk;
      // Clears the page as soon as sign-in changes; the navbar's reload arrives later (F11).
      // Once per Clerk instance: a retry runs init again.
      if (clerk !== watchedClerk && typeof clerk?.addListener === "function") {
        clerk.addListener(dropSignedOutProfile);
        watchedClerk = clerk;
      }
      if (!clerk?.session) {
        const next = encodeURIComponent(window.location.pathname + window.location.search + window.location.hash);
        window.location.href = "/login/?next=" + next;
        return;
      }
      await loadProfile();
      // The sign-in changed, or was incomplete, during the first load: say so rather than keep loading.
      if (!state.data) root.innerHTML = errorBox(SIGN_IN_CHANGED);
      bindRootEvents();
    } catch (error) {
      root.innerHTML = errorBox(error.message || "Profil gagal dimuat.") + '<div class="fr-profile-actions"><button type="button" class="fr-profile-button" data-profile-retry>Coba lagi</button></div>';
      var retryButton = root.querySelector("[data-profile-retry]");
      if (retryButton) retryButton.addEventListener("click", function () { init(); });
    }
  }

  // A refresh begins a new profile generation; older refreshes and lookups are stale from then on (F11).
  let profileGeneration = 0;
  let profileOwner = ""; // the sign-in whose profile is on the page
  let profileRender = 0; // raised whenever the page's forms and controls are replaced
  let watchedClerk = null;
  let proofRecords = new Map(); // in-memory per-target proof lookup/start state, scoped to the loaded profile
  const activeProofSubmits = new WeakMap(); // tracks the latest in-flight submit token per form DOM element

  // The signed-in session and user, or "" when either is missing.
  function currentSignIn() {
    const session = state.clerk?.session?.id;
    const user = state.clerk?.user?.id;
    return session && user ? `${session} ${user}` : "";
  }

  const SIGN_IN_CHANGED = "Sesi masuk berubah. Muat ulang halaman.";

  // A page read for a sign-in that has ended or changed is removed, with everything cached for it (F11).
  function dropSignedOutProfile() {
    if (!profileOwner || currentSignIn() === profileOwner) return;
    profileOwner = "";
    state.data = null;
    state.selectedFranchiseId = "";
    state.savedOpportunities = [];
    proofRecords = new Map();
    // A pending handler still holds the old form: empty the files chosen in it.
    const form = root.querySelector("[data-brand-proof-form]");
    for (const name of ["certificate_pdf", "signed_letter_pdf"]) {
      const input = form?.querySelector(`input[name="${name}"]`);
      if (input) input.value = "";
    }
    profileRender += 1;
    root.innerHTML = errorBox(SIGN_IN_CHANGED);
  }

  // Largest file each picker takes, in MB; the server refuses the same sizes (functions/_upload-limits.js).
  const UPLOAD_LIMIT_MB = { logo: 2, cover: 5, proposal: 10, certificate: 2, receipt: 3 };

  function oversizeMessage(kind, file) {
    const max = UPLOAD_LIMIT_MB[kind];
    return file && file.size > max * 1024 * 1024 ? `File terlalu besar. Maksimal ${max} MB. Perkecil file atau pilih file lain.` : "";
  }

  // The one test for an asynchronous profile answer: no later refresh, and still the sign-in that asked (F11).
  function isCurrentProfile(generation, asker) {
    dropSignedOutProfile();
    return generation === profileGeneration && asker !== "" && currentSignIn() === asker;
  }

  // A proof action belongs to the page it was started from (F11). To send or save anything: the sign-in that owns the
  // page, no refresh since, the same rendered form and controls and, for a form, the same selected target.
  function bindProofAction(form) {
    const owner = profileOwner;
    const generation = profileGeneration;
    const rendered = profileRender;
    const target = () => (form ? form.getAttribute("data-picker-seq") : "");
    const picked = target();
    return () => isCurrentProfile(generation, owner) && profileRender === rendered && target() === picked;
  }

  async function loadProfile() {
    const generation = ++profileGeneration;
    const asker = currentSignIn();
    const headers = await Auth.getAuthHeaders();
    if (!isCurrentProfile(generation, asker)) return;
    const response = await fetch("/profile-data", { headers });
    const payload = await readProfileJson(response, "Profil gagal dimuat.");
    if (!isCurrentProfile(generation, asker)) return;
    if (!payload.success) throw new Error(payload.message || "Profil gagal dimuat.");
    // Nothing reaches the page state until every read is done.
    state.data = payload;
    profileOwner = asker;
    proofRecords = new Map();
    if (!state.selectedFranchiseId && payload.owned_franchises?.length) {
      state.selectedFranchiseId = payload.owned_franchises[0].id;
    }
    const localSaved = loadSavedOpportunities(payload.user?.id);
    state.savedOpportunities = mergeSavedOpportunities(payload.saved_opportunities || [], localSaved);
    render();
    if (window.location.hash === "#bukti-merek") {
      const target = root.querySelector("#bukti-merek");
      if (target && typeof target.focus === "function") target.focus();
    }
    syncLocalSavedOpportunities(payload.user?.id, localSaved);
  }

  function bindRootEvents() {
    root.addEventListener("click", async function (event) {
      const bpBtn = event.target.closest("[data-proof-download], [data-proof-cancel], [data-proof-replace]");
      if (bpBtn) {
        await handleBrandProofActionClick(event);
        return;
      }
      const tab = event.target.closest("[data-profile-tab]");
      if (tab) {
        state.activeTab = tab.getAttribute("data-profile-tab");
        render();
        showPanelOnNarrowScreens();
        return;
      }

      const accountEdit = event.target.closest("[data-account-edit]");
      if (accountEdit) {
        state.accountEditingField = accountEdit.getAttribute("data-account-edit") || "";
        state.accountMessage = null;
        render();
        return;
      }

      const accountCancel = event.target.closest("[data-account-cancel]");
      if (accountCancel) {
        state.accountEditingField = "";
        state.accountMessage = null;
        render();
        return;
      }

      const openRoleAdd = event.target.closest("[data-open-role-add]");
      if (openRoleAdd) {
        state.confirmRole = openRoleAdd.getAttribute("data-open-role-add") || "";
        state.roleError = "";
        render();
        return;
      }

      const closeRoleAdd = event.target.closest("[data-close-role-add]");
      if (closeRoleAdd) {
        state.confirmRole = "";
        state.roleError = "";
        render();
        return;
      }

      const confirmRoleAdd = event.target.closest("[data-confirm-role-add]");
      if (confirmRoleAdd) {
        await submitPublicRoleAdd(confirmRoleAdd.getAttribute("data-confirm-role-add"));
        return;
      }

      const saveOpportunity = event.target.closest("[data-save-opportunity]");
      if (saveOpportunity) {
        await toggleSavedOpportunity(saveOpportunity.getAttribute("data-save-opportunity"));
        return;
      }

      const createInquiry = event.target.closest("[data-create-inquiry]");
      if (createInquiry) {
        await submitFranchiseInquiry(createInquiry.getAttribute("data-create-inquiry"));
        return;
      }

      const downloadReceipt = event.target.closest("[data-download-receipt]");
      if (downloadReceipt) {
        await downloadPremiumReceipt(downloadReceipt.getAttribute("data-download-receipt"), downloadReceipt);
        return;
      }

      const createPremium = event.target.closest("[data-create-premium-order]");
      if (createPremium) {
        await createPremiumOrder(createPremium.getAttribute("data-create-premium-order"));
      }
    });

    root.addEventListener("change", function (event) {
      if (event.target.matches('input[name="certificate_pdf"], input[name="signed_letter_pdf"]')) {
        const tooLarge = oversizeMessage("certificate", event.target.files?.[0]);
        const status = event.target.closest("form")?.querySelector("[data-proof-status]");
        if (tooLarge) event.target.value = "";
        if (status) status.textContent = tooLarge;
        return;
      }

      if (event.target.matches("[data-media-upload]")) {
        uploadListingMedia(event.target);
        return;
      }

      if (event.target.matches("[data-lead-status]")) {
        updateLeadStatus(event.target);
        return;
      }

      if (event.target.matches("[data-franchise-select]")) {
        state.selectedFranchiseId = event.target.value;
        state.uploadMessage = null;
        render();
        return;
      }

      if (event.target.matches("#bp-listing")) {
        rebindBrandProofPicker(event.target);
      }
    });

    root.addEventListener("submit", async function (event) {
      const passwordForm = event.target.closest("[data-password-form]");
      if (passwordForm) {
        event.preventDefault();
        await submitPasswordForm(passwordForm);
        return;
      }

      const declareForm = event.target.closest("[data-declare-pending-form]");
      if (declareForm) {
        event.preventDefault();
        await submitDeclarePendingBrand(declareForm);
        return;
      }

      const proofForm = event.target.closest("[data-brand-proof-form]");
      if (proofForm) {
        event.preventDefault();
        await submitBrandProofForm(proofForm);
        return;
      }

      const premiumForm = event.target.closest("[data-premium-confirm-form]");
      if (premiumForm) {
        event.preventDefault();
        await submitPremiumConfirmation(premiumForm);
        return;
      }

      const form = event.target.closest("[data-profile-form]");
      if (!form) return;
      event.preventDefault();
      await submitProfileForm(form);
    });
  }

  function render() {
    dropSignedOutProfile();
    if (!state.data) return;
    const data = state.data;
    ensureAllowedActiveTab();
    root.innerHTML = `
      <div class="fr-profile-hero">
        <div>
          <p class="fr-profile-kicker">Profil Akun</p>
          <h1 class="fr-profile-title">${escapeHtml(data.user.display_name || "Akun")}</h1>
        </div>
        <div class="fr-profile-badges">${roleBadges(data.user.roles)}</div>
      </div>
      ${nextActionPanel()}
      ${applicantSlot("top")}
      <div class="fr-profile-layout">
        <aside class="fr-profile-tabs" aria-label="Menu profil">${renderTabs()}</aside>
        <section class="fr-profile-panel">${renderActivePanel()}${applicantSlot("tab")}</section>
      </div>
      ${state.confirmRole ? roleConfirmModal(state.confirmRole) : ""}
    `;
    profileRender += 1;
    scrollProfileHashTarget();
    resumeBrandProofBinding();
  }

  function applyBrandProofBinding(form, purpose, slug, openProof) {
    const resumeId = openProof ? String(openProof.id || "") : "";
    const resumeState = openProof ? String(openProof.state || "") : "";
    form.setAttribute("data-purpose", purpose);
    form.setAttribute("data-selected-slug", slug);
    form.setAttribute("data-resume-proof-id", resumeId);
    form.setAttribute("data-resume-state", resumeState);
    const regInput = form.querySelector('input[name="claimed_registration_number"]');
    const clsInput = form.querySelector('input[name="claimed_class"]');
    if (regInput) regInput.required = !resumeId;
    if (clsInput) clsInput.required = !resumeId;
    const btn = form.querySelector('button[type="submit"]');
    if (btn) {
      btn.textContent = resumeState === "awaiting_signature"
        ? "Unggah surat yang sudah ditandatangani"
        : (resumeState === "started"
          ? "Unggah ulang sertifikat DJKI"
          : "Mulai pemeriksaan nama");
    }
  }

  const HISTORY_LIMIT = 50; // the profile read model's cap; at this size the history may be truncated

  // The exact states of migration 0061, in the order a revision passes them. A closed one never reopens.
  const CLOSED_STAGE = 4;
  const PROOF_STAGES = new Map([
    ["started", 0], ["certificate_check", 1], ["awaiting_signature", 2], ["letter_check", 3],
    ...["granted", "hidden", "unverified", "cancelled", "superseded", "expired", "withdrawn", "invalidated", "erased"]
      .map((name) => [name, CLOSED_STAGE]),
  ]);
  window.FranchiseProofStages = PROOF_STAGES; // the offline checks compare these with the schema
  const isOpenProofRow = (row) => PROOF_STAGES.get(row.state) < CLOSED_STAGE;

  // The only upload answers that prove nothing was stored: the server refusing the file itself, with that refusal's
  // own status and nothing else in the answer. Capacity, policy, sign-in, deadline, daily-limit, unknown and
  // contradictory answers leave the send unconfirmed until the revision has been read again.
  const FILE_REFUSALS = new Map([
    ["UNSUPPORTED_MEDIA_TYPE", 415], ["INVALID_EXTENSION", 400], ["PDF_EMPTY", 400], ["PDF_TOO_LARGE", 413],
    ["PDF_BAD_MAGIC", 400],
  ]);
  const isFileRefusal = (response, json) => Boolean(response) && FILE_REFUSALS.get(json?.error) === response.status
    && json.success === false && Object.keys(json).every((key) => ["success", "error", "message"].includes(key));

  // The server's confirmed end of this revision without taking the file. Every part must be there and name this
  // revision; anything else leaves the send to be read again.
  const isReturnClosed = (response, json, id) => response?.status === 409 && json?.success === false
    && json.error === "RETURN_WINDOW_CLOSED" && json.proof_id === id && json.state === "unverified"
    && json.reason_code === "return_window_closed" && typeof json.message === "string" && json.message !== "";

  // How long each exchange may take, answer body included. An upload allows 5 MiB over a slow phone line.
  const LOOKUP_DEADLINE_MS = 20000;
  const START_DEADLINE_MS = 30000;
  const UPLOAD_DEADLINE_MS = 180000;

  // Stops waiting and cancels the request when the time is up. The server may still finish what it received, so a
  // deadline proves nothing about what was stored.
  async function withDeadline(ms, message, exchange) {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error(message), { deadline: true }));
      }, ms);
    });
    try {
      return await Promise.race([exchange(controller.signal), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  const UNCONFIRMED_MESSAGE = 'Status unggahan belum pasti. Tekan "Coba lagi" untuk memeriksa.';
  const START_UNCONFIRMED_MESSAGE = 'Status permintaan belum pasti. Tekan "Coba lagi" untuk memeriksa.';
  const CERTIFICATE_FIRST_MESSAGE = "Unggah sertifikat DJKI terlebih dahulu dan tunggu surat tersedia sebelum mengunggah surat yang sudah ditandatangani.";

  // What this page knows about one target beyond the profile snapshot. Revision details only, never files.
  function newProofRecord(previous) {
    return {
      startPending: false,
      answer: "unknown", // "unknown" | "empty" | "row"
      rows: new Map(previous ? previous.rows : []), // revision ID → the latest confirmed row
      op: null, // { id, prior, pending }: a file send whose outcome is not confirmed
    };
  }

  // Resolve purpose, target identity and lookup query once from the same selection for reads and submits.
  function resolveProofTarget(purpose, slug, selectEl, data) {
    const p = String(purpose || "badge").trim();
    const rawSlug = String(slug || "").trim();
    const owned = Array.isArray(data?.owned_franchises) ? data.owned_franchises : [];
    const selectedOpt = selectEl && selectEl.options && selectEl.selectedIndex >= 0
      ? selectEl.options[selectEl.selectedIndex]
      : null;
    const optPubId = p === "badge" && selectedOpt && String(selectedOpt.value || "").trim() === rawSlug
      ? String(selectedOpt.getAttribute("data-pub-id") || "").trim()
      : "";
    const ownedMatch = p === "badge"
      ? (owned.find((item) => item && (item.slug === rawSlug || item.id === rawSlug)) || null)
      : null;
    const pubId = p === "badge" ? (optPubId || String(ownedMatch?.publication_id || "").trim()) : "";
    const targetSlug = ownedMatch ? String(ownedMatch.slug || rawSlug).trim() : rawSlug;
    const franchiseId = ownedMatch ? String(ownedMatch.id || "").trim() : "";
    const targetId = p === "badge" && pubId ? pubId : targetSlug;
    const key = `${p}:${targetId}`;
    const query = pubId
      ? `publication_id=${encodeURIComponent(pubId)}`
      : (targetSlug ? `slug=${encodeURIComponent(targetSlug)}` : "");
    return { purpose: p, slug: targetSlug, rawSlug, pubId, franchiseId, key, query };
  }

  function isProofFormEligible(form, data) {
    return data?.brand_proof_auto_enabled === true;
  }

  function isProofFormBusy(form) {
    const active = form ? activeProofSubmits.get(form) : null;
    return Boolean(active && active.pickerSeq === form.getAttribute("data-picker-seq"));
  }

  // One row of the profile history or of a lookup, for this target: null when it is clearly about something else,
  // false when it contradicts itself or cannot be read, else the row with its slug named as the history names it.
  function decodeProofRow(item, target) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (item.purpose !== target.purpose && (item.purpose === "badge" || item.purpose === "takedown")) return null;
    const ids = [[target.pubId, item.publication_id], [target.franchiseId, item.franchise_id]]
      .filter(([want, got]) => want && got);
    const agreeing = ids.filter(([want, got]) => want === got).length;
    const slugs = [item.target_slug, item.slug].filter((value) => value !== undefined && value !== null && value !== "");
    if (!agreeing && !slugs.includes(target.slug)) return null;
    const stage = PROOF_STAGES.get(item.state);
    // A rename retires the open revisions, so a closed one with the right IDs may still carry the former slug.
    const renamed = stage === CLOSED_STAGE && agreeing > 0 && slugs.every((value) => value === slugs[0]);
    if (agreeing !== ids.length || (!renamed && slugs.some((value) => value !== target.slug))) return false;
    if (item.purpose !== target.purpose || stage === undefined) return false;
    if (typeof item.id !== "string" || !item.id || item.id !== item.id.trim()) return false;
    return { ...item, target_slug: slugs[0] || "" };
  }

  // A lookup answer as this target's rows by ID, or null when it proves nothing.
  function decodeProofPage(json, target) {
    if (!json || json.success !== true || !Array.isArray(json.items)) return null;
    const versions = new Map();
    const rows = new Map();
    for (const item of json.items) {
      const row = decodeProofRow(item, target);
      if (row === false) return null;
      if (typeof item.id === "string") {
        const version = JSON.stringify(item);
        if (versions.has(item.id) && versions.get(item.id) !== version) return null;
        versions.set(item.id, version);
      }
      if (row) rows.set(row.id, row);
    }
    return [...rows.values()].filter(isOpenProofRow).length > 1 ? null : rows;
  }

  // The one projection of the loaded profile: the history to show, the selected target's open revision and what the
  // form may do with it. An ID with an unconfirmed send keeps cancel and replace, and nothing of its earlier step.
  function proofSelection(target) {
    const snapshot = (Array.isArray(state.data?.brand_proofs) ? state.data.brand_proofs : []).filter(Boolean);
    const selected = target.query ? proofRecords.get(target.key) : null;
    const known = new Map();
    for (const record of proofRecords.values()) {
      for (const [id, row] of record.rows) known.set(id, row);
      if (record.op) known.set(record.op.id, { ...record.op.prior, unconfirmed: true });
    }
    const listed = new Set(snapshot.map((item) => item.id));
    const items = selected ? [...selected.rows.keys()].filter((id) => !listed.has(id)).map((id) => known.get(id)) : [];
    for (const item of snapshot) items.push(known.get(item.id) || item);
    if (!target.query) return { items, row: null, action: "start" };
    if (selected?.op) return { items, row: null, action: "unresolved", pending: selected.op.pending };
    const open = items.map((item) => decodeProofRow(item, target))
      .filter((row) => row && !row.unconfirmed && isOpenProofRow(row));
    const read = open.filter((row) => selected?.rows.has(row.id));
    const pool = read.length ? read : open;
    const row = new Set(pool.map((item) => item.id)).size === 1 ? pool[0] : null;
    const action = !row ? "start"
      : (row.state === "started" ? "certificate" : (row.state === "awaiting_signature" ? "letter" : "checking"));
    return { items, row, action };
  }

  // The target the form's own controls name now.
  function formTarget(form) {
    const fd = new FormData(form);
    return resolveProofTarget(
      String(fd.get("purpose") || "badge"), String(fd.get("slug") || "").trim(), form.querySelector("#bp-listing"), state.data,
    );
  }

  function syncProofSubmitAvailability(form) {
    const btn = form?.querySelector('button[type="submit"]');
    if (!btn) return;
    const { action } = proofSelection(formTarget(form));
    btn.disabled = isProofFormBusy(form) || !isProofFormEligible(form, state.data)
      || action === "checking" || action === "unresolved";
  }

  // The one redraw: binding, history, retry links and the button all come from the same selection.
  function paintProofForm(form, target) {
    const view = proofSelection(target);
    const resumable = view.action === "certificate" || view.action === "letter";
    applyBrandProofBinding(form, target.purpose, target.rawSlug, resumable ? view.row : null);
    const history = root.querySelector("[data-proof-history]");
    if (history && applicantProofRow) history.innerHTML = view.items.map(applicantProofRow).join("");
    // An unconfirmed send keeps retry and rules on screen, except while this form's own submit is still waiting.
    if (view.action === "unresolved" && !(view.pending && isProofFormBusy(form))) {
      form.setAttribute("data-proof-uncertain", "1");
      showProofRefusal(form, target.purpose, target.rawSlug);
    } else if (form.getAttribute("data-proof-uncertain") === "1") {
      form.setAttribute("data-proof-uncertain", "");
      const box = form.querySelector("[data-proof-refusal]");
      if (box) box.hidden = true;
    }
    syncProofSubmitAvailability(form);
    return view;
  }

  // Applies a read to the record it was sent for. `during` is the send still unanswered when it went out: only that
  // revision moving on proves anything then. An unconfirmed send is settled by a later read that shows its revision.
  // No revision moves back.
  function applyProofPage(record, page, during) {
    const waiting = during || record.op;
    if (waiting) {
      const seen = page.get(waiting.id);
      const least = PROOF_STAGES.get(waiting.prior.state) + (during ? 1 : 0);
      if (!seen || PROOF_STAGES.get(seen.state) < least) return false;
      record.op = null;
    }
    const snapshot = Array.isArray(state.data?.brand_proofs) ? state.data.brand_proofs : [];
    for (const [id, row] of page) {
      const known = record.rows.get(id) || snapshot.find((item) => item?.id === id);
      if (!known || !(PROOF_STAGES.get(row.state) < PROOF_STAGES.get(known.state))) record.rows.set(id, row);
    }
    return true;
  }

  // A refusal for unconfirmed capacity, an existing open revision, or a start quota limit shows retry and rules links.
  function showProofRefusal(form, purpose, slug) {
    const box = form.querySelector("[data-proof-refusal]");
    const retry = form.querySelector("[data-proof-retry]");
    if (!box || !retry) return;
    const owned = Array.isArray(state.data?.owned_franchises) ? state.data.owned_franchises : [];
    const listing = owned.find((item) => item && (item.slug === slug || item.id === slug));
    const target = `listing=${encodeURIComponent(listing?.id || slug)}`;
    // The same address with an anchor only scrolls, so a link to the current page gets one more parameter.
    let query = `?tab=summary&${target}`;
    if (query === window.location.search) query += "&muat=1";
    retry.setAttribute("href", `/profil/${query}#bukti-merek`);
    box.hidden = false;
  }

  async function rebindBrandProofPicker(selectEl) {
    const form = selectEl.closest("[data-brand-proof-form]");
    if (form) await bindOpenBrandProof(form, String(selectEl.value || "").trim(), selectEl);
  }

  // Initial load: bind the open revision of whatever target the rendered form already shows.
  function resumeBrandProofBinding() {
    const form = root.querySelector("[data-brand-proof-form]");
    if (!form) return;
    const select = form.querySelector("#bp-listing");
    const slug = String((select ? select.value : form.getAttribute("data-selected-slug")) || "").trim();
    if (slug) bindOpenBrandProof(form, slug, select);
  }

  async function bindOpenBrandProof(form, slug, selectEl) {
    // Selected files are cleared only when the target really changes (F11), including clearing the picker.
    const previousAttr = form.getAttribute("data-target-slug");
    const previous = String(previousAttr !== null ? previousAttr : (form.getAttribute("data-selected-slug") || ""));
    if (previous !== slug) {
      const certInput = form.querySelector('input[name="certificate_pdf"]');
      const letterInput = form.querySelector('input[name="signed_letter_pdf"]');
      if (certInput) certInput.value = "";
      if (letterInput) letterInput.value = "";
      const status = form.querySelector("[data-proof-status]");
      if (status) status.textContent = "";
      const refusal = form.querySelector("[data-proof-refusal]");
      if (refusal) refusal.hidden = true;
    }
    form.setAttribute("data-target-slug", slug);

    const purpose = String(form.getAttribute("data-purpose") || "badge");
    const pickerSeq = String((Number(form.getAttribute("data-picker-seq") || "0") || 0) + 1);
    form.setAttribute("data-picker-seq", pickerSeq);

    const data = state.data || {};
    const records = proofRecords;
    const target = resolveProofTarget(purpose, slug, selectEl, data);
    const view = paintProofForm(form, target);

    // The profile carries a bounded history, so ask for this target's own revisions when none is in it (F11), and
    // again while a send is unconfirmed (F11-A). A disabled form has nothing to resume unless the history is too long
    // to hold every revision (F13).
    const enabled = data.brand_proof_auto_enabled === true;
    const actionable = enabled || (Array.isArray(data.brand_proofs) && data.brand_proofs.length >= HISTORY_LIMIT);
    const existing = records.get(target.key) || null;
    const resumable = view.action === "certificate" || view.action === "letter";
    const needsLookup = Boolean(existing?.op) || ((!existing || existing.answer === "unknown") && !resumable);
    if (!actionable || !target.query || !needsLookup || typeof Auth?.getAuthHeaders !== "function") return;

    // Capture the record reference and whether a start was pending at this instant (F11).
    const record = existing || newProofRecord();
    if (!existing) records.set(target.key, record);
    const startWasPending = record.startPending;
    const generation = profileGeneration;
    const asker = currentSignIn();
    const lookupViewCurrent = () => (
      isCurrentProfile(generation, asker)
      && records === proofRecords
      && root.querySelector("[data-brand-proof-form]") === form // no re-render
      && form.getAttribute("data-picker-seq") === pickerSeq // same target
    );
    const sameRecord = () => records.get(target.key) === record; // no newer start or send replaced this record
    try {
      const headers = await Auth.getAuthHeaders();
      if (!lookupViewCurrent() || !sameRecord()) return;
      const during = record.op?.pending ? record.op : null;
      // Invalid answers, errors and a passed deadline never establish absence.
      const page = await withDeadline(LOOKUP_DEADLINE_MS, "", async (signal) => {
        const res = await fetch(`/trademark-proof?${target.query}&limit=10`, { headers, signal });
        return res.ok ? decodeProofPage(await res.json(), target) : null;
      });
      if (!lookupViewCurrent() || !sameRecord()) return;
      if (!page || !applyProofPage(record, page, during)) return;
      const shown = paintProofForm(form, target);
      // A matching open row wins whether a start is still pending or finished. Empty is remembered only for the same
      // uninterrupted idle read with no known open revision.
      if ([...page.values()].some(isOpenProofRow)) record.answer = "row";
      else if (!during && !startWasPending && !record.startPending && shown.action === "start" && record.answer === "unknown") {
        record.answer = "empty";
      }
    } catch {
      // Errors never establish absence; leave the record unchanged.
    }
  }

  // The one way a file is sent. A fresh record takes the earlier step out of circulation before dispatch. Only this
  // operation settles it: a current answer that names the revision and its checking stage confirms it, a refusal
  // before storage releases it, and anything else leaves it to be read again (F11-A).
  async function sendProofFile({ form, records, target, prior, file, headers, current }) {
    const letter = prior.state === "awaiting_signature";
    const expected = letter ? "letter_check" : "certificate_check";
    const op = { id: prior.id, prior, pending: true };
    const record = newProofRecord(records.get(target.key));
    record.answer = "row";
    record.rows.set(prior.id, prior);
    record.op = op;
    records.set(target.key, record);
    paintProofForm(form, target);
    const mine = () => current() && records === proofRecords && records.get(target.key) === record;
    let response = null;
    let json = null;
    try {
      const action = letter ? "upload_signed_letter" : "upload_certificate";
      [response, json] = await withDeadline(UPLOAD_DEADLINE_MS, UNCONFIRMED_MESSAGE, async (signal) => {
        const answer = await fetch(`/trademark-proof?action=${action}&proof_id=${encodeURIComponent(prior.id)}`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/pdf", "X-Proof-Filename": file.name || (letter ? "letter.pdf" : "cert.pdf") },
          body: file,
          signal,
        });
        return [answer, await readProfileJson(answer, "Unggahan belum bisa diterima.")];
      });
    } finally {
      op.pending = false;
      if (mine()) {
        if (record.op === op) {
          if (response?.status === 202 && json?.success === true && json.queued === true
            && json.proof_id === op.id && json.state === expected) {
            record.rows.set(op.id, { ...prior, state: expected });
            record.op = null;
          } else if (isFileRefusal(response, json)) {
            record.op = null;
          } else if (isReturnClosed(response, json, op.id)) {
            record.rows.set(op.id, { ...prior, state: "unverified", reason_code: json.reason_code, reason_message: json.message });
            record.op = null;
          }
        }
        if (isReturnClosed(response, json, op.id) && !record.op) {
          for (const name of ["certificate_pdf", "signed_letter_pdf"]) {
            const input = form.querySelector(`input[name="${name}"]`);
            if (input) input.value = "";
          }
        }
        paintProofForm(form, target);
      }
    }
    // A later stage than the one sent from means the file arrived, whether this answer or a read said so. A confirmed
    // closed reply means it did not.
    const now = record.rows.get(prior.id);
    const closed = isReturnClosed(response, json, prior.id) && !record.op;
    return { response, json, mine, closed, row: !closed && !record.op && now.state !== prior.state ? now : null };
  }

  async function submitBrandProofForm(form) {
    // Checked at entry, after authentication and after every answer, before the next request or page change (F11).
    const stillBound = bindProofAction(form);
    if (!stillBound()) return;
    if (isProofFormBusy(form)) return;
    const statusEl = form.querySelector("[data-proof-status]");
    // The status line belongs to the page and target the action started on: one form serves every listing.
    // A changed sign-in clears that page here (F11).
    const picked = form.getAttribute("data-picker-seq");
    const submitToken = { pickerSeq: picked };
    const decision = (target, view) => `${target.key} ${view.action} ${view.row?.id || ""}`;
    // What the form offered at the click. It must still hold after authentication.
    const clicked = formTarget(form);
    const offered = decision(clicked, proofSelection(clicked));
    activeProofSubmits.set(form, submitToken);
    syncProofSubmitAvailability(form);
    // Only the still-current submit may render, upload, refresh or write status (a newer submit supersedes it).
    const submissionCurrent = () => stillBound() && activeProofSubmits.get(form) === submitToken;
    const setStatus = (msg) => {
      dropSignedOutProfile();
      if (!submissionCurrent()) return;
      if (statusEl && form.getAttribute("data-picker-seq") === picked) statusEl.textContent = msg;
    };
    try {
      const headers = await Auth.getAuthHeaders();
      if (!submissionCurrent()) return;
      const fd = new FormData(form);
      const certInput = form.querySelector('input[name="certificate_pdf"]');
      const certFile = certInput && certInput.files && certInput.files[0];
      const letterInput = form.querySelector('input[name="signed_letter_pdf"]');
      const letterFile = letterInput && letterInput.files && letterInput.files[0];

      // Read CURRENT target from form controls FIRST — never trust a stale saved ID (F11)!
      const purpose = String(fd.get("purpose") || "badge");
      const slug = String(fd.get("slug") || "").trim();
      const records = proofRecords;
      const target = formTarget(form);
      const refusalBox = form.querySelector("[data-proof-refusal]");
      if (refusalBox) refusalBox.hidden = true;
      const refuse = (json, fallback, opts = {}) => {
        if (!submissionCurrent()) return;
        const msg = json?.message || fallback;
        if (json?.error === "OPEN_REVISION_EXISTS") {
          setStatus(`${msg} Tekan "Coba lagi" untuk memuat ulang penawaran ini dan melanjutkan pemeriksaan tersebut.`);
          showProofRefusal(form, purpose, slug);
          return;
        }
        setStatus(msg);
        if (json?.error === "CAPACITY_UNCONFIRMED" || json?.error === "QUEUE_PAUSED" || (opts.isStart && opts.status === 429 && json?.error === "QUOTA_EXCEEDED")) {
          showProofRefusal(form, purpose, slug);
        }
      };

      if (purpose === "badge" && !slug) {
        setStatus("Pilih penawaran terlebih dahulu.");
        return;
      }

      // The final decision before anything is sent: the same target, revision and action as at the click.
      const view = paintProofForm(form, target);
      if (decision(target, view) !== offered) {
        setStatus("Status pemeriksaan berubah. Periksa lalu kirim lagi.");
        return;
      }
      if (view.action === "checking") {
        setStatus(view.row?.state === "letter_check" ? "Surat sedang diperiksa." : "Sertifikat sedang diperiksa.");
        return;
      }
      if (view.action === "unresolved") {
        setStatus(UNCONFIRMED_MESSAGE);
        showProofRefusal(form, purpose, slug);
        return;
      }
      if (view.action === "letter" && !letterFile) {
        setStatus("Pilih surat yang sudah ditandatangani.");
        return;
      }
      if (view.action !== "letter" && letterFile && !certFile) {
        setStatus(CERTIFICATE_FIRST_MESSAGE);
        return;
      }
      if (view.action === "certificate" && !certFile) {
        setStatus("Pilih sertifikat merek asli dari DJKI.");
        return;
      }

      let row = view.row;
      if (view.action === "start") {
        const payload = {
          action: "start",
          purpose,
          grant_type: "owner",
          slug,
          claimed_registration_number: String(fd.get("claimed_registration_number") || "").trim(),
          claimed_class: String(fd.get("claimed_class") || "").trim(),
        };
        setStatus("Memulai pemeriksaan nama...");
        // Immediately before POST, replace only this target's record with a fresh pending one. Earlier reads holding
        // the older reference are obsolete even if they finish after the POST. Finishing this start only clears its
        // own pending flag and never replaces the record or erases a row.
        const startRecord = newProofRecord(records.get(target.key));
        startRecord.startPending = true;
        if (records === proofRecords) records.set(target.key, startRecord);
        let startRes;
        let startJson;
        // A start whose outcome is unknown: offer the reload that reads it back. Nothing is replayed.
        const offerRecovery = () => {
          form.setAttribute("data-proof-uncertain", "1");
          showProofRefusal(form, purpose, slug);
        };
        try {
          [startRes, startJson] = await withDeadline(START_DEADLINE_MS, START_UNCONFIRMED_MESSAGE, async (signal) => {
            const answer = await fetch("/trademark-proof", {
              method: "POST",
              headers: { ...headers, "Content-Type": "application/json" },
              body: JSON.stringify(payload),
              signal,
            });
            return [answer, await readProfileJson(answer, "Pemeriksaan belum bisa dimulai.")];
          });
        } catch (error) {
          if (error?.deadline && submissionCurrent() && records.get(target.key) === startRecord) offerRecovery();
          throw error;
        } finally {
          startRecord.startPending = false;
        }
        // Only the still-current submit may use its matching 201 to bind and continue its upload.
        // A superseded or stale submit stops without rendering, uploading, refreshing or replaying.
        if (!submissionCurrent() || records !== proofRecords || records.get(target.key) !== startRecord) return;
        const accepted = startRes.status === 201 && startJson?.success === true ? decodeProofRow(startJson.proof, target) : null;
        if (!accepted || accepted.state !== "started") {
          // A success answer that is not the exact acknowledgement may still have created the revision.
          if (startRes.ok) {
            setStatus(START_UNCONFIRMED_MESSAGE);
            offerRecovery();
          } else {
            refuse(startJson, "Pemeriksaan belum bisa dimulai.", { isStart: true, status: startRes.status });
          }
          return;
        }
        startRecord.answer = "row";
        startRecord.rows.set(accepted.id, accepted);
        // Bind at once, so a failed upload preserves the ID (F11).
        paintProofForm(form, target);
        if (!certFile) {
          setStatus("Pemeriksaan dimulai. Unggah sertifikat merek asli dari DJKI.");
          await loadProfile();
          return;
        }
        row = accepted;
      }

      // A file accepted after the target is said again on the redrawn page, for the same sign-in and listing.
      let lateWarning = "";
      const reloadProfile = async () => {
        const signIn = profileOwner;
        await loadProfile();
        const redrawn = root.querySelector("[data-brand-proof-form]");
        const line = redrawn?.querySelector("[data-proof-status]");
        if (lateWarning && line && profileOwner === signIn && redrawn.getAttribute("data-target-slug") === slug) {
          line.textContent = lateWarning;
        }
      };
      // Sends the file the revision's stage asks for. A row back means the server has it.
      const send = async (prior) => {
        const letter = prior.state === "awaiting_signature";
        setStatus(letter ? "Mengunggah surat yang sudah ditandatangani..."
          : (view.action === "certificate" ? "Mengunggah ulang sertifikat DJKI..." : "Mengunggah sertifikat DJKI..."));
        const sent = await sendProofFile({
          form, records, target, prior, headers, file: letter ? letterFile : certFile, current: submissionCurrent,
        });
        if (!sent.mine()) return null;
        // The server ended this revision without taking the file.
        if (sent.closed) {
          refuse(sent.json, "Waktu pemeriksaan habis.");
          return null;
        }
        if (!sent.row) {
          // An incomplete or mismatched closed reply proves nothing, so its sentence is not shown.
          if (sent.response.ok || sent.json?.error === "RETURN_WINDOW_CLOSED") setStatus(UNCONFIRMED_MESSAGE);
          else refuse(sent.json, letter ? "Surat belum bisa diterima." : "Sertifikat belum bisa diterima.");
        } else if (sent.response.status === 202 && sent.json?.late === true) {
          lateWarning = sent.json.message;
        }
        return sent.row;
      };
      const arrived = await send(row);
      if (!arrived) return;
      if (row.state === "started" && letterFile) {
        if (arrived.state !== "awaiting_signature") {
          setStatus("Sertifikat sedang diperiksa. Surat yang sudah ditandatangani baru dapat diunggah setelah surat tersedia.");
          await reloadProfile();
          return;
        }
        if (!(await send(arrived))) return;
      }
      setStatus(row.state === "awaiting_signature"
        ? "Surat sedang diperiksa."
        : "Sertifikat sedang diperiksa.");
      await reloadProfile();
    } catch (err) {
      setStatus(err?.message || "Terjadi kendala saat mengirim berkas.");
    } finally {
      if (activeProofSubmits.get(form) === submitToken) activeProofSubmits.delete(form);
      if (root.querySelector("[data-brand-proof-form]") === form) {
        syncProofSubmitAvailability(form);
      }
    }
  }

  async function handleBrandProofActionClick(event) {
    const dlBtn = event.target.closest("[data-proof-download]");
    const cancelBtn = event.target.closest("[data-proof-cancel]");
    const replaceBtn = event.target.closest("[data-proof-replace]");
    if (!dlBtn && !cancelBtn && !replaceBtn) return;
    const stillBound = bindProofAction(null);
    if (!stillBound()) return;
    // A history redrawn under the same page removes the control that was clicked.
    const control = dlBtn || cancelBtn || replaceBtn;
    const form = root.querySelector("[data-brand-proof-form]");
    const capturedPicker = form ? form.getAttribute("data-picker-seq") : "";
    const sameSelection = () => {
      const currentForm = root.querySelector("[data-brand-proof-form]");
      return currentForm === form && (currentForm ? currentForm.getAttribute("data-picker-seq") : "") === capturedPicker;
    };
    const stillOffered = () => stillBound() && sameSelection() && control.isConnected !== false;
    const statusEl = root.querySelector("[data-proof-status]");
    // One guarded status writer for success, HTTP failure and exceptions (F11).
    // Requires the original view, selection and connected control; still clears a changed sign-in.
    const setStatus = (msg) => {
      dropSignedOutProfile();
      if (!stillOffered() || !statusEl || statusEl.isConnected === false) return;
      statusEl.textContent = msg;
    };
    try {
      const headers = await Auth.getAuthHeaders();
      if (!stillOffered()) return;
      if (dlBtn) {
        const id = dlBtn.getAttribute("data-proof-download");
        const res = await fetch(`/trademark-proof?action=letter&proof_id=${encodeURIComponent(id)}`, {
          method: "GET",
          headers,
        });
        if (!res.ok) {
          setStatus("Surat belum bisa diunduh.");
          return;
        }
        const blob = await res.blob();
        // A letter asked for from a page or control that is gone is not saved.
        if (!stillOffered()) return;
        const url = URL.createObjectURL(blob);
        try {
          const a = document.createElement("a");
          a.href = url;
          a.download = `surat-pernyataan-merek-${id}.pdf`;
          document.body.appendChild(a);
          a.click();
          a.remove();
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        setStatus("Surat diunduh. Tanda tangani melalui akun pribadi VIDA.");
        return;
      }
      const action = cancelBtn ? "cancel" : "replace";
      const proofId = control.getAttribute(cancelBtn ? "data-proof-cancel" : "data-proof-replace");
      const res = await fetch("/trademark-proof", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ action, proof_id: proofId }),
      });
      const json = await readProfileJson(res, "Permintaan gagal.");
      if (!stillBound()) return;
      if (!res.ok || !json.success) {
        setStatus(json.message || "Permintaan gagal.");
        return;
      }
      const offered = stillOffered();
      setStatus(json.message || "Status diperbarui.");
      // A confirmed cancellation (including replace, which is a cancellation) refreshes authoritative history
      // on the same profile/render even if a redraw detached its button; other accepted actions need the
      // original picker and control.
      if (stillBound() && (offered || action === "cancel" || action === "replace")) await loadProfile();
    } catch (err) {
      setStatus(err?.message || "Permintaan gagal.");
    }
  }

  // On a phone the tab list fills the screen, so a tap looks like nothing happened unless the panel is brought up.
  function showPanelOnNarrowScreens() {
    if (!window.matchMedia?.("(max-width: 860px)").matches) return;
    const panel = root.querySelector(".fr-profile-panel");
    if (!panel) return;
    panel.style.scrollMarginTop = "calc(64px + var(--fr-top, 0px))";
    panel.scrollIntoView({ block: "start" });
  }

  function scrollProfileHashTarget() {
    var hash = window.location.hash || "";
    if (!hash || hash.length < 2) return;
    var target = document.getElementById(hash.slice(1));
    if (target && typeof target.scrollIntoView === "function") {
      window.setTimeout(function () {
        target.scrollIntoView({ block: "start" });
      }, 0);
    }
  }

  function renderTabs() {
    return visibleTabs().map(([id, icon, label]) => `
      <button class="fr-profile-tab ${state.activeTab === id ? "is-active" : ""}" type="button" data-profile-tab="${id}">
        <i class="fas ${icon}" aria-hidden="true"></i>
        <span>${label}</span>
      </button>
    `).join("");
  }

  function renderActivePanel() {
    if (state.activeTab === "account") return accountPanel();
    if (state.activeTab === "franchisee") return franchiseePanel();
    if (state.activeTab === "opportunities") return opportunitiesPanel();
    if (state.activeTab === "franchisor") return franchisorPanel();
    if (state.activeTab === "listing") return listingPanel();
    if (state.activeTab === "leads") return leadsPanel();
    if (state.activeTab === "analytics") return analyticsPanel();
    if (state.activeTab === "membership") return membershipPanel();
    if (state.activeTab === "claims") return claimsPanel();
    return summaryPanel();
  }

  function nextActionPanel() {
    const data = state.data || {};
    const listing = selectedListing();

    if (isStaffAccess() && !hasRole("franchisee") && !hasRole("franchisor")) {
      return nextActionCard({
        icon: "fa-table-columns",
        tone: "premium",
        kicker: "Akses operasional",
        title: "Kelola data dan review dari dashboard.",
        copy: "Gunakan dashboard untuk memeriksa review, pembayaran Premium, kualitas data, dan pekerjaan operasional lain.",
        primaryHref: "/dashboard/",
        primaryLabel: "Buka Dashboard",
        secondaryHref: "/profil/?tab=account",
        secondaryLabel: "Cek Akun",
      });
    }

    if (canSeeFranchisor()) {
      if (awaitsDeclaration(data)) {
        return nextActionCard({
          icon: "fa-square-check",
          tone: "premium",
          kicker: "Langkah berikutnya untuk Franchisor",
          title: "Centang dua pernyataan agar halaman Anda tayang.",
          copy: "Data brand Anda sudah kami terima. Halaman brand Anda tayang setelah Anda mencentang kedua pernyataan.",
          primaryHref: "/profil/?tab=listing#bukti-merek",
          primaryLabel: "Lengkapi Pernyataan",
        });
      }
      if (!data.completion?.franchisor || !listing) {
        return nextActionCard({
          icon: "fa-store",
          tone: "premium",
          kicker: "Langkah berikutnya untuk Franchisor",
          title: "Buat brand Anda siap ditemukan calon mitra.",
          copy: "Lengkapi profil brand gratis Anda agar orang yang mencari peluang usaha seperti milik Anda merasa cocok dan punya alasan jelas untuk menghubungi Anda.",
          primaryHref: "/daftar/?role=franchisor&continue=1",
          primaryLabel: "Lengkapi Brand",
          secondaryHref: "/premium/",
          secondaryLabel: "Lihat Cara Dapat Lebih Banyak Perhatian",
        });
      }

      const premiumState = premiumStateForListing(listing);
      const brandName = listing.brand_name || "Brand Anda";
      if (premiumState.active) {
        return nextActionCard({
          icon: "fa-chart-line",
          tone: "success",
          kicker: "Langkah berikutnya untuk Franchisor",
          title: `${brandName} sudah punya dorongan Premium.`,
          copy: "Pantau minat calon mitra terhadap brand Anda, lalu rapikan informasinya agar mereka lebih mudah memutuskan untuk menghubungi Anda.",
          primaryHref: "/profil/?tab=analytics",
          primaryLabel: "Pantau Minat Calon Mitra",
          secondaryHref: "/profil/?tab=listing",
          secondaryLabel: "Rapikan Halaman Brand",
        });
      }

      if (premiumState.order) {
        const waitingReview = ["confirmation_submitted", "under_review"].includes(premiumState.order.status)
          || ["pending", "submitted", "under_review"].includes(premiumState.order.confirmation_status);
        return nextActionCard({
          icon: waitingReview ? "fa-clock" : "fa-crown",
          tone: "premium",
          kicker: "Langkah berikutnya untuk Franchisor",
          title: waitingReview ? "Pembayaran Premium Anda sedang kami cek." : "Selesaikan pembayaran Anda agar brand Anda mendapat dorongan lebih kuat.",
          copy: waitingReview
            ? "Setelah pembayaran Anda cocok, manfaat Premium mulai berjalan untuk brand ini. Anda tidak perlu membuat tagihan baru."
            : "Premium membantu brand Anda tampil lebih meyakinkan dan lebih mudah dihubungi oleh calon mitra.",
          primaryHref: "/profil/?tab=membership",
          primaryLabel: waitingReview ? "Lihat Status Premium" : "Selesaikan Aktivasi",
          secondaryHref: "/profil/?tab=listing",
          secondaryLabel: "Periksa Data Brand",
        });
      }

      return nextActionCard({
        icon: "fa-crown",
        tone: "premium",
        kicker: "Langkah berikutnya untuk Franchisor",
        title: "Bantu calon mitra lebih yakin memilih brand Anda.",
        copy: "Aktifkan Premium setelah data brand Anda rapi, supaya halaman brand Anda terlihat lebih lengkap, lebih dipercaya, dan siap menerima calon mitra yang bertanya.",
        primaryHref: "/profil/?tab=membership",
        primaryLabel: "Aktifkan Premium",
        secondaryHref: "/profil/?tab=listing",
        secondaryLabel: "Rapikan Data Dulu",
      });
    }

    if (canSeeFranchisee()) {
      if (!data.completion?.franchisee) {
        return nextActionCard({
          icon: "fa-user-tie",
          tone: "warm",
          kicker: "Langkah berikutnya untuk Franchisee",
          title: "Dapatkan rekomendasi usaha yang sesuai dengan modal dan minat Anda.",
          copy: "Isi modal, kota, dan jenis usaha yang Anda minati agar peluang yang kami tampilkan cocok untuk Anda, bukan daftar panjang yang harus Anda saring sendiri.",
          primaryHref: "/daftar/?role=franchisee&continue=1",
          primaryLabel: "Lengkapi Minat Usaha",
          secondaryHref: "/peluang-usaha/",
          secondaryLabel: "Jelajahi Dulu",
        });
      }

      return nextActionCard({
        icon: "fa-magnifying-glass-chart",
        tone: "warm",
        kicker: "Langkah berikutnya untuk Franchisee",
        title: "Temukan peluang yang paling masuk akal untuk Anda tindaklanjuti.",
        copy: "Simpan brand yang Anda minati, bandingkan biayanya dengan modal Anda, lalu minta info dari pemilik brand saat Anda siap bicara.",
        primaryHref: "/profil/?tab=opportunities",
        primaryLabel: "Lihat Peluang Saya",
        secondaryHref: "/peluang-usaha/",
        secondaryLabel: "Cari Peluang Baru",
      });
    }

    return "";
  }

  function nextActionCard(config) {
    return `
      <section class="fr-profile-next-action is-${attr(config.tone || "warm")}" aria-label="${attr(config.kicker || "Langkah berikutnya")}">
        <div class="fr-profile-next-icon"><i class="fas ${attr(config.icon || "fa-arrow-right")}" aria-hidden="true"></i></div>
        <div class="fr-profile-next-copy">
          <span>${escapeHtml(config.kicker || "Langkah berikutnya")}</span>
          <h2>${escapeHtml(config.title || "")}</h2>
          <p>${escapeHtml(config.copy || "")}</p>
        </div>
        <div class="fr-profile-next-actions">
          <a class="fr-profile-next-primary" href="${attr(config.primaryHref || "/profil/")}">${escapeHtml(config.primaryLabel || "Lanjutkan")}</a>
          ${config.secondaryHref ? `<a class="fr-profile-next-secondary" href="${attr(config.secondaryHref)}">${escapeHtml(config.secondaryLabel || "Pelajari")}</a>` : ""}
        </div>
      </section>
    `;
  }

  function premiumStateForListing(listing) {
    if (!listing?.id) return { active: null, order: null };
    const membership = state.data?.premium_membership || {};
    const subscriptions = membership.subscriptions || [];
    const orders = membership.orders || [];
    const active = PremiumClient.currentSubscription
      ? PremiumClient.currentSubscription(subscriptions, listing.id)
      : subscriptions.find((item) => item.franchise_id === listing.id && item.status === "active");
    const order = orders.find((item) => item.franchise_id === listing.id && !["paid", "cancelled", "expired"].includes(item.status));
    return { active: active || null, order: order || null };
  }

  function summaryPanel() {
    const data = state.data;
    const showFranchisee = canSeeFranchisee();
    const showFranchisor = canSeeFranchisor();
    return `
      <h2 class="fr-profile-section-title"><i class="fas fa-gauge-high" aria-hidden="true"></i> Ringkasan</h2>
      <p class="fr-profile-copy">Status data utama akun Anda di Franchisee.id.</p>
      <div class="fr-profile-summary">
        ${showFranchisee ? `<div class="fr-profile-stat"><strong>${data.completion.franchisee ? "Lengkap" : "Belum"}</strong><span>Minat usaha</span></div>` : ""}
        ${showFranchisee ? `<div class="fr-profile-stat"><strong>${state.savedOpportunities.length}</strong><span>Peluang tersimpan</span></div>` : ""}
        ${showFranchisor ? `<div class="fr-profile-stat"><strong>${data.completion.franchisor ? "Lengkap" : "Belum"}</strong><span>Data brand</span></div>` : ""}
        ${showFranchisor ? `<div class="fr-profile-stat"><strong>${data.owned_franchises.length}</strong><span>Listing dimiliki</span></div>` : ""}
        ${showFranchisor ? `<div class="fr-profile-stat"><strong>${data.franchisor_leads?.length || 0}</strong><span>Lead masuk</span></div>` : ""}
      </div>
      ${data.user.is_staff_access ? `<p><a class="fr-profile-secondary" href="/dashboard/"><i class="fas fa-table-columns" aria-hidden="true"></i> Buka Dashboard</a></p>` : ""}
      ${(showFranchisee && !data.completion.franchisee) || (showFranchisor && !data.completion.franchisor) ? `
        <div class="fr-profile-notice">
          <i class="fas fa-circle-info" aria-hidden="true"></i>
          <div>
            <strong>Data Anda belum lengkap.</strong>
            <div class="fr-profile-notice-actions">
              ${showFranchisee && !data.completion.franchisee ? `<a class="fr-profile-inline-cta" href="/daftar/?role=franchisee&continue=1"><i class="fas fa-user-tie" aria-hidden="true"></i> Franchisee: lengkapi minat usaha Anda</a>` : ""}
              ${showFranchisor && !data.completion.franchisor ? `<a class="fr-profile-inline-cta" href="/daftar/?role=franchisor&continue=1"><i class="fas fa-store" aria-hidden="true"></i> Franchisor: lengkapi data brand Anda</a>` : ""}
            </div>
          </div>
        </div>
      ` : ""}
      ${roleAddOnPanel()}
    `;
  }

  async function submitProfileForm(form) {
    const type = form.getAttribute("data-profile-form");
    const message = form.querySelector("[data-profile-message]");
    const body = Object.fromEntries(new FormData(form).entries());
    setMessage(message, "Menyimpan...", "");
    setBusy(form, true);
    try {
      body.action = {
        account: "update_account",
        franchisee: "update_franchisee_profile",
        franchisor: "update_franchisor_profile",
        listing: "update_listing",
        listing_locations: "update_listing_locations",
      }[type];
      if (type === "listing_locations") {
        body.locations = parseLocationRows(body.locations_text);
        delete body.locations_text;
      }
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const payload = await readProfileJson(response, "Perubahan akun belum bisa disimpan.");
      if (!payload.success) throw new Error(payload.message || "Data gagal disimpan.");
      setMessage(message, payload.status === "pending" ? (payload.message || "Perubahan menunggu pemeriksaan admin.") : "Tersimpan.", "success");
      state.accountEditingField = "";
      if (type === "account") state.accountMessage = { type: "success", text: "Akun tersimpan." };
      await loadProfile();
    } catch (error) {
      setMessage(message, error.message || "Data gagal disimpan.", "error");
    } finally {
      setBusy(form, false);
    }
  }

  async function submitDeclarePendingBrand(form) {
    const message = form.querySelector("[data-declare-message]");
    const authority = form.querySelector('input[name="declare_authority"]');
    const truth = form.querySelector('input[name="declare_truth"]');
    const wording = form.querySelector('input[name="wording_version"]');
    const declarationVersion = form.querySelector('input[name="declaration_version"]');
    const reviewId = form.querySelector('input[name="review_id"]');
    if (message) { message.textContent = "Menyimpan..."; message.setAttribute("data-tone", ""); }
    if (!authority || !truth || !authority.checked || !truth.checked) {
      if (message) { message.textContent = "Centang kedua pernyataan sebelum mengirim."; message.setAttribute("data-tone", "error"); }
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          action: "declare_pending_brand",
          review_id: reviewId ? reviewId.value : "",
          declare_authority: authority.checked === true,
          declare_truth: truth.checked === true,
          wording_version: wording ? wording.value : "",
          declaration_version: declarationVersion ? declarationVersion.value : "",
        }),
      });
      const payload = await readProfileJson(response, "Pernyataan belum bisa dikirim.");
      if (!payload.success) {
        if (response.status === 409 || payload.error === "DECLARATION_DATA_CHANGED") {
          authority.checked = false;
          truth.checked = false;
          const conflictText = payload.message || "Data pengajuan berubah. Periksa kembali dan centang ulang kedua pernyataan.";
          await loadProfile();
          const refreshedForm = reviewId
            ? Array.from(document.querySelectorAll("[data-declare-pending-form]")).find((el) => el.querySelector('input[name="review_id"]')?.value === reviewId.value)
            : null;
          const refreshedMsg = refreshedForm ? refreshedForm.querySelector("[data-declare-message]") : message;
          if (refreshedMsg) {
            refreshedMsg.textContent = conflictText;
            refreshedMsg.setAttribute("data-tone", "error");
          }
          return;
        }
        const missing = payload.fields && typeof payload.fields === "object" ? Object.keys(payload.fields) : [];
        throw new Error((payload.message || "Pernyataan belum bisa dikirim.") + (missing.length ? " Kolom belum lengkap: " + missing.join(", ") + "." : ""));
      }
      if (message) { message.textContent = payload.message || "Data tersimpan. Halaman usaha Anda akan tayang otomatis, biasanya dalam 24 jam. Lihat perkembangannya di Profil."; message.setAttribute("data-tone", "success"); }
      await loadProfile();
    } catch (error) {
      if (message) { message.textContent = error.message || "Pernyataan belum bisa dikirim."; message.setAttribute("data-tone", "error"); }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function submitPasswordForm(form) {
    const message = form.querySelector("[data-profile-message]");
    const formData = new FormData(form);
    const newPassword = String(formData.get("new_password") || "");
    const confirmPassword = String(formData.get("confirm_password") || "");
    const currentPassword = String(formData.get("current_password") || "");

    if (newPassword.length < 8) {
      setMessage(message, "Password minimal 8 karakter.", "error");
      return;
    }
    if (newPassword !== confirmPassword) {
      setMessage(message, "Ulangi password baru dengan nilai yang sama.", "error");
      return;
    }

    setMessage(message, "Menyimpan password...", "");
    setBusy(form, true);
    try {
      const clerk = await Auth.ensureSignedIn();
      state.clerk = clerk;
      const user = clerk.user;
      if (!user || typeof user.updatePassword !== "function") {
        throw new Error("Pengaturan password belum tersedia. Silakan coba lagi nanti.");
      }
      const hadPassword = Boolean(user.passwordEnabled);
      const params = {
        newPassword,
        signOutOfOtherSessions: formData.get("sign_out_other_sessions") === "on",
      };
      if (user.passwordEnabled && currentPassword) {
        params.currentPassword = currentPassword;
      }
      await user.updatePassword(params);
      if (typeof user.reload === "function") await user.reload();
      state.accountEditingField = "";
      state.accountMessage = { type: "success", text: hadPassword ? "Password tersimpan." : "Password ditambahkan." };
      render();
    } catch (error) {
      setMessage(message, readableClerkError(error) || "Password belum bisa disimpan.", "error");
    } finally {
      setBusy(form, false);
    }
  }

  async function submitPublicRoleAdd(role) {
    if (!["franchisee", "franchisor"].includes(role) || state.roleBusy) return;
    state.roleBusy = true;
    state.roleError = "";
    render();
    try {
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ action: "add_public_role", role }),
      });
      const payload = await readProfileJson(response, "Akses akun belum bisa ditambahkan.");
      if (!payload.success) throw new Error(payload.message || "Akses belum bisa ditambahkan.");
      window.location.href = `/daftar/?role=${encodeURIComponent(role)}&continue=1`;
    } catch (error) {
      state.roleBusy = false;
      state.roleError = error.message || "Akses belum bisa ditambahkan.";
      render();
    }
  }

  async function submitFranchiseInquiry(franchiseId) {
    if (!franchiseId || state.opportunityBusyId) return;
    state.savedBusyId = franchiseId;
    state.opportunityMessage = null;
    render();
    try {
      const item = opportunityById(franchiseId);
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          action: "create_franchise_inquiry",
          franchise_id: franchiseId,
          message: item?.brand_name ? `Saya tertarik dengan ${item.brand_name}.` : "",
          buyer_context: getBuyerContext(),
        }),
      });
      const payload = await readProfileJson(response, "Akses akun belum bisa dihapus.");
      if (!payload.success) throw new Error(payload.message || "Permintaan info belum terkirim.");
      state.opportunityMessage = { type: "success", text: payload.already_sent ? "Anda sudah pernah meminta info untuk brand ini." : "Permintaan info terkirim." };
      state.opportunityBusyId = "";
      await loadProfile();
    } catch (error) {
      state.opportunityBusyId = "";
      state.opportunityMessage = { type: "error", text: error.message || "Permintaan info belum terkirim." };
      render();
    } finally {
      state.opportunityBusyId = "";
    }
  }

  function opportunityCard(item, options = {}) {
    const saved = isOpportunitySaved(item.id);
    const asked = hasAskedInfo(item.id);
    return `
      <article class="fr-profile-opportunity ${options.compact ? "is-compact" : ""}">
        <div>
          <div class="fr-profile-opportunity-title">
            <strong>${escapeHtml(item.brand_name || "Peluang franchise")}</strong>
            <span class="fr-profile-fit is-${attr(item.budget_fit || "unknown")}">${escapeHtml(item.budget_label || "Budget belum tersedia")}</span>
          </div>
          <div class="fr-profile-muted">${escapeHtml(item.category || "Kategori belum tersedia")} ${item.min_investment_idr ? "· " + escapeHtml(formatRupiah(item.min_investment_idr)) : ""}</div>
          ${item.short_desc && !options.compact ? `<p class="fr-profile-list-copy">${escapeHtml(item.short_desc)}</p>` : ""}
          ${item.reasons?.length && !options.compact ? `<div class="fr-profile-chip-row">${item.reasons.map((reason) => `<span>${escapeHtml(reason)}</span>`).join("")}</div>` : ""}
        </div>
        <div class="fr-profile-opportunity-actions">
          <button class="fr-profile-secondary" type="button" data-save-opportunity="${attr(item.id)}" ${state.savedBusyId === item.id ? "disabled" : ""}>
            <i class="fas ${state.savedBusyId === item.id ? "fa-spinner fa-spin" : "fa-bookmark"}" aria-hidden="true"></i> ${state.savedBusyId === item.id ? "Menyimpan" : saved ? "Tersimpan" : "Simpan"}
          </button>
          <button class="fr-profile-button" type="button" data-create-inquiry="${attr(item.id)}" ${asked || state.opportunityBusyId === item.id ? "disabled" : ""}>
            <i class="fas ${state.opportunityBusyId === item.id ? "fa-spinner fa-spin" : "fa-paper-plane"}" aria-hidden="true"></i> ${asked ? "Info diminta" : "Minta info"}
          </button>
          ${item.canonical_url || item.slug ? `<a class="fr-profile-text-link" href="${attr(item.canonical_url || "/peluang-usaha/" + item.slug)}">Detail</a>` : ""}
        </div>
      </article>
    `;
  }

  function getBuyerContext() {
    try {
      const parsed = JSON.parse(localStorage.getItem("franchise_buyer_context") || "{}");
      if (!parsed || typeof parsed !== "object") return {};
      return parsed;
    } catch (_error) {
      return {};
    }
  }

  function visibleTabs() {
    return TAB_DEFS.filter(([id]) => {
      if (id === "franchisee" || id === "opportunities") return canSeeFranchisee();
      if (id === "franchisor" || id === "listing" || id === "leads" || id === "analytics" || id === "membership" || id === "claims") return canSeeFranchisor();
      return true;
    });
  }

  function ensureAllowedActiveTab() {
    if (!visibleTabs().some(([id]) => id === state.activeTab)) state.activeTab = "summary";
  }

  function canSeeFranchisee() {
    return isStaffAccess() || hasRole("franchisee");
  }
  function canSeeFranchisor() {
    return isStaffAccess() || hasRole("franchisor");
  }
  function isStaffAccess() {
    return Boolean(state.data?.user?.is_staff_access);
  }
  function hasRole(role) {
    return (state.data?.user?.roles || []).includes(role);
  }

  async function syncLocalSavedOpportunities(userId, localItems) {
    if (!userId || !localItems.length || state.syncingLocalSaved) return;
    const serverIds = new Set((state.data?.saved_opportunities || []).map((item) => item.id));
    const missing = localItems.filter((item) => item?.id && !serverIds.has(item.id)).slice(0, 8);
    if (!missing.length) return;
    state.syncingLocalSaved = true;
    try {
      for (const item of missing) {
        const headers = await Auth.getAuthHeaders();
        await fetch("/profile-data", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ action: "save_franchise_opportunity", franchise_id: item.id }),
        });
      }
      clearSavedOpportunities(userId);
    } catch (_error) {
      // Keep local saves as a fallback when server-side saving is not ready.
    } finally {
      state.syncingLocalSaved = false;
    }
  }

  async function toggleSavedOpportunity(franchiseId) {
    if (!franchiseId) return;
    const wasSaved = isOpportunitySaved(franchiseId);
    const item = opportunityById(franchiseId);
    state.opportunityBusyId = franchiseId;
    state.opportunityMessage = null;
    if (wasSaved) {
      state.savedOpportunities = state.savedOpportunities.filter((saved) => saved.id !== franchiseId);
    } else if (item) {
      state.savedOpportunities = [item, ...state.savedOpportunities].slice(0, 24);
    }
    persistSavedOpportunities();
    render();

    try {
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          action: wasSaved ? "remove_franchise_opportunity" : "save_franchise_opportunity",
          franchise_id: franchiseId,
        }),
      });
      const payload = await readProfileJson(response, "Peluang belum bisa disimpan.");
      if (!payload.success) throw new Error(payload.message || "Peluang belum bisa disimpan.");
      state.savedOpportunities = payload.saved_opportunities || state.savedOpportunities;
      state.data.saved_opportunities = state.savedOpportunities;
      persistSavedOpportunities();
    } catch (error) {
      if (wasSaved && item) {
        state.savedOpportunities = [item, ...state.savedOpportunities].slice(0, 24);
      } else {
        state.savedOpportunities = state.savedOpportunities.filter((saved) => saved.id !== franchiseId);
      }
      persistSavedOpportunities();
      state.opportunityMessage = { type: "error", text: error.message || "Peluang belum bisa disimpan." };
    } finally {
      state.savedBusyId = "";
      render();
    }
  }

  function selectedListing() {
    const listings = state.data?.owned_franchises || [];
    return listings.find((item) => item.id === state.selectedFranchiseId) || listings[0] || null;
  }

  async function uploadListingMedia(input) {
    const assetType = input.getAttribute("data-media-upload") || "";
    const file = input.files?.[0];
    const listing = (state.data?.owned_franchises || []).find((item) => item.id === state.selectedFranchiseId);
    if (!file || !listing) return;
    const tooLarge = oversizeMessage(assetType, file);
    if (tooLarge) {
      input.value = "";
      state.uploadMessage = { type: "error", text: tooLarge };
      render();
      return;
    }
    const key = `${listing.id}:${assetType}`;
    state.uploadBusyKey = key;
    state.uploadMessage = null;
    render();

    try {
      const headers = await Auth.getAuthHeaders();
      const query = new URLSearchParams({ franchise_id: listing.id, asset_type: assetType });
      // The file is the whole body, so the server passes it to storage without unpacking it.
      const response = await fetch("/profile-upload?" + query, {
        method: "POST",
        headers: { ...headers, "Content-Type": file.type },
        body: file,
      });
      const payload = await readProfileJson(response, "File belum bisa diunggah.");
      if (!payload.success) throw new Error(payload.message || "File belum bisa diunggah.");
      const asset = payload.asset || {};
      if (payload.status !== "pending" && asset.field && asset.public_url) {
        listing[asset.field] = asset.public_url;
      }
      state.uploadMessage = {
        type: "success",
        text: payload.status === "pending" ? (payload.message || "File menunggu pemeriksaan admin.") : "File berhasil diunggah.",
      };
    } catch (error) {
      state.uploadMessage = { type: "error", text: error.message || "File belum bisa diunggah." };
    } finally {
      state.uploadBusyKey = "";
      render();
    }
  }

  async function updateLeadStatus(select) {
    const leadId = select.getAttribute("data-lead-status") || "";
    const status = select.value;
    if (!leadId || !status) return;
    state.leadBusyId = leadId;
    state.leadMessage = null;
    render();
    try {
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ action: "update_franchise_lead_status", lead_id: leadId, status }),
      });
      const payload = await readProfileJson(response, "Status lead belum bisa disimpan.");
      if (!payload.success) throw new Error(payload.message || "Status lead belum bisa disimpan.");
      state.data.franchisor_leads = payload.franchisor_leads || state.data.franchisor_leads || [];
      state.leadMessage = { type: "success", text: "Status lead tersimpan." };
    } catch (error) {
      state.leadMessage = { type: "error", text: error.message || "Status lead belum bisa disimpan." };
    } finally {
      state.leadBusyId = "";
      render();
    }
  }

  async function createPremiumOrder(franchiseId) {
    if (!franchiseId || state.premiumBusyId) return;
    state.premiumBusyId = franchiseId;
    state.premiumMessage = null;
    render();
    try {
      const headers = await Auth.getAuthHeaders();
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ action: "create_premium_order", franchise_id: franchiseId }),
      });
      const payload = await readProfileJson(response, "Tagihan Premium belum bisa dibuat.");
      if (!payload.success) throw new Error(payload.message || "Tagihan Premium belum bisa dibuat.");
      const membership = state.data.premium_membership || { orders: [], subscriptions: [] };
      membership.orders = [payload.order].concat((membership.orders || []).filter((order) => order.id !== payload.order.id));
      state.data.premium_membership = membership;
      state.premiumMessage = { type: "success", text: payload.reused ? "Tagihan Premium aktif sudah tersedia." : "Tagihan Premium dibuat." };
    } catch (error) {
      state.premiumMessage = { type: "error", text: error.message || "Tagihan Premium belum bisa dibuat." };
    } finally {
      state.premiumBusyId = "";
      render();
    }
  }

  function receiptDownloadName(headerValue, confirmationId) {
    const match = /filename="([^"]+)"/i.exec(headerValue || "");
    if (match && match[1]) return match[1].replace(/[^A-Za-z0-9._-]/g, "_");
    return "bukti-transfer-" + String(confirmationId || "receipt").replace(/[^A-Za-z0-9_-]/g, "_") + ".bin";
  }

  // Identifies the active sign-in, or "" when there is none.
  function signInKey() {
    const clerk = Auth.clerk;
    const session = clerk && clerk.session;
    return session && session.status === "active" && clerk.user ? clerk.user.id + "|" + session.id : "";
  }

  async function downloadPremiumReceipt(confirmationId, trigger) {
    if (!confirmationId) return;
    // The receipt is only handed to the sign-in that asked for it: checked after every await.
    const owner = signInKey();
    const stillSignedIn = () => Boolean(owner) && signInKey() === owner;
    if (trigger) trigger.disabled = true;
    let objectUrl = "";
    try {
      if (!owner) throw new Error("Sesi login tidak aktif. Masuk lagi untuk mengunduh bukti.");
      const headers = await Auth.getAuthHeaders();
      if (!stillSignedIn()) return;
      const response = await fetch("/premium-receipt-upload?confirmation_id=" + encodeURIComponent(confirmationId), { headers, cache: "no-store" });
      if (!stillSignedIn()) return;
      if (!response.ok) {
        let message = "Bukti transfer belum bisa diunduh.";
        try { const payload = await response.json(); if (payload && payload.message) message = payload.message; } catch (_error) {}
        throw new Error(message);
      }
      const blob = await response.blob();
      if (!stillSignedIn()) return;
      objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = receiptDownloadName(response.headers && response.headers.get ? response.headers.get("Content-Disposition") : "", confirmationId);
      anchor.rel = "noopener";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (error) {
      if (owner && !stillSignedIn()) return;
      state.premiumMessage = { type: "error", text: error.message || "Bukti transfer belum bisa diunduh." };
      render();
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (trigger && trigger.isConnected) trigger.disabled = false;
    }
  }

  async function submitPremiumConfirmation(form) {
    const message = form.querySelector("[data-profile-message]");
    const formData = new FormData(form);
    const receipt = formData.get("receipt");
    const tooLarge = receipt && receipt.name ? oversizeMessage("receipt", receipt) : "";
    if (tooLarge) {
      setMessage(message, tooLarge, "error");
      return;
    }
    const body = Object.fromEntries(formData.entries());
    delete body.receipt;
    setMessage(message, "Mengirim konfirmasi...", "");
    setBusy(form, true);
    state.premiumBusyId = String(body.order_id || "");
    try {
      body.action = "confirm_premium_payment";
      const headers = await Auth.getAuthHeaders();
      if (receipt && receipt.name) {
        setMessage(message, "Mengunggah bukti transfer...", "");
        const upload = new FormData();
        upload.append("order_id", body.order_id || "");
        upload.append("receipt", receipt);
        const uploadResponse = await fetch("/premium-receipt-upload", {
          method: "POST",
          headers,
          body: upload,
        });
        const uploadPayload = await readProfileJson(uploadResponse, "Bukti transfer belum bisa diunggah.");
        if (!uploadPayload.success) throw new Error(uploadPayload.message || "Bukti transfer belum bisa diunggah.");
        const uploadedAsset = uploadPayload.asset || {};
        const uploadedId = typeof uploadedAsset.id === "string" ? uploadedAsset.id.trim() : "";
        if (!uploadedId) throw new Error("Bukti transfer belum bisa diunggah.");
        if (uploadedAsset.order_id && String(uploadedAsset.order_id) !== String(body.order_id || "")) {
          throw new Error("Bukti transfer tidak cocok dengan tagihan ini.");
        }
        body.proof_asset_id = uploadedId;
      }
      setMessage(message, "Mengirim konfirmasi...", "");
      const response = await fetch("/profile-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const payload = await readProfileJson(response, "Konfirmasi belum bisa dikirim.");
      if (!payload.success) throw new Error(payload.message || "Konfirmasi belum bisa dikirim.");
      if (payload.premium_membership) state.data.premium_membership = payload.premium_membership;
      state.premiumMessage = { type: "success", text: payload.message || "Konfirmasi pembayaran sudah dikirim." };
      await loadProfile();
    } catch (error) {
      setMessage(message, error.message || "Konfirmasi belum bisa dikirim.", "error");
    } finally {
      state.premiumBusyId = "";
      setBusy(form, false);
      render();
    }
  }

  async function readProfileJson(response, fallbackMessage) {
    return window.FranchiseFetch.readJson(response, fallbackMessage || "Permintaan profil gagal.");
  }

  function parseLocationRows(value) {
    return String(value || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 24)
      .map((line) => {
        const parts = line.split("|").map((part) => part.trim());
        return {
          city: parts[0] || "",
          location_type: parseLocationType(parts[1]),
          province: parts[2] || "",
        };
      })
      .filter((row) => row.city.length >= 2);
  }

  function parseLocationType(value) {
    const normalized = String(value || "").trim().toLowerCase();
    if (["kantor", "head office", "headoffice", "office", "pusat"].includes(normalized)) return "head_office";
    if (["outlet", "gerai", "cabang"].includes(normalized)) return "outlet";
    if (["asal", "origin", "kota asal"].includes(normalized)) return "origin";
    return "available_area";
  }

})(window, document);
