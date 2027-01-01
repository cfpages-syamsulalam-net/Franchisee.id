const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const PAGE_MARGIN = 0;
const MAX_PAGES = 40;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
// A JPEG states its size near its start; this is how far that is looked for.
const HEADER_SCAN_BYTES = 256 * 1024;

// The PDF is sent while the pages arrive, and the runtime moves each picture across by itself. Building the file in
// memory, or handling the pictures here piece by piece, uses more processing time than one request gets.
export async function buildProposalPdfResponse(input, env = {}) {
  const images = normalizeImages(input?.images);
  if (!images.length) return jsonResponse({ success: false, message: "Gambar brosur belum tersedia." }, { status: 400 });
  if (!images.every((url) => isAllowedProposalImageUrl(url, env))) {
    return jsonResponse({ success: false, message: "Sumber gambar brosur tidak didukung untuk download PDF." }, { status: 400 });
  }

  // Opened before answering, so the usual failures still come back as a message. A later page that fails cuts the
  // download short, which the page reports as a failed download.
  const first = await openProposalImage(images[0]);
  const Passthrough = globalThis.IdentityTransformStream || TransformStream;
  const { readable, writable } = new Passthrough();
  writePdf(writable, images, first, "FRANCHISEE.ID").catch(() => {});

  const filename = `${slugPart(input?.brand || "proposal")}.pdf`;
  return new Response(readable, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

// Objects: 1 catalog, 2 page list, then three per page (picture, drawing commands, page).
async function writePdf(writable, images, first, watermark) {
  let writer = writable.getWriter();
  const offsets = [];
  let position = 0;
  let total = 0;
  let image = first;
  const write = async (value) => {
    const bytes = typeof value === "string" ? ascii(value) : value;
    await writer.write(bytes);
    position += bytes.length;
  };
  const object = async (number, body) => {
    offsets[number] = position;
    await write(`${number} 0 obj\n${body}\nendobj\n`);
  };
  try {
    await write("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    await object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    const kids = images.map((_url, index) => `${5 + index * 3} 0 R`).join(" ");
    await object(2, `<< /Type /Pages /Kids [${kids}] /Count ${images.length} >>`);

    for (let index = 0; index < images.length; index += 1) {
      if (index) image = await openProposalImage(images[index]);
      total += image.length;
      if (total > MAX_TOTAL_BYTES) throw new Error("Ukuran brosur terlalu besar untuk dibuat PDF.");
      const number = 3 + index * 3;
      offsets[number] = position;
      await write(`${number} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.length} >>\nstream\n`);
      await write(image.head);
      if (image.rest) {
        writer.releaseLock();
        await image.rest.pipeTo(writable, { preventClose: true });
        writer = writable.getWriter();
        position += image.length - image.head.length;
      }
      await write("\nendstream\nendobj\n");
      const content = pageContent(image.width, image.height, index, watermark);
      await object(number + 1, `<< /Length ${byteLength(content)} >>\nstream\n${content}\nendstream`);
      await object(number + 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_WIDTH} ${A4_HEIGHT}] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> >> /XObject << /Im${index} ${number} 0 R >> >> /Contents ${number + 1} 0 R >>`);
    }

    const count = 3 + images.length * 3;
    const xrefAt = position;
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let number = 1; number < count; number += 1) xref += `${String(offsets[number]).padStart(10, "0")} 00000 n \n`;
    await write(`${xref}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`);
    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => {});
  }
}

function pageContent(imageWidth, imageHeight, index, watermark) {
  const maxWidth = A4_WIDTH - PAGE_MARGIN * 2;
  const maxHeight = A4_HEIGHT - PAGE_MARGIN * 2;
  const scale = Math.min(maxWidth / imageWidth, maxHeight / imageHeight);
  const drawWidth = imageWidth * scale;
  const drawHeight = imageHeight * scale;
  const x = (A4_WIDTH - drawWidth) / 2;
  const y = (A4_HEIGHT - drawHeight) / 2;
  const watermarkText = pdfString(watermark);
  const watermarkBoxWidth = 124;
  const watermarkBoxHeight = 28;
  const watermarkX = A4_WIDTH - watermarkBoxWidth - 18;
  const watermarkY = 18;
  return [
    "q",
    `${formatNumber(drawWidth)} 0 0 ${formatNumber(drawHeight)} ${formatNumber(x)} ${formatNumber(y)} cm`,
    `/Im${index} Do`,
    "Q",
    "q",
    "1 1 1 rg",
    "0.82 0.82 0.82 RG",
    `${formatNumber(watermarkX)} ${formatNumber(watermarkY)} ${watermarkBoxWidth} ${watermarkBoxHeight} re`,
    "B",
    "Q",
    "BT",
    "/F1 12 Tf",
    "0.07 0.07 0.07 rg",
    `${formatNumber(watermarkX + 12)} ${formatNumber(watermarkY + 9)} Td`,
    `(${watermarkText}) Tj`,
    "ET",
  ].join("\n");
}

// Reads only far enough to learn the picture's size; `rest` is the part still to be piped. A source that does not
// state a length is read whole, because the PDF has to state it before the picture.
async function openProposalImage(url) {
  const response = await fetch(url, {
    headers: {
      "Accept": "image/jpeg,image/jpg,*/*;q=0.1",
    },
  });
  if (!response.ok || !response.body) throw new Error(`Gambar brosur belum bisa dimuat (${response.status}).`);
  const declared = response.headers.get("content-encoding") ? 0 : Number(response.headers.get("content-length") || 0);
  const fail = async (message, reader) => {
    await (reader || response.body).cancel().catch(() => {});
    throw new Error(message);
  };
  if (declared > MAX_IMAGE_BYTES) await fail("Salah satu halaman brosur terlalu besar.");

  let head = new Uint8Array(0);
  let rest = null;
  if (declared > 0) {
    const reader = response.body.getReader();
    while (head.length < Math.min(declared, HEADER_SCAN_BYTES) && !(isJpeg(head) && jpegSize(head))) {
      const { value, done } = await reader.read();
      if (done) break;
      head = concat([head, value]);
    }
    reader.releaseLock();
    if (head.length < declared) rest = response.body;
  } else {
    head = new Uint8Array(await response.arrayBuffer());
    if (head.length > MAX_IMAGE_BYTES) await fail("Salah satu halaman brosur terlalu besar.");
  }
  if (!isJpeg(head)) await fail("Download PDF saat ini mendukung halaman brosur JPG/JPEG.", rest);
  const size = jpegSize(head);
  if (!size) await fail("Ukuran gambar brosur tidak terbaca.", rest);
  return { head, rest, length: declared || head.length, width: size.width, height: size.height };
}

function isAllowedProposalImageUrl(value, env) {
  let parsed = null;
  try {
    parsed = new URL(value);
  } catch (_error) {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const allowedHosts = new Set(["assets.franchisee.id", "blogger.googleusercontent.com"]);
  const configuredBase = normalizeText(env.FRANCHISE_ASSETS_PUBLIC_BASE_URL || env.R2_PUBLIC_BASE_URL);
  if (configuredBase) {
    try {
      allowedHosts.add(new URL(configuredBase).host.toLowerCase());
    } catch (_error) {
      // Ignore invalid optional config.
    }
  }
  const host = parsed.host.toLowerCase();
  return allowedHosts.has(host) || host.endsWith(".blogspot.com");
}

function normalizeImages(value) {
  return Array.isArray(value)
    ? value.map((item) => normalizeText(item)).filter(Boolean).slice(0, MAX_PAGES)
    : [];
}

function isJpeg(bytes) {
  return bytes[0] === 0xff && bytes[1] === 0xd8;
}

function jpegSize(bytes) {
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    const length = (bytes[offset + 2] << 8) + bytes[offset + 3];
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: (bytes[offset + 5] << 8) + bytes[offset + 6],
        width: (bytes[offset + 7] << 8) + bytes[offset + 8],
      };
    }
    offset += 2 + length;
  }
  return null;
}

function concat(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  chunks.forEach((chunk) => {
    output.set(chunk, offset);
    offset += chunk.length;
  });
  return output;
}

function ascii(value) {
  return new TextEncoder().encode(value);
}

function byteLength(value) {
  return ascii(value).length;
}

function pdfString(value) {
  return normalizeText(value).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function formatNumber(value) {
  return Number(value).toFixed(2).replace(/\.?0+$/, "");
}

function slugPart(value) {
  return normalizeText(value).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "proposal";
}

function normalizeText(value) {
  return (value ?? "").toString().trim().replace(/\s+/g, " ");
}

function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}
