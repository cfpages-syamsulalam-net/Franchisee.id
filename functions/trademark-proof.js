// /functions/trademark-proof.js
// Slim Pages Functions edge handler for Part 2b brand ownership proof (pyHanko architecture).
// ZERO PDF parsing, ZERO ASN.1/CMS/X.509/CRL, ZERO letter generation, ZERO inline verification.
// Uses native Web Crypto (`crypto.subtle.digest` for upload SHA-256 and RS256 OIDC JWT verification
// for the protected scheduled GitHub Actions pyHanko job).

import { sanitizeBody } from "./_sanitize.js";
import { requireD1User, authErrorResponse } from "./_clerk-auth.js";
import { JsonBoundaryError, parseStrictJsonObject } from "./_strict-json.js";
import { randomId } from "./_dashboard-utils.js";
import { PUBLIC_LISTING_PREDICATE } from "../src/lib/public-predicate.mjs";
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import {
  BRAND_PROOF_SITE_ID,
  EVIDENCE_MODE,
  LETTER_PROFILE,
  canonicalRegistration,
  BUDGET,
  REASON_USER_MESSAGES,
  addDaysIso,
  addHoursIso,
  bytesToHex,
  canonicalSnapshotDigest,
  commitBadgeGrant,
  commitCertificateStageResult,
  CAPACITY_CONFIRMED_SQL,
  isCapacityConfirmed,
  consumeAdmissionBudget,
  createCallBudget,
  drainBrandProofFileCleanup,
  expireDueBrandProofs,
  isFullPublicListing,
  loadActiveProofControl,
  loadListingForProof,
  lookupDeliveryStatusBatch,
  leaseOperationId,
  isValidLeaseResult,
  leaseResultFingerprint,
  ACCOUNT_NOT_BLOCKED_SQL,
  proofVersionToken,
  purgeRetiredProofSummaries,
  qualifiedPolicyGuardSql,
  commitAttemptStatements,
  confirmedWriteStatement,
  dropPreparationStatement,
  isContention,
  obsoleteAttemptStatement,
  reserveAndCreateFileSlot,
  startQuotaRefusal,
  startQuotaStatements,
  sanitizeBoundedReasonCode,
  sha256HexAsync,
  sqlNowIso,
} from "./_brand-proof-core.js";
import { policyVersions } from "../src/lib/brand-proof-versions.mjs";
import {
  OPEN_CHECKS_SQL, acceptedCutoff, canBook, immediateDue, isReady, planUpload, planValidUntil, returnWindow, runCutoff,
} from "./_brand-proof-schedule.js";
import { claimAttempt, recoverExpiredAttempts, reservationLink, settleAttempt } from "./_brand-proof-attempts.js";
import {
  PREPARED_CONTENT_TYPE, PREPARED_HEADER_BYTES, bindPreparationStatement, checkPrepared, resumePreparation,
  splitPreparedBody,
} from "./_brand-proof-preparation.js";

const MAX_JSON_BYTES = 64 * 1024; // small lease metadata & result JSON only (binary streams carry PDFs; F01)
const MAX_APPLICANT_JSON_BYTES = 16 * 1024;
const PUT_TIMEOUT_MS = 15000;
const ALLOWED_START_KEYS = new Set([
  "action", "purpose", "grant_type", "publication_id", "slug",
  "claimed_registration_number", "claimed_class",
]);
const ALLOWED_SIMPLE_ACTION_KEYS = new Set(["action", "proof_id", "reason"]);
const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_OIDC_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";

function noStoreJson(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed() {
  return noStoreJson({ success: false, error: "METHOD_NOT_ALLOWED" }, 405, { Allow: "GET, POST" });
}

function noStoreAuthError(err) {
  const res = authErrorResponse(err);
  if (!res) return null;
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "no-store, private");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(res.body, { status: res.status, headers });
}

export async function onRequestPut() { return methodNotAllowed(); }
export async function onRequestPatch() { return methodNotAllowed(); }
export async function onRequestDelete() { return methodNotAllowed(); }

function checkSameOrigin(request) {
  let reqOrigin;
  try { reqOrigin = new URL(request.url).origin; } catch { return false; }
  const originHeader = request.headers.get("origin");
  if (!originHeader) return false;
  try { return new URL(originHeader).origin === reqOrigin; } catch { return false; }
}

function randomHex(bytesLen = 16) {
  const buf = new Uint8Array(bytesLen);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

function hasScopedFranchisorRole(actor) {
  return Array.isArray(actor?.roles) && actor.roles.some(
    (r) => r && r.role === "franchisor" && (r.scope_type === "network" || r.site_id === BRAND_PROOF_SITE_ID),
  );
}

function isActorActive(actor) {
  return Boolean(actor && actor.id && (actor.status || "active") === "active");
}

// Removal of a listing on brand evidence does not exist. This refusal does not depend on any database switch.
function takedownRefused() {
  return noStoreJson({ success: false, error: "TAKEDOWN_DISABLED", message: REASON_USER_MESSAGES.disabled }, 403);
}

function isNameMatchProof(proof) {
  return Boolean(proof) && proof.purpose === "badge" && proof.grant_type === "owner" && proof.evidence_mode === EVIDENCE_MODE;
}

// A revision of another purpose or evidence mode is finished history: nothing new is done with it.
function unsupportedRevision(proof) {
  return proof.purpose === "takedown"
    ? takedownRefused()
    : noStoreJson({ success: false, error: "POLICY_CHANGED", message: REASON_USER_MESSAGES.stale_snapshot }, 409);
}

function requirePrivateBucket(env) {
  if (!env || !env.BRAND_PROOF_PRIVATE_BUCKET || typeof env.BRAND_PROOF_PRIVATE_BUCKET.put !== "function") {
    return null;
  }
  return env.BRAND_PROOF_PRIVATE_BUCKET;
}

function assertOnlyKeys(obj, allowedSet) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new JsonBoundaryError("UNEXPECTED_FIELD", `Kolom tidak dikenali: ${key}`, 400, key);
    }
  }
}

async function readJsonTextBounded(request, maxBytes = MAX_APPLICANT_JSON_BYTES) {
  const cl = request.headers.get("content-length");
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
    throw new JsonBoundaryError("JSON_TOO_LARGE", "Permintaan terlalu besar.", 413);
  }
  if (!request.body || typeof request.body.getReader !== "function") {
    const t = await request.text();
    if (new TextEncoder().encode(t).length > maxBytes) {
      throw new JsonBoundaryError("JSON_TOO_LARGE", "Permintaan terlalu besar.", 413);
    }
    return t;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new JsonBoundaryError("JSON_TOO_LARGE", "Permintaan terlalu besar.", 413);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof JsonBoundaryError) throw e;
    throw new JsonBoundaryError("JSON_INVALID", "Isi permintaan tidak dapat dibaca.", 400);
  }
  const buf = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { buf.set(c, pos); pos += c.byteLength; }
  return new TextDecoder("utf-8").decode(buf);
}

// With `framed`, the body is the worker's prepared upload: bounded metadata, then the PDF under its own cap.
async function readPdfStreamBounded(request, { framed = false } = {}) {
  const contentType = (request.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
  const cap = BUDGET.MAX_FILE_BYTES + (framed ? PREPARED_HEADER_BYTES : 0);
  if (contentType !== (framed ? PREPARED_CONTENT_TYPE : "application/pdf")) {
    return { ok: false, status: 415, error: "UNSUPPORTED_MEDIA_TYPE", message: "Hanya file PDF murni (application/pdf) yang diterima." };
  }
  const fileNameHeader = request.headers.get("x-proof-filename") || "";
  if (fileNameHeader && !/\.pdf$/i.test(fileNameHeader.trim())) {
    return { ok: false, status: 400, error: "INVALID_EXTENSION", message: "Ekstensi file harus .pdf." };
  }
  const declaredLenRaw = request.headers.get("content-length");
  let declaredLen = null;
  if (declaredLenRaw !== null) {
    if (!/^\d+$/.test(declaredLenRaw.trim())) {
      return { ok: false, status: 400, error: "INVALID_CONTENT_LENGTH", message: "Header Content-Length tidak valid." };
    }
    declaredLen = Number(declaredLenRaw.trim());
    if (declaredLen === 0) return { ok: false, status: 400, error: "PDF_EMPTY", message: REASON_USER_MESSAGES.pdf_empty };
    if (declaredLen > cap) return { ok: false, status: 413, error: "PDF_TOO_LARGE", message: REASON_USER_MESSAGES.pdf_too_large };
  }

  let bytes;
  if (declaredLen !== null || !request.body || typeof request.body.getReader !== "function") {
    // A declared length inside the cap: one native read. Collecting pieces costs several times the processing time.
    try {
      bytes = new Uint8Array(await request.arrayBuffer());
    } catch {
      return { ok: false, status: 400, error: "UPLOAD_INTERRUPTED", message: "Unggahan terputus. Coba lagi." };
    }
  } else {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel();
          return { ok: false, status: 413, error: "PDF_TOO_LARGE", message: REASON_USER_MESSAGES.pdf_too_large };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, status: 400, error: "UPLOAD_INTERRUPTED", message: "Unggahan terputus. Coba lagi." };
    }
    bytes = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { bytes.set(c, pos); pos += c.byteLength; }
  }

  if (bytes.length === 0) return { ok: false, status: 400, error: "PDF_EMPTY", message: REASON_USER_MESSAGES.pdf_empty };
  if (bytes.length > cap) return { ok: false, status: 413, error: "PDF_TOO_LARGE", message: REASON_USER_MESSAGES.pdf_too_large };
  if (declaredLen !== null && bytes.length !== declaredLen) {
    return { ok: false, status: 400, error: "LENGTH_MISMATCH", message: "Ukuran file tidak sesuai header." };
  }
  let metadata = null;
  if (framed) {
    const split = splitPreparedBody(bytes);
    if (!split.ok) return split;
    ({ metadata, pdf: bytes } = split);
    if (bytes.length === 0) return { ok: false, status: 400, error: "PDF_EMPTY", message: REASON_USER_MESSAGES.pdf_empty };
    if (bytes.length > BUDGET.MAX_FILE_BYTES) return { ok: false, status: 413, error: "PDF_TOO_LARGE", message: REASON_USER_MESSAGES.pdf_too_large };
  }
  // Enforce PDF magic BEFORE touching R2!
  const magic = new TextDecoder("latin1").decode(bytes.subarray(0, 5));
  if (magic !== "%PDF-") {
    return { ok: false, status: 400, error: "PDF_BAD_MAGIC", message: REASON_USER_MESSAGES.pdf_bad_magic };
  }
  return { ok: true, bytes, metadata };
}

function base64UrlDecode(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function putWithDeadline(bucket, key, bytes, opts, timeoutMs = PUT_TIMEOUT_MS) {
  let timer = null;
  let timedOut = false;
  const conditionalOpts = { ...(opts || {}), onlyIf: { etagDoesNotMatch: "*" } };
  const putPromise = Promise.resolve().then(() => bucket.put(key, bytes, conditionalOpts));
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("PUT_TIMEOUT"));
      }, timeoutMs);
    });
    const result = await Promise.race([putPromise, timeoutPromise]);
    return { settled: true, timedOut: false, result, error: null, putPromise };
  } catch (error) {
    return { settled: !timedOut, timedOut, result: null, error, putPromise };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function attachLatePutSettlement(db, fileId, putPromise, waitUntil = null) {
  const settleTask = putPromise.then(
    async (lateRes) => {
      const lateVersion = lateRes?.version || lateRes?.etag || null;
      const nowIso = sqlNowIso();
      await db
        .prepare(
          `UPDATE brand_proof_files
           SET state = 'delete_pending',
               object_version = CASE WHEN sha256 = 'purged' THEN NULL ELSE COALESCE(?, object_version) END,
               purge_due_at = ?,
               last_error = COALESCE(last_error, 'put_timeout_late_settled'),
               updated_at = ?
           WHERE id = ? AND state = 'put_in_flight'`,
        )
        .bind(lateVersion, nowIso, nowIso, fileId)
        .run();
    },
    async () => {
      const nowIso = sqlNowIso();
      await db
        .prepare(
          `UPDATE brand_proof_files
           SET state = 'delete_pending',
               purge_due_at = ?,
               last_error = 'put_failed',
               updated_at = ?
           WHERE id = ? AND state = 'put_in_flight'`,
        )
        .bind(nowIso, nowIso, fileId)
        .run();
    },
  ).catch(() => {});
  if (typeof waitUntil === "function") {
    try { waitUntil(settleTask); } catch { /* ignore */ }
  }
  return settleTask;
}

// Verify short-lived GitHub Actions OIDC JWT (RS256) restricted by issuer,
// audience, repository, trusted ref, and workflow path. Never accepts a static
// shared secret in production!
export async function verifyWorkerOidcJwt(authHeader, env, nowSec = Math.floor(Date.now() / 1000)) {
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return { ok: false, error: "OIDC_MISSING" };
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "OIDC_MALFORMED" };

  const expectedAud = env.BRAND_PROOF_OIDC_AUDIENCE || "https://franchisee.id/trademark-proof";
  const expectedRepo = env.BRAND_PROOF_OIDC_REPOSITORY || "";
  const expectedRef = env.BRAND_PROOF_OIDC_REF || "refs/heads/main";
  const expectedWorkflow = env.BRAND_PROOF_OIDC_WORKFLOW_REF || "";
  const expectedIssuer = env.BRAND_PROOF_OIDC_ISSUER || GITHUB_OIDC_ISSUER;
  if (!expectedRepo || !expectedWorkflow) return { ok: false, error: "OIDC_NOT_CONFIGURED" };

  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder("utf-8").decode(base64UrlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder("utf-8").decode(base64UrlDecode(parts[1])));
  } catch {
    return { ok: false, error: "OIDC_MALFORMED" };
  }
  if (header?.alg !== "RS256" || !header?.kid) return { ok: false, error: "OIDC_ALG_FORBIDDEN" };
  if (claims?.iss !== expectedIssuer) return { ok: false, error: "OIDC_ISSUER_MISMATCH" };
  const audOk = Array.isArray(claims?.aud) ? claims.aud.includes(expectedAud) : claims?.aud === expectedAud;
  if (!audOk) return { ok: false, error: "OIDC_AUD_MISMATCH" };
  if (claims?.repository !== expectedRepo) return { ok: false, error: "OIDC_REPO_MISMATCH" };
  if (claims?.ref !== expectedRef) return { ok: false, error: "OIDC_REF_MISMATCH" };
  if (claims?.job_workflow_ref !== expectedWorkflow) return { ok: false, error: "OIDC_WORKFLOW_MISMATCH" };
  if (typeof claims?.exp !== "number" || nowSec > claims.exp + 30) return { ok: false, error: "OIDC_EXPIRED" };
  if (typeof claims?.nbf === "number" && nowSec + 30 < claims.nbf) return { ok: false, error: "OIDC_NOT_YET_VALID" };

  let jwks;
  if (env.BRAND_PROOF_OIDC_JWKS_JSON) {
    try { jwks = JSON.parse(env.BRAND_PROOF_OIDC_JWKS_JSON); } catch { return { ok: false, error: "OIDC_JWKS_INVALID" }; }
  } else {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(GITHUB_OIDC_JWKS_URL, { signal: ctrl.signal });
        if (!res.ok) return { ok: false, error: "OIDC_JWKS_UNAVAILABLE" };
        jwks = await res.json();
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { ok: false, error: "OIDC_JWKS_UNAVAILABLE" };
    }
  }
  const jwk = Array.isArray(jwks?.keys) ? jwks.keys.find((k) => k && k.kid === header.kid && k.kty === "RSA") : null;
  if (!jwk) return { ok: false, error: "OIDC_KEY_NOT_FOUND" };
  try {
    const key = await globalThis.crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    );
    const sigBytes = base64UrlDecode(parts[2]);
    const signedInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const valid = await globalThis.crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, signedInput);
    if (!valid) return { ok: false, error: "OIDC_SIGNATURE_INVALID" };
  } catch {
    return { ok: false, error: "OIDC_SIGNATURE_INVALID" };
  }
  return { ok: true, claims };
}

async function publicSafeProofProjection(row, deliveryStatus = "none") {
  return {
    id: row.id,
    purpose: row.purpose,
    grant_type: row.grant_type,
    evidence_mode: row.evidence_mode || null,
    publication_id: row.publication_id,
    franchise_id: row.franchise_id,
    slug: row.target_slug,
    state: row.state,
    reason_code: row.reason_code || null,
    reason_message: row.reason_code ? (REASON_USER_MESSAGES[row.reason_code] || "Belum dapat diperiksa.") : null,
    version: await proofVersionToken(row),
    registration_number: row.registration_number || null,
    cert_brand_name: row.cert_brand_name || null,
    cert_class: row.cert_class || null,
    holder_display_name: row.holder_display_name || null,
    protection_start: row.protection_start || null,
    protection_end: row.protection_end || null,
    permission_end: row.permission_end || null,
    upload_deadline_at: row.upload_deadline_at || null,
    ...returnWindow(row),
    decision_at: row.decision_at || null,
    delivery_status: deliveryStatus,
    withdrawal_reason: row.withdrawal_reason || null,
    withdrawn_at: row.withdrawn_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function onRequestGet({ request, env }) {
  try {
    if (!env?.franchise_db) return noStoreJson({ success: false, error: "D1_BINDING_MISSING" }, 503);
    const db = env.franchise_db;
    const adm = await consumeAdmissionBudget(db, { estimatedReads: 6, estimatedWrites: 1 });
    if (!adm.ok) return noStoreJson({ success: false, error: adm.error, retry_at: adm.retryAt }, adm.status);
    const actor = await requireD1User(request, env, db);
    if (!isActorActive(actor)) return noStoreJson({ success: false, error: "ACCOUNT_INACTIVE" }, 403);

    const url = new URL(request.url);
    const action = (url.searchParams.get("action") || "status").trim();

    if (action === "letter") {
      const proofId = (url.searchParams.get("proof_id") || "").trim();
      if (!proofId) return noStoreJson({ success: false, error: "PROOF_ID_REQUIRED" }, 400);
      if (!actor.identity_id) return noStoreJson({ success: false, error: "IDENTITY_REQUIRED" }, 403);
      const proof = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
      if (!proof || proof.requester_user_id !== actor.id || proof.requester_identity_id !== actor.identity_id) {
        return noStoreJson({ success: false, error: "PROOF_NOT_FOUND" }, 404);
      }
      if (!isNameMatchProof(proof)) return unsupportedRevision(proof);
      if (proof.state !== "awaiting_signature") {
        return noStoreJson({ success: false, error: "LETTER_NOT_READY", state: proof.state }, 409);
      }
      const nowIso = sqlNowIso();
      const { hard_deadline_at: hardEnd } = returnWindow(proof);
      if (hardEnd && nowIso > hardEnd) {
        return noStoreJson({ success: false, error: "UPLOAD_DEADLINE_EXPIRED" }, 409);
      }
      const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
      if (!listing || !isFullPublicListing(listing)) {
        return noStoreJson({ success: false, error: "LISTING_NOT_FOUND" }, 404);
      }
      if (!hasScopedFranchisorRole(actor)) return noStoreJson({ success: false, error: "FRANCHISOR_ROLE_REQUIRED" }, 403);
      if (listing.owner_user_id !== actor.id) {
        return noStoreJson({ success: false, error: "NOT_LISTING_OWNER" }, 403);
      }
      const control = await loadActiveProofControl(db, env);
      if (!control.autoEnabled || !control.policy) {
        return noStoreJson({ success: false, error: "PROOF_DISABLED" }, 503);
      }
      const privateBucket = requirePrivateBucket(env);
      if (privateBucket) {
        const baseFile = await db
          .prepare("SELECT object_key, object_version FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter' AND state = 'stored' LIMIT 1")
          .bind(proofId)
          .first();
        if (baseFile && baseFile.object_version) {
          const obj = await privateBucket.get(baseFile.object_key);
          const actualVersion = obj?.version || obj?.etag || null;
          if (!obj || !actualVersion || actualVersion !== baseFile.object_version) {
            return noStoreJson({ success: false, error: "LETTER_VERSION_MISMATCH" }, 409);
          }
          const bodyStream = obj.body || new Uint8Array(await obj.arrayBuffer());
          return new Response(bodyStream, {
            status: 200,
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": `attachment; filename="surat-pernyataan-merek-${proof.id}.pdf"`,
              "Cache-Control": "no-store, private",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
            },
          });
        }
      }
      return noStoreJson({ success: false, error: "LETTER_UNAVAILABLE" }, 404);
    }

    const limitRaw = Number(url.searchParams.get("limit") || "20");
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50 ? limitRaw : 20;
    const offsetRaw = Number(url.searchParams.get("offset") || "0");
    const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 && offsetRaw <= 10000 ? offsetRaw : 0;
    let publicationId = (url.searchParams.get("publication_id") || "").trim();
    const targetSlug = (url.searchParams.get("slug") || "").trim();
    if (!publicationId && targetSlug) {
      const publication = await db
        .prepare("SELECT id FROM franchise_site_publications WHERE site_id = ? AND slug = ? LIMIT 1")
        .bind(BRAND_PROOF_SITE_ID, targetSlug)
        .first();
      // An unknown slug matches nothing, never the whole history.
      publicationId = publication?.id || "unknown_publication";
    }

    const control = await loadActiveProofControl(db, env);
    const rows = publicationId
      ? await db
        .prepare(
          `SELECT * FROM brand_proofs
           WHERE requester_user_id = ? AND site_id = ? AND publication_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(actor.id, BRAND_PROOF_SITE_ID, publicationId, limit, offset)
        .all()
      : await db
        .prepare(
          `SELECT * FROM brand_proofs
           WHERE requester_user_id = ? AND site_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(actor.id, BRAND_PROOF_SITE_ID, limit, offset)
        .all();

    const rawRows = rows.results || [];
    const receiptIds = rawRows
      .filter((r) => ["granted", "withdrawn", "expired", "invalidated", "hidden", "erased"].includes(r.state))
      .map((r) => r.id);
    const deliveryMap = await lookupDeliveryStatusBatch(db, receiptIds);
    const items = [];
    for (const row of rawRows) {
      items.push(await publicSafeProofProjection(row, deliveryMap.get(row.id) || "none"));
    }

    return noStoreJson({
      success: true,
      auto_enabled: control.autoEnabled,
      items,
      limit,
      offset,
    });
  } catch (err) {
    const authRes = noStoreAuthError(err);
    if (authRes) return authRes;
    return noStoreJson({ success: false, error: "PROOF_REQUEST_FAILED" }, 500);
  }
}

function refusedAdmission(adm) {
  return noStoreJson({ success: false, error: adm.error, retry_at: adm.retryAt }, adm.status);
}

// A same-origin cancellation from a signed-in, active account, or null. Reads nothing else.
async function authenticatedCancel(request, env, db) {
  try {
    if (!checkSameOrigin(request)) return null;
    if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return null;
    const body = sanitizeBody(parseStrictJsonObject(await readJsonTextBounded(request, MAX_APPLICANT_JSON_BYTES), { maxBytes: MAX_APPLICANT_JSON_BYTES }));
    if (body.action !== "cancel") return null;
    assertOnlyKeys(body, ALLOWED_SIMPLE_ACTION_KEYS);
    const actor = await requireD1User(request, env, db);
    return isActorActive(actor) ? { actor, body } : null;
  } catch {
    return null;
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const waitUntil = typeof context?.waitUntil === "function" ? context.waitUntil.bind(context) : null;
  try {
    if (!env?.franchise_db) return noStoreJson({ success: false, error: "D1_BINDING_MISSING" }, 503);
    const db = env.franchise_db;

    // Protected scheduled GitHub Actions worker requests authenticate via OIDC JWT.
    if (request.headers.get("x-brand-proof-worker") === "1") {
      const oidc = await verifyWorkerOidcJwt(request.headers.get("authorization"), env);
      const upload = request.headers.get("x-proof-action") === "upload_base_letter";
      let body = null;
      let workerAction = "";
      if (oidc.ok && !upload) {
        try {
          body = parseStrictJsonObject(await readJsonTextBounded(request, MAX_JSON_BYTES), { maxBytes: MAX_JSON_BYTES });
          workerAction = typeof body.action === "string" ? body.action.trim() : "";
        } catch (err) {
          const counted = await consumeAdmissionBudget(db, { estimatedReads: 1, estimatedWrites: 1 });
          if (!counted.ok) return refusedAdmission(counted);
          throw err;
        }
      }
      // Only cleanup may use the last requests; every other worker call is ordinary traffic (F13).
      const maintenance = workerAction === "maintenance_tick";
      const adm = await consumeAdmissionBudget(db, {
        estimatedReads: oidc.ok ? 8 : 1,
        estimatedWrites: upload ? 4 : 2,
        lane: maintenance ? "maintenance" : "intake",
      });
      if (!adm.ok) return refusedAdmission(adm);
      if (!oidc.ok) return noStoreJson({ success: false, error: "WORKER_UNAUTHORIZED", reason: oidc.error }, 403);
      if (upload) return await handleWorkerBaseLetterUpload(db, env, request, waitUntil);
      return await handleWorkerLeaseAction(db, env, body);
    }

    const url = new URL(request.url);
    const queryAction = (url.searchParams.get("action") || "").trim();
    const uploading = queryAction === "upload_certificate" || queryAction === "upload_signed_letter";
    const adm = await consumeAdmissionBudget(db, { estimatedReads: uploading ? 8 : 6, estimatedWrites: uploading ? 4 : 2 });
    if (!adm.ok) {
      // Past the intake ceiling only a signed-in cancellation goes on, in its own lane below the maintenance floor.
      const cancel = adm.status === 429 && !uploading ? await authenticatedCancel(request, env, db) : null;
      if (!cancel) return refusedAdmission(adm);
      const reserved = await consumeAdmissionBudget(db, { estimatedReads: 6, estimatedWrites: 2, lane: "cancel" });
      if (!reserved.ok) return refusedAdmission(reserved);
      return await handleCancelProof(db, cancel.actor, cancel.body);
    }

    if (!checkSameOrigin(request)) return noStoreJson({ success: false, error: "SAME_ORIGIN_REQUIRED" }, 403);

    if (uploading) {
      const actor = await requireD1User(request, env, db);
      if (!isActorActive(actor)) return noStoreJson({ success: false, error: "ACCOUNT_INACTIVE" }, 403);
      const proofId = (url.searchParams.get("proof_id") || "").trim();
      if (!proofId) return noStoreJson({ success: false, error: "PROOF_ID_REQUIRED" }, 400);
      return await handlePdfUpload(db, env, request, actor, proofId, queryAction, waitUntil);
    }

    const contentType = (request.headers.get("content-type") || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return noStoreJson({ success: false, error: "UNSUPPORTED_MEDIA_TYPE" }, 415);
    }
    const body = sanitizeBody(parseStrictJsonObject(await readJsonTextBounded(request, MAX_APPLICANT_JSON_BYTES), { maxBytes: MAX_APPLICANT_JSON_BYTES }));
    const action = typeof body.action === "string" ? body.action.trim() : "";

    const actor = await requireD1User(request, env, db);
    if (!isActorActive(actor)) return noStoreJson({ success: false, error: "ACCOUNT_INACTIVE" }, 403);

    if (action === "start") {
      if (body.purpose === "takedown") return takedownRefused();
      if (body.grant_type === "licensee") return noStoreJson({ success: false, error: "GRANT_TYPE_UNSUPPORTED" }, 400);
      assertOnlyKeys(body, ALLOWED_START_KEYS);
      return await handleStartProof(db, env, actor, body);
    }
    if (action === "cancel") {
      assertOnlyKeys(body, ALLOWED_SIMPLE_ACTION_KEYS);
      return await handleCancelProof(db, actor, body);
    }
    if (action === "replace") {
      assertOnlyKeys(body, ALLOWED_SIMPLE_ACTION_KEYS);
      return await handleCancelProof(db, actor, { ...body, replace: true });
    }
    if (action === "request_inspection") {
      return noStoreJson({ success: false, error: "INSPECTION_UNAVAILABLE" }, 410);
    }
    return noStoreJson({ success: false, error: "UNKNOWN_ACTION" }, 400);
  } catch (err) {
    if (err instanceof JsonBoundaryError) {
      return noStoreJson({ success: false, error: err.code, message: err.message }, err.status || 400);
    }
    const authRes = noStoreAuthError(err);
    if (authRes) return authRes;
    return noStoreJson({ success: false, error: "PROOF_REQUEST_FAILED" }, 500);
  }
}

async function handleStartProof(db, env, actor, body) {
  if (body.purpose !== "badge") return noStoreJson({ success: false, error: "INVALID_PURPOSE" }, 400);
  if (body.grant_type !== "owner") return noStoreJson({ success: false, error: "INVALID_GRANT_TYPE" }, 400);
  const purpose = "badge";

  // Require resolved active home identity (F03)
  if (!actor.identity_id) {
    return noStoreJson({ success: false, error: "IDENTITY_REQUIRED" }, 403);
  }

  // Requires explicit SCOPED franchisor role (no sibling-only role, no admin/staff override!)
  if (!hasScopedFranchisorRole(actor)) {
    return noStoreJson({ success: false, error: "FRANCHISOR_ROLE_REQUIRED" }, 403);
  }

  const listing = await loadListingForProof(db, {
    publicationId: typeof body.publication_id === "string" ? body.publication_id.trim() : null,
    slug: typeof body.slug === "string" ? body.slug.trim() : null,
  });
  if (!listing || !isFullPublicListing(listing)) {
    return noStoreJson({ success: false, error: "LISTING_NOT_FOUND" }, 404);
  }

  if (listing.owner_user_id !== actor.id) {
    return noStoreJson({ success: false, error: "NOT_LISTING_OWNER" }, 403);
  }

  let control = await loadActiveProofControl(db, env);
  if (!control.autoEnabled || !control.policy) {
    return noStoreJson({ success: false, error: "PROOF_DISABLED", message: REASON_USER_MESSAGES.disabled }, 503);
  }
  if (!control.capacityConfirmed) return capacityRefused();
  const claimedReg = typeof body.claimed_registration_number === "string" ? body.claimed_registration_number.trim() : "";
  const claimedClassRaw = typeof body.claimed_class === "string" ? body.claimed_class.trim() : "";
  if (!/^IDM\d{6,12}$/i.test(claimedReg)) {
    return noStoreJson({ success: false, error: "INVALID_REGISTRATION_NUMBER", message: "Masukkan nomor registrasi DJKI yang valid (mis. IDM000123456)." }, 400);
  }
  if (!/^\d{1,2}$/.test(claimedClassRaw)) {
    return noStoreJson({ success: false, error: "INVALID_CLASS", message: "Masukkan kelas merek Nice yang valid (1-45)." }, 400);
  }
  const classNum = Number(claimedClassRaw);
  if (!Number.isInteger(classNum) || classNum < 1 || classNum > 45) {
    return noStoreJson({ success: false, error: "INVALID_CLASS", message: "Kelas merek Nice harus antara 1 sampai 45." }, 400);
  }

  // Neither an account, identity, listing or owner that changed since it was read, nor an owner who is not active.
  const listingHoldsSql = `EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
    AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = ? AND ui.user_id = ? AND ui.revoked_at IS NULL)
    AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id
                WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id IS ? AND ${PUBLIC_LISTING_PREDICATE}
                  AND (f.owner_user_id IS NULL
                       OR EXISTS (SELECT 1 FROM users t WHERE t.id = f.owner_user_id AND t.status = 'active')))`;
  const listingParams = [
    actor.id, actor.identity_id, actor.id,
    listing.franchise_id, listing.publication_id, BRAND_PROOF_SITE_ID, listing.owner_user_id ?? null,
  ];
  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;

  // Planned from one queue generation, readiness and policy, and booked only while they still hold, with the quota and
  // the revision in the same batch. A change in between is planned again once; after that intake pauses.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1) control = await loadActiveProofControl(db, env);
    if (!control.autoEnabled || !control.policy) {
      return noStoreJson({ success: false, error: "PROOF_DISABLED", message: REASON_USER_MESSAGES.disabled }, 503);
    }
    const now = new Date();
    const nowIso = sqlNowIso(now);
    const queue = await readQueue(db);
    if (!isReady(queue?.last_ready_at, now)) return queuePaused();
    if (!canBook(await readOpenChecks(db, now), now)) return queuePaused();
    const plan = planGuard(queue.queue_generation, now);

    const quota = startQuotaStatements(db, actor.id, { now, estimatedReads: 100 });
    const uploadDeadlineAt = addHoursIso(now, BUDGET.UPLOAD_WINDOW_HOURS);
    const proofId = `bp_${randomId()}`;
    const snapshotDigest = await canonicalSnapshotDigest({
      ...listing,
      policy_version: control.policy.policy_version,
      activation_version: control.activationVersion,
      purpose,
    });
    try {
      await db.batch([
        ...quota.statements,
        ...commitGuardStatements(
          db,
          decisionToken(),
          `${plan.sql} AND EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = ?
             AND c.last_ready_at IS ? AND c.auto_enabled = 1 AND c.activation_version = ? AND c.active_policy_version = ?
             AND ${qualifiedPolicyGuardSql("c")})`,
          [
            ...plan.params, BRAND_PROOF_SITE_ID, queue.last_ready_at, control.activationVersion,
            control.policy.policy_version, control.policy.policy_version, allowTestPins,
          ],
        ),
        ...commitGuardStatements(db, decisionToken(), listingHoldsSql, listingParams),
        db.prepare(
          `INSERT OR IGNORE INTO brand_proof_generations (site_id, publication_id, franchise_id, generation, updated_at)
           VALUES (?, ?, ?, 1, ?)`,
        ).bind(BRAND_PROOF_SITE_ID, listing.publication_id, listing.franchise_id, nowIso),
        db.prepare(
          `INSERT INTO brand_proofs (
             id, purpose, site_id, publication_id, franchise_id, requester_user_id,
             requester_identity_id, target_owner_user_id, target_slug, material_generation,
             snapshot_digest, grant_type, state, upload_deadline_at, policy_version,
             activation_version, claimed_registration_number, claimed_class, evidence_mode,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT generation FROM brand_proof_generations WHERE site_id = ? AND publication_id = ?), ?, ?, 'started', ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          proofId, purpose, BRAND_PROOF_SITE_ID, listing.publication_id, listing.franchise_id, actor.id,
          actor.identity_id, listing.owner_user_id || null, listing.slug,
          BRAND_PROOF_SITE_ID, listing.publication_id, snapshotDigest, "owner", uploadDeadlineAt,
          control.policy.policy_version, control.activationVersion,
          claimedReg, String(classNum).padStart(2, "0"), EVIDENCE_MODE,
          nowIso, nowIso,
        ),
      ]);
    } catch (err) {
      // The batch is all or nothing: a refusal leaves no quota charged and no revision.
      if (/UNIQUE|uq_brand_proofs_open_revision/i.test(String(err))) {
        return noStoreJson({ success: false, error: "OPEN_REVISION_EXISTS", message: "Masih ada revisi pemeriksaan yang belum selesai untuk penawaran ini." }, 409);
      }
      if (!/review_commit_guards|CHECK constraint/i.test(String(err))) throw err;
      if (!(await isCapacityConfirmed(db))) return capacityRefused();
      const reason = await startQuotaRefusal(db, quota);
      if (reason) {
        return noStoreJson({
          success: false,
          error: "QUOTA_EXCEEDED",
          reason,
          retry_at: `${quota.day}T23:59:59Z`,
          message: REASON_USER_MESSAGES.quota_exceeded,
        }, 429);
      }
      const holds = await db.prepare(`SELECT CASE WHEN ${listingHoldsSql} THEN 1 ELSE 0 END AS ok`).bind(...listingParams).first();
      if (Number(holds?.ok) !== 1) {
        return noStoreJson({ success: false, error: "LISTING_CHANGED", message: "Akun atau penawaran berubah saat diproses. Muat ulang halaman lalu coba lagi." }, 409);
      }
      continue; // the queue, readiness or policy moved
    }

    const created = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
    return noStoreJson({ success: true, proof: await publicSafeProofProjection(created) }, 201);
  }
  return queuePaused();
}

function queuePaused() {
  return noStoreJson({
    success: false,
    error: "QUEUE_PAUSED",
    message: "Pemeriksaan sedang dijeda karena antrean belum dapat diselesaikan tepat waktu. Silakan coba lagi nanti.",
  }, 503);
}

// One plan is made from the queue's generation, read first so that a later change is caught, and the open checks.
function readQueue(db) {
  return db.prepare("SELECT queue_generation, last_ready_at FROM brand_proof_control WHERE control_key = ?")
    .bind(BRAND_PROOF_SITE_ID).first();
}

async function readOpenChecks(db, now) {
  return (await db.prepare(OPEN_CHECKS_SQL).bind(sqlNowIso(now)).all()).results || [];
}

// What a batch must still find to commit a plan: the queue it was made from, inside the time it holds. It goes before
// the write of the proof, which moves the generation on.
function planGuard(generation, now) {
  return {
    sql: "EXISTS (SELECT 1 FROM brand_proof_control q WHERE q.control_key = ? AND q.queue_generation = ?) AND datetime('now') < ?",
    params: [BRAND_PROOF_SITE_ID, Number(generation), planValidUntil(now)],
  };
}

const isPastTarget = (proof, now) => {
  const { target_at: target } = returnWindow(proof);
  return Boolean(target && sqlNowIso(now) > target);
};

// Plans a file handed in after the target, or a signed letter at any time. `guard` and `eligibleAt`: it fits, queue it
// as due then and commit only under the guard. `busy`: an early letter has no place for now. `closed`: a late file
// cannot fit, and the revision is retired. None of these: something changed before the retirement could commit.
// `stored` is the object the storage has acknowledged, when there is one.
async function planReturn(db, proof, now, stored = null) {
  const queue = await readQueue(db);
  const rows = await readOpenChecks(db, now);
  const guard = planGuard(queue?.queue_generation, now);
  const { kind, eligibleAt } = planUpload(rows, proof, now);
  if (kind === "accept") return { guard, eligibleAt };
  if (kind === "busy") return { busy: true };
  return { closed: await retireUnschedulable(db, proof, guard, now, stored) };
}

// Said only once the retirement is committed. It names the revision, so that the page can end that send.
function returnWindowClosed(proofId) {
  return noStoreJson({
    success: false,
    error: "RETURN_WINDOW_CLOSED",
    proof_id: proofId,
    state: "unverified",
    reason_code: "return_window_closed",
    message: REASON_USER_MESSAGES.return_window_closed,
  }, 409);
}

const isRetiredForReturn = (proof) => proof?.state === "unverified" && proof.reason_code === "return_window_closed";

function queueBusy() {
  return noStoreJson({
    success: false,
    error: "QUEUE_BUSY",
    message: 'Antrean pemeriksaan sedang berubah dan berkas belum diterima. Tekan "Coba lagi", lalu unggah lagi.',
  }, 503);
}

function capacityRefused() {
  return noStoreJson({
    success: false,
    error: "CAPACITY_UNCONFIRMED",
    message: "Pemeriksaan sedang dijeda karena kapasitas harian belum dikonfirmasi. Silakan coba lagi nanti.",
  }, 503);
}

async function handlePdfUpload(db, env, request, actor, proofId, action, waitUntil = null) {
  if (!actor.identity_id) {
    return noStoreJson({ success: false, error: "IDENTITY_REQUIRED" }, 403);
  }
  const proof = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
  if (!proof || proof.requester_user_id !== actor.id || proof.requester_identity_id !== actor.identity_id) {
    return noStoreJson({ success: false, error: "PROOF_NOT_FOUND" }, 404);
  }
  const nowCheck = new Date();
  const nowCheckIso = sqlNowIso(nowCheck);
  const { hard_deadline_at: hardEnd } = returnWindow(proof);
  if (hardEnd && nowCheckIso > hardEnd) {
    return noStoreJson({ success: false, error: "UPLOAD_DEADLINE_EXPIRED", reason_code: "letter_expired", message: REASON_USER_MESSAGES.letter_expired }, 409);
  }
  const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
  if (!listing || !isFullPublicListing(listing)) return noStoreJson({ success: false, error: "LISTING_NOT_FOUND" }, 404);
  if (!isNameMatchProof(proof)) return unsupportedRevision(proof);
  if (!hasScopedFranchisorRole(actor)) return noStoreJson({ success: false, error: "FRANCHISOR_ROLE_REQUIRED" }, 403);
  if (listing.owner_user_id !== actor.id) return noStoreJson({ success: false, error: "NOT_LISTING_OWNER" }, 403);
  const control = await loadActiveProofControl(db, env);
  if (!control.autoEnabled || !control.policy) {
    return noStoreJson({ success: false, error: "PROOF_DISABLED", message: REASON_USER_MESSAGES.disabled }, 503);
  }
  if (!control.capacityConfirmed) return capacityRefused();
  if (proof.policy_version && proof.policy_version !== control.policy.policy_version) {
    return noStoreJson({ success: false, error: "POLICY_CHANGED", message: REASON_USER_MESSAGES.disabled }, 409);
  }

  const role = action === "upload_certificate" ? "certificate" : "signed_letter";
  const expectedFrom = role === "certificate" ? "started" : "awaiting_signature";
  const nextStage = role === "certificate" ? "certificate_check" : "letter_check";
  if (proof.state !== expectedFrom) {
    return noStoreJson({ success: false, error: "INVALID_STAGE", state: proof.state }, 409);
  }
  // After the target the queue is planned again: a file no run can still finish is not taken. This refuses before the
  // storage write; the plan that counts is made again after it.
  for (let attempt = 1, current = proof; isPastTarget(current, new Date()); attempt += 1) {
    const plan = await planReturn(db, current, new Date());
    if (plan.guard) break;
    if (plan.closed) return returnWindowClosed(proofId);
    current = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
    if (isRetiredForReturn(current)) return returnWindowClosed(proofId);
    if (current?.state !== expectedFrom) return noStoreJson({ success: false, error: "INVALID_STAGE", state: current?.state }, 409);
    if (attempt === 2) return queueBusy();
  }

  const privateBucket = requirePrivateBucket(env);
  if (!privateBucket) return noStoreJson({ success: false, error: "PRIVATE_STORAGE_UNAVAILABLE" }, 503);

  // Only live slots block upload — failed/cancelled rows allow safe retry on the same revision (F03/F11).
  const existingSlot = await db
    .prepare("SELECT id FROM brand_proof_files WHERE proof_id = ? AND role = ? AND state IN ('put_in_flight', 'reserved', 'stored') LIMIT 1")
    .bind(proofId, role)
    .first();
  if (existingSlot) return noStoreJson({ success: false, error: "DUPLICATE_FILE_SLOT" }, 409);

  // Stream PDF bounded to 5 MiB + enforce %PDF- magic BEFORE storage reservation or put!
  const readRes = await readPdfStreamBounded(request);
  if (!readRes.ok) {
    return noStoreJson({ success: false, error: readRes.error, message: readRes.message }, readRes.status);
  }
  const pdfBytes = readRes.bytes;

  // Native Web Crypto SHA-256 (zero synchronous JS hash loop!)
  const fileSha256 = await sha256HexAsync(pdfBytes);

  const now = new Date();
  const purgeDueAt = addHoursIso(now, BUDGET.RETENTION_FILE_HOURS);
  const objectKey = `bp/${proof.id}/${role}/${randomHex(16)}.pdf`;
  const fileId = `bpf_${randomId()}`;

  // Atomically reserve storage bytes AND insert the put_in_flight slot together (F13).
  // A duplicate-slot race rolls back the charge automatically -> ZERO leaked bytes!
  const slotRes = await reserveAndCreateFileSlot(db, {
    fileId,
    proofId,
    role,
    objectKey,
    sizeBytes: pdfBytes.length,
    sha256: fileSha256,
    purgeDueAt,
    now,
    requireCapacity: true,
    expected: { state: expectedFrom, requesterUserId: actor.id, identityId: actor.identity_id, targetOwnerUserId: proof.target_owner_user_id },
  });
  if (!slotRes.ok) {
    if (slotRes.reason === "stale_proof") {
      return noStoreJson({ success: false, error: "REVISION_CANCELLED", message: "Revisi sudah dibatalkan atau berubah saat pengunggahan." }, 409);
    }
    if (slotRes.reason === "duplicate_file_slot") {
      return noStoreJson({ success: false, error: "DUPLICATE_FILE_SLOT" }, 409);
    }
    if (slotRes.reason === "capacity_unconfirmed") return capacityRefused();
    return noStoreJson({ success: false, error: "STORAGE_CAP_EXCEEDED", message: REASON_USER_MESSAGES.quota_exceeded }, 429);
  }

  const putOutcome = await putWithDeadline(
    privateBucket,
    objectKey,
    pdfBytes,
    { httpMetadata: { contentType: "application/pdf" } },
    PUT_TIMEOUT_MS,
  );
  const postPutNowIso = sqlNowIso();

  if (putOutcome.timedOut) {
    // Ambiguous write outcome (F12): keep row charged in `put_in_flight` with `cancel_requested_at`
    // until storage actually settles — NEVER prematurely mark deleted!
    await db
      .prepare(
        `UPDATE brand_proof_files
         SET cancel_requested_at = COALESCE(cancel_requested_at, ?),
             last_error = 'put_timeout',
             updated_at = ?
         WHERE id = ? AND state = 'put_in_flight'`,
      )
      .bind(postPutNowIso, postPutNowIso, fileId)
      .run()
      .catch(() => {});
    attachLatePutSettlement(db, fileId, putOutcome.putPromise, waitUntil);
    return noStoreJson({
      success: false,
      error: "PRIVATE_STORAGE_TIMEOUT",
      message: "Unggahan belum selesai disimpan. Silakan coba lagi pada revisi yang sama.",
    }, 504);
  }

  const objVersion = putOutcome.result?.version || putOutcome.result?.etag || null;
  if (!putOutcome.settled || putOutcome.error || !objVersion) {
    // Definitive failure: mark delete_pending so cleanup verifies absence before releasing bytes.
    await db
      .prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_pending', purge_due_at = ?, last_error = 'put_failed', updated_at = ?
         WHERE id = ? AND state = 'put_in_flight'`,
      )
      .bind(postPutNowIso, postPutNowIso, fileId)
      .run()
      .catch(() => {});
    return noStoreJson({
      success: false,
      error: "PRIVATE_STORAGE_WRITE_FAILED",
      message: "Unggahan belum selesai disimpan. Silakan coba lagi pada revisi yang sama.",
    }, 502);
  }

  // Re-verify ALL live visibility, authorization, control, POLICY QUALIFICATION, identity, and
  // cancellation flags against FRESH post-put time inside ONE atomic batch (F03/F12)! The revision, the time and the
  // queue are read again; a plan that moves before the batch is made once more with the same stored object.
  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;
  const ownerRoleSql = `AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = ? AND ur.role = 'franchisor' AND (ur.scope_type = 'network' OR ur.site_id = ?))
       AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id = ? AND ${PUBLIC_LISTING_PREDICATE})`;
  const ownerRoleParams = [actor.id, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.publication_id, BRAND_PROOF_SITE_ID, actor.id];

  // The object is acknowledged and belongs to no accepted send: cleanup removes that version and then releases it.
  const removeStored = () => {
    const at = sqlNowIso();
    return db
      .prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_pending', object_version = CASE WHEN sha256 = 'purged' THEN NULL ELSE ? END, purge_due_at = ?, updated_at = ?
         WHERE id = ? AND state IN ('put_in_flight', 'reserved')`,
      )
      .bind(objVersion, at, at, fileId)
      .run()
      .catch(() => {});
  };
  // Late object after cancellation/transfer/hold/timeout/disable (F03/F12).
  const revisionChanged = async () => {
    await removeStored();
    if (!(await isCapacityConfirmed(db))) return capacityRefused();
    return noStoreJson({ success: false, error: "REVISION_CANCELLED", message: "Revisi sudah dibatalkan atau berubah saat pengunggahan." }, 409);
  };

  let late = false;
  let committed = false;
  try {
    for (let attempt = 1; attempt <= 2 && !committed; attempt += 1) {
      const fresh = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
      if (isRetiredForReturn(fresh)) {
        await removeStored();
        return returnWindowClosed(proofId);
      }
      if (fresh?.state !== expectedFrom) return await revisionChanged();
      const commitNow = new Date();
      const commitNowIso = sqlNowIso(commitNow);
      late = isPastTarget(fresh, commitNow);
      // What was early stays early only for as long as the database agrees at commit. An early certificate needs no
      // plan; a signed letter is planned at any time, because going before its target can push another check out.
      const stillEarly = { sql: "datetime('now') <= COALESCE(?, datetime('now'))", params: [returnWindow(fresh).target_at] };
      let guard = stillEarly;
      let eligibleAt = immediateDue(commitNow);
      if (late || role === "signed_letter") {
        const plan = await planReturn(db, fresh, commitNow, { fileId, objectVersion: objVersion });
        if (plan.closed) return returnWindowClosed(proofId);
        if (plan.busy) break;
        if (!plan.guard) continue;
        eligibleAt = plan.eligibleAt;
        guard = late ? plan.guard : { sql: `${plan.guard.sql} AND ${stillEarly.sql}`, params: [...plan.guard.params, ...stillEarly.params] };
      }

      const batchStmts = [
        ...commitGuardStatements(db, decisionToken(), guard.sql, guard.params),
        db.prepare(
          `UPDATE brand_proofs
           SET state = ?,
               certificate_sha256 = CASE WHEN ? = 'certificate' THEN ? ELSE certificate_sha256 END,
               signed_letter_sha256 = CASE WHEN ? = 'signed_letter' THEN ? ELSE signed_letter_sha256 END,
               next_eligible_at = ?,
               updated_at = ?
           WHERE id = ? AND requester_user_id = ? AND requester_identity_id = ? AND state = ?
             AND material_generation = ? AND activation_version = ? AND policy_version = ?
             AND (upload_deadline_at IS NULL OR upload_deadline_at >= ?)
             AND (challenge_expires_at IS NULL OR challenge_expires_at >= ?)
             AND EXISTS (SELECT 1 FROM brand_proof_files f WHERE f.id = ? AND f.state = 'put_in_flight' AND f.cancel_requested_at IS NULL)`,
        ).bind(
          nextStage, role, fileSha256, role, fileSha256, eligibleAt, commitNowIso,
          proofId, actor.id, actor.identity_id, expectedFrom,
          Number(proof.material_generation), control.activationVersion, control.policy.policy_version, commitNowIso, commitNowIso,
          fileId,
        ),
        db.prepare(
          `UPDATE brand_proof_files
           SET state = 'stored',
               object_version = ?,
               updated_at = ?
           WHERE id = ? AND state = 'put_in_flight' AND cancel_requested_at IS NULL
             AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.requester_user_id = ? AND bp.state = ?)`,
        ).bind(objVersion, commitNowIso, fileId, proofId, actor.id, nextStage),
        ...commitGuardStatements(
          db,
          decisionToken(),
          `${ACCOUNT_NOT_BLOCKED_SQL}
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
           AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = ? AND ui.user_id = ? AND ui.revoked_at IS NULL)
           AND EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = ? AND c.auto_enabled = 1 AND c.activation_version = ? AND c.active_policy_version = ? AND ${qualifiedPolicyGuardSql("c")})
           AND EXISTS (SELECT 1 FROM brand_proof_generations g WHERE g.site_id = ? AND g.publication_id = ? AND g.generation = ?)
           AND EXISTS (SELECT 1 FROM brand_proof_files f WHERE f.id = ? AND f.state = 'stored' AND f.object_version IS NOT NULL)
           AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = ? AND bp.policy_version = ?)
           AND ${CAPACITY_CONFIRMED_SQL}
           ${ownerRoleSql}`,
          [
            actor.id,
            actor.id,
            actor.identity_id, actor.id,
            BRAND_PROOF_SITE_ID, control.activationVersion, control.policy.policy_version,
            control.policy.policy_version, allowTestPins,
            BRAND_PROOF_SITE_ID, proof.publication_id, Number(proof.material_generation),
            fileId,
            proofId, nextStage, control.policy.policy_version,
            BRAND_PROOF_SITE_ID,
            ...ownerRoleParams,
          ],
        ),
      ];

      try {
        const batchRes = await db.batch(batchStmts);
        committed = Number(batchRes[2]?.meta?.changes || 0) >= 1 && Number(batchRes[3]?.meta?.changes || 0) === 1;
      } catch (err) {
        if (!/review_commit_guards|CHECK constraint/i.test(String(err))) throw err;
        // Either the plan no longer holds, and it is made again, or the revision or its owner does not.
        const holds = await db.prepare(`SELECT CASE WHEN ${guard.sql} THEN 1 ELSE 0 END AS ok`).bind(...guard.params).first();
        if (Number(holds?.ok) === 1) return await revisionChanged();
        continue;
      }
      if (!committed) return await revisionChanged();
    }
  } catch (err) {
    // The storage did acknowledge the object: it must not stay marked as an unfinished write.
    await removeStored();
    throw err;
  }

  if (!committed) {
    // Twice something changed before the plan could commit, or an early letter has no place for now. Nothing is claimed
    // closed; the revision stays open.
    await removeStored();
    return queueBusy();
  }

  return noStoreJson({
    success: true,
    queued: true,
    proof_id: proofId,
    state: nextStage,
    late,
    message: `${role === "certificate" ? "Sertifikat sedang diperiksa." : "Surat sedang diperiksa."}${late ? " Batas target sudah lewat." : ""}`,
  }, 202);
}

async function markProofUnverified(db, proof, leaseToken, reasonCode, now = new Date(), result = {}) {
  const safeCode = sanitizeBoundedReasonCode(reasonCode);
  const nowIso = sqlNowIso(now);
  const purgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);
  const proofId = proof.id;
  const fingerprintColumn = proof.state === "certificate_check" ? "stage1_fingerprint" : "stage2_fingerprint";
  const operationColumn = proof.state === "certificate_check" ? "stage1_operation_id" : "stage2_operation_id";
  // What the caller additionally read and requires still to hold before anything is written.
  const guard = result.guard ? commitGuardStatements(db, decisionToken(), result.guard.sql, result.guard.params) : [];
  try {
    const res = await db.batch([
      ...guard,
      db.prepare(
        `UPDATE brand_proofs
         SET state = 'unverified', reason_code = ?, ${operationColumn} = ?, ${fingerprintColumn} = ?,
             lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
             summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
         WHERE id = ? AND lease_token = ? AND state = ? AND lease_expires_at >= ?`,
      ).bind(safeCode, result.operationId, result.requestFingerprint, purgeAt, nowIso, proofId, leaseToken, proof.state, nowIso),
      db.prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
         WHERE proof_id = ? AND state IN ('reserved', 'stored')
           AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'unverified' AND bp.lease_token IS NULL)`,
      ).bind(nowIso, nowIso, proofId, proofId),
      db.prepare(
        `UPDATE brand_proof_files
         SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
         WHERE proof_id = ? AND state = 'put_in_flight'
           AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'unverified' AND bp.lease_token IS NULL)`,
      ).bind(nowIso, nowIso, proofId, proofId),
      ...await commitAttemptStatements(db, { proof, leaseToken, fingerprint: result.requestFingerprint, nowIso }),
      dropPreparationStatement(db, { proofs: "bp.id = ? AND bp.state = 'unverified'", params: [proofId] }),
      ...commitGuardStatements(
        db,
        decisionToken(),
        `EXISTS (SELECT 1 FROM brand_proofs WHERE id = ? AND state = 'unverified' AND lease_token IS NULL AND ${fingerprintColumn} = ?)`,
        [proofId, result.requestFingerprint],
      ),
    ]);
    return Number(res[guard.length]?.meta?.changes || 0) >= 1; // the queue trigger of 0065 adds to the count
  } catch (err) {
    if (!isContention(err)) throw err;
    return false;
  }
}

// No run is left to finish this check in time: the revision ends and its challenge with it, and its files go to
// cleanup, all in one batch. It commits only on the revision and queue the refusal was planned from, and answers true
// only then.
async function retireUnschedulable(db, proof, plan, now, stored = null) {
  const nowIso = sqlNowIso(now);
  try {
    await db.batch([
      ...commitGuardStatements(
        db,
        decisionToken(),
        `EXISTS (SELECT 1 FROM brand_proofs WHERE id = ? AND state = ? AND material_generation = ?) AND ${plan.sql}`,
        [proof.id, proof.state, Number(proof.material_generation), ...plan.params],
      ),
      db.prepare(
        `UPDATE brand_proofs
         SET state = 'unverified', reason_code = 'return_window_closed', next_eligible_at = NULL,
             summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
         WHERE id = ? AND state = ?`,
      ).bind(addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS), nowIso, proof.id, proof.state),
      db.prepare("UPDATE brand_proof_challenges SET expires_at = ? WHERE proof_id = ? AND consumed_at IS NULL AND expires_at > ?")
        .bind(nowIso, proof.id, nowIso),
      // The acknowledged object is removed by its version. A write still unconfirmed stays charged until it settles.
      ...(stored ? [db.prepare(
        `UPDATE brand_proof_files
         SET state = 'delete_pending', object_version = CASE WHEN sha256 = 'purged' THEN NULL ELSE ? END, purge_due_at = ?, updated_at = ?
         WHERE id = ? AND state IN ('put_in_flight', 'reserved')`,
      ).bind(stored.objectVersion, nowIso, nowIso, stored.fileId)] : []),
      db.prepare(
        `UPDATE brand_proof_files SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
         WHERE proof_id = ? AND state IN ('reserved', 'stored')`,
      ).bind(nowIso, nowIso, proof.id),
      db.prepare(
        `UPDATE brand_proof_files SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
         WHERE proof_id = ? AND state = 'put_in_flight'`,
      ).bind(nowIso, nowIso, proof.id),
      obsoleteAttemptStatement(db, { proofs: "bp.id = ?", params: [proof.id], nowIso }),
      dropPreparationStatement(db, { proofs: "bp.id = ?", params: [proof.id] }),
    ]);
  } catch (err) {
    if (!isContention(err)) throw err;
    return false;
  }
  return true;
}

async function handleCancelProof(db, actor, body) {
  const proofId = typeof body.proof_id === "string" ? body.proof_id.trim() : "";
  if (!proofId) return noStoreJson({ success: false, error: "PROOF_ID_REQUIRED" }, 400);
  const now = new Date();
  const nowIso = sqlNowIso(now);
  const purgeAt = addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS);
  const opToken = `cancel_${randomId()}`;
  const target = await db.prepare("SELECT purpose FROM brand_proofs WHERE id = ? AND requester_user_id = ? LIMIT 1").bind(proofId, actor.id).first();
  if (target?.purpose === "takedown") return takedownRefused();

  const res = await db.batch([
    db.prepare(
      `UPDATE brand_proofs
       SET state = 'cancelled', reason_code = ?, operation_token = ?,
           lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, next_eligible_at = NULL,
           summary_purge_due_at = COALESCE(summary_purge_due_at, ?), updated_at = ?
       WHERE id = ? AND requester_user_id = ? AND state IN ('started', 'certificate_check', 'awaiting_signature', 'letter_check')`,
    ).bind(body.replace ? "replaced" : "cancelled_by_requester", opToken, purgeAt, nowIso, proofId, actor.id),
    db.prepare(
      `UPDATE brand_proof_files
       SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
       WHERE proof_id = ? AND state IN ('reserved', 'stored')
         AND EXISTS (
           SELECT 1 FROM brand_proofs bp
           WHERE bp.id = ? AND bp.requester_user_id = ? AND bp.state = 'cancelled' AND bp.operation_token = ?
         )`,
    ).bind(nowIso, nowIso, proofId, proofId, actor.id, opToken),
    // Active in-flight puts stay `put_in_flight` (charged!) until put settles and reads cancel_requested_at (F12).
    db.prepare(
      `UPDATE brand_proof_files
       SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
       WHERE proof_id = ? AND state = 'put_in_flight'
         AND EXISTS (
           SELECT 1 FROM brand_proofs bp
           WHERE bp.id = ? AND bp.requester_user_id = ? AND bp.state = 'cancelled' AND bp.operation_token = ?
         )`,
    ).bind(nowIso, nowIso, proofId, proofId, actor.id, opToken),
    obsoleteAttemptStatement(db, {
      proofs: "bp.id = ? AND bp.requester_user_id = ? AND bp.state = 'cancelled' AND bp.operation_token = ?",
      params: [proofId, actor.id, opToken],
      nowIso,
    }),
    dropPreparationStatement(db, {
      proofs: "bp.id = ? AND bp.requester_user_id = ? AND bp.state = 'cancelled' AND bp.operation_token = ?",
      params: [proofId, actor.id, opToken],
    }),
  ]);
  if (Number(res[0]?.meta?.changes || 0) < 1) {
    return noStoreJson({ success: false, error: "PROOF_NOT_CANCELLABLE" }, 409);
  }
  return noStoreJson({ success: true, proof_id: proofId, state: "cancelled" });
}

// Binary stream upload for generated base authorization letter from the OIDC worker (F01/F03/F07/F12/F13).
async function handleWorkerBaseLetterUpload(db, env, request, waitUntil = null) {
  const proofId = (request.headers.get("x-proof-id") || "").trim();
  const leaseToken = (request.headers.get("x-proof-lease-token") || "").trim();
  const declaredSha = (request.headers.get("x-proof-sha256") || "").trim().toLowerCase();
  const receiptSha = (request.headers.get("x-proof-receipt-sha256") || "").trim().toLowerCase();
  if (!proofId || !leaseToken || !/^[0-9a-f]{64}$/.test(declaredSha) || !/^[0-9a-f]{64}$/.test(receiptSha)) {
    return noStoreJson({ success: false, error: "UPLOAD_HEADERS_REQUIRED" }, 400);
  }
  const now = new Date();
  const nowIso = sqlNowIso(now);
  const proof = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
  if (!proof || proof.state !== "certificate_check" || proof.lease_token !== leaseToken) {
    return noStoreJson({ success: false, error: "INVALID_LEASE" }, 409);
  }
  if (!isNameMatchProof(proof)) return unsupportedRevision(proof);
  if (!proof.lease_expires_at || nowIso > proof.lease_expires_at) {
    return noStoreJson({ success: false, error: "LEASE_EXPIRED" }, 409);
  }
  if (proof.upload_deadline_at && nowIso > proof.upload_deadline_at) {
    return noStoreJson({ success: false, error: "UPLOAD_DEADLINE_EXPIRED" }, 409);
  }
  const control = await loadActiveProofControl(db, env);
  if (!control.autoEnabled || !control.policy || control.activationVersion !== Number(proof.activation_version) || proof.policy_version !== control.policy.policy_version) {
    return noStoreJson({ success: false, error: "POLICY_CHANGED" }, 409);
  }
  if (!control.capacityConfirmed) return capacityRefused();
  const privateBucket = requirePrivateBucket(env);
  if (!privateBucket) return noStoreJson({ success: false, error: "PRIVATE_STORAGE_UNAVAILABLE" }, 503);

  // The plain PDF form stays only for requests already on their way from the earlier worker.
  const framed = (request.headers.get("content-type") || "").toLowerCase().startsWith(PREPARED_CONTENT_TYPE);
  const readRes = await readPdfStreamBounded(request, { framed });
  if (!readRes.ok) {
    return noStoreJson({ success: false, error: readRes.error }, readRes.status);
  }
  const pdfBytes = readRes.bytes;
  const actualSha = await sha256HexAsync(pdfBytes);
  if (actualSha !== declaredSha) {
    return noStoreJson({ success: false, error: "BASE_PDF_DIGEST_MISMATCH" }, 400);
  }
  const baseFileId = `bpf_${randomId()}`;
  const prepared = readRes.metadata;
  if (prepared) {
    const checked = await checkPrepared({ proof, leaseToken, metadata: prepared, fileId: baseFileId, actualSha, receiptSha });
    if (!checked.ok) return noStoreJson({ success: false, error: checked.error }, checked.status);
  }

  // Reconcile any existing base_letter slot BEFORE reserving bytes (F07/F13)!
  const existingBase = await db
    .prepare(
      `SELECT f.id, f.sha256, f.state, f.object_version, f.receipt_sha256, p.operation_id AS prepared_operation, p.object_version AS prepared_version
       FROM brand_proof_files f LEFT JOIN brand_proof_preparations p ON p.proof_id = f.proof_id AND p.base_file_id = f.id
       WHERE f.proof_id = ? AND f.role = 'base_letter' AND f.state IN ('put_in_flight', 'reserved', 'stored') LIMIT 1`,
    )
    .bind(proofId)
    .first();
  let replacement = null;
  if (existingBase) {
    if (existingBase.state === "stored" && existingBase.object_version && existingBase.sha256 === actualSha) {
      if (existingBase.receipt_sha256 !== receiptSha
        || (prepared && existingBase.prepared_operation && existingBase.prepared_operation !== prepared.operation_id)) {
        return noStoreJson({ success: false, error: "RECEIPT_CONFLICT" }, 409);
      }
      return noStoreJson({
        success: true,
        proof_id: proofId,
        replayed: true,
        base_file_id: existingBase.id,
        base_pdf_sha256: existingBase.sha256,
        object_version: existingBase.object_version,
      }, 200);
    }
    if (existingBase.state === "put_in_flight") {
      return noStoreJson({ success: false, error: "BASE_UPLOAD_IN_FLIGHT" }, 409);
    }
    // Lost-reply recovery on a new lease: if proof is still in certificate_check with no committed
    // challenge yet, the unattached old base_letter is replaced so retry never stalls (F07). It is retired
    // only in the batch that admits the new file, so a refused replacement keeps it.
    const existingChallenge = await db
      .prepare("SELECT challenge_hash FROM brand_proof_challenges WHERE proof_id = ? LIMIT 1")
      .bind(proofId)
      .first();
    // A stored letter that a later lease can still submit is never replaced because a reply was lost.
    const usable = existingBase.state === "stored" && existingBase.object_version
      && existingBase.object_version === existingBase.prepared_version
      && existingBase.prepared_operation === await leaseOperationId(proof);
    if (existingChallenge || usable) {
      return noStoreJson({ success: false, error: "DUPLICATE_FILE_SLOT" }, 409);
    }
    replacement = {
      id: existingBase.id,
      state: existingBase.state,
      sha256: existingBase.sha256,
      receiptSha256: existingBase.receipt_sha256,
      objectVersion: existingBase.object_version,
    };
  }

  const baseKey = `bp/${proof.id}/base_letter/${randomHex(16)}.pdf`;
  const purgeDueAt = addHoursIso(now, BUDGET.RETENTION_FILE_HOURS);

  // Atomically reserve storage bytes AND insert the put_in_flight slot together (F13).
  const slotRes = await reserveAndCreateFileSlot(db, {
    fileId: baseFileId,
    proofId,
    role: "base_letter",
    objectKey: baseKey,
    sizeBytes: pdfBytes.length,
    sha256: actualSha,
    purgeDueAt,
    now,
    receiptSha256: receiptSha,
    requireCapacity: true,
    replacement,
    linked: await reservationLink(db, { env, proof, leaseToken, fileId: baseFileId, receiptSha, prepared, nowIso }),
    expected: {
      state: "certificate_check",
      requesterUserId: proof.requester_user_id,
      identityId: proof.requester_identity_id,
      targetOwnerUserId: proof.target_owner_user_id,
      leaseToken,
    },
  });
  if (!slotRes.ok) {
    if (slotRes.reason === "stale_proof") return noStoreJson({ success: false, error: "REVISION_CANCELLED" }, 409);
    if (slotRes.reason === "duplicate_file_slot") {
      const winner = await db
        .prepare("SELECT id, sha256, object_version FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter' AND state = 'stored' AND sha256 = ? AND receipt_sha256 = ? LIMIT 1")
        .bind(proofId, actualSha, receiptSha)
        .first();
      if (winner && winner.object_version) {
        return noStoreJson({
          success: true,
          proof_id: proofId,
          replayed: true,
          base_file_id: winner.id,
          base_pdf_sha256: winner.sha256,
          object_version: winner.object_version,
        }, 200);
      }
      return noStoreJson({ success: false, error: "DUPLICATE_FILE_SLOT" }, 409);
    }
    if (slotRes.reason === "capacity_unconfirmed") return capacityRefused();
    return noStoreJson({ success: false, error: "STORAGE_CAP_EXCEEDED" }, 429);
  }

  const putOutcome = await putWithDeadline(
    privateBucket,
    baseKey,
    pdfBytes,
    { httpMetadata: { contentType: "application/pdf" } },
    PUT_TIMEOUT_MS,
  );
  const postIso = sqlNowIso();

  if (putOutcome.timedOut) {
    await db
      .prepare(
        `UPDATE brand_proof_files
         SET cancel_requested_at = COALESCE(cancel_requested_at, ?),
             last_error = 'put_timeout',
             updated_at = ?
         WHERE id = ? AND state = 'put_in_flight'`,
      )
      .bind(postIso, postIso, baseFileId)
      .run()
      .catch(() => {});
    attachLatePutSettlement(db, baseFileId, putOutcome.putPromise, waitUntil);
    return noStoreJson({ success: false, error: "PRIVATE_STORAGE_TIMEOUT" }, 504);
  }

  const objVersion = putOutcome.result?.version || putOutcome.result?.etag || null;
  if (!putOutcome.settled || putOutcome.error || !objVersion) {
    await db
      .batch([
        db.prepare(`UPDATE brand_proof_files SET state = 'delete_pending', purge_due_at = ?, last_error = 'put_failed', updated_at = ? WHERE id = ? AND state = 'put_in_flight'`)
          .bind(postIso, postIso, baseFileId),
        confirmedWriteStatement(db, { proofId, fileId: baseFileId, nowIso: postIso }),
      ])
      .catch(() => {});
    return noStoreJson({ success: false, error: "PRIVATE_STORAGE_WRITE_FAILED" }, 502);
  }

  // Re-verify full proof, lease, policy qualification, identity, and listing authority at settlement (F03)!
  const allowTestPins = env.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0;
  const guardToken = decisionToken();
  const ownerRoleSql = `AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = ? AND ur.role = 'franchisor' AND (ur.scope_type = 'network' OR ur.site_id = ?))
       AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id WHERE f.id = ? AND p.id = ? AND p.site_id = ? AND f.owner_user_id = ? AND ${PUBLIC_LISTING_PREDICATE})`;
  const ownerRoleParams = [proof.requester_user_id, BRAND_PROOF_SITE_ID, proof.franchise_id, proof.publication_id, BRAND_PROOF_SITE_ID, proof.requester_user_id];

  let settledOk = false;
  try {
    const settleRes = await db.batch([
      db.prepare(
        `UPDATE brand_proof_files
         SET state = 'stored',
             object_version = ?,
             updated_at = ?
         WHERE id = ? AND state = 'put_in_flight' AND cancel_requested_at IS NULL`,
      ).bind(objVersion, postIso, baseFileId),
      bindPreparationStatement(db, { proofId, fileId: baseFileId, objectVersion: objVersion }),
      ...commitGuardStatements(
        db,
        guardToken,
        `${ACCOUNT_NOT_BLOCKED_SQL}
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
         AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = ? AND ui.user_id = ? AND ui.revoked_at IS NULL)
         AND EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = ? AND c.auto_enabled = 1 AND c.activation_version = ? AND c.active_policy_version = ? AND ${qualifiedPolicyGuardSql("c")})
         AND EXISTS (SELECT 1 FROM brand_proof_generations g WHERE g.site_id = ? AND g.publication_id = ? AND g.generation = ?)
         AND EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = 'certificate_check' AND bp.lease_token = ? AND bp.lease_expires_at >= ? AND bp.policy_version = ? AND (bp.upload_deadline_at IS NULL OR bp.upload_deadline_at >= ?))
         AND EXISTS (SELECT 1 FROM brand_proof_files f WHERE f.id = ? AND f.state = 'stored' AND f.object_version = ?)
         AND ${CAPACITY_CONFIRMED_SQL}
         ${ownerRoleSql}`,
        [
          proof.requester_user_id,
          proof.requester_user_id,
          proof.requester_identity_id, proof.requester_user_id,
          BRAND_PROOF_SITE_ID, control.activationVersion, control.policy.policy_version,
          control.policy.policy_version, allowTestPins,
          BRAND_PROOF_SITE_ID, proof.publication_id, Number(proof.material_generation),
          proofId, leaseToken, postIso, control.policy.policy_version, postIso,
          baseFileId, objVersion,
          BRAND_PROOF_SITE_ID,
          ...ownerRoleParams,
        ],
      ),
      confirmedWriteStatement(db, { proofId, fileId: baseFileId, nowIso: postIso }),
    ]);
    settledOk = Number(settleRes[0]?.meta?.changes || 0) === 1;
  } catch (err) {
    if (!/review_commit_guards|CHECK constraint/i.test(String(err))) throw err;
    settledOk = false;
  }
  if (!settledOk) {
    await db
      .batch([
        db.prepare(
          `UPDATE brand_proof_files
           SET state = 'delete_pending', object_version = CASE WHEN sha256 = 'purged' THEN NULL ELSE ? END, purge_due_at = ?, updated_at = ?
           WHERE id = ? AND state IN ('put_in_flight', 'reserved')`,
        ).bind(objVersion, postIso, postIso, baseFileId),
        confirmedWriteStatement(db, { proofId, fileId: baseFileId, nowIso: postIso }),
      ])
      .catch(() => {});
    if (!(await isCapacityConfirmed(db))) return capacityRefused();
    return noStoreJson({ success: false, error: "REVISION_CANCELLED" }, 409);
  }
  return noStoreJson({
    success: true,
    proof_id: proofId,
    base_file_id: baseFileId,
    base_pdf_sha256: actualSha,
    object_version: objVersion,
  }, 201);
}

// Protected scheduled pyHanko worker endpoints (OIDC-authenticated, zero R2/D1 creds on runner).
async function handleWorkerLeaseAction(db, env, body) {
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const now = new Date();
  const nowIso = sqlNowIso(now);

  if (action === "maintenance_tick") {
    const budget = createCallBudget();
    budget.useD1(1); // the admission charge already made for this request
    const exp = await expireDueBrandProofs(db, now, BUDGET.EXPIRY_PAGE_LIMIT, budget);
    // Crashed checks are recovered here only. Five calls stay reserved for the deletions and removals below.
    const cutoff = runCutoff(now);
    const recovery = await recoverExpiredAttempts(db, env, { now, cutoff, budget, reserve: 5, limit: 2 });
    const cleanup = await drainBrandProofFileCleanup(db, requirePrivateBucket(env), { now, limit: BUDGET.CLEANUP_PAGE_LIMIT, budget });
    const purged = await purgeRetiredProofSummaries(db, now, 50, budget);
    const failed = cleanup.accounting_failed === true || recovery.error !== null;
    return noStoreJson({
      success: !failed,
      // The tick this cycle works for; the worker sends it back with each claim.
      ...(failed ? {} : { run_cutoff: cutoff }),
      expired_grants: exp.expiredGrants,
      timed_out_revisions: exp.timedOutRevisions,
      deleted_files: cleanup.deleted,
      failed_deletes: cleanup.failed,
      accounting_failed: Boolean(cleanup.accounting_failed),
      purged_summaries: purged.purged,
      reconciled_settlements: recovery.settled,
      reconcile_error: recovery.error,
      has_more: recovery.hasMore
        || exp.expiredGrants >= BUDGET.EXPIRY_PAGE_LIMIT
        || exp.timedOutRevisions >= BUDGET.TIMEOUT_PAGE_LIMIT
        || cleanup.attempted >= BUDGET.CLEANUP_PAGE_LIMIT,
      budget_stats: budget.stats(),
    }, failed ? 500 : 200);
  }

  if (action === "release_lease_retry") {
    const proofId = typeof body.proof_id === "string" ? body.proof_id.trim() : "";
    const leaseToken = typeof body.lease_token === "string" ? body.lease_token.trim() : "";
    if (!proofId || !leaseToken) return noStoreJson({ success: false, error: "LEASE_FIELDS_REQUIRED" }, 400);
    const rel = await settleAttempt(db, env, {
      proofId,
      leaseToken,
      source: "release",
      reason: typeof body.reason_code === "string" ? body.reason_code : "",
    }, now);
    if (!rel.ok) return noStoreJson({ success: false, error: rel.reason }, 409);
    return noStoreJson({
      success: true, proof_id: proofId, exhausted: Boolean(rel.exhausted), deferred: Boolean(rel.deferred), retry_count: rel.retryCount,
    });
  }

  if (action === "claim_lease") {
    const control = await loadActiveProofControl(db, env);
    if (!control.autoEnabled || !control.policy) {
      return noStoreJson({ success: true, leased: false, reason: "disabled" });
    }
    const cutoff = acceptedCutoff(body.run_cutoff, now);
    if (!cutoff) return noStoreJson({ success: false, error: "RUN_CUTOFF_REJECTED" }, 409);
    // The worker asks for work only after complete maintenance and a passed isolation check: that is its report of
    // readiness, which keeps intake open until the next run is overdue.
    await db.prepare("UPDATE brand_proof_control SET last_ready_at = ? WHERE control_key = ?").bind(nowIso, BRAND_PROOF_SITE_ID).run();
    const workerId = typeof body.worker_id === "string" ? body.worker_id.trim().slice(0, 80) : "gh-actions-pyhanko";
    const lease = await claimAttempt(db, { env, control, workerId, cutoff, now });
    return noStoreJson(lease ? { success: true, leased: true, lease } : { success: true, leased: false });
  }

  if (action === "fetch_lease_input") {
    const proofId = typeof body.proof_id === "string" ? body.proof_id.trim() : "";
    const leaseToken = typeof body.lease_token === "string" ? body.lease_token.trim() : "";
    const fileRole = typeof body.file_role === "string" ? body.file_role.trim() : "";
    if (!proofId || !leaseToken) return noStoreJson({ success: false, error: "LEASE_FIELDS_REQUIRED" }, 400);
    const proof = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
    if (!proof || proof.lease_token !== leaseToken) return noStoreJson({ success: false, error: "INVALID_LEASE" }, 409);
    if (!proof.lease_expires_at || nowIso > proof.lease_expires_at) return noStoreJson({ success: false, error: "LEASE_EXPIRED" }, 409);
    if (!isNameMatchProof(proof)) return unsupportedRevision(proof);
    const privateBucket = requirePrivateBucket(env);
    if (!privateBucket) return noStoreJson({ success: false, error: "PRIVATE_STORAGE_UNAVAILABLE" }, 503);
    const control = await loadActiveProofControl(db, env);
    if (!control.autoEnabled || !control.policy || control.activationVersion !== Number(proof.activation_version)
      || control.policy.policy_version !== proof.policy_version) {
      return noStoreJson({ success: false, error: "POLICY_CHANGED" }, 409);
    }

    // Authenticated, version-bound binary stream for one leased object (zero base64 JSON; F01)!
    if (fileRole) {
      if (!["certificate", "base_letter", "signed_letter"].includes(fileRole)) {
        return noStoreJson({ success: false, error: "INVALID_FILE_ROLE" }, 400);
      }
      const expectedSha = fileRole === "certificate"
        ? proof.certificate_sha256
        : (fileRole === "base_letter" ? proof.base_pdf_sha256 : proof.signed_letter_sha256);
      const fileRow = await db
        .prepare("SELECT object_key, sha256, object_version, size_bytes FROM brand_proof_files WHERE proof_id = ? AND role = ? AND state = 'stored' LIMIT 1")
        .bind(proofId, fileRole)
        .first();
      if (!fileRow || !fileRow.object_version || (expectedSha && fileRow.sha256 !== expectedSha)) {
        return noStoreJson({ success: false, error: "LEASE_FILE_MISSING" }, 409);
      }
      const obj = await privateBucket.get(fileRow.object_key);
      if (!obj) return noStoreJson({ success: false, error: "LEASE_FILE_MISSING" }, 409);
      // Compare actual object version returned by storage against recorded D1 version (F03)!
      const actualObjVersion = obj.version || obj.etag || null;
      if (!actualObjVersion || actualObjVersion !== fileRow.object_version) {
        return noStoreJson({ success: false, error: "LEASE_FILE_VERSION_MISMATCH" }, 409);
      }
      const streamBody = obj.body || new Uint8Array(await obj.arrayBuffer());
      return new Response(streamBody, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Cache-Control": "no-store, private",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Proof-Role": fileRole,
          "X-Proof-Sha256": fileRow.sha256,
          "X-Proof-Object-Version": actualObjVersion,
        },
      });
    }

    let pinnedFingerprints = [];
    try {
      pinnedFingerprints = JSON.parse(control.policy.signer_pins_json || "[]");
    } catch {
      pinnedFingerprints = [];
    }
    // The verifier refuses work whose versions are not one whole set of its own. The set is the one the proof's stored
    // policy names; nothing in the request chooses it.
    const { candidate_kind: _candidate, verifier_route: _route, ...selected } = policyVersions(proof.policy_version);
    const versions = { evidence_mode: EVIDENCE_MODE, policy_version: proof.policy_version, ...selected };

    if (proof.state === "certificate_check") {
      const certFile = await db
        .prepare("SELECT sha256, object_version FROM brand_proof_files WHERE proof_id = ? AND role = 'certificate' AND state = 'stored' LIMIT 1")
        .bind(proofId)
        .first();
      if (!certFile || !certFile.object_version || certFile.sha256 !== proof.certificate_sha256) {
        return noStoreJson({ success: false, error: "CERTIFICATE_FILE_MISSING" }, 409);
      }
      const listing = await loadListingForProof(db, { publicationId: proof.publication_id });
      if (!listing || !isFullPublicListing(listing)) {
        return noStoreJson({ success: false, error: "LISTING_NOT_FOUND" }, 409);
      }
      // A letter prepared under an earlier lease is submitted as it is: no new challenge for stored work.
      const saved = await resumePreparation(db, privateBucket, { env, proof, leaseToken, now });
      const operationId = await leaseOperationId(proof);
      const answer = { success: true, proof_id: proofId, operation_id: operationId, stage: "certificate_check" };
      if (saved.action === "refused") return noStoreJson({ success: false, error: saved.error }, 409);
      if (saved.action === "resume") return noStoreJson({ ...answer, action: "resume", resume: saved.result });
      if (saved.action === "unrecoverable") {
        const reason = "base_letter_unrecoverable";
        const marked = await markProofUnverified(db, proof, leaseToken, reason, now,
          { operationId, requestFingerprint: await sha256HexAsync(JSON.stringify(["bp-closed-v1", proofId, operationId])), guard: saved.guard });
        if (!marked) return noStoreJson({ success: false, error: "LEASE_CONFLICT" }, 409);
        return noStoreJson({ ...answer, action: "closed", outcome: "unverified", reason_code: reason, replayed: false });
      }
      const requester = await db.prepare("SELECT display_name, primary_email FROM users WHERE id = ? LIMIT 1").bind(proof.requester_user_id).first();
      const contacts = [
        listing?.phone, listing?.whatsapp, listing?.email_contact, listing?.website_url,
        listing?.instagram_url, listing?.facebook_url, listing?.tiktok_url, listing?.youtube_url, listing?.linkedin_url,
      ].filter(Boolean);
      return noStoreJson({
        success: true,
        operation_id: await leaseOperationId(proof),
        stage: "certificate_check",
        purpose: proof.purpose,
        certificate_sha256: proof.certificate_sha256,
        certificate_object_version: certFile.object_version,
        pinned_fingerprints: pinnedFingerprints,
        now_iso: now.toISOString(),
        listing: {
          brand_name: listing.brand_name,
          category: listing.category,
          subcategory: listing.subcategory,
          declared_haki_number: listing.declared_haki_number || null,
        },
        claimed: {
          registration_number: proof.claimed_registration_number,
          trademark_class: proof.claimed_class,
        },
        ...versions,
        letter_template: {
          purpose: proof.purpose,
          grant_type: proof.grant_type,
          ...versions,
          revision_id: proof.id,
          account_ref: proof.requester_user_id,
          account_identity: requester?.display_name || requester?.primary_email || proof.requester_user_id,
          publication_id: proof.publication_id,
          franchise_id: proof.franchise_id,
          slug: proof.target_slug,
          public_contacts: contacts,
          deadline_at: returnWindow(proof).hard_deadline_at,
          target_at: returnWindow(proof).target_at,
        },
      });
    }

    if (proof.state === "letter_check") {
      const baseFile = await db.prepare("SELECT sha256, object_version FROM brand_proof_files WHERE proof_id = ? AND role = 'base_letter' AND state = 'stored' LIMIT 1").bind(proofId).first();
      const signedFile = await db.prepare("SELECT sha256, object_version FROM brand_proof_files WHERE proof_id = ? AND role = 'signed_letter' AND state = 'stored' LIMIT 1").bind(proofId).first();
      if (!baseFile || !signedFile || !baseFile.object_version || !signedFile.object_version || baseFile.sha256 !== proof.base_pdf_sha256 || signedFile.sha256 !== proof.signed_letter_sha256) {
        return noStoreJson({ success: false, error: "LETTER_FILES_MISSING" }, 409);
      }
      const challenge = await db.prepare("SELECT created_at, expires_at FROM brand_proof_challenges WHERE proof_id = ? AND challenge_hash = ? LIMIT 1").bind(proofId, proof.challenge_hash).first();
      if (!challenge) return noStoreJson({ success: false, error: "LETTER_FILES_MISSING" }, 409);
      const utc = (stored) => `${String(stored).replace(" ", "T")}Z`;
      return noStoreJson({
        success: true,
        operation_id: await leaseOperationId(proof),
        stage: "letter_check",
        ...versions,
        evidence_mode: proof.evidence_mode,
        letter_profile: LETTER_PROFILE,
        snapshot_digest: proof.snapshot_digest,
        certificate_sha256: proof.certificate_sha256,
        base_pdf_sha256: proof.base_pdf_sha256,
        signed_letter_sha256: proof.signed_letter_sha256,
        statement_digest: proof.statement_digest,
        challenge_hash: proof.challenge_hash,
        expected_holder_name: proof.holder_display_name || "",
        holder_kind: proof.holder_kind,
        registration_canonical: canonicalRegistration(proof),
        issued_at: utc(challenge.created_at),
        deadline_at: utc(challenge.expires_at),
        base_object_version: baseFile.object_version,
        signed_object_version: signedFile.object_version,
        now_iso: now.toISOString(),
      });
    }

    return noStoreJson({ success: false, error: "INVALID_STAGE" }, 409);
  }

  if (action === "submit_lease_result") {
    // One required result format per stage (F07).
    if (!isValidLeaseResult(body)) return noStoreJson({ success: false, error: "INVALID_RESULT_FORMAT" }, 400);
    const { proof_id: proofId, lease_token: leaseToken, stage, operation_id: operationId } = body;

    const proof = await db.prepare("SELECT * FROM brand_proofs WHERE id = ? LIMIT 1").bind(proofId).first();
    if (!proof) return noStoreJson({ success: false, error: "PROOF_NOT_FOUND" }, 404);
    if (!isNameMatchProof(proof)) return unsupportedRevision(proof);
    const requestFingerprint = await leaseResultFingerprint(body);
    // Every answer about a decision names the proof, the operation, the stage, its outcome and whether it is a repeat.
    const decided = (answer, status = 200) => noStoreJson({
      proof_id: proofId, operation_id: operationId, stage, outcome: null, replayed: false, ...answer,
    }, status);

    // A retry of an operation that already committed is reconciled and never applied again.
    const [doneOperation, doneFingerprint] = stage === "certificate_check"
      ? [proof.stage1_operation_id, proof.stage1_fingerprint]
      : [proof.stage2_operation_id, proof.stage2_fingerprint];
    if (doneOperation === operationId) {
      if (doneFingerprint !== requestFingerprint) return decided({ success: false, error: "PROOF_REPLAY_CONFLICT" }, 409);
      // The outcome this stage saved, however far the proof has moved since.
      const outcome = stage === "certificate_check"
        ? (proof.challenge_hash ? "awaiting_signature" : "unverified")
        : (proof.decision_at ? "granted" : "unverified");
      return decided({ success: true, state: outcome, outcome, replayed: true });
    }
    if (proof.state !== stage) return decided({ success: false, error: "STAGE_MISMATCH", state: proof.state }, 409);
    if (proof.lease_token !== leaseToken) return decided({ success: false, error: "INVALID_LEASE" }, 409);
    if (!proof.lease_expires_at || nowIso > proof.lease_expires_at) return decided({ success: false, error: "LEASE_EXPIRED" }, 409);
    // Nothing new is decided under a policy this code does not know. A saved decision was answered above.
    if (!policyVersions(proof.policy_version)) return decided({ success: false, error: "POLICY_CHANGED" }, 409);
    if (operationId !== await leaseOperationId(proof)) return decided({ success: false, error: "OPERATION_ID_MISMATCH" }, 409);

    if (!body.ok) {
      const marked = await markProofUnverified(db, proof, leaseToken, body.reason_code, now, { operationId, requestFingerprint });
      if (!marked) return decided({ success: false, error: "LEASE_CONFLICT" }, 409);
      return decided({ success: true, state: "unverified", outcome: "unverified", reason_code: sanitizeBoundedReasonCode(body.reason_code) });
    }

    if (stage === "certificate_check") {
      const res = await commitCertificateStageResult(db, {
        proofId,
        leaseToken,
        operationId,
        requestFingerprint,
        certificateSha256: body.certificate_sha256,
        fields: body.fields,
        challengeHash: body.challenge_hash,
        baseFileId: body.base_file_id,
        basePdfSha256: body.base_pdf_sha256,
        statementDigest: body.statement_digest,
        signingTimeUntrusted: body.signing_time_untrusted ?? null,
        signerFingerprint: body.signer_fingerprint_sha256,
        holderKind: body.holder_kind,
        now,
        env,
      });
      if (!res.ok) return decided({ success: false, error: res.error, reason_code: res.reason || res.error }, res.status || 409);
      return decided({ success: true, state: res.state, outcome: res.state, replayed: Boolean(res.replayed) });
    }

    if (stage === "letter_check") {
      const grant = await commitBadgeGrant(db, {
        proofId,
        actorUserId: proof.requester_user_id,
        leaseToken,
        operationId,
        requestFingerprint,
        certificateSha256: body.certificate_sha256,
        basePdfSha256: body.base_pdf_sha256,
        statementDigest: body.statement_digest,
        signedLetterSha256: body.signed_letter_sha256,
        snapshotDigest: body.snapshot_digest,
        challengeHash: body.challenge_hash,
        evidenceMode: body.evidence_mode,
        letterProfile: body.letter_profile,
        linkageMethod: body.linkage_method,
        holderKind: body.holder_kind,
        nameMatch: body.name_match,
        coverage: body.coverage,
        evidenceValidUntil: body.evidence_valid_until,
        // No signer name, identifier or certificate is stored.
        privateSummary: {
          signer_fingerprint: body.signer_fingerprint,
          linkage_method: body.linkage_method,
          hash_alg: body.hash_alg,
          timestamp_status: body.timestamp_status,
        },
        now,
        env,
      });
      if (!grant.ok) return decided({ success: false, error: grant.error, reason_code: grant.reason || grant.error }, grant.status || 409);
      return decided({ success: true, state: "granted", outcome: "granted", replayed: Boolean(grant.replayed) });
    }

    return noStoreJson({ success: false, error: "PROOF_STATE_CONFLICT", state: proof.state }, 409);
  }

  return noStoreJson({ success: false, error: "UNKNOWN_WORKER_ACTION" }, 400);
}
