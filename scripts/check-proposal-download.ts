import assert from "node:assert/strict";
import { sanitizeLegacyWordPressRuntime } from "../src/lib/franchise-text";
// The builder the visitor's browser loads; it hangs itself on the global object.
// @ts-ignore Plain browser script without declarations.
import "../js/proposal-pdf.js";

const { build } = (globalThis as any).FranchiseProposalPdf;

const jpeg1x1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAVEAEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEAMQAAAB9A//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAqf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/Aaf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/Aaf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/Aqf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IV//2gAMAwEAAgADAAAAEP/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8QH//EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8QH//EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQEAAT8QH//Z",
  "base64",
);

// A grey picture: the one-pixel file with its colour count changed.
const gray = Buffer.from(jpeg1x1);
gray[gray.indexOf(Buffer.from([0xff, 0xc0])) + 9] = 1;

const base = "https://assets.franchisee.id/";
const pages: Record<string, Uint8Array> = {
  "1.jpg": new Uint8Array(jpeg1x1),
  "2.jpg": Buffer.concat([jpeg1x1, Buffer.alloc(5000, 1)]),
  "gray.jpg": gray,
  "big.jpg": Buffer.concat([jpeg1x1, Buffer.alloc(14 * 1024 * 1024, 1)]),
  "not.jpg": Buffer.from("<html>no picture</html>"),
};
const asked: string[] = [];
let refuseFirst = false;
globalThis.fetch = (async (url: any) => {
  asked.push(String(url));
  if (refuseFirst && String(url).endsWith("?pdf")) throw new TypeError("cached without permission");
  const bytes = pages[String(url).slice(base.length).split("?")[0]];
  return bytes ? new Response(bytes) : new Response("", { status: 404 });
}) as typeof fetch;
const make = async (...names: string[]) => Buffer.from(await (await build(names.map((name) => base + name))).arrayBuffer());

async function main() {
  const seen: string[] = [];
  const names = ["1.jpg", "2.jpg", "gray.jpg", "1.jpg", "2.jpg", "1.jpg"];
  const blob = await build(names.map((name) => base + name), (done: number, total: number) => seen.push(`${done}/${total}`));
  assert.equal(blob.type, "application/pdf");
  assert.equal(seen.at(-1), "6/6");
  assert.ok(asked.every((url) => url.endsWith("?pdf")), "our pictures are asked for under their own address");
  const pdf = Buffer.from(await blob.arrayBuffer());
  const pdfText = pdf.toString("latin1");
  assert.match(pdfText, /^%PDF-1\.4/);
  assert.match(pdfText, /FRANCHISEE\.ID/);
  assert.match(pdfText, /\/Count 6 /);
  assert.match(pdfText, /\/DeviceGray/);
  // The index at the end must point at every object, and the pictures must be unchanged and in order.
  const count = 3 + names.length * 3;
  const at = Number(/startxref\n(\d+)\n%%EOF$/.exec(pdfText)![1]);
  assert.ok(pdfText.startsWith(`xref\n0 ${count}\n`, at));
  pdfText.slice(at).split("\n").slice(3, 2 + count).forEach((line, index) => {
    assert.ok(pdfText.startsWith(`${index + 1} 0 obj\n`, Number(line.slice(0, 10))), `object ${index + 1}`);
  });
  let from = 0;
  for (const name of names) {
    const bytes = Buffer.from(pages[name]);
    const start = pdfText.indexOf(`/Length ${bytes.length} >>\nstream\n`, from);
    assert.ok(start > 0, `${name} length`);
    from = pdfText.indexOf("stream\n", start) + 7;
    assert.deepEqual(pdf.subarray(from, from + bytes.length), bytes, `${name} is passed through unchanged`);
  }

  refuseFirst = true;
  asked.length = 0;
  assert.match((await make("1.jpg")).toString("latin1"), /\/Count 1 /);
  assert.match(asked[1], /\?pdf=\d+$/, "a refused picture is asked for again past the caches");
  refuseFirst = false;

  // Print colours cannot go into the PDF as they are, so the browser redraws the picture.
  const print = Buffer.from(jpeg1x1);
  print[print.indexOf(Buffer.from([0xff, 0xc0])) + 9] = 4;
  pages["print.jpg"] = print;
  let redrawn = 0;
  Object.assign(globalThis, {
    createImageBitmap: async () => ({ width: 1, height: 1 }),
    document: {
      createElement: () => ({
        getContext: () => ({ fillRect() {}, drawImage() {} }),
        toBlob: (done: (blob: Blob) => void) => { redrawn += 1; done(new Blob([jpeg1x1])); },
      }),
    },
  });
  const fromPrint = await make("print.jpg");
  assert.equal(redrawn, 1);
  assert.ok(fromPrint.includes(jpeg1x1), "the redrawn picture is the one in the file");
  assert.doesNotMatch(fromPrint.toString("latin1"), /DeviceGray|DeviceCMYK/);
  Object.assign(globalThis, { createImageBitmap: undefined, document: undefined });

  // More than 40 pages are all kept.
  assert.match((await make(...Array(45).fill("1.jpg"))).toString("latin1"), /\/Count 45 /);
  await assert.rejects(make("big.jpg", "big.jpg", "big.jpg"), /terlalu besar/);
  await assert.rejects(make("1.jpg", "gone.jpg"), /belum bisa dimuat/);
  await assert.rejects(make("not.jpg"), /tidak bisa dibaca/);
  await assert.rejects(make(), /belum tersedia/);
}

const dirtyHtml = `
<script>window._wpemojiSettings = {"source":{"concatemoji":"/wp-includes/js/wp-emoji-release.min.js?ver=6.8.3"}};</script>
<script id="latepoint-main-front-js-extra">var latepoint_helper = {"ajaxurl":"\\/wp-admin\\/admin-ajax.php"};</script>
<script src="/wp-content/plugins/latepoint/public/javascripts/front.js?ver=5.2.4" id="latepoint-main-front-js"></script>
<script id="analyticswp-js-extra">var analyticswp_vars = {"ajaxurl":"\\/wp-admin\\/admin-ajax.php"};</script>
<script src="/wp-content/plugins/analyticswp/Lib/../Lib/analyticswp.min.js?ver=2.2.0" id="analyticswp-js"></script>
`;
const cleanHtml = sanitizeLegacyWordPressRuntime(dirtyHtml);
assert.ok(!/analyticswp|wp-emoji-release|latepoint-main-front|admin-ajax/i.test(cleanHtml));

main().then(() => console.log("Proposal download and legacy-runtime cleanup check passed.")).catch((error) => {
  console.error(error);
  process.exit(1);
});
