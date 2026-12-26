(function (window) {
  function createRenderer(state, helpers) {
    var attr = helpers.attr;
    var escapeHtml = helpers.escapeHtml;

    function noticesPanel() {
      var data = state.data || {};
      var notices = data.applicant_notices || [];
      var history = data.application_history || [];
      var noticeHtml = notices.length
        ? notices.map(function (notice) {
          var href = notice.link && notice.link.href ? notice.link.href : "/profil/#bukti-merek";
          var label = notice.link && notice.link.label ? notice.link.label : "Buka bagian bukti merek";
          return `
            <div class="fr-profile-notice" data-applicant-notice data-review-id="${attr(notice.review_id)}">
              <i class="fas fa-file-signature" aria-hidden="true"></i>
              <div>
                <strong>${escapeHtml(notice.brand_name || "Pengajuan brand")}: ${escapeHtml(notice.missing || "Bukti hubungan dengan pemilik merek")}</strong>
                <p>${escapeHtml(notice.message || "")}</p>
                ${notice.contact_channel ? `<p class="fr-profile-muted">Kirimkan dokumen melalui ${escapeHtml(notice.contact_channel)}.</p>` : ""}
                <a class="fr-profile-inline-cta" href="${attr(href)}">${escapeHtml(label)}</a>
              </div>
            </div>`;
        }).join("")
        : `<p class="fr-profile-muted">Tidak ada permintaan bukti merek yang menunggu saat ini.</p>`;
      var historyHtml = history.length
        ? `<div class="fr-profile-list">${history.map(function (item) {
          var sites = (item.per_site_delivery || []).map(function (site) {
            var label = site.delivery_status === "verified"
              ? "Sudah tayang" + (site.verified_at ? " " + site.verified_at : "")
              : site.delivery_status === "not_published"
                ? "Belum tayang"
                : "Penerbitan tertunda";
            return `<span class="fr-profile-distribution-chip is-${attr(site.delivery_status)}"><i class="fas fa-network-wired" aria-hidden="true"></i> ${escapeHtml(site.domain)} · ${escapeHtml(label)}${site.public_url ? ` <a href="${attr(site.public_url)}" target="_blank" rel="noopener">Lihat</a>` : ""}</span>`;
          }).join("");
          var correction = item.correction_url
            ? `<a class="fr-profile-secondary" href="${attr(item.correction_url)}"><i class="fas fa-rotate-right" aria-hidden="true"></i> Perbaiki pengajuan</a>`
            : "";
          return `
            <div class="fr-profile-list-item" data-application-history="${attr(item.review_id)}">
              <strong>${escapeHtml(item.brand_name || item.franchise_id)}</strong>
              <div class="fr-profile-muted">${escapeHtml(item.status_label || item.status || "")} · Diajukan ${escapeHtml(item.submitted_at || "")}${item.decided_at ? " · Diputuskan " + escapeHtml(item.decided_at) : ""}</div>
              <div class="fr-profile-muted">Nomor tanda terima: ${escapeHtml(item.receipt || item.review_id || "")}</div>
              ${sites ? `<div class="fr-profile-chip-row">${sites}</div>` : ""}
              ${correction}
            </div>`;
        }).join("")}</div>`
        : `<p class="fr-profile-muted">Belum ada pengajuan brand.</p>`;
      return `
        <section class="fr-profile-applicant" id="bukti-merek" aria-label="Bukti hubungan dengan pemilik merek dan status pengajuan" tabindex="-1">
          <h2 class="fr-profile-section-title"><i class="fas fa-file-signature" aria-hidden="true"></i> Bukti Merek dan Status Pengajuan</h2>
          <p class="fr-profile-copy">Bagian ini memuat bukti hubungan dengan pemilik merek yang diminta admin, serta riwayat pengajuan brand Anda.</p>
          ${noticeHtml}
          <h3 class="fr-profile-section-title"><i class="fas fa-clock-rotate-left" aria-hidden="true"></i> Riwayat Pengajuan</h3>
          ${historyHtml}
        </section>`;
    }

    return { noticesPanel: noticesPanel };
  }

  window.FranchiseProfileApplicant = { createRenderer: createRenderer };
})(window);
