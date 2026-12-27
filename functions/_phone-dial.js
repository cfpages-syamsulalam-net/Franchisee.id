import { COUNTRY_METADATA } from "./_country-metadata.js";
import { PHONE_ALLOWED_INPUT_RE, PHONE_WS_RE, sqlPhoneStripTokens } from "../src/lib/phone-format.mjs";
import {
  classifyLabeledPhoneSegmentLabel,
  consumeGroupedPhoneCandidate,
  leadingInlineWs,
  parseLabeledPhoneSegment,
  resolveWholePhoneDestination,
  splitDelimitedSegments,
  trailingInlineWs,
  trimInlineWs,
} from "../src/lib/phone-contact-parse.mjs";

export const INVALID_WHATSAPP_PAIR_MESSAGE = "Periksa nomor WhatsApp dan kode negara.";

const COUNTRY_BY_DIAL_CODE = new Map(COUNTRY_METADATA.map((country) => [country.dialCode, country]));

function classifySinglePhoneNumber(rawNumber, targetCountryCode, targetWhatsapp, context, labelKind = "none") {
  if (labelKind === "conflict") return "unresolved";
  if (typeof rawNumber !== "string") return "unresolved";
  const raw = rawNumber.replace(PHONE_WS_RE, " ").trim();
  if (!raw || !PHONE_ALLOWED_INPUT_RE.test(raw) || raw.indexOf("+", 1) !== -1) {
    return "unresolved";
  }
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "unresolved";

  const hasPlus = raw.startsWith("+");
  const hasDoubleZero = !hasPlus && digits.startsWith("00");
  const hasTrunkZero = !hasPlus && !hasDoubleZero && digits.startsWith("0");
  const publicDest = resolveWholePhoneDestination(raw, COUNTRY_METADATA);

  // Explicit international (+ or 00): select its own dial code and never reinterpret as national.
  if (hasPlus || hasDoubleZero) {
    const intl = hasDoubleZero ? digits.slice(2) : digits;
    const targetCcDigits = targetCountryCode.slice(1);
    if (intl.startsWith(targetCcDigits)) {
      const cand = whatsappDestinationCandidates(raw, targetCountryCode);
      if (cand.ok && cand.candidates.length === 1) {
        return cand.candidates[0] === targetWhatsapp ? "copy" : "independent";
      }
    }
    if (publicDest) {
      return publicDest.internationalDigits === targetWhatsapp ? "copy" : "independent";
    }
    return "unresolved";
  }

  // Owner edit context: any phone with a different complete public destination stays independent.
  if (context === "owner") {
    if (publicDest) {
      if (publicDest.internationalDigits !== targetWhatsapp) return "independent";
      return labelKind === "other" ? "unresolved" : "copy";
    }
    const cand = whatsappDestinationCandidates(raw, targetCountryCode);
    if (cand.ok && cand.candidates.length === 1) {
      if (cand.candidates[0] === targetWhatsapp) {
        return labelKind === "other" ? "unresolved" : "copy";
      }
      return "independent";
    }
    return "unresolved";
  }

  // Pending conversion context:
  // Trunk-prefixed national input (e.g. 0812 3456 789, 0215551234, 0215551234 (Kantor)).
  if (hasTrunkZero) {
    if (labelKind === "other") {
      if (publicDest && publicDest.internationalDigits !== targetWhatsapp) return "independent";
      return "unresolved";
    }
    const cand = whatsappDestinationCandidates(raw, targetCountryCode);
    if (cand.ok) {
      if (cand.candidates.length !== 1) return "unresolved";
      return cand.candidates[0] === targetWhatsapp ? "copy" : "independent";
    }
    if (publicDest) {
      return publicDest.internationalDigits === targetWhatsapp ? "copy" : "independent";
    }
    return "unresolved";
  }

  // Bare digits (no +, no 00, no trunk 0): compare a complete public destination FIRST
  // so e.g. Myanmar 9591234567 stays independent of 959591234567.
  if (publicDest) {
    if (labelKind === "other") {
      if (publicDest.internationalDigits !== targetWhatsapp) return "independent";
      return "unresolved";
    }
    return publicDest.internationalDigits === targetWhatsapp ? "copy" : "independent";
  }
  const cand = whatsappDestinationCandidates(raw, targetCountryCode);
  if (cand.ok && cand.candidates.length === 1) {
    if (cand.candidates[0] === targetWhatsapp) {
      return labelKind === "other" ? "unresolved" : "copy";
    }
    return "independent";
  }
  return "unresolved";
}

function classifyUnparsedSegment(segment, targetCountryCode, targetWhatsapp, context) {
  const segDigits = segment.replace(/\D/g, "");
  if (!segDigits) return "independent";
  const targetNational = targetWhatsapp.slice(targetCountryCode.slice(1).length);
  if (segDigits.includes(targetWhatsapp) || (targetNational && segDigits.includes(targetNational))) {
    return "unresolved";
  }
  const firstStart = segment.search(/[+(0-9]/);
  if (firstStart === -1) return "independent";
  const candidate = consumeGroupedPhoneCandidate(segment.slice(firstStart));
  if (!candidate) return "independent";
  const status = classifySinglePhoneNumber(candidate, targetCountryCode, targetWhatsapp, context, "none");
  if (status !== "independent") return "unresolved";
  return "independent";
}

function resolveComparisonTarget(comparisonPair) {
  if (!comparisonPair || typeof comparisonPair !== "object" || Array.isArray(comparisonPair)) {
    return { ok: false, empty: true };
  }
  const rawWa = comparisonPair.whatsapp;
  const rawCc = comparisonPair.country_code;
  if (rawWa === null || rawWa === undefined || (typeof rawWa === "string" && !rawWa.trim())) {
    return { ok: false, empty: true };
  }
  if (typeof rawWa !== "string") {
    return { ok: false, empty: false };
  }
  const stored = validateStoredWhatsappPair({ country_code: rawCc, whatsapp: rawWa });
  if (stored.ok) {
    return { ok: true, country_code: stored.country_code, whatsapp: stored.whatsapp };
  }
  if (typeof rawCc === "string" && rawCc.trim()) {
    const cand = whatsappDestinationCandidates(rawWa, rawCc);
    if (cand.ok && cand.candidates.length === 1) {
      return { ok: true, country_code: cand.country_code, whatsapp: cand.candidates[0] };
    }
  }
  return { ok: false, empty: false };
}

function rebuildListWithoutCopies(tokens, classifications) {
  const kept = [];
  let pendingSep = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === "sep") {
      if (kept.length > 0 && !pendingSep) pendingSep = token.text;
      continue;
    }
    if (!token.text.trim()) continue;
    if (classifications[i] === "copy") {
      continue;
    }
    if (kept.length > 0) {
      kept.push(pendingSep);
      kept.push(token.text);
    } else {
      kept.push(leadingInlineWs(token.text) ? token.text.slice(leadingInlineWs(token.text).length) : token.text);
    }
    pendingSep = "";
  }
  if (!kept.length) return null;
  const last = kept.length - 1;
  const tw = trailingInlineWs(kept[last]);
  if (tw) kept[last] = kept[last].slice(0, kept[last].length - tw.length);
  const joined = kept.join("");
  return joined.trim() ? joined : null;
}

// Pure secondary-phone sync decision shared by writer and commit guard.
// Returns { kind: "copy" | "independent" | "empty" | "unresolved", before, after }
// while preserving raw bytes in `before` for the database guard.
export function decideListingPhoneSync(listingPhone, comparisonPair, nextWhatsapp, context) {
  if (context !== "pending" && context !== "owner") {
    throw new TypeError(`Invalid phone sync context: ${String(context)}`);
  }
  const before = listingPhone === undefined || listingPhone === null ? null : listingPhone;
  if (before === null) {
    return { kind: "empty", before: null, after: null };
  }
  if (typeof before !== "string") {
    return { kind: "unresolved", before: null, after: null };
  }
  if (!before.trim()) {
    return { kind: "empty", before, after: before };
  }

  let targetNext = null;
  if (nextWhatsapp === null || nextWhatsapp === undefined || nextWhatsapp === "") {
    targetNext = null;
  } else if (typeof nextWhatsapp === "string" && /^\d+$/.test(nextWhatsapp)) {
    targetNext = nextWhatsapp;
  } else {
    return { kind: "unresolved", before, after: before };
  }

  const target = resolveComparisonTarget(comparisonPair);
  if (!target.ok) {
    if (target.empty) {
      return { kind: "independent", before, after: before };
    }
    return { kind: "unresolved", before, after: before };
  }

  const tokens = splitDelimitedSegments(before);
  const classifications = new Array(tokens.length).fill(null);
  const nonEmptySegIndexes = [];
  let hasCopy = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "seg" || !token.text.trim()) continue;
    nonEmptySegIndexes.push(i);
    const labeled = parseLabeledPhoneSegment(token.text);
    const status = labeled
      ? classifySinglePhoneNumber(
          labeled.number,
          target.country_code,
          target.whatsapp,
          context,
          classifyLabeledPhoneSegmentLabel(labeled),
        )
      : classifyUnparsedSegment(token.text, target.country_code, target.whatsapp, context);
    classifications[i] = status;
    if (status === "unresolved") {
      return { kind: "unresolved", before, after: before };
    }
    if (status === "copy") {
      hasCopy = true;
    }
  }

  if (!hasCopy) {
    return { kind: "independent", before, after: before };
  }

  // Single-entry phone (optionally labeled): replace directly with targetNext (or NULL on removal).
  if (nonEmptySegIndexes.length === 1) {
    return { kind: "copy", before, after: targetNext };
  }

  // Multi-entry list: replace or remove only proven copied entries, preserving unrelated entries & delimiters.
  if (targetNext === null) {
    const rebuilt = rebuildListWithoutCopies(tokens, classifications);
    return { kind: "copy", before, after: rebuilt };
  }
  const rebuiltParts = tokens.map((token, i) => {
    if (token.type !== "seg" || classifications[i] !== "copy") return token.text;
    const lw = leadingInlineWs(token.text);
    const tw = trailingInlineWs(token.text);
    const trimmed = trimInlineWs(token.text);
    return trimmed ? `${lw}${targetNext}${tw}` : token.text;
  });
  return { kind: "copy", before, after: rebuiltParts.join("") };
}

export function resolveWhatsappPair(rawValue, rawCountryCode) {
  if (typeof rawValue !== "string") {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (typeof rawCountryCode !== "string") {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const raw = rawValue.replace(PHONE_WS_RE, " ").trim();
  if (!raw) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (!PHONE_ALLOWED_INPUT_RE.test(raw)) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (raw.indexOf("+", 1) !== -1) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const ccRaw = rawCountryCode.trim();
  if (!/^\+?\d+$/.test(ccRaw)) {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const cc = ccRaw.startsWith("+") ? ccRaw : `+${ccRaw}`;
  const country = COUNTRY_BY_DIAL_CODE.get(cc);
  if (!country) {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const ccDigits = cc.slice(1);
  const mobileRe = new RegExp(`^${country.internationalMobilePattern}$`);
  const digits = raw.replace(/\D/g, "");
  if (!digits) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }

  const hasPlus = raw.startsWith("+");
  const hasDoubleZero = !hasPlus && digits.startsWith("00");
  if (hasPlus || hasDoubleZero) {
    const intl = hasDoubleZero ? digits.slice(2) : digits;
    if (!intl.startsWith(ccDigits)) {
      return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
    }
    let national = intl.slice(ccDigits.length);
    if (ccDigits === "62" && national.startsWith("0")) {
      national = national.slice(1);
    }
    if (!mobileRe.test(national)) {
      return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
    }
    return { ok: true, country_code: cc, national, whatsapp: `${ccDigits}${national}` };
  }

  if (ccDigits !== "1" && digits.startsWith("0")) {
    const national = digits.slice(1);
    if (!mobileRe.test(national)) {
      return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
    }
    return { ok: true, country_code: cc, national, whatsapp: `${ccDigits}${national}` };
  }

  if (mobileRe.test(digits)) {
    return { ok: true, country_code: cc, national: digits, whatsapp: `${ccDigits}${digits}` };
  }

  if (digits.startsWith(ccDigits)) {
    let stripped = digits.slice(ccDigits.length);
    if (ccDigits === "62" && stripped.startsWith("0")) {
      stripped = stripped.slice(1);
    }
    if (mobileRe.test(stripped)) {
      return { ok: true, country_code: cc, national: stripped, whatsapp: `${ccDigits}${stripped}` };
    }
  }

  return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
}

// Strict validator for an already resolved stored pair: { country_code: "+95", whatsapp: "9591234567" }.
// Requires exact metadata dial code, digits only, matching prefix removed exactly once,
// and a full national mobile pattern match. Returns the exact digits unchanged.
export function validateStoredWhatsappPair(pair) {
  if (!pair || typeof pair !== "object" || Array.isArray(pair)) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const { country_code: countryCode, whatsapp } = pair;
  if (typeof countryCode !== "string") {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const country = COUNTRY_BY_DIAL_CODE.get(countryCode);
  if (!country) {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (typeof whatsapp !== "string" || !/^\d+$/.test(whatsapp)) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const ccDigits = countryCode.slice(1);
  if (!whatsapp.startsWith(ccDigits)) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const national = whatsapp.slice(ccDigits.length);
  const mobileRe = new RegExp(`^${country.internationalMobilePattern}$`);
  if (!mobileRe.test(national)) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  return { ok: true, country_code: countryCode, national, whatsapp };
}

// Derives all valid full international destination candidates for raw or stored text under a country code.
// Explicit '+' or '00' is international only; supported trunk '0' (non-+1) is national only.
// Bare digits consider both national and prefixed-once readings and deduplicate.
export function whatsappDestinationCandidates(rawValue, rawCountryCode) {
  if (typeof rawValue !== "string") {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (typeof rawCountryCode !== "string") {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const raw = rawValue.replace(PHONE_WS_RE, " ").trim();
  if (!raw) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (!PHONE_ALLOWED_INPUT_RE.test(raw) || raw.indexOf("+", 1) !== -1) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const ccRaw = rawCountryCode.trim();
  if (!/^\+?\d+$/.test(ccRaw)) {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const cc = ccRaw.startsWith("+") ? ccRaw : `+${ccRaw}`;
  const country = COUNTRY_BY_DIAL_CODE.get(cc);
  if (!country) {
    return { ok: false, field: "country_code", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  const ccDigits = cc.slice(1);
  const mobileRe = new RegExp(`^${country.internationalMobilePattern}$`);
  const digits = raw.replace(/\D/g, "");
  if (!digits) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }

  const hasPlus = raw.startsWith("+");
  const hasDoubleZero = !hasPlus && digits.startsWith("00");
  if (hasPlus || hasDoubleZero) {
    const intl = hasDoubleZero ? digits.slice(2) : digits;
    if (!intl.startsWith(ccDigits)) {
      return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
    }
    let national = intl.slice(ccDigits.length);
    if (ccDigits === "62" && national.startsWith("0")) {
      national = national.slice(1);
    }
    if (!mobileRe.test(national)) {
      return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
    }
    return { ok: true, country_code: cc, candidates: [`${ccDigits}${national}`], explicitInternational: true, digits: intl };
  }

  if (ccDigits !== "1" && digits.startsWith("0")) {
    const national = digits.slice(1);
    if (!mobileRe.test(national)) {
      return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
    }
    return { ok: true, country_code: cc, candidates: [`${ccDigits}${national}`], explicitInternational: false, digits };
  }

  const candidates = new Set();
  if (mobileRe.test(digits)) {
    candidates.add(`${ccDigits}${digits}`);
  }
  if (digits.startsWith(ccDigits)) {
    let stripped = digits.slice(ccDigits.length);
    if (ccDigits === "62" && stripped.startsWith("0")) {
      stripped = stripped.slice(1);
    }
    if (mobileRe.test(stripped)) {
      candidates.add(`${ccDigits}${stripped}`);
    }
  }
  if (candidates.size === 0) {
    return { ok: false, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  return { ok: true, country_code: cc, candidates: [...candidates], explicitInternational: false, digits };
}

// Resolves a pending declaration's stored (whatsapp, country_code) using candidate enumeration.
// If bare digits are ambiguous, accepts corroboration only from an explicit international copy
// on franchises.phone whose digits match the profile's digits exactly.
export function resolvePendingWhatsappPair(profileWhatsapp, profileCountryCode, listingPhone = null) {
  const prof = whatsappDestinationCandidates(profileWhatsapp, profileCountryCode);
  if (!prof.ok) {
    return { ok: false, field: prof.field, message: prof.message };
  }
  if (prof.candidates.length === 1) {
    return { ok: true, country_code: prof.country_code, whatsapp: prof.candidates[0], source: "unique" };
  }
  if (typeof listingPhone === "string" && listingPhone.trim()) {
    const phoneCand = whatsappDestinationCandidates(listingPhone, prof.country_code);
    if (
      phoneCand.ok
      && phoneCand.explicitInternational
      && phoneCand.candidates.length === 1
      && phoneCand.digits === prof.digits
      && prof.candidates.includes(phoneCand.candidates[0])
    ) {
      return { ok: true, country_code: prof.country_code, whatsapp: phoneCand.candidates[0], source: "corroborated" };
    }
  }
  return { ok: false, ambiguous: true, field: "whatsapp", message: INVALID_WHATSAPP_PAIR_MESSAGE };
}

export function canonicalDialDestination(value, countryCode = "") {
  const digits = (value || "").toString().replace(/\D/g, "");
  if (!digits) return null;
  const ccDigits = (countryCode || "").toString().replace(/\D/g, "");
  const isIndoContext = !ccDigits || ccDigits === "62";
  if (isIndoContext) {
    let candidate = digits;
    if (candidate.startsWith("0062")) candidate = `62${candidate.slice(4)}`;
    if (/^6208\d{8,11}$/.test(candidate)) return `62${candidate.slice(3)}`;
    if (/^628\d{8,11}$/.test(candidate)) return candidate;
    if (/^08\d{8,11}$/.test(candidate)) return `62${candidate.slice(1)}`;
    if (ccDigits === "62" && /^8\d{8,11}$/.test(candidate)) return `62${candidate}`;
  }
  if (ccDigits) {
    let national = digits;
    if (national.startsWith(`00${ccDigits}`)) national = national.slice(ccDigits.length + 2);
    else if (national.startsWith(ccDigits)) national = national.slice(ccDigits.length);
    else if (national.startsWith("0") && ccDigits !== "1") national = national.slice(1);
    return `${ccDigits}${national}`;
  }
  return digits;
}

export function sqlDigitsExpr(col) {
  let expr = `COALESCE(${col},'')`;
  for (const token of sqlPhoneStripTokens()) {
    expr = `REPLACE(${expr},${token},'')`;
  }
  return expr;
}

export function sqlCanonicalDialExpr(waCol, ccCol = null) {
  const d = sqlDigitsExpr(waCol);
  const cc = ccCol ? sqlDigitsExpr(ccCol) : "''";
  return `CASE
    WHEN ${d} = '' THEN NULL
    WHEN (${cc} = '' OR ${cc} = '62') AND ${d} LIKE '006208%' AND LENGTH(${d}) BETWEEN 14 AND 17 THEN '62' || SUBSTR(${d}, 6)
    WHEN (${cc} = '' OR ${cc} = '62') AND ${d} LIKE '00628%' AND LENGTH(${d}) BETWEEN 13 AND 16 THEN '62' || SUBSTR(${d}, 5)
    WHEN (${cc} = '' OR ${cc} = '62') AND ${d} LIKE '6208%' AND LENGTH(${d}) BETWEEN 12 AND 15 THEN '62' || SUBSTR(${d}, 4)
    WHEN (${cc} = '' OR ${cc} = '62') AND ${d} LIKE '628%' AND LENGTH(${d}) BETWEEN 11 AND 14 THEN ${d}
    WHEN (${cc} = '' OR ${cc} = '62') AND ${d} LIKE '08%' AND LENGTH(${d}) BETWEEN 10 AND 13 THEN '62' || SUBSTR(${d}, 2)
    WHEN ${cc} = '62' AND ${d} LIKE '8%' AND LENGTH(${d}) BETWEEN 9 AND 12 THEN '62' || ${d}
    WHEN ${cc} <> '' AND ${d} LIKE ('00' || ${cc} || '%') THEN ${cc} || SUBSTR(${d}, LENGTH(${cc}) + 3)
    WHEN ${cc} <> '' AND ${d} LIKE (${cc} || '%') THEN ${d}
    WHEN ${cc} <> '' AND ${cc} <> '1' AND ${d} LIKE '0%' THEN ${cc} || SUBSTR(${d}, 2)
    WHEN ${cc} <> '' THEN ${cc} || ${d}
    ELSE ${d}
  END`;
}
