// @ts-nocheck -- offline test fixture, run with tsx
// B05 — deletion consent evidence: schema, padding and gesture geometry.
//
// This is the permanent check for the fix. It must fail on the pre-fix schema, which
// accepted an opaque raster and used Buffer.from (absent on Workers), and pass on the
// fixed one, which refuses every non-path gesture without Buffer and validates the
// path/v1 bytes. Run: pnpm exec tsx scripts/check-deletion-evidence.ts
import assert from "node:assert/strict";
import * as schemaModule from "../functions/_profile-schemas.js";

const DeleteAccountSchema = schemaModule.DeleteAccountSchema;
const hasSchema = typeof DeleteAccountSchema?.safeParse === "function";

const ACK = "2026-09-28.1";
const CONTRACT = "2026-09-28.1";
const PHRASE = "HAPUS AKUN SAYA";

let failures = 0;
const checks = [];
function check(name, fn) {
  checks.push([name, fn]);
}

function gesture(width, height, points) {
  const bytes = new Uint8Array(4 + points.length * 4);
  const view = new DataView(bytes.buffer);
  view.setInt16(0, width, true);
  view.setInt16(2, height, true);
  let x = 0;
  let y = 0;
  let previousX = 0;
  let previousY = 0;
  points.forEach(([px, py], index) => {
    x = px;
    y = py;
    view.setInt16(4 + index * 4, x - previousX, true);
    view.setInt16(6 + index * 4, y - previousY, true);
    previousX = x;
    previousY = y;
  });
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const validPath = gesture(300, 100, [[10, 10], [40, 40], [90, 10]]);
const validBase = {
  action: "delete_account",
  confirm: PHRASE,
  acknowledgement_version: ACK,
  contract_version: CONTRACT,
  signer_full_name: "Test User",
  signature_format: "path/v1",
  signature_payload: validPath,
  signature_point_count: 3,
};

const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const webp1x1 = "UklGRiIAAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

function mutate(base, patch) {
  return { ...base, ...patch };
}

check("valid path gesture accepted", () => {
  assert.equal(DeleteAccountSchema.safeParse(validBase).success, true);
});

check("valid gesture accepted without Buffer", () => {
  const saved = globalThis.Buffer;
  globalThis.Buffer = undefined;
  try {
    assert.equal(DeleteAccountSchema.safeParse(validBase).success, true);
  } finally {
    globalThis.Buffer = saved;
  }
});

check("raster PNG refused even when decodable", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_format: "image/png", signature_payload: png1x1, signature_point_count: 0 })).success, false);
});

check("raster WebP refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_format: "image/webp", signature_payload: webp1x1, signature_point_count: 0 })).success, false);
});

check("missing point count refused", () => {
  const { signature_point_count, ...withoutCount } = validBase;
  assert.equal(DeleteAccountSchema.safeParse(withoutCount).success, false);
});

check("wrong point count refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_point_count: 4 })).success, false);
});

check("one point refused", () => {
  const one = gesture(100, 100, [[5, 5]]);
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: one, signature_point_count: 1 })).success, false);
});

check("point outside canvas refused", () => {
  const outside = gesture(100, 100, [[5, 5], [100, 5]]);
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: outside, signature_point_count: 2 })).success, false);
});

check("negative coordinates refused", () => {
  const negative = gesture(100, 100, [[5, 5], [-1, 5]]);
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: negative, signature_point_count: 2 })).success, false);
});

check("duplicate-only points refused (no visible stroke)", () => {
  const flat = gesture(100, 100, [[5, 5], [5, 5]]);
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: flat, signature_point_count: 2 })).success, false);
});

check("non-canonical base64 refused", () => {
  const padded = validBase.signature_payload + "=";
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: padded })).success, false);
  const urlSafe = validBase.signature_payload.replace(/\+/g, "-").replace(/\//g, "_");
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: urlSafe })).success, false);
});

check("whitespace in payload refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: ` ${validBase.signature_payload} ` })).success, false);
});

check("oversized payload refused", () => {
  const huge = "A".repeat(8001);
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_payload: huge, signature_point_count: 2 })).success, false);
});

check("stale acknowledgement refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { acknowledgement_version: "2020-01-01.0" })).success, false);
});

check("stale contract refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { contract_version: "2020-01-01.0" })).success, false);
});

check("wrong phrase refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { confirm: "hapus akun saya" })).success, false);
});

check("short/long signer name refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signer_full_name: "AB" })).success, false);
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signer_full_name: "X".repeat(121) })).success, false);
});

check("unknown key refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { extra: true })).success, false);
});

check("null point count refused", () => {
  assert.equal(DeleteAccountSchema.safeParse(mutate(validBase, { signature_point_count: null })).success, false);
});

// Handler boundary: invalid evidence must be refused before any database access or write.
check("handler refuses invalid raster with no writes", async () => {
  const { deleteAccount } = await import("../functions/_profile-account.js");
  const actor = {
    id: "u1",
    primary_email: "one@example.invalid",
    status: "active",
    clerk_user: { emailAddresses: [{ emailAddress: "one@example.invalid", verification: { status: "verified" } }] },
  };
  let touched = false;
  const guardDb = {
    prepare() {
      touched = true;
      throw new Error("database must not be touched for invalid evidence");
    },
  };
  const invalid = mutate(validBase, { signature_format: "image/png", signature_payload: png1x1, signature_point_count: 0 });
  const response = await deleteAccount({ USER_BLOCK_SALT: "dummy" }, guardDb, actor, invalid);
  assert.equal(response.status, 400);
  assert.equal(touched, false);
});

check("handler refuses missing point count with no writes", async () => {
  const { deleteAccount } = await import("../functions/_profile-account.js");
  const actor = {
    id: "u1",
    primary_email: "one@example.invalid",
    status: "active",
    clerk_user: { emailAddresses: [{ emailAddress: "one@example.invalid", verification: { status: "verified" } }] },
  };
  let touched = false;
  const guardDb = {
    prepare() {
      touched = true;
      throw new Error("database must not be touched for invalid evidence");
    },
  };
  const { signature_point_count, ...withoutCount } = validBase;
  const response = await deleteAccount({ USER_BLOCK_SALT: "dummy" }, guardDb, actor, withoutCount);
  assert.equal(response.status, 400);
  assert.equal(touched, false);
});

async function main() {
  const schemaChecks = new Set(checks.filter(([name]) => !name.startsWith("handler")).map(([name]) => name));
  for (const [name, fn] of checks) {
    if (!hasSchema && schemaChecks.has(name)) {
      failures += 1;
      console.log("FAIL", name, "- module does not export the strict deletion schema (pre-fix)");
      continue;
    }
    try {
      await fn();
      console.log("OK", name);
    } catch (error) {
      failures += 1;
      console.log("FAIL", name, "-", error.message);
    }
  }
  console.log(failures === 0 ? "all deletion-evidence checks passed" : `${failures} deletion-evidence checks failed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});