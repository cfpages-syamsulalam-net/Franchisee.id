// The measured DJKI reader, from a made-up signed certificate to the worker's answer: isolated reading, the two
// readers (local doubles, given only the picture), isolated letter; and the server's handling of a reader that is busy.
// No network, no real certificate, no real person.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { PY_BIN, hexSha } from "./brand-proof-harness";
import { tableChecksum } from "./brand-proof-font";
import { buildSyntheticDjkiCertPdf, generateRsa2048KeyPair, issueSyntheticCert, MIXED_ADDRESS_LINES, measured, OID, type CertificateOptions } from "./brand-proof-fixtures";
import { makeWorld, stateOf, toCertificateLease, toLetterLease, atNextRun, APP_DIR } from "./check-brand-proof-round6";

const caKey = generateRsa2048KeyPair();
const leafKey = generateRsa2048KeyPair();
const leaf = issueSyntheticCert({
  subject: [[OID.COMMON_NAME, "e Administrasi Permohonan Kl"]],
  issuer: [[OID.COMMON_NAME, "OSD LU Kelas 2"], [OID.COUNTRY, "ID"]],
  issuerPrivateKey: caKey.privateKey, subjectPublicKeyDer: leafKey.publicKeyDer, serial: 0x01,
  notBefore: new Date("2019-09-17T00:00:00Z"), notAfter: new Date("2035-09-16T23:59:59Z"), hashAlg: "sha1", keyUsageByte: 0x80,
});
const PIN = leaf.fingerprintSha256.replace(/:/g, "").toLowerCase();
const LISTING = { brand_name: "Kopi Sintetis", category: "Makanan & Minuman", subcategory: "Kafe" };
const CLAIMED = { registration_number: "IDM000123456", trademark_class: "43" };
const PROMPT = "Copy every piece of text in this picture exactly as written, letter for letter, without correcting spelling. "
  + "Reply with the text only. If there is no text, reply NONE.";

type Answer = "read" | "fail" | "length" | "big" | "garbage" | "error_field" | "two_choices" | "duplicate_key"
  | "failure" | "refusal" | "tool" | "empty" | "shape" | { say: string };
type Case = {
  name: string; cert?: Partial<CertificateOptions>;
  listing?: Record<string, unknown>; claimed?: Record<string, unknown>;
  answers?: [Answer, Answer]; configured?: boolean | "one"; decoder?: boolean; loseUpload?: boolean;
  /** The stored policy of the check, and what the server states about it besides. */
  policy?: "v1" | "v2"; stated?: Record<string, unknown>;
  /** Members changed on the letter's template only. */
  template?: Record<string, unknown>;
  outcome: "passed" | string; sends: number;
};

// The two version sets as the server states them.
const VERSIONS = {
  v1: { policy_version: "bp-vida-personal-name-v1", verifier_version: "pyhanko-0.38.2-v2", template_version: "bp-letter-2.0",
    wording_version: "bp-id-name-v2", field_map_version: "djki-jasper-2p-v2", receipt_version: "bp-receipt-v2" },
  v2: { policy_version: "bp-vida-personal-name-v2", verifier_version: "pyhanko-0.38.2-v3", template_version: "bp-letter-3.0",
    wording_version: "bp-id-name-v3", field_map_version: "djki-2023-2p-v1", receipt_version: "bp-receipt-v3" },
};
const numbered = ["1. Budi Sintetis, S.H., M.Kn", "2. Andi Rekaan, S.T", "3. Sari Contoh, S.E", "4. Dwi Sintetis, S.Kom, M.M", "5. Eko Rekaan, S.Kom, M.M"];
const short = ["Jl. Contoh 7", "Kota Rekaan", "Indonesia"];

// What both readers must never decide, whichever of the two sends it.
const NO_ANSWERS: Answer[] = ["error_field", "two_choices", "duplicate_key", "failure", "refusal", "tool", "empty", "shape", "length", "big", "garbage"];
const noAnswer: Case[] = NO_ANSWERS.flatMap((answer) => ([[answer, "read"], ["read", answer]] as [Answer, Answer][]).map((answers, at): Case => ({
  name: `${String(answer)} from reader ${at + 1}`, cert: measured(1), policy: "v2", answers,
  outcome: "infra:brand_reader_unavailable", sends: 2,
})));

const local = (name: string, cert: Partial<CertificateOptions>, outcome: string, policy: "v1" | "v2" = "v2"): Case =>
  ({ name, cert: { ...measured(1), ...cert }, policy, outcome, sends: 0 });

// The line where the address starts has to be an address and nothing else. Other text in front of or after it, or a
// joint or numbered holder on a later line, is never cut off with it: on either page alone or on both.
const mixed: Case[] = MIXED_ADDRESS_LINES.flatMap((lines) => {
  const inHolder = ["Budi Sintetis", ...lines];
  return ([
    ["both pages", { holderLines: inHolder }],
    ["page one only", { holderLines: inHolder, holderLinesPage2: ["Budi Sintetis"] }],
    ["page two only", { holderLines: ["Budi Sintetis"], holderLinesPage2: inHolder }],
    ["the address lines of page one", { addressLines: lines, addressLinesPage2: ["Jl. Mawar 7"] }],
    ["the address lines of page two", { addressLines: ["Jl. Mawar 7"], addressLinesPage2: lines }],
  ] as [string, Partial<CertificateOptions>][]).map(([where, cert]) =>
    local(`"${lines.join(" / ")}", ${where}`, cert, "djki_holder_ambiguous"));
});
// Addresses that still end the field, and initials that spell no excluded word.
const clean = (name: string, cert: Partial<CertificateOptions>): Case =>
  ({ name, cert: { ...measured(1), ...cert }, policy: "v2", outcome: "passed", sends: 2 });
const controls: Case[] = [
  clean("a named place with its number", { addressLines: ["Taman Rekaan Blok C Nomor 9", "Kota Rekaan", "Indonesia"] }),
  clean("an RT number", { addressLines: ["RT 01 RW 02", "Kota Rekaan", "Indonesia"] }),
  clean("an address field", { addressLines: ["Alamat: Rumah Rekaan", "Indonesia"] }),
  clean("initials in the street name", { addressLines: ["Jalan H.O.S. Rekaan No. 7", "Indonesia"] }),
  clean("ordinary initials", { holderLines: ["M. A. Budi Sintetis"] }),
  clean("a short street address", { addressLines: ["Jl. Mawar 7"] }),
  clean("a city and the country on their own lines", { addressLines: ["Jl. Mawar 7", "Kota Rekaan", "Indonesia"] }),
  clean("an attached suffix and a wrapped city named as one", {
    addressLines: ["Jl. Mawar No. 99A, Kota Denpasar,", "Indonesia"],
    addressLinesPage2: ["Jl. Mawar No. 99A,", "Kota Denpasar,", "Indonesia"],
  }),
  clean("a street with its RT and RW", { addressLines: ["Jl. Mawar No. 7, RT 01/RW 02"] }),
];

// A message about new work states the policy name and all five members exactly, for the check and for its letter.
// Anything else stops before a document is fetched or a reader is called, and is never the applicant's fault.
const MEMBERS = ["verifier_version", "template_version", "wording_version", "field_map_version", "receipt_version"] as const;
const unstated: Case[] = (["v1", "v2"] as const).flatMap((policy) => {
  const other: Record<string, unknown> = VERSIONS[policy === "v1" ? "v2" : "v1"];
  const changes: [string, Record<string, unknown>][] = [
    ["unknown name", { policy_version: "bp-vida-personal-name-v9" }],
    ["the other set's name", { policy_version: other.policy_version }],
    ...["policy_version", ...MEMBERS].flatMap((name): [string, Record<string, unknown>][] =>
      [[`${name} left out`, { [name]: undefined }], [`${name} null`, { [name]: null }], [`${name} a number`, { [name]: 2 }]]),
    ...MEMBERS.map((name): [string, Record<string, unknown>] => [`${name} of the other set`, { [name]: other[name] }]),
  ];
  return changes.flatMap(([what, change]) => (["stated", "template"] as const).map((where): Case => ({
    name: `${policy}: ${what}, ${where}`, policy, [where]: change, cert: policy === "v2" ? measured(1) : undefined,
    outcome: "infra:verifier_trust_config_invalid", sends: 0,
  })));
});

const cases: Case[] = [
  // The same facts in the three measured samples, which state no holder category; the second sample as one person.
  { name: "geometry 1", cert: measured(1), policy: "v2", outcome: "passed", sends: 2 },
  { name: "geometry 2", cert: measured(2), policy: "v2", outcome: "passed", sends: 2 },
  { name: "geometry 3", cert: measured(3), policy: "v2", outcome: "passed", sends: 2 },
  // v1 keeps asking the certificate to say the holder is a person.
  { name: "v1 with a stated person", outcome: "passed", sends: 2 },
  local("v1 without a category", {}, "djki_holder_type_unknown", "v1"),
  local("v1 without a category, third sample", measured(3), "djki_holder_type_unknown", "v1"),
  // Variations a real file may have.
  { name: "compressed pages", cert: { compressStreams: true }, outcome: "passed", sends: 2 },
  { name: "two equal picture objects", cert: { separatePictureObjects: true }, outcome: "passed", sends: 2 },
  { name: "name wraps on page two only", cert: { holderLines: ["Raden Mas Budiman Sintetis Wibisono"], holderLinesPage2: ["Raden Mas Budiman Sintetis", "Wibisono"] }, outcome: "passed", sends: 2 },
  { name: "goods over several lines", cert: { geometry: 3, goodsServices: "Jasa penyediaan makanan dan minuman, kafe dan restoran" }, outcome: "passed", sends: 2 },
  { name: "reading differs only in case and line break", answers: [{ say: "KOPI\nSINTETIS" }, { say: "kopi  sintetis " }], outcome: "passed", sends: 2 },
  { name: "a lost upload reply", cert: measured(1), policy: "v2", loseUpload: true, outcome: "passed", sends: 2 },

  // The readers: both must read exactly the listing's brand.
  { name: "extra word", answers: ["read", { say: "Kopi Sintetis Plus" }], outcome: "brand_name_mismatch", sends: 2 },
  { name: "the picture itself says more", cert: { brandName: "Kopi Sintetis Plus" }, outcome: "brand_name_mismatch", sends: 2 },
  { name: "disagreement", answers: ["read", { say: "Kopi Sintetik" }], outcome: "brand_name_mismatch", sends: 2 },
  { name: "no text", answers: [{ say: "NONE" }, { say: "NONE" }], outcome: "brand_name_mismatch", sends: 2 },
  { name: "one busy, the other disagrees", answers: ["fail", { say: "Kopi Lain" }], outcome: "brand_name_mismatch", sends: 2 },
  { name: "one disagrees, the other busy", answers: [{ say: "Kopi Lain" }, "fail"], outcome: "brand_name_mismatch", sends: 2 },
  { name: "one unusable, the other disagrees", answers: ["error_field", { say: "Kopi Lain" }], outcome: "brand_name_mismatch", sends: 2 },
  { name: "first reader busy", answers: ["fail", "read"], outcome: "infra:brand_reader_unavailable", sends: 2 },
  { name: "second reader busy", answers: ["read", "fail"], outcome: "infra:brand_reader_unavailable", sends: 2 },
  ...noAnswer,
  { name: "readers not configured", configured: false, outcome: "infra:brand_reader_unavailable", sends: 0 },
  { name: "only one reader configured", configured: "one", outcome: "infra:brand_reader_unavailable", sends: 0 },
  { name: "no qualified picture decoder", decoder: false, outcome: "infra:verifier_trust_config_invalid", sends: 0 },
  { name: "mixed versions", stated: { wording_version: "bp-id-name-v3" }, outcome: "infra:verifier_trust_config_invalid", sends: 0 },
  { name: "unknown verifier version", policy: "v2", cert: measured(1), stated: { verifier_version: "pyhanko-0.38.2-v9" }, outcome: "infra:verifier_trust_config_invalid", sends: 0 },

  // The whole field up to the address is the holder: nothing below the first line may be dropped.
  local("suffix below", { holderLines: ["Budi Sintetis", "Ltd"] }, "djki_organization_holder"),
  local("two people", { holderLines: ["Budi Sintetis", "Andi Rekaan"] }, "djki_holder_ambiguous"),
  local("different next line", { holderLines: ["Budi Sintetis", "Widodo"], holderLinesPage2: ["Budi Sintetis", "Hartono"] }, "djki_holder_ambiguous"),
  // The same with the pages the other way round, or with the fault on one page only.
  local("different next line, pages reversed", { holderLines: ["Budi Sintetis", "Hartono"], holderLinesPage2: ["Budi Sintetis", "Widodo"] }, "djki_holder_ambiguous"),
  local("suffix below on page two only", { holderLinesPage2: ["Budi Sintetis", "Ltd"] }, "djki_organization_holder"),
  local("suffix below on page one only", { holderLines: ["Budi Sintetis", "Ltd"], holderLinesPage2: ["Budi Sintetis"] }, "djki_organization_holder"),
  local("second person on page two only", { holderLinesPage2: ["Budi Sintetis", "Andi Rekaan"] }, "djki_holder_ambiguous"),
  local("second person on page one only", { holderLines: ["Budi Sintetis", "Andi Rekaan"], holderLinesPage2: ["Budi Sintetis"] }, "djki_holder_ambiguous"),
  local("split P.T.", { holderLines: ["Budi Sintetis", "P.T."] }, "djki_organization_holder"),
  local("split P T", { holderLines: ["Budi Sintetis P", "T"] }, "djki_organization_holder"),
  local("split C.V.", { holderLines: ["C.V.", "Budi Sintetis"] }, "djki_organization_holder"),
  local("spaced L t d", { holderLines: ["Budi Sintetis", "L t d"] }, "djki_organization_holder"),
  local("suffix below, stated a person", { holderCategory: "Perorangan", holderLines: ["Budi Sintetis", "Ltd"] }, "djki_holder_ambiguous", "v1"),
  local("representative on the second line", { holderLines: ["Budi Sintetis", "qq Andi"] }, "djki_holder_ambiguous"),
  // Initials beside another initial still spell the company form.
  local("company before an initial", { holderLines: ["P.T. A. Sintetis"] }, "djki_organization_holder"),
  local("company after an initial", { holderLines: ["Budi A. P T"] }, "djki_organization_holder"),
  local("company initials over two lines", { holderLines: ["Budi A. P", "T"] }, "djki_organization_holder"),
  local("no address boundary", { addressLines: ["Kota Rekaan", "Indonesia"] }, "djki_holder_ambiguous"),
  local("ambiguous address", { addressLines: ["Komplek Rekaan Blok C", ...short] }, "djki_holder_ambiguous"),
  local("no boundary on page two", { addressLinesPage2: ["Kota Rekaan", "Indonesia"] }, "djki_holder_ambiguous"),
  local("nothing above the address", { holderLines: [] }, "djki_holder_ambiguous"),
  // A number that begins a printed line keeps its own reason, below the address too.
  local("a numbered line below the address", { addressLines: ["Jl. Mawar 7", "Kota Rekaan,", "2. Andi Rekaan"] }, "djki_multiple_holders"),
  // The shape of the first masked sample, a number with a separate suffix and a city that wraps differently on each
  // page. A suffix apart from its number is not read, with or without "Kota": the conservative outcome, on purpose.
  ...["", "Kota "].map((kota) => local(`a separate suffix and a wrapped ${kota}city`, {
    addressLines: [`Jl. Mawar No. 99 A, ${kota}Denpasar,`, "Indonesia"],
    addressLinesPage2: ["Jl. Mawar No. 99 A,", `${kota}Denpasar,`, "Indonesia"],
  }, "djki_holder_ambiguous")),
  local("the second sample's numbered group", { ...measured(2), holderLines: numbered, addressLines: short }, "djki_multiple_holders"),

  // Everything local is refused before anything is sent.
  { name: "several holders", cert: { holderLines: ["1. Budi", "2. Andi"] }, outcome: "djki_multiple_holders", sends: 0 },
  { name: "company", cert: { holderLines: ["PT Kopi Sintetis"], holderCategory: null }, outcome: "djki_organization_holder", sends: 0 },
  { name: "company name stated as a person", cert: { holderLines: ["PT Kopi Sintetis"] }, outcome: "djki_holder_ambiguous", sends: 0 },
  { name: "organisation category", cert: { holderCategory: "Badan Hukum" }, outcome: "djki_organization_holder", sends: 0 },
  { name: "another category", cert: { holderCategory: "Lainnya" }, outcome: "djki_holder_type_unknown", sends: 0 },
  { name: "pages name different people", cert: { holderLinesPage2: ["Konsultan Rekaan"] }, outcome: "djki_holder_ambiguous", sends: 0 },
  { name: "text across the gutter", cert: { strayText: [310, 800, "menyeberang"] }, outcome: "djki_holder_ambiguous", sends: 0 },
  { name: "conflicting map", cert: { toUnicode: "conflict" }, outcome: "pdf_unsupported_font", sends: 0 },
  { name: "oversized map", cert: { toUnicode: "huge" }, outcome: "pdf_unsupported_font", sends: 0 },
  { name: "used code missing", cert: { toUnicode: "missing" }, outcome: "pdf_unsupported_font", sends: 0 },
  { name: "inherited map", cert: { toUnicode: "usecmap" }, outcome: "pdf_unsupported_font", sends: 0 },
  { name: "glyph map not identity", cert: { cidToGid: "/Custom" }, outcome: "pdf_unsupported_font", sends: 0 },
  { name: "font not embedded", cert: { fontFile: false }, outcome: "pdf_unsupported_font", sends: 0 },
  { name: "received dates differ", cert: { receivedPage2: "2023-04-06" }, outcome: "djki_invalid_dates", sends: 0 },
  { name: "end before start", cert: { endDate: "2022-01-01" }, outcome: "djki_invalid_dates", sends: 0 },
  { name: "impossible end date", cert: { endText: "31 Februari 2033" }, outcome: "djki_invalid_dates", sends: 0 },
  { name: "expired", cert: { startDate: "2015-01-05", endDate: "2025-01-05" }, outcome: "trademark_expired", sends: 0 },
  { name: "not yet active", cert: { startDate: "2027-05-03", endDate: "2037-05-03" }, outcome: "trademark_not_yet_active", sends: 0 },
  { name: "header number differs", cert: { headerNumber: "IDM000999999" }, outcome: "djki_pending_application", sends: 0 },
  { name: "footer number differs", cert: { footerNumber: "IDM000999999" }, outcome: "djki_pending_application", sends: 0 },
  { name: "application number only", cert: { registrationNumber: "D002023000001" }, outcome: "djki_pending_application", sends: 0 },
  { name: "class above the goods differs", cert: { goodsClass: "30" }, outcome: "djki_invalid_class", sends: 0 },
  { name: "class out of range", cert: { trademarkClass: "46" }, outcome: "djki_invalid_class", sends: 0 },
  { name: "another ministry", cert: { heading: "KEMENTERIAN HUKUM REPUBLIK INDONESIA" }, outcome: "djki_unknown_heading", sends: 0 },
  { name: "unknown layout", cert: { title: "PETIKAN SERTIFIKAT MEREK" }, outcome: "djki_unsupported_profile", sends: 0 },
  { name: "second picture on page one", cert: { extraPicture: 1 }, outcome: "djki_picture_ambiguous", sends: 0 },
  { name: "second picture on page two", cert: { extraPicture: 2 }, outcome: "djki_picture_ambiguous", sends: 0 },
  { name: "the two pictures differ", cert: { pictureBrandPage1: "Merek Lain" }, outcome: "djki_picture_ambiguous", sends: 0 },
  { name: "shifted off the page", cert: { page1PrefixOps: "1 0 0 1 1000 0 cm" }, outcome: "pdf_clipped_text", sends: 0 },
  { name: "invisible text", cert: { page1PrefixOps: "3 Tr" }, outcome: "pdf_hidden_text", sends: 0 },
  { name: "claimed number differs", claimed: { registration_number: "IDM000654321", trademark_class: "43" }, outcome: "claimed_registration_mismatch", sends: 0 },
  { name: "activity does not fit", listing: { ...LISTING, category: "Pendidikan & Kursus", subcategory: "Pelatihan" }, outcome: "class_activity_mismatch", sends: 0 },
  { name: "listing without a brand", listing: { ...LISTING, brand_name: "" }, outcome: "brand_name_mismatch", sends: 0 },
];

// Real baseline JPEGs with known pixels, made and opened by the image library this project already has (libjpeg behind
// astro's sharp). The production verifier has no qualified decoder yet; this shows what one must give the reader.
const sharp = createRequire(require.resolve("astro/package.json", { paths: [APP_DIR] }))("sharp");
type Mark = { left: number; top: number };
async function realPicture({ left, top }: Mark): Promise<Buffer> {
  const raw = Buffer.alloc(120 * 60 * 3, 255);
  for (let y = top; y < top + 24; y += 1) raw.fill(0, (y * 120 + left) * 3, (y * 120 + left + 40) * 3);
  return sharp(raw, { raw: { width: 120, height: 60, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer();
}
// The same image with a comment segment: other bytes, same pixels.
function withMetadata(jpeg: Buffer): Buffer {
  const text = Buffer.from("SECRET_PICTURE_METADATA");
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, text.length + 2]), text, jpeg.subarray(2)]);
}
async function realPictureCases(): Promise<{ cases: Case[]; decoded: Record<string, [number, number, string]> }> {
  const mark = await realPicture({ left: 8, top: 8 });
  const same = withMetadata(mark);
  const other = await realPicture({ left: 72, top: 24 });
  const decoded: Record<string, [number, number, string]> = {};
  for (const jpeg of [mark, same, other]) {
    const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
    decoded[hexSha(jpeg)] = [info.width, info.height, data.toString("base64")];
  }
  const pixel = (jpeg: Buffer, x: number, y: number) => Buffer.from(decoded[hexSha(jpeg)][2], "base64")[(y * 120 + x) * 3];
  assert.ok(pixel(mark, 28, 20) < 40 && pixel(mark, 100, 50) > 215, "the first picture has its mark at the left");
  assert.ok(pixel(other, 92, 36) < 40 && pixel(other, 28, 20) > 215, "the second has it elsewhere");
  assert.notDeepEqual(mark, same);
  assert.equal(decoded[hexSha(mark)][2], decoded[hexSha(same)][2]);
  const read: [Answer, Answer] = [{ say: "Kopi Sintetis" }, { say: "Kopi Sintetis" }];
  const real = (name: string, page1: Buffer, outcome: string, more: Partial<CertificateOptions> = {}): Case => ({
    name, cert: { ...measured(1), ...more, pictureBytes: { page1, page2: mark } }, policy: "v2", answers: read,
    outcome, sends: outcome === "passed" ? 2 : 0,
  });
  return {
    decoded,
    cases: [
      real("real pictures, equal pixels under other metadata", same, "passed"),
      real("real pictures, unequal", other, "djki_picture_ambiguous"),
      real("real pictures, a second possible mark", same, "djki_picture_ambiguous", { extraPicture: 1 }),
    ],
  };
}

// ── What the made-up file is, checked before the reader sees it ──
// The embedded program is a whole TrueType font whose glyph numbers and widths are the ones the PDF declares.
function checkFontProgram(pdf: string) {
  const font = objectBody(pdf, 17);
  assert.equal(font.readUInt32BE(0), 0x00010000, "a TrueType file");
  const tables = new Map<string, Buffer>();
  for (let i = 0; i < font.readUInt16BE(4); i += 1) {
    const at = 12 + 16 * i;
    const tag = font.toString("latin1", at, at + 4), offset = font.readUInt32BE(at + 8), length = font.readUInt32BE(at + 12);
    assert.ok(offset % 4 === 0 && offset + length <= font.length, `${tag} lies inside the file`);
    const table = font.subarray(offset, offset + length);
    // head holds the whole file's adjustment, written after the directory's sums were taken.
    const summed = Buffer.from(table);
    if (tag === "head") summed.writeUInt32BE(0, 8);
    assert.equal(tableChecksum(summed), font.readUInt32BE(at + 4), `${tag} checksum`);
    tables.set(tag, table);
  }
  for (const tag of ["cmap", "glyf", "head", "hhea", "hmtx", "loca", "maxp", "name", "post", "OS/2"]) assert.ok(tables.has(tag), tag);
  assert.equal(tableChecksum(font), 0xb1b0afba, "the file checksum");
  const head = tables.get("head")!, hmtx = tables.get("hmtx")!, loca = tables.get("loca")!, glyf = tables.get("glyf")!;
  assert.deepEqual([head.readUInt32BE(12), head.readUInt16BE(18), head.readInt16BE(50)], [0x5f0f3cf5, 1000, 1]);
  const glyphs = tables.get("maxp")!.readUInt16BE(4);
  assert.deepEqual([loca.length, hmtx.length, tables.get("hhea")!.readUInt16BE(34)], [4 * (glyphs + 1), 4 * glyphs, glyphs]);
  for (let gid = 0; gid < glyphs; gid += 1) {
    assert.ok(loca.readUInt32BE(4 * gid) <= loca.readUInt32BE(4 * gid + 4) && loca.readUInt32BE(4 * gid + 4) <= glyf.length, `glyph ${gid}`);
  }
  const widths = /\/DW (\d+) \/W \[(.*?)\] \/FontDescriptor/.exec(pdf)!;
  const declared = new Map<number, number>();
  const words = widths[2].match(/\[|\]|\d+/g)!;
  for (let i = 0; i < words.length;) {
    const first = Number(words[i]);
    if (words[i + 1] === "[") {
      const end = words.indexOf("]", i + 2);
      words.slice(i + 2, end).forEach((w, k) => declared.set(first + k, Number(w)));
      i = end + 1;
    } else {
      for (let cid = first; cid <= Number(words[i + 1]); cid += 1) declared.set(cid, Number(words[i + 2]));
      i += 3;
    }
  }
  assert.equal(declared.size, 96, "every character the CID font writes has a width");
  for (let gid = 0; gid < glyphs; gid += 1) assert.equal(hmtx.readUInt16BE(4 * gid), declared.get(gid) ?? Number(widths[1]), `width of glyph ${gid}`);
  // Each declared glyph but the space has a shape.
  for (const gid of declared.keys()) assert.equal(loca.readUInt32BE(4 * gid + 4) > loca.readUInt32BE(4 * gid), gid !== 3, `shape of glyph ${gid}`);
}

function objectBody(pdf: string, number: number): Buffer {
  const at = pdf.indexOf(`\n${number} 0 obj\n`);
  const start = pdf.indexOf("stream\n", at) + 7;
  const dict = pdf.slice(at, start);
  const body = Buffer.from(pdf.slice(start, start + Number(/\/Length (\d+)/.exec(dict)![1])), "latin1");
  return dict.includes("/FlateDecode") ? inflateSync(body) : body;
}
// Every shown string of a content stream with its place; the two-byte font's codes are turned back into characters.
function shownRows(content: string) {
  return content.split("\n").filter((line) => line.startsWith("BT ")).map((line) => {
    const [, font] = /^BT \/(F\d)/.exec(line)!;
    const [, x, y] = /([\d.]+) ([\d.]+) T[md] /.exec(line)!;
    const text = [...line.matchAll(/\(((?:\\.|[^\\)])*)\)|<([0-9A-F]+)>/g)].map(([, literal, hex]) => {
      if (hex !== undefined) return hex.match(/.{4}/g)!.map((code) => String.fromCharCode(parseInt(code, 16) + 29)).join("");
      if (font !== "F4") return literal.replace(/\\(.)/g, "$1");
      const bytes = [...literal.matchAll(/\\([0-7]{3})/g)].map((m) => parseInt(m[1], 8));
      return Array.from({ length: bytes.length / 2 }, (_, i) => String.fromCharCode(bytes[2 * i] * 256 + bytes[2 * i + 1] + 29)).join("");
    }).join("");
    return { font, x: Number(x), y: Number(y), text, line };
  });
}

// Runs every case through// Runs every case through the worker's own _work_lease, with the verifier in this process under the offline test
// trust, and the site, private storage and both readers as local doubles.
const DRIVER = String.raw`
import base64, hashlib, importlib.util, json, os, sys, time, urllib.error, zlib
sys.dont_write_bytecode = True
data = json.load(sys.stdin)
sys.path.insert(0, data['verifier_dir'])
spec = importlib.util.spec_from_file_location('offline', data['offline'])
offline = importlib.util.module_from_spec(spec); spec.loader.exec_module(offline)
m = offline.verifier

def picture_text(png):
    at, idat, width = 8, b'', 0
    while at < len(png):
        size = int.from_bytes(png[at:at + 4], 'big'); kind = png[at + 4:at + 8]; body = png[at + 8:at + 8 + size]
        if kind == b'IHDR': width = int.from_bytes(body[:4], 'big')
        if kind == b'IDAT': idat += body
        at += 12 + size
    rows = zlib.decompress(idat); stride = width * 3 + 1
    pixels = b''.join(rows[i + 1:i + stride] for i in range(0, len(rows), stride))
    return pixels.split(b'\x00')[0].decode('utf-8', 'replace')

out = []
for case in data['cases']:
    for name in ('BRAND_OCR_CF_ACCOUNT_ID', 'BRAND_OCR_CF_TOKEN', 'BRAND_OCR_ZAI_KEY'):
        os.environ.pop(name, None)
    if case['configured']:
        os.environ.update(BRAND_OCR_CF_ACCOUNT_ID='0' * 32, BRAND_OCR_CF_TOKEN='dummy-cloudflare-token', BRAND_OCR_ZAI_KEY='dummy-zai-key-000000')
    if case['configured'] == 'one':
        os.environ.pop('BRAND_OCR_ZAI_KEY')
    sends, submitted, uploads, children, fetches = [], [], [], [], []
    trust = {'holder_category_label': 'Kategori Pemilik', 'test_decoder': case['decoder']}
    if case['decoder'] and case.get('decoded'):
        trust['decoded_pictures'] = data['decoded']
    def verify(req, **k):
        answer = offline.run(dict(req, test_trust=trust))
        children.append({'op': req['op'], 'keys': sorted(answer)})
        return answer
    def exchange(request, timeout_s, cap):
        body = json.loads(request.data)
        url = body['messages'][0]['content'][1]['image_url']['url']
        png = base64.b64decode(url.split(',', 1)[1])
        answer = case['answers'][len(sends)]
        body['messages'][0]['content'][1]['image_url']['url'] = url.split(',', 1)[0]
        sends.append({'url': request.full_url, 'method': request.get_method(), 'cap': cap, 'body': body,
                      'headers': request.headers, 'unredirected': request.unredirected_hdrs,
                      'picture_text': picture_text(png), 'metadata': b'SECRET_PICTURE_METADATA' in png})
        if answer == 'fail': raise urllib.error.HTTPError(request.full_url, 429, 'busy', None, None)
        if answer == 'garbage': return b'<html>', {}
        said = answer['say'] if isinstance(answer, dict) else picture_text(png)
        reply = {'choices': [{'message': {'content': said}, 'finish_reason': 'length' if answer == 'length' else 'stop'}]}
        if answer == 'big': reply['pad'] = 'x' * 5000
        if answer == 'error_field': reply['error'] = {'message': 'not available'}
        if answer == 'two_choices': reply['choices'].append({'message': {'content': 'Kopi Lain'}, 'finish_reason': 'stop'})
        if answer == 'failure': reply['success'] = False
        if answer == 'refusal': reply['choices'][0]['message']['refusal'] = 'no'
        if answer == 'tool': reply['choices'][0]['message']['tool_calls'] = [{'type': 'function'}]
        if answer == 'empty': reply['choices'][0]['message']['content'] = '  '
        if answer == 'shape': reply['choices'] = {'0': reply['choices'][0]}
        raw = json.dumps(reply)
        if answer == 'duplicate_key': raw = raw.replace('"finish_reason"', '"finish_reason": "stop", "finish_reason"', 1)
        return raw.encode(), {}
    def post(url, oidc, payload, timeout_s=30):
        if payload['action'] == 'fetch_lease_input':
            return dict(case['input'], success=True)
        submitted.append(payload)
        outcome = 'awaiting_signature' if payload['ok'] else 'unverified'
        return {'success': True, 'proof_id': 'p', 'operation_id': 'op', 'stage': 'certificate_check', 'outcome': outcome, 'replayed': False}
    def upload(url, oidc, proof_id, token, pdf, receipt, timeout_s=30, prepared=None):
        uploads.append(hashlib.sha256(pdf).hexdigest() + receipt)
        if case['lose_upload'] and len(uploads) == 1:
            raise TimeoutError('reply lost')
        return {'success': True, 'proof_id': 'p', 'base_file_id': 'bf', 'base_pdf_sha256': hashlib.sha256(pdf).hexdigest(), 'object_version': 'v1'}
    m.run_isolated_verification, m._exchange, m._post_worker_json, m._upload_worker_binary = verify, exchange, post, upload
    m._fetch_worker_binary = lambda *a, **k: (fetches.append(1), base64.b64decode(case['cert']))[1]
    lease = {'proof_id': 'p', 'lease_token': 'l', 'stage': 'certificate_check'}
    try:
        outcome = m._work_lease('https://franchisee.id', 'fake', lease, time.monotonic() + 100, time.monotonic() + 110)
        if outcome == 'unverified': outcome = submitted[-1]['reason_code']
    except m._Infrastructure as err:
        outcome = 'infra:' + err.reason
    out.append({'outcome': outcome, 'sends': sends, 'submitted': submitted, 'uploads': uploads, 'children': children,
                'fetches': len(fetches)})

# Any list but one position per reader is no confirmation, and a definite mismatch stays one.
lists = []
for readings in data['lists']:
    try:
        lists.append(m.confirmed_brand_name('Kopi Sintetis', readings))
    except m.ProofError as err:
        lists.append(err.code)
import types, unicodedata
import brand_proof_djki as djki
composed = 'Jos\u00e9 Sintetis'
split = unicodedata.normalize('NFD', composed)
assert split != composed
def page(name):
    return [types.SimpleNamespace(text=name, x=248.0, end=300.0, runs=[]),
            types.SimpleNamespace(text='Jl. Contoh 7', x=248.0, end=300.0, runs=[])]
payload = dict(data['cases'][0]['input']['letter_template'], brand_name='Kopi Sintetis', nonce='a' * 64)
letters = [m.generate_authorization_letter_pdf(dict(payload, holder_name=name, account_identity=name))
           for name in (composed, split)]
nfc = {
    'holders': [djki.holder_name(page(composed), page(split), None), djki.holder_name(page(split), page(split), None)],
    # Each file has its own random ID, so the bound statement and the page's own text are compared.
    'letters': [letters[0]['statement_digest'], letters[0]['pdf_bytes'].split(b'stream')[1]]
               == [letters[1]['statement_digest'], letters[1]['pdf_bytes'].split(b'stream')[1]],
    'matches': [m.require_individual_holder(djki.holder_name(page(split), page(split), None), None, versions=m.policy.V2,
                                            signer_certified_name=name) for name in (composed, split)],
    'plain': None,
}
try:
    m.require_individual_holder(composed, None, versions=m.policy.V2, signer_certified_name='Jose Sintetis')
except m.ProofError as err:
    nfc['plain'] = err.code
addresses = [djki.is_address_boundary(line) for line in data['addresses']]
print(json.dumps({'cases': out, 'lists': lists, 'nfc': nfc, 'addresses': addresses}))
`;

// What confirmed_brand_name must answer for each list of readings.
const LISTS: [unknown, string][] = [
  [["Kopi Sintetis", "kopi sintetis"], "Kopi Sintetis"],
  [["Kopi Sintetis", "Kopi Sintetis", null], "brand_reader_unavailable"],
  [["Kopi Sintetis"], "brand_reader_unavailable"],
  [null, "brand_reader_unavailable"],
  ["Kopi Sintetis", "brand_reader_unavailable"],
  [["Kopi Sintetis", ""], "brand_reader_unavailable"],
  [["Kopi Sintetis", 5], "brand_reader_unavailable"],
  [["Kopi Lain", null], "brand_name_mismatch"],
  [[null, "Kopi Lain"], "brand_name_mismatch"],
  [[null, "NONE"], "brand_name_mismatch"],
];

// The address parser by itself: a line is an address only when every part of it is read.
const ADDRESS_LINES: [string, boolean][] = [
  ...[
    "Jl. Mawar", "Jl.Mawar 7", "Jln Mawar 7A", "Jalan Mawar Nomor: 7", "Jalan H.O.S. Rekaan No. 7,", "Jl. Mawar 7 ,",
    "Jl. Mawar Blok C No. 7", "Jl. Satu Dua Tiga Empat Lima 7", "Jl. Mawar RT 01 RW 02", "Jl. Mawar 7 RT 01/RW 02",
    "Jl. Mawar 7 Kecamatan Contoh", "Jl. Mawar No. 7, RT 01/RW 02", "Taman Rekaan Blok C Nomor 9", "Blok C No. 5",
    "Ruko Rekaan No. 3, Kelurahan Sintetis, Kecamatan Contoh, Desa Rekaan, Kota Rekaan, Indonesia, 12345",
    "Jl. Contoh 7, Kabupaten Rekaan, Provinsi Rekaan, 12345, Indonesia", "RT 01", "RT. 001/002", "RT/RW 01/02",
    "RW 02 RT 01", "RT 01/RW 02, Kelurahan Sintetis,", "Alamat: Rumah Rekaan", "Alamat:Jl. Mawar 7",
    "Alamat : Taman Rekaan No. 9", "Alamat: RT 01 RW 02, Indonesia", "Alamat: Rumah Rekaan, Kota Rekaan",
  ].map((line): [string, boolean] => [line, true]),
  ...[
    "", "No. 7", "Andi Rekaan", "Jl.", "Jalan 7", "Jl. Mawar No.", "Jl. Mawar 7 Andi", "Jl. Mawar 7, Andi Rekaan",
    "Jl. Mawar 7.", "Jl. Mawar 7 - Andi", "Jl. Mawar 7 / Andi", "Jl. Mawar 7, , Indonesia", "Jl. Mawar 7, 2",
    "Jl. Mawar 7 2) Andi", "Jl. Mawar 7, 2. Andi", "Jl. Mawar 7 & Andi", "Jl. Mawar 7 + Andi", "Jl. Mawar 7;",
    "Jl. Satu Dua Tiga Empat Lima Enam", "Jl. Mawar 7, Kelurahan", "Jl. Mawar 7, Kota Satu Dua Tiga Empat Lima Enam",
    "Jl. Mawar 7, Indonesiaku", "Jl. Mawar 7, Provinsi Rekaan 12345", "Jl. Mawar 7, 123456", "Jl. Mawar 7, Jl. Melati 8", "Jl. Mawar No. 7 No. 8",
    "Taman Rekaan Blok C", "Taman Rekaan No. 7 Andi", "RT 01 RW", "RT 01 Andi", "Alamat:", "Alamat: 7",
    "Alamat: Alamat: Rumah Rekaan", "Alamat: Jalan", "Alamat: Rumah Rekaan 7 Andi", "Alamat Surat Menyurat:",
    `Jl. Mawar 7, ${"Indonesia, ".repeat(30)}`,
  ].map((line): [string, boolean] => [line, false]),
];

function runCases(all: Case[], decoded: Record<string, [number, number, string]>) {
  const built = all.map((c) => buildSyntheticDjkiCertPdf({ signerKey: leafKey.privateKey, signerCert: leaf, ...(c.cert || {}) }));
  const input = {
    verifier_dir: path.join(APP_DIR, ".github", "scripts"),
    offline: path.join(APP_DIR, "scripts", "brand-proof-offline-test.py"),
    decoded,
    lists: LISTS.map(([readings]) => readings),
    addresses: ADDRESS_LINES.map(([line]) => line),
    cases: all.map((c, i) => {
      const cert = built[i];
      const versions = { ...VERSIONS[c.policy || "v1"], ...(c.stated || {}) };
      return {
        cert: Buffer.from(cert).toString("base64"),
        configured: c.configured ?? true,
        decoder: c.decoder !== false,
        decoded: Boolean(c.cert?.pictureBytes),
        lose_upload: c.loseUpload === true,
        answers: c.answers || ["read", "read"],
        input: {
          operation_id: "op", certificate_sha256: hexSha(cert), pinned_fingerprints: [PIN], now_iso: "2026-12-31T00:00:00Z",
          purpose: "badge", listing: c.listing || LISTING, claimed: c.claimed || CLAIMED,
          ...versions,
          letter_template: {
            purpose: "badge", grant_type: "owner", ...versions, ...(c.template || {}),
            revision_id: "bp_djki_1", account_ref: "user_owner", account_identity: "Budi Sintetis",
            publication_id: "pub_1", franchise_id: "fr_1", slug: "kopi-sintetis",
            public_contacts: ["08111111111"], deadline_at: "2026-12-31 20:00:00",
          },
        },
      };
    }),
  };
  const stdout = execFileSync(PY_BIN, ["-c", DRIVER], {
    input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 560000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" },
  });
  return { ...(JSON.parse(stdout) as { cases: any[]; lists: string[]; nfc: any; addresses: boolean[] }), built };
}

const TESTS: Record<string, () => Promise<void> | void> = {
  structure() {
    for (const [geometry, lines, rows] of [
      [1, [3, 4], [625.7, 683.6, 594.6, 424.3]], [2, [8, 8], [545.7, 629.6, 540.6, 368.3]], [3, [10, 13], [513.7, 562.6, 435.6, 265.3]],
    ] as const) {
      const pdf = Buffer.from(buildSyntheticDjkiCertPdf({ signerKey: leafKey.privateKey, signerCert: leaf, ...measured(geometry) })).toString("latin1");
      const [one, two] = [5, 6].map((number) => objectBody(pdf, number).toString("latin1"));
      const [first, second] = [shownRows(one), shownRows(two)];
      const at = (page: typeof first, text: string) => page.filter((row) => row.text === text).map((row) => row.y);
      assert.deepEqual([at(first, "Tanggal Penerimaan"), at(second, "Kelas Barang/Jasa"), at(second, "Contoh Etiket:"), at(second, "Uraian Barang/Jasa")],
        rows.map((y) => [y]), `geometry ${geometry}: measured rows`);
      const consultant = at(second, "Nama dan Alamat Konsultan HKI:")[0];
      assert.deepEqual([first.filter((row) => row.font === "F4" && row.x === 248).length,
        second.filter((row) => row.font === "F4" && row.x === 370 && row.y > consultant).length], lines, `geometry ${geometry}: holder blocks`);
      assert.deepEqual([one, two].map((content) => content.match(/ Do\b/g)!.length), [6, 2], `geometry ${geometry}: picture draws`);
      const holderRows = [...first, ...second].filter((row) => row.font === "F4");
      assert.ok(holderRows.some((row) => row.line.includes("(\\000")) && holderRows.some((row) => row.line.includes("<00")), "literal and hex two-byte strings");
      assert.ok(/\) -8 \(/.test(one) && /\) 6\.5 \(/.test(one), "both kinds of TJ adjustment");
      assert.ok(!one.includes("Kategori"), "no category line");
      assert.ok(objectBody(pdf, 17).length >= 425 * 1024, "an embedded font subset of the real size");
      checkFontProgram(pdf);
      assert.ok(objectBody(pdf, 16).toString().includes("34 beginbfrange"), "as many ranges as the real maps");
    }
  },

  async reader() {
    const pictures = await realPictureCases();
    const all = [...cases, ...unstated, ...mixed, ...controls, ...pictures.cases];
    const { cases: results, lists, built, nfc, addresses } = runCases(all, pictures.decoded);
    assert.deepEqual(lists, LISTS.map(([, answer]) => answer));
    assert.deepEqual(ADDRESS_LINES.map(([line], i) => [line, addresses[i]]), ADDRESS_LINES);
    // One composed form is read, printed and compared; an accent is never stripped to make a match.
    assert.deepEqual(nfc, {
      holders: ["Jos\u00e9 Sintetis", "Jos\u00e9 Sintetis"], letters: true, matches: ["unknown", "unknown"],
      plain: "letter_holder_name_mismatch",
    });
    const failures: string[] = [];
    all.forEach((c, i) => {
      const r = results[i];
      if (r.outcome !== c.outcome || r.sends.length !== c.sends) {
        failures.push(`${c.name}: ${r.outcome} with ${r.sends.length} sends, expected ${c.outcome} with ${c.sends}`);
        return;
      }
      // A letter exists only when both readers matched; a lost reply sends the same letter again, never a second one.
      const uploads = c.outcome !== "passed" ? 0 : c.loseUpload ? 2 : 1;
      if (r.uploads.length !== uploads || new Set(r.uploads).size !== Math.min(uploads, 1)) failures.push(`${c.name}: ${r.uploads.length} letters stored`);
      if (c.outcome.startsWith("infra:") && r.submitted.length) failures.push(`${c.name}: a result was submitted`);
      if (c.outcome !== "passed" && r.submitted.some((sent: any) => sent.ok !== false)) failures.push(`${c.name}: a grant could follow`);
      if (r.children.filter((child: any) => child.op === "verify_certificate").length > 1) failures.push(`${c.name}: prepared twice`);
      // Nothing that leaves the parser for the job's records carries a key or an address.
      if (/dummy-cloudflare-token|dummy-zai-key|SECRET_PICTURE_METADATA|Jl\. Contoh/.test(JSON.stringify([r.outcome, r.submitted, r.children]))) {
        failures.push(`${c.name}: a private marker in the results`);
      }
    });
    assert.deepEqual(failures, []);
    for (const c of unstated) {
      const r = results[all.indexOf(c)];
      assert.deepEqual([r.fetches, r.children.length], [0, 0], `${c.name}: nothing fetched or parsed`);
    }
    const of = (name: string) => results[all.findIndex((c) => c.name === name)];

    // The positive oracle: a sole person, without the address below the name.
    for (const [name, kind] of [["geometry 1", "unknown"], ["geometry 2", "unknown"], ["geometry 3", "unknown"], ["v1 with a stated person", "individual"]]) {
      const sent = of(name).submitted[0];
      assert.equal(sent.ok, true);
      assert.equal(sent.holder_kind, kind, name);
      assert.deepEqual(sent.fields, {
        jurisdiction: "ID", registration_number: "IDM000123456", registration_canonical: "IDM000123456",
        brand_name: "Kopi Sintetis", trademark_class: "43", goods_services: "kafe dan restoran",
        holder_display_name: "Budi Sintetis", protection_start: "2023-04-05", protection_end: "2033-04-05",
        effective_end_at: "2033-04-05 17:00:00",
      }, name);
    }
    for (const c of controls) {
      const sent = of(c.name).submitted[0];
      assert.deepEqual([sent.fields.holder_display_name, sent.holder_kind],
        [c.cert?.holderLines?.[0] ?? "Budi Sintetis", "unknown"], c.name);
    }
    assert.equal(of("name wraps on page two only").submitted[0].fields.holder_display_name, "Raden Mas Budiman Sintetis Wibisono");
    const realSend = of("real pictures, equal pixels under other metadata").sends[0];
    assert.deepEqual([realSend.metadata, realSend.cap], [false, 4096], "only the cleaned pixels of a real picture leave");

    // What leaves the job: the fixed prompt and the cleaned picture, to the two models, with each key in a header
    // that is not forwarded. The parser's first answer carries the picture and no fact of the certificate.
    const [first, second] = results[0].sends;
    assert.deepEqual([first.url, first.body.model], [
      `https://api.cloudflare.com/client/v4/accounts/${"0".repeat(32)}/ai/v1/chat/completions`, "@cf/google/gemma-4-26b-a4b-it"]);
    assert.deepEqual(first.body.chat_template_kwargs, { enable_thinking: false });
    assert.deepEqual([second.url, second.body.model], ["https://api.z.ai/api/paas/v4/chat/completions", "glm-4.6v-flash"]);
    for (const [send, key] of [[first, "dummy-cloudflare-token"], [second, "dummy-zai-key-000000"]] as const) {
      assert.equal(send.method, "POST");
      assert.equal(send.cap, 4096);
      assert.equal(send.body.temperature, 0);
      assert.deepEqual(send.unredirected, { Authorization: `Bearer ${key}` });
      assert.deepEqual(send.headers, { "Content-type": "application/json" });
      assert.deepEqual(send.body.messages, [{ role: "user", content: [
        { type: "text", text: PROMPT }, { type: "image_url", image_url: { url: "data:image/png;base64" } }] }]);
      // Only the Cloudflare model needs its thinking switched off.
      const extra = send === first ? ["chat_template_kwargs"] : [];
      assert.deepEqual(Object.keys(send.body).sort(), [...extra, "max_tokens", "messages", "model", "temperature"]);
      assert.equal(send.picture_text, "Kopi Sintetis");
      assert.equal(send.metadata, false, "the original picture's metadata stays behind");
    }
    assert.deepEqual(results[0].children, [
      { op: "read_certificate", keys: ["certificate_sha256", "ok", "picture_png_b64"] },
      { op: "verify_certificate", keys: results[0].children[1].keys },
    ]);
    assert.equal(built.length, all.length);
  },

  async deferral() {
    const w = await makeWorld();
    const { proofId, lease } = await toCertificateLease(w);
    const proof = () => w.one("SELECT state, reason_code, infra_retry_count, next_eligible_at, lease_token FROM brand_proofs WHERE id = ?", proofId);
    const outcomes = () => w.rows("SELECT outcome FROM brand_proof_settlements WHERE proof_id = ? ORDER BY rowid", proofId).map((r) => r.outcome);
    const release = (l: any, reason: string) => w.worker({
      action: "release_lease_retry", proof_id: l.proof_id, lease_token: l.lease_token, reason_code: reason,
    });
    const again = async () => {
      w.run("UPDATE brand_proofs SET next_eligible_at = '2000-01-01 00:00:00' WHERE id = ?", proofId);
      atNextRun(w);
      const c = await w.worker({ action: "claim_lease" });
      assert.equal(c.json.leased, true, JSON.stringify(c.json));
      return c.json.lease;
    };

    let current = lease;
    // More often than the three strikes a parser failure gets: a busy reader never exhausts a check.
    for (let n = 1; n <= 4; n += 1) {
      const before = Date.now();
      const res = await release(current, "brand_reader_unavailable");
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.deepEqual([res.json.deferred, res.json.exhausted, res.json.retry_count], [true, false, 0]);
      const row = proof();
      assert.deepEqual([row.state, row.reason_code, row.infra_retry_count, row.lease_token], ["certificate_check", "brand_reader_unavailable", 0, null]);
      const wait = Date.parse(`${row.next_eligible_at.replace(" ", "T")}Z`) - before;
      assert.ok(wait > 890000 && wait <= 901000, `put off by the retry delay, got ${wait}`);
      // A lost acknowledgment is answered with the saved result and changes nothing.
      const repeat = await release(current, "brand_reader_unavailable");
      assert.deepEqual([repeat.status, repeat.json.deferred, repeat.json.retry_count], [200, true, 0]);
      assert.equal(outcomes().length, n);
      assert.equal((await w.worker({ action: "claim_lease" })).json.leased, false, "not before its new time");
      if (n < 4) current = await again();
    }
    assert.deepEqual(outcomes(), ["deferred", "deferred", "deferred", "deferred"]);
    // A real failure afterwards is the first strike.
    const failed = await release(await again(), "timeout");
    assert.deepEqual([failed.json.retry_count, failed.json.exhausted, failed.json.deferred], [1, false, false]);
    // The revision's own end still closes it.
    w.run("UPDATE brand_proofs SET upload_deadline_at = '2000-01-01 00:00:00' WHERE id = ?", proofId);
    assert.equal((await w.worker({ action: "maintenance_tick" })).status, 200);
    assert.equal(stateOf(w, proofId), "unverified");

    // A put-off check saves the count of charges as it then stands (0, 1 and 2), and repeats that answer whatever
    // happens to the check afterwards.
    const counted = await makeWorld();
    const start = await toCertificateLease(counted);
    const row = () => counted.one("SELECT infra_retry_count FROM brand_proofs WHERE id = ?", start.proofId).infra_retry_count as number;
    const send = (l: any, reason: string) => counted.worker({
      action: "release_lease_retry", proof_id: l.proof_id, lease_token: l.lease_token, reason_code: reason,
    });
    const answer = (res: any) => [res.status, res.json.deferred, res.json.retry_count];
    const next = async () => {
      counted.run("UPDATE brand_proofs SET next_eligible_at = '2000-01-01 00:00:00' WHERE id = ?", start.proofId);
      atNextRun(counted);
      return (await counted.worker({ action: "claim_lease" })).json.lease;
    };
    const putOff: [any, number][] = [];
    let held = start.lease;
    for (const charges of [0, 1, 2]) {
      assert.deepEqual(answer(await send(held, "brand_reader_unavailable")), [200, true, charges]);
      putOff.push([held, charges]);
      for (const [earlier, then] of putOff) assert.deepEqual(answer(await send(earlier, "brand_reader_unavailable")), [200, true, then]);
      const changed = await send(held, "timeout");
      assert.deepEqual([changed.status, changed.json.error], [409, "settlement_conflict"], "another reason is another request");
      assert.equal(row(), charges, "neither a repeat nor a conflict charges");
      if (charges < 2) {
        assert.deepEqual(answer(await send(await next(), "timeout")), [200, false, charges + 1]);
        held = await next();
      }
    }

    // Only a certificate check has a picture to read.
    const other = await makeWorld();
    const letter = await toLetterLease(other);
    const refused = await other.worker({
      action: "release_lease_retry", proof_id: letter.lease.proof_id, lease_token: letter.lease.lease_token,
      reason_code: "brand_reader_unavailable",
    });
    assert.deepEqual([refused.status, refused.json.error], [409, "invalid_reason_code"]);
  },
};

async function main(only: string[]) {
  const unknown = only.filter((name) => !Object.hasOwn(TESTS, name));
  if (unknown.length) throw new Error(`no such DJKI reader check: ${unknown.join(", ")}`);
  const failed: string[] = [];
  for (const [name, test] of Object.entries(TESTS)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await test();
      console.log(`ok   ${name}`);
    } catch (err: any) {
      failed.push(name);
      console.log(`FAIL ${name}: ${String(err?.message || err).slice(0, 4000)}`);
    }
  }
  if (failed.length) throw new Error(`DJKI reader checks failing: ${failed.join(", ")}`);
  console.log("PASS: measured DJKI reader");
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
