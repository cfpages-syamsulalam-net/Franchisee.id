// Builds the brochure PDF in the visitor's browser from the brochure pictures, so a long brochure costs the server
// nothing. The picture storage allows franchisee.id pages to read its files (see CODEBASE.md).
(function (root) {
  var A4_WIDTH = 595.28;
  var A4_HEIGHT = 841.89;
  // Keeps a phone from running out of memory.
  var MAX_TOTAL_BYTES = 40 * 1024 * 1024;
  var AT_A_TIME = 4;
  var LOAD_FAILED = "Halaman brosur belum bisa dimuat. Periksa koneksi internet lalu coba lagi.";
  var TOO_LARGE = "Brosur ini terlalu besar untuk dijadikan PDF. Buka halamannya satu per satu di sini.";

  // Returns the PDF as a Blob. `onProgress(done, total)` is called as pages arrive.
  async function build(images, onProgress) {
    if (!images.length) throw new Error("Gambar brosur belum tersedia.");
    var pages = new Array(images.length);
    var next = 0;
    var done = 0;
    var total = 0;
    var failed = false;
    async function loadNext() {
      while (next < images.length && !failed) {
        var index = next++;
        try {
          var page = await loadPage(images[index]);
          total += page.bytes.length;
          if (total > MAX_TOTAL_BYTES) throw new Error(TOO_LARGE);
          pages[index] = page;
        } catch (error) {
          failed = true;
          throw error;
        }
        done += 1;
        if (onProgress) onProgress(done, images.length);
      }
    }
    var loaders = [];
    for (var i = 0; i < AT_A_TIME; i += 1) loaders.push(loadNext());
    await Promise.all(loaders);
    return assemble(pages);
  }

  async function loadPage(url) {
    var response = await request(url);
    if (!response.ok) throw new Error(LOAD_FAILED);
    var bytes = new Uint8Array(await response.arrayBuffer());
    var info = jpegInfo(bytes);
    // Anything a PDF cannot hold as it is (another picture type, or print colours) is redrawn as a JPEG.
    if (!info || (info.components !== 1 && info.components !== 3)) {
      bytes = await redraw(bytes);
      info = jpegInfo(bytes);
      if (!info) throw new Error(LOAD_FAILED);
    }
    return { bytes: bytes, width: info.width, height: info.height, gray: info.components === 1 };
  }

  // Our own pictures are asked for under their own address: a copy the reader saved while showing the page, or one
  // cached before the storage allowed reading, cannot be read. A second try goes past every cache.
  async function request(url) {
    var ours = url.indexOf("https://assets.franchisee.id/") === 0;
    var mark = url.indexOf("?") === -1 ? "?" : "&";
    try {
      var response = await fetch(ours ? url + mark + "pdf" : url, { credentials: "omit" });
      if (response.ok) return response;
    } catch (_error) {
      // Tried again below.
    }
    try {
      return await fetch(ours ? url + mark + "pdf=" + Date.now() : url, { credentials: "omit", cache: "reload" });
    } catch (_error) {
      throw new Error(LOAD_FAILED);
    }
  }

  async function redraw(bytes) {
    try {
      var bitmap = await createImageBitmap(new Blob([bytes]));
      var canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      var context = canvas.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0);
      var blob = await new Promise(function (resolve) { canvas.toBlob(resolve, "image/jpeg", 0.9); });
      return new Uint8Array(await blob.arrayBuffer());
    } catch (_error) {
      throw new Error("Salah satu halaman brosur tidak bisa dibaca. Buka halamannya satu per satu di sini.");
    }
  }

  function jpegInfo(bytes) {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    var offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff || bytes[offset + 1] === 0xff) {
        offset += 1;
        continue;
      }
      var marker = bytes[offset + 1];
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        offset += 2;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        var height = (bytes[offset + 5] << 8) + bytes[offset + 6];
        var width = (bytes[offset + 7] << 8) + bytes[offset + 8];
        return width && height ? { width: width, height: height, components: bytes[offset + 9] } : null;
      }
      offset += 2 + (bytes[offset + 2] << 8) + bytes[offset + 3];
    }
    return null;
  }

  // Objects: 1 catalog, 2 page list, then three per page (picture, drawing commands, page).
  function assemble(pages) {
    var encoder = new TextEncoder();
    var parts = [];
    var offsets = [];
    var position = 0;
    function write(value) {
      var bytes = typeof value === "string" ? encoder.encode(value) : value;
      parts.push(bytes);
      position += bytes.length;
    }
    function object(number, body) {
      offsets[number] = position;
      write(number + " 0 obj\n" + body + "\nendobj\n");
    }
    write("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n");
    object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    var kids = pages.map(function (_page, index) { return (5 + index * 3) + " 0 R"; }).join(" ");
    object(2, "<< /Type /Pages /Kids [" + kids + "] /Count " + pages.length + " >>");
    pages.forEach(function (page, index) {
      var number = 3 + index * 3;
      offsets[number] = position;
      write(number + " 0 obj\n<< /Type /XObject /Subtype /Image /Width " + page.width + " /Height " + page.height + " /ColorSpace /" + (page.gray ? "DeviceGray" : "DeviceRGB") + " /BitsPerComponent 8 /Filter /DCTDecode /Length " + page.bytes.length + " >>\nstream\n");
      write(page.bytes);
      write("\nendstream\nendobj\n");
      var content = pageContent(page, index);
      object(number + 1, "<< /Length " + encoder.encode(content).length + " >>\nstream\n" + content + "\nendstream");
      object(number + 2, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + A4_WIDTH + " " + A4_HEIGHT + "] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> >> /XObject << /Im" + index + " " + number + " 0 R >> >> /Contents " + (number + 1) + " 0 R >>");
    });
    var count = 3 + pages.length * 3;
    var xrefAt = position;
    var xref = "xref\n0 " + count + "\n0000000000 65535 f \n";
    for (var number = 1; number < count; number += 1) xref += String(offsets[number]).padStart(10, "0") + " 00000 n \n";
    write(xref + "trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xrefAt + "\n%%EOF");
    return new Blob(parts, { type: "application/pdf" });
  }

  // The picture fills the page, with the site's mark in the lower right corner.
  function pageContent(page, index) {
    var scale = Math.min(A4_WIDTH / page.width, A4_HEIGHT / page.height);
    var width = page.width * scale;
    var height = page.height * scale;
    var markX = A4_WIDTH - 124 - 18;
    return [
      "q",
      round(width) + " 0 0 " + round(height) + " " + round((A4_WIDTH - width) / 2) + " " + round((A4_HEIGHT - height) / 2) + " cm",
      "/Im" + index + " Do",
      "Q",
      "q",
      "1 1 1 rg",
      "0.82 0.82 0.82 RG",
      round(markX) + " 18 124 28 re",
      "B",
      "Q",
      "BT",
      "/F1 12 Tf",
      "0.07 0.07 0.07 rg",
      round(markX + 12) + " 27 Td",
      "(FRANCHISEE.ID) Tj",
      "ET",
    ].join("\n");
  }

  function round(value) {
    return Number(value.toFixed(2));
  }

  root.FranchiseProposalPdf = { build: build };
})(typeof window === "undefined" ? globalThis : window);
