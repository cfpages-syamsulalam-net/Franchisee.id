// A receipt is accepted only when a reader can follow it: every PDF page-tree link, and data in every JPEG scan.
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { counter, d1, makeDb, testActor } from "./_review-fixture";
import { FIXTURES } from "./_receipt-fixtures";

const auth = require.resolve("../functions/_clerk-auth.js");
const real = require(auth);
require.cache[auth]!.exports = { ...real, requireD1User: async () => testActor(), requireD1UserFast: async () => testActor() };
globalThis.fetch = async () => { throw new Error("offline"); };
const { isValidReceipt } = require("../functions/_receipt-assets.js");
const { onRequestPost } = require("../functions/premium-receipt-upload.js");

const tally = counter();
const check = async (name: string, run: () => Promise<void>) => {
  try {
    await run();
    tally.check(name, true);
  } catch (error) {
    tally.check(name, false, String((error as Error).message).split("\n")[0].slice(0, 120));
  }
};
const latin = (text: string) => Buffer.from(text, "latin1");

const CATALOG = "<< /Type /Catalog /Pages 2 0 R >>";
const pagesNode = (kids: string, count: number | string, parent = "") => `<< /Type /Pages ${parent}/Kids ${kids} /Count ${count} >>`;
const page = (parent = "2 0 R") => `<< /Type /Page /Parent ${parent} /MediaBox [0 0 200 200] >>`;

/** A classic PDF whose objects are numbered from 1, with real offsets. */
function classic(objects: string[], closing: (number: number) => string = () => "endobj") {
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\n${closing(i + 1)}\n`;
    return offset;
  });
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  return latin(`${body}${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`);
}

/** The same kind of document with the listed objects inside compressed object streams. */
function packed(groups: string[][], padding = 0) {
  const chunks: Buffer[] = [latin("%PDF-1.5\n")];
  let length = chunks[0].length;
  const push = (chunk: Buffer) => { chunks.push(chunk); length += chunk.length; };
  const members: [number, number, number][] = []; // object, holding stream, index
  const holders: [number, number][] = []; // object, offset
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  let number = 1;
  let holder = total + 1;
  for (const group of groups) {
    let head = "";
    let body = "";
    group.forEach((object, index) => {
      head += `${number} ${body.length} `;
      body += `${object}\n`;
      members.push([number++, holder, index]);
    });
    const data = deflateSync(latin(head + body + " ".repeat(padding)));
    holders.push([holder, length]);
    push(latin(`${holder} 0 obj\n<< /Type /ObjStm /N ${group.length} /First ${head.length} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`));
    push(data);
    push(latin("\nendstream\nendobj\n"));
    holder++;
  }
  const xref = holder;
  const rows = Buffer.alloc((xref + 1) * 7);
  const row = (object: number, type: number, second: number, third: number) => {
    rows.writeUInt8(type, object * 7);
    rows.writeUInt32BE(second, object * 7 + 1);
    rows.writeUInt16BE(third, object * 7 + 5);
  };
  for (const [object, stream, index] of members) row(object, 2, stream, index);
  for (const [object, offset] of holders) row(object, 1, offset, 0);
  row(xref, 1, length, 0);
  const start = length;
  push(latin(`${xref} 0 obj\n<< /Type /XRef /Size ${xref + 1} /W [1 4 2] /Root 1 0 R /Length ${rows.length} >>\nstream\n`));
  push(rows);
  push(latin(`\nendstream\nendobj\nstartxref\n${start}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

/** A chain of `depth` page nodes ending in one page. */
function nested(depth: number) {
  const objects = [CATALOG];
  for (let level = 0; level < depth; level++) {
    const number = level + 2;
    objects.push(pagesNode(`[${number + 1} 0 R]`, 1, level ? `/Parent ${number - 1} 0 R ` : ""));
  }
  objects.push(page(`${depth + 1} 0 R`));
  return classic(objects);
}

const flat = (kids: string, count: number | string, ...rest: string[]) => classic([CATALOG, pagesNode(kids, count), ...rest]);
const INNER = "/Parent 2 0 R ";

const manyPages = 200;
const packedPages = packed([[CATALOG, pagesNode(`[${Array.from({ length: manyPages }, (_, i) => `${i + 3} 0 R`).join(" ")}]`, manyPages),
  ...Array.from({ length: manyPages }, () => page())]]);

const good: [string, Buffer | Uint8Array][] = [
  ["one page", flat("[3 0 R]", 1, page())],
  ["two pages", flat("[3 0 R 4 0 R]", 2, page(), page())],
  ["nested pages", flat("[3 0 R 4 0 R]", 3, pagesNode("[5 0 R 6 0 R]", 2, INNER), page(), page("3 0 R"), page("3 0 R"))],
  ["indirect kids and count", flat("4 0 R", "5 0 R", page(), "[3 0 R]", "1")],
  ["pages inside an object stream", packedPages],
  ["twenty levels", nested(20)],
  ["image library file", FIXTURES.pdf],
  ["cross-reference stream file", FIXTURES.pdfXrefStream],
  ["object stream file", FIXTURES.pdfObjectStream],
];

const bad: [string, Buffer | Uint8Array][] = [
  ["a child that does not exist", flat("[9 0 R]", 1, page())],
  ["a child of another generation", flat("[3 1 R]", 1, page())],
  ["a child written in place", flat("[<< /Type /Page /Parent 2 0 R >>]", 1, page())],
  ["a child that is not a page", flat("[1 0 R]", 1, page())],
  ["a page without a parent", flat("[3 0 R]", 1, "<< /Type /Page >>")],
  ["a page naming another parent", flat("[3 0 R]", 1, page("1 0 R"))],
  ["a page naming its parent with another generation", flat("[3 0 R]", 1, page("2 1 R"))],
  ["more pages claimed than present", flat("[3 0 R]", 2, page())],
  ["a wrong count in an inner node", flat("[3 0 R]", 1, pagesNode("[4 0 R]", 2, INNER), page("3 0 R"))],
  ["an empty tree with a positive count", flat("[3 0 R]", 1, pagesNode("[]", 0, INNER))],
  ["a page listed twice", flat("[3 0 R 3 0 R]", 2, page())],
  ["a cycle", flat("[3 0 R]", 1, pagesNode("[2 0 R]", 1, INNER))],
  ["a page root written in place", classic(["<< /Type /Catalog /Pages << /Type /Pages /Kids [2 0 R] /Count 1 >> >>", page("1 0 R")])],
  ["a page dictionary that never closes", classic([CATALOG, pagesNode("[3 0 R]", 1), page()], (n) => (n === 3 ? "" : "endobj"))],
  ["a missing child in an object stream", packed([[CATALOG, pagesNode("[9 0 R]", 1), page()]])],
  ["a tree deeper than the limit", nested(40)],
  ["more decoded bytes than the aggregate limit", packed([[CATALOG, pagesNode("[3 0 R]", 1)], [page()]], 600_000)],
];

const sos = FIXTURES.jpeg.findIndex((byte, i) => byte === 0xff && FIXTURES.jpeg[i + 1] === 0xda);
const header = FIXTURES.jpeg.subarray(0, sos + 2 + ((FIXTURES.jpeg[sos + 2] << 8) | FIXTURES.jpeg[sos + 3]));
const scan = (...bytes: number[]) => new Uint8Array([...header, ...bytes, 0xff, 0xd9]);
const progressive = FIXTURES.jpegProgressive;
const scans = progressive.reduce<number[]>((found, byte, i) => (byte === 0xff && progressive[i + 1] === 0xda ? [...found, i] : found), []);
const last = scans[scans.length - 1];
const emptyLast = new Uint8Array([...progressive.subarray(0, last + 2 + ((progressive[last + 2] << 8) | progressive[last + 3])), 0xff, 0xd9]);

const jpegs: [string, Uint8Array, boolean][] = [
  ["baseline", FIXTURES.jpeg, true],
  ["progressive", progressive, true],
  ["grayscale", FIXTURES.jpegGray, true],
  ["one data byte", scan(0x12), true],
  ["one stuffed byte", scan(0xff, 0x00), true],
  ["data between restarts", scan(0x12, 0xff, 0xd0, 0x34), true],
  ["an empty scan", scan(), false],
  ["fill bytes only", scan(0xff, 0xff, 0xff), false],
  ["a restart marker only", scan(0xff, 0xd0), false],
  ["fill and restart only", scan(0xff, 0xff, 0xd0, 0xff, 0xd1), false],
  ["an empty later scan", emptyLast, false],
];

async function upload(bytes: Uint8Array, name: string, type: string) {
  const db = makeDb();
  try {
    db.exec(`INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','one@example.invalid');
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES ('a','Alpha','alpha','site_franchisee_id','free','u');
      INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status) VALUES('ca','a','u','approved');
      INSERT INTO premium_orders(id,user_id,franchise_id,plan_code,unique_code,payable_amount,expires_at) VALUES ('one','u','a','p1',1,3000001,datetime('now','+1 day'));`);
    let puts = 0;
    const form = new FormData();
    form.set("order_id", "one");
    form.set("receipt", new File([bytes as Uint8Array<ArrayBuffer>], name, { type }));
    const response = await onRequestPost({
      request: new Request("https://local.invalid/premium-receipt-upload", { method: "POST", body: form }),
      env: { franchise_db: d1(db), FRANCHISE_ASSETS_PRIVATE: { put: async (key: string, value: Uint8Array) => { puts++; return { key, size: value.length }; } } },
    });
    const rows = Number(db.prepare("SELECT COUNT(*) AS n FROM franchise_assets").get()!.n);
    return { status: response.status, code: ((await response.json()) as any).error, puts, rows };
  } finally {
    db.close();
  }
}

async function main() {
  for (const [name, bytes] of good) {
    await check(`pdf accepted: ${name}`, async () => assert.equal(await isValidReceipt(bytes, "application/pdf"), true));
  }
  for (const [name, bytes] of bad) {
    await check(`pdf refused: ${name}`, async () => assert.equal(await isValidReceipt(bytes, "application/pdf"), false));
  }
  await check("an object stream is decoded once, however many pages it holds", async () => {
    const Native = globalThis.DecompressionStream;
    let inflations = 0;
    globalThis.DecompressionStream = class extends Native {
      constructor(format: any) { super(format); inflations++; }
    };
    try {
      assert.equal(await isValidReceipt(packedPages, "application/pdf"), true);
    } finally {
      globalThis.DecompressionStream = Native;
    }
    assert.equal(inflations, 1);
  });
  for (const [name, bytes, expected] of jpegs) {
    await check(`jpeg ${expected ? "accepted" : "refused"}: ${name}`, async () => assert.equal(await isValidReceipt(bytes, "image/jpeg"), expected));
  }
  for (const [name, bytes, file, type] of [
    ["a pdf with a missing page", flat("[9 0 R]", 1, page()), "r.pdf", "application/pdf"],
    ["a jpeg of padding", scan(0xff, 0xff), "r.jpg", "image/jpeg"],
  ] as const) {
    await check(`upload of ${name} stores nothing`, async () => {
      assert.deepEqual(await upload(bytes, file, type), { status: 400, code: "RECEIPT_INVALID_FILE", puts: 0, rows: 0 });
    });
  }
  tally.done();
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
