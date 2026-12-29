export declare const ORDINARY_D1_MAX_BYTES: number;
export declare const PUBLIC_EXPORT_MAX_BYTES: number;
export declare const PUBLIC_EXPORT_MAX_ROWS: number;
export declare const PUBLIC_EXPORT_PROBE_LIMIT: number;
export declare const REMOVED_LISTING_SLUGS_MAX_ROWS: number;
export declare const REMOVED_LISTING_SLUGS_STAGING_NAME: string;
export declare function stagedRemovedListingSlugsPath(exportFile: string): string;

export declare function readStreamBytesBounded(
  response: Response,
  maxBytes: number,
  label?: string,
): Promise<Buffer>;

export declare function validateD1SingleResultEnvelope(
  payload: unknown,
  label?: string,
): { rows: unknown[]; changes: number; meta: Record<string, unknown> };

export declare function fetchD1QueryBounded(options: {
  env: Record<string, unknown>;
  sql: string;
  params?: unknown[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  label?: string;
  errorFactory?: (message: string) => Error;
}): Promise<{
  rows: unknown[];
  changes: number;
  meta: Record<string, unknown>;
  payload: unknown;
  bytesRead: number;
}>;

export declare function withExportProbeLimit(sql: string, maxRows?: number): string;

export declare function fetchPublicExportBounded(options: {
  env: Record<string, unknown>;
  sql: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxRows?: number;
  errorFactory?: (message: string) => Error;
}): Promise<{
  rows: unknown[];
  changes: number;
  meta: Record<string, unknown>;
  payload: unknown;
  bytesRead: number;
}>;

export declare function fetchRemovedListingSlugsBounded(options: {
  env: Record<string, unknown>;
  sql: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxRows?: number;
  errorFactory?: (message: string) => Error;
}): Promise<{
  rows: unknown[];
  slugs: string[];
  changes: number;
  meta: Record<string, unknown>;
  payload: unknown;
  bytesRead: number;
}>;
