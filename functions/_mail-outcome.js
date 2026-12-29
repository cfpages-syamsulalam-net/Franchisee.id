// What a mail reply or a queue write proves. Anything not listed here is unknown, and unknown changes nothing.

/** The provider's id of an accepted message: an opaque token, never an address or free text. */
export const isProviderMessageId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const REFUSAL_FIELDS = ["statusCode", "name", "message"];
const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

/**
 * The members of one flat JSON object, or null for anything else: a repeated name (compared after its escapes are
 * decoded), a nested value, or text around the object. A whole-object parse would keep the last repeat and hide it.
 */
function flatObject(text) {
  let at = 0;
  const space = () => { while (WHITESPACE.has(text[at])) at += 1; };
  const take = (char) => {
    space();
    if (text[at] !== char) return false;
    at += 1;
    return true;
  };
  // One string or bare token, decoded by JSON.parse, which throws on anything that is not JSON.
  const token = () => {
    space();
    const from = at;
    if (text[at] === '"') {
      for (at += 1; at < text.length && text[at] !== '"'; at += 1) if (text[at] === "\\") at += 1;
      at += 1;
    } else {
      while (at < text.length && !WHITESPACE.has(text[at]) && text[at] !== "," && text[at] !== "}") at += 1;
    }
    return JSON.parse(text.slice(from, at));
  };
  const members = new Map();
  try {
    if (!take("{")) return null;
    if (!take("}")) {
      do {
        space();
        if (text[at] !== '"') return null;
        const name = token();
        if (members.has(name) || !take(":")) return null;
        const value = token();
        if (value !== null && typeof value === "object") return null;
        members.set(name, value);
      } while (take(","));
      if (!take("}")) return null;
    }
  } catch {
    return null;
  }
  space();
  return at === text.length ? members : null;
}

/** For a write meant to change one row: `confirmed`, `none` (no row matched) or `unknown`. */
export function writeOutcome(reply) {
  if (!isObject(reply) || reply.success !== true || reply.error != null) return "unknown";
  const changes = reply.meta?.changes;
  if (changes === 1) return "confirmed";
  return changes === 0 ? "none" : "unknown";
}

/**
 * The provider's answer to one send, from its status and raw body. `sent` is a success that holds only the id;
 * `refused` is only the validation failure shape, which says nothing was accepted.
 */
export function sendOutcome(status, body) {
  const reply = flatObject(body);
  if (!reply) return { outcome: "unknown" };
  if (status >= 200 && status < 300) {
    const id = reply.get("id");
    return reply.size === 1 && isProviderMessageId(id) ? { outcome: "sent", providerMessageId: id } : { outcome: "unknown" };
  }
  const message = reply.get("message");
  const refused = status === 422
    && [...reply.keys()].every((key) => REFUSAL_FIELDS.includes(key))
    && reply.get("name") === "validation_error"
    && typeof message === "string" && message.trim() !== ""
    && (!reply.has("statusCode") || reply.get("statusCode") === 422);
  return refused ? { outcome: "refused", reason: "MAIL_VALIDATION_REFUSED" } : { outcome: "unknown" };
}
