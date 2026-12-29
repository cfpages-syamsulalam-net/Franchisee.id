export declare const REMOVED_LISTING_STUB_MARKER: string;
export declare const REMOVED_LISTING_STUB_SENTENCE: string;
export declare const REMOVED_LISTING_STUB_HTML: string;
export declare function renderRemovedListingPage(): string;
export declare function parseRemovedListingSlugRows(rows: unknown, label?: string): string[];
export declare function resolveRemovedListingStubSlugs(
  removedSlugs: unknown,
  publicSlugs: Iterable<string>,
): string[];
