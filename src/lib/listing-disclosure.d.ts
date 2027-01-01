export interface ListingDisclosureInput {
  listing_declared?: number | boolean | string | null;
  stpw_number?: string | null;
  verification_tier?: string | null;
  source_sheet?: string | null;
  status?: string | null;
  brand_name_match?: number | boolean | string | null;
  brand_name_match_checked_at?: string | null;
  brand_name_match_registration?: string | null;
  brand_name_match_class?: string | null;
  brand_name_match_expiry?: string | null;
  brand_name_match_url?: string | null;
}

export interface NameMatchPublic {
  label: string;
  url: string;
  checked_at: string;
  registration_number: string;
  trademark_class: string;
  expiry_date: string;
}

export interface ListingDisclosureItem {
  key: string;
  label: string;
  status: string;
  status_label: string;
  anchor: string;
}

export interface ListingOfferView {
  type: "waralaba" | "kemitraan";
  type_label: string;
  stpw_number: string | null;
  sentence: string;
  jsonld_category: string;
}

export interface ListingDisclosureView {
  declared: boolean;
  brand_name_match: NameMatchPublic | null;
  overall_summary: string;
  offer_type: "waralaba" | "kemitraan";
  offer_type_label: string;
  stpw_number: string | null;
  offer_sentence: string;
  jsonld_category: string;
  items: ListingDisclosureItem[];
  premium_placement: boolean;
  unclaimed: boolean;
}

export interface ListingDisclosureJson {
  declared: boolean;
  overall_summary: string;
  brand_name_match: NameMatchPublic | null;
  offer_type: "waralaba" | "kemitraan";
  offer_type_label: string;
  stpw_number: string | null;
  offer_sentence: string;
  premium_placement: boolean;
  items: Array<ListingDisclosureItem & { link: string }>;
}

export declare const DISCLOSURE_ITEMS: ReadonlyArray<{ key: string; label: string; anchor: string }>;
export declare const DECLARED_LABEL: string;
export declare const UNVERIFIED_LABEL: string;
export declare const NAME_MATCH_LABEL: string;
export declare const NAME_MATCH_URL: string;

export declare function isDeclaredListing(row: unknown): boolean;
export declare function extractNameMatch(row: unknown): NameMatchPublic | null;
export declare function normalizeStpwNumber(value: unknown): string | null;
export declare function listingOfferType(row: ListingDisclosureInput | null | undefined): ListingOfferView;
export declare function listingDisclosure(row: ListingDisclosureInput | null | undefined): ListingDisclosureView;
export declare function disclosureAnchors(
  row: ListingDisclosureInput | null | undefined,
): ListingDisclosureView & { anchors: { ownership: string; stpw: string; items: string } };
export declare function renderDisclosureList(
  row: ListingDisclosureInput | null | undefined,
  options?: { compact?: boolean },
): string;
export declare function renderDisclosureJson(row: ListingDisclosureInput | null | undefined): ListingDisclosureJson;
export declare function listingOptionalFieldForDisplay(
  row: ListingDisclosureInput | null | undefined,
  text: unknown,
): string;
export declare function listingDescriptionForDisplay(
  row: ListingDisclosureInput | null | undefined,
  text: unknown,
  brandName: unknown,
): string;
