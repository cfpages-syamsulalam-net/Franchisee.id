// Runtime-neutral phone delimiter, grouped-number boundary, and labeled-segment helpers.
// Zero node:* imports so Cloudflare Functions, Astro/TS, and Node tests share one source.
import { PHONE_INLINE_GROUP_CHAR_RE, PHONE_INLINE_WS_CLASS } from "./phone-format.mjs";

export const EXPLICIT_DELIMITER_RE = /[,;/|\r\n]+/;

const EXPLICIT_DELIMITER_CAPTURE_RE = /([,;/|\r\n]+)/;
const LEADING_WS_RE = new RegExp(`^[${PHONE_INLINE_WS_CLASS}]*`);
const TRAILING_WS_RE = new RegExp(`[${PHONE_INLINE_WS_CLASS}]*$`);
const TRAILING_WS_ONLY_RE = new RegExp(`^[${PHONE_INLINE_WS_CLASS}]*$`);
const LEADING_WA_PREFIX_RE = new RegExp(
  `^(?:wa|whatsapp)[${PHONE_INLINE_WS_CLASS}]*[:：][${PHONE_INLINE_WS_CLASS}]*`,
  "i",
);
const TRAILING_PAREN_LABEL_RE = new RegExp(
  `^[${PHONE_INLINE_WS_CLASS}]*\\(([^()]{2,24})\\)[${PHONE_INLINE_WS_CLASS}]*$`,
);
const WA_PAREN_LABEL_RE = new RegExp(
  `^[${PHONE_INLINE_WS_CLASS}]*\\([${PHONE_INLINE_WS_CLASS}]*(?:wa|whatsapp)[${PHONE_INLINE_WS_CLASS}]*\\)[${PHONE_INLINE_WS_CLASS}]*$`,
  "i",
);

export function splitDelimitedSegments(rawText) {
  const text = (rawText ?? "").toString();
  if (!text) return [];
  const parts = text.split(EXPLICIT_DELIMITER_CAPTURE_RE);
  const tokens = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === "") continue;
    tokens.push({ type: i % 2 === 1 ? "sep" : "seg", text: part });
  }
  return tokens;
}

export function consumeGroupedPhoneCandidate(value) {
  if (!value) return "";
  let pos = 0;
  let hasDigit = false;
  let openParens = 0;
  while (pos < value.length) {
    const ch = value[pos];
    if (ch >= "0" && ch <= "9") {
      hasDigit = true;
      pos += 1;
      continue;
    }
    if (ch === "+" && !hasDigit && pos === 0) {
      pos += 1;
      continue;
    }
    if (ch === "(") {
      // Stop before parenthetical labels such as "(Indosat)" or "(WhatsApp)".
      let look = pos + 1;
      while (look < value.length && PHONE_INLINE_GROUP_CHAR_RE.test(value[look]) && value[look] !== "(" && value[look] !== ")") {
        look += 1;
      }
      if (look >= value.length || value[look] < "0" || value[look] > "9") break;
      openParens += 1;
      pos += 1;
      continue;
    }
    if (ch === ")") {
      if (hasDigit && openParens === 0) break;
      if (openParens > 0) openParens -= 1;
      pos += 1;
      continue;
    }
    if (PHONE_INLINE_GROUP_CHAR_RE.test(ch)) {
      if (!hasDigit) break;
      pos += 1;
      continue;
    }
    break;
  }
  while (pos > 0 && (value[pos - 1] < "0" || value[pos - 1] > "9")) {
    pos -= 1;
  }
  return hasDigit ? value.slice(0, pos) : "";
}

// Recognizes a single grouped phone number with an optional case-insensitive
// WA/WhatsApp prefix + colon, or a trailing parenthesized non-digit label.
// Keeps the leading +, double zero, and trunk prefix intact on `number`.
export function parseLabeledPhoneSegment(segment) {
  if (typeof segment !== "string") return null;
  const leadingWs = (segment.match(LEADING_WS_RE) || [""])[0];
  const withoutLeading = segment.slice(leadingWs.length);
  const prefixMatch = withoutLeading.match(LEADING_WA_PREFIX_RE);
  const prefix = prefixMatch ? prefixMatch[0] : "";
  const afterPrefix = withoutLeading.slice(prefix.length);
  const number = consumeGroupedPhoneCandidate(afterPrefix);
  if (!number) return null;
  const afterNumber = afterPrefix.slice(number.length);
  if (TRAILING_WS_ONLY_RE.test(afterNumber)) {
    return { leadingWs, prefix, number, suffix: "", trailingWs: afterNumber };
  }
  const parenMatch = afterNumber.match(TRAILING_PAREN_LABEL_RE);
  if (parenMatch && /[a-z]/i.test(parenMatch[1]) && !/\d/.test(parenMatch[1])) {
    const trailingWs = (afterNumber.match(TRAILING_WS_RE) || [""])[0];
    const suffix = afterNumber.slice(0, afterNumber.length - trailingWs.length);
    return { leadingWs, prefix, number, suffix, trailingWs };
  }
  return null;
}

export function classifyLabeledPhoneSegmentLabel(labeled) {
  if (!labeled || typeof labeled !== "object") return "none";
  const hasWaPrefix = Boolean(labeled.prefix);
  const hasSuffix = Boolean(labeled.suffix);
  if (hasSuffix) {
    if (WA_PAREN_LABEL_RE.test(labeled.suffix)) return "wa";
    return hasWaPrefix ? "conflict" : "other";
  }
  if (hasWaPrefix) return "wa";
  return "none";
}

export function hasUsefulDigitVariety(digits) {
  return typeof digits === "string" && new Set(digits.split("")).size > 2;
}

export function isIndonesianLandlineDigits(digits) {
  return typeof digits === "string" && /^0[2-9]\d{7,11}$/.test(digits) && !/^08/.test(digits);
}

function findInternationalMobileRule(digits, countryMetadata) {
  const list = Array.isArray(countryMetadata) ? countryMetadata : [];
  const sorted = [...list].sort(
    (a, b) => b.dialCode.replace(/\D/g, "").length - a.dialCode.replace(/\D/g, "").length,
  );
  for (const country of sorted) {
    const dialDigits = country.dialCode.replace(/\D/g, "");
    if (dialDigits === "62" || !digits.startsWith(dialDigits)) continue;
    const localDigits = digits.slice(dialDigits.length);
    if (!new RegExp(`^${country.internationalMobilePattern}$`).test(localDigits)) continue;
    return { countryCode: dialDigits, localDigits, country };
  }
  return null;
}

// Runtime-neutral whole-number destination resolver shared by renderer and backend.
// Structural recognition only; display digit-variety filtering stays in the renderer.
// Explicit '+' or '00' selects its own dial code and never falls back to national parsing.
// For dial code 62, a single optional trunk '0' is normalized on a valid mobile only.
export function resolveWholePhoneDestination(value, countryMetadata = []) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.indexOf("+", 1) !== -1) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;
  const hasDoubleZero = !hasPlus && digits.startsWith("00");

  if (hasPlus || hasDoubleZero) {
    const intl = hasDoubleZero ? digits.slice(2) : digits;
    if (!intl) return null;
    if (intl.startsWith("620")) {
      const normalized = `62${intl.slice(3)}`;
      if (!/^628\d{8,11}$/.test(normalized)) return null;
      return {
        countryCode: "62",
        localDigits: `0${normalized.slice(2)}`,
        internationalDigits: normalized,
        kind: "mobile",
        canUseWhatsApp: true,
      };
    }
    if (intl.startsWith("62")) {
      if (/^628\d{8,11}$/.test(intl)) {
        return {
          countryCode: "62",
          localDigits: `0${intl.slice(2)}`,
          internationalDigits: intl,
          kind: "mobile",
          canUseWhatsApp: true,
        };
      }
      const landlineLocal = `0${intl.slice(2)}`;
      if (!isIndonesianLandlineDigits(landlineLocal)) return null;
      return {
        countryCode: "62",
        localDigits: landlineLocal,
        internationalDigits: intl,
        kind: "landline",
        canUseWhatsApp: false,
      };
    }
    const internationalRule = findInternationalMobileRule(intl, countryMetadata);
    if (!internationalRule) return null;
    return {
      countryCode: internationalRule.countryCode,
      localDigits: internationalRule.localDigits,
      internationalDigits: intl,
      kind: "international_mobile",
      canUseWhatsApp: true,
    };
  }

  if (digits.startsWith("0")) {
    if (!/^08/.test(digits)) {
      if (!isIndonesianLandlineDigits(digits)) return null;
      return {
        countryCode: "62",
        localDigits: digits,
        internationalDigits: `62${digits.slice(1)}`,
        kind: "landline",
        canUseWhatsApp: false,
      };
    }
    if (!/^08\d{8,11}$/.test(digits)) return null;
    return {
      countryCode: "62",
      localDigits: digits,
      internationalDigits: `62${digits.slice(1)}`,
      kind: "mobile",
      canUseWhatsApp: true,
    };
  }

  if (digits.startsWith("620")) {
    const normalized = `62${digits.slice(3)}`;
    if (!/^628\d{8,11}$/.test(normalized)) return null;
    return {
      countryCode: "62",
      localDigits: `0${normalized.slice(2)}`,
      internationalDigits: normalized,
      kind: "mobile",
      canUseWhatsApp: true,
    };
  }

  if (digits.startsWith("62")) {
    if (/^628\d{8,11}$/.test(digits)) {
      return {
        countryCode: "62",
        localDigits: `0${digits.slice(2)}`,
        internationalDigits: digits,
        kind: "mobile",
        canUseWhatsApp: true,
      };
    }
    const landlineLocal = `0${digits.slice(2)}`;
    if (!isIndonesianLandlineDigits(landlineLocal)) return null;
    return {
      countryCode: "62",
      localDigits: landlineLocal,
      internationalDigits: digits,
      kind: "landline",
      canUseWhatsApp: false,
    };
  }

  if (isIndonesianLandlineDigits(digits)) {
    return {
      countryCode: "62",
      localDigits: digits,
      internationalDigits: `62${digits.slice(1)}`,
      kind: "landline",
      canUseWhatsApp: false,
    };
  }

  const internationalRule = findInternationalMobileRule(digits, countryMetadata);
  if (internationalRule) {
    return {
      countryCode: internationalRule.countryCode,
      localDigits: internationalRule.localDigits,
      internationalDigits: digits,
      kind: "international_mobile",
      canUseWhatsApp: true,
    };
  }

  if (/^1500\d{3,5}$/.test(digits)) {
    return {
      countryCode: "",
      localDigits: digits,
      internationalDigits: digits,
      kind: "call_center",
      canUseWhatsApp: false,
    };
  }

  return null;
}

export function trimInlineWs(text) {
  return (text ?? "").toString().replace(LEADING_WS_RE, "").replace(TRAILING_WS_RE, "");
}

export function leadingInlineWs(text) {
  return ((text ?? "").toString().match(LEADING_WS_RE) || [""])[0];
}

export function trailingInlineWs(text) {
  return ((text ?? "").toString().match(TRAILING_WS_RE) || [""])[0];
}
