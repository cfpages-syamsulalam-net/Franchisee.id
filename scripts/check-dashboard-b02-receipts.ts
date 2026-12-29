import assert from "node:assert/strict";

// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { isValidReceipt, extensionFor, normalizeText } from "../functions/premium-receipt-upload.js";
import { FIXTURES } from "./_receipt-fixtures";

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function u32le(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function chunk(type: string, data: number[]): number[] {
  const typeBytes = Array.from(type, (ch) => ch.charCodeAt(0));
  return [...u32be(data.length), ...typeBytes, ...data, 0, 0, 0, 0];
}

function validPng(): Uint8Array {
  const ihdr = [...u32be(1), ...u32be(1), 8, 6, 0, 0, 0];
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk("IHDR", ihdr),
    ...chunk("IDAT", [0x78, 0x9c, 0x00]),
    ...chunk("IEND", []),
  ]);
}

function validJpeg(): Uint8Array {
  return FIXTURES.jpeg;
}

function validWebp(): Uint8Array {
  return FIXTURES.webpLossy;
}

function validPdf(): Uint8Array {
  return FIXTURES.pdf;
}

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

export async function main() {
  // 1. isValidReceipt must reject truncated magic bytes and random files
  assert.equal(await isValidReceipt(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]), "image/png"), false, "random bytes must not be a valid PNG");
  assert.equal(await isValidReceipt(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0]), "image/png"), false, "PNG magic bytes alone must be rejected");
  assert.equal(await isValidReceipt(new Uint8Array([0xFF, 0xD8, 0xFF, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), "image/jpeg"), false, "JPEG magic bytes alone must be rejected");
  assert.equal(await isValidReceipt(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), "application/pdf"), false, "PDF magic bytes alone must be rejected");
  assert.equal(await isValidReceipt(new Uint8Array(15), "image/png"), false, "less than 16 bytes must be rejected");

  // 2. Structurally complete files are accepted
  assert.equal(await isValidReceipt(validPng(), "image/png"), true, "complete PNG must be accepted");
  assert.equal(await isValidReceipt(validJpeg(), "image/jpeg"), true, "complete JPEG must be accepted");
  assert.equal(await isValidReceipt(validWebp(), "image/webp"), true, "complete WebP must be accepted");
  assert.equal(await isValidReceipt(validPdf(), "application/pdf"), true, "complete PDF must be accepted");

  // 3. Declared type must match detected content
  assert.equal(await isValidReceipt(validPng(), "image/jpeg"), false, "declared type must match file content");
  assert.equal(await isValidReceipt(validPdf(), "image/png"), false, "PDF bytes must not pass as PNG");
  assert.equal(await isValidReceipt(validJpeg().slice(0, 12), "image/jpeg"), false, "truncated JPEG must be rejected");
  assert.equal(await isValidReceipt(validPng().slice(0, 30), "image/png"), false, "truncated PNG must be rejected");
  assert.equal(await isValidReceipt(validWebp().slice(0, 16), "image/webp"), false, "truncated WebP must be rejected");
  assert.equal(await isValidReceipt(new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<< >>\nendobj\n"), "application/pdf"), false, "PDF without EOF must be rejected");
  assert.equal(await isValidReceipt(new Uint8Array([...validWebp(), 0]), "image/webp"), false, "trailing WebP bytes must be rejected");

  // 4. extensionFor must derive extension from validated MIME type, never from client filename
  assert.equal(extensionFor("receipt.png", "image/jpeg"), ".jpg", "extension must come from MIME, not filename");
  assert.equal(extensionFor("receipt", "image/jpeg"), ".jpg", "extension derived from MIME type when filename has none");
  assert.equal(extensionFor("receipt.PDF", "application/pdf"), ".pdf", "MIME matching must be case-insensitive");
  assert.equal(extensionFor("receipt.exe", "application/pdf"), ".pdf", "filename extension must be ignored");
  assert.equal(extensionFor("bulan.png", "image/png"), ".png", "PNG extension derived from MIME");
  assert.equal(extensionFor("image/webp"), ".webp", "MIME-only call must resolve extension");
  assert.equal(extensionFor("receipt.png", "application/octet-stream"), "", "unsupported MIME must not map to an extension");

  // 5. normalizeText must trim and collapse whitespace
  assert.equal(normalizeText("  hello   world  "), "hello world", "whitespace must be collapsed");
  assert.equal(normalizeText(null), "", "null must become empty string");
  assert.equal(normalizeText(undefined), "", "undefined must become empty string");

  console.log("check-dashboard-b02-receipts: all assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
