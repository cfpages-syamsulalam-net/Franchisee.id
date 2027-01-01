import { PUBLIC_LISTING_PREDICATE, isValidListingSlug } from "../src/lib/public-listing.js";
import { sanitizeBody } from "./_sanitize.js";
import { JsonBoundaryError, parseStrictJsonObject } from "./_strict-json.js";
import { logOperationEvent } from "./_telemetry.js";
import { limitRequest } from "./_request-limits.js";

const SITE_ID = "site_franchisee_id";
const MAX_BODY_BYTES = 8 * 1024;
const REPORT_REASONS = ["merek_tanpa_izin", "informasi_menyesatkan", "lainnya"];
const REPORT_KEYS = ["id", "slug", "reason", "detail"];
const RATE_WINDOW_MINUTES = 10;
const RATE_LIMIT_PER_LISTING = 5;
const ACK_MESSAGE = "Laporan diterima. Tim kami akan memeriksanya.";

export async function onRequestGet() {
  return methodNotAllowed();
}
export async function onRequestPut() {
  return methodNotAllowed();
}
export async function onRequestPatch() {
  return methodNotAllowed();
}
export async function onRequestDelete() {
  return methodNotAllowed();
}

export async function onRequestPost({ request, env }) {
  const limited = await limitRequest(request, env, "listing-report");
  if (limited) return limited;
  try {
    if (!env || !env.franchise_db) {
      return jsonResponse({ success: false, error: "D1_BINDING_MISSING", message: "Layanan laporan belum siap. Silakan coba lagi nanti." }, 503);
    }
    const sameOrigin = checkSameOrigin(request);
    if (!sameOrigin.ok) {
      return jsonResponse({ success: false, error: "SAME_ORIGIN_REQUIRED", message: "Laporan hanya bisa dikirim dari halaman Franchisee.id." }, 403);
    }
    const contentType = (request.headers.get("content-type") || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return jsonResponse({ success: false, error: "UNSUPPORTED_MEDIA_TYPE", message: "Format permintaan tidak didukung." }, 415);
    }
    let rawText;
    try {
      rawText = await request.text();
    } catch {
      throw new JsonBoundaryError("JSON_INVALID", "Isi laporan tidak dapat dibaca.", 400);
    }
    const body = sanitizeBody(parseStrictJsonObject(rawText, { maxBytes: MAX_BODY_BYTES }));
    const keys = Object.keys(body).sort();
    if (keys.length !== REPORT_KEYS.length || keys.some((key, index) => key !== [...REPORT_KEYS].sort()[index])) {
      return jsonResponse({ success: false, error: "UNEXPECTED_FIELD", message: "Kolom laporan tidak dikenali." }, 400);
    }
    const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
      return validationFailure("id", "ID laporan tidak valid. Muat ulang halaman lalu coba lagi.");
    }
    const slug = typeof body.slug === "string" ? body.slug.trim() : "";
    if (!slug || slug.length > 200 || !isValidListingSlug(slug)) {
      return validationFailure("slug", "Alamat penawaran tidak valid.");
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!REPORT_REASONS.includes(reason)) {
      return validationFailure("reason", "Pilih salah satu alasan laporan.");
    }
    if (typeof body.detail !== "string") {
      return validationFailure("detail", "Jelaskan masalahnya secara singkat.");
    }
    const detail = body.detail.trim();
    if (!detail) return validationFailure("detail", "Jelaskan masalahnya secara singkat.");
    if (detail.length > 1000) return validationFailure("detail", "Penjelasan maksimal 1000 karakter.");
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(detail)) {
      return validationFailure("detail", "Penjelasan berisi karakter yang tidak diizinkan.");
    }

    const db = env.franchise_db;

    const existing = await db
      .prepare(
        `SELECT r.id, r.site_id, r.franchise_id, r.publication_id, r.reason, r.detail, p.slug
         FROM listing_reports r
         LEFT JOIN franchise_site_publications p ON p.id = r.publication_id
         WHERE r.id = ?
         LIMIT 1`,
      )
      .bind(id)
      .first();
    if (existing) {
      const same = existing.site_id === SITE_ID
        && existing.reason === reason
        && existing.detail === detail
        && existing.slug === slug;
      if (!same) {
        return jsonResponse({ success: false, error: "REPORT_ID_CONFLICT", message: "Laporan dengan ID ini sudah tercatat dengan isi berbeda." }, 409);
      }
      return jsonResponse({ success: true, id, replayed: true, message: ACK_MESSAGE }, 200);
    }

    const target = await db
      .prepare(
        `SELECT p.id AS publication_id, p.franchise_id, p.site_id
         FROM franchise_site_publications p
         JOIN franchises f ON f.id = p.franchise_id
         WHERE p.site_id = ? AND p.slug = ? AND ${PUBLIC_LISTING_PREDICATE}
         LIMIT 1`,
      )
      .bind(SITE_ID, slug)
      .first();
    if (!target) {
      return jsonResponse({ success: false, error: "LISTING_NOT_FOUND", message: "Penawaran tidak ditemukan." }, 404);
    }

    let result;
    try {
      result = await db
        .prepare(
          `INSERT INTO listing_reports (id, site_id, franchise_id, publication_id, reason, detail)
           SELECT ?, p.site_id, p.franchise_id, p.id, ?, ?
           FROM franchise_site_publications p
           JOIN franchises f ON f.id = p.franchise_id
           WHERE p.site_id = ? AND p.slug = ? AND p.id = ? AND p.franchise_id = ? AND ${PUBLIC_LISTING_PREDICATE}
             AND (
               SELECT COUNT(*) FROM listing_reports lr
               WHERE lr.publication_id = p.id AND lr.created_at >= datetime('now', ?)
             ) < ?`,
        )
        .bind(id, reason, detail, SITE_ID, slug, target.publication_id, target.franchise_id, `-${RATE_WINDOW_MINUTES} minutes`, RATE_LIMIT_PER_LISTING)
        .run();
    } catch (error) {
      if (/UNIQUE|constraint/i.test(String(error))) {
        const raced = await db
          .prepare(
            `SELECT r.site_id, r.reason, r.detail, p.slug
             FROM listing_reports r LEFT JOIN franchise_site_publications p ON p.id = r.publication_id
             WHERE r.id = ? LIMIT 1`,
          )
          .bind(id)
          .first();
        if (raced && raced.site_id === SITE_ID && raced.reason === reason && raced.detail === detail && raced.slug === slug) {
          return jsonResponse({ success: true, id, replayed: true, message: ACK_MESSAGE }, 200);
        }
        return jsonResponse({ success: false, error: "REPORT_ID_CONFLICT", message: "Laporan dengan ID ini sudah tercatat dengan isi berbeda." }, 409);
      }
      throw error;
    }
    if (Number(result?.meta?.changes || 0) !== 1) {
      const currentTarget = await db
        .prepare(
          `SELECT p.id AS publication_id FROM franchise_site_publications p
           JOIN franchises f ON f.id = p.franchise_id
           WHERE p.site_id = ? AND p.slug = ? AND p.id = ? AND p.franchise_id = ? AND ${PUBLIC_LISTING_PREDICATE}
           LIMIT 1`,
        )
        .bind(SITE_ID, slug, target.publication_id, target.franchise_id)
        .first();
      if (!currentTarget) {
        return jsonResponse({ success: false, error: "LISTING_NOT_FOUND", message: "Penawaran tidak ditemukan." }, 404);
      }
      const recent = await db
        .prepare(
          `SELECT COUNT(*) AS count FROM listing_reports
           WHERE publication_id = ? AND created_at >= datetime('now', ?)`,
        )
        .bind(target.publication_id, `-${RATE_WINDOW_MINUTES} minutes`)
        .first();
      if (Number(recent?.count || 0) >= RATE_LIMIT_PER_LISTING) {
        return jsonResponse({ success: false, error: "RATE_LIMITED", message: "Terlalu banyak laporan untuk penawaran ini. Coba lagi nanti." }, 429);
      }
      return jsonResponse({ success: false, error: "REPORT_CONFLICT", message: "Laporan belum bisa disimpan. Coba lagi." }, 409);
    }
    return jsonResponse({ success: true, id, message: ACK_MESSAGE }, 200);
  } catch (error) {
    if (error instanceof JsonBoundaryError) {
      return jsonResponse({ success: false, error: error.code, message: error.message }, error.status || 400);
    }
    try {
      await logOperationEvent(env.franchise_db, {
        eventType: "api.listing_report.failed",
        severity: "error",
        route: "/listing-report",
        message: error.message,
      });
    } catch {
      // Never include report details in diagnostics.
    }
    return jsonResponse({ success: false, error: "REPORT_FAILED", message: "Laporan belum bisa dikirim. Coba lagi nanti." }, 500);
  }
}

function checkSameOrigin(request) {
  let origin;
  try {
    origin = new URL(request.url).origin;
  } catch {
    return { ok: false };
  }
  const header = request.headers.get("origin");
  if (!header) return { ok: false };
  let parsed;
  try {
    parsed = new URL(header);
  } catch {
    return { ok: false };
  }
  return { ok: parsed.origin === origin };
}

function validationFailure(field, message) {
  return jsonResponse({ success: false, error: "VALIDATION_ERROR", field, message }, 400);
}

function methodNotAllowed() {
  return jsonResponse(
    { success: false, error: "METHOD_NOT_ALLOWED", message: "Laporan hanya bisa dikirim dengan metode POST." },
    405,
    { Allow: "POST" },
  );
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}
