(function (window) {
  function createRenderer(state, helpers) {
    var attr = helpers.attr;
    var escapeHtml = helpers.escapeHtml;
    // The page owns the one decision about revisions; without it nothing is bound.
    var proofView = helpers.proofView || function () {
      return { items: (state.data && state.data.brand_proofs) || [], row: null, action: "start" };
    };

    var REASON_EXPLANATIONS = {
      pdf_unsigned: "Tanda tangan digital tidak ditemukan. Unduh PDF asli dari akun DJKI Anda tanpa mengompres atau menggabungkannya.",
      pdf_incremental_update: "File sudah diubah atau disimpan ulang setelah ditandatangani. Unggah PDF asli dari akun DJKI.",
      pdf_too_large: "Ukuran file melebihi batas 5 MiB.",
      djki_signer_not_pinned: "Penanda tangan sertifikat belum dikenali. Ajukan pemeriksaan format manual.",
      djki_unknown_heading: "Format sertifikat baru belum didukung otomatis. Ajukan pemeriksaan format manual.",
      djki_figurative_mark: "Merek figuratif atau logo memerlukan pemeriksaan manual.",
      djki_multiple_holders: "Merek dengan lebih dari satu pemegang memerlukan pemeriksaan manual.",
      djki_pending_application: "Nomor permohonan merek belum merupakan sertifikat terdaftar.",
      trademark_expired: "Masa perlindungan merek pada sertifikat sudah berakhir.",
      class_activity_mismatch: "Kelas atau barang/jasa pada sertifikat tidak cocok dengan aktivitas usaha pada listing.",
      brand_name_mismatch: "Nama merek pada sertifikat tidak cocok persis dengan nama merek pada listing.",
      declaration_conflict: "Nomor registrasi pada sertifikat berbeda dengan nomor HAKI yang tercatat pada listing.",
      letter_holder_link_missing: "Tanda tangan belum memuat tautan identitas pemegang merek yang dapat diverifikasi.",
      letter_company_authority_missing: "Sertifikat pribadi karyawan belum membuktikan kewenangan atas badan usaha pemegang merek.",
      letter_holder_name_mismatch: "Nama penanda tangan tersertifikasi tidak cocok persis dengan pemegang merek.",
      letter_revocation_unknown: "Status pencabutan sertifikat penanda tangan belum tersedia.",
      letter_cert_revoked: "Sertifikat penanda tangan telah dicabut.",
      letter_base_modified: "Isi surat otorisasi berubah sebelum atau saat ditandatangani.",
      letter_expired: "Batas waktu unggah surat bertanda tangan sudah berakhir.",
      quota_exceeded: "Batas harian pemeriksaan bukti merek tercapai. Silakan coba lagi besok.",
      registration_blocked: "Nomor registrasi ini sedang ditahan karena sengketa atau pencabutan sebelumnya.",
      timeout: "Pemeriksaan melebihi batas waktu. Mulai ulang revisi baru.",
      disabled: "Pemeriksaan otomatis bukti merek sedang dinonaktifkan.",
    };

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

    // One renderer for the profile history and for a revision fetched for the selected target.
    function proofRow(p) {
      // A file was sent and its arrival is not confirmed: the earlier step is neither shown nor offered.
      var unconfirmed = p.unconfirmed === true;
      var isAwaiting = !unconfirmed && p.state === "awaiting_signature";
      var isOpen = ["started", "certificate_check", "awaiting_signature", "letter_check"].indexOf(p.state) !== -1;
      var previewHtml = isAwaiting
        ? `<div class="fr-profile-muted" data-proof-preview="${attr(p.id || "")}">
             Merek: <strong>${escapeHtml(p.cert_brand_name || "-")}</strong> · Reg: ${escapeHtml(p.registration_number || "-")} · Kelas: ${escapeHtml(p.cert_class || "-")} · Pemegang: ${escapeHtml(p.holder_display_name || "-")} · Berlaku s/d: ${escapeHtml(p.protection_end || "-")}
           </div>`
        : "";
      var repairHref = p.purpose === "takedown"
        ? `/profil/?tab=summary&amp;takedown=${encodeURIComponent(p.target_slug || "")}#bukti-merek`
        : `/profil/?tab=summary&amp;listing=${encodeURIComponent(p.franchise_id || "")}#bukti-merek`;
      var repairLabel = p.purpose === "takedown" ? "Perbaiki keberatan" : "Unggah PDF asli";
      var reasonText = p.state === "unverified" && p.reason_code
        ? `<div class="fr-profile-muted" data-proof-reason="${attr(p.reason_code)}">${escapeHtml(REASON_EXPLANATIONS[p.reason_code] || "Tidak dapat diperiksa otomatis.")} <a href="/peraturan-waralaba/#data-merek">Aturan data merek</a> · <a href="${repairHref}">${repairLabel}</a></div>`
        : "";
      var dl = isAwaiting
        ? ` <button type="button" class="fr-profile-inline-cta" data-proof-download="${attr(p.id || "")}">Unduh surat otorisasi</button>`
        : "";
      var cancelBtn = isOpen
        ? ` <button type="button" class="fr-profile-secondary" data-proof-cancel="${attr(p.id || "")}">Batalkan</button>`
        : "";
      var replaceBtn = isOpen
        ? ` <button type="button" class="fr-profile-secondary" data-proof-replace="${attr(p.id || "")}">Ganti revisi</button>`
        : "";
      var inspBtn = p.state === "unverified"
        ? ` <button type="button" class="fr-profile-secondary" data-proof-inspect="${attr(p.id || "")}">Ajukan pemeriksaan format</button>`
        : "";
      var deliveryLabel = p.delivery_status === "confirmed"
        ? " · Sudah tayang"
        : (p.delivery_status === "pending" ? " · Menunggu penerbitan" : "");
      return `<div class="fr-profile-list-item" data-proof-row="${attr(p.id || "")}">
        <strong>${escapeHtml(p.target_slug || p.franchise_id || "")}</strong>
        <div class="fr-profile-muted">${escapeHtml(p.purpose === "takedown" ? "Keberatan pemilik merek" : "Bukti merek")} · Status: ${escapeHtml(unconfirmed ? "menunggu konfirmasi" : (p.state || ""))}${escapeHtml(deliveryLabel)}${p.reason_code ? " (" + escapeHtml(p.reason_code) + ")" : ""}</div>
        ${previewHtml}${reasonText}${dl}${cancelBtn}${replaceBtn}${inspBtn}
      </div>`;
    }

    function noticesPanel() {
      var data = state.data || {};
      var notices = data.applicant_notices || [];
      var history = data.application_history || [];
      var noticeHtml = notices.length
        ? notices.map(noticeCard).join("")
        : `<p class="fr-profile-muted">Belum ada penawaran yang menunggu bukti merek.</p>`;
      var owned = Array.isArray(data.owned_franchises) ? data.owned_franchises : [];
      var selectedListingId = "";
      var takedownSlug = "";
      try {
        var sp = new URLSearchParams(window.location.search || "");
        selectedListingId = sp.get("listing") || "";
        takedownSlug = (sp.get("takedown") || "").trim();
      } catch (_err) {
        selectedListingId = "";
        takedownSlug = "";
      }
      var isTakedown = Boolean(takedownSlug);
      var autoEnabled = data.brand_proof_auto_enabled === true;
      var hidesEnabled = data.brand_proof_hides_enabled === true;
      var formEnabled = isTakedown ? hidesEnabled : autoEnabled;
      var takedownTarget = state.takedownTarget && state.takedownTarget.slug === takedownSlug ? state.takedownTarget : null;
      var matchedOwned = selectedListingId
        ? owned.find(function (item) { return item.id === selectedListingId || item.slug === selectedListingId; })
        : (owned.length === 1 ? owned[0] : null);
      var selectedSlug = isTakedown
        ? (takedownTarget ? takedownTarget.slug : "")
        : (matchedOwned ? (matchedOwned.slug || matchedOwned.id || "") : "");
      var listingOptions = owned.map(function (item) {
        var isSel = matchedOwned && item === matchedOwned ? " selected" : "";
        return `<option value="${attr(item.slug || item.id || "")}" data-pub-id="${attr(item.publication_id || "")}" data-franchise-id="${attr(item.id || "")}"${isSel}>${escapeHtml(item.brand_name || item.slug || item.id || "")}</option>`;
      }).join("");
      var targetPurpose = isTakedown ? "takedown" : "badge";
      var view = proofView(targetPurpose, selectedSlug);
      var awaitingProof = view.action === "letter" ? view.row : null;
      var startedProof = view.action === "certificate" ? view.row : null;
      var resumeProof = awaitingProof || startedProof;
      var waiting = view.action === "checking" || view.action === "unresolved";

      var proofHistoryHtml = `<div class="fr-profile-list" data-proof-history>${view.items.map(proofRow).join("")}</div>`;

      var takedownResolved = !isTakedown || Boolean(takedownTarget);
      var targetFieldHtml = isTakedown
        ? (takedownTarget
          ? `<p class="fr-profile-muted" data-takedown-target><strong>Target keberatan pemilik merek:</strong> ${escapeHtml(takedownTarget.brand_name + " (" + takedownTarget.slug + ")")}${takedownTarget.company_name ? " · " + escapeHtml(takedownTarget.company_name) : ""}${takedownTarget.category ? " · " + escapeHtml(takedownTarget.category) : ""} (tidak memerlukan listing milik Anda; penawaran akan disembunyikan jika bukti lulus).</p>
             <input type="hidden" name="purpose" value="takedown">
             <input type="hidden" name="slug" value="${attr(takedownTarget.slug)}">`
          : `<p class="fr-profile-muted" data-takedown-target-missing>Target publik dengan slug <strong>${escapeHtml(takedownSlug)}</strong> tidak ditemukan atau sedang tidak tayang. Periksa tautan laporan.</p>
             <input type="hidden" name="purpose" value="takedown">
             <input type="hidden" name="slug" value="">`)
        : `<input type="hidden" name="purpose" value="badge">
           <label for="bp-listing">Pilih penawaran</label>
           <select id="bp-listing" name="slug" ${resumeProof ? "" : "required"}>
             <option value="">Pilih penawaran...</option>
             ${listingOptions}
           </select>
           <fieldset>
             <legend>Hubungan dengan pemegang merek</legend>
             <label><input type="radio" name="grant_type" value="owner" checked> Pemilik merek terdaftar</label>
             <label><input type="radio" name="grant_type" value="licensee"> Penerima lisensi (dengan tanda tangan pemilik merek terdaftar)</label>
           </fieldset>
           <div data-licensee-fields>
             <label for="bp-licensee-name">Nama penerima lisensi (wajib bila penerima lisensi)</label>
             <input id="bp-licensee-name" name="licensee_name" type="text" autocomplete="off" />
             <label for="bp-permitted-op">Ruang lingkup operasi yang diizinkan</label>
             <select id="bp-permitted-op" name="permitted_operation">
               <option value="Operasional waralaba">Operasional waralaba</option>
               <option value="Pengoperasian gerai waralaba">Pengoperasian gerai waralaba</option>
             </select>
             <label for="bp-territory">Wilayah lisensi</label>
             <input id="bp-territory" name="territory" type="text" value="Indonesia" autocomplete="off" />
             <label for="bp-perm-end">Tanggal berakhir izin (YYYY-MM-DD)</label>
             <input id="bp-perm-end" name="permission_end" type="date" />
           </div>`;

      var proofForm = `
        <div class="fr-profile-notice" data-proof-instructions>
          <i class="fas fa-circle-info" aria-hidden="true"></i>
          <div>
            ${formEnabled
              ? `<p>Unggah PDF asli sertifikat merek DJKI (maks. 5 MiB). Setelah diperiksa oleh verifier terjadwal, unduh surat otorisasi, tanda tangani di penyedia tersertifikasi, lalu unggah kembali pada revisi yang sama. File disimpan sementara secara privat (maks. 24 jam).</p>`
              : `<p>Pemeriksaan otomatis bukti merek masih dinonaktifkan hingga verifikasi sampel nyata selesai. Penawaran Anda tetap tayang tanpa bukti merek. Untuk bantuan, hubungi email@franchisee.id. Jangan kirim sertifikat lewat kolom foto atau brosur.</p>`}
          </div>
        </div>
        <form class="fr-profile-declare-form" id="brand-proof-form" data-brand-proof-form data-purpose="${attr(targetPurpose)}" data-selected-slug="${attr(selectedSlug)}" data-resume-proof-id="${attr(resumeProof ? resumeProof.id : "")}" data-resume-state="${attr(resumeProof ? resumeProof.state : "")}" method="post" action="/trademark-proof">
          ${targetFieldHtml}
          <label for="bp-reg">Nomor registrasi DJKI (sertakan angka nol di depan)</label>
          <input id="bp-reg" name="claimed_registration_number" type="text" placeholder="IDM000123456" pattern="IDM[0-9]{6,12}" ${resumeProof ? "" : "required"} autocomplete="off" />
          <label for="bp-class">Kelas merek (Nice 1-45)</label>
          <input id="bp-class" name="claimed_class" type="text" placeholder="43" pattern="[0-9]{1,2}" ${resumeProof ? "" : "required"} autocomplete="off" />
          <label for="bp-cert">Unggah PDF asli sertifikat DJKI (maks. 5 MiB)</label>
          <input id="bp-cert" name="certificate_pdf" type="file" accept="application/pdf,.pdf" ${formEnabled && takedownResolved ? "" : "disabled"} />
          <label for="bp-letter">Unggah surat otorisasi bertanda tangan tersertifikasi (maks. 5 MiB)</label>
          <input id="bp-letter" name="signed_letter_pdf" type="file" accept="application/pdf,.pdf" ${formEnabled && takedownResolved ? "" : "disabled"} />
          <p class="fr-profile-muted">Yang akan tampil ke publik bila lulus: merek, nomor registrasi, kelas, nama pemegang, tanggal berakhir, dan tautan pencarian resmi DJKI. Alamat pemilik dan berkas PDF tidak pernah ditampilkan. <a href="/peraturan-waralaba/#data-merek">Aturan data merek</a>.</p>
          <button type="submit" class="fr-profile-button" ${formEnabled && takedownResolved && !waiting ? "" : "disabled"}>${awaitingProof ? "Unggah surat bertanda tangan" : (startedProof ? "Unggah ulang sertifikat DJKI" : (isTakedown ? "Ajukan penyembunyian penawaran" : "Mulai pemeriksaan bukti merek"))}</button>
          <p class="fr-profile-muted" data-proof-status role="status" aria-live="polite"></p>
          <div class="fr-profile-muted" data-proof-refusal hidden>
            <a data-proof-retry href="/profil/?tab=summary#bukti-merek">Coba lagi</a> · <a href="/peraturan-waralaba/#data-merek">Aturan data merek</a>
          </div>
        </form>
        ${proofHistoryHtml}`;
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
          ${proofForm}
          ${noticeHtml}
          <h3 class="fr-profile-section-title"><i class="fas fa-clock-rotate-left" aria-hidden="true"></i> Riwayat Pengajuan</h3>
          ${historyHtml}
        </section>`;
    }

    return { noticesPanel: noticesPanel, proofRow: proofRow };
  }

  window.FranchiseProfileApplicant = { createRenderer: createRenderer };
})(window);
