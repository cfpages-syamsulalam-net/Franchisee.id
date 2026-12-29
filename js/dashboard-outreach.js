(function (window) {
  function createOutreach(options) {
    var utils = window.FranchiseDashboardUtils;
    var escapeHtml = utils.escapeHtml;
    var escapeAttr = utils.escapeAttr;
    var renderActionToolbar = utils.renderActionToolbar;
    var renderActionButton = utils.renderActionButton;
    var renderActionLink = utils.renderActionLink;
    var renderPillActionButton = utils.renderPillActionButton;
    var outreachWorklist = options.outreachWorklist;
    var outreachBoard = options.outreachBoard;
    var outreachStageSummary = options.outreachStageSummary;
    var outreachCount = options.outreachCount;
    var outreachTabBadge = options.outreachTabBadge;
    var outreachActions = options.outreachActions;
    var googleContactsNotice = options.googleContactsNotice;
    var googleContacts = window.FranchiseDashboardGoogleContacts.create({
      notice: googleContactsNotice,
      postDashboardAction: options.postDashboardAction,
      reloadDashboard: options.reloadDashboard,
      captureSignIn: options.captureSignIn,
      setStatus: options.setStatus,
    });
    var lastRows = [];
    var lastSummary = {};
    var lastPipeline = [];
    var lastGoogleContacts = {};
    var currentUser = {};
    var currentFilter = "today";
    var BURNED_REASONS = [
      { value: "", label: "Pilih alasan..." },
      { value: "no_response", label: "Tidak respons" },
      { value: "invalid_contact", label: "Kontak tidak valid" },
      { value: "not_interested", label: "Tidak berminat" },
      { value: "not_owner", label: "Bukan owner/decision maker" },
      { value: "duplicate_or_closed", label: "Duplikat / brand tutup" },
      { value: "subscription_churn", label: "Tidak renew subscription" },
      { value: "other", label: "Lainnya" },
    ];
    var FALLBACK_OUTREACH_PIPELINE = [
      { value: "uncontacted", label: "Uncontacted", short_label: "Uncontacted", description: "Belum ada kontak yang dicatat.", next_action: "Simpan kontak", next_action_detail: "Simpan nama dan nomor ke Google Contacts.", icon: "fas fa-inbox", tone: "neutral" },
      { value: "saved_contact", label: "Saved Contact", short_label: "Saved", description: "Nama dan nomor sudah disimpan ke kontak staff.", next_action: "Kirim WhatsApp", next_action_detail: "Kirim pesan klaim listing lalu catat terkirim.", icon: "fas fa-address-book", tone: "info" },
      { value: "contacted", label: "Contacted", short_label: "Contacted", description: "Pesan pertama sudah dikirim.", next_action: "Follow-up balasan", next_action_detail: "Follow-up jika belum ada balasan.", icon: "fas fa-paper-plane", tone: "info" },
      { value: "responded", label: "Responded", short_label: "Responded", description: "Franchisor sudah membalas.", next_action: "Kualifikasi brand", next_action_detail: "Pastikan owner, decision maker, dan minat lanjut.", icon: "fas fa-reply", tone: "good" },
      { value: "qualified", label: "Qualified", short_label: "Qualified", description: "Kontak valid dan punya peluang lanjut.", next_action: "Dorong klaim", next_action_detail: "Kirim link klaim dan bantu brand melanjutkan.", icon: "fas fa-filter", tone: "good" },
      { value: "claim_started", label: "Claim Started", short_label: "Claim", description: "Proses klaim listing sudah dimulai.", next_action: "Bantu klaim", next_action_detail: "Pantau bukti dan bantu admin menyelesaikan review.", icon: "fas fa-flag", tone: "warning" },
      { value: "claimed", label: "Claimed", short_label: "Claimed", description: "Listing sudah diklaim atau punya owner.", next_action: "Tawarkan Premium", next_action_detail: "Pitch Premium/subscription saat listing siap.", icon: "fas fa-store", tone: "good" },
      { value: "subscribed", label: "Subscribed", short_label: "Subscribed", description: "Brand sedang punya subscription aktif.", next_action: "Monitor renewal", next_action_detail: "Jaga listing lengkap dan siapkan renewal.", icon: "fas fa-crown", tone: "premium" },
      { value: "renewal_risk", label: "Renewal Risk", short_label: "Risk", description: "Subscription perlu follow-up renewal.", next_action: "Pulihkan renewal", next_action_detail: "Hubungi owner untuk renewal atau catat alasan burned.", icon: "fas fa-hourglass-half", tone: "warning" },
      { value: "burned", label: "Burned", short_label: "Burned", description: "Tidak lanjut, tidak respons, atau tidak renew.", next_action: "Tutup dengan alasan", next_action_detail: "Pastikan alasan burned tercatat.", icon: "fas fa-ban", tone: "bad" },
    ];

    function render(rows, summary, pipelineMetadata, user, googleContacts) {
      rows = rows || [];
      summary = summary || {};
      googleContacts = googleContacts || {};
      lastRows = rows;
      lastSummary = summary;
      lastGoogleContacts = googleContacts;
      currentUser = user || {};
      var contactReady = Number(summary.contact_ready || 0);
      var publishedUnclaimed = Number(summary.published_unclaimed || 0);
      var queueLimit = Number(summary.queue_limit || 0);
      var pipeline = normalizePipeline(pipelineMetadata || window.FranchiseOutreachPipeline || []);
      lastPipeline = pipeline;
      var filteredRows = filterRows(rows);
      var counts = countRowsByStatus(rows, pipeline, summary.by_pipeline_status || {});
      var badge = filteredRows.length + " / " + (contactReady || rows.length);
      var badgeHint = filteredRows.length + " tampil dari " + rows.length + " listing";
      if (contactReady || publishedUnclaimed) {
        badgeHint = filteredRows.length + " tampil dari " + contactReady + " kontak siap";
        if (publishedUnclaimed > contactReady) badgeHint += " / " + publishedUnclaimed + " listing eligible";
        if (queueLimit && contactReady > rows.length) badgeHint += " (limit " + queueLimit + ")";
      }
      outreachCount.innerHTML = '<i class="fas fa-address-book" aria-hidden="true"></i> ' + escapeHtml(badge);
      outreachCount.setAttribute("data-fr-tooltip", badgeHint);
      outreachCount.setAttribute("aria-label", badgeHint);
      outreachCount.tabIndex = 0;
      renderOutreachTabBadge(counts);
      renderOutreachSummary(pipeline, counts, summary.conversion_metrics || {});
      renderOutreachActions(filteredRows);
      if (!filteredRows.length) {
        if (outreachWorklist) outreachWorklist.innerHTML = '<div class="dash-empty">Tidak ada listing dengan nomor WhatsApp/mobile untuk sales outreach.</div>';
        if (outreachBoard) outreachBoard.innerHTML = '<div class="dash-empty">Tidak ada listing dengan nomor WhatsApp/mobile untuk pipeline sales.</div>';
        return;
      }
      renderOutreachWorklist(filteredRows, pipeline);
      renderPipelineBoard(filteredRows, pipeline);
    }

    function renderOutreachWorklist(rows, pipeline) {
      if (!outreachWorklist) return;
      outreachWorklist.innerHTML = rows.map(function (row) {
        return renderOutreachCard(row, pipeline, "worklist");
      }).join("");
      bindOutreachInteractions(outreachWorklist);
    }

    function renderPipelineBoard(filteredRows, pipeline) {
      if (!outreachBoard) return;
      outreachBoard.innerHTML = pipeline.map(function (status) {
        var stageRows = filteredRows.filter(function (row) { return normalizeOutreachStatus(row.current_status) === status.value; });
        return '<section class="dash-outreach-column" data-outreach-drop-status="' + escapeAttr(status.value) + '" aria-label="' + escapeAttr(status.label) + '">' +
          '<div class="dash-outreach-column-head">' +
            '<div><i class="' + escapeAttr(status.icon || "fas fa-circle") + '" aria-hidden="true"></i><strong>' + escapeHtml(status.label) + '</strong>' + renderInfoIcon(status.label, status.description || "", "fas fa-info-circle") + '</div>' +
            '<span class="dash-outreach-count">' + escapeHtml(stageRows.length) + '</span>' +
          '</div>' +
          '<div class="dash-outreach-card-list">' +
            (stageRows.length ? stageRows.map(function (row) { return renderOutreachCard(row, pipeline, "board"); }).join("") : '<div class="dash-outreach-empty">Kosong</div>') +
          '</div>' +
        '</section>';
      }).join("");

      bindOutreachInteractions(outreachBoard);
      bindOutreachDragAndDrop();
    }

    function bindOutreachInteractions(root) {
      if (!root) return;
      root.querySelectorAll("[data-log-outreach]").forEach(function (link) {
        link.addEventListener("click", function () {
          logOutreach(link);
        });
      });
      root.querySelectorAll("[data-outreach-status-select]").forEach(function (select) {
        select.addEventListener("change", function () {
          toggleBurnedReason(select);
          updateOutreachStatus(select.getAttribute("data-franchise-id"), select.value, select);
        });
      });
      root.querySelectorAll("[data-outreach-burned-reason]").forEach(function (reason) {
        reason.addEventListener("change", function () {
          var card = reason.closest("[data-outreach-card]");
          var statusSelect = card && card.querySelector("[data-outreach-status-select]");
          if (reason.value && statusSelect && statusSelect.value === "burned") {
            updateOutreachStatus(statusSelect.getAttribute("data-franchise-id"), "burned", statusSelect);
          }
        });
      });
      root.querySelectorAll("[data-outreach-status-select]").forEach(toggleBurnedReason);
    }

    function renderOutreachCard(row, pipeline, mode) {
      var contact = row.contacts && row.contacts[0];
      var waUrl = row.primary_whatsapp_url || "";
      var message = waUrl.indexOf("text=") >= 0 ? decodeURIComponent(waUrl.split("text=")[1] || "") : "";
      var status = normalizeOutreachStatus(row.current_status);
      var meta = pipeline.find(function (item) { return item.value === status; }) || pipeline[0];
      var isBoard = mode === "board";
      var nextAction = row.sales_next_action || meta.next_action || "Langkah berikutnya";
      var nextDetail = row.sales_next_action_detail || meta.next_action_detail || "";
      var nextTooltip = nextDetail ? nextAction + ": " + nextDetail : nextAction;
      var reason = row.sales_reason || meta.description || "";
      return '<article class="dash-outreach-card ' + (isBoard ? 'is-board-card' : 'is-worklist-card') + ' is-' + escapeAttr(meta.tone || "neutral") + '"' + (isBoard ? ' draggable="true"' : '') + ' data-outreach-card data-franchise-id="' + escapeAttr(row.id) + '">' +
        '<div class="dash-outreach-card-head">' +
          '<div>' +
            '<a href="' + escapeAttr(row.public_url) + '" target="_blank" rel="noopener">' + escapeHtml(row.brand_name) + '</a>' +
            '<span class="dash-outreach-category">' + escapeHtml(row.category || "Tanpa kategori") + '</span>' +
          '</div>' +
          renderOutreachStatusBadge(meta) +
        '</div>' +
        '<div class="dash-outreach-compact-line">' +
          '<span class="dash-outreach-next-badge" role="img" tabindex="0" aria-label="' + escapeAttr(nextTooltip) + '" data-fr-tooltip="' + escapeAttr(nextTooltip) + '"><i class="fas fa-arrow-right" aria-hidden="true"></i></span>' +
          renderInfoIcon("Kenapa muncul", reason, "fas fa-info-circle") +
        '</div>' +
        renderOutreachMetaChips(row, contact) +
        '<div class="dash-outreach-controls">' +
          '<select class="dash-outreach-status-select" data-outreach-status-select data-last-value="' + escapeAttr(status) + '" data-franchise-id="' + escapeAttr(row.id) + '" aria-label="Status outreach ' + escapeAttr(row.brand_name || "") + '">' + renderOutreachStatusOptions(pipeline, status) + '</select>' +
          (!isBoard ? '<input class="dash-outreach-note-input" data-outreach-note data-franchise-id="' + escapeAttr(row.id) + '" maxlength="1000" placeholder="Catatan singkat" aria-label="Catatan outreach ' + escapeAttr(row.brand_name || "") + '" value="' + escapeAttr(row.outreach_notes || "") + '">' : "") +
        '</div>' +
        '<label class="dash-outreach-burned-reason" data-burned-reason-wrap hidden>' +
          '<span>Burned</span>' +
          '<select data-outreach-burned-reason data-franchise-id="' + escapeAttr(row.id) + '" aria-label="Alasan burned ' + escapeAttr(row.brand_name || "") + '">' + renderBurnedReasonOptions(row.burned_reason || "") + '</select>' +
        '</label>' +
        '<div class="dash-outreach-actions">' + renderActionToolbar([
          waUrl ? renderActionLink({ href: waUrl, label: "Buka WhatsApp", icon: "fab fa-whatsapp", tone: "success" }) : "",
          waUrl ? renderActionButton({
            label: "Catat terkirim",
            icon: "fas fa-check",
            attrs: {
              "data-log-outreach": "",
              "data-franchise-id": row.id,
              "data-contact": contact ? contact.display : "",
              "data-message": message,
            },
          }) : "",
          renderActionLink({ href: row.claim_url, label: "Buka claim", icon: "fas fa-link", attrs: { "data-outreach-claim": "" } }),
        ], "Aksi outreach") + '</div>' +
      '</article>';
    }

    function renderOutreachStatusBadge(status) {
      var hint = (status.label || status.value) + (status.description ? ': ' + status.description : '');
      return '<span class="dash-outreach-status-badge is-' + escapeAttr(status.tone || "neutral") + '" role="img" tabindex="0" aria-label="' + escapeAttr(hint) + '" data-fr-tooltip="' + escapeAttr(hint) + '">' +
        '<i class="' + escapeAttr(status.icon || "fas fa-circle") + '" aria-hidden="true"></i>' +
      '</span>';
    }

    function renderOutreachMetaChips(row, contact) {
      var chips = [];
      if (contact) chips.push(renderMetaChip("fab fa-whatsapp", contact.display, contact.label + ": " + contact.display, "good", 1));
      else chips.push(renderMetaChip("fas fa-phone-slash", "No WA", "Tidak ada nomor WhatsApp/mobile", "bad", 1));
      if (row.stage_changed_at) chips.push(renderMetaChip("fas fa-route", "Stage", "Stage saat ini sejak " + row.stage_changed_at + ". " + (row.milestone_policy || ""), "", 2));
      chips.push(renderMetaChip("fas fa-clock", row.last_outreach_at ? "Last" : "New", row.last_outreach_at ? "Outreach terakhir " + row.last_outreach_at : "Belum pernah dikontak", "", 3));
      if (row.next_follow_up_at) chips.push(renderMetaChip("fas fa-calendar-day", "FU", "Follow-up " + row.next_follow_up_at, row.is_overdue ? "bad" : "", 4));
      if (row.is_overdue) chips.push(renderMetaChip("fas fa-exclamation-triangle", "Due", row.overdue_label || "Overdue", "bad", 5));
      chips.push(renderMetaChip(row.assigned_staff_user_id ? "fas fa-user-check" : "fas fa-user-plus", row.assigned_staff_user_id ? "Staff" : "Open", row.assigned_staff_user_id ? "Sudah assigned ke staff" : "Belum assigned", "", 6));
      if (row.publication_status) chips.push(renderMetaChip("fas fa-network-wired", row.publication_status, "Publikasi " + row.publication_status, "", 7));
      if (row.active_subscription_ends_at) chips.push(renderMetaChip("fas fa-crown", "Sub", "Subscription aktif sampai " + row.active_subscription_ends_at, "premium", 8));
      else if (row.latest_subscription_ends_at) chips.push(renderMetaChip("fas fa-hourglass-end", "Risk", "Subscription terakhir " + row.latest_subscription_ends_at, "warning", 8));
      return '<div class="dash-outreach-meta">' + chips.join("") + '</div>';
    }

    function renderMetaChip(icon, text, tooltip, tone, slot) {
      var hint = tooltip && text && !tooltip.includes(text) ? text + ": " + tooltip : (tooltip || text);
      return '<span class="dash-outreach-chip ' + (tone ? 'is-' + escapeAttr(tone) : '') + '" style="grid-column:' + slot + '" role="img" tabindex="0" aria-label="' + escapeAttr(hint) + '" data-fr-tooltip="' + escapeAttr(hint) + '"><i class="' + escapeAttr(icon || "fas fa-circle") + '" aria-hidden="true"></i></span>';
    }

    function renderInfoIcon(label, tooltip, icon) {
      if (!tooltip) return "";
      return '<span class="dash-outreach-info" role="img" aria-label="' + escapeAttr(label) + '" data-fr-tooltip="' + escapeAttr(tooltip) + '"><i class="' + escapeAttr(icon || "fas fa-info-circle") + '" aria-hidden="true"></i></span>';
    }

    function renderOutreachStatusOptions(pipeline, selected) {
      return pipeline.map(function (status) {
        return '<option value="' + escapeAttr(status.value) + '"' + (status.value === selected ? " selected" : "") + '>' + escapeHtml(status.label) + '</option>';
      }).join("");
    }

    function renderBurnedReasonOptions(selected) {
      return BURNED_REASONS.map(function (reason) {
        return '<option value="' + escapeAttr(reason.value) + '"' + (reason.value === selected ? " selected" : "") + '>' + escapeHtml(reason.label) + '</option>';
      }).join("");
    }

    function renderOutreachSummary(pipeline, counts, metrics) {
      if (!outreachStageSummary) return;
      var metricItems = [
        ["Response", metrics.response_rate],
        ["Claim", metrics.response_to_claim_rate],
        ["Sub", metrics.claim_to_subscription_rate],
        ["Recovery", metrics.renewal_recovery_rate],
      ].map(function (item) {
        return '<span class="dash-outreach-summary-pill is-metric"><i class="fas fa-chart-line" aria-hidden="true"></i><strong>' + escapeHtml(item[0]) + '</strong><span>' + escapeHtml(Number(item[1] || 0).toLocaleString("id-ID") + "%") + '</span></span>';
      }).join("");
      outreachStageSummary.innerHTML = metricItems + pipeline.map(function (status) {
        return '<span class="dash-outreach-summary-pill is-' + escapeAttr(status.tone || "neutral") + '">' +
          '<i class="' + escapeAttr(status.icon || "fas fa-circle") + '" aria-hidden="true"></i>' +
          '<strong>' + escapeHtml(status.short_label || status.label) + '</strong>' +
          '<span>' + escapeHtml(counts[status.value] || 0) + '</span>' +
        '</span>';
      }).join("");
    }

    function renderOutreachTabBadge(counts) {
      if (!outreachTabBadge) return;
      var activeCount = ["uncontacted", "saved_contact", "contacted", "responded", "qualified", "claim_started", "renewal_risk"].reduce(function (sum, status) {
        return sum + Number(counts[status] || 0);
      }, 0);
      outreachTabBadge.textContent = activeCount > 99 ? "99+" : String(activeCount);
      outreachTabBadge.hidden = activeCount <= 0;
    }

    function filterRows(rows) {
      var userId = currentUser && currentUser.id ? currentUser.id : "";
      return (rows || []).filter(function (row) {
        var status = normalizeOutreachStatus(row.current_status);
        if (currentFilter === "all") return true;
        if (currentFilter === "mine") return userId && row.assigned_staff_user_id === userId;
        if (currentFilter === "unassigned") return !row.assigned_staff_user_id;
        if (currentFilter === "overdue") return Boolean(row.is_overdue);
        if (currentFilter === "today") return Boolean(row.is_overdue) || ["uncontacted", "saved_contact", "responded", "qualified", "claim_started", "renewal_risk"].includes(status);
        return !["subscribed", "burned"].includes(status);
      });
    }

    function bindOutreachDragAndDrop() {
      var draggedId = "";
      if (!outreachBoard) return;
      outreachBoard.querySelectorAll("[data-outreach-card]").forEach(function (card) {
        card.addEventListener("dragstart", function (event) {
          draggedId = card.getAttribute("data-franchise-id") || "";
          card.classList.add("is-dragging");
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", draggedId);
          }
        });
        card.addEventListener("dragend", function () {
          card.classList.remove("is-dragging");
          outreachBoard.querySelectorAll(".is-drag-over").forEach(function (column) { column.classList.remove("is-drag-over"); });
        });
      });
      outreachBoard.querySelectorAll("[data-outreach-drop-status]").forEach(function (column) {
        column.addEventListener("dragover", function (event) {
          event.preventDefault();
          column.classList.add("is-drag-over");
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        });
        column.addEventListener("dragleave", function () {
          column.classList.remove("is-drag-over");
        });
        column.addEventListener("drop", function (event) {
          event.preventDefault();
          column.classList.remove("is-drag-over");
          var franchiseId = event.dataTransfer ? event.dataTransfer.getData("text/plain") : draggedId;
          var status = column.getAttribute("data-outreach-drop-status");
          if (franchiseId && status) updateOutreachStatus(franchiseId, status, column);
        });
      });
    }

    function normalizePipeline(pipeline) {
      var list = Array.isArray(pipeline) && pipeline.length ? pipeline : FALLBACK_OUTREACH_PIPELINE;
      return list.map(function (status) {
        return {
          value: normalizeOutreachStatus(status.value),
          label: status.label || status.value,
          short_label: status.short_label || status.label || status.value,
          description: status.description || "",
          next_action: status.next_action || "",
          next_action_detail: status.next_action_detail || "",
          icon: status.icon || "fas fa-circle",
          tone: status.tone || "neutral",
        };
      });
    }

    function normalizeOutreachStatus(value) {
      var text = String(value || "uncontacted").toLowerCase();
      return FALLBACK_OUTREACH_PIPELINE.some(function (status) { return status.value === text; }) ? text : "uncontacted";
    }

    function countRowsByStatus(rows, pipeline, fallbackCounts) {
      var counts = {};
      pipeline.forEach(function (status) { counts[status.value] = Number(fallbackCounts[status.value] || 0); });
      if (rows.length) pipeline.forEach(function (status) { counts[status.value] = 0; });
      rows.forEach(function (row) {
        var status = normalizeOutreachStatus(row.current_status);
        counts[status] = Number(counts[status] || 0) + 1;
      });
      return counts;
    }

    function renderOutreachActions(rows) {
      if (!outreachActions) return;
      var existingBadge = outreachActions.querySelector("[data-outreach-count]");
      outreachActions.innerHTML = "";
      if (existingBadge) outreachActions.appendChild(existingBadge);
      outreachActions.insertAdjacentHTML("beforeend",
        '<label class="dash-outreach-filter" data-fr-tooltip="Filter daftar outreach"><i class="fas fa-filter" aria-hidden="true"></i><span>Filter daftar outreach</span>' +
        '<select data-outreach-filter aria-label="Filter daftar outreach">' +
          '<option value="today"' + (currentFilter === "today" ? " selected" : "") + '>Hari ini</option>' +
          '<option value="actionable"' + (currentFilter === "actionable" ? " selected" : "") + '>Perlu aksi</option>' +
          '<option value="overdue"' + (currentFilter === "overdue" ? " selected" : "") + '>Overdue</option>' +
          '<option value="mine"' + (currentFilter === "mine" ? " selected" : "") + '>Milik saya</option>' +
          '<option value="unassigned"' + (currentFilter === "unassigned" ? " selected" : "") + '>Belum assigned</option>' +
          '<option value="all"' + (currentFilter === "all" ? " selected" : "") + '>Semua</option>' +
        '</select></label>');
      var filter = outreachActions.querySelector("[data-outreach-filter]");
      if (filter) {
        filter.addEventListener("change", function () {
          currentFilter = filter.value || "today";
          render(lastRows, lastSummary, lastPipeline, currentUser, lastGoogleContacts);
        });
      }
      if (!rows.length) return;
      if (!lastGoogleContacts.connected) {
        outreachActions.insertAdjacentHTML("beforeend", renderPillActionButton({
          label: "Hubungkan Google Contacts",
          icon: "fab fa-google",
          tone: "primary",
          tooltip: lastGoogleContacts.migration_required ? "Tabel koneksi Google Contacts belum siap" : "Hubungkan Google Contacts khusus staff untuk menyimpan kontak outreach",
          attrs: {
            "data-connect-google-contacts": "",
            disabled: lastGoogleContacts.migration_required ? "" : null,
          },
        }));
      } else {
        outreachActions.insertAdjacentHTML("beforeend", googleContacts.renderConnectedPill(lastGoogleContacts));
        outreachActions.insertAdjacentHTML("beforeend", googleContacts.renderHealthPill(lastGoogleContacts));
        outreachActions.insertAdjacentHTML("beforeend", renderActionButton({
          label: "Hubungkan ulang Google Contacts",
          icon: "fas fa-sync-alt",
          tooltip: "Hubungkan ulang jika mengganti akun Google atau izin kontak bermasalah",
          attrs: {
            "data-reconnect-google-contacts": "",
          },
        }));
        outreachActions.insertAdjacentHTML("beforeend", renderActionButton({
          label: "Putuskan Google Contacts",
          icon: "fas fa-unlink",
          tone: "danger",
          tooltip: "Putuskan koneksi Google Contacts untuk akun staff ini",
          attrs: {
            "data-disconnect-google-contacts": "",
          },
        }));
        outreachActions.insertAdjacentHTML("beforeend", renderActionButton({
          label: "Simpan kontak",
          icon: "fas fa-address-book",
          tone: "primary",
          tooltip: "Simpan kontak outreach ke Google Contacts akun staff yang sedang login",
          attrs: {
            "data-save-google-contacts": "",
          },
        }));
      }
      var button = outreachActions.querySelector("[data-save-google-contacts]");
      if (button) {
        button.addEventListener("click", function () {
          saveGoogleContacts(button, rows);
        });
      }
      var connectButton = outreachActions.querySelector("[data-connect-google-contacts]");
      if (connectButton) {
        connectButton.addEventListener("click", function () {
          googleContacts.connect(connectButton);
        });
      }
      var reconnectButton = outreachActions.querySelector("[data-reconnect-google-contacts]");
      if (reconnectButton) {
        reconnectButton.addEventListener("click", function () {
          googleContacts.connect(reconnectButton);
        });
      }
      var disconnectButton = outreachActions.querySelector("[data-disconnect-google-contacts]");
      if (disconnectButton) {
        disconnectButton.addEventListener("click", function () {
          googleContacts.disconnect(disconnectButton);
        });
      }
    }

    async function logOutreach(link) {
      try {
        link.disabled = true;
        link.classList.add("is-busy");
        await options.postDashboardAction({
          action: "log_outreach",
          franchise_id: link.getAttribute("data-franchise-id"),
          contact_value: link.getAttribute("data-contact") || "",
          message_text: link.getAttribute("data-message") || "",
          outcome: "contacted",
        });
        link.classList.remove("is-busy");
        link.classList.add("is-done");
        await options.reloadDashboard();
      } catch (error) {
        link.disabled = false;
        link.classList.remove("is-busy");
        console.warn("Outreach log failed", error);
      }
    }

    async function updateOutreachStatus(franchiseId, status, control) {
      if (!franchiseId || !status) return;
      if (control && control.classList && control.classList.contains("is-busy")) return;
      var previousValue = control && control.tagName === "SELECT" ? control.getAttribute("data-last-value") || "" : "";
      var card = control && control.closest ? control.closest("[data-outreach-card]") : null;
      if (!card && outreachBoard) card = outreachBoard.querySelector('[data-outreach-card][data-franchise-id="' + cssEscape(franchiseId) + '"]');
      if (!card) card = findOutreachCard(franchiseId);
      var context = collectStatusContext(card);
      var reasonControl = status === "burned" && card ? card.querySelector("[data-outreach-burned-reason]") : null;
      if (status === "burned" && !context.burnedReason) {
        var statusSelect = card && card.querySelector("[data-outreach-status-select]");
        if (statusSelect) {
          statusSelect.value = "burned";
          toggleBurnedReason(statusSelect);
        }
        if (reasonControl) reasonControl.focus();
        options.setStatus("Pilih alasan Burned untuk menyimpan status.", true);
        return;
      }
      try {
        if (control && "disabled" in control) control.disabled = true;
        if (reasonControl) reasonControl.disabled = true;
        if (control && control.classList) control.classList.add("is-busy");
        await options.postDashboardAction({
          action: "update_outreach_status",
          franchise_id: franchiseId,
          status: status,
          notes: context.notes,
          burned_reason: context.burnedReason,
          next_follow_up_at: context.nextFollowUpAt,
        });
        options.setStatus("Status outreach diperbarui.", false);
        await options.reloadDashboard();
      } catch (error) {
        if (control && control.tagName === "SELECT" && previousValue) {
          control.value = previousValue;
          toggleBurnedReason(control);
        }
        options.setStatus(error.message || "Status outreach gagal diperbarui.", true);
      } finally {
        if (control && "disabled" in control) control.disabled = false;
        if (reasonControl) reasonControl.disabled = false;
        if (control && control.classList) control.classList.remove("is-busy");
      }
    }

    function collectStatusContext(card) {
      var notes = card && card.querySelector("[data-outreach-note]") ? card.querySelector("[data-outreach-note]").value.trim() : "";
      var burnedReason = card && card.querySelector("[data-outreach-burned-reason]") ? card.querySelector("[data-outreach-burned-reason]").value : "";
      return {
        notes: notes,
        burnedReason: burnedReason,
        nextFollowUpAt: "",
      };
    }

    function toggleBurnedReason(select) {
      var franchiseId = select.getAttribute("data-franchise-id") || "";
      var card = select.closest("[data-outreach-card]") || findOutreachCard(franchiseId);
      var wrap = card && card.querySelector("[data-burned-reason-wrap]");
      if (!wrap) return;
      wrap.hidden = select.value !== "burned";
    }

    function findOutreachCard(franchiseId) {
      var selector = '[data-outreach-card][data-franchise-id="' + cssEscape(franchiseId) + '"]';
      return (outreachWorklist && outreachWorklist.querySelector(selector)) || (outreachBoard && outreachBoard.querySelector(selector));
    }

    function cssEscape(value) {
      if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
      return String(value || "").replace(/["\\]/g, "\\$&");
    }

    async function saveGoogleContacts(button, rows) {
      try {
        button.disabled = true;
        button.classList.add("is-busy");
        googleContacts.hideNotice();
        options.setStatus("Menyimpan kontak ke Google Contacts...", false);
        var result = await options.postDashboardAction({
          action: "save_outreach_google_contacts",
          franchise_ids: rows.slice(0, 200).map(function (row) { return row.id; }),
          limit: 200,
        });
        button.classList.remove("is-busy");
        button.classList.add("is-done");
        var skipped = Number(result.duplicate_skipped || 0);
        var message = result.message || ("Kontak tersimpan: " + Number(result.saved || 0).toLocaleString("id-ID") + " dari " + Number(result.requested || 0).toLocaleString("id-ID") + ".");
        if (skipped) message += " " + skipped.toLocaleString("id-ID") + " dilewati karena sudah ada.";
        options.setStatus(message, false);
        googleContacts.hideNotice();
      } catch (error) {
        button.disabled = false;
        button.classList.remove("is-busy");
        var formatted = googleContacts.formatError(error);
        options.setStatus(formatted.message, true);
        if (formatted.showNotice) googleContacts.showNotice(formatted);
      }
    }

    return { render: render };
  }

  window.FranchiseDashboardOutreach = { createOutreach: createOutreach };
})(window);
