export declare const EXPLICIT_DELIMITER_RE: RegExp;
export interface DelimitedSegmentToken {
  type: "seg" | "sep";
  text: string;
}
export interface ParsedLabeledPhoneSegment {
  leadingWs: string;
  prefix: string;
  number: string;
  suffix: string;
  trailingWs: string;
}
export type LabeledPhoneSegmentLabelKind = "none" | "wa" | "other" | "conflict";
export interface PhoneCountryMetadataEntry {
  dialCode: string;
  internationalMobilePattern: string;
}
export interface NormalizedPhoneDigits {
  countryCode: string;
  localDigits: string;
  internationalDigits: string;
  kind: "mobile" | "international_mobile" | "landline" | "call_center";
  canUseWhatsApp: boolean;
}
export declare function splitDelimitedSegments(rawText: unknown): DelimitedSegmentToken[];
export declare function consumeGroupedPhoneCandidate(value: string): string;
export declare function parseLabeledPhoneSegment(segment: string): ParsedLabeledPhoneSegment | null;
export declare function classifyLabeledPhoneSegmentLabel(labeled: ParsedLabeledPhoneSegment | null | undefined): LabeledPhoneSegmentLabelKind;
export declare function hasUsefulDigitVariety(digits: string): boolean;
export declare function isIndonesianLandlineDigits(digits: string): boolean;
export declare function resolveWholePhoneDestination(
  value: string,
  countryMetadata?: ReadonlyArray<PhoneCountryMetadataEntry>,
): NormalizedPhoneDigits | null;
export declare function trimInlineWs(text: unknown): string;
export declare function leadingInlineWs(text: unknown): string;
export declare function trailingInlineWs(text: unknown): string;
