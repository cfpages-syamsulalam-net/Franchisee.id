// Shared phone grouping character definition for both SQLite (CHAR(...)) and JavaScript.
// Keep zero node:* imports so Cloudflare Functions, Astro, and Node tests share one source.

export const PHONE_GROUP_SEPARATOR_CHARS = Object.freeze(["-", "(", ")", "."]);

export const PHONE_INLINE_WHITESPACE_CODEPOINTS = Object.freeze([
  9,     // \t TAB
  32,    // SPACE
  160,   // \u00A0 NO-BREAK SPACE
  5760,  // \u1680 OGHAM SPACE MARK
  8192,  // \u2000 EN QUAD
  8193,  // \u2001 EM QUAD
  8194,  // \u2002 EN SPACE
  8195,  // \u2003 EM SPACE
  8196,  // \u2004 THREE-PER-EM SPACE
  8197,  // \u2005 FOUR-PER-EM SPACE
  8198,  // \u2006 SIX-PER-EM SPACE
  8199,  // \u2007 FIGURE SPACE
  8200,  // \u2008 PUNCTUATION SPACE
  8201,  // \u2009 THIN SPACE
  8202,  // \u200A HAIR SPACE
  8203,  // \u200B ZERO WIDTH SPACE
  8239,  // \u202F NARROW NO-BREAK SPACE
  8287,  // \u205F MEDIUM MATHEMATICAL SPACE
  12288, // \u3000 IDEOGRAPHIC SPACE
  65279, // \uFEFF ZERO WIDTH NO-BREAK SPACE
]);

export const PHONE_WHITESPACE_CODEPOINTS = Object.freeze([
  10,    // \n LF
  13,    // \r CR
  ...PHONE_INLINE_WHITESPACE_CODEPOINTS,
]);

function escapeRegexChar(ch) {
  return ch.replace(/[\\\]^$.*+?()[\]{}|-]/g, "\\$&");
}

function codepointToRegexAtom(cp) {
  if (cp === 9) return "\\t";
  if (cp === 10) return "\\n";
  if (cp === 13) return "\\r";
  if (cp === 32) return " ";
  return `\\u${cp.toString(16).padStart(4, "0").toUpperCase()}`;
}

export const PHONE_INLINE_WS_CLASS = PHONE_INLINE_WHITESPACE_CODEPOINTS.map(codepointToRegexAtom).join("");
export const PHONE_WS_CLASS = PHONE_WHITESPACE_CODEPOINTS.map(codepointToRegexAtom).join("");
export const PHONE_GROUP_SEP_CLASS = PHONE_GROUP_SEPARATOR_CHARS.map(escapeRegexChar).join("");

// Inline grouping characters allowed inside a single phone candidate (newlines stay delimiters).
export const PHONE_INLINE_GROUP_CLASS = `${PHONE_INLINE_WS_CLASS}${PHONE_GROUP_SEP_CLASS}`;
// Full grouping characters accepted in raw single-number input (matches SQLite sqlDigitsExpr).
export const PHONE_FULL_GROUP_CLASS = `${PHONE_WS_CLASS}${PHONE_GROUP_SEP_CLASS}`;

export const PHONE_INLINE_WS_RE = new RegExp(`[${PHONE_INLINE_WS_CLASS}]`, "g");
export const PHONE_WS_RE = new RegExp(`[${PHONE_WS_CLASS}]`, "g");
export const PHONE_ALLOWED_INPUT_RE = new RegExp(`^[+${PHONE_FULL_GROUP_CLASS}\\d]+$`);
export const PHONE_INLINE_GROUP_CHAR_RE = new RegExp(`[${PHONE_INLINE_GROUP_CLASS}]`);

export function sqlPhoneStripTokens() {
  const literals = ["'+'", ...PHONE_GROUP_SEPARATOR_CHARS.map((ch) => `'${ch}'`)];
  const chars = PHONE_WHITESPACE_CODEPOINTS.map((cp) => (cp === 32 ? "' '" : `CHAR(${cp})`));
  return [...literals, ...chars];
}

export function normalizePhoneText(value) {
  return (value ?? "")
    .toString()
    .replace(new RegExp(`[${PHONE_WS_CLASS}]+`, "g"), " ")
    .trim();
}
