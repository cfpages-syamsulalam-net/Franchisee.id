import {
  PUBLIC_LISTING_STATUSES,
  PUBLIC_LISTING_STATUS_SQL,
  PUBLIC_LISTING_PREDICATE,
  RESERVED_LISTING_SLUGS,
} from "./public-predicate.mjs";

export {
  PUBLIC_LISTING_STATUSES,
  PUBLIC_LISTING_STATUS_SQL,
  PUBLIC_LISTING_PREDICATE,
  RESERVED_LISTING_SLUGS,
};

export function isPublicListingRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.publication_status !== "published") return false;
  if (!PUBLIC_LISTING_STATUSES.includes(String(row.status || "").toLowerCase())) return false;
  if (typeof row.slug !== "string" || !row.slug) return false;
  return true;
}

export function isReservedListingSlug(slug) {
  const value = String(slug || "").toLowerCase();
  return RESERVED_LISTING_SLUGS.includes(value);
}

export function isValidListingSlug(slug) {
  return typeof slug === "string" && /^[a-z0-9][a-z0-9_-]{0,199}$/.test(slug) && !isReservedListingSlug(slug);
}

export function escapeScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
