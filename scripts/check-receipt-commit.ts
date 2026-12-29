// B02 — a receipt is stored only when name, declared type and bytes agree; upload, confirmation and decision
// each prove their whole result inside the same batch, so a refusal leaves nothing accepted behind.
import { FIXTURES } from "./_receipt-fixtures";
import { counter, d1, makeDb, testActor } from "./_review-fixture";

const authPath = require.resolve("../functions/_clerk-auth.js");
const realAuth = require(authPath);
let identity: any = testActor();
require.cache[authPath]!.exports = { ...realAuth, requireD1User: async () => identity, requireD1UserFast: async () => identity };

const receipts = require("../functions/premium-receipt-upload.js");
const { isValidReceipt, verifyReceiptAsset, receiptAssetKey } = require("../functions/_receipt-assets.js");
const { confirmPremiumPayment } = require("../functions/_profile-premium.js");
const { handleReviewPremiumPayment } = require("../functions/_dashboard-actions.js");
const { loadProfileData } = require("../functions/_profile-read-model.js");
const { check, done } = counter();

const admin = { id: "v", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
const png = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
const jpeg = FIXTURES.jpeg;
const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
const u32le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
function webp(...chunks: Array<[string, number[]]>) {
  const body = [...ascii("WEBP")];
  for (const [type, data] of chunks) body.push(...ascii(type), ...u32le(data.length), ...data, ...(data.length % 2 ? [0] : []));
  return new Uint8Array([...ascii("RIFF"), ...u32le(body.length), ...body]);
}
// Frame chunks cut from the real samples, for building damaged variants.
const chunkOf = (file: Uint8Array) => Array.from(file.subarray(20, 20 + new DataView(file.buffer, file.byteOffset).getUint32(16, true)));
const vp8 = chunkOf(FIXTURES.webpLossy);
const vp8x = [0, 0, 0, 0, 15, 0, 0, 15, 0, 0];
const patched = (file: Uint8Array | number[], at: number, ...values: number[]) => {
  const out = Array.from(file);
  values.forEach((v, i) => (out[at + i] = v));
  return new Uint8Array(out);
};
const at = (file: Uint8Array, ...marker: number[]) => file.findIndex((_, i) => marker.every((v, k) => file[i + k] === v));
const sof = at(FIXTURES.jpeg, 0xff, 0xc0);
const sos = at(FIXTURES.jpeg, 0xff, 0xda);
const emptyScan = new Uint8Array([...FIXTURES.jpeg.subarray(0, sos + 2 + ((FIXTURES.jpeg[sos + 2] << 8) | FIXTURES.jpeg[sos + 3])), 0xff, 0xd9]);

/** A classic one-page PDF with real offsets; each option damages one link a reader must follow. */
function pdf({ startxref, root = "1 0 R", pages = true, count = 1, shift = 0, trailer = "", subsection = true }: {
  startxref?: number | null; root?: string | null; pages?: boolean; count?: number; shift?: number; trailer?: string; subsection?: boolean;
} = {}) {
  const objects = [
    pages ? "<< /Type /Catalog /Pages 2 0 R >>" : "<< /Type /Catalog >>",
    `<< /Type /Pages /Kids [3 0 R] /Count ${count} >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const entries = ["0000000000 65535 f ", ...offsets.map((o) => `${String(o + shift).padStart(10, "0")} 00000 n `)];
  const table = (subsection ? `xref\n0 4\n${entries.join("\n")}\n` : "xref\n") + `trailer\n<< /Size 4${root ? ` /Root ${root}` : ""}${trailer} >>\n`;
  const end = startxref === null ? "%%EOF\n" : `startxref\n${startxref ?? body.length}\n%%EOF\n`;
  return new TextEncoder().encode(body + table + end);
}

/** A sound classic PDF with `total` objects: only its size in the table decides. */
function manyObjects(total: number) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R >>"];
  while (objects.length < total) objects.push("()");
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const table = `xref\n0 ${total + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  return new TextEncoder().encode(`${body}${table}trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`);
}

function seed() {
  const db = makeDb();
  db.exec(`
    INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES ('site_franchise_id','a.invalid','a','directory'),('site_franchisor_id','b.invalid','b','franchisor'),('site_waralaba_id','c.invalid','c','waralaba');
    INSERT INTO users(id,clerk_user_id,primary_email,status) VALUES
      ('u','u1','one@example.invalid','active'),('w','w1','three@example.invalid','active'),('v','v1','two@example.invalid','active');
    INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES ('role_v','v','admin','network','network');
    INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id) VALUES
      ('a','Alpha','alpha','site_franchisee_id','free','FRANCHISOR','u'),('b','Beta','beta','site_franchisee_id','free','FRANCHISOR','u');
    INSERT INTO premium_orders(id,user_id,franchise_id,plan_code,unique_code,payable_amount,expires_at) VALUES
      ('one','u','a','p1',1,3000001,datetime('now','+1 day')),('two','u','a','p2',2,3000002,datetime('now','+1 day'));
  `);
  return db;
}

function bucket(mode = "ok") {
  const writes: string[] = [];
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    writes,
    async put(key: string, bytes: Uint8Array<ArrayBuffer>) {
      writes.push(key);
      if (mode === "throw") throw new Error("private-marker storage");
      if (mode === "lost") return null;
      objects.set(key, bytes);
      return { key, size: bytes.length };
    },
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes ? { body: new Response(bytes).body, size: bytes.length } : null;
    },
  };
}

async function upload(db: any, store: any, { bytes = png, name = "r.png", type = "image/png", order = "one", wrapped = d1(db) } = {}) {
  const form = new FormData();
  form.set("order_id", order);
  form.set("receipt", new File([bytes], name, { type }));
  const response = await receipts.onRequestPost({
    request: new Request("https://local.invalid/premium-receipt-upload", { method: "POST", body: form }),
    env: { franchise_db: wrapped, FRANCHISE_ASSETS_PRIVATE: store },
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}

const all = (db: any, sql: string) => JSON.stringify(db.prepare(sql).all());
const money = (db: any) => [
  all(db, "SELECT * FROM premium_payment_confirmations ORDER BY id"),
  all(db, "SELECT * FROM premium_orders ORDER BY id"),
  all(db, "SELECT * FROM franchise_subscriptions ORDER BY id"),
  all(db, "SELECT * FROM premium_funnel_events ORDER BY id"),
  all(db, "SELECT * FROM premium_notifications ORDER BY id"),
  all(db, "SELECT * FROM notification_email_queue ORDER BY id"),
  all(db, "SELECT * FROM audit_events WHERE action LIKE 'premium.%' ORDER BY id"),
].join("\n");
const count = (db: any, sql: string) => Number((db.prepare("SELECT COUNT(*) n FROM " + sql).get() as any).n);
const skipAudit = (db: any, action: string) =>
  db.exec(`CREATE TEMP TRIGGER skip_audit BEFORE INSERT ON audit_events WHEN NEW.action = '${action}' BEGIN SELECT RAISE(IGNORE); END`);

async function formats() {
  const cases: Array<[string, Uint8Array<ArrayBuffer>, string, string, number]> = [
    ["png named png", png, "test.png", "image/png", 200],
    ["extension case and jpeg alias", jpeg, "bukti.JPEG", "image/jpeg", 200],
    ["png named jpg", png, "test.jpg", "image/png", 400],
    ["jpeg named png", jpeg, "test.png", "image/jpeg", 400],
    ["png declared jpeg", png, "test.jpg", "image/jpeg", 400],
    ["no extension", png, "receipt", "image/png", 400],
    ["palette png", FIXTURES.pngPalette, "r.png", "image/png", 200],
    ["progressive jpeg", FIXTURES.jpegProgressive, "r.jpg", "image/jpeg", 200],
    ["grayscale jpeg", FIXTURES.jpegGray, "r.jpg", "image/jpeg", 200],
    ["lossy webp", FIXTURES.webpLossy, "r.webp", "image/webp", 200],
    ["lossless webp", FIXTURES.webpLossless, "r.webp", "image/webp", 200],
    ["webp with alpha", FIXTURES.webpAlpha, "r.webp", "image/webp", 200],
    ["webp with metadata", FIXTURES.webpExif, "r.webp", "image/webp", 200],
    ["png with zero width", patched(png, 16, 0, 0, 0, 0), "r.png", "image/png", 400],
    ["png with zero height", patched(png, 20, 0, 0, 0, 0), "r.png", "image/png", 400],
    ["png depth illegal for its colour type", patched(png, 24, 3), "r.png", "image/png", 400],
    ["png unknown colour type", patched(png, 25, 5), "r.png", "image/png", 400],
    ["png unknown compression", patched(png, 26, 1), "r.png", "image/png", 400],
    ["png unknown filter", patched(png, 27, 1), "r.png", "image/png", 400],
    ["png unknown interlace", patched(png, 28, 2), "r.png", "image/png", 400],
    ["palette png declared without its palette", patched(png, 25, 3), "r.png", "image/png", 400],
    ["jpeg with zero height", patched(FIXTURES.jpeg, sof + 5, 0, 0), "r.jpg", "image/jpeg", 400],
    ["jpeg with zero width", patched(FIXTURES.jpeg, sof + 7, 0, 0), "r.jpg", "image/jpeg", 400],
    ["jpeg component count not matching its length", patched(FIXTURES.jpeg, sof + 9, 1), "r.jpg", "image/jpeg", 400],
    ["jpeg arithmetic frame", patched(FIXTURES.jpeg, sof + 1, 0xc9), "r.jpg", "image/jpeg", 400],
    ["jpeg scan naming an absent component", patched(FIXTURES.jpeg, sos + 5, 9), "r.jpg", "image/jpeg", 400],
    ["jpeg with an empty scan", emptyScan, "r.jpg", "image/jpeg", 400],
    ["VP8X header alone", webp(["VP8X", vp8x]), "r.webp", "image/webp", 400],
    ["VP8X canvas matching its frame", webp(["VP8X", vp8x], ["VP8 ", vp8]), "r.webp", "image/webp", 200],
    ["VP8X canvas not matching its frame", webp(["VP8X", patched(vp8x, 4, 3) as any], ["VP8 ", vp8]), "r.webp", "image/webp", 400],
    ["VP8 without start code", webp(["VP8 ", Array.from(patched(vp8, 3, 0))]), "r.webp", "image/webp", 400],
    ["VP8 with zero width", webp(["VP8 ", Array.from(patched(vp8, 6, 0, 0))]), "r.webp", "image/webp", 400],
    ["VP8 with an empty first partition", webp(["VP8 ", Array.from(patched(vp8, 0, 0x10, 0, 0))]), "r.webp", "image/webp", 400],
    ["VP8 partition past the chunk", webp(["VP8 ", Array.from(patched(vp8, 0, 0x10, 0xff, 0xff))]), "r.webp", "image/webp", 400],
    ["complete pdf", pdf(), "r.PDF", "application/pdf", 200],
    ["pdf written by an image library", FIXTURES.pdf, "r.pdf", "application/pdf", 200],
    ["pdf with a cross-reference stream", FIXTURES.pdfXrefStream, "r.pdf", "application/pdf", 200],
    ["pdf with its catalog in an object stream", FIXTURES.pdfObjectStream, "r.pdf", "application/pdf", 200],
    ["pdf at the object limit", manyObjects(1999), "r.pdf", "application/pdf", 200],
    ["pdf over the object limit", manyObjects(2000), "r.pdf", "application/pdf", 400],
    ["pdf without startxref", pdf({ startxref: null }), "r.pdf", "application/pdf", 400],
    ["pdf with wrong xref offset", pdf({ startxref: 3 }), "r.pdf", "application/pdf", 400],
    ["pdf without root", pdf({ root: null }), "r.pdf", "application/pdf", 400],
    ["pdf naming an absent root", pdf({ root: "99 0 R" }), "r.pdf", "application/pdf", 400],
    ["pdf naming the root with another generation", pdf({ root: "1 1 R" }), "r.pdf", "application/pdf", 400],
    ["pdf whose root is not a catalog", pdf({ root: "3 0 R" }), "r.pdf", "application/pdf", 400],
    ["pdf catalog without pages", pdf({ pages: false }), "r.pdf", "application/pdf", 400],
    ["pdf with no page", pdf({ count: 0 }), "r.pdf", "application/pdf", 400],
    ["pdf with entries pointing elsewhere", pdf({ shift: 2 }), "r.pdf", "application/pdf", 400],
    ["pdf with no table entries", pdf({ subsection: false }), "r.pdf", "application/pdf", 400],
    ["password protected pdf", pdf({ trailer: " /Encrypt 3 0 R" }), "r.pdf", "application/pdf", 400],
    ["pdf whose sections point in a circle", pdf({ trailer: ` /Prev ${new TextDecoder().decode(pdf()).indexOf("xref\n0 4")}` }), "r.pdf", "application/pdf", 400],
    ["cross-reference stream with damaged data", patched(FIXTURES.pdfXrefStream, at(FIXTURES.pdfXrefStream, 0x3e, 0x3e, 0x0a, 0x73, 0x74, 0x72) + 12, 0, 0, 0, 0), "r.pdf", "application/pdf", 400],
  ];
  for (const [name, bytes, filename, type, expected] of cases) {
    const db = seed();
    const store = bucket();
    const result = await upload(db, store, { bytes, name: filename, type });
    const refused = expected === 400;
    check(
      `format: ${name}`,
      result.status === expected && (!refused || (store.writes.length === 0 && count(db, "franchise_assets") === 0)),
      `status=${result.status} puts=${store.writes.length}`,
    );
    db.close();
  }
  check("lossy webp validator agrees", (await isValidReceipt(FIXTURES.webpLossy, "image/webp")) === true);
  const row = {
    id: "x", franchise_id: "a", uploaded_by_user_id: "u", asset_type: "document", r2_bucket: "FRANCHISE_ASSETS_PRIVATE",
    r2_key: receiptAssetKey("one", "x", ".png"), public_url: null, legacy_url: null, status: "active",
    mime_type: "image/png", file_size_bytes: 10,
  };
  const expected = { orderId: "one", franchiseId: "a", uploaderUserId: "u" };
  check("asset with null URLs verifies", verifyReceiptAsset(row, expected).ok === true);
  for (const field of ["public_url", "legacy_url"]) {
    check(`empty ${field} is not null`, verifyReceiptAsset({ ...row, [field]: "" }, expected).ok === false);
  }
}

async function uploads() {
  {
    const db = seed();
    skipAudit(db, "premium.receipt.upload");
    const store = bucket();
    const result = await upload(db, store);
    check(
      "upload without its audit is refused and the refused file is queued for deletion",
      result.status === 409 && count(db, "franchise_assets WHERE status='active'") === 0 && count(db, "franchise_assets WHERE status='rejected'") === 1,
      `status=${result.status} active=${count(db, "franchise_assets WHERE status='active'")}`,
    );
    db.close();
  }
  for (const [name, sql] of [
    ["order expired", "UPDATE premium_orders SET expires_at=datetime('now','-1 day') WHERE id='one'"],
    ["owner suspended", "UPDATE users SET status='suspended' WHERE id='u'"],
    ["reservation gained a public URL", "UPDATE franchise_assets SET public_url='https://local.invalid/x'"],
  ]) {
    const db = seed();
    const result = await upload(db, bucket(), { wrapped: d1(db, { beforeBatch: () => db.exec(sql) }) });
    check(
      `upload commit refused: ${name}`,
      result.status === 409 && count(db, "franchise_assets WHERE status='active'") === 0 && count(db, "audit_events") === 0,
      `status=${result.status}`,
    );
    db.close();
  }
  for (const [name, store, expected] of [
    ["storage throws", bucket("throw"), 503],
    ["acknowledgement lost", bucket("lost"), 503],
    ["storage absent", undefined, 503],
  ] as Array<[string, any, number]>) {
    const db = seed();
    const result = await upload(db, store);
    check(`upload: ${name}`, result.status === expected && count(db, "franchise_assets WHERE status='active'") === 0 && !result.text.includes("private-marker"), `status=${result.status}`);
    check(`upload: ${name} keeps the error text out of telemetry`, !all(db, "SELECT * FROM operation_events").includes("private-marker"));
    db.close();
  }
  {
    const db = seed();
    const failing = d1(db, { beforePrepare: (sql) => { if (sql.includes("INSERT INTO franchise_assets")) throw new Error("private-marker database"); } });
    const result = await upload(db, bucket(), { wrapped: failing });
    check("unexpected upload error is stable", result.status === 500 && !result.text.includes("private-marker") && !all(db, "SELECT * FROM operation_events").includes("private-marker"), `status=${result.status}`);
    db.close();
  }
  {
    const db = seed();
    const store = bucket();
    identity = testActor("w", "three@example.invalid");
    const result = await upload(db, store);
    check("unrelated account refused before storage", result.status === 404 && store.writes.length === 0 && count(db, "franchise_assets") === 0);
    identity = testActor();
    db.close();
  }
}

async function readback() {
  const types: Array<[Uint8Array<ArrayBuffer>, string, string]> = [
    [FIXTURES.png, "r.png", "image/png"],
    [FIXTURES.jpeg, "r.jpg", "image/jpeg"],
    [FIXTURES.webpLossy, "r.webp", "image/webp"],
    [FIXTURES.pdfObjectStream, "r.pdf", "application/pdf"],
  ];
  for (const [bytes, name, type] of types) {
    const db = seed();
    const store = bucket();
    const asset = (await upload(db, store, { bytes, name, type })).body.asset?.id;
    await confirmPremiumPayment(d1(db), testActor(), { order_id: "one", submitted_amount: 3000001, proof_asset_id: asset });
    const id = (db.prepare("SELECT id FROM premium_payment_confirmations").get() as any)?.id;
    const response = await receipts.onRequestGet({
      request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + id),
      env: { franchise_db: d1(db), FRANCHISE_ASSETS_PRIVATE: store },
    });
    const got = new Uint8Array(await response.arrayBuffer());
    check(`uploader reads back the ${type} bytes`, response.status === 200 && got.length === bytes.length && got.every((v, i) => v === bytes[i]), `status=${response.status}`);
    db.close();
  }
}

async function confirms() {
  const attempt = async (db: any, data: any, wrapped = d1(db)) => {
    const response = await confirmPremiumPayment(wrapped, testActor(), { order_id: "one", submitted_amount: 3000001, payer_name: "private-payer", ...data });
    return response.status;
  };
  for (const withProof of [false, true]) {
    const label = withProof ? "with proof" : "manual";
    const db = seed();
    const store = bucket();
    const asset = withProof ? (await upload(db, store)).body.asset.id : null;
    const data = withProof ? { proof_asset_id: asset } : {};
    skipAudit(db, "premium.payment.confirm");
    const before = money(db);
    const status = await attempt(db, data);
    check(`confirmation ${label} without its audit leaves nothing`, status === 409 && money(db) === before, `status=${status}`);
    db.exec("DROP TRIGGER skip_audit");
    const accepted = await attempt(db, data);
    check(`confirmation ${label} succeeds`, accepted === 200 && count(db, "premium_payment_confirmations") === 1 && count(db, "premium_orders WHERE status='confirmation_submitted'") === 1, `status=${accepted}`);
    const again = await attempt(db, data);
    check(`duplicate confirmation ${label} refused`, again === 409 && count(db, "premium_payment_confirmations") === 1, `status=${again}`);
    const profile = JSON.stringify((await loadProfileData(d1(db), testActor())).premium_membership);
    check(`membership ${label} shows availability without the proof id`, profile.includes("confirmation_id") && profile.includes("proof_available") && !profile.includes("proof_asset_id"));
    db.close();
  }
  {
    const db = seed();
    const asset = (await upload(db, bucket())).body.asset.id;
    const before = money(db);
    const status = await attempt(db, { proof_asset_id: asset }, d1(db, { beforeBatch: () => db.exec("UPDATE franchise_assets SET status='deleted'") }));
    check("confirmation refused when the proof changes before commit", status === 409 && money(db) === before, `status=${status}`);
    db.close();
  }
}

async function decisions() {
  async function ready(withProof: boolean) {
    const db = seed();
    const store = bucket();
    const asset = withProof ? (await upload(db, store)).body.asset.id : null;
    await confirmPremiumPayment(d1(db), testActor(), { order_id: "one", submitted_amount: 3000001, ...(asset ? { proof_asset_id: asset } : {}) });
    const id = (db.prepare("SELECT id FROM premium_payment_confirmations").get() as any).id;
    return { db, id, store };
  }
  const decide = async (db: any, id: string, wrapped = d1(db), env: any = {}) =>
    (await handleReviewPremiumPayment(wrapped, admin, { confirmation_id: id, decision: "approve", notes: "checked" }, env)).status;

  for (const [name, withProof, sql] of [
    ["proof status changed", true, "UPDATE franchise_assets SET status='rejected'"],
    ["proof size changed", true, "UPDATE franchise_assets SET file_size_bytes=file_size_bytes+1"],
    ["proof key changed", true, "UPDATE franchise_assets SET r2_key=r2_key||'x'"],
    ["confirmation moved to another listing", false, "UPDATE premium_payment_confirmations SET franchise_id='b'"],
    ["proof attached to a manual confirmation", false, "INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,status) VALUES ('late','a','document','FRANCHISE_ASSETS_PRIVATE','late','active'); UPDATE premium_payment_confirmations SET proof_asset_id='late'"],
  ] as Array<[string, boolean, string]>) {
    const { db, id, store } = await ready(withProof);
    let competing = "";
    const status = await decide(db, id, d1(db, { beforeBatch: () => { db.exec(sql); competing = money(db); } }), { FRANCHISE_ASSETS_PRIVATE: store });
    check(`decision refused: ${name}`, status === 409 && money(db) === competing, `status=${status}`);
    db.close();
  }
  {
    const { db, id, store } = await ready(false);
    db.exec("UPDATE premium_payment_confirmations SET franchise_id='b'");
    const before = money(db);
    const status = await decide(db, id, d1(db), { FRANCHISE_ASSETS_PRIVATE: store });
    check("manual confirmation for the wrong listing refused", status === 409 && money(db) === before, `status=${status}`);
    db.close();
  }
  // A write that silently does nothing: the decision is refused and nothing is announced.
  for (const withProof of [true, false]) {
    for (const [name, trigger] of [
      ["the subscription", "BEFORE INSERT ON franchise_subscriptions"],
      ["the decision audit", "BEFORE INSERT ON audit_events WHEN NEW.action = 'premium.payment.approve'"],
    ]) {
      const { db, id, store } = await ready(withProof);
      db.exec(`CREATE TEMP TRIGGER skip_activation ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
      const before = money(db);
      const status = await decide(db, id, d1(db), { FRANCHISE_ASSETS_PRIVATE: store });
      check(`${withProof ? "receipt" : "manual"} approval without ${name} is refused and announces nothing`, status === 409 && money(db) === before, `status=${status}`);
      db.close();
    }
  }
  for (const withProof of [true, false]) {
    const { db, id, store } = await ready(withProof);
    const status = await decide(db, id, d1(db), { FRANCHISE_ASSETS_PRIVATE: store });
    check(`${withProof ? "matching receipt" : "manual"} decision succeeds`, status === 200 && count(db, "premium_orders WHERE id='one' AND status='paid'") === 1, `status=${status}`);
    if (withProof) {
      for (const [who, expected] of [[testActor(), 200], [admin, 200], [testActor("w", "three@example.invalid"), 403]] as Array<[any, number]>) {
        identity = who;
        const store = bucket();
        store.get = async () => ({ body: new Response(png).body, size: png.length }) as any;
        const response = await receipts.onRequestGet({
          request: new Request("https://local.invalid/premium-receipt-upload?confirmation_id=" + id),
          env: { franchise_db: d1(db), FRANCHISE_ASSETS_PRIVATE: store },
        });
        check(`download by ${who.id} is ${expected}`, response.status === expected, `status=${response.status}`);
      }
      identity = testActor();
    }
    db.close();
  }
}

async function main() {
  await formats();
  await uploads();
  await readback();
  await confirms();
  await decisions();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
