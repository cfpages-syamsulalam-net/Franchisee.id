(function () {
  var utils = window.FranchiseDashboardUtils;
  if (!utils) throw new Error("Dashboard utilities belum tersedia.");

  function createOperations(options) {
    options = options || {};

    function isAdmin() {
      return Boolean(options.isAdmin && options.isAdmin());
    }

    function dashboardState() {
      return options.getDashboardState ? options.getDashboardState() : null;
    }

    function bind() {
      if (options.editForm) {
        options.editForm.addEventListener("submit", submitEditSuggestion);
      }
      if (options.addEditFieldButton) {
        options.addEditFieldButton.addEventListener("click", function () {
          addEditFieldRow("phone", "");
        });
      }
      if (options.listingSelect) {
        options.listingSelect.addEventListener("change", refreshFieldOldValues);
      }
      if (options.locationListingSelect) {
        options.locationListingSelect.addEventListener("change", renderSelectedLocationRows);
      }
      if (options.locationForm) {
        options.locationForm.addEventListener("submit", submitLocationUpdate);
      }
      if (options.refreshQualityButton) {
        options.refreshQualityButton.addEventListener("click", refreshQualityChecks);
      }
      if (options.brandProofSearchBtn) {
        options.brandProofSearchBtn.addEventListener("click", function () {
          brandProofOffset = 0;
          searchBrandProofs(options.brandProofSearch ? options.brandProofSearch.value : "", { offset: 0, state: options.brandProofStateFilter ? options.brandProofStateFilter.value : "" });
        });
      }
      if (options.brandProofStateFilter) {
        options.brandProofStateFilter.addEventListener("change", function () {
          brandProofOffset = 0;
          searchBrandProofs(options.brandProofSearch ? options.brandProofSearch.value : "", { offset: 0, state: options.brandProofStateFilter.value });
        });
      }
      if (options.brandProofPrev) {
        options.brandProofPrev.addEventListener("click", function () {
          var nextOff = Math.max(0, brandProofOffset - brandProofLimit);
          searchBrandProofs(appliedProofFilters().query, { offset: nextOff, state: appliedProofFilters().state });
        });
      }
      if (options.brandProofNext) {
        options.brandProofNext.addEventListener("click", function () {
          var nextOff = brandProofOffset + brandProofLimit;
          searchBrandProofs(appliedProofFilters().query, { offset: nextOff, state: appliedProofFilters().state });
        });
      }
      if (options.brandProofRows) {
        options.brandProofRows.addEventListener("click", function (event) {
          var retry = event.target.closest("[data-bp-retry]");
          if (retry) {
            retryBrandProofs(retry);
            return;
          }
          var btn = event.target.closest("[data-bp-withdraw]");
          if (!btn) return;
          var proofId = btn.getAttribute("data-bp-withdraw") || "";
          var version = btn.getAttribute("data-bp-version") || "";
          var reason = options.brandProofReasonSelect ? options.brandProofReasonSelect.value : "admin_error";
          withdrawBrandProofAction(proofId, version, reason);
        });
      }
    }

    var brandProofOffset = 0;
    var brandProofLimit = 20;
    var brandProofTotal = 0;
    // The latest search number, the page on screen and the signed-in person and roles it was read for.
    var brandProofSearchSeq = 0;
    var brandProofPage = null;
    var brandProofViewer = null;
    // The latest submitted read, whether or not it has answered. Text only typed into the controls is not part of it.
    var brandProofRead = null;

    function submittedProofRead(dashboard) {
      return brandProofRead && brandProofRead.dashboard === dashboard ? brandProofRead : null;
    }

    function proofViewer(data) {
      var user = data && data.user;
      return user ? String(user.id || "") + "|" + (user.roles || []).join(",") : "";
    }

    function appliedProofFilters() {
      return (brandProofPage && brandProofPage.filters) || { query: "", state: "" };
    }

    // Only the enabled button now on screen may read, and everything it sends comes from the page it was drawn for.
    function retryBrandProofs(button) {
      var page = brandProofPage || {};
      if (button.disabled || button !== options.brandProofRows.querySelector("[data-bp-retry]")
        || button.getAttribute("data-bp-retry") !== String(page.seq || 0)) return;
      var filters = page.filters || { query: "", state: "" };
      searchBrandProofs(filters.query, { state: filters.state, offset: page.offset || 0, limit: page.limit || 20 });
    }

    // A read that a full reload dropped never fills its waiting view, so that view gets an enabled retry for it.
    function restoreProofRetry(dashboard, page) {
      if (!dashboard || dashboardState() !== dashboard || !isAdmin()
        || !page || !page.loading || dashboard.brand_proofs !== page
        || brandProofPage !== page || page.seq !== brandProofSearchSeq) return;
      dashboard.brand_proofs = Object.assign({}, page, { loading: false });
      renderBrandProofsPanel(dashboard.brand_proofs);
    }

    function clearProofControls() {
      if (options.brandProofSearch) options.brandProofSearch.value = "";
      if (options.brandProofStateFilter) options.brandProofStateFilter.value = "";
    }

    // Nothing read for one viewer stays for the next, and no request still under way may fill the panel.
    function resetBrandProofs() {
      brandProofSearchSeq += 1;
      brandProofOffset = 0;
      brandProofLimit = 20;
      brandProofTotal = 0;
      brandProofPage = null;
      brandProofViewer = null;
      brandProofRead = null;
      clearProofControls();
      if (options.brandProofReasonSelect) options.brandProofReasonSelect.value = "mark_cancelled_or_transferred";
      if (options.brandProofRows) options.brandProofRows.innerHTML = "";
      if (options.brandProofPrev) options.brandProofPrev.disabled = true;
      if (options.brandProofNext) options.brandProofNext.disabled = true;
      if (options.brandProofPageInfo) options.brandProofPageInfo.textContent = "-";
      if (options.brandProofSection) options.brandProofSection.hidden = true;
      var state = dashboardState();
      if (state && state.brand_proofs) state.brand_proofs = null;
    }

    // Lists carry no private detail. It appears only after a record is selected, for the version that was listed.
    function detailFor(kind, row) {
      var state = dashboardState();
      var detail = state && state.review_details && state.review_details[kind + ":" + row.id];
      return detail && detail.row_version === row.version ? detail : null;
    }

    // Approval ticks the reviewer removed, by suggestion, for the version they were looking at.
    var choices = {};

    function rememberChoices(container) {
      if (!container) return;
      var seen = {};
      container.querySelectorAll("[data-review-field-select]").forEach(function (box) {
        var id = box.getAttribute("data-suggestion-id");
        if (!seen[id]) seen[id] = choices[id] = { version: box.getAttribute("data-choice-version"), unchecked: {} };
        if (!box.checked) seen[id].unchecked[box.getAttribute("value")] = true;
      });
    }

    function isUnchecked(row, fieldName) {
      var kept = choices[row.id];
      if (kept && kept.version !== String(row.version || "")) {
        delete choices[row.id];
        return false;
      }
      return Boolean(kept && Object.prototype.hasOwnProperty.call(kept.unchecked, fieldName));
    }

    function detailRowAttr(kind, row) {
      return ' data-detail-row="' + utils.escapeAttr(kind + ":" + row.id) + '"';
    }

    function staleFor(kind, row) {
      var state = dashboardState();
      return state && state.stale_details ? utils.staleMark(state.stale_details, kind, row) : null;
    }

    function detailButton(kind, row) {
      var mark = staleFor(kind, row);
      if (mark) return utils.renderStaleDetail(mark);
      return '<button type="button" class="dash-pill-action" data-detail-kind="' + utils.escapeAttr(kind) +
        '" data-detail-id="' + utils.escapeAttr(row.id) + '" data-detail-version="' + utils.escapeAttr(row.version || "") + '">Lihat detail</button>';
    }

    function bindDetailButtons(container) {
      if (!container) return;
      container.querySelectorAll("[data-refresh-dashboard]").forEach(function (button) {
        button.addEventListener("click", function () { options.reloadDashboard(); });
      });
      container.querySelectorAll("[data-detail-kind]").forEach(function (button) {
        button.addEventListener("click", function () {
          if (!options.loadDetail) return;
          button.disabled = true;
          // A read that fails leaves this button where it was, so it can be pressed again.
          Promise.resolve(options.loadDetail(button.getAttribute("data-detail-kind"), button.getAttribute("data-detail-id"), button.getAttribute("data-detail-version")))
            .catch(function (error) { if (options.setStatus) options.setStatus(error.message, true); })
            .then(function () { if (button.isConnected !== false) button.disabled = false; });
        });
      });
    }

    function render(data) {
      data = data || {};
      renderRoleCopy();
      // Review panels render independently so one failed tab cannot hide them.
      try { renderBrandSubmissions(data.pending_brand_submissions || {}); } catch (error) { reportPanelError(options.brandSubmissionRows, error); }
      try { renderListingReports(data.listing_reports || {}); } catch (error) { reportPanelError(options.listingReportRows, error); }
      try { renderClaims(data.pending_claims || {}); } catch (error) { reportPanelError(options.claimRows, error); }
      try { renderQuality(data.data_quality || []); } catch (error) { reportPanelError(options.qualityRows, error); }
      try { renderListingOptions(data.editable_listings || []); } catch (error) { reportPanelError(options.listingSelect, error); }
      try { ensureEditFieldRows(); } catch (_error) { /* optional editor */ }
      try { renderEditSuggestions(data.edit_suggestions || { summary: {}, pending: [] }); } catch (error) { reportPanelError(options.editRows, error); }
      try { renderBrandProofsPanel(data.brand_proofs); } catch (error) { reportPanelError(options.brandProofRows, error); }
    }

    function renderBrandProofsPanel(payload) {
      var viewer = proofViewer(dashboardState());
      if (!isAdmin()) {
        resetBrandProofs();
        return;
      }
      if (brandProofViewer !== null && brandProofViewer !== viewer) {
        // The page handed in was read for this viewer; only what an earlier one left behind is dropped.
        var state = dashboardState();
        var fresh = state && state.brand_proofs;
        resetBrandProofs();
        if (state) state.brand_proofs = fresh;
      }
      brandProofViewer = viewer;
      if (!options.brandProofRows) return;
      if (options.brandProofSection) options.brandProofSection.hidden = false;
      var list = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.items) ? payload.items : null);
      var page = payload && !Array.isArray(payload) ? payload : null;
      // A new page without filters is the default one: controls still naming an earlier search are cleared.
      if (page !== brandProofPage && !(page && page.filters)) {
        clearProofControls();
        brandProofRead = null;
      }
      brandProofPage = page;
      if (!list) {
        brandProofTotal = 0;
        if (options.brandProofPrev) options.brandProofPrev.disabled = true;
        if (options.brandProofNext) options.brandProofNext.disabled = true;
        if (options.brandProofPageInfo) options.brandProofPageInfo.textContent = "-";
        // The warning belongs to this view, so whatever replaces the view removes it. While a read is out there is
        // nothing to retry: the view says it is loading, and under the warning the button is disabled.
        var warned = Boolean(payload && payload.refreshFailed);
        var loading = Boolean(payload && payload.loading);
        var notice = warned ? "Label bukti merek sudah dicabut, tetapi daftar belum bisa dimuat ulang. "
          : (loading ? "Memuat daftar bukti merek..." : "Daftar bukti merek belum bisa dimuat. ");
        var retry = loading && !warned ? ""
          : '<button type="button" class="dash-btn" data-bp-retry="' + Number((payload && payload.seq) || 0) + '"'
            + (loading ? " disabled" : "") + '>Coba lagi</button>';
        options.brandProofRows.innerHTML = '<tr><td colspan="5" class="dash-empty">' + notice + retry + '</td></tr>';
        return;
      }
      if (page) {
        brandProofLimit = Number(page.limit || brandProofLimit || 20);
        brandProofOffset = Number(page.offset || 0);
        brandProofTotal = Number(page.total !== undefined ? page.total : list.length);
      } else {
        brandProofTotal = list.length;
      }
      if (options.brandProofPrev) options.brandProofPrev.disabled = brandProofOffset <= 0;
      if (options.brandProofNext) options.brandProofNext.disabled = (brandProofOffset + list.length) >= brandProofTotal;
      if (options.brandProofPageInfo) {
        options.brandProofPageInfo.textContent = brandProofTotal
          ? ((brandProofOffset + 1) + "-" + (brandProofOffset + list.length) + " / " + brandProofTotal)
          : "0";
      }
      if (!list.length) {
        options.brandProofRows.innerHTML = '<tr><td colspan="5" class="dash-empty">Tidak ada bukti merek.</td></tr>';
        return;
      }
      options.brandProofRows.innerHTML = list.map(function (row) {
        var canWithdraw = row.state === "granted";
        var btn = canWithdraw
          ? '<button type="button" class="dash-btn dash-btn-danger" data-bp-withdraw="' + utils.escapeAttr(row.id || "") + '" data-bp-version="' + utils.escapeAttr(row.version || "") + '">Cabut label</button>'
          : "";
        return '<tr>'
          + '<td>' + utils.escapeHtml(row.cert_brand_name || row.target_slug || "-") + '</td>'
          + '<td>' + utils.escapeHtml(row.registration_number || "-") + '</td>'
          + '<td>' + utils.escapeHtml(row.state || "-") + '</td>'
          + '<td>' + utils.escapeHtml(row.decision_at || row.updated_at || "-") + '</td>'
          + '<td>' + btn + '</td>'
          + '</tr>';
      }).join("");
    }

    async function searchBrandProofs(query, opts) {
      var dashboard = dashboardState();
      if (!isAdmin() || !dashboard) return;
      opts = opts || {};
      var offset = Number.isInteger(opts.offset) && opts.offset >= 0 ? opts.offset : brandProofOffset;
      var limit = Number.isInteger(opts.limit) && opts.limit >= 1 && opts.limit <= 50 ? opts.limit : brandProofLimit;
      var filters = {
        query: String(query || "").trim().slice(0, 40),
        state: typeof opts.state === "string" ? opts.state.trim() : ""
      };
      // Only the latest search, for the same dashboard and a sign-in that is still an admin, may change the panel.
      var read = brandProofRead = {
        dashboard: dashboard, seq: ++brandProofSearchSeq, query: filters.query, state: filters.state, limit: limit, offset: offset
      };
      var viewer = proofViewer(dashboard);
      var signedIn = options.captureSignIn ? options.captureSignIn() : null;
      function current() {
        return read.seq === brandProofSearchSeq && (!signedIn || signedIn()) && isAdmin()
          && dashboardState() === dashboard && proofViewer(dashboard) === viewer;
      }
      // A retry on screen, or an earlier waiting view, belongs to an earlier read: this one takes its place.
      if (read.seq === brandProofSearchSeq && options.brandProofRows
        && ((brandProofPage && brandProofPage.loading) || options.brandProofRows.querySelector("[data-bp-retry]"))) {
        dashboard.brand_proofs = {
          unavailable: true, unanswered: true, loading: true, offset: offset, limit: limit, seq: read.seq, filters: filters
        };
        renderBrandProofsPanel(dashboard.brand_proofs);
      }
      // A reload can drop this answer. If it arrives while its waiting view is still up, that view gets its retry.
      function dropped() {
        if (brandProofPage && brandProofPage.seq === read.seq) restoreProofRetry(dashboard, brandProofPage);
      }
      var page;
      try {
        var payload = await options.postDashboardAction({
          action: "list_brand_proofs",
          query: filters.query,
          state: filters.state,
          limit: limit,
          offset: offset
        });
        if (!current()) return dropped();
        if (!payload || !Array.isArray(payload.items) || !Number.isSafeInteger(payload.total)) {
          throw new Error("Daftar bukti merek tidak bisa dibaca.");
        }
        page = { items: payload.items, total: payload.total, limit: limit, offset: offset, filters: filters };
      } catch (error) {
        if (!current()) return dropped();
        page = { unavailable: true, offset: offset, limit: limit, seq: read.seq, filters: filters };
        brandProofOffset = offset;
        if (options.setStatus) options.setStatus((error && error.message) || "Daftar bukti merek gagal dimuat.", true);
      }
      dashboard.brand_proofs = page;
      renderBrandProofsPanel(page);
    }

    async function withdrawBrandProofAction(proofId, expectedVersion, reasonCode) {
      if (!isAdmin()) return;
      var validReasons = [
        "mark_cancelled_or_transferred",
        "forged_or_invalid_evidence",
        "authorization_revoked",
        "policy_compromised",
        "dispute_pending",
        "admin_error"
      ];
      if (!reasonCode || validReasons.indexOf(reasonCode) === -1) {
        if (options.setStatus) options.setStatus("Pilih alasan pencabutan yang valid.", true);
        return;
      }
      if (typeof window !== "undefined" && typeof window.confirm === "function") {
        var ok = window.confirm("Cabut tanda kecocokan nama ini? Listing tetap tayang tanpa tanda.");
        if (!ok) return;
      }
      // The answer may only change the dashboard it was sent from, for the same sign-in.
      var dashboard = dashboardState();
      var signedIn = options.captureSignIn ? options.captureSignIn() : null;
      function current() {
        return (!signedIn || signedIn()) && dashboardState() === dashboard;
      }
      try {
        var res = await options.postDashboardAction({
          action: "withdraw_brand_proof",
          proof_id: proofId,
          expected_version: expectedVersion,
          reason_code: reasonCode
        });
        if (!current()) return;
        if (!res || res.success === false) {
          if (options.setStatus) options.setStatus((res && res.error) || "Pencabutan bukti merek gagal.", true);
          return;
        }
      } catch (error) {
        if (!current()) return;
        if (options.setStatus) options.setStatus((error && error.message) || "Pencabutan bukti merek gagal.", true);
        return;
      }
      if (options.setStatus) options.setStatus("Label bukti merek berhasil dicabut. Listing tetap tayang.", false);
      await refreshAfterWithdrawal(dashboard);
    }

    // The withdrawal is already done, so a failed refresh offers a new read of the list and never a second send.
    async function refreshAfterWithdrawal(dashboard) {
      if (!options.reloadDashboard) return;
      // Taken before the reload: the read last submitted, else the page on screen, which starts as the default list.
      var shown = brandProofPage;
      var applied = appliedProofFilters();
      var before = submittedProofRead(dashboard)
        || { query: applied.query, state: applied.state, limit: brandProofLimit, offset: brandProofOffset };
      var sentBefore = brandProofSearchSeq;
      try {
        await options.reloadDashboard();
      } catch (_error) {
        // The reload throws only for the latest read by the same sign-in; the sign-in check taken before it cannot
        // be used here, because starting a reload ends it. A reset or a newer dashboard says nothing.
        if (dashboardState() !== dashboard) return;
        // A later read that already answered owns both the page and the message.
        if (brandProofPage !== shown && !(brandProofPage && brandProofPage.unanswered)) return;
        // A search sent after the reload began is still out: it keeps its number, so its answer replaces this view,
        // and there is nothing to retry until then. One sent earlier was dropped by the reload.
        var read = submittedProofRead(dashboard) || before;
        var pending = read.seq > sentBefore;
        brandProofOffset = read.offset;
        brandProofLimit = read.limit;
        if (options.brandProofSearch) options.brandProofSearch.value = read.query;
        if (options.brandProofStateFilter) options.brandProofStateFilter.value = read.state;
        dashboard.brand_proofs = {
          unavailable: true, refreshFailed: true, unanswered: pending, loading: pending,
          offset: read.offset, limit: read.limit, seq: read.seq, filters: { query: read.query, state: read.state }
        };
        renderBrandProofsPanel(dashboard.brand_proofs);
      }
    }

    function reportPanelError(target, error) {
      if (!target) return;
      target.innerHTML = '<tr><td colspan="4" class="dash-empty">Panel ini gagal dimuat. Muat ulang dashboard untuk mencoba lagi.</td></tr>';
      if (options.setStatus) options.setStatus((error && error.message) || "Sebagian panel review gagal dimuat.", true);
    }

    function normalizeReviewPayload(payload, key) {
      if (Array.isArray(payload)) {
        return { summary: { pending_count: payload.length, oldest_age_minutes: null }, pending: payload, history: [], next_cursor: null, exceptions: { count: 0, items: [], next_cursor: null } };
      }
      return {
        summary: (payload && payload.summary) || { pending_count: 0, oldest_age_minutes: null },
        pending: (payload && Array.isArray(payload[key])) ? payload[key] : [],
        history: (payload && Array.isArray(payload.history)) ? payload.history : [],
        next_cursor: payload && payload.next_cursor ? payload.next_cursor : null,
        exceptions: (payload && payload.exceptions && typeof payload.exceptions === "object")
          ? {
            count: Number(payload.exceptions.count || 0),
            items: Array.isArray(payload.exceptions.items) ? payload.exceptions.items : [],
            next_cursor: payload.exceptions.next_cursor || null,
          }
          : { count: 0, items: [], next_cursor: null },
      };
    }

    function formatAge(minutes) {
      if (minutes === null || minutes === undefined) return "-";
      var value = Number(minutes);
      if (!Number.isFinite(value) || value < 0) return "-";
      if (value < 60) return value + " menit";
      if (value < 1440) return Math.floor(value / 60) + " jam";
      return Math.floor(value / 1440) + " hari";
    }

    function renderRoleCopy() {
      if (options.editPanelTitle) options.editPanelTitle.textContent = isAdmin() ? "Edit Listing Langsung" : "Listing Edit Suggestions";
      if (options.editPanelCopy) {
        options.editPanelCopy.textContent = isAdmin()
          ? "Admin bisa memperbaiki data listing dan menerapkannya langsung."
          : "Staff menyiapkan perubahan; admin menyetujui sebelum tampil.";
      }
      if (options.editHelp) {
        options.editHelp.textContent = isAdmin()
          ? "Perubahan admin langsung tersimpan dan masuk antrean publish."
          : "Perubahan staff masuk review admin sebelum tampil.";
      }
      if (options.editSubmitButton) {
        var label = isAdmin() ? "Terapkan edit langsung" : "Kirim saran edit";
        options.editSubmitButton.setAttribute("aria-label", label);
        options.editSubmitButton.setAttribute("data-fr-tooltip", label);
        options.editSubmitButton.innerHTML = '<i class="' + (isAdmin() ? "fas fa-save" : "fas fa-paper-plane") + '" aria-hidden="true"></i>';
      }
      if (options.locationSubmit) {
        options.locationSubmit.disabled = !isAdmin();
        options.locationSubmit.setAttribute("aria-label", isAdmin() ? "Simpan area listing" : "Login admin dibutuhkan");
        options.locationSubmit.setAttribute("data-fr-tooltip", isAdmin() ? "Simpan area listing" : "Login admin dibutuhkan");
      }
      if (options.locationHelp) {
        options.locationHelp.textContent = isAdmin()
          ? "Gunakan format: kota | jenis | provinsi. Jenis: area, outlet, kantor, asal."
          : "Staff bisa melihat area listing. Login admin dibutuhkan untuk menyimpan perubahan.";
      }
    }

    function renderQuality(rows) {
      if (!options.qualityRows) return;
      if (!rows.length) {
        options.qualityRows.innerHTML = '<tr><td colspan="4" class="dash-empty">Tidak ada warning prioritas.</td></tr>';
        return;
      }
      options.qualityRows.innerHTML = rows.map(function (row) {
        var quickEditLabel = isAdmin() ? "Edit langsung" : "Buat saran edit";
        return '<tr>' +
          '<td><a href="' + utils.escapeAttr(row.public_url) + '" target="_blank" rel="noopener">' + utils.escapeHtml(row.brand_name) + '</a></td>' +
          '<td>' + utils.escapeHtml(row.category || "-") + '</td>' +
          '<td>' + row.warnings.map(function (warning) { return '<span class="dash-badge">' + utils.escapeHtml(warning) + '</span>'; }).join(" ") + '</td>' +
          '<td>' + utils.renderActionToolbar([
            utils.renderActionButton({
              label: quickEditLabel,
              icon: isAdmin() ? "fas fa-pen-to-square" : "fas fa-pen",
              attrs: {
                "data-quick-edit": "",
                "data-franchise-id": row.id,
                "data-brand": row.brand_name,
                "data-warnings": row.warnings.join(",")
              }
            })
          ], "Aksi data quality") + '</td>' +
        '</tr>';
      }).join("");

      options.qualityRows.querySelectorAll("[data-quick-edit]").forEach(function (button) {
        button.addEventListener("click", function () {
          seedEditSuggestion(button);
        });
      });
    }

    function brandRowHtml(summaryRow) {
      var waiting = 'Menunggu verifikasi kepemilikan. Diajukan ' + utils.escapeHtml(summaryRow.review_created_at || summaryRow.created_at) + ' (' + utils.escapeHtml(formatAge(summaryRow.age_minutes)) + ' lalu).';
      var row = detailFor("brand", summaryRow);
      if (!row) {
        return '<li' + detailRowAttr("brand", summaryRow) + '><strong>' + utils.escapeHtml(summaryRow.brand_name) + '</strong><span>' + waiting + '</span>' + detailButton("brand", summaryRow) + '</li>';
      }
      var tools = [];
      if (isAdmin() && row.status === "pending") {
        if (Number(row.has_declaration || 0) === 1) {
          tools.push(utils.renderActionButton({ label: "Setujui brand", icon: "fas fa-check", tone: "success", attrs: {
            "data-review-brand": "", "data-review-id": row.id, "data-decision": "approve",
            "data-review-version": row.version || ""
          } }));
        } else {
          tools.push('<span class="dash-pill-action" data-declaration-pending>Menunggu pernyataan pemohon</span>');
        }
        tools.push(utils.renderActionButton({ label: "Tolak brand", icon: "fas fa-times", tone: "danger", attrs: {
          "data-review-brand": "", "data-review-id": row.id, "data-decision": "reject",
          "data-review-version": row.version || ""
        } }));
        tools.push(utils.renderPillActionButton({ label: "Minta bukti merek", icon: "fas fa-file-signature", tone: "warning", attrs: {
          "data-trademark-action": "request", "data-review-id": row.id,
          "data-review-version": row.version || ""
        } }));
        if (row.trademark_notice) {
          tools.push(utils.renderPillActionButton({ label: "Hapus permintaan bukti merek", icon: "fas fa-eraser", tone: "danger", attrs: {
            "data-trademark-action": "clear", "data-review-id": row.id,
            "data-review-version": row.version || ""
          } }));
        }
      }
      var actions = tools.length ? utils.renderActionToolbar(tools, "Review brand baru") : '<span>Keputusan hanya untuk admin.</span>';
      var fields = [
        ["Pengaju", row.applicant_email || row.applicant_name], ["Perusahaan", row.company_name],
        ["PIC", row.pic_name], ["Email", row.email_contact], ["WhatsApp", row.whatsapp],
        ["NIB (pengakuan)", row.nib_number], ["HAKI (pengakuan)", row.haki_number],
        ["Situs (pengakuan)", row.website_url]
      ].filter(function (entry) { return entry[1]; }).map(function (entry) {
        return '<span>' + utils.escapeHtml(entry[0]) + ': ' + utils.escapeHtml(entry[1]) + '</span>';
      }).join('');
      var notice = row.trademark_notice
        ? '<span class="dash-review-notice"><strong>Permintaan bukti merek aktif:</strong> ' + utils.escapeHtml(row.trademark_notice) + '</span>'
        : '';
      return '<li' + detailRowAttr("brand", summaryRow) + '><strong>' + utils.escapeHtml(row.brand_name) + '</strong>' + fields +
        '<span>' + waiting + '</span>' +
        notice + actions + '</li>';
    }

    function renderBrandSubmissions(payload) {
      if (!options.brandSubmissionRows) return;
      var review = normalizeReviewPayload(payload, "pending");
      var rows = review.pending || [];
      var history = review.history || [];
      var summary = review.summary || {};
      var exceptionsMeta = review.exceptions || { count: 0, items: [], next_cursor: null };
      var exceptions = Array.isArray(exceptionsMeta.items) ? exceptionsMeta.items : [];
      var exceptionCount = Number(exceptionsMeta.count || exceptions.length || 0);
      var exceptionNext = exceptionsMeta.next_cursor
        ? '<button type="button" class="dash-pill-action" data-exception-next="' + utils.escapeAttr(exceptionsMeta.next_cursor) + '">Muat pengecualian berikutnya</button>'
        : '';
      var exceptionHtml = exceptions.length
        ? '<li class="dash-review-history"><strong>Pengecualian (tidak bisa diputuskan di antrean)</strong>' + exceptions.map(function (item) {
          var itemId = item.id || item.review_id || "";
          var reasonText = item.reason_label || item.reason || "exception";
          return '<span>' + utils.escapeHtml(item.brand_name || item.franchise_id) + ' · ' + utils.escapeHtml(reasonText) + ' · ' + utils.escapeHtml(itemId) + '</span>';
        }).join('') + exceptionNext + '</li>'
        : '';
      var summaryHtml = '<li class="dash-review-summary"><strong>' + Number(summary.pending_count || 0).toLocaleString("id-ID") + ' menunggu review</strong>' +
        '<span>Terlama: ' + utils.escapeHtml(formatAge(summary.oldest_age_minutes)) + ' (' + utils.escapeHtml(summary.oldest_pending_at || "-") + ')</span>' +
        (exceptionCount > 0 ? '<span>Pengecualian: ' + exceptionCount + '</span>' : '') + '</li>';
      if (!rows.length) {
        options.brandSubmissionRows.innerHTML = summaryHtml + '<li><strong>Tidak ada pendaftaran menunggu review</strong></li>' + exceptionHtml + renderBrandHistory(history);
        bindBrandActions();
        return;
      }
      var pendingHtml = rows.map(brandRowHtml).join("");
      var next = review.next_cursor
        ? '<li><button type="button" class="dash-pill-action" data-brand-next="' + utils.escapeAttr(review.next_cursor) + '">Muat pendaftaran berikutnya</button></li>'
        : '';
      options.brandSubmissionRows.innerHTML = summaryHtml + pendingHtml + next + exceptionHtml + renderBrandHistory(history);
      bindBrandActions();
    }

    function renderListingReports(payload) {
      if (!options.listingReportRows) return;
      var summary = (payload && payload.summary) || {};
      if (options.listingReportCount) {
        options.listingReportCount.textContent = String(Number(summary.pending_count || 0));
      }
      if (options.listingHoldCount) {
        options.listingHoldCount.textContent = String(Number(summary.hold_count || 0));
      }
      if (!isAdmin()) {
        options.listingReportRows.innerHTML = '<li><span>Hanya admin yang dapat melihat laporan penawaran.</span></li>';
        if (options.listingHoldRows) options.listingHoldRows.innerHTML = '<li><span>Hanya admin yang dapat melihat penahanan aktif.</span></li>';
        return;
      }
      renderListingReportRows(payload);
      renderListingHolds(payload);
      bindListingReportActions();
    }

    var REPORT_REASONS = {
      merek_tanpa_izin: "Merek digunakan tanpa izin",
      informasi_menyesatkan: "Informasi menyesatkan",
      lainnya: "Lainnya"
    };

    function reportRowHtml(summaryRow) {
      var row = detailFor("report", summaryRow);
      if (!row) {
        return '<li data-report-row="' + utils.escapeAttr(summaryRow.id) + '"' + detailRowAttr("report", summaryRow) + '>' +
          '<strong>' + utils.escapeHtml(summaryRow.brand_name || summaryRow.franchise_id) + '</strong>' +
          '<span>Diterima ' + utils.escapeHtml(summaryRow.created_at || "") + '</span>' +
          (Number(summaryRow.held || 0) === 1 ? '<span><strong>Disembunyikan dari direktori.</strong></span>' : '') +
          detailButton("report", summaryRow) + '</li>';
      }
      var held = Number(row.held || 0) === 1;
      var tools = [];
      var reportAttrs = {
        "data-report-id": row.id,
        "data-report-publication-id": row.publication_id || "",
        "data-report-slug": row.slug || "",
        "data-report-status": row.publication_status || ""
      };
      if (row.publication_status === "published" && !held) {
        tools.push(utils.renderActionButton({ label: "Sembunyikan penawaran", icon: "fas fa-eye-slash", tone: "danger", attrs: Object.assign({ "data-report-action": "hide" }, reportAttrs) }));
      }
      tools.push(utils.renderActionButton({ label: "Tutup laporan", icon: "fas fa-check", tone: "warning", attrs: Object.assign({ "data-report-action": "dismiss" }, reportAttrs) }));
      var heldCopy = held ? '<span><strong>Disembunyikan dari direktori.</strong></span>' : '';
      return '<li data-report-row="' + utils.escapeAttr(row.id) + '"' + detailRowAttr("report", summaryRow) + '>' +
        '<strong>' + utils.escapeHtml(row.brand_name || row.franchise_id) + '</strong>' +
        '<span>Alasan: ' + utils.escapeHtml(REPORT_REASONS[row.reason] || row.reason) + '</span>' +
        '<span>Penjelasan: ' + utils.escapeHtml(row.detail || "") + '</span>' +
        '<span>Halaman: /peluang-usaha/' + utils.escapeHtml(row.slug || "") + ' · status ' + utils.escapeHtml(row.publication_status || "") + '</span>' +
        heldCopy +
        utils.renderActionToolbar(tools, "Laporan penawaran") +
        '</li>';
    }

    function reportHistoryHtml(row) {
      var detail = detailFor("report", row);
      return '<span' + detailRowAttr("report", row) + '>' + utils.escapeHtml(row.brand_name || row.franchise_id) + ' · ' +
        (detail ? utils.escapeHtml(REPORT_REASONS[detail.reason] || detail.reason || "") + ' · ' + utils.escapeHtml(detail.detail || "") + ' · ' : '') +
        utils.escapeHtml(row.handled_at || "") + (detail ? '' : ' ' + detailButton("report", row)) + '</span>';
    }

    function renderListingReportRows(payload) {
      if (!options.listingReportRows) return;
      var rows = (payload && Array.isArray(payload.pending)) ? payload.pending : [];
      var history = (payload && Array.isArray(payload.history)) ? payload.history : [];
      var rowsHtml = rows.length
        ? rows.map(reportRowHtml).join("")
        : '<li><strong>Tidak ada laporan penawaran terbuka</strong></li>';
      var next = payload && payload.next_cursor
        ? '<li><button type="button" class="dash-pill-action" data-report-next="' + utils.escapeAttr(payload.next_cursor) + '">Muat laporan berikutnya</button></li>'
        : '';
      var historyHtml = history.length ? '<li class="dash-review-history"><strong>Laporan selesai</strong>' + history.map(reportHistoryHtml).join('') + '</li>' : '';
      options.listingReportRows.innerHTML = rowsHtml + next + historyHtml;
    }

    function renderListingHolds(payload) {
      if (!options.listingHoldRows) return;
      var holds = (payload && Array.isArray(payload.holds)) ? payload.holds : [];
      if (!holds.length) {
        options.listingHoldRows.innerHTML = '<li><strong>Tidak ada penahanan aktif</strong></li>';
        return;
      }
      var holdsHtml = holds.map(function (row) {
        var delivery = row.delivery_message || "Penghapusan halaman sedang diproses.";
        var attrs = {
          "data-restore-hold": row.publication_id,
          "data-restore-slug": row.slug || "",
          "data-restore-status": row.publication_status || "hidden",
          "data-restore-report-id": row.report_id || ""
        };
        var tools = [utils.renderActionButton({ label: "Tampilkan kembali", icon: "fas fa-eye", tone: "success", attrs: attrs })];
        return '<li data-hold-row="' + utils.escapeAttr(row.publication_id) + '">' +
          '<strong>' + utils.escapeHtml(row.brand_name || row.franchise_id) + '</strong>' +
          '<span>Publikasi: ' + utils.escapeHtml(row.publication_id) + '</span>' +
          '<span>Laporan penyebab: ' + utils.escapeHtml(row.report_id || "-") + '</span>' +
          '<span>Halaman: /peluang-usaha/' + utils.escapeHtml(row.slug || "") + ' · status ' + utils.escapeHtml(row.publication_status || "") + '</span>' +
          '<span><strong>' + utils.escapeHtml(delivery) + '</strong></span>' +
          utils.renderActionToolbar(tools, "Penahanan aktif") +
          '</li>';
      }).join("");
      var next = payload && payload.next_hold_cursor
        ? '<li><button type="button" class="dash-pill-action" data-hold-next="' + utils.escapeAttr(payload.next_hold_cursor) + '">Muat penahanan berikutnya</button></li>'
        : '';
      options.listingHoldRows.innerHTML = holdsHtml + next;
    }

    function bindListingReportActions() {
      if (options.listingReportRows) bindReportRow(options.listingReportRows);
      var containers = [options.listingReportRows, options.listingHoldRows].filter(Boolean);
      containers.forEach(function (container) {
        container.querySelectorAll("[data-restore-hold]").forEach(function (button) {
          button.addEventListener("click", function () { restoreModeratedListing(button); });
        });
        container.querySelectorAll("[data-report-next]").forEach(function (button) {
          button.addEventListener("click", function () {
            if (options.loadMoreReports) options.loadMoreReports(button.getAttribute("data-report-next"));
          });
        });
        container.querySelectorAll("[data-hold-next]").forEach(function (button) {
          button.addEventListener("click", function () {
            if (options.loadMoreHolds) options.loadMoreHolds(button.getAttribute("data-hold-next"));
          });
        });
      });
    }

    async function resolveListingReport(button) {
      try {
        button.disabled = true;
        var decision = button.getAttribute("data-report-action");
        if (decision === "hide") {
          var confirmed = window.confirm("Sembunyikan penawaran ini dari direktori sekarang? Halaman publik akan dihapus setelah penerbitan berikutnya.");
          if (!confirmed) { button.disabled = false; return; }
        }
        var payload = await options.postDashboardAction({
          action: "resolve_listing_report",
          report_id: button.getAttribute("data-report-id"),
          publication_id: button.getAttribute("data-report-publication-id"),
          slug: button.getAttribute("data-report-slug"),
          expected_publication_status: button.getAttribute("data-report-status"),
          decision: decision
        });
        if (payload && payload.message && options.setStatus) options.setStatus(payload.message, false);
        await options.reloadDashboard();
      } catch (error) {
        button.disabled = false;
        options.setStatus(error.message, true);
      }
    }

    async function restoreModeratedListing(button) {
      try {
        button.disabled = true;
        var confirmed = window.confirm("Tampilkan kembali penawaran ini di direktori?");
        if (!confirmed) { button.disabled = false; return; }
        var payload = await options.postDashboardAction({
          action: "restore_moderated_listing",
          publication_id: button.getAttribute("data-restore-hold"),
          slug: button.getAttribute("data-restore-slug"),
          expected_publication_status: button.getAttribute("data-restore-status") || "hidden",
          expected_report_id: button.getAttribute("data-restore-report-id") || ""
        });
        if (payload && payload.message && options.setStatus) options.setStatus(payload.message, false);
        await options.reloadDashboard();
      } catch (error) {
        button.disabled = false;
        options.setStatus(error.message, true);
      }
    }

    function renderBrandHistory(history) {
      if (!history.length) return "";
      return '<li class="dash-review-history"><strong>Riwayat keputusan</strong>' +
        history.map(brandHistoryHtml).join("") + '</li>';
    }

    function brandHistoryHtml(row) {
      var detail = detailFor("brand", row);
      return '<span' + detailRowAttr("brand", row) + '>' + utils.escapeHtml(row.brand_name) + ' · ' + utils.escapeHtml(row.status) +
        (detail && detail.review_notes ? ' · ' + utils.escapeHtml(detail.review_notes) : '') +
        ' · ' + utils.escapeHtml(row.reviewed_at || row.review_updated_at || row.review_created_at || '') +
        (detail ? '' : ' ' + detailButton("brand", row)) + '</span>';
    }

    function bindBrandActions() {
      if (!options.brandSubmissionRows) return;
      bindBrandRow(options.brandSubmissionRows);
      options.brandSubmissionRows.querySelectorAll("[data-brand-next]").forEach(function (button) {
        button.addEventListener("click", function () {
          if (options.loadMoreBrands) options.loadMoreBrands(button.getAttribute("data-brand-next"));
        });
      });
      options.brandSubmissionRows.querySelectorAll("[data-exception-next]").forEach(function (button) {
        button.addEventListener("click", function () {
          if (options.loadMoreExceptions) options.loadMoreExceptions(button.getAttribute("data-exception-next"));
        });
      });
    }

    function bindBrandRow(container) {
      bindDetailButtons(container);
      container.querySelectorAll("[data-review-brand]").forEach(function (button) {
        button.addEventListener("click", function () { reviewBrandSubmission(button); });
      });
      container.querySelectorAll("[data-trademark-action]").forEach(function (button) {
        button.addEventListener("click", function () { trademarkAction(button); });
      });
    }

    function bindReportRow(container) {
      bindDetailButtons(container);
      container.querySelectorAll("[data-report-action]").forEach(function (button) {
        button.addEventListener("click", function () { resolveListingReport(button); });
      });
    }

    function claimRowHtml(summaryRow) {
      var waiting = 'Diajukan ' + utils.escapeHtml(summaryRow.claim_created_at || summaryRow.created_at) + ' (' + utils.escapeHtml(formatAge(summaryRow.age_minutes)) + ' lalu). Semua keterangan pengaju belum diverifikasi. Periksa kepemilikan melalui sumber independen sebelum menyetujui.';
      var row = detailFor("claim", summaryRow);
      if (!row) {
        return '<li' + detailRowAttr("claim", summaryRow) + '><strong>' + utils.escapeHtml(summaryRow.brand_name) + '</strong><span>' + waiting + '</span>' + detailButton("claim", summaryRow) + '</li>';
      }
      var actions = isAdmin()
        ? utils.renderActionToolbar([
          utils.renderActionButton({
            label: "Setujui claim",
            icon: "fas fa-check",
            tone: "success",
            attrs: {
              "data-review-claim": "",
              "data-claim-id": row.id,
              "data-decision": "approve",
              "data-review-version": row.version || ""
            }
          }),
          utils.renderActionButton({
            label: "Tolak claim",
            icon: "fas fa-times",
            tone: "danger",
            attrs: {
              "data-review-claim": "",
              "data-claim-id": row.id,
              "data-decision": "reject",
              "data-review-version": row.version || ""
            }
          })
        ], "Review claim")
        : '<span>Login admin dibutuhkan untuk approve/reject.</span>';
      var fields = [
        ['Pengaju', row.claimant_email || row.claimant_name], ['Perusahaan', row.company_name],
        ['PIC', row.pic_name], ['Email kontak', row.email_contact], ['WhatsApp', row.whatsapp],
        ['NIB (pengakuan)', row.nib_number], ['HAKI (pengakuan)', row.haki_number],
        ['Situs (pengakuan)', row.website_url]
      ].filter(function (item) { return item[1]; }).map(function (item) {
        return '<span>' + utils.escapeHtml(item[0]) + ': ' + utils.escapeHtml(item[1]) + '</span>';
      }).join('');
      return '<li' + detailRowAttr("claim", summaryRow) + '><strong>' + utils.escapeHtml(row.brand_name) + '</strong>' + fields +
        '<span>' + waiting + '</span>' + actions + '</li>';
    }

    function renderClaims(payload) {
      if (!options.claimRows) return;
      var review = normalizeReviewPayload(payload, "pending");
      var rows = review.pending || [];
      var history = review.history || [];
      var summary = review.summary || {};
      var summaryHtml = '<li class="dash-review-summary"><strong>' + Number(summary.pending_count || 0).toLocaleString("id-ID") + ' claim menunggu review</strong>' +
        '<span>Terlama: ' + utils.escapeHtml(formatAge(summary.oldest_age_minutes)) + ' (' + utils.escapeHtml(summary.oldest_pending_at || "-") + ')</span></li>';
      if (!rows.length) {
        options.claimRows.innerHTML = summaryHtml + '<li><strong>Tidak ada claim pending</strong><span>Queue claim kosong.</span></li>' +
          renderClaimHistory(history);
        bindClaimActions();
        return;
      }
      var pendingHtml = rows.map(claimRowHtml).join("");
      var next = review.next_cursor
        ? '<li><button type="button" class="dash-pill-action" data-claim-next="' + utils.escapeAttr(review.next_cursor) + '">Muat claim berikutnya</button></li>'
        : '';
      options.claimRows.innerHTML = summaryHtml + pendingHtml + next + renderClaimHistory(history);
      bindClaimActions();
    }

    function renderClaimHistory(history) {
      if (!history.length) return "";
      return '<li class="dash-review-history"><strong>Riwayat claim</strong>' +
        history.map(function (row) {
          return '<span>' + utils.escapeHtml(row.brand_name) + ' · ' + utils.escapeHtml(row.status) +
            ' · ' + utils.escapeHtml(row.reviewed_at || row.claim_updated_at || '') + '</span>';
        }).join("") + '</li>';
    }

    function bindClaimActions() {
      if (!options.claimRows) return;
      bindClaimRow(options.claimRows);
      options.claimRows.querySelectorAll("[data-claim-next]").forEach(function (button) {
        button.addEventListener("click", function () {
          if (options.loadMoreClaims) options.loadMoreClaims(button.getAttribute("data-claim-next"));
        });
      });
    }

    function bindClaimRow(container) {
      bindDetailButtons(container);
      container.querySelectorAll("[data-review-claim]").forEach(function (button) {
        button.addEventListener("click", function () {
          reviewClaim(button);
        });
      });
    }

    function renderListingOptions(rows) {
      if (!options.listingSelect) return;
      var html = '<option value="">Pilih listing...</option>' + rows.map(function (row) {
        return '<option value="' + utils.escapeAttr(row.id) + '">' + utils.escapeHtml(row.brand_name + " - " + (row.category || "Tanpa kategori")) + '</option>';
      }).join("");
      options.listingSelect.innerHTML = html;
      if (options.locationListingSelect) {
        var current = options.locationListingSelect.value;
        options.locationListingSelect.innerHTML = html;
        if (current && rows.some(function (row) { return row.id === current; })) options.locationListingSelect.value = current;
        renderSelectedLocationRows();
      }
    }

    function renderEditSuggestions(data) {
      var allPending = data.pending || [];
      var pending = allPending.filter(function (row) { return !isDocumentSuggestion(row); });
      var ocrPending = allPending.filter(isDocumentSuggestion);
      var summary = data.summary || {};
      if (options.editCount) options.editCount.textContent = pending.length.toLocaleString("id-ID") + " pending";
      if (options.ocrReviewCount) options.ocrReviewCount.textContent = ocrPending.length.toLocaleString("id-ID") + " pending";
      renderSuggestionRows(options.editRows, pending, "Tidak ada edit suggestion pending.");
      renderSuggestionRows(options.ocrReviewRows, ocrPending, "Tidak ada review OCR pending.");
      if (summary.pending !== allPending.length && options.editCount) {
        options.editCount.setAttribute("data-fr-tooltip", Number(summary.pending || allPending.length || 0).toLocaleString("id-ID") + " total review pending.");
      }
    }

    function suggestionRowHtml(summaryRow) {
      var row = detailFor("edit", summaryRow);
      if (!row) {
        return '<tr data-suggestion-row="' + utils.escapeAttr(summaryRow.id) + '"' + detailRowAttr("edit", summaryRow) + '>' +
          '<td class="dash-review-brand"><a href="' + utils.escapeAttr(summaryRow.public_url || "#") + '" target="_blank" rel="noopener">' + utils.escapeHtml(summaryRow.brand_name) + '</a>' + renderSuggestionType(summaryRow) + '</td>' +
          '<td class="dash-review-diff-cell"><span class="dash-muted">Diajukan ' + utils.escapeHtml(summaryRow.created_at || "") + '</span></td>' +
          '<td class="dash-review-reason">-</td>' +
          '<td>' + detailButton("edit", summaryRow) + '</td>' +
        '</tr>';
      }
      var actions = isAdmin()
        ? utils.renderActionToolbar([
          utils.renderActionButton({
            label: "Setujui field terpilih",
            icon: "fas fa-check",
            tone: "success",
            attrs: {
              "data-review-edit": "",
              "data-suggestion-id": row.id,
              "data-decision": "approve",
              "data-review-version": row.version || ""
            }
          }),
          utils.renderActionButton({
            label: "Tolak semua field",
            icon: "fas fa-times",
            tone: "danger",
            attrs: {
              "data-review-edit": "",
              "data-suggestion-id": row.id,
              "data-decision": "reject",
              "data-review-version": row.version || ""
            }
          })
        ], "Review edit")
        : '<span class="dash-muted">Menunggu admin.</span>';
      return '<tr data-suggestion-row="' + utils.escapeAttr(row.id) + '"' + detailRowAttr("edit", summaryRow) + '>' +
        '<td class="dash-review-brand"><a href="' + utils.escapeAttr(row.public_url || "#") + '" target="_blank" rel="noopener">' + utils.escapeHtml(row.brand_name) + '</a>' + renderSuggestionActor(row) + renderSuggestionType(row) + '</td>' +
        '<td class="dash-review-diff-cell">' + renderFieldDiff(row, row.old_value || {}, row.suggested_value || {}) + '</td>' +
        '<td class="dash-review-reason">' + utils.escapeHtml(row.reason || "-") + '</td>' +
        '<td>' + actions + '</td>' +
      '</tr>';
    }

    function renderSuggestionRows(target, pending, emptyCopy) {
      if (!target) return;
      if (!pending.length) {
        target.innerHTML = '<tr><td colspan="4" class="dash-empty">' + utils.escapeHtml(emptyCopy) + '</td></tr>';
        return;
      }

      rememberChoices(target);
      target.innerHTML = pending.map(suggestionRowHtml).join("");

      bindSuggestionRow(target);
    }

    function bindSuggestionRow(container) {
      bindDetailButtons(container);
      container.querySelectorAll("[data-review-edit]").forEach(function (button) {
        button.addEventListener("click", function () {
          reviewEditSuggestion(button);
        });
      });
    }

    function renderSuggestionType(row) {
      if (row.field_name === "ocr_enrichment_bundle") return '<span class="dash-review-source"><i class="fas fa-file-alt" aria-hidden="true"></i> OCR bundle</span>';
      if (row.field_name === "proposal_extraction") return '<span class="dash-review-source"><i class="fas fa-file-alt" aria-hidden="true"></i> Proposal</span>';
      return '<span class="dash-review-source is-manual"><i class="fas fa-pen" aria-hidden="true"></i> Manual</span>';
    }

    function renderSuggestionActor(row) {
      if (isDocumentSuggestion(row)) {
        var source = row.field_name === "ocr_enrichment_bundle" ? "OCR terstruktur" : "Ekstraksi proposal";
        return '<span class="dash-muted">Sumber: ' + utils.escapeHtml(source) + '</span>';
      }
      return '<span class="dash-muted">Diusulkan: ' + utils.escapeHtml(row.suggested_by_name || row.suggested_by_email || "staff") + '</span>';
    }

    function isDocumentSuggestion(row) {
      return row && (row.field_name === "ocr_enrichment_bundle" || row.field_name === "proposal_extraction");
    }

    function seedEditSuggestion(button) {
      var franchiseId = button.getAttribute("data-franchise-id") || "";
      var warnings = (button.getAttribute("data-warnings") || "").split(",");
      if (options.listingSelect) options.listingSelect.value = franchiseId;
      if (options.editReason) options.editReason.value = "Data quality: " + warnings.filter(Boolean).join(", ");
      renderSeededEditFields(warnings);
      openReviewTabForEdit();
      window.setTimeout(function () {
        if (options.editFieldList) {
          var firstInput = options.editFieldList.querySelector("[data-edit-value]");
          if (firstInput) firstInput.focus();
        }
      }, 0);
      if (options.setStatus) {
        options.setStatus(isAdmin() ? "Form edit langsung sudah disiapkan di tab Review." : "Form saran edit sudah disiapkan di tab Review.", false);
      }
    }

    function openReviewTabForEdit() {
      var reviewTab = document.querySelector('[data-dashboard-tab="review"]');
      if (reviewTab && reviewTab.getAttribute("aria-selected") !== "true") reviewTab.click();
      if (options.editForm && typeof options.editForm.scrollIntoView === "function") {
        options.editForm.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }

    function renderSeededEditFields(warnings) {
      var fields = [];
      if (warnings.indexOf("missing_contact") >= 0 || warnings.indexOf("suspicious_contact") >= 0) fields.push("phone");
      if (warnings.indexOf("missing_category") >= 0) fields.push("category");
      if (warnings.indexOf("missing_description") >= 0 || warnings.indexOf("likely_all_caps") >= 0) fields.push("short_desc");
      if (warnings.indexOf("missing_image") >= 0) fields.push("logo_url");
      if (warnings.indexOf("invalid_url") >= 0) fields.push("logo_url");
      if (!fields.length) fields.push("short_desc");
      clearEditFieldRows();
      fields.forEach(function (field) {
        addEditFieldRow(field, "");
      });
    }

    function ensureEditFieldRows() {
      if (!options.editFieldList) return;
      if (!options.editFieldList.children.length) addEditFieldRow("phone", "");
    }

    function clearEditFieldRows() {
      if (options.editFieldList) options.editFieldList.innerHTML = "";
    }

    function addEditFieldRow(fieldName, value) {
      if (!options.editFieldList) return;
      var fields = getEditableFields();
      var selected = fields.some(function (field) { return field.name === fieldName; }) ? fieldName : fields[0].name;
      var row = document.createElement("div");
      row.className = "dash-field-row";
      row.innerHTML = '<div class="dash-field-main">' +
        '<label>Field<select data-edit-field name="field_name">' + renderFieldOptions(selected) + '</select></label>' +
        '<label>Nilai baru<span data-edit-value-wrap></span><span class="dash-field-old" data-edit-old></span></label>' +
        '</div>' +
        '<button class="dash-icon-button dash-field-remove" type="button" data-remove-edit-field aria-label="Hapus field" data-fr-tooltip="Hapus field"><i class="fas fa-trash-alt" aria-hidden="true"></i></button>';
      options.editFieldList.appendChild(row);
      bindEditFieldRow(row, value);
    }

    function bindEditFieldRow(row, value) {
      var fieldSelect = row.querySelector("[data-edit-field]");
      var removeButton = row.querySelector("[data-remove-edit-field]");
      fieldSelect.addEventListener("change", function () {
        renderValueInput(row, "");
        refreshFieldOldValue(row);
      });
      removeButton.addEventListener("click", function () {
        if (options.editFieldList.children.length <= 1) {
          renderValueInput(row, "");
          return;
        }
        row.remove();
      });
      renderValueInput(row, value);
      refreshFieldOldValue(row);
      if (window.FranchiseTooltip && typeof window.FranchiseTooltip.refresh === "function") {
        window.FranchiseTooltip.refresh();
      }
    }

    function renderValueInput(row, value) {
      var fieldName = row.querySelector("[data-edit-field]").value;
      var field = getFieldDef(fieldName);
      var wrap = row.querySelector("[data-edit-value-wrap]");
      if (!wrap) return;

      if (field.type === "select") {
        wrap.innerHTML = '<select data-edit-value name="field_value">' + (field.options || []).map(function (option) {
          return '<option value="' + utils.escapeAttr(option) + '">' + utils.escapeHtml(option) + '</option>';
        }).join("") + '</select>';
      } else if (field.type === "textarea") {
        wrap.innerHTML = '<textarea data-edit-value name="field_value"></textarea>';
      } else {
        var inputType = field.type === "integer" || field.type === "number" ? "number" : field.type === "url" ? "url" : "text";
        var step = field.type === "number" ? ' step="0.01"' : "";
        wrap.innerHTML = '<input data-edit-value name="field_value" type="' + inputType + '"' + step + '>';
      }

      var input = wrap.querySelector("[data-edit-value]");
      if (input) input.value = value == null ? "" : value;
    }

    function refreshFieldOldValues() {
      if (!options.editFieldList) return;
      Array.from(options.editFieldList.querySelectorAll(".dash-field-row")).forEach(refreshFieldOldValue);
    }

    function refreshFieldOldValue(row) {
      var fieldName = row.querySelector("[data-edit-field]").value;
      var oldEl = row.querySelector("[data-edit-old]");
      var listing = selectedListing();
      if (!oldEl) return;
      oldEl.textContent = "Saat ini: " + formatFieldValue(fieldName, listing ? listing[fieldName] : "", getFieldDef(fieldName));
    }

    function collectEditChanges() {
      if (!options.listingSelect || !options.listingSelect.value) throw new Error("Pilih listing terlebih dahulu.");
      if (!options.editFieldList) throw new Error("Tambahkan minimal satu field.");
      var changes = {};
      Array.from(options.editFieldList.querySelectorAll(".dash-field-row")).forEach(function (row) {
        var fieldName = row.querySelector("[data-edit-field]").value;
        var input = row.querySelector("[data-edit-value]");
        var value = input ? input.value : "";
        if (!String(value).trim()) return;
        changes[fieldName] = value;
      });
      if (!Object.keys(changes).length) throw new Error("Isi nilai baru minimal pada satu field.");
      return changes;
    }

    function renderFieldOptions(selected) {
      return getEditableFields().map(function (field) {
        return '<option value="' + utils.escapeAttr(field.name) + '"' + (field.name === selected ? " selected" : "") + '>' + utils.escapeHtml(field.label || field.name) + '</option>';
      }).join("");
    }

    function getEditableFields() {
      var state = dashboardState();
      return state && state.editable_fields && state.editable_fields.length
        ? state.editable_fields
        : [
          { name: "phone", label: "Telepon/WhatsApp", type: "text" },
          { name: "brand_country", label: "Asal brand", type: "text" },
          { name: "target_market", label: "Target pasar", type: "text" },
          { name: "office_address", label: "Alamat kantor", type: "textarea" },
          { name: "category", label: "Kategori", type: "text" },
          { name: "short_desc", label: "Deskripsi singkat", type: "textarea" },
          { name: "logo_url", label: "URL logo", type: "url" }
        ];
    }

    function getFieldDef(fieldName) {
      if (fieldName.indexOf("profile_") === 0) {
        var labels = { whatsapp: "WhatsApp", website_url: "Situs", instagram_url: "Instagram",
          facebook_url: "Facebook", tiktok_url: "TikTok", youtube_url: "YouTube",
          linkedin_url: "LinkedIn", company_name: "Nama perusahaan", country_code: "Kode negara",
          nib_number: "NIB", haki_status: "Status HAKI", haki_number: "Nomor HAKI",
          pic_name: "Nama PIC", email_contact: "Email kontak" };
        var name = fieldName.slice(8);
        return { name: fieldName, label: labels[name] || name, type: "text" };
      }
      return getEditableFields().filter(function (field) { return field.name === fieldName; })[0] || getEditableFields()[0];
    }

    function selectedListing() {
      var state = dashboardState();
      if (!state || !options.listingSelect) return null;
      return (state.editable_listings || []).filter(function (listing) {
        return listing.id === options.listingSelect.value;
      })[0] || null;
    }

    function selectedLocationListing() {
      var state = dashboardState();
      if (!state || !options.locationListingSelect) return null;
      return (state.editable_listings || []).filter(function (listing) {
        return listing.id === options.locationListingSelect.value;
      })[0] || null;
    }

    function renderSelectedLocationRows() {
      if (!options.locationText || !options.locationCurrent) return;
      var listing = selectedLocationListing();
      if (!listing) {
        options.locationText.value = "";
        options.locationCurrent.textContent = "Belum ada listing dipilih.";
        return;
      }
      var locations = listing.structured_locations || [];
      var rows = locations.some(function (item) { return item.source_field === "owner_profile"; })
        ? locations.filter(function (item) { return item.source_field === "owner_profile"; })
        : locations;
      options.locationText.value = rows.map(function (item) {
        return [item.city || item.location_text || "", locationTypeInputLabel(item.location_type), item.province || ""].filter(Boolean).join(" | ");
      }).join("\n");
      options.locationCurrent.textContent = rows.length
        ? rows.length + " area terhubung" + (listing.location_override_active ? " (diatur manual)." : " dari data awal.")
        : "Belum ada area untuk listing ini.";
    }

    function renderFieldDiff(row, oldValue, suggestedValue) {
      var fields = Object.keys(suggestedValue || {});
      if (!fields.length) return '<span class="dash-muted">Tidak ada field.</span>';
      var evidenceByField = extractOcrEvidence(oldValue);
      var isProfileReview = row && row.field_name === "franchisor_profile";
      return '<div class="dash-field-diff">' + fields.map(function (fieldName) {
        var field = getFieldDef(fieldName);
        var isUnchangedPairMember = isProfileReview
          && (fieldName === "profile_country_code" || fieldName === "profile_whatsapp")
          && Object.prototype.hasOwnProperty.call(oldValue || {}, fieldName)
          && ((oldValue[fieldName] === undefined ? null : oldValue[fieldName]) === (suggestedValue[fieldName] === undefined ? null : suggestedValue[fieldName]));
        var fieldChoice = isAdmin()
          ? (isUnchangedPairMember
            ? '<span class="dash-muted">Tidak berubah (mengikuti pasangan)</span>'
            : '<label class="dash-review-field-choice"><input type="checkbox" data-review-field-select data-suggestion-id="' + utils.escapeAttr(row.id) + '" value="' + utils.escapeAttr(fieldName) + '" data-choice-version="' + utils.escapeAttr(row.version || "") + '"' + (isUnchecked(row, fieldName) ? "" : " checked") + '><span>Approve field ini</span></label>')
          : "";
        return '<div class="dash-field-diff-row">' +
          '<div class="dash-field-diff-head"><strong><i class="fas fa-tag" aria-hidden="true"></i>' + utils.escapeHtml(field.label || fieldName) + '</strong>' + fieldChoice + '</div>' +
          '<div class="dash-field-diff-values">' +
            '<span class="dash-diff-value is-old"><i class="fas fa-minus" aria-hidden="true"></i><b>Semula</b><em>' + utils.escapeHtml(formatFieldValue(fieldName, oldValue[fieldName], field)) + '</em></span>' +
            '<span class="dash-diff-arrow"><i class="fas fa-arrow-right" aria-hidden="true"></i></span>' +
            '<span class="dash-diff-value is-new"><i class="fas fa-plus" aria-hidden="true"></i><b>Usulan</b><em>' + utils.escapeHtml(formatFieldValue(fieldName, suggestedValue[fieldName], field)) + '</em></span>' +
          '</div>' +
          renderOcrEvidence(fieldName, field, evidenceByField[fieldName]) +
        '</div>';
      }).join("") + '</div>';
    }

    function extractOcrEvidence(oldValue) {
      if (!oldValue || typeof oldValue !== "object") return {};
      var evidence = oldValue.__ocr_evidence;
      return evidence && typeof evidence === "object" && !Array.isArray(evidence) ? evidence : {};
    }

    function renderOcrEvidence(fieldName, field, evidence) {
      if (!evidence || typeof evidence !== "object") return "";
      var sources = Array.isArray(evidence.sources) ? evidence.sources : [];
      var source = sources.filter(function (item) { return item && (item.excerpt || item.source_url); })[0] || null;
      if (!source) return "";
      var excerpt = source.excerpt ? renderEvidenceExcerpt(source.excerpt, source.basis) : "Excerpt OCR belum tersedia untuk field ini.";
      if (source.excerpt && !source.basis) {
        excerpt += '<small>Basis spesifik belum ditemukan di excerpt ini. Cek gambar sebelum approve.</small>';
      }
      var page = source.page_number ? "Hal. " + Number(source.page_number).toLocaleString("id-ID") : "Halaman brosur";
      var count = Number(evidence.source_count || sources.length || 0);
      var conflicts = Number(evidence.conflict_count || 0);
      var summary = count > 1 ? count.toLocaleString("id-ID") + " sumber cocok" : "1 sumber";
      if (conflicts > 0) summary += ", " + conflicts.toLocaleString("id-ID") + " variasi lain";
      var image = source.source_url
        ? '<a class="dash-pill-action dash-review-evidence-image" href="' + utils.escapeAttr(source.source_url) + '" target="_blank" rel="noopener" data-ocr-image-preview-url="' + utils.escapeAttr(source.source_url) + '" data-ocr-image-preview-alt="' + utils.escapeAttr((field.label || fieldName) + " - " + page) + '" aria-label="' + utils.escapeAttr("Preview gambar dasar OCR untuk " + (field.label || fieldName) + ". Klik untuk membuka gambar di tab baru.") + '">' +
          '<i class="fas fa-image" aria-hidden="true"></i><span>Bukti dokumen</span></a>'
        : "";
      return '<div class="dash-review-evidence">' +
        '<span class="dash-review-evidence-text"><i class="fas fa-quote-left" aria-hidden="true"></i><b>Dasar dokumen</b><em>' + excerpt + '</em></span>' +
        '<span class="dash-review-evidence-meta"><i class="fas fa-file-alt" aria-hidden="true"></i>' + utils.escapeHtml(page + " - " + summary) + '</span>' +
        image +
      '</div>';
    }

    function renderEvidenceExcerpt(excerpt, basis) {
      var text = String(excerpt || "");
      var basisText = String(basis || "").trim();
      if (!basisText) return utils.escapeHtml(text);
      var index = text.toLowerCase().indexOf(basisText.toLowerCase());
      if (index < 0) return utils.escapeHtml(text);
      return utils.escapeHtml(text.slice(0, index)) +
        '<mark>' + utils.escapeHtml(text.slice(index, index + basisText.length)) + '</mark>' +
        utils.escapeHtml(text.slice(index + basisText.length));
    }

    function formatFieldValue(fieldName, value, field) {
      if (value === null || value === undefined || value === "") return "-";
      if (typeof value === "object") return JSON.stringify(value);
      if (isMoneyField(fieldName)) return formatMoneyValue(value);
      if (isPercentField(fieldName)) return formatNumberValue(value) + "%";
      if (field && (field.type === "integer" || field.type === "number")) return formatNumberValue(value);
      return normalizeDisplayCase(fieldName, value);
    }

    function isMoneyField(fieldName) {
      return /_idr$/.test(fieldName || "");
    }

    function isPercentField(fieldName) {
      return /_percent$/.test(fieldName || "");
    }

    function formatMoneyValue(value) {
      var number = Number(value);
      if (!Number.isFinite(number)) return String(value);
      return "Rp " + Math.round(number).toLocaleString("id-ID");
    }

    function formatNumberValue(value) {
      var number = Number(value);
      if (!Number.isFinite(number)) return String(value);
      return number.toLocaleString("id-ID", { maximumFractionDigits: 2 });
    }

    function normalizeDisplayCase(fieldName, value) {
      var text = String(value);
      if (!shouldNormalizeCase(fieldName)) return text;
      return text.split(/([,;/|]+)/).map(function (part) {
        if (/^[,;/|]+$/.test(part)) return part;
        return titleCaseText(part);
      }).join("").replace(/\s+([,;/|])/g, "$1").replace(/([,;/|])\s*/g, "$1 ");
    }

    function shouldNormalizeCase(fieldName) {
      return [
        "category",
        "subcategory",
        "label",
        "city_origin",
        "brand_country",
        "outlet_type",
        "target_market",
        "royalty_period"
      ].indexOf(fieldName) >= 0;
    }

    function titleCaseText(value) {
      return String(value).toLowerCase().replace(/\b([a-zà-ÿ])/g, function (match) {
        return match.toUpperCase();
      }).replace(/\b(sop|hpp|roi|bep|nib)\b/gi, function (match) {
        return match.toUpperCase();
      }).trim();
    }

    async function refreshQualityChecks() {
      try {
        options.refreshQualityButton.disabled = true;
        options.refreshQualityButton.classList.add("is-busy");
        var result = await options.postDashboardAction({ action: "refresh_quality_checks" });
        options.setStatus("Quality checks diperbarui: " + Number(result.result && result.result.scanned || 0).toLocaleString("id-ID") + " listing dicek.", false);
        await options.reloadDashboard();
      } catch (error) {
        options.setStatus(error.message, true);
      } finally {
        options.refreshQualityButton.disabled = false;
        options.refreshQualityButton.classList.remove("is-busy");
      }
    }

    async function submitEditSuggestion(event) {
      event.preventDefault();
      try {
        var changes = collectEditChanges();
        var result = await options.postDashboardAction({
          action: "suggest_edit",
          franchise_id: options.listingSelect.value,
          changes: changes,
          reason: options.editReason.value || ""
        });
        options.setStatus(result.applied ? "Edit langsung diterapkan dan publish queue sudah ditandai dirty." : "Edit suggestion dikirim untuk admin review.", false);
        clearEditFieldRows();
        ensureEditFieldRows();
        await options.reloadDashboard();
      } catch (error) {
        options.setStatus(error.message, true);
      }
    }

    async function submitLocationUpdate(event) {
      event.preventDefault();
      if (!isAdmin()) {
        options.setStatus("Login admin dibutuhkan untuk menyimpan area listing.", true);
        return;
      }
      if (!options.locationListingSelect || !options.locationListingSelect.value) {
        options.setStatus("Pilih listing terlebih dahulu.", true);
        return;
      }
      try {
        if (options.locationSubmit) options.locationSubmit.disabled = true;
        await options.postDashboardAction({
          action: "update_listing_locations",
          franchise_id: options.locationListingSelect.value,
          locations: parseLocationRows(options.locationText ? options.locationText.value : "")
        });
        options.setStatus("Area listing tersimpan dan publish queue sudah ditandai dirty.", false);
        await options.reloadDashboard();
      } catch (error) {
        options.setStatus(error.message, true);
      } finally {
        if (options.locationSubmit) options.locationSubmit.disabled = !isAdmin();
      }
    }

    async function reviewEditSuggestion(button) {
      try {
        button.disabled = true;
        var decision = button.getAttribute("data-decision");
        var payload = {
          action: "review_edit_suggestion",
          suggestion_id: button.getAttribute("data-suggestion-id"),
          decision: decision,
          notes: "",
          expected_version: button.getAttribute("data-review-version") || ""
        };
        if (decision === "approve") {
          payload.approved_fields = collectSelectedReviewFields(button);
        }
        var notes = window.prompt("Catat alasan dan sumber pemeriksaan sebelum memutuskan usulan ini.", "");
      if (notes === null || !notes.trim()) { button.disabled = false; return; }
      payload.notes = notes.trim();
      await options.postDashboardAction({
          action: payload.action,
          suggestion_id: payload.suggestion_id,
          decision: payload.decision,
          approved_fields: payload.approved_fields,
          notes: payload.notes,
          expected_version: payload.expected_version
        });
        await options.reloadDashboard();
      } catch (error) {
        button.disabled = false;
        options.setStatus(error.message, true);
      }
    }

    function collectSelectedReviewFields(button) {
      var suggestionId = button.getAttribute("data-suggestion-id") || "";
      var row = button.closest("[data-suggestion-row]");
      var boxes = row ? Array.from(row.querySelectorAll("[data-review-field-select]")).filter(function (box) {
        return box.getAttribute("data-suggestion-id") === suggestionId;
      }) : [];
      if (!boxes.length) return undefined;
      var selected = boxes.filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
      if (!selected.length) throw new Error("Pilih minimal satu field untuk disetujui.");
      return selected;
    }

    async function reviewBrandSubmission(button) {
      try {
        button.disabled = true;
        var decision = button.getAttribute("data-decision");
        var notes = window.prompt(decision === "approve"
          ? "Catat sumber independen dan hasil verifikasi kepemilikan brand."
          : "Catat alasan penolakan; data pengaju tetap tersimpan untuk ditinjau ulang.", "");
        if (notes === null || !notes.trim()) { button.disabled = false; return; }
        await options.postDashboardAction({
          action: "review_brand_submission", review_id: button.getAttribute("data-review-id"),
          decision: decision, notes: notes.trim(),
          expected_version: button.getAttribute("data-review-version") || ""
        });
        await options.reloadDashboard();
      } catch (error) {
        button.disabled = false;
        options.setStatus(error.message, true);
      }
    }

    async function trademarkAction(button) {
      try {
        button.disabled = true;
        var action = button.getAttribute("data-trademark-action");
        var payload = {
          action: action === "request" ? "request_trademark_proof" : "clear_trademark_proof",
          review_id: button.getAttribute("data-review-id"),
          expected_version: button.getAttribute("data-review-version") || ""
        };
        if (action === "request") {
          var confirmed = window.confirm("Tandai pengajuan ini dengan pengingat bukti merek? Pemohon melihat teks panduan tetap: \"Penawaran Anda bisa tayang tanpa bukti merek. Bila Anda sendiri pemegang mereknya, unggah sertifikat merek dari DJKI lalu surat yang ditandatangani dengan VIDA atas nama pribadi untuk mendapatkan tanda bahwa nama penanda tangan sesuai dengan nama pemegang merek.\"");
          if (!confirmed) { button.disabled = false; return; }
        }
        await options.postDashboardAction(payload);
        await options.reloadDashboard();
      } catch (error) {
        button.disabled = false;
        options.setStatus(error.message, true);
      }
    }

    async function reviewClaim(button) {
      try {
        button.disabled = true;
        var decision = button.getAttribute("data-decision");
        var notes = window.prompt(decision === "approve"
          ? "Tuliskan sumber dan hasil verifikasi kepemilikan yang Anda periksa secara independen."
          : "Alasan penolakan klaim (opsional):", "");
        if (notes === null || (decision === "approve" && !notes.trim())) {
          button.disabled = false;
          return;
        }
        await options.postDashboardAction({
          action: "review_claim",
          claim_id: button.getAttribute("data-claim-id"),
          decision: decision,
          notes: notes.trim(),
          expected_version: button.getAttribute("data-review-version") || ""
        });
        await options.reloadDashboard();
      } catch (error) {
        button.disabled = false;
        options.setStatus(error.message, true);
      }
    }

    function parseLocationRows(value) {
      return String(value || "")
        .split(/\r?\n/)
        .map(function (line) { return line.trim(); })
        .filter(Boolean)
        .slice(0, 24)
        .map(function (line) {
          var parts = line.split("|").map(function (part) { return part.trim(); });
          return {
            city: parts[0] || "",
            location_type: parseLocationType(parts[1]),
            province: parts[2] || ""
          };
        })
        .filter(function (row) { return row.city.length >= 2; });
    }

    function parseLocationType(value) {
      var normalized = String(value || "").trim().toLowerCase();
      if (["kantor", "head office", "headoffice", "office", "pusat"].indexOf(normalized) >= 0) return "head_office";
      if (["outlet", "gerai", "cabang"].indexOf(normalized) >= 0) return "outlet";
      if (["asal", "origin", "kota asal"].indexOf(normalized) >= 0) return "origin";
      return "available_area";
    }

    function locationTypeInputLabel(type) {
      return {
        head_office: "kantor",
        outlet: "outlet",
        origin: "asal",
        available_area: "area"
      }[type] || "area";
    }

    // Where each kind of record is listed, how one row is drawn and how its controls are bound.
    function rowSources(kind, data) {
      if (kind === "brand") {
        var brand = normalizeReviewPayload(data.pending_brand_submissions, "pending");
        return [
          { containers: [options.brandSubmissionRows], rows: brand.pending, html: brandRowHtml, bind: bindBrandRow },
          { containers: [options.brandSubmissionRows], rows: brand.history, html: brandHistoryHtml, bind: bindBrandRow }
        ];
      }
      if (kind === "claim") {
        return [{ containers: [options.claimRows], rows: normalizeReviewPayload(data.pending_claims, "pending").pending, html: claimRowHtml, bind: bindClaimRow }];
      }
      if (kind === "report") {
        var reports = data.listing_reports || {};
        return [
          { containers: [options.listingReportRows], rows: reports.pending || [], html: reportRowHtml, bind: bindReportRow },
          { containers: [options.listingReportRows], rows: reports.history || [], html: reportHistoryHtml, bind: bindReportRow }
        ];
      }
      if (kind === "edit") {
        var suggestions = (data.edit_suggestions && data.edit_suggestions.pending) || [];
        return [{ containers: [options.editRows, options.ocrReviewRows], rows: suggestions, html: suggestionRowHtml, bind: bindSuggestionRow }];
      }
      return [];
    }

    function findRowElement(containers, key) {
      var found = null;
      containers.filter(Boolean).forEach(function (container) {
        Array.prototype.forEach.call(container.querySelectorAll("[data-detail-row]"), function (element) {
          if (element.getAttribute("data-detail-row") === key) found = element;
        });
      });
      return found;
    }

    // One selected record changed: replace its row only, so typed text, choices and focus elsewhere stay.
    function renderDetail(kind, id, version) {
      var data = dashboardState();
      var detail = data && data.review_details && data.review_details[kind + ":" + id];
      if (!(detail && detail.row_version === version) && !staleFor(kind, { id: id, version: version })) return false;
      return rowSources(kind, data).some(function (source) {
        var row = source.rows.filter(function (item) { return item.id === id && item.version === version; })[0];
        var current = row && findRowElement(source.containers, kind + ":" + id);
        if (!current) return false;
        rememberChoices(current);
        // Table rows can only be parsed inside a table section.
        var holder = document.createElement(current.tagName === "TR" ? "tbody" : "div");
        holder.innerHTML = source.html(row);
        var fresh = holder.firstElementChild;
        current.replaceWith(fresh);
        source.bind(fresh);
        if (window.FranchiseTooltip && typeof window.FranchiseTooltip.refresh === "function") window.FranchiseTooltip.refresh();
        return true;
      });
    }

    function reset() {
      choices = {};
      resetBrandProofs();
    }

    return {
      bind: bind,
      render: render,
      searchBrandProofs: searchBrandProofs,
      withdrawBrandProofAction: withdrawBrandProofAction,
      renderDetail: renderDetail,
      reset: reset,
      restoreProofRetry: restoreProofRetry
    };
  }

  window.FranchiseDashboardReview = {
    createOperations: createOperations
  };
}());
