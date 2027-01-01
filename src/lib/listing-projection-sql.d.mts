export declare const BUILD_SITE_ID: string;
export declare const ACTIVE_PACKAGE_ORDER_SQL: string;
export declare const PUBLIC_LISTING_PROJECTION_FIELDS: ReadonlyArray<string>;
export declare const LISTING_CONTACT_KEYS: ReadonlyArray<string>;
export declare const FRANCHISE_BUSINESS_FIELDS: ReadonlyArray<string>;
export declare function activePackageIdSubquerySql(franchiseAlias?: string, alias?: string): string;
export declare function structuredLocationsSubquerySql(franchiseAlias?: string): string;
export declare function unexpectedListingContactExistsSql(franchiseAlias?: string): string;
export declare function effectiveContactSqlExpr(
  column: string,
  options?: { useListingContact?: boolean; profileGuardExpr?: string | null },
): string;
export declare function buildListingSql(siteId?: string, options?: { allowTestPolicy?: boolean }): string;
export declare const BUILD_LISTING_SQL: string;
export declare function jsonObjectSql(pairs: ReadonlyArray<readonly [string, string]>): string;
export declare function pendingSnapshotJsonSql(options?: {
  reviewAlias?: string;
  franchiseAlias?: string;
  publicationAlias?: string;
  profileAlias?: string;
  packageAlias?: string;
}): string;
export declare function canonicalProjectionJson(value: unknown): string;
