import { escapeHtml, ruleLink } from "./listing-rules.js";

export const DISCLOSURE_ITEMS = [
  { key: "informasi_usaha", label: "Informasi usaha", anchor: "yang-kami-periksa" },
  { key: "kepemilikan_merek", label: "Kepemilikan merek", anchor: "data-merek" },
  { key: "masa_berlaku_merek", label: "Masa berlaku merek", anchor: "yang-kami-periksa" },
  { key: "modal_dan_investasi", label: "Modal dan investasi", anchor: "yang-kami-periksa" },
  { key: "omzet_dan_laba", label: "Omzet dan laba", anchor: "yang-kami-periksa" },
];

export const DECLARED_LABEL = "Dinyatakan oleh franchisor";
export const UNVERIFIED_LABEL = "Belum diverifikasi";
export const NAME_MATCH_LABEL = "Nama penanda tangan sesuai dengan nama pemegang merek";
export const NAME_MATCH_URL = "/peraturan-waralaba/#data-merek";
const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

export function isDeclaredListing(row) {
  if (!row || typeof row !== "object") return false;
  return row.listing_declared === 1 || row.listing_declared === true || row.listing_declared === "1";
}

// A name match says that two names agree and nothing else: it changes no status in the list below.
export function extractNameMatch(row) {
  if (!row || typeof row !== "object") return null;
  const flag = row.brand_name_match === 1 || row.brand_name_match === true || row.brand_name_match === "1";
  if (!flag) return null;
  const registration = String(row.brand_name_match_registration ?? "").trim();
  const trademarkClass = String(row.brand_name_match_class ?? "").trim();
  const expiry = String(row.brand_name_match_expiry ?? "").trim();
  const checkedAt = String(row.brand_name_match_checked_at ?? "").trim();
  if (!/^IDM\d{6,12}$/.test(registration) || !/^\d{1,2}$/.test(trademarkClass)
    || !/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !/^\d{4}-\d{2}-\d{2}$/.test(checkedAt)) {
    return null;
  }
  return {
    label: NAME_MATCH_LABEL,
    url: NAME_MATCH_URL,
    checked_at: checkedAt,
    registration_number: registration,
    trademark_class: trademarkClass,
    expiry_date: expiry,
  };
}

function indonesianDate(iso) {
  const [year, month, day] = String(iso).split("-").map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

export function normalizeStpwNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  if (trimmed.length > 100) return null;
  if (/[\u0000-\u001f\u007f<>"']/.test(trimmed)) return null;
  if (!/^[0-9A-Za-z][0-9A-Za-z .\/()_-]*$/.test(trimmed)) return null;
  return trimmed;
}

export function listingOfferType(row) {
  const stpw = normalizeStpwNumber(row && row.stpw_number);
  if (stpw) {
    return {
      type: "waralaba",
      type_label: "Waralaba",
      stpw_number: stpw,
      sentence: `Waralaba · Nomor STPW ${stpw} · Dinyatakan oleh franchisor, belum diverifikasi.`,
      jsonld_category: "Waralaba",
    };
  }
  return {
    type: "kemitraan",
    type_label: "Kemitraan / peluang usaha",
    stpw_number: null,
    sentence: "Kemitraan / peluang usaha · Nomor STPW belum dicantumkan.",
    jsonld_category: "Kemitraan / peluang usaha",
  };
}

export function listingDisclosure(row) {
  const declared = isDeclaredListing(row);
  const nameMatch = extractNameMatch(row);
  const items = DISCLOSURE_ITEMS.map((item) => {
    let status = "unverified";
    let label = UNVERIFIED_LABEL;
    if (item.key === "informasi_usaha" && declared) {
      status = "declared";
      label = DECLARED_LABEL;
    }
    return { key: item.key, label: item.label, status, status_label: label, anchor: item.anchor };
  });
  const offer = listingOfferType(row);
  const tier = String((row && row.verification_tier) || "").toLowerCase();
  return {
    declared,
    brand_name_match: nameMatch,
    overall_summary: UNVERIFIED_LABEL,
    items,
    offer_type: offer.type,
    offer_type_label: offer.type_label,
    stpw_number: offer.stpw_number,
    offer_sentence: offer.sentence,
    jsonld_category: offer.jsonld_category,
    premium_placement: tier === "premium",
    unclaimed: String((row && row.source_sheet) || "").toUpperCase() === "UNCLAIMED"
      || String((row && row.status) || "").toLowerCase() === "unclaimed",
  };
}

export function listingOptionalFieldForDisplay(row, text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const offer = listingOfferType(row);
  if (offer.type === "kemitraan" && /\bwaralaba\b/i.test(raw)) {
    return "Hubungi pengelola untuk keterangan lebih lanjut.";
  }
  return raw;
}

export function listingDescriptionForDisplay(row, text, brandName) {
  const raw = String(text || "");
  const offer = listingOfferType(row);
  if (offer.type === "kemitraan" && /\bwaralaba\b/i.test(raw)) {
    const name = String(brandName || "").trim();
    return name ? `Kemitraan / peluang usaha ${name}.` : "Kemitraan / peluang usaha.";
  }
  return raw;
}

export function disclosureAnchors(row) {
  const data = listingDisclosure(row);
  const anchors = {
    ownership: ruleLink("data-merek"),
    stpw: ruleLink("waralaba-dan-stpw"),
    items: ruleLink("yang-kami-periksa"),
  };
  return { ...data, anchors };
}

export function renderDisclosureList(row, options = {}) {
  const compact = options && options.compact === true;
  const data = disclosureAnchors(row);
  const reviewHref = ruleLink("yang-kami-periksa");
  const match = data.brand_name_match;
  const items = data.items
    .map((item) => {
      const href = ruleLink(item.anchor);
      return `<li class="listing-disclosure-item"><span class="listing-disclosure-label">${escapeHtml(item.label)}</span>: <a href="${href}">${escapeHtml(item.status_label)}</a> <a class="listing-disclosure-more" href="${reviewHref}">Pelajari</a></li>`;
    })
    .join("");
  const offerHref = ruleLink("waralaba-dan-stpw");
  const offerHtml = data.offer_type === "waralaba"
    ? `Waralaba · Nomor STPW <span class="listing-stpw-number">${escapeHtml(data.stpw_number)}</span> · <a href="${offerHref}">Dinyatakan oleh franchisor, belum diverifikasi</a>.`
    : `Kemitraan / peluang usaha · <a href="${offerHref}">Nomor STPW belum dicantumkan</a>.`;
  const premiumHtml = data.premium_placement
    ? ` <span class="listing-placement-label" title="Penempatan berbayar, bukan bukti pemeriksaan">Premium: penempatan berbayar</span>`
    : "";
  let matchHtml = "";
  if (match) {
    matchHtml = `<p class="listing-name-match"><a href="${escapeHtml(match.url)}">${escapeHtml(match.label)}</a></p>`;
    if (!compact) {
      matchHtml += `<p class="listing-name-match-detail">Nama dicocokkan pada ${escapeHtml(indonesianDate(match.checked_at))}.<br>`
        + `Nomor merek ${escapeHtml(match.registration_number)} · Kelas ${escapeHtml(match.trademark_class)}<br>`
        + `<a href="${escapeHtml(match.url)}">Lihat arti pemeriksaan ini</a></p>`;
    }
  }
  const cls = compact ? "listing-disclosure listing-disclosure-compact" : "listing-disclosure";
  return `<div class="${cls}" data-listing-disclosure="TRUE"><p class="listing-offer-type">${offerHtml}${premiumHtml}</p>${matchHtml}<ul class="listing-disclosure-list">${items}</ul></div>`;
}

export function renderDisclosureJson(row) {
  const data = disclosureAnchors(row);
  return {
    declared: data.declared,
    overall_summary: data.overall_summary,
    brand_name_match: data.brand_name_match,
    offer_type: data.offer_type,
    offer_type_label: data.offer_type_label,
    stpw_number: data.stpw_number,
    offer_sentence: data.offer_sentence,
    premium_placement: data.premium_placement,
    items: data.items.map((item) => ({
      key: item.key,
      label: item.label,
      status: item.status,
      status_label: item.status_label,
      anchor: item.anchor,
      link: ruleLink(item.anchor),
    })),
  };
}
