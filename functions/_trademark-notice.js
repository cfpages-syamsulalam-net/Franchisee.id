import { ruleLink } from "../src/lib/listing-rules.js";

export const DEFAULT_TRADEMARK_NOTICE =
  "Penawaran Anda bisa tayang tanpa bukti merek. Bila Anda sendiri pemegang mereknya, unggah sertifikat merek dari DJKI lalu surat yang ditandatangani dengan VIDA atas nama pribadi untuk mendapatkan tanda bahwa nama penanda tangan sesuai dengan nama pemegang merek.";

export const TRADEMARK_NOTICE_SECTION_ID = "bukti-merek";
export const TRADEMARK_NOTICE_LINK = `/profil/#${TRADEMARK_NOTICE_SECTION_ID}`;
export const TRADEMARK_NOTICE_MISSING =
  "Sertifikat merek dari DJKI atas nama Anda dan surat yang ditandatangani dengan VIDA atas nama pribadi";
export const TRADEMARK_NOTICE_CONTACT_CHANNEL = "email@franchisee.id";
export const TRADEMARK_NOTICE_MAX_LENGTH = 2000;

export const TRADEMARK_NOTICE_GUIDE_LINK = {
  href: ruleLink("data-merek"),
  label: "Mengapa bukti diperlukan?",
};
export const TRADEMARK_NOTICE_FIX_LINK = {
  href: TRADEMARK_NOTICE_LINK,
  label: "Lihat cara melengkapi bukti",
};

export function normalizeTrademarkNotice(value) {
  if (value === undefined || value === null) return DEFAULT_TRADEMARK_NOTICE;
  if (typeof value !== "string") throw new Error("TRADEMARK_NOTICE_INVALID");
  const notice = value.replace(/\s+/g, " ").trim();
  if (!notice) return DEFAULT_TRADEMARK_NOTICE;
  if (notice.length > TRADEMARK_NOTICE_MAX_LENGTH) throw new Error("TRADEMARK_NOTICE_TOO_LONG");
  if (notice.length < 20) throw new Error("TRADEMARK_NOTICE_TOO_SHORT");
  return notice;
}

export function trademarkProofFixLink(franchiseId = null) {
  const id = typeof franchiseId === "string" ? franchiseId.trim() : "";
  if (!id) return TRADEMARK_NOTICE_FIX_LINK;
  return {
    href: `/profil/?tab=summary&listing=${encodeURIComponent(id)}#${TRADEMARK_NOTICE_SECTION_ID}`,
    label: "Lihat cara melengkapi bukti",
  };
}

export function applicantNotice(_storedNotice, options = {}) {
  return {
    message: DEFAULT_TRADEMARK_NOTICE,
    link: TRADEMARK_NOTICE_GUIDE_LINK,
    fix_link: trademarkProofFixLink(options && options.franchiseId ? options.franchiseId : null),
    contact_channel: TRADEMARK_NOTICE_CONTACT_CHANNEL,
  };
}
