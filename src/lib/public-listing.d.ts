export const PUBLIC_LISTING_STATUSES: string[];
export const PUBLIC_LISTING_STATUS_SQL: string;
export const PUBLIC_LISTING_PREDICATE: string;
export const RESERVED_LISTING_SLUGS: string[];
export function isPublicListingRow(row: Record<string, unknown>): boolean;
export function isReservedListingSlug(slug: string): boolean;
export function isValidListingSlug(slug: string): boolean;
export function escapeScriptJson(value: unknown): string;
