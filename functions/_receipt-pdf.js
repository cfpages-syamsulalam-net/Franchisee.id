// Reads just enough of a PDF to know a reader can follow its cross reference, then every link of its page tree, to
// at least one page. It does not read what a page draws, and passing is not a promise that a viewer shows it.
// Nothing is executed or drawn. Every walk is bounded, and anything that cannot be established is refused.
// A receipt has a few hundred objects at most; this bound keeps the walk inside a Function's processor time.
const MAX_ENTRIES = 2000;
const MAX_SECTIONS = 8;
const MAX_OBJECT_BYTES = 64 * 1024;
const MAX_STREAM_BYTES = 256 * 1024;
const MAX_INFLATED_BYTES = 1024 * 1024;
const MAX_DEPTH = 32;
const TAIL_BYTES = 1024;

const SPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set(Array.from("()<>[]{}/%", (c) => c.charCodeAt(0)));

function refuse() {
  throw new Error("unreadable PDF");
}

const integer = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : refuse());
const dictionary = (value) => (value?.dict instanceof Map ? value.dict : refuse());

function cursor(bytes, start, length = MAX_OBJECT_BYTES) {
  if (!Number.isSafeInteger(start) || start < 0 || start >= bytes.length) refuse();
  return { b: bytes, p: start, end: Math.min(bytes.length, start + length) };
}

function skipSpace(c) {
  while (c.p < c.end) {
    if (SPACE.has(c.b[c.p])) c.p++;
    else if (c.b[c.p] === 0x25) while (c.p < c.end && c.b[c.p] !== 10 && c.b[c.p] !== 13) c.p++;
    else return;
  }
}

function word(c) {
  let out = "";
  while (c.p < c.end && !SPACE.has(c.b[c.p]) && !DELIMITERS.has(c.b[c.p])) out += String.fromCharCode(c.b[c.p++]);
  return out;
}

function nextWord(c) {
  skipSpace(c);
  return word(c);
}

const nextInteger = (c) => {
  const token = nextWord(c);
  return /^\d{1,15}$/.test(token) ? Number(token) : refuse();
};

function value(c, depth = 0) {
  if (depth > MAX_DEPTH) refuse();
  skipSpace(c);
  if (c.p >= c.end) refuse();
  const first = c.b[c.p];
  if (first === 0x3c && c.b[c.p + 1] === 0x3c) {
    c.p += 2;
    const dict = new Map();
    for (;;) {
      skipSpace(c);
      if (c.b[c.p] === 0x3e && c.b[c.p + 1] === 0x3e) {
        c.p += 2;
        return { dict };
      }
      const key = value(c, depth + 1);
      if (typeof key?.name !== "string") refuse();
      dict.set(key.name, value(c, depth + 1));
    }
  }
  if (first === 0x3c) {
    while (c.p < c.end && c.b[c.p] !== 0x3e) c.p++;
    if (c.p++ >= c.end) refuse();
    return { string: true };
  }
  if (first === 0x28) {
    let open = 0;
    while (c.p < c.end) {
      const ch = c.b[c.p++];
      if (ch === 0x5c) c.p++;
      else if (ch === 0x28) open++;
      else if (ch === 0x29 && --open === 0) return { string: true };
    }
    refuse();
  }
  if (first === 0x5b) {
    c.p++;
    const list = [];
    for (;;) {
      skipSpace(c);
      if (c.b[c.p] === 0x5d) {
        c.p++;
        return list;
      }
      list.push(value(c, depth + 1));
    }
  }
  if (first === 0x2f) {
    c.p++;
    return { name: word(c) };
  }
  const token = word(c);
  if (/^\d{1,15}$/.test(token)) {
    const back = c.p;
    const generation = nextWord(c);
    if (/^\d{1,5}$/.test(generation) && nextWord(c) === "R") return { ref: Number(token), gen: Number(generation) };
    c.p = back;
    return Number(token);
  }
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(token)) return Number(token);
  if (token === "true" || token === "false") return token === "true";
  if (token === "null") return null;
  return refuse();
}

/** The object written at `offset`; its header must start exactly there. */
function objectAt(bytes, offset) {
  const c = cursor(bytes, offset);
  if (c.b[c.p] < 0x30 || c.b[c.p] > 0x39) refuse();
  const num = nextInteger(c);
  const gen = nextInteger(c);
  if (nextWord(c) !== "obj") refuse();
  return { num, gen, cursor: c };
}

async function inflate(data, limit) {
  const reader = new Response(data).body.pipeThrough(new DecompressionStream("deflate")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    total += chunk.byteLength;
    if (total > limit) {
      await reader.cancel();
      refuse();
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** PNG row predictors, one byte per pixel: the only form a cross-reference or object stream uses in practice. */
function unpredict(data, columns) {
  if (columns < 1 || columns > 4096 || data.length % (columns + 1) !== 0) refuse();
  const rows = data.length / (columns + 1);
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (columns + 1)];
    if (type > 4) refuse();
    for (let i = 0; i < columns; i++) {
      const at = r * columns + i;
      const left = i ? out[at - 1] : 0;
      const up = r ? out[at - columns] : 0;
      const corner = i && r ? out[at - columns - 1] : 0;
      let add = 0;
      if (type === 1) add = left;
      else if (type === 2) add = up;
      else if (type === 3) add = (left + up) >> 1;
      else if (type === 4) {
        const guess = left + up - corner;
        const [a, b, d] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)];
        add = a <= b && a <= d ? left : b <= d ? up : corner;
      }
      out[at] = (data[r * (columns + 1) + 1 + i] + add) & 255;
    }
  }
  return out;
}

const single = (entry) => (Array.isArray(entry) && entry.length === 1 ? entry[0] : entry);

/**
 * A complete stream object: dictionary, declared length, both stream keywords, and its decoded bytes.
 * `budget` carries the decoded bytes of every stream read for this file.
 */
async function streamAt(bytes, offset, lengthOf, budget) {
  const { num, gen, cursor: c } = objectAt(bytes, offset);
  const dict = dictionary(value(c));
  if (nextWord(c) !== "stream") refuse();
  if (c.b[c.p] === 13) c.p++;
  if (c.b[c.p++] !== 10) refuse();
  const declared = dict.get("Length");
  const length = integer(declared?.ref === undefined ? declared : lengthOf(declared));
  if (length < 1 || length > MAX_STREAM_BYTES || c.p + length > bytes.length) refuse();
  const data = bytes.subarray(c.p, c.p + length);
  const after = cursor(bytes, c.p + length, 64);
  if (nextWord(after) !== "endstream" || nextWord(after) !== "endobj") refuse();
  const filter = single(dict.get("Filter"));
  if (filter === undefined) return { num, gen, dict, data };
  if (filter?.name !== "FlateDecode") refuse();
  let decoded;
  try {
    decoded = await inflate(data, MAX_INFLATED_BYTES - budget.decoded);
  } catch {
    refuse();
  }
  budget.decoded += decoded.length;
  const parameters = single(dict.get("DecodeParms"));
  if (parameters === undefined || parameters === null) return { num, gen, dict, data: decoded };
  const p = dictionary(parameters);
  const predictor = p.get("Predictor") ?? 1;
  if (predictor === 1) return { num, gen, dict, data: decoded };
  if (predictor < 10 || (p.get("Colors") ?? 1) !== 1 || (p.get("BitsPerComponent") ?? 8) !== 8) refuse();
  return { num, gen, dict, data: unpredict(decoded, integer(p.get("Columns") ?? 1)) };
}

function endOfLine(c) {
  while (c.b[c.p] === 32) c.p++;
  if (c.b[c.p] === 13) {
    c.p++;
    if (c.b[c.p] === 10) c.p++;
  } else if (c.b[c.p] === 10) c.p++;
  else refuse();
}

/** The number in exactly `width` digits at `p`. */
function digits(b, p, width) {
  let out = 0;
  for (let i = p; i < p + width; i++) {
    const digit = b[i] - 48;
    if (!(digit >= 0 && digit <= 9)) refuse();
    out = out * 10 + digit;
  }
  return out;
}

/** "oooooooooo ggggg n" or "f", then a two-byte line end. */
function tableEntry(b, p) {
  const offset = digits(b, p, 10);
  const gen = digits(b, p + 11, 5);
  const kind = b[p + 17];
  const [first, second] = [b[p + 18], b[p + 19]];
  const ended = (first === 32 && (second === 13 || second === 10)) || (first === 13 && second === 10);
  if (b[p + 10] !== 32 || b[p + 16] !== 32 || (kind !== 0x6e && kind !== 0x66) || !ended) refuse();
  return kind === 0x6e ? { type: 1, offset, gen } : { type: 0 };
}

/** Whether "num gen obj" starts exactly at `offset`, read without building any text. */
function startsObject(b, offset, num, gen) {
  let p = offset;
  const number = (expected) => {
    let out = 0;
    const from = p;
    while (b[p] >= 48 && b[p] <= 57 && p - from < 10) out = out * 10 + b[p++] - 48;
    return p > from && out === expected;
  };
  const space = () => {
    const from = p;
    while (SPACE.has(b[p])) p++;
    return p > from;
  };
  return offset > 0 && number(num) && space() && number(gen) && space() && b[p] === 0x6f && b[p + 1] === 0x62 && b[p + 2] === 0x6a
    && (p + 3 === b.length || SPACE.has(b[p + 3]) || DELIMITERS.has(b[p + 3]));
}

/** A classic table: subsection headers, fixed 20-byte entries, then the trailer dictionary. */
function tableSection(bytes, offset) {
  const c = cursor(bytes, offset, MAX_ENTRIES * 20 + MAX_OBJECT_BYTES);
  if (word(c) !== "xref") refuse();
  endOfLine(c);
  const entries = [];
  for (;;) {
    const header = nextWord(c);
    if (header === "trailer") break;
    if (!/^\d{1,9}$/.test(header)) refuse();
    const start = Number(header);
    const count = nextInteger(c);
    if (count < 1 || entries.length + count > MAX_ENTRIES) refuse();
    endOfLine(c);
    for (let i = 0; i < count; i++, c.p += 20) entries.push([start + i, tableEntry(c.b, c.p)]);
  }
  if (!entries.length) refuse();
  return { entries, dict: dictionary(value(c)) };
}

/** A cross-reference stream (PDF 1.5 and later). */
async function streamSection(bytes, offset, budget) {
  const { dict, data } = await streamAt(bytes, offset, refuse, budget);
  if (dict.get("Type")?.name !== "XRef") refuse();
  const widths = dict.get("W");
  if (!Array.isArray(widths) || widths.length !== 3 || widths.some((w) => !Number.isInteger(w) || w < 0 || w > 6) || !widths[1]) refuse();
  const index = dict.get("Index") ?? [0, integer(dict.get("Size"))];
  if (!Array.isArray(index) || !index.length || index.length % 2) refuse();
  const row = widths[0] + widths[1] + widths[2];
  const entries = [];
  let at = 0;
  const field = (width, absent) => {
    let out = width ? 0 : absent;
    for (let i = 0; i < width; i++) out = out * 256 + data[at++];
    return out;
  };
  for (let pair = 0; pair < index.length; pair += 2) {
    const start = integer(index[pair]);
    const count = integer(index[pair + 1]);
    if (entries.length + count > MAX_ENTRIES || at + count * row > data.length) refuse();
    for (let i = 0; i < count; i++) {
      const [type, second, third] = [field(widths[0], 1), field(widths[1], 0), field(widths[2], 0)];
      if (type > 2) refuse();
      entries.push([
        start + i,
        type === 1 ? { type, offset: second, gen: third } : type === 2 ? { type, stream: second, index: third } : { type },
      ]);
    }
  }
  if (!entries.length || at !== data.length) refuse();
  return { entries, dict };
}

/** The newest definition of each object, following /Prev, plus the newest trailer. */
async function crossReference(bytes, start, budget) {
  const entries = new Map();
  const seen = new Set();
  let trailer = null;
  let walked = 0;
  for (let offset = start; offset !== null; ) {
    if (seen.size >= MAX_SECTIONS || seen.has(offset) || offset <= 0) refuse();
    seen.add(offset);
    const table = bytes[offset] === 0x78;
    const section = table ? tableSection(bytes, offset) : await streamSection(bytes, offset, budget);
    walked += section.entries.length;
    if (walked > MAX_ENTRIES) refuse();
    const size = integer(section.dict.get("Size"));
    for (const [num, entry] of section.entries) {
      if (num >= size) refuse();
      if (!entries.has(num)) entries.set(num, entry);
    }
    trailer ||= section.dict;
    offset = section.dict.has("Prev") ? integer(section.dict.get("Prev")) : null;
  }
  // Every object the table says is in use must start where it says.
  for (const [num, entry] of entries) {
    if (entry.type === 1 && !startsObject(bytes, entry.offset, num, entry.gen)) refuse();
  }
  return { entries, trailer };
}

function resolver(bytes, entries, budget) {
  const plain = (ref) => {
    const entry = entries.get(ref?.ref);
    if (entry?.type !== 1 || entry.gen !== ref.gen) refuse();
    const { cursor: c } = objectAt(bytes, entry.offset);
    const found = value(c);
    if (found?.dict && nextWord(c) !== "endobj") refuse();
    return found;
  };
  // Each object stream is decoded and indexed once, however many of its objects are asked for.
  const streams = new Map();
  let members = 0;
  const objectStream = async (number) => {
    let found = streams.get(number);
    if (found) return found;
    const holder = entries.get(number);
    if (holder?.type !== 1) refuse();
    const { num, dict, data } = await streamAt(bytes, holder.offset, plain, budget);
    const count = integer(dict.get("N"));
    const first = integer(dict.get("First"));
    members += count;
    if (num !== number || dict.get("Type")?.name !== "ObjStm" || members > MAX_ENTRIES) refuse();
    const header = cursor(data, 0, first);
    const index = [];
    for (let i = 0; i < count; i++) index.push([nextInteger(header), first + nextInteger(header)]);
    found = { data, index };
    streams.set(number, found);
    return found;
  };
  return async (ref) => {
    const entry = entries.get(ref?.ref);
    if (!entry) refuse();
    if (entry.type !== 2) return plain(ref);
    if (ref.gen !== 0) refuse();
    const { data, index } = await objectStream(entry.stream);
    const member = index[entry.index];
    if (member?.[0] !== ref.ref) refuse();
    return value(cursor(data, member[1]));
  };
}

/** How many pages the tree under `root` really holds; every child, parent link and count must agree. */
async function countPages(resolve, root) {
  const seen = new Set();
  const direct = async (entry) => (entry?.ref === undefined ? entry : resolve(entry));
  const walk = async (ref, parent, depth) => {
    if (depth > MAX_DEPTH || ref?.ref === undefined || seen.has(ref.ref) || seen.size >= MAX_ENTRIES) refuse();
    seen.add(ref.ref);
    const node = dictionary(await resolve(ref));
    const up = node.get("Parent");
    if (parent && (up?.ref !== parent.ref || up.gen !== parent.gen)) refuse();
    const type = node.get("Type")?.name;
    if (type === "Page" && parent) return 1;
    if (type !== "Pages") refuse();
    const kids = await direct(node.get("Kids"));
    if (!Array.isArray(kids)) refuse();
    let pages = 0;
    for (const kid of kids) pages += await walk(kid, ref, depth + 1);
    if (integer(await direct(node.get("Count"))) !== pages) refuse();
    return pages;
  };
  return walk(root, null, 0);
}

function startOfCrossReference(bytes) {
  let end = bytes.length;
  while (end > 0 && (SPACE.has(bytes[end - 1]))) end--;
  let tail = "";
  for (let i = Math.max(0, end - TAIL_BYTES); i < end; i++) tail += String.fromCharCode(bytes[i]);
  const closing = /startxref\s+(\d{1,10})\s+%%EOF$/.exec(tail);
  if (!closing || Number(closing[1]) >= end - closing[0].length) refuse();
  return Number(closing[1]);
}

export async function isReadablePdf(bytes) {
  try {
    let head = "";
    for (let i = 0; i < 8; i++) head += String.fromCharCode(bytes[i] ?? 0);
    if (!/^%PDF-[12]\.[0-9]/.test(head)) return false;
    const budget = { decoded: 0 };
    const { entries, trailer } = await crossReference(bytes, startOfCrossReference(bytes), budget);
    // A password-protected file may not open for the reviewer, so it is not accepted as proof.
    if (trailer.has("Encrypt")) return false;
    const resolve = resolver(bytes, entries, budget);
    const catalog = dictionary(await resolve(trailer.get("Root")));
    if (catalog.get("Type")?.name !== "Catalog") return false;
    return (await countPages(resolve, catalog.get("Pages"))) > 0;
  } catch {
    return false;
  }
}
