export class JsonBoundaryError extends Error {
  constructor(code, message, status = 400, field = null) {
    super(message || code);
    this.name = "JsonBoundaryError";
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

const MAX_DEPTH = 32;

export function parseStrictJsonObject(text, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 128 * 1024;
  if (typeof text !== "string") {
    throw new JsonBoundaryError("JSON_NOT_TEXT", "Permintaan harus berupa JSON.", 400);
  }
  if (new TextEncoder().encode(text).length > maxBytes) {
    throw new JsonBoundaryError("JSON_TOO_LARGE", "Permintaan terlalu besar.", 413);
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new JsonBoundaryError("JSON_INVALID", "Isi permintaan kosong.", 400);
  }
  const parser = new StrictParser(trimmed);
  const value = parser.parseValue(0);
  parser.skipWhitespace();
  if (!parser.atEnd()) throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new JsonBoundaryError("JSON_NOT_OBJECT", "Permintaan harus berupa objek JSON.", 400);
  }
  return value;
}

class StrictParser {
  constructor(text) {
    this.text = text;
    this.index = 0;
  }

  atEnd() {
    return this.index >= this.text.length;
  }

  skipWhitespace() {
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") this.index += 1;
      else break;
    }
  }

  parseValue(depth) {
    if (depth > MAX_DEPTH) throw new JsonBoundaryError("JSON_TOO_DEEP", "JSON terlalu dalam.", 400);
    this.skipWhitespace();
    if (this.atEnd()) throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
    const ch = this.text[this.index];
    if (ch === "{") return this.parseObject(depth + 1);
    if (ch === "[") return this.parseArray(depth + 1);
    if (ch === '"') return this.parseString();
    if (ch === "t" && this.text.startsWith("true", this.index)) {
      this.index += 4;
      return true;
    }
    if (ch === "f" && this.text.startsWith("false", this.index)) {
      this.index += 5;
      return false;
    }
    if (ch === "n" && this.text.startsWith("null", this.index)) {
      this.index += 4;
      return null;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return this.parseNumber();
    throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
  }

  parseObject(depth) {
    this.index += 1;
    const result = {};
    const keys = new Set();
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return result;
    }
    while (true) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
      const key = this.parseString();
      if (keys.has(key)) {
        throw new JsonBoundaryError("JSON_DUPLICATE_KEY", `Kunci ganda tidak diizinkan: ${key}`, 400, key);
      }
      keys.add(key);
      this.skipWhitespace();
      if (this.text[this.index] !== ":") throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
      this.index += 1;
      const value = this.parseValue(depth);
      Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
      this.skipWhitespace();
      const next = this.text[this.index];
      if (next === ",") {
        this.index += 1;
        continue;
      }
      if (next === "}") {
        this.index += 1;
        return result;
      }
      throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
    }
  }

  parseArray(depth) {
    this.index += 1;
    const result = [];
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return result;
    }
    while (true) {
      result.push(this.parseValue(depth));
      this.skipWhitespace();
      const next = this.text[this.index];
      if (next === ",") {
        this.index += 1;
        continue;
      }
      if (next === "]") {
        this.index += 1;
        return result;
      }
      throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
    }
  }

  parseString() {
    const start = this.index;
    this.index += 1;
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === "\\") {
        this.index += 2;
        continue;
      }
      if (ch === '"') {
        this.index += 1;
        const raw = this.text.slice(start, this.index);
        try {
          return JSON.parse(raw);
        } catch {
          throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
        }
      }
      if (ch < " ") throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
      this.index += 1;
    }
    throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
  }

  parseNumber() {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.text.slice(this.index));
    if (!match) throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
    this.index += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new JsonBoundaryError("JSON_INVALID", "JSON tidak valid.", 400);
    return value;
  }
}
