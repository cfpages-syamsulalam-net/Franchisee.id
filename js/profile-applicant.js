(function (window) {
  function createRenderer(state, helpers) {
    var attr = helpers.attr;
    var escapeHtml = helpers.escapeHtml;
    // The page owns the one decision about revisions; without it nothing is bound.
    var proofView = helpers.proofView || function () {
      return { items: (state.data && state.data.brand_proofs) || [], row: null, action: "start" };
    };

    // What a revision is waiting for, in the reader's words. Stored state names and reason codes are never shown;
    // the server sends the sentence for a refusal.
    var STATE_TEXT = {
      started: "Unggah sertifikat merek asli dari DJKI.",
      certificate_check: "Sertifikat sedang diperiksa.",
      awaiting_signature: "Tanda tangani dengan akun pribadi VIDA dan langsung unggah berkas asli.",
      letter_check: "Surat sedang diperiksa.",
      granted: "Nama penanda tangan sesuai dengan nama pemegang merek.",
      unverified: "Belum berhasil.",
      cancelled: "Dibatalkan.",
      superseded: "Diganti dengan pemeriksaan yang lebih baru.",
      expired: "Masa perlindungan merek pada sertifikat sudah berakhir."
    };

    var MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

    // A stored UTC time in the reader's words, on the Jakarta clock.
    function wib(at) {
      var local = new Date(at + 7 * 3600000);
      var two = function (n) { return (n < 10 ? "0" : "") + n; };
      return local.getUTCDate() + " " + MONTHS[local.getUTCMonth()] + " pukul " + two(local.getUTCHours()) + "." + two(local.getUTCMinutes()) + " WIB";
    }

    // The target and the hard end of a letter waiting for its signature, as the server computed them.
    function signingText(p) {
      var at = function (stored) { return Date.parse(String(stored || "").replace(" ", "T") + "Z"); };
      var hard = at(p.hard_deadline_at || p.upload_deadline_at);
      if (!isFinite(hard)) return "";
      var target = p.target_at ? at(p.target_at) : hard - 6 * 3600000;
      return "Tanda tangani dengan akun pribadi VIDA dan langsung unggah berkas asli. Usahakan sebelum " + wib(target)
        + ". Batas akhir " + wib(hard) + "." + (Date.now() > target ? " Batas target sudah lewat, unggah sekarang." : "");
    }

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
             Merek: <strong>${escapeHtml(p.cert_brand_name || "-")}</strong> &middot; Reg: ${escapeHtml(p.registration_number || "-")} &middot; Kelas: ${escapeHtml(p.cert_class || "-")} &middot; Pemegang: ${escapeHtml(p.holder_display_name || "-")} &middot; Berlaku s/d: ${escapeHtml(p.protection_end || "-")}
           </div>
           <div class="fr-proof-diagram" aria-label="Area tanda tangan">
             <svg viewBox="0 0 595 842" role="img" aria-label="Diagram halaman: tanda tangan hanya di kotak kosong tengah" width="180" height="255" style="border:1px solid #cbd5e1;background:#fff;max-width:100%;height:auto">
               <rect x="0" y="0" width="595" height="842" fill="#fff" stroke="#94a3b8"/>
               <rect x="20" y="40" width="300" height="10" fill="#cbd5e1"/>
               <rect x="20" y="60" width="420" height="6" fill="#e2e8f0"/>
               <rect x="20" y="74" width="420" height="6" fill="#e2e8f0"/>
               <rect x="20" y="88" width="360" height="6" fill="#e2e8f0"/>
               <rect x="40" y="227" width="515" height="135" fill="#f8fafc" stroke="#0f766e" stroke-width="2"/>
               <text x="297" y="290" text-anchor="middle" font-size="18" fill="#0f766e" font-family="sans-serif">Tanda tangan saja</text>
               <text x="297" y="315" text-anchor="middle" font-size="12" fill="#475569" font-family="sans-serif">di ruang kosong tengah halaman</text>
               <rect x="20" y="430" width="420" height="6" fill="#e2e8f0"/>
               <rect x="20" y="446" width="420" height="6" fill="#e2e8f0"/>
               <rect x="20" y="462" width="260" height="6" fill="#e2e8f0"/>
             </svg>
           </div>
           <div class="fr-profile-muted">Letakkan tanda tangan saja di ruang kosong tengah halaman. Jangan tambah nama atau tanggal. Jangan ubah isi surat.</div>`
        : "";
      // A revision made before name matching is history only.
      var oldRevision = p.purpose === "takedown" || (p.state === "granted" && p.evidence_mode !== "personal_name_match_v1");
      var stateText = unconfirmed ? "Menunggu konfirmasi."
        : (oldRevision && !isOpen ? "Tidak berlaku lagi." : (isAwaiting && signingText(p) || STATE_TEXT[p.state] || "Tidak berlaku lagi."));
      var repairHref = `/profil/?tab=summary&amp;listing=${encodeURIComponent(p.franchise_id || "")}#bukti-merek`;
      var repairHtml = oldRevision ? "" : ` · <a href="${repairHref}">Mulai lagi</a>`;
      var reasonText = p.state === "unverified" && p.reason_code
        ? `<div class="fr-profile-muted" data-proof-reason="${attr(p.reason_code)}">${escapeHtml(p.reason_message || "Belum dapat diperiksa.")} <a href="/peraturan-waralaba/#data-merek">Aturan data merek</a>${repairHtml}</div>`
        : "";
      var dl = isAwaiting && !oldRevision
        ? ` <button type="button" class="fr-profile-inline-cta" data-proof-download="${attr(p.id || "")}">Unduh surat</button>`
        : "";
      var cancelBtn = isOpen
        ? ` <button type="button" class="fr-profile-secondary" data-proof-cancel="${attr(p.id || "")}">Batalkan</button>`
        : "";
      var replaceBtn = isOpen && !oldRevision
        ? ` <button type="button" class="fr-profile-secondary" data-proof-replace="${attr(p.id || "")}">Mulai lagi</button>`
        : "";
      var deliveryLabel = p.delivery_status === "confirmed"
        ? " · Sudah tayang"
        : (p.delivery_status === "pending" ? " · Menunggu penerbitan" : "");
      return `<div class="fr-profile-list-item" data-proof-row="${attr(p.id || "")}" data-proof-state="${attr(unconfirmed ? "unconfirmed" : (p.state || ""))}">
        <strong>${escapeHtml(p.target_slug || p.franchise_id || "")}</strong>
        <div class="fr-profile-muted">${escapeHtml(stateText)}${escapeHtml(deliveryLabel)}</div>
        ${previewHtml}${reasonText}${dl}${cancelBtn}${replaceBtn}
      </div>`;
    }

    function noticesPanel() {
      var data = state.data || {};
      // Every applicant notice invites the name check, so none is shown while the check is closed.
      var notices = data.brand_proof_auto_enabled === true ? data.applicant_notices || [] : [];
      var history = data.application_history || [];
      var noticeHtml = notices.length
        ? notices.map(noticeCard).join("")
        : data.brand_proof_auto_enabled === true ? `<p class="fr-profile-muted">Belum ada penawaran yang menunggu bukti merek.</p>` : "";
      var owned = Array.isArray(data.owned_franchises) ? data.owned_franchises : [];
      var selectedListingId = "";
      try {
        selectedListingId = new URLSearchParams(window.location.search || "").get("listing") || "";
      } catch (_err) {
        selectedListingId = "";
      }
      var formEnabled = data.brand_proof_auto_enabled === true;
      var matchedOwned = selectedListingId
        ? owned.find(function (item) { return item.id === selectedListingId || item.slug === selectedListingId; })
        : (owned.length === 1 ? owned[0] : null);
      var selectedSlug = matchedOwned ? (matchedOwned.slug || matchedOwned.id || "") : "";
      var listingOptions = owned.map(function (item) {
        var isSel = matchedOwned && item === matchedOwned ? " selected" : "";
        return `<option value="${attr(item.slug || item.id || "")}" data-pub-id="${attr(item.publication_id || "")}" data-franchise-id="${attr(item.id || "")}"${isSel}>${escapeHtml(item.brand_name || item.slug || item.id || "")}</option>`;
      }).join("");
      var view = proofView("badge", selectedSlug);
      var awaitingProof = view.action === "letter" ? view.row : null;
      var startedProof = view.action === "certificate" ? view.row : null;
      var resumeProof = awaitingProof || startedProof;
      var waiting = view.action === "checking" || view.action === "unresolved";

      var proofHistoryHtml = `<div class="fr-profile-list" data-proof-history>${view.items.map(proofRow).join("")}</div>`;

      var targetFieldHtml = `<input type="hidden" name="purpose" value="badge">
           <label for="bp-listing">Pilih penawaran</label>
           <select id="bp-listing" name="slug" ${resumeProof ? "" : "required"}>
             <option value="">Pilih penawaran...</option>
             ${listingOptions}
           </select>`;

      var proofForm = `
        <div class="fr-profile-notice" data-proof-instructions>
          <i class="fas fa-circle-info" aria-hidden="true"></i>
          <div>
            ${formEnabled && !owned.length
              ? `<p>Buat halaman brand Anda dulu, lalu kembali ke sini untuk mencocokkan nama. <a href="/daftar/?role=franchisor&amp;continue=1">Buat halaman brand</a></p>`
              : formEnabled
              ? `<p>Unggah sertifikat merek asli dari DJKI. Berkas disimpan sementara secara privat, paling lama 24 jam.</p>`
              : `<p>Pemeriksaan nama pemegang merek belum dibuka. Penawaran Anda tetap tayang tanpa pemeriksaan ini. Jangan kirim sertifikat lewat kolom foto atau brosur. Untuk bantuan, hubungi email@franchisee.id.</p>`}
          </div>
        </div>
        <form class="fr-profile-declare-form" id="brand-proof-form" data-brand-proof-form data-purpose="badge" data-selected-slug="${attr(selectedSlug)}" data-resume-proof-id="${attr(resumeProof ? resumeProof.id : "")}" data-resume-state="${attr(resumeProof ? resumeProof.state : "")}" method="post" action="/trademark-proof">
          ${targetFieldHtml}
          <label for="bp-reg">Nomor registrasi DJKI (sertakan angka nol di depan)</label>
          <input id="bp-reg" name="claimed_registration_number" type="text" placeholder="IDM000123456" pattern="IDM[0-9]{6,12}" ${resumeProof ? "" : "required"} autocomplete="off" />
          <label for="bp-class">Kelas merek (Nice 1-45)</label>
          <input id="bp-class" name="claimed_class" type="text" placeholder="43" pattern="[0-9]{1,2}" ${resumeProof ? "" : "required"} autocomplete="off" />
          <label for="bp-cert">Unggah sertifikat merek asli dari DJKI (maks. 5 MiB)</label>
          <input id="bp-cert" name="certificate_pdf" type="file" accept="application/pdf,.pdf" ${formEnabled ? "" : "disabled"} />
          <p class="fr-profile-muted">Nama merek dibaca otomatis dari gambar pada sertifikat. Gambar merek dikirim ke Cloudflare dan Z.ai untuk dibaca.</p>
          <label for="bp-letter">Unggah surat yang sudah ditandatangani (maks. 5 MiB)</label>
          <input id="bp-letter" name="signed_letter_pdf" type="file" accept="application/pdf,.pdf" ${formEnabled ? "" : "disabled"} />
          <p class="fr-profile-muted">Yang tampil ke publik bila cocok: tanda “Nama penanda tangan sesuai dengan nama pemegang merek”, tanggal pemeriksaan, nomor merek dan kelas. Nama Anda, alamat pemegang merek dan berkas tidak ditampilkan. <a href="/peraturan-waralaba/#data-merek">Aturan data merek</a>.</p>
          <button type="submit" class="fr-profile-button" ${formEnabled && !waiting ? "" : "disabled"}>${awaitingProof ? "Unggah surat yang sudah ditandatangani" : (startedProof ? "Unggah ulang sertifikat DJKI" : "Mulai pemeriksaan nama")}</button>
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
        <section class="fr-profile-applicant" id="bukti-merek" aria-label="Cocokkan nama pemegang merek dan status pengajuan" tabindex="-1">
          <h2 class="fr-profile-section-title"><i class="fas fa-file-signature" aria-hidden="true"></i> Cocokkan nama pemegang merek</h2>
          <p class="fr-profile-copy">Kami mencocokkan nama penanda tangan dengan nama pada sertifikat merek. Penawaran bisa tayang tanpa pemeriksaan ini.</p>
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
