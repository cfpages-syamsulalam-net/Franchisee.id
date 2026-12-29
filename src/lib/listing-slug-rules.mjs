import { RESERVED_LISTING_SLUGS } from "./public-predicate.mjs";

export { RESERVED_LISTING_SLUGS };

export function isReservedListingSlug(slug) {
  const value = String(slug || "").toLowerCase();
  return RESERVED_LISTING_SLUGS.includes(value);
}

export function isValidListingSlug(slug) {
  return typeof slug === "string" && /^[a-z0-9][a-z0-9_-]{0,199}$/.test(slug) && !isReservedListingSlug(slug);
}
