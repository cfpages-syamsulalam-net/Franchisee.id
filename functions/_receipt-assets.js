import { isReadablePdf } from "./_receipt-pdf.js";
import { UPLOAD_LIMITS, megabytes } from "./_upload-limits.js";

export const RECEIPT_KEY_VERSION = "v1";
export const RECEIPT_BUCKET = "FRANCHISE_ASSETS_PRIVATE";
export const MAX_RECEIPT_BYTES = UPLOAD_LIMITS.receipt;
const TOO_LARGE_MESSAGE = `Ukuran bukti transfer maksimal ${megabytes(MAX_RECEIPT_BYTES)} MB.`;
export const MAX_RECEIPT_REQUEST_BYTES = MAX_RECEIPT_BYTES + 128 * 1024;
export const RECEIPT_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

const EXTENSIONS = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CRLF = [0x0d, 0x0a];
const CRLF_CRLF = [0x0d, 0x0a, 0x0d, 0x0a];

export class ReceiptRequestError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "ReceiptRequestError";
    this.code = code;
    this.status = status;
  }
}

export function normalizeText(value) {
  return (value ?? "").toString().trim().replace(/\s+/g, " ");
}

export function extensionFor(nameOrMime, mimeType) {
  const candidate = typeof mimeType === "string" && mimeType.trim()
    ? mimeType
    : (typeof nameOrMime === "string" && nameOrMime.includes("/") ? nameOrMime : "");
  const normalized = candidate.trim().toLowerCase();
  return EXTENSIONS[normalized] || "";
}

export function receiptAssetKey(orderId, assetId, extension) {
  return `premium-receipts/${RECEIPT_KEY_VERSION}/${encodeURIComponent(String(orderId || ""))}/${encodeURIComponent(String(assetId || ""))}${extension}`;
}

export function verifyReceiptAsset(row, { orderId, franchiseId, uploaderUserId }) {
  if (!row) return { ok: false, reason: "missing" };
  const mimeType = String(row.mime_type || "").trim().toLowerCase();
  const extension = extensionFor(mimeType);
  if (!mimeType || !RECEIPT_MIME_TYPES.includes(mimeType) || !extension) return { ok: false, reason: "mime" };
  if (row.asset_type !== "document") return { ok: false, reason: "type" };
  if (row.r2_bucket !== RECEIPT_BUCKET) return { ok: false, reason: "bucket" };
  if (row.status !== "active" || row.asset_status !== undefined && row.asset_status !== "active") return { ok: false, reason: "status" };
  if (!uploaderUserId || row.uploaded_by_user_id !== uploaderUserId) return { ok: false, reason: "uploader" };
  if (!franchiseId || row.franchise_id !== franchiseId) return { ok: false, reason: "franchise" };
  if (row.public_url !== null || row.legacy_url !== null) return { ok: false, reason: "public_url" };
  if (row.r2_key !== receiptAssetKey(orderId, row.id, extension)) return { ok: false, reason: "key" };
  const size = Number(row.file_size_bytes);
  if (!Number.isInteger(size) || size < 1 || size > MAX_RECEIPT_BYTES) return { ok: false, reason: "size" };
  return { ok: true, mimeType, extension, fileSizeBytes: size };
}

// The final extension of the uploaded name, the declared type and the detected bytes must all agree.
export function receiptNameMatches(filename, mimeType) {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(filename || ""));
  if (!match) return false;
  const extension = match[1].toLowerCase();
  return `.${extension === "jpeg" ? "jpg" : extension}` === EXTENSIONS[String(mimeType || "").trim().toLowerCase()];
}

export async function isValidReceipt(bytes, mimeType) {
  const normalized = String(mimeType || "").trim().toLowerCase();
  if (!RECEIPT_MIME_TYPES.includes(normalized)) return false;
  if (!(bytes instanceof Uint8Array)) return false;
  return (await detectReceiptType(bytes)) === normalized;
}

export async function detectReceiptType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) return "";
  if (isValidPng(bytes)) return "image/png";
  if (isValidJpeg(bytes)) return "image/jpeg";
  if (isValidWebp(bytes)) return "image/webp";
  if (bytes.length <= MAX_RECEIPT_BYTES && await isReadablePdf(bytes)) return "application/pdf";
  return "";
}

function isValidPng(b) {
  if (b.length < 33) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (b[i] !== PNG_SIGNATURE[i]) return false;
  }
  let p = 8;
  let sawIhdr = false;
  let sawPalette = false;
  let colorType = -1;
  let sawIdat = false;
  let sawIend = false;
  while (p < b.length) {
    if (p + 12 > b.length) return false;
    const len = readU32BE(b, p);
    if (len > 0x7fffffff) return false;
    for (let k = p + 4; k < p + 8; k++) {
      const c = b[k];
      if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
    }
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    const next = p + 12 + len;
    if (next > b.length) return false;
    if (!sawIhdr) {
      if (type !== "IHDR" || len !== 13 || !isPngHeader(b, p + 8)) return false;
      colorType = b[p + 17];
      sawIhdr = true;
    } else if (type === "IHDR") {
      return false;
    }
    if (type === "PLTE") {
      if (sawPalette || sawIdat || colorType === 0 || colorType === 4 || len === 0 || len > 768 || len % 3) return false;
      sawPalette = true;
    }
    if (type === "IDAT") {
      if (len === 0 || (colorType === 3 && !sawPalette)) return false;
      sawIdat = true;
    }
    if (type === "IEND") {
      if (len !== 0 || next !== b.length) return false;
      sawIend = true;
      p = next;
      break;
    }
    p = next;
  }
  return sawIhdr && sawIdat && sawIend && p === b.length;
}

const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

// Width, height, depth, colour type, then the compression, filter and interlace methods.
function isPngHeader(b, p) {
  const [width, height] = [readU32BE(b, p), readU32BE(b, p + 4)];
  return width > 0 && width <= 0x7fffffff && height > 0 && height <= 0x7fffffff
    && Boolean(PNG_DEPTHS[b[p + 9]]?.includes(b[p + 8])) && b[p + 10] === 0 && b[p + 11] === 0 && b[p + 12] <= 1;
}

// Baseline, extended and progressive frames: the kinds ordinary viewers open.
function jpegFrame(b, p, length, marker) {
  const count = b[p + 7];
  if (!(count >= 1 && count <= 4) || length !== 8 + 3 * count) return null;
  if (b[p + 2] !== 8 && !(marker !== 0xc0 && b[p + 2] === 12)) return null;
  if (!((b[p + 3] << 8) | b[p + 4]) || !((b[p + 5] << 8) | b[p + 6])) return null;
  const ids = new Set();
  for (let i = p + 8; i < p + length; i += 3) {
    const [h, v] = [b[i + 1] >> 4, b[i + 1] & 15];
    if (ids.has(b[i]) || h < 1 || h > 4 || v < 1 || v > 4 || b[i + 2] > 3) return null;
    ids.add(b[i]);
  }
  return ids;
}

function isJpegScanHeader(b, p, length, frame) {
  const count = b[p + 2];
  if (!frame || !(count >= 1 && count <= frame.size) || length !== 6 + 2 * count) return false;
  for (let i = p + 3; i < p + 3 + 2 * count; i += 2) if (!frame.has(b[i])) return false;
  return true;
}

function isJpegSofMarker(marker) {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function isValidJpeg(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return false;
  let p = 2;
  let frame = null;
  let sawSos = false;
  while (p < b.length) {
    if (b[p] !== 0xff) return false;
    while (p < b.length && b[p] === 0xff) p++;
    if (p >= b.length) return false;
    const marker = b[p++];
    if (marker === 0xd9) {
      return sawSos && p === b.length;
    }
    if (marker === 0x00 || marker === 0xd8) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (p + 2 > b.length) return false;
    const segLen = (b[p] << 8) | b[p + 1];
    if (segLen < 2 || p + segLen > b.length) return false;
    if (isJpegSofMarker(marker)) {
      if (frame || marker > 0xc2) return false;
      frame = jpegFrame(b, p, segLen, marker);
      if (!frame) return false;
    }
    if (marker === 0xda) {
      if (!isJpegScanHeader(b, p, segLen, frame)) return false;
      sawSos = true;
      p += segLen;
      // Fill bytes and restart markers move the cursor but carry no picture, so they do not count.
      let hasData = false;
      while (p < b.length) {
        if (b[p] !== 0xff) {
          // A native search: stepping byte by byte cost about 8 ms of processing per MB.
          hasData = true;
          const marker = b.indexOf(0xff, p);
          p = marker < 0 ? b.length : marker;
          continue;
        }
        if (p + 1 >= b.length) return false;
        const next = b[p + 1];
        if (next === 0x00) {
          hasData = true;
          p += 2;
          continue;
        }
        if (next === 0xff) {
          p += 1;
          continue;
        }
        if (next >= 0xd0 && next <= 0xd7) {
          p += 2;
          continue;
        }
        break;
      }
      if (!hasData) return false;
      continue;
    }
    p += segLen;
  }
  return false;
}

// A still picture: either one frame chunk alone, or an extended header followed by one frame of the same size.
function isValidWebp(b) {
  if (b.length < 20) return false;
  if (!(b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46)) return false;
  const riffSize = readU32LE(b, 4);
  if (riffSize + 8 !== b.length) return false;
  if (!(b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)) return false;
  let p = 12;
  let canvas = null;
  let image = null;
  while (p < b.length) {
    if (p + 8 > b.length) return false;
    const type = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    const size = readU32LE(b, p + 4);
    const next = p + 8 + size + (size % 2);
    if (p + 8 + size > b.length || next > b.length) return false;
    if (type === "ANIM" || type === "ANMF") return false;
    if (type === "VP8X") {
      // Bit 1 of the flags marks an animation.
      if (p !== 12 || size !== 10 || b[p + 8] & 0x02) return false;
      canvas = { width: 1 + readU24LE(b, p + 12), height: 1 + readU24LE(b, p + 15) };
    }
    if (type === "VP8 " || type === "VP8L") {
      if (image || (!canvas && p !== 12)) return false;
      image = type === "VP8 " ? vp8Frame(b, p + 8, size) : vp8lFrame(b, p + 8, size);
      if (!image) return false;
      if (!canvas && next !== b.length) return false;
    }
    p = next;
  }
  if (!image || p !== b.length) return false;
  return !canvas || (canvas.width === image.width && canvas.height === image.height);
}

// Shown key frame: 3-byte tag, start code 9d 01 2a, 14-bit width and height, and a first partition that is not
// empty and fits in the chunk.
function vp8Frame(b, p, size) {
  if (size <= 10) return null;
  const tag = readU24LE(b, p);
  if (tag & 1 || ((tag >> 1) & 7) > 3 || !((tag >> 4) & 1)) return null;
  if (b[p + 3] !== 0x9d || b[p + 4] !== 0x01 || b[p + 5] !== 0x2a) return null;
  const width = (b[p + 6] | (b[p + 7] << 8)) & 0x3fff;
  const height = (b[p + 8] | (b[p + 9] << 8)) & 0x3fff;
  const partition = tag >>> 5;
  return width > 0 && height > 0 && partition > 0 && 10 + partition <= size ? { width, height } : null;
}

// Signature 0x2f, 14-bit width and height stored minus one, 3-bit version that must be 0.
function vp8lFrame(b, p, size) {
  if (size <= 5 || b[p] !== 0x2f || b[p + 4] >>> 5 !== 0) return null;
  const bits = readU32LE(b, p + 1);
  return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
}

export async function parseReceiptUpload(request) {
  const contentType = request?.headers?.get?.("content-type") || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
  }
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && /^\d+$/.test(declaredLength.trim()) && Number(declaredLength) > MAX_RECEIPT_REQUEST_BYTES) {
    throw new ReceiptRequestError("RECEIPT_TOO_LARGE", 413, TOO_LARGE_MESSAGE);
  }
  // With a declared length inside the limit the body is read in one native call; piece by piece costs several times more.
  const declared = /^\d+$/.test((declaredLength || "").trim()) && typeof request.arrayBuffer === "function";
  const bodyBytes = declared ? new Uint8Array(await request.arrayBuffer().catch(() => invalidRequest()))
    : await readBoundedBody(request, MAX_RECEIPT_REQUEST_BYTES);
  if (bodyBytes.byteLength > MAX_RECEIPT_REQUEST_BYTES) {
    throw new ReceiptRequestError("RECEIPT_TOO_LARGE", 413, TOO_LARGE_MESSAGE);
  }
  return parseMultipartReceipt(bodyBytes, contentType);
}

async function readBoundedBody(request, maxBytes) {
  const chunks = [];
  let total = 0;
  const push = (chunk) => {
    if (chunk === null || chunk === undefined) return;
    let bytes;
    if (chunk instanceof Uint8Array) bytes = chunk;
    else if (ArrayBuffer.isView(chunk)) bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    else if (chunk instanceof ArrayBuffer) bytes = new Uint8Array(chunk);
    else if (typeof chunk === "string") bytes = new TextEncoder().encode(chunk);
    else return;
    if (!bytes.byteLength) return;
    total += bytes.byteLength;
    if (total > maxBytes) {
      throw new ReceiptRequestError("RECEIPT_TOO_LARGE", 413, TOO_LARGE_MESSAGE);
    }
    chunks.push(bytes);
  };
  const body = request?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        push(value);
      }
    } catch (error) {
      if (error instanceof ReceiptRequestError) {
        try { await reader.cancel(); } catch {}
        throw error;
      }
      throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  } else if (body && typeof body[Symbol.asyncIterator] === "function") {
    try {
      for await (const chunk of body) push(chunk);
    } catch (error) {
      if (error instanceof ReceiptRequestError) throw error;
      throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
    }
  } else if (typeof request?.arrayBuffer === "function") {
    let buffer;
    try { buffer = await request.arrayBuffer(); } catch { throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid."); }
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) {
      throw new ReceiptRequestError("RECEIPT_TOO_LARGE", 413, TOO_LARGE_MESSAGE);
    }
    push(bytes);
  } else {
    throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function parseMultipartReceipt(bytes, contentType) {
  const boundaryMatch = /(?:^|;)\s*boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(contentType || "");
  if (!boundaryMatch) {
    throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
  }
  const boundary = boundaryMatch[1] ?? boundaryMatch[2];
  if (!boundary || !/^[0-9A-Za-z'()+_,\-./:=? ]+$/.test(boundary) || boundary.endsWith(" ")) {
    throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
  }
  const delimiter = asciiBytes(`--${boundary}`);
  const crlfDelimiter = asciiBytes(`\r\n--${boundary}`);
  if (!startsWith(bytes, 0, delimiter)) invalidRequest();
  if (bytes.length < delimiter.length + 2 || bytes[delimiter.length] !== 0x0d || bytes[delimiter.length + 1] !== 0x0a) {
    invalidRequest();
  }
  let pos = delimiter.length + 2;
  const parts = [];
  let finished = false;
  while (!finished) {
    const headerEnd = indexOfBytes(bytes, CRLF_CRLF, pos);
    if (headerEnd === -1 || headerEnd - pos > 16 * 1024) invalidRequest();
    const headerText = bytesToLatin1(bytes.subarray(pos, headerEnd));
    const headers = parsePartHeaders(headerText);
    if (parts.length >= 2) invalidRequest();
    pos = headerEnd + 4;
    const idx = indexOfBytes(bytes, crlfDelimiter, pos);
    if (idx === -1) invalidRequest();
    const after = idx + crlfDelimiter.length;
    if (after + 2 > bytes.length) invalidRequest();
    const content = bytes.subarray(pos, idx);
    parts.push({ headers, content });
    if (bytes[after] === 0x2d && bytes[after + 1] === 0x2d) {
      const trailer = after + 2;
      if (trailer === bytes.length) {
        finished = true;
      } else if (bytes[trailer] === 0x0d && bytes[trailer + 1] === 0x0a && trailer + 2 === bytes.length) {
        finished = true;
      } else {
        invalidRequest();
      }
    } else if (bytes[after] === 0x0d && bytes[after + 1] === 0x0a) {
      if (parts.length >= 2) invalidRequest();
      pos = after + 2;
    } else {
      invalidRequest();
    }
  }
  if (parts.length !== 2) invalidRequest();
  let orderId = null;
  let file = null;
  for (const part of parts) {
    const disposition = parseDisposition(part.headers["content-disposition"]);
    if (!disposition) invalidRequest();
    const name = disposition.params.name;
    const hasFilename = Object.prototype.hasOwnProperty.call(disposition.params, "filename");
    if (name === "order_id") {
      if (hasFilename || orderId !== null) invalidRequest();
      let text = "";
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(part.content);
      } catch {
        invalidRequest();
      }
      const trimmed = text.trim();
      if (!trimmed || trimmed.length > 180 || /[\u0000-\u001f\u007f]/.test(trimmed)) invalidRequest();
      orderId = trimmed;
    } else if (name === "receipt") {
      if (!hasFilename || file !== null) invalidRequest();
      const filename = disposition.params.filename;
      if (typeof filename !== "string" || !filename.trim()) invalidRequest();
      const rawMime = part.headers["content-type"] || "";
      const mimeType = rawMime.split(";")[0].trim().toLowerCase();
      file = { bytes: part.content, filename, mimeType };
    } else {
      invalidRequest();
    }
  }
  if (!orderId || !file) invalidRequest();
  if (!file.bytes || file.bytes.length === 0) {
    throw new ReceiptRequestError("RECEIPT_INVALID_FILE", 400, "Berkas bukti transfer tidak valid.");
  }
  if (file.bytes.length > MAX_RECEIPT_BYTES) {
    throw new ReceiptRequestError("RECEIPT_TOO_LARGE", 413, TOO_LARGE_MESSAGE);
  }
  if (!RECEIPT_MIME_TYPES.includes(file.mimeType)) {
    throw new ReceiptRequestError("RECEIPT_INVALID_FILE", 400, "Bukti transfer harus JPG, PNG, WebP, atau PDF.");
  }
  if (!receiptNameMatches(file.filename, file.mimeType) || !(await isValidReceipt(file.bytes, file.mimeType))) {
    throw new ReceiptRequestError("RECEIPT_INVALID_FILE", 400, "Berkas bukti transfer tidak valid.");
  }
  return { orderId, fileBytes: file.bytes, mimeType: file.mimeType, filename: file.filename };
}

function parsePartHeaders(headerText) {
  if (!headerText) invalidRequest();
  const lines = headerText.split("\r\n");
  const headers = {};
  for (const line of lines) {
    if (!line) invalidRequest();
    if (line.startsWith(" ") || line.startsWith("\t")) invalidRequest();
    const idx = line.indexOf(":");
    if (idx <= 0) invalidRequest();
    const name = line.slice(0, idx).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) invalidRequest();
    if (Object.prototype.hasOwnProperty.call(headers, name)) invalidRequest();
    if (name !== "content-disposition" && name !== "content-type") invalidRequest();
    headers[name] = line.slice(idx + 1).trim();
  }
  if (!headers["content-disposition"]) invalidRequest();
  return headers;
}

function parseDisposition(value) {
  if (typeof value !== "string" || !value) return null;
  const semi = value.indexOf(";");
  const type = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (type !== "form-data") return null;
  const params = {};
  let i = semi === -1 ? value.length : semi + 1;
  while (i < value.length) {
    while (i < value.length && (value[i] === " " || value[i] === "\t")) i++;
    if (i >= value.length) break;
    if (value[i] === ";") {
      i++;
      continue;
    }
    const eq = value.indexOf("=", i);
    if (eq === -1) return null;
    const name = value.slice(i, eq).trim().toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(name) || Object.prototype.hasOwnProperty.call(params, name)) return null;
    i = eq + 1;
    let parsed;
    if (value[i] === '"') {
      i++;
      let out = "";
      let closed = false;
      while (i < value.length) {
        const ch = value[i++];
        if (ch === "\\") {
          if (i >= value.length) return null;
          out += value[i++];
          continue;
        }
        if (ch === '"') {
          closed = true;
          break;
        }
        if (ch === "\r" || ch === "\n") return null;
        out += ch;
      }
      if (!closed) return null;
      parsed = out;
    } else {
      const start = i;
      while (i < value.length && value[i] !== ";") i++;
      parsed = value.slice(start, i).trim();
      if (!parsed) return null;
    }
    params[name] = parsed;
    while (i < value.length && (value[i] === " " || value[i] === "\t")) i++;
    if (i < value.length && value[i] !== ";") return null;
  }
  return { type, params };
}

function invalidRequest() {
  throw new ReceiptRequestError("RECEIPT_INVALID_REQUEST", 400, "Permintaan unggah tidak valid.");
}

function asciiBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0x7f;
  return out;
}

function startsWith(haystack, offset, needle) {
  if (offset + needle.length > haystack.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

function indexOfBytes(haystack, needle, from) {
  if (needle.length === 0) return from;
  // The first byte is found natively: a loop over a whole upload costs more processing than one request is given.
  for (let i = haystack.indexOf(needle[0], Math.max(0, from)); i !== -1; i = haystack.indexOf(needle[0], i + 1)) {
    if (startsWith(haystack, i, needle)) return i;
  }
  return -1;
}

function bytesToLatin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function readU32BE(b, p) {
  return ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
}

function readU24LE(b, p) {
  return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16);
}

function readU32LE(b, p) {
  return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
}

/**
 * Delete the private files of replaced receipts, whichever order they belong to. A failed delete leaves the rows
 * 'rejected', so the next upload, staff decision or payment queue view tries again. One storage call for up to 90.
 */
export async function purgeReplacedReceipts(db, bucket) {
  if (typeof bucket?.delete !== "function") return;
  const { results } = await db
    .prepare(
      "SELECT id, r2_key FROM franchise_assets WHERE status = 'rejected' AND r2_bucket = ? AND asset_type = 'document' AND substr(r2_key, 1, 17) = 'premium-receipts/' LIMIT 90",
    )
    .bind(RECEIPT_BUCKET)
    .all();
  if (!results?.length) return;
  await bucket.delete(results.map((row) => row.r2_key));
  await db
    .prepare(
      `UPDATE franchise_assets SET status = 'deleted', updated_at = CURRENT_TIMESTAMP
       WHERE status = 'rejected' AND id IN (${results.map(() => "?").join(", ")})`,
    )
    .bind(...results.map((row) => row.id))
    .run();
}
