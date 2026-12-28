// Offline synthetic RSA-2048 X.509 certificate chain, detached CMS/PKCS#7 SignedData,
// synthetic 2-page PDF 1.5 DJKI certificate, and synthetic incremental-update signed letter
// builder for tests ONLY. Uses Node built-in `node:crypto` — ZERO imports of retired
// handwritten runtime verifiers. NEVER uses real applicant data or network access.

import { generateKeyPairSync, createSign, createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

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

function pdfEscape(text: string): string {
  return String(text ?? "").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

export function buildSyntheticDjkiCertPdf(opts: {
  signerKey: any;
  signerCert: SyntheticKeyCert;
  extraCerts?: Uint8Array[];
  heading?: string;
  registrationNumber?: string;
  brandName?: string;
  markType?: string;
  trademarkClass?: string;
  goodsServices?: string;
  holderLines?: string[];
  addressLines?: string[];
  startDate?: string;
  endDate?: string;
  status?: string;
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
}): Uint8Array {
  const hashAlg = opts.hashAlg || "sha1";
  const subFilter = opts.subFilter || "adbe.pkcs7.detached";
  const page1Ops = [
    ...(opts.page1PrefixOps ? [opts.page1PrefixOps] : []),
    "BT", "/F1 11 Tf",
    `1 0 0 1 60 790 Tm (${pdfEscape(opts.heading ?? "KEMENTERIAN HUKUM DAN HAK ASASI MANUSIA")}) Tj`,
    "1 0 0 1 60 770 Tm (DIREKTORAT JENDERAL KEKAYAAN INTELEKTUAL) Tj",
    `1 0 0 1 40 720 Tm (Nomor Registrasi: ${pdfEscape(opts.registrationNumber ?? "IDM000123456")}) Tj`,
    `1 0 0 1 40 700 Tm (Merek: ${pdfEscape(opts.brandName ?? "Kopi Sintetis")}) Tj`,
    `1 0 0 1 40 680 Tm (Jenis Merek: ${pdfEscape(opts.markType ?? "Merek Kata")}) Tj`,
    `1 0 0 1 40 660 Tm (Status: ${pdfEscape(opts.status ?? "Terdaftar")}) Tj`,
    `1 0 0 1 40 640 Tm (Tanggal Dimulai: ${pdfEscape(opts.startDate ?? "2020-01-01")}) Tj`,
    `1 0 0 1 40 620 Tm (Tanggal Berakhir: ${pdfEscape(opts.endDate ?? "2030-01-01")}) Tj`,
    "1 0 0 1 40 530 Tm (Pemegang:) Tj",
    ...(opts.holderLines ?? ["1. Budi", "Sintetis"]).map((line, i) => `1 0 0 1 220 ${530 - i * 14} Tm (${pdfEscape(line)}) Tj`),
    ...(opts.addressLines ?? ["Jl. Rahasia Privat No. 99", "SECRET_ADDR_MARKER Jakarta"]).map((line, i) => `1 0 0 1 410 ${530 - i * 14} Tm (${pdfEscape(line)}) Tj`),
    "ET",
  ].join("\n") + "\n";

  const page2Ops = [
    "BT", "/F1 10 Tf",
    `1 0 0 1 40 760 Tm (Kelas: ${pdfEscape(opts.trademarkClass ?? "43")}) Tj`,
    `1 0 0 1 40 740 Tm (Barang/Jasa: ${pdfEscape(opts.goodsServices ?? "Jasa penyediaan makanan dan minuman, kafe dan restoran")}) Tj`,
    "ET",
  ].join("\n") + "\n";

  const p1Raw = enc.encode(page1Ops);
  const p2Raw = enc.encode(page2Ops);
  const p1Bytes = opts.compressStreams ? new Uint8Array(deflateSync(p1Raw)) : p1Raw;
  const p2Bytes = opts.compressStreams ? new Uint8Array(deflateSync(p2Raw)) : p2Raw;
  const flateAttr = opts.compressStreams ? " /Filter /FlateDecode" : "";
  const reserveHexLen = 8192;
  const dummyBr = `[0000000000 0000000000 0000000000 0000000000]`;
  const sigDict = `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} /ByteRange ${dummyBr} /Contents <${"0".repeat(reserveHexLen)}> >>`;

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let off = 0;
  const push = (s: string | Uint8Array) => { const b = typeof s === "string" ? enc.encode(s) : s; chunks.push(b); off += b.length; };
  const obj = (n: number, body: string) => { offsets[n] = off; push(`${n} 0 obj\n${body}\nendobj\n`); };

  push("%PDF-1.5\n");
  obj(1, `<< /Type /Catalog /Pages 2 0 R${opts.unsigned ? "" : " /AcroForm << /Fields [8 0 R] /SigFlags 3 >>"} >>`);
  obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R${opts.unsigned ? "" : " /Annots [8 0 R]"} >>`);
  obj(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>");
  obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  offsets[6] = off; push(`6 0 obj\n<< /Length ${p1Bytes.length}${flateAttr} >>\nstream\n`); push(p1Bytes); push("\nendstream\nendobj\n");
  offsets[7] = off; push(`7 0 obj\n<< /Length ${p2Bytes.length}${flateAttr} >>\nstream\n`); push(p2Bytes); push("\nendstream\nendobj\n");
  if (!opts.unsigned) {
    obj(8, `<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /V 9 0 R /Rect [0 0 0 0] /P 3 0 R >>`);
    obj(9, sigDict);
  }
  const objCount = opts.unsigned ? 8 : 10;
  const xrefOff = off;
  let xref = `xref\n0 ${objCount}\n0000000000 65535 f \n`;
  for (let i = 1; i < objCount; i += 1) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objCount} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
  push(xref);

  let pdf = concatBytes(...chunks);
  if (opts.unsigned) return opts.appendedBytes ? concatBytes(pdf, opts.appendedBytes) : pdf;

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
  return pdf;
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
