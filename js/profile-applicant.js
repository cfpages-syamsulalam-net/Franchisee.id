(function (window) {
  function createRenderer(state, helpers) {
    var attr = helpers.attr;
    var escapeHtml = helpers.escapeHtml;

    function noticeCard(notice) {
      var link = notice.link && notice.link.href ? notice.link : { href: "/peraturan-waralaba/#data-merek", label: "Mengapa bukti diperlukan?" };
      var fix = notice.fix_link && notice.fix_link.href ? notice.fix_link : { href: "/profil/#bukti-merek", label: "Lihat cara melengkapi bukti" };
      return `
            <div class="fr-profile-notice" data-applicant-notice data-review-id="${attr(notice.review_id || "")}">
              <i class="fas fa-file-signature" aria-hidden="true"></i>
              <div>
                <strong>${escapeHtml(notice.brand_name || "Pengajuan brand")}</strong>
                <p>${escapeHtml(notice.message || "")}</p>
                <a class="fr-profile-inline-cta" href="${attr(link.href)}">${escapeHtml(link.label)}</a>
                <a class="fr-profile-inline-cta" href="${attr(fix.href)}">${escapeHtml(fix.label)}</a>
              </div>
            </div>`;
    }

    var DECLARATION_SUMMARY_FIELDS = {
      contact: [
        ["company_name", "Perusahaan"],
        ["pic_name", "PIC"],
        ["email_contact", "Email"],
        ["country_code", "Kode negara"],
        ["whatsapp", "WhatsApp"],
        ["phone", "Telepon"],
        ["office_address", "Alamat kantor"],
        ["website_url", "Situs web"],
        ["instagram_url", "Instagram"],
        ["facebook_url", "Facebook"],
        ["tiktok_url", "TikTok"],
        ["youtube_url", "YouTube"],
        ["linkedin_url", "LinkedIn"],
      ],
      investment: [
        ["min_capital", "Modal minimum"],
        ["min_investment_idr", "Investasi minimum"],
        ["max_investment_idr", "Investasi maksimum"],
        ["total_investment_idr", "Total investasi"],
        ["fee_license_idr", "Biaya lisensi"],
        ["fee_capex_idr", "Biaya modal awal"],
        ["fee_construction_idr", "Biaya renovasi/konstruksi"],
        ["working_capital_idr", "Modal kerja"],
        ["estimated_bep_months", "Perkiraan balik modal", " bulan"],
        ["estimated_bep_min_months", "Perkiraan balik modal minimum", " bulan"],
        ["estimated_bep_max_months", "Perkiraan balik modal maksimum", " bulan"],
        ["omzet_monthly_idr", "Perkiraan omzet bulanan"],
        ["omzet_monthly_min_idr", "Perkiraan omzet minimum"],
        ["omzet_monthly_max_idr", "Perkiraan omzet maksimum"],
        ["hpp_percent", "Persentase HPP", "%"],
        ["net_profit_percent", "Persentase laba bersih", "%"],
        ["net_profit_monthly_min_idr", "Perkiraan laba minimum"],
        ["net_profit_monthly_max_idr", "Perkiraan laba maksimum"],
        ["royalty_percent", "Royalti", "%"],
        ["royalty_basis", "Dasar royalti"],
        ["royalty_period", "Periode royalti"],
      ],
      descriptions: [
        ["short_desc", "Deskripsi singkat"],
        ["full_desc", "Deskripsi lengkap"],
        ["support_system", "Dukungan"],
        ["location_requirement", "Kriteria lokasi"],
        ["additional_cost_notes", "Catatan biaya"],
        ["outlet_type", "Tipe outlet"],
        ["city_origin", "Kota asal"],
        ["brand_country", "Negara asal brand"],
        ["target_market", "Target pasar"],
        ["year_established", "Tahun berdiri"],
        ["min_area_sqm", "Luas lokasi minimum"],
        ["min_staff_count", "Jumlah staf minimum"],
        ["setup_duration_days", "Durasi persiapan"],
        ["rent_cost_text", "Estimasi biaya sewa"],
        ["contract_duration_months", "Durasi kontrak", " bulan"],
        ["outlets_location", "Sebaran outlet"],
      ],
      media: [
        ["logo_url", "Logo"],
        ["cover_url", "Sampul"],
        ["gallery_urls", "Galeri"],
        ["video_url", "Video"],
        ["proposal_url", "Proposal"],
      ],
      package: [
        ["package_name", "Paket"],
        ["price_idr", "Harga paket"],
        ["min_capital_idr", "Modal minimum paket"],
        ["max_capital_idr", "Modal maksimum paket"],
        ["description", "Deskripsi paket"],
      ],
    };

    function declarationSummaryHtml(summary) {
      if (!summary || typeof summary !== "object") {
        return `<p class="fr-profile-muted">Ringkasan data belum tersedia. Muat ulang profil.</p>`;
      }
      var lines = [];
      function add(label, value, suffix) {
        if (value === null || value === undefined || value === "") return;
        lines.push(`<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(String(value) + (suffix || ""))}</li>`);
      }
      function addSection(sectionKey) {
        var section = summary[sectionKey] || {};
        var fields = DECLARATION_SUMMARY_FIELDS[sectionKey] || [];
        fields.forEach(function (entry) {
          var key = entry[0];
          var label = entry[1];
          var suffix = entry[2] || "";
          if (sectionKey === "investment" && key === "min_investment_idr" && section.min_investment_idr === section.min_capital) {
            return;
          }
          add(label, section[key], suffix);
        });
      }
      addSection("contact");
      addSection("investment");
      addSection("descriptions");
      if (Array.isArray(summary.locations) && summary.locations.length) {
        add("Lokasi", summary.locations.map(function (loc) { return loc && loc.city ? loc.city : ""; }).filter(Boolean).join(", "));
      }
      addSection("media");
      addSection("package");
      var missing = Array.isArray(summary.missing_field_labels) && summary.missing_field_labels.length
        ? summary.missing_field_labels
        : (Array.isArray(summary.missing_fields) ? summary.missing_fields : []);
      var missingHtml = missing.length
        ? `<p class="fr-profile-muted" data-declare-missing><strong>Kolom belum lengkap:</strong> ${escapeHtml(missing.join(", "))}.</p>`
        : "";
      return `${missingHtml}<ul class="fr-profile-declare-summary">${lines.join("")}</ul>`;
    }

    function noticesPanel() {
      var data = state.data || {};
      var notices = data.applicant_notices || [];
      var history = data.application_history || [];
      var noticeHtml = notices.length
        ? notices.map(noticeCard).join("")
        : `<p class="fr-profile-muted">Belum ada penawaran yang menunggu bukti merek.</p>`;
      var proofHelp = `
        <div class="fr-profile-notice" data-proof-instructions>
          <i class="fas fa-circle-info" aria-hidden="true"></i>
          <div>
            <p>Fitur unggah bukti merek belum tersedia. Untuk menanyakan caranya, hubungi email@franchisee.id. Jangan kirim sertifikat lewat kolom foto atau brosur.</p>
          </div>
        </div>`;
      var historyHtml = history.length
        ? `<div class="fr-profile-list">${history.map(function (item) {
          var sites = (item.per_site_delivery || []).map(function (site) {
            var label = site.delivery_status === "verified"
              ? "Sudah tayang" + (site.verified_at ? " " + site.verified_at : "")
              : site.delivery_status === "not_published"
                ? "Tidak ditampilkan"
                : "Menunggu penerbitan";
            return `<span class="fr-profile-distribution-chip is-${attr(site.delivery_status)}"><i class="fas fa-network-wired" aria-hidden="true"></i> ${escapeHtml(site.domain)} · ${escapeHtml(label)}${site.public_url ? ` <a href="${attr(site.public_url)}" target="_blank" rel="noopener">Lihat</a>` : ""}</span>`;
          }).join("");
          var correction = item.correction_url
            ? `<a class="fr-profile-secondary" href="${attr(item.correction_url)}"><i class="fas fa-rotate-right" aria-hidden="true"></i> Perbaiki pengajuan</a>`
            : "";
          var declareForm = item.awaiting_declaration && item.review_id
            ? `<form class="fr-profile-declare-form" data-declare-pending-form>
                <input type="hidden" name="review_id" value="${attr(item.review_id)}">
                <input type="hidden" name="wording_version" value="id-2026-12-26-v1">
                <input type="hidden" name="declaration_version" value="${attr(item.declaration_version || "")}">
                <h4>Periksa data pengajuan</h4>
                ${declarationSummaryHtml(item.declaration_summary)}
                <label class="fr-profile-declare-option"><input type="checkbox" name="declare_authority" required> <span>Saya pemilik merek ini atau memegang izin tertulis dari pemilik merek.</span></label>
                <label class="fr-profile-declare-option"><input type="checkbox" name="declare_truth" required> <span>Informasi yang saya kirim benar dan saya bertanggung jawab atas informasi tersebut.</span></label>
                <p class="fr-profile-muted">Dengan mengirim, penawaran diterbitkan otomatis tanpa pemeriksaan admin. Syarat dan pernyataan dijelaskan di <a href="/peraturan-waralaba/#pernyataan-franchisor">pernyataan franchisor</a>.</p>
                <button type="submit" class="fr-profile-button">Lengkapi pernyataan</button>
                <p class="fr-profile-muted" data-declare-message role="status"></p>
              </form>`
            : "";
          return `
            <div class="fr-profile-list-item" data-application-history="${attr(item.review_id || "")}">
              <strong>${escapeHtml(item.brand_name || item.franchise_id)}</strong>
              <div class="fr-profile-muted">${escapeHtml(item.status_label || item.status || "")} · Diajukan ${escapeHtml(item.submitted_at || "")}${item.decided_at ? " · Diputuskan " + escapeHtml(item.decided_at) : ""}</div>
              <div class="fr-profile-muted">Nomor tanda terima: ${escapeHtml(item.receipt || item.review_id || "")}</div>
              ${sites ? `<div class="fr-profile-chip-row">${sites}</div>` : ""}
              ${declareForm}
              ${correction}
            </div>`;
        }).join("")}</div>`
        : `<p class="fr-profile-muted">Belum ada pengajuan brand.</p>`;
      return `
        <section class="fr-profile-applicant" id="bukti-merek" aria-label="Bukti hubungan dengan pemilik merek dan status pengajuan" tabindex="-1">
          <h2 class="fr-profile-section-title"><i class="fas fa-file-signature" aria-hidden="true"></i> Bukti Merek dan Status Pengajuan</h2>
          <p class="fr-profile-copy">Penawaran bisa tayang tanpa bukti merek. Bukti dipakai untuk mendapatkan tanda bahwa kepemilikan merek sudah diperiksa.</p>
          ${proofHelp}
          ${noticeHtml}
          <h3 class="fr-profile-section-title"><i class="fas fa-clock-rotate-left" aria-hidden="true"></i> Riwayat Pengajuan</h3>
          ${historyHtml}
        </section>`;
    }

    return { noticesPanel: noticesPanel };
  }

  window.FranchiseProfileApplicant = { createRenderer: createRenderer };
})(window);
