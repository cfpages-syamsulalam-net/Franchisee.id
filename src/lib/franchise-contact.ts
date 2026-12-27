import type { FranchiseStaticRow } from "./franchise-static";
import {
  COUNTRY_METADATA,
  formatInternationalPhone as formatInternationalPhoneFromMetadata,
  internationalMobileRuleForDigits,
} from "./country-metadata";
import { escapeAttr, escapeHtml, normalizeExternalUrl, normalizeText } from "./franchise-text";
import { isDeclaredListing } from "./listing-disclosure";
import {
  PHONE_INLINE_GROUP_CLASS,
  PHONE_INLINE_WS_CLASS,
  PHONE_WS_CLASS,
} from "./phone-format.mjs";
import {
  EXPLICIT_DELIMITER_RE,
  consumeGroupedPhoneCandidate,
  hasUsefulDigitVariety,
  resolveWholePhoneDestination,
  type NormalizedPhoneDigits,
} from "./phone-contact-parse.mjs";

export interface SelectedWhatsappContact {
  label: string;
  display: string;
  href: string;
  whatsappHref: string;
  type: "whatsapp" | "mobile" | "landline";
}

type ParsedPhoneContact = SelectedWhatsappContact;

export function generateContactBlock(row: FranchiseStaticRow, isUnclaimed = false) {
  const links = [
    ["Website", row.website_url],
    ["Instagram", row.instagram_url],
    ["Facebook", row.facebook_url],
    ["TikTok", row.tiktok_url],
    ["YouTube", row.youtube_url],
    ["LinkedIn", row.linkedin_url],
  ]
    .map(([label, url]) => ({ label, url: normalizeExternalUrl(url) }))
    .filter((item) => item.url);

  const phoneContacts = [
    ...parsePhoneContacts(row.whatsapp, "WhatsApp", "whatsapp"),
    ...parsePhoneContacts(row.phone, "Telepon", "phone"),
  ].filter((item, index, items) => items.findIndex((candidate) => candidate.href === item.href) === index);

  const hasPublicContact =
    phoneContacts.length > 0 || normalizeText(row.email_contact) || normalizeText(row.office_address) || links.length > 0;

  const lead = isUnclaimed
    ? hasPublicContact
      ? "Data kontak publik di bawah ini belum dikelola langsung oleh pemilik brand."
      : "Kontak publik belum tersedia."
    : hasPublicContact
      ? "Gunakan kontak resmi brand untuk informasi kemitraan lebih lanjut."
      : "Silakan hubungi tim acquisition untuk informasi lebih lanjut.";

  const contactRows = [
    row.pic_name ? `<li>PIC: ${escapeHtml(row.pic_name)}</li>` : "",
    row.email_contact ? `<li>Email: <a href="mailto:${escapeAttr(row.email_contact)}">${escapeHtml(row.email_contact)}</a></li>` : "",
    ...phoneContacts.map((contact) => generatePhoneContactRow(contact)),
    row.office_address ? generateOfficeAddressRow(row.office_address) : "",
  ].filter(Boolean);

  const contactList = contactRows.length ? `<ul>${contactRows.join("")}</ul>` : "";
  const linkList = links.length
    ? `<ul>${links.map((item) => `<li><a href="${escapeAttr(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.label)}</a></li>`).join("")}</ul>`
    : "";
  return `<div class="franchise-contact-block"><p>${escapeHtml(lead)}</p>${contactList}${linkList}</div>`;
}

export function selectWhatsappContact(
  row: { listing_declared?: number | boolean | string | null; whatsapp?: unknown; phone?: unknown } | null | undefined,
): SelectedWhatsappContact | null {
  if (!row || typeof row !== "object") return null;
  if (isDeclaredListing(row)) {
    const rawWa = typeof row.whatsapp === "string" ? row.whatsapp.trim() : "";
    if (!rawWa || !STRUCTURED_DIGITS_RE.test(rawWa)) return null;
    const digits = rawWa.startsWith("+") ? rawWa.slice(1) : rawWa;
    const parsed = resolveStructuredMobile(digits);
    if (!parsed || !parsed.canUseWhatsApp) return null;
    return buildParsedContact(parsed, "WhatsApp", "whatsapp");
  }
  return parsePhoneContacts(row.whatsapp || row.phone, "WhatsApp", "whatsapp").find((contact) => Boolean(contact.whatsappHref)) || null;
}

export function replaceLegacyFloatingContacts(html: string, row: FranchiseStaticRow) {
  const whatsapp = selectWhatsappContact(row);
  const phone = parsePhoneContacts(row.phone, "Telepon", "phone").find((contact) => contact.href !== whatsapp?.href);
  const contactName = normalizeText(row.pic_name) || normalizeText(row.brand_name);
  const buttons = [
    whatsapp
      ? `<a class="fr-brand-contact-float is-whatsapp" href="${escapeAttr(whatsapp.whatsappHref)}" target="_blank" rel="noopener noreferrer" aria-label="WhatsApp ${escapeAttr(contactName)}"><i class="fab fa-whatsapp" aria-hidden="true"></i><span>${escapeHtml(whatsapp.display)}${contactName ? ` (${escapeHtml(contactName)})` : ""}</span></a>`
      : "",
    phone
      ? `<a class="fr-brand-contact-float is-phone" href="${escapeAttr(phone.href)}" aria-label="Telepon ${escapeAttr(contactName)}"><i class="fas fa-phone" aria-hidden="true"></i><span>${escapeHtml(phone.display)}${contactName ? ` (${escapeHtml(contactName)})` : ""}</span></a>`
      : "",
  ].filter(Boolean);
  const replacement = buttons.length ? `<div class="fr-brand-contact-floats" aria-label="Kontak brand">${buttons.join("")}</div>` : "";

  return html
    .replace(/<div class="whatsapp-floating"[\s\S]*?<\/div>/, replacement)
    .replace(/<div class="tlp-floating"[\s\S]*?<\/div>/, "");
}

const STRUCTURED_DIGITS_RE = /^\+?\d+$/;
const INLINE_WS_CHAR_RE = new RegExp(`[${PHONE_INLINE_WS_CLASS}]`);
const ALL_WS_RE = new RegExp(`[${PHONE_WS_CLASS}]+`, "g");
const ID_METADATA = COUNTRY_METADATA.find((country) => country.dialCode === "+62");
const ID_MOBILE_INTL_RE = new RegExp(`^62${ID_METADATA ? ID_METADATA.internationalMobilePattern : "8\\d{8,11}"}$`);

const FREE_TEXT_START_PATTERN = buildFreeTextStartPattern();

function buildFreeTextStartPattern() {
  const g = `[${PHONE_INLINE_GROUP_CLASS}]*`;
  const parts: string[] = [
    `(?:\\+?${g}62|0)(?=${g}[2-9])`,
  ];
  const sorted = [...COUNTRY_METADATA].sort(
    (a, b) => b.dialCode.replace(/\D/g, "").length - a.dialCode.replace(/\D/g, "").length,
  );
  for (const country of sorted) {
    const dial = country.dialCode.replace(/\D/g, "");
    if (dial === "62") continue;
    if (dial === "1") {
      parts.push(`\\+${g}1(?=${g}[2-9])`);
      continue;
    }
    const patternHead = country.internationalMobilePattern.slice(0, 1) === "["
      ? country.internationalMobilePattern.slice(0, country.internationalMobilePattern.indexOf("]") + 1)
      : country.internationalMobilePattern.slice(0, country.internationalMobilePattern.startsWith("20") ? 2 : 1);
    const headExpr = patternHead.split("").join(g);
    parts.push(`\\+?${g}${dial}(?=${g}${patternHead.length === 2 && !patternHead.startsWith("[") ? headExpr : patternHead})`);
  }
  parts.push(`1(?=${g}5${g}0${g}0${g}\\d)`);
  return new RegExp(`(?:\\(${g})?(?:${parts.join("|")})`, "g");
}

function resolveStructuredMobile(digits: string): NormalizedPhoneDigits | null {
  if (!hasUsefulDigitVariety(digits)) return null;
  if (ID_MOBILE_INTL_RE.test(digits)) {
    return {
      countryCode: "62",
      localDigits: `0${digits.slice(2)}`,
      internationalDigits: digits,
      kind: "mobile",
      canUseWhatsApp: true,
    };
  }
  const internationalRule = internationalMobileRuleForDigits(digits);
  if (internationalRule) {
    return {
      countryCode: internationalRule.countryCode,
      localDigits: internationalRule.localDigits,
      internationalDigits: digits,
      kind: "international_mobile",
      canUseWhatsApp: true,
    };
  }
  return null;
}

function resolveDisplayPhoneDestination(value: string): NormalizedPhoneDigits | null {
  const digits = value.replace(/\D/g, "");
  const displayDigits = !value.trim().startsWith("+") && digits.startsWith("00") ? digits.slice(2) : digits;
  if (!hasUsefulDigitVariety(displayDigits)) return null;
  return resolveWholePhoneDestination(value, COUNTRY_METADATA);
}

function buildParsedContact(parsed: NormalizedPhoneDigits, label: string, source: "whatsapp" | "phone"): ParsedPhoneContact {
  const type = classifyPhone(parsed, label, source);
  return {
    label,
    display: formatPhoneDisplay(parsed, type),
    href: toPhoneHref(parsed),
    whatsappHref: parsed.canUseWhatsApp ? `https://wa.me/${parsed.internationalDigits}` : "",
    type,
  };
}

function parsePhoneContacts(value: unknown, defaultLabel: string, source: "whatsapp" | "phone"): ParsedPhoneContact[] {
  const rawText = (value ?? "").toString().trim();
  if (!rawText) return [];

  // Structured mobile path: validate the entire digit sequence directly against
  // COUNTRY_METADATA and never fall back to free-text prefix extraction.
  if (STRUCTURED_DIGITS_RE.test(rawText)) {
    const digits = rawText.startsWith("+") ? rawText.slice(1) : rawText;
    const direct = resolveStructuredMobile(digits) || resolveDisplayPhoneDestination(digits);
    return direct ? [buildParsedContact(direct, defaultLabel, source)] : [];
  }

  const contacts: ParsedPhoneContact[] = [];
  const segments = rawText.split(EXPLICIT_DELIMITER_RE);
  for (const segment of segments) {
    const text = segment.replace(ALL_WS_RE, " ").trim();
    if (!text) continue;
    const starts = findPhoneStarts(text);
    for (let index = 0; index < starts.length; index += 1) {
      const start = starts[index];
      const nextStart = starts[index + 1] ?? text.length;
      const slice = text.slice(start, nextStart);
      const raw = consumeGroupedPhoneCandidate(slice);
      if (!raw) continue;

      const parsed = resolveDisplayPhoneDestination(raw);
      if (!parsed) continue;

      const end = start + raw.length;
      const label = inferPhoneLabel(text, start, end, defaultLabel);
      contacts.push(buildParsedContact(parsed, label || defaultLabel, source));
    }
  }

  return contacts;
}

function findPhoneStarts(text: string) {
  const starts: number[] = [];
  const startPattern = new RegExp(FREE_TEXT_START_PATTERN.source, "g");
  let match: RegExpExecArray | null;

  while ((match = startPattern.exec(text))) {
    const previous = text[match.index - 1] || "";
    const beforePrevious = text[match.index - 2] || "";
    if (/\d/.test(previous)) continue;
    if (/[-.]/.test(previous) && /\d/.test(beforePrevious)) continue;
    if (INLINE_WS_CHAR_RE.test(previous) && /\d/.test(beforePrevious)) {
      if (isGroupedNonMobileStart(text, match.index)) continue;
      // Avoid splitting trailing malformed digits like "62812345678901 08" into a fake second number.
      if (!startsAnotherValidPhone(text, match.index)) continue;
    }
    starts.push(match.index);
  }

  return starts;
}

function startsAnotherValidPhone(text: string, start: number) {
  const candidate = consumeGroupedPhoneCandidate(text.slice(start));
  if (!candidate) return false;
  return resolveDisplayPhoneDestination(candidate) !== null;
}

function isGroupedNonMobileStart(text: string, start: number) {
  return new RegExp(`^(?:\\([${PHONE_INLINE_GROUP_CLASS}]*)?0[${PHONE_INLINE_GROUP_CLASS}]*[2-79]`).test(text.slice(start));
}

function inferPhoneLabel(text: string, start: number, end: number, fallback: string) {
  const before = text.slice(Math.max(0, start - 48), start);
  const after = text.slice(end, Math.min(text.length, end + 32));
  const afterParen = after.match(/^\s*\(([^()]{2,24})\)/);
  if (afterParen?.[1] && /[a-z]/i.test(afterParen[1])) return titleCaseLabel(afterParen[1]);

  const beforeColon = before.match(/([A-Za-z][A-Za-z\s./-]{1,28})\s*[:：]\s*$/);
  if (beforeColon?.[1]) return titleCaseLabel(beforeColon[1]);

  const keyword = before.match(/\b(call center|marketing|whatsapp|wa|kantor|office|telp kantor|telepon kantor|telepon|telp|owner|admin|cp)\b\s*$/i);
  if (keyword?.[1]) return titleCaseLabel(keyword[1]);

  return fallback;
}

function classifyPhone(parsed: NormalizedPhoneDigits, label: string, source: "whatsapp" | "phone"): ParsedPhoneContact["type"] {
  const lower = label.toLowerCase();
  if ((source === "whatsapp" || /\b(wa|whatsapp)\b/.test(lower)) && parsed.canUseWhatsApp) return "whatsapp";
  if (parsed.kind === "mobile" || parsed.kind === "international_mobile") return "mobile";
  return "landline";
}

function formatPhoneDisplay(parsed: NormalizedPhoneDigits, _type: ParsedPhoneContact["type"]) {
  if (parsed.kind === "international_mobile") {
    return formatInternationalPhone(parsed.countryCode, parsed.localDigits);
  }

  if (parsed.kind === "call_center") return groupDigits(parsed.localDigits, 4);
  if (parsed.kind === "landline") return formatIndonesianLandline(parsed.localDigits);
  return groupDigits(parsed.localDigits, 4);
}

function toPhoneHref(parsed: NormalizedPhoneDigits) {
  return parsed.kind === "call_center" ? `tel:${parsed.localDigits}` : `tel:+${parsed.internationalDigits}`;
}

function formatInternationalPhone(countryCode: NormalizedPhoneDigits["countryCode"], localDigits: string) {
  return formatInternationalPhoneFromMetadata(countryCode, localDigits);
}

function formatIndonesianLandline(localDigits: string) {
  const areaLength = localDigits.startsWith("021") ? 3 : /^0[2-9]\d{2}/.test(localDigits) ? 4 : 3;
  const area = localDigits.slice(0, areaLength);
  const local = localDigits.slice(areaLength);
  return `(${area}) ${groupDigits(local, 4)}`;
}

function groupDigits(value: string, size: number) {
  const groups: string[] = [];
  for (let index = 0; index < value.length; index += size) groups.push(value.slice(index, index + size));
  return groups.join(" ");
}

function titleCaseLabel(label: string) {
  const normalized = normalizeText(label).replace(/[./-]+/g, " ");
  const aliases: Record<string, string> = {
    wa: "WhatsApp",
    whatsapp: "WhatsApp",
    telp: "Telepon",
    telepon: "Telepon",
    kantor: "Kantor",
    office: "Kantor",
    "telp kantor": "Telepon Kantor",
    "telepon kantor": "Telepon Kantor",
    "call center": "Call Center",
    cp: "CP",
  };
  const key = normalized.toLowerCase();
  if (aliases[key]) return aliases[key];
  return normalized
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

function generatePhoneContactRow(contact: ParsedPhoneContact) {
  const icon = contact.type === "whatsapp" ? "fab fa-whatsapp" : contact.type === "mobile" ? "fas fa-mobile-alt" : "fas fa-phone-alt";
  return `<li class="franchise-phone-contact franchise-phone-${escapeAttr(contact.type)}"><span><i class="${icon}" aria-hidden="true"></i>${escapeHtml(contact.label)}:</span> <a href="${escapeAttr(contact.href)}">${escapeHtml(contact.display)}</a></li>`;
}

function generateOfficeAddressRow(address: string) {
  return `<li class="franchise-office-address"><span><i class="fas fa-map-marker-alt" aria-hidden="true"></i>Alamat kantor:</span> ${escapeHtml(address)}</li>`;
}
