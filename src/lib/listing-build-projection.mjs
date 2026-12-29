import { createHash } from "node:crypto";
import {
  ACTIVE_PACKAGE_ORDER_SQL,
  BUILD_LISTING_SQL,
  BUILD_SITE_ID,
  PUBLIC_LISTING_PROJECTION_FIELDS,
  REMOVED_LISTING_SLUGS_SQL,
  activePackageIdSubquerySql,
  buildListingSql,
  buildRemovedListingSlugsSql,
  canonicalProjectionJson,
  structuredLocationsSubquerySql,
} from "./listing-projection-sql.mjs";

export {
  ACTIVE_PACKAGE_ORDER_SQL,
  BUILD_LISTING_SQL,
  BUILD_SITE_ID,
  PUBLIC_LISTING_PROJECTION_FIELDS,
  REMOVED_LISTING_SLUGS_SQL,
  activePackageIdSubquerySql,
  buildListingSql,
  buildRemovedListingSlugsSql,
  canonicalProjectionJson,
  structuredLocationsSubquerySql,
};

export function listingProjectionDigest(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("listing projection row is invalid");
  const projection = {};
  for (const field of PUBLIC_LISTING_PROJECTION_FIELDS) {
    const value = row[field];
    projection[field] = value === undefined ? null : value;
  }
  return createHash("sha256").update(canonicalProjectionJson(projection)).digest("hex");
}
