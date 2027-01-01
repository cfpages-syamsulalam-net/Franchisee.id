// Offline synthetic RSA-2048 X.509 certificate chain, detached CMS/PKCS#7 SignedData,
// synthetic 2-page PDF 1.5 DJKI certificate, and synthetic incremental-update signed letter
// builder for tests ONLY. Uses Node built-in `node:crypto` — ZERO imports of retired
// handwritten runtime verifiers. NEVER uses real applicant data or network access.

import { generateKeyPairSync, createSign, createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { buildSyntheticTrueType } from "./brand-proof-font";

export const OID = {
  DATA: "1.2.840.113549.1.7.1",
  SIGNED_DATA: "1.2.840.113549.1.7.2",
  CONTENT_TYPE: "1.2.840.113549.1.9.3",
  MESSAGE_DIGEST: "1.2.840.113549.1.9.4",
  SIGNING_TIME: "1.2.840.113549.1.9.5",
  SHA1: "1.3.14.3.2.26",
  SHA256: "2.16.840.1.101.3.4.2.1",
  SHA1_WITH_RSA: "1.2.840.113549.1.1.5",
  SHA256_WITH_RSA: "1.2.840.113549.1.1.11",
  COMMON_NAME: "2.5.4.3",
  ORGANIZATION: "2.5.4.10",
  COUNTRY: "2.5.4.6",
  BASIC_CONSTRAINTS: "2.5.29.19",
  KEY_USAGE: "2.5.29.15",
  SUBJECT_KEY_ID: "2.5.29.14",
  AUTHORITY_KEY_ID: "2.5.29.35",
  HOLDER_ID_ASSERTION: "1.3.6.1.4.1.59999.1.1",
  COMPANY_AUTH_ASSERTION: "1.3.6.1.4.1.59999.1.2",
  PROVIDER_ROLE_ASSERTION: "1.3.6.1.4.1.59999.1.3",
};

const enc = new TextEncoder();

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

export function bytesToHex(bytes: Uint8Array, colon = false): string {
  const arr = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return colon ? arr.join(":").toUpperCase() : arr.join("");
}

export function sha256Bytes(input: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(input).digest());
}

export function digestSync(alg: "sha1" | "sha256", input: Uint8Array): Uint8Array {
  return new Uint8Array(createHash(alg).update(input).digest());
}

function encodeDerLen(len: number): Uint8Array {
  if (len < 128) return new Uint8Array([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>>= 8; }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

export function derElement(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([tag]), encodeDerLen(content.length), content);
}

export function encodeOid(oid: string): Uint8Array {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    if (val === 0) { out.push(0); continue; }
    const grp: number[] = [];
    while (val > 0) { grp.unshift(val & 0x7f); val = Math.floor(val / 128); }
    for (let j = 0; j < grp.length - 1; j += 1) grp[j] |= 0x80;
    out.push(...grp);
  }
  return derElement(0x06, new Uint8Array(out));
}

function derInt(numOrBytes: number | Uint8Array): Uint8Array {
  let bytes: Uint8Array;
  if (typeof numOrBytes === "number") {
    const arr: number[] = [];
    let n = numOrBytes;
    if (n === 0) arr.push(0);
    while (n > 0) { arr.unshift(n & 0xff); n >>>= 8; }
    if (arr[0] & 0x80) arr.unshift(0);
    bytes = new Uint8Array(arr);
  } else {
    let start = 0;
    while (start < numOrBytes.length - 1 && numOrBytes[start] === 0) start += 1;
    const trimmed = numOrBytes.subarray(start);
    bytes = (trimmed[0] & 0x80) ? concatBytes(new Uint8Array([0]), trimmed) : trimmed;
  }
  return derElement(0x02, bytes);
}

function derSeq(...items: Uint8Array[]): Uint8Array { return derElement(0x30, concatBytes(...items)); }
function derSet(...items: Uint8Array[]): Uint8Array { return derElement(0x31, concatBytes(...items)); }
function derNull(): Uint8Array { return new Uint8Array([0x05, 0x00]); }
function derBool(v: boolean): Uint8Array { return new Uint8Array([0x01, 0x01, v ? 0xff : 0x00]); }
function derBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array { return derElement(0x03, concatBytes(new Uint8Array([unusedBits]), bytes)); }
function derOctetString(bytes: Uint8Array): Uint8Array { return derElement(0x04, bytes); }
function derUtf8(str: string): Uint8Array { return derElement(0x0c, enc.encode(str)); }

function derGeneralizedTime(date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, "0");
  const s = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derElement(0x18, enc.encode(s));
}

function buildName(attrs: Array<[string, string]>): Uint8Array {
  return derSeq(...attrs.map(([oid, val]) => derSet(derSeq(encodeOid(oid), derUtf8(val)))));
}

function buildExtension(oid: string, valueBytes: Uint8Array, critical = false): Uint8Array {
  const parts = [encodeOid(oid)];
  if (critical) parts.push(derBool(true));
  parts.push(derOctetString(valueBytes));
  return derSeq(...parts);
}

function buildAlgId(oid: string): Uint8Array { return derSeq(encodeOid(oid), derNull()); }

export interface SyntheticKeyCert {
  privateKey: any;
  publicKeyDer: Uint8Array;
  certDer: Uint8Array;
  fingerprintSha256: string;
  issuerDer: Uint8Array;
  serialBytes: Uint8Array;
  skiBytes: Uint8Array;
}

export function generateRsa2048KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyDer = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
  return { publicKey, privateKey, publicKeyDer };
}

export function issueSyntheticCert(opts: {
  subject: Array<[string, string]>;
  issuer: Array<[string, string]>;
  issuerPrivateKey: any;
  subjectPublicKeyDer: Uint8Array;
  serial: number;
  notBefore: Date;
  notAfter: Date;
  hashAlg?: "sha1" | "sha256";
  isCa?: boolean;
  keyUsageByte?: number;
  skiBytes?: Uint8Array;
  akiBytes?: Uint8Array;
  holderIdAssertion?: string;
  companyAuthAssertion?: string;
  providerRoleAssertion?: string;
}): SyntheticKeyCert {
  const hashAlg = opts.hashAlg || "sha256";
  const sigAlgOid = hashAlg === "sha1" ? OID.SHA1_WITH_RSA : OID.SHA256_WITH_RSA;
  const serialBytes = new Uint8Array([0x01, (opts.serial >> 8) & 0xff, opts.serial & 0xff]);
  const skiBytes = opts.skiBytes || sha256Bytes(opts.subjectPublicKeyDer).subarray(0, 12);
  const issuerDer = buildName(opts.issuer);
  const subjectDer = buildName(opts.subject);

  const exts: Uint8Array[] = [];
  exts.push(buildExtension(OID.BASIC_CONSTRAINTS, derSeq(...(opts.isCa ? [derBool(true)] : [])), true));
  if (opts.keyUsageByte !== undefined) {
    exts.push(buildExtension(OID.KEY_USAGE, derBitString(new Uint8Array([opts.keyUsageByte]), 0), true));
  }
  exts.push(buildExtension(OID.SUBJECT_KEY_ID, derOctetString(skiBytes)));
  if (opts.akiBytes) exts.push(buildExtension(OID.AUTHORITY_KEY_ID, derSeq(derElement(0x80, opts.akiBytes))));
  if (opts.holderIdAssertion) exts.push(buildExtension(OID.HOLDER_ID_ASSERTION, enc.encode(opts.holderIdAssertion)));
  if (opts.companyAuthAssertion) exts.push(buildExtension(OID.COMPANY_AUTH_ASSERTION, enc.encode(opts.companyAuthAssertion)));
  if (opts.providerRoleAssertion) exts.push(buildExtension(OID.PROVIDER_ROLE_ASSERTION, enc.encode(opts.providerRoleAssertion)));

  const tbs = derSeq(
    derElement(0xa0, derInt(2)),
    derInt(serialBytes),
    buildAlgId(sigAlgOid),
    issuerDer,
    derSeq(derGeneralizedTime(opts.notBefore), derGeneralizedTime(opts.notAfter)),
    subjectDer,
    opts.subjectPublicKeyDer,
    derElement(0xa3, derSeq(...exts)),
  );
  const signer = createSign(hashAlg === "sha1" ? "RSA-SHA1" : "RSA-SHA256");
  signer.update(tbs);
  const sig = new Uint8Array(signer.sign(opts.issuerPrivateKey));
  const certDer = derSeq(tbs, buildAlgId(sigAlgOid), derBitString(sig, 0));
  return {
    privateKey: null,
    publicKeyDer: opts.subjectPublicKeyDer,
    certDer,
    fingerprintSha256: bytesToHex(sha256Bytes(certDer), true),
    issuerDer,
    serialBytes,
    skiBytes,
  };
}

export function buildSignedX509Crl(opts: {
  issuerDer: Uint8Array;
  issuerPrivateKey: any;
  thisUpdate: Date;
  nextUpdate: Date;
  revokedSerials?: Uint8Array[];
}): Uint8Array {
  const sigAlg = buildAlgId(OID.SHA256_WITH_RSA);
  const tbsParts: Uint8Array[] = [
    derInt(1),
    sigAlg,
    opts.issuerDer,
    derGeneralizedTime(opts.thisUpdate),
    derGeneralizedTime(opts.nextUpdate),
  ];
  if (opts.revokedSerials && opts.revokedSerials.length > 0) {
    tbsParts.push(derSeq(...opts.revokedSerials.map((serial) => derSeq(derInt(serial), derGeneralizedTime(opts.thisUpdate)))));
  }
  const tbs = derSeq(...tbsParts);
  const signer = createSign("RSA-SHA256");
  signer.update(tbs);
  return derSeq(tbs, sigAlg, derBitString(new Uint8Array(signer.sign(opts.issuerPrivateKey)), 0));
}

export function buildDetachedCms(opts: {
  signedDataBytes: Uint8Array;
  signerPrivateKey: any;
  signerCert: SyntheticKeyCert;
  extraCerts?: Uint8Array[];
  hashAlg: "sha1" | "sha256";
  signingTime?: Date;
  crlDer?: Uint8Array;
  crlPlaceholder?: boolean;
  tamperDigest?: boolean;
}): Uint8Array {
  const digestOid = opts.hashAlg === "sha1" ? OID.SHA1 : OID.SHA256;
  const sigAlgOid = opts.hashAlg === "sha1" ? OID.SHA1_WITH_RSA : OID.SHA256_WITH_RSA;
  const docDigest = digestSync(opts.hashAlg, opts.signedDataBytes);
  if (opts.tamperDigest) docDigest[0] ^= 0xff;
  const attrs: Uint8Array[] = [
    derSeq(encodeOid(OID.CONTENT_TYPE), derSet(encodeOid(OID.DATA))),
    derSeq(encodeOid(OID.MESSAGE_DIGEST), derSet(derOctetString(docDigest))),
  ];
  if (opts.signingTime) attrs.push(derSeq(encodeOid(OID.SIGNING_TIME), derSet(derGeneralizedTime(opts.signingTime))));
  // DER SET OF canonical ordering (lexicographic by encoded bytes) for strict RFC 5652 / pyHanko verification
  attrs.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const signedAttrsSet = derSet(...attrs);
  const signedAttrsImplicit = derElement(0xa0, concatBytes(...attrs));
  const signer = createSign(opts.hashAlg === "sha1" ? "RSA-SHA1" : "RSA-SHA256");
  signer.update(signedAttrsSet);
  const sigBytes = new Uint8Array(signer.sign(opts.signerPrivateKey));
  const sid = derSeq(opts.signerCert.issuerDer, derInt(opts.signerCert.serialBytes));
  const signerInfo = derSeq(derInt(1), sid, buildAlgId(digestOid), signedAttrsImplicit, buildAlgId(sigAlgOid), derOctetString(sigBytes));
  const sdParts: Uint8Array[] = [
    derInt(1),
    derSet(buildAlgId(digestOid)),
    derSeq(encodeOid(OID.DATA)),
    derElement(0xa0, concatBytes(opts.signerCert.certDer, ...(opts.extraCerts || []))),
  ];
  if (opts.crlDer) sdParts.push(derElement(0xa1, opts.crlDer));
  else if (opts.crlPlaceholder) sdParts.push(derElement(0xa1, derSeq(derInt(1))));
  sdParts.push(derSet(signerInfo));
  return derSeq(encodeOid(OID.SIGNED_DATA), derElement(0xa0, derSeq(...sdParts)));
}

// ── The measured DJKI certificate layout, with made-up facts ───────────────────
// Positions, fonts and the order of the parts follow jobs/part5-letter/djki-real-runs.md (two pages, PDF 1.5,
// WinAnsi TrueType fonts, an embedded Type0 ArialUnicodeMS with ToUnicode, the word mark only as a picture).

const HELVETICA_ASCII = ("278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 "
  + "556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 "
  + "1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 "
  + "667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 "
  + "333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 "
  + "556 556 333 500 278 556 500 722 500 500 500 334 260 334 584").split(" ").map(Number);

// The Type0 font's codes are not the characters themselves: code = character - 29, as in a real subset.
const CID_SHIFT = 29;

function pdfEscape(text: string): string {
  return String(text ?? "").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

/** "2033-04-05" as the certificate prints it, "5 April 2033". An impossible day is printed as it stands. */
export function indonesianDate(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

const hex4 = (value: number) => value.toString(16).padStart(4, "0").toUpperCase();

function toUnicodeMap(broken?: "conflict" | "huge" | "missing" | "usecmap"): string {
  const range = (low: number, high: number) => `<${hex4(low - CID_SHIFT)}> <${hex4(high - CID_SHIFT)}> <${hex4(low)}>`;
  // One sequential range, one array range, one single character: the three forms a map may use.
  const listed = [..."0123456789"].map((c) => `<${hex4(c.charCodeAt(0))}>`).join(" ");
  const ranges = [range(32, 47), `<${hex4(48 - CID_SHIFT)}> <${hex4(57 - CID_SHIFT)}> [${listed}]`, range(58, 64)];
  // The letters in pairs: 34 ranges in all, as many as the real files carry. "missing" leaves out "A" and "B".
  for (let low = broken === "missing" ? 67 : 65; low < 126; low += 2) ranges.push(range(low, low + 1));
  if (broken === "conflict") ranges.push(`<${hex4(65 - CID_SHIFT)}> <${hex4(65 - CID_SHIFT)}> <005A>`);
  if (broken === "huge") ranges.push("<1000> <FFFF> <0041>", "<0100> <0FFF> <0041>", "<0062> <00FF> <0041>");
  return [
    "/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
    ...(broken === "usecmap" ? ["/Adobe-Identity-UCS usecmap"] : []),
    "/CIDSystemInfo << /Registry (TTX+0) /Ordering (T42UV) /Supplement 0 >> def", "/CMapName /TTX+0 def", "/CMapType 2 def",
    "1 begincodespacerange", "<0000> <FFFF>", "endcodespacerange",
    `${ranges.length} beginbfrange`, ...ranges, "endbfrange",
    "1 beginbfchar", "<0200> <00E9>", "endbfchar",
    "endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end",
  ].join("\n") + "\n";
}

/**
 * A stand-in for the certificate's JPEG: a real frame header with the size, a metadata segment that must not survive,
 * and the brand's text in a comment. Only the test decoder (brand-proof-offline-test.py) opens it, turning that text
 * into the first pixels, so that a test reader can "read" the picture and nothing else.
 */
export function syntheticPicture(brand: string, width = 120, height = 60): Uint8Array {
  const segment = (marker: number, body: Uint8Array) => concatBytes(
    new Uint8Array([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body);
  return concatBytes(
    new Uint8Array([0xff, 0xd8]),
    segment(0xe1, enc.encode("Exif SECRET_PICTURE_METADATA")),
    segment(0xc0, new Uint8Array([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1])),
    segment(0xfe, enc.encode(brand)),
    new Uint8Array([0xff, 0xd9]),
  );
}

// The brand each made-up certificate shows, by the digest of the file: what a test reader is expected to answer.
export const certificateBrands = new Map<string, string>();

export type CertificateOptions = {
  signerKey: any;
  signerCert: SyntheticKeyCert;
  extraCerts?: Uint8Array[];
  /** One of the three measured samples: their row positions and line counts. */
  geometry?: 1 | 2 | 3;
  /** The bytes of the two picture objects, in place of the made-up ones. */
  pictureBytes?: { page1: Uint8Array; page2: Uint8Array };
  heading?: string;
  title?: string;
  registrationNumber?: string;
  headerNumber?: string;
  footerNumber?: string;
  /** Shown only as the picture. */
  brandName?: string;
  trademarkClass?: string;
  goodsClass?: string;
  goodsServices?: string;
  /** The holder's name, one entry per printed line; numbered entries are several holders. */
  holderLines?: string[];
  holderLinesPage2?: string[];
  addressLines?: string[];
  addressLinesPage2?: string[];
  /** The test-only holder-category line; null leaves it out. */
  holderCategory?: string | null;
  /** Tanggal Penerimaan and the printed last day of protection. */
  startDate?: string;
  endDate?: string;
  receivedPage2?: string;
  filingDate?: string;
  endText?: string;
  pictureBrandPage1?: string;
  extraPicture?: 1 | 2;
  separatePictureObjects?: boolean;
  /** Extra string shown on page 2, for layout faults: [x, y, text]. */
  strayText?: [number, number, string];
  toUnicode?: "conflict" | "huge" | "missing" | "usecmap";
  cidToGid?: string;
  fontFile?: boolean;
  hashAlg?: "sha1" | "sha256";
  subFilter?: string;
  compressStreams?: boolean;
  page1PrefixOps?: string;
  unsigned?: boolean;
  appendedBytes?: Uint8Array;
  corruptByteAfterSign?: number;
  tamperDigest?: boolean;
  /** Extra bytes left out of the signed range around the /Contents token (the signature stays valid). */
  gapPadding?: { before: number; after: number };
};

type Row = { x: number; y: number; font: "F1" | "F2" | "F3" | "F4" | "F5"; size: number; text: string };

// A code of the Type0 font: its own number, not the character's.
const cidCode = (c: string) => (c === "é" ? 0x200 : c.charCodeAt(0) - CID_SHIFT);
const octal = (byte: number) => `\\${byte.toString(8).padStart(3, "0")}`;

function showRow({ x, y, font, size, text }: Row, index: number): string {
  const literal = (part: string) => `(${pdfEscape(part)})`;
  const cid = (part: string) => `<${[...part].map((c) => hex4(cidCode(c))).join("")}>`;
  // The real files write the two-byte font as literal strings; hex appears too.
  const cidLiteral = (part: string) => `(${[...part].map((c) => octal(cidCode(c) >> 8) + octal(cidCode(c) & 0xff)).join("")})`;
  const show = font !== "F4" ? literal : index % 4 === 3 ? cid : cidLiteral;
  const middle = Math.ceil(text.length / 2);
  // Plain Tj and TJ with a negative or a positive adjustment take turns, under Tm or Td, as real files mix them.
  const operator = index % 3 && text.length > 1
    ? `[${show(text.slice(0, middle))} ${index % 3 === 1 ? -8 : 6.5} ${show(text.slice(middle))}] TJ` : `${show(text)} Tj`;
  const place = index % 2 ? `${x} ${y} Td` : `1 0 0 1 ${x} ${y} Tm`;
  return `BT /${font} ${size} Tf 0 Tc 0 Tw ${place} ${operator} ET`;
}

function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    if (lines.length && lines[lines.length - 1].length + 1 + word.length <= width) lines[lines.length - 1] += ` ${word}`;
    else lines.push(word);
  }
  return lines;
}

// The three measured samples (djki-real-runs.md): the printed lines of the holder block on each page, and the baselines
// below it. A case with more lines than its sample moves the rows below them down.
const SAMPLES = {
  1: { lines: [3, 4], received: 625.7, classY: 683.6, colour: 650.6, etiket: 594.6, goods: 424.3 },
  2: { lines: [8, 8], received: 545.7, classY: 629.6, colour: 596.6, etiket: 540.6, goods: 368.3 },
  3: { lines: [10, 13], received: 513.7, classY: 562.6, colour: 491.6, etiket: 435.6, goods: 265.3 },
} as const;
// Made-up addresses with the line counts of the samples, page one and page two.
const ADDRESSES: Record<1 | 2 | 3, [string[], string[]]> = {
  1: [["Jl. Contoh 7, Kelurahan Sintetis,", "Indonesia"], ["Jl. Contoh 7,", "Kelurahan Sintetis,", "Indonesia"]],
  2: [0, 1].map(() => ["Jl. Contoh 7", "RT 01 RW 02", "Kelurahan Sintetis", "Kecamatan Contoh", "Kota Rekaan",
    "Provinsi Rekaan 12345", "Indonesia"]) as [string[], string[]],
  3: [["Jl. Contoh 7,", "Kelurahan Sintetis,", "Kecamatan Contoh,", "Kota Rekaan,", "Indonesia, 12345",
    "Alamat Surat Menyurat:", "Jalan Rekaan Raya 9,", "Provinsi Rekaan,", "Indonesia, 12345"],
  ["Jl. Contoh 7,", "Kelurahan Sintetis,", "Kecamatan", "Contoh,", "Kota Rekaan,", "Indonesia, 12345",
    "Alamat Surat Menyurat:", "Jalan Rekaan", "Raya 9,", "Provinsi", "Rekaan,", "Indonesia, 12345"]],
};

// Holder text mixed into the address (reviews 18 and 19). Each entry is the printed lines from the address mark on:
// text in front of or after a street, or on the line below it, is never cut off with the address.
const IN_FRONT = ["Ltd,", "PT Rekaan,", "qq Andi,", "dan Andi,", "Andi Rekaan,"];
export const MIXED_ADDRESS_LINES: string[][] = [
  ...IN_FRONT.flatMap((text) => ["No.", "Nomor"].map((word) => `${text} Jalan Mawar ${word} 7`)),
  "Ltd, Taman Rekaan Nomor 9", "Widodo No. 7", "No. 7", "Taman PT Rekaan No. 7", "Taman Andi dan Sari No. 7",
  "Jalan Mawar No. 7, Ltd", "Jalan Mawar Nomor 7 qq Andi", "Jl. Mawar 7, P.T. A.",
  "Jl. Mawar 7; dan Andi Rekaan", "Taman Asri No. 7 dan Andi", "RT 01 RW 02 dan Andi", "Alamat: Jl. A 7 dan Andi",
  "Jl. Mawar 7; 2. Andi Rekaan",
].map((line) => [line]).concat([
  ["Jl. Mawar 7", "dan Andi Rekaan"],
  ["Jl. Mawar 7", "Kota Rekaan, 2. Andi Rekaan"],
  ["Jl. Mawar 7,", "Kota Rekaan & Andi Rekaan"],
]).concat([
  // Review 20: a list marker, initials or a word printed on one line, and broken at each space between lines.
  ["Kota Rekaan, 2) Andi Rekaan"], ["Kota Rekaan, 2 . Andi Rekaan"], ["Kota Rekaan, 2 ) Andi Rekaan"],
  ["Kota Rekaan, 2.", "Andi Rekaan"], ["Kota Rekaan, 2)", "Andi Rekaan"],
  ["Kota Rekaan, 2", ". Andi Rekaan"], ["Kota Rekaan, 2", ") Andi Rekaan"],
  ["Kota Rekaan, 2. PT Contoh"], ["Kota Rekaan, 2.", "PT Contoh"], ["Kota Rekaan, 2)", "PT Contoh"],
  ["Kota Rekaan, 2", ". PT Contoh"],
  ["Kota Rekaan, D. A. N. Andi"], ["Kota Rekaan, D.", "A. N. Andi"], ["Kota Rekaan, D. A.", "N. Andi"],
  ["Kota Rekaan, D.", "A.", "N. Andi"],
  ["Kota Rekaan, qq Andi"], ["Kota Rekaan, PT Rekaan"],
].map((lines) => ["Jl. Mawar 7", ...lines]), [
  // Initials that start on the line of the address mark and end below it.
  ["Jl. Mawar Blok D", "A. N. Andi Rekaan"],
]);

/** A sample as the real files are: no holder-category line. */
export const measured = (geometry: 1 | 2 | 3) => ({ geometry, holderCategory: null });

/** The text of both pages and where the two pictures of the word mark go. */
function certificatePages(opts: CertificateOptions) {
  const geometry = opts.geometry ?? 1;
  const registration = opts.registrationNumber ?? "IDM000123456";
  const start = opts.startDate ?? "2023-04-05";
  const end = opts.endDate ?? "2033-04-05";
  const trademarkClass = opts.trademarkClass ?? "43";
  const holder = opts.holderLines ?? ["Budi Sintetis"];
  const sample = SAMPLES[geometry];
  const address = opts.addressLines ?? ADDRESSES[geometry][0];
  const addressTwo = opts.addressLinesPage2 ?? opts.addressLines ?? ADDRESSES[geometry][1];
  const page1: Row[] = [];
  const add = (rows: Row[], x: number, y: number, font: Row["font"], size: number, text: string) =>
    rows.push({ x, y: Math.round(y * 10) / 10, font, size, text });

  add(page1, 233.9, 812.9, "F2", 12, "REPUBLIK INDONESIA");
  add(page1, 144.6, 798.4, "F2", 12, opts.heading ?? "KEMENTERIAN HUKUM DAN HAK ASASI MANUSIA");
  add(page1, 201.7, 769.1, "F2", 20, opts.title ?? "SERTIFIKAT MEREK");
  add(page1, 58, 726.7, "F3", 11, "Menteri Hukum dan Hak Asasi Manusia atas nama Negara Republik Indonesia berdasarkan");
  add(page1, 58, 714, "F3", 11, "Undang-Undang Nomor 20 Tahun 2016 Tentang Merek, memberikan hak Merek kepada:");
  if (opts.holderCategory !== null) add(page1, 58, 698, "F3", 10, `Kategori Pemilik: ${opts.holderCategory ?? "Perorangan"}`);
  add(page1, 58, 682.7, "F3", 12, "Nama dan alamat");
  add(page1, 58, 669, "F3", 12, "Pemegang Merek");
  add(page1, 236.3, 682.7, "F3", 12, ":");
  const block = [...holder, ...address];
  block.forEach((line, i) => add(page1, 248, 681.2 - 16.1 * i, "F4", 12, line));
  const received = sample.received - 16.1 * Math.max(0, block.length - sample.lines[0]);
  const numberRow = received - 28;
  const etiket = received - 56;
  const protection = etiket - 131;
  for (const [y, label] of [[received, "Tanggal Penerimaan"], [numberRow, "Nomor Pendaftaran"], [etiket, "Etiket Merek"]] as const) {
    add(page1, 58, y, "F3", 12, label);
    add(page1, 236.3, y, "F3", 12, ":");
  }
  add(page1, 248, received, "F3", 12, indonesianDate(start));
  add(page1, 248, numberRow, "F3", 12, registration);
  add(page1, 58, protection, "F3", 11, "Perlindungan hak atas Merek tersebut diberikan untuk jangka waktu 10 (sepuluh) tahun terhitung");
  add(page1, 58, protection - 12.7, "F3", 11,
    `sejak tanggal penerimaan sampai dengan tanggal ${opts.endText ?? indonesianDate(end)}, dan jangka waktu perlindungan itu`);
  add(page1, 58, protection - 25.3, "F3", 11, "dapat diperpanjang. (Pasal 35)");
  add(page1, 259.1, protection - 97, "F3", 12, "a.n. MENTERI HUKUM DAN HAK ASASI MANUSIA");
  add(page1, 298.1, protection - 224, "F5", 12, "Pejabat Sintetis, S.H.");
  add(page1, 334.6, protection - 238, "F1", 12, "NIP: 000000000000000000");

  const page2: Row[] = [];
  for (const [x, y] of [[63, 861.5], [63, 835.5], [328, 861.5], [328, 835.5]]) add(page2, x, y, "F3", 11, "(999)");
  add(page2, 98, 861.5, "F3", 11, "MEREK INDONESIA");
  add(page2, 98, 835.5, "F3", 11, "DIREKTORAT JENDERAL");
  add(page2, 98, 818.5, "F3", 11, "KEKAYAAN INTELEKTUAL");
  add(page2, 368, 861.5, "F3", 11, opts.headerNumber ?? registration);
  add(page2, 368, 835.5, "F3", 11, "5 Mei 2024");
  const left: [number, string, string, number][] = [
    [779.6, "Nomor Permohonan", "D002023000001", 223],
    [755.6, "Tanggal Pengajuan", indonesianDate(opts.filingDate ?? "2023-03-20"), 221],
    [733.6, "Tanggal Penerimaan", indonesianDate(opts.receivedPage2 ?? start), 223],
  ];
  for (const [y, label, value, x] of left) {
    add(page2, 63, y, "F3", 10, "(999)");
    add(page2, 103, y, "F3", 10, label);
    add(page2, 212, y, "F3", 10, ":");
    add(page2, x, y, "F3", 10, value);
  }
  add(page2, 370, 779.6, "F3", 10, "Nama dan Alamat Pemilik Merek:");
  const blockTwo = [...(opts.holderLinesPage2 ?? holder), ...addressTwo];
  blockTwo.forEach((line, i) => add(page2, 370, 763.3 - 13.4 * i, "F4", 10, line));
  const down = 13.4 * Math.max(0, blockTwo.length - sample.lines[1]);
  const classY = sample.classY - down;
  add(page2, 104, classY, "F3", 10, "Kelas Barang/Jasa");
  add(page2, 211, classY, "F3", 10, ":");
  add(page2, 223, classY, "F3", 10, trademarkClass);
  add(page2, 369, classY, "F3", 10, "Nama dan Alamat Konsultan HKI:");
  // Only the third sample names a consultant, below that heading.
  if (geometry === 3) {
    add(page2, 370, classY - 17.3, "F4", 10, "Konsultan Rekaan, S.H.");
    ["Jl. Konsultan 99,", "Gedung Rekaan Lantai 2,", "Kota Rekaan, Provinsi Rekaan,", "Indonesia, 99999."]
      .forEach((line, i) => add(page2, 370, classY - 44.3 - 13.4 * i, "F4", 10, line));
  }
  const colour = sample.colour - down;
  add(page2, 103, classY - 14, "F3", 10, "(NCL 12)");
  add(page2, 103, colour, "F3", 10, "Uraian warna");
  add(page2, 212, colour, "F3", 10, ":");
  add(page2, 103, colour - 15, "F3", 10, "merah dan putih");
  const etiketTwo = sample.etiket - down;
  add(page2, 370, etiketTwo, "F3", 10, "Contoh Etiket:");
  const goods = sample.goods - down;
  add(page2, 103, goods, "F4", 10, "Uraian Barang/Jasa");
  add(page2, 103, goods - 24.9, "F3", 10, `Kelas ${opts.goodsClass ?? trademarkClass} :`);
  const described = opts.goodsServices ?? "kafe dan restoran";
  const wrapped = wrapWords(`=== ${described} ===`, geometry === 3 ? 30 : 90);
  wrapped.forEach((line, i) => add(page2, 103, goods - 36.4 - 11.5 * i, "F3", 10, line));
  add(page2, 463.8, 32.5, "F3", 11, opts.footerNumber ?? registration);
  add(page2, 294.9, 32.5, "F3", 11, "[ 9 ]");
  if (opts.strayText) add(page2, opts.strayText[0], opts.strayText[1], "F3", 10, opts.strayText[2]);

  // Pictures: [x, y, width, height]. Page one's sits under "Etiket Merek", page two's under "Contoh Etiket". Page one
  // also carries three decorations outside every measured region, so that it draws six pictures and page two two.
  const picture1: number[] = [248, etiket - 70, 120, 60];
  const picture2: number[] = [370, etiketTwo - 70, 120, 60];
  const decorations = [[40, 870, 30, 30], [420, protection - 210, 50, 40], [40, 40, 40, 40]];
  return { page1, page2, picture1, picture2, decorations };
}

// Printable ASCII and é, at the glyph numbers `cidCode` writes (the CID font maps a CID to the same glyph number).
let cidFont: Uint8Array | null = null;
function syntheticCidFont() {
  cidFont ??= buildSyntheticTrueType([
    ...Array.from({ length: 95 }, (_, i) => ({ gid: 32 + i - CID_SHIFT, char: String.fromCharCode(32 + i), width: Number(HELVETICA_ASCII[i]) })),
    { gid: cidCode("é"), char: "é", width: 556 },
  ], { padTo: 425 * 1024 });
  return cidFont;
}

export function buildSyntheticDjkiCertPdf(opts: CertificateOptions): Uint8Array {
  const hashAlg = opts.hashAlg || "sha1";
  const subFilter = opts.subFilter || "adbe.pkcs7.detached";
  const { page1, page2, picture1, picture2, decorations } = certificatePages(opts);
  const draw = (name: string, [x, y, w, h]: number[]) => `q ${w} 0 0 ${h} ${x} ${y} cm /${name} Do Q`;
  // A border picture behind everything and an emblem above the title, as real certificates carry several pictures.
  const content = (rows: Row[], pictures: string[], emblems: number[][] = []) => [
    "q 612 0 0 936 0 0 cm /Bg Do Q", "0 g 0.5 w [3 2] 0 d 1 J 40 850 m 40 860 l S", ...emblems.map((place) => draw("Emb", place)),
    ...rows.map(showRow), ...pictures,
  ].join("\n") + "\n";
  const extra = (page: 1 | 2, [x, y]: number[]) => (opts.extraPicture === page ? [draw("Emb", [x + 125, y, 40, 40])] : []);
  const page1Ops = (opts.page1PrefixOps ? `${opts.page1PrefixOps}\n` : "")
    + content(page1, [draw("Etk", picture1), ...extra(1, picture1)], [[280, 840, 50, 40], ...decorations]);
  const page2Ops = content(page2, [draw("Etk2", picture2), ...extra(2, picture2)]);

  const reserveHexLen = 8192;
  const dummyBr = `[0000000000 0000000000 0000000000 0000000000]`;
  const sigDict = `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} /ByteRange ${dummyBr} /Contents <${"0".repeat(reserveHexLen)}> >>`;

  const brand = opts.brandName ?? "Kopi Sintetis";
  const widths = HELVETICA_ASCII.join(" ");
  const simple = (base: string) => `<< /Type /Font /Subtype /TrueType /BaseFont /${base} /Encoding /WinAnsiEncoding `
    + `/FirstChar 32 /LastChar 126 /Widths [${widths}] >>`;
  const cidWidths = `[${32 - CID_SHIFT} [${HELVETICA_ASCII.slice(0, 16).join(" ")}] ${48 - CID_SHIFT} ${57 - CID_SHIFT} 556 `
    + `${58 - CID_SHIFT} [${HELVETICA_ASCII.slice(26).join(" ")}] 512 [556]]`;

  // Objects by number: 1 catalog, 2 pages, 3-4 the pages, 5-6 their contents, 7 signature, 8 widget, then the rest.
  const objects: (string | { dict: string; data: Uint8Array })[] = [];
  const stream = (dict: string, data: Uint8Array | string, compress = false) => {
    const raw = typeof data === "string" ? enc.encode(data) : data;
    return compress ? { dict: `${dict} /Filter /FlateDecode`, data: new Uint8Array(deflateSync(raw)) } : { dict, data: raw };
  };
  const image = (jpeg: Uint8Array) => stream(
    "/Type /XObject /Subtype /Image /Width 120 /Height 60 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
    jpeg);
  const fonts = "/Font << /F1 9 0 R /F2 10 0 R /F3 11 0 R /F4 12 0 R /F5 13 0 R >>";
  const differs = opts.pictureBrandPage1 !== undefined || opts.separatePictureObjects || opts.pictureBytes !== undefined;
  const resources = (etiketObject: string) => `<< ${fonts} /XObject << /Bg 18 0 R /Emb 19 0 R ${etiketObject} >> >>`;
  const annots = opts.unsigned ? "" : " /Annots [8 0 R]";
  objects[1] = `<< /Type /Catalog /Pages 2 0 R${opts.unsigned ? "" : " /AcroForm << /Fields [8 0 R] /SigFlags 3 >>"} >>`;
  objects[2] = "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>";
  objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 936] /Resources ${resources("/Etk 20 0 R")} /Contents 5 0 R${annots} >>`;
  objects[4] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 936] /Resources ${resources(`/Etk2 ${differs ? 21 : 20} 0 R`)} /Contents 6 0 R >>`;
  objects[5] = stream("", page1Ops, opts.compressStreams);
  objects[6] = stream("", page2Ops, opts.compressStreams);
  objects[7] = opts.unsigned ? "<< >>" : sigDict;
  objects[8] = opts.unsigned ? "<< >>" : "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /V 7 0 R /Rect [0 0 0 0] /P 3 0 R >>";
  objects[9] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[10] = simple("BookAntiqua-Bold");
  objects[11] = simple("ArialMT");
  objects[12] = "<< /Type /Font /Subtype /Type0 /BaseFont /ArialUnicodeMS /Encoding /Identity-H /DescendantFonts [14 0 R] /ToUnicode 16 0 R >>";
  objects[13] = simple("Arial-BoldMT");
  objects[14] = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ArialUnicodeMS /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> "
    + `/CIDToGIDMap ${opts.cidToGid ?? "/Identity"} /DW 1000 /W ${cidWidths} /FontDescriptor 15 0 R >>`;
  objects[15] = "<< /Type /FontDescriptor /FontName /ArialUnicodeMS /Flags 4 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 "
    + `/CapHeight 700 /StemV 80${opts.fontFile === false ? "" : " /FontFile2 17 0 R"} >>`;
  objects[16] = stream("", toUnicodeMap(opts.toUnicode), true);
  // A usable TrueType program with the CID font's own glyph IDs and widths, padded to the size the real files embed
  // (about 425 KB decoded) so that the reading budget is still measured at that size.
  objects[17] = stream("", syntheticCidFont(), true);
  objects[18] = stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", new Uint8Array([0xff]), true);
  objects[19] = stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", new Uint8Array([0]), true);
  objects[20] = opts.pictureBytes ? image(opts.pictureBytes.page1) : image(syntheticPicture(opts.pictureBrandPage1 ?? brand));
  if (differs) objects[21] = image(opts.pictureBytes ? opts.pictureBytes.page2 : syntheticPicture(brand));

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let off = 0;
  const push = (s: string | Uint8Array) => { const b = typeof s === "string" ? enc.encode(s) : s; chunks.push(b); off += b.length; };
  push("%PDF-1.5\n");
  for (let n = 1; n < objects.length; n += 1) {
    const object = objects[n];
    offsets[n] = off;
    if (typeof object === "string") push(`${n} 0 obj\n${object}\nendobj\n`);
    else {
      push(`${n} 0 obj\n<< ${object.dict} /Length ${object.data.length} >>\nstream\n`);
      push(object.data);
      push("\nendstream\nendobj\n");
    }
  }
  const objCount = objects.length;
  const xrefOff = off;
  let xref = `xref\n0 ${objCount}\n0000000000 65535 f \n`;
  for (let i = 1; i < objCount; i += 1) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objCount} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
  push(xref);

  let pdf = concatBytes(...chunks);
  const finish = (bytes: Uint8Array) => {
    certificateBrands.set(createHash("sha256").update(bytes).digest("hex"), brand);
    return bytes;
  };
  if (opts.unsigned) return finish(opts.appendedBytes ? concatBytes(pdf, opts.appendedBytes) : pdf);

  const text = new TextDecoder("latin1").decode(pdf);
  const cIdx = text.indexOf("/Contents <") + "/Contents <".length - 1;
  const cEnd = cIdx + 1 + reserveHexLen + 1;
  const gapStart = cIdx - (opts.gapPadding?.before ?? 0);
  const gapEnd = cEnd + (opts.gapPadding?.after ?? 0);
  const brStr = `[${String(0).padStart(10, "0")} ${String(gapStart).padStart(10, "0")} ${String(gapEnd).padStart(10, "0")} ${String(pdf.length - gapEnd).padStart(10, "0")}]`;
  pdf.set(enc.encode(brStr), text.indexOf(dummyBr));

  const signedData = concatBytes(pdf.subarray(0, gapStart), pdf.subarray(gapEnd));
  const cms = buildDetachedCms({
    signedDataBytes: signedData,
    signerPrivateKey: opts.signerKey,
    signerCert: opts.signerCert,
    extraCerts: opts.extraCerts,
    hashAlg,
    signingTime: new Date("2023-03-15T10:00:00Z"),
    tamperDigest: opts.tamperDigest,
  });
  const cmsHex = bytesToHex(cms);
  if (cmsHex.length > reserveHexLen) throw new Error(`CMS too large (${cmsHex.length})`);
  pdf.set(enc.encode(cmsHex.padEnd(reserveHexLen, "0")), cIdx + 1);
  if (opts.corruptByteAfterSign !== undefined) pdf[opts.corruptByteAfterSign] ^= 0x01;
  if (opts.appendedBytes) pdf = concatBytes(pdf, opts.appendedBytes);
  return finish(pdf);
}

export function signAuthorizationLetterIncremental(
  basePdfBytes: Uint8Array,
  opts: {
    signerKey: any;
    signerCert: SyntheticKeyCert;
    extraCerts?: Uint8Array[];
    hashAlg?: "sha1" | "sha256";
    crlDer?: Uint8Array;
    crlPlaceholder?: boolean;
    subFilter?: string;
    injectOverlayStream?: boolean;
    injectResourcesChange?: boolean;
    injectWidgetAp?: boolean;
  },
): Uint8Array {
  const hashAlg = opts.hashAlg || "sha256";
  const subFilter = opts.subFilter || "ETSI.CAdES.detached";
  const baseText = new TextDecoder("latin1").decode(basePdfBytes);
  const startXrefMatch = /startxref\s+(\d+)/g;
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = startXrefMatch.exec(baseText)) !== null) lastMatch = m;
  const prevXref = lastMatch ? Number(lastMatch[1]) : 0;
  const rootMatch = /\/Root\s+(\d+)\s+0\s+R/.exec(baseText);
  const rootNum = rootMatch ? Number(rootMatch[1]) : 1;
  const sizeMatch = /\/Size\s+(\d+)/g;
  let lastSize = 10;
  let sm: RegExpExecArray | null;
  while ((sm = sizeMatch.exec(baseText)) !== null) lastSize = Number(sm[1]);

  // Locate first /Page object number from base PDF cleanly
  const pageMatch = /(\d+)\s+0\s+obj[\s\S]{0,400}?\/Type\s*\/Page(?!s)\b/.exec(baseText);
  const pageNum = pageMatch ? Number(pageMatch[1]) : 3;
  const pagesRefMatch = /\/Pages\s+(\d+)\s+0\s+R/.exec(baseText);
  const pagesNum = pagesRefMatch ? Number(pagesRefMatch[1]) : 2;

  const widgetNum = lastSize;
  const sigNum = lastSize + 1;
  const ovNum = lastSize + 2;
  const reserveHexLen = 8192;
  const dummyBr = `[0000000000 0000000000 0000000000 0000000000]`;
  const sigDict = `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} /ByteRange ${dummyBr} /Contents <${"0".repeat(reserveHexLen)}> >>`;

  const chunks: Uint8Array[] = [basePdfBytes];
  let off = basePdfBytes.length;
  const offsets = new Map<number, number>();
  const push = (s: string | Uint8Array) => { const b = typeof s === "string" ? enc.encode(s) : s; chunks.push(b); off += b.length; };
  const obj = (n: number, body: string) => { offsets.set(n, off); push(`${n} 0 obj\n${body}\nendobj\n`); };

  const widgetAp = opts.injectWidgetAp ? ` /AP << /N ${ovNum} 0 R >>` : "";
  obj(rootNum, `<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm << /Fields [${widgetNum} 0 R] /SigFlags 3 >> >>`);
  obj(widgetNum, `<< /Type /Annot /Subtype /Widget /FT /Sig /T (AuthSig1) /V ${sigNum} 0 R /Rect [40 20 220 60] /P ${pageNum} 0 R${widgetAp} >>`);
  obj(sigNum, sigDict);
  if (opts.injectResourcesChange) {
    const basePageMatch = new RegExp(`${pageNum}\\s+0\\s+obj\\s*([\\s\\S]*?)\\s*endobj`).exec(baseText);
    const contentsMatch = basePageMatch ? /\/Contents\s+(\d+)\s+0\s+R/.exec(basePageMatch[1]) : null;
    const contentsRef = contentsMatch ? `${contentsMatch[1]} 0 R` : "4 0 R";
    obj(pageNum, `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Courier >> >> >> /Contents ${contentsRef} /Annots [${widgetNum} 0 R] >>`);
  }
  if (opts.injectOverlayStream) {
    const ov = enc.encode("BT /F1 12 Tf 1 0 0 1 40 700 Tm (ALTERED) Tj ET\n");
    offsets.set(ovNum, off);
    push(`${ovNum} 0 obj\n<< /Type /XObject /Subtype /Form /Length ${ov.length} >>\nstream\n`);
    push(ov);
    push("\nendstream\nendobj\n");
  }

  const xrefOff = off;
  const size = opts.injectOverlayStream ? ovNum + 1 : sigNum + 1;
  let xref = `xref\n${rootNum} 1\n${String(offsets.get(rootNum)!).padStart(10, "0")} 00000 n \n`;
  if (opts.injectResourcesChange) {
    xref += `${pageNum} 1\n${String(offsets.get(pageNum)!).padStart(10, "0")} 00000 n \n`;
  }
  xref += `${widgetNum} ${opts.injectOverlayStream ? 3 : 2}\n`;
  xref += `${String(offsets.get(widgetNum)!).padStart(10, "0")} 00000 n \n`;
  xref += `${String(offsets.get(sigNum)!).padStart(10, "0")} 00000 n \n`;
  if (opts.injectOverlayStream) xref += `${String(offsets.get(ovNum)!).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${size} /Root ${rootNum} 0 R /Prev ${prevXref} >>\nstartxref\n${xrefOff}\n%%EOF\n`;
  push(xref);

  const combined = concatBytes(...chunks);
  const text = new TextDecoder("latin1").decode(combined);
  const cIdx = text.lastIndexOf("/Contents <") + "/Contents <".length - 1;
  const cEnd = cIdx + 1 + reserveHexLen + 1;
  const brStr = `[${String(0).padStart(10, "0")} ${String(cIdx).padStart(10, "0")} ${String(cEnd).padStart(10, "0")} ${String(combined.length - cEnd).padStart(10, "0")}]`;
  combined.set(enc.encode(brStr), text.lastIndexOf(dummyBr));

  const signedData = concatBytes(combined.subarray(0, cIdx), combined.subarray(cEnd));
  const cms = buildDetachedCms({
    signedDataBytes: signedData,
    signerPrivateKey: opts.signerKey,
    signerCert: opts.signerCert,
    extraCerts: opts.extraCerts,
    hashAlg,
    signingTime: new Date("2026-12-27T04:00:00Z"),
    crlDer: opts.crlDer,
    crlPlaceholder: opts.crlPlaceholder,
  });
  const cmsHex = bytesToHex(cms);
  if (cmsHex.length > reserveHexLen) throw new Error(`CMS too large (${cmsHex.length})`);
  combined.set(enc.encode(cmsHex.padEnd(reserveHexLen, "0")), cIdx + 1);
  return combined;
}
