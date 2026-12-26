export const DEFAULT_TRADEMARK_NOTICE =
  "Untuk memverifikasi kepemilikan merek Anda, kami memerlukan bukti hubungan dengan pemilik merek: surat lisensi atau surat kuasa, atau sertifikat merek atas nama Anda atau perusahaan Anda. Tanpa dokumen ini, kepemilikan merek belum dapat kami nyatakan terverifikasi. Kirimkan dokumen tersebut melalui email ke email@franchisee.id atau melalui halaman Kontak di /kontak-kami.";

export const TRADEMARK_NOTICE_SECTION_ID = "bukti-merek";
export const TRADEMARK_NOTICE_LINK = `/profil/#${TRADEMARK_NOTICE_SECTION_ID}`;
export const TRADEMARK_NOTICE_MISSING =
  "Bukti hubungan dengan pemilik merek (surat lisensi, surat kuasa, atau sertifikat merek)";
export const TRADEMARK_NOTICE_CONTACT_CHANNEL = "email@franchisee.id atau halaman /kontak-kami";
export const TRADEMARK_NOTICE_MAX_LENGTH = 2000;

export function normalizeTrademarkNotice(value) {
  if (value === undefined || value === null) return DEFAULT_TRADEMARK_NOTICE;
  if (typeof value !== "string") throw new Error("TRADEMARK_NOTICE_INVALID");
  const notice = value.replace(/\s+/g, " ").trim();
  if (!notice) return DEFAULT_TRADEMARK_NOTICE;
  if (notice.length > TRADEMARK_NOTICE_MAX_LENGTH) throw new Error("TRADEMARK_NOTICE_TOO_LONG");
  if (notice.length < 20) throw new Error("TRADEMARK_NOTICE_TOO_SHORT");
  return notice;
}

export function applicantNotice(notice) {
  if (!notice || typeof notice !== "string" || !notice.trim()) return null;
  return {
    missing: TRADEMARK_NOTICE_MISSING,
    message: notice,
    contact_channel: TRADEMARK_NOTICE_CONTACT_CHANNEL,
    link: { href: TRADEMARK_NOTICE_LINK, label: "Buka bagian bukti merek" },
  };
}
