export declare const BUILD_SITE_ID: string;
export declare const ACTIVE_PACKAGE_ORDER_SQL: string;
export declare const PUBLIC_LISTING_PROJECTION_FIELDS: ReadonlyArray<string>;
export declare function activePackageIdSubquerySql(franchiseAlias?: string, alias?: string): string;
export declare function structuredLocationsSubquerySql(franchiseAlias?: string): string;
export declare function buildListingSql(siteId?: string): string;
export declare const BUILD_LISTING_SQL: string;
export declare function canonicalProjectionJson(value: unknown): string;
export declare function listingProjectionDigest(row: unknown): string;
