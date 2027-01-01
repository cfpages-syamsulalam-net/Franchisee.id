export const RULES_PAGE_PATH = "/peraturan-waralaba/";
export const RULES_SOURCE_URL =
  "https://peraturan.bpk.go.id/Download/357030/PP%20Nomor%2035%20Tahun%202024.pdf";

export const RULES_ANCHORS = [
  "waralaba-dan-stpw",
  "prospektus",
  "yang-kami-periksa",
  "pernyataan-franchisor",
  "data-merek",
  "lapor",
];

export const RULES_COPY = {
  "waralaba-dan-stpw":
    "Waralaba memiliki sistem usaha, usaha yang sudah menghasilkan keuntungan, kekayaan intelektual yang terdaftar atau tercatat, dan dukungan berkelanjutan. Pemberi waralaba wajib memiliki Surat Tanda Pendaftaran Waralaba (STPW) sebelum membuat perjanjian. Tanpa STPW, pelaku usaha tidak boleh memakai istilah waralaba untuk nama atau kegiatan usahanya. Di sini, tanpa nomor STPW, penawaran ditampilkan sebagai kemitraan atau peluang usaha. Nomor yang dicantumkan berasal dari franchisor. (PP 35/2024 Pasal 4, 13 dan 37.)",
  prospektus:
    "Pemberi waralaba harus memberikan prospektus tertulis dalam bahasa Indonesia paling lambat 14 hari kalender sebelum penandatanganan. Periksa legalitas, laporan keuangan dua tahun, jumlah gerai dan sertifikat kekayaan intelektual. (Pasal 5.)",
  "yang-kami-periksa":
    "“Dinyatakan oleh franchisor” berarti informasi berasal dari pengelola usaha. “Belum diverifikasi” berarti kami belum memastikannya. Kepemilikan merek, masa berlaku merek terkini, modal, omzet dan laba selalu belum diverifikasi. Tanda “Nama penanda tangan sesuai dengan nama pemegang merek” hanya membandingkan nama. Premium menunjukkan penempatan berbayar. Franchisee.id menyediakan direktori dan tidak menangani pembayaran atau perjanjian Anda.",
  "pernyataan-franchisor":
    "Untuk menayangkan usaha, lengkapi identitas usaha, kebutuhan modal, deskripsi, logo dan kontak. “Saya pemilik merek ini atau memegang izin tertulis dari pemilik merek.” “Informasi yang saya kirim benar dan saya bertanggung jawab atas informasi tersebut.” Kami menyimpan kedua pernyataan, akun, waktu dan versi teksnya. Pernyataan ini tidak membuktikan kepemilikan merek.",
  "data-merek": [
    "Kami memeriksa sertifikat merek dari DJKI dan tanda tangan pada surat untuk penawaran ini.",
    "Nama merek dibaca otomatis dari gambar pada sertifikat. Gambar merek dikirim ke Cloudflare dan Z.ai untuk dibaca.",
    "Tanda “Nama penanda tangan sesuai dengan nama pemegang merek” berarti nama yang telah diperiksa oleh penyedia tanda tangan sama dengan nama pada sertifikat merek.",
    "Dua orang bisa memiliki nama yang sama. Kecocokan nama belum membuktikan bahwa keduanya orang yang sama atau bahwa pengelola usaha berhak menggunakan merek tersebut.",
    "Kami belum memastikan kepemilikan merek saat ini, izin penggunaan merek, maupun kebenaran informasi usaha.",
    "Pemeriksaan ini hanya tersedia untuk merek atas nama satu orang. Merek atas nama perusahaan atau badan lain belum dapat diperiksa.",
    "Kepemilikan merek dapat berubah setelah sertifikat diterbitkan. Anda dapat memeriksa nomor merek di daftar resmi DJKI.",
    "Kami tidak menampilkan surat, sertifikat, atau alamat pemegang merek.",
    "Pemeriksaan ini belum dibuka.",
  ],
  lapor:
    "Pilih “Laporkan penawaran ini” pada halaman usaha, pilih alasan, lalu jelaskan masalahnya. Tim kami memeriksa laporan dan dapat menyembunyikan penawaran.",
};

export const DECLARATION_WORDING = {
  version: "id-2026-12-26-v1",
  authority: "Saya pemilik merek ini atau memegang izin tertulis dari pemilik merek.",
  truth: "Informasi yang saya kirim benar dan saya bertanggung jawab atas informasi tersebut.",
};

export const DECLARATION_VERSION = DECLARATION_WORDING.version;
export const DECLARATION_SENTENCES = {
  declare_authority: DECLARATION_WORDING.authority,
  declare_truth: DECLARATION_WORDING.truth,
};

export const BUYER_TIP =
  "Minta STPW dan prospektus setidaknya 14 hari kalender sebelum Anda menandatangani perjanjian.";

export const REPORT_LINK_LABEL = "Laporkan penawaran ini";
export const REPORT_HANDLING_LABEL = "Cara laporan ditangani";

export function ruleLink(anchor) {
  if (!RULES_ANCHORS.includes(anchor)) throw new Error(`unknown rules anchor: ${anchor}`);
  return `${RULES_PAGE_PATH}#${anchor}`;
}

export function rulesLinkHtml(anchor, label) {
  return `<a href="${ruleLink(anchor)}">${escapeHtml(label)}</a>`;
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buyerTipHtml() {
  return (
    `<p class="listing-buyer-tip">Minta ` +
    `<a href="${ruleLink("waralaba-dan-stpw")}">STPW</a> dan ` +
    `<a href="${ruleLink("prospektus")}">prospektus</a> ` +
    `<a href="${ruleLink("prospektus")}">setidaknya 14 hari kalender sebelum Anda menandatangani perjanjian</a>.</p>`
  );
}

export function listingReportActionsHtml(slug) {
  const safeSlug = encodeURIComponent(String(slug || ""));
  return (
    `<p class="listing-report-actions">` +
    `<a class="listing-report-link" href="/laporkan/?slug=${safeSlug}">${escapeHtml(REPORT_LINK_LABEL)}</a>` +
    ` <a class="listing-report-handling" href="${ruleLink("lapor")}">${escapeHtml(REPORT_HANDLING_LABEL)}</a></p>`
  );
}
