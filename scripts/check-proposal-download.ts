import assert from "node:assert/strict";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { buildProposalPdfResponse } from "../functions/_proposal-pdf.js";
import { sanitizeLegacyWordPressRuntime } from "../src/lib/franchise-text";

const jpeg1x1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAVEAEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEAMQAAAB9A//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAqf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/Aaf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/Aaf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/Aqf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IV//2gAMAwEAAgADAAAAEP/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8QH//EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8QH//EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQEAAT8QH//Z",
  "base64",
);

// The picture arrives in small pieces, so its size has to be found across them. A source may or may not say how
// long it is.
const picture = (bytes: Uint8Array, declared: boolean) => new Response(new ReadableStream({
  start(controller) {
    for (let at = 0; at < bytes.length; ) {
      const size = at < 700 ? 7 : 65536;
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    }
    controller.close();
  },
}), declared ? { headers: { "content-length": String(bytes.length) } } : {});
const pages: Record<string, Uint8Array> = {
  "https://assets.franchisee.id/1.jpg": new Uint8Array(jpeg1x1),
  "https://assets.franchisee.id/2.jpg": Buffer.concat([jpeg1x1, Buffer.alloc(5000, 1)]),
  "https://assets.franchisee.id/big.jpg": Buffer.concat([jpeg1x1, Buffer.alloc(3 * 1024 * 1024, 1)]),
  "https://assets.franchisee.id/not.jpg": Buffer.from("<html>no picture</html>"),
};
let declared = true;
globalThis.fetch = (async (url: any) => picture(pages[String(url)], declared)) as typeof fetch;
const build = (...names: string[]) => buildProposalPdfResponse({ brand: "Uji", images: names.map((name) => `https://assets.franchisee.id/${name}`) });

async function main() {
  for (declared of [true, false]) {
    const response = await build("1.jpg", "2.jpg");
    assert.equal(response.headers.get("content-type"), "application/pdf");
    const pdf = Buffer.from(await response.arrayBuffer());
    const pdfText = pdf.toString("latin1");
    assert.match(pdfText, /^%PDF-1\.4/);
    assert.match(pdfText, /FRANCHISEE\.ID/);
    assert.match(pdfText, /\/Count 2 /);
    // The index at the end must point at every object, and each stated picture length must be the picture's own.
    const at = Number(/startxref\n(\d+)\n%%EOF$/.exec(pdfText)![1]);
    assert.ok(pdfText.startsWith("xref\n0 9\n", at));
    pdfText.slice(at).split("\n").slice(3, 11).forEach((line, index) => {
      assert.ok(pdfText.startsWith(`${index + 1} 0 obj\n`, Number(line.slice(0, 10))), `object ${index + 1}`);
    });
    for (const name of ["1.jpg", "2.jpg"]) {
      const bytes = Buffer.from(pages[`https://assets.franchisee.id/${name}`]);
      const start = pdfText.indexOf(`/Length ${bytes.length} >>\nstream\n`);
      assert.ok(start > 0, `${name} length`);
      const from = pdfText.indexOf("stream\n", start) + 7;
      assert.deepEqual(pdf.subarray(from, from + bytes.length), bytes, `${name} is passed through unchanged`);
    }
    await assert.rejects(async () => (await build("1.jpg", "big.jpg")).arrayBuffer(), "an oversized page cuts the download short");
    await assert.rejects(build("big.jpg"), /terlalu besar/);
    await assert.rejects(build("not.jpg"), /JPG\/JPEG/);
  }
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
