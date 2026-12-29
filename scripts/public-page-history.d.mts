export declare const MAX_DEPLOYMENT_FILES: number;
export declare const MAX_PAGE_HISTORY_PATHS: number;
export declare const MAX_PAGE_HISTORY_BYTES: number;
export declare const PUBLIC_PAGE_HISTORY_MERGE_SQL: string;
export declare const PUBLIC_PAGE_HISTORY_SEED_SQL: string;
export declare const PUBLIC_PAGE_HISTORY_READ_SQL: string;
export declare const SITE_PAGE_HISTORY_SEED_NOTICE: string;
export declare const TECHNICAL_HTML_PATHS: ReadonlyArray<string>;
export declare function isTechnicalHtmlPath(relPath: string): boolean;
export declare function normalizePageHistoryPaths(value: unknown, label?: string): string[];
export declare interface DistributionInventory {
  rootDir: string;
  files: string[];
  fileSet: Set<string>;
  fileCount: number;
  htmlEntries: Array<{
    relative: string;
    absolute: string;
    address: { path: string; route: string; key: string; kind: string };
    isStub: boolean;
    isTechnical: boolean;
    bytes: Buffer;
  }>;
  publicHtmlPaths: string[];
  existingStubs: string[];
  technicalHtmlPaths: string[];
}
export declare function inventoryDistribution(rootDir: string, options?: { label?: string }): DistributionInventory;
export declare function collectPublicHtmlPaths(rootDir: string, options?: { label?: string }): string[];
export declare function computeMissingPaths(historicalPaths: string[], currentPaths: string[]): string[];
export declare function assertDeploymentFileBudget(
  inventoryOrDir: string | DistributionInventory,
  stubWritePaths: string[],
  options?: { reserveReceiptFile?: boolean; maxFiles?: number },
): { fileCount: number; remainingFileCapacity: number };
export declare function mergePageHistory(options: {
  env: Record<string, unknown>;
  siteId: string;
  currentPaths: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  errorFactory?: (message: string) => Error;
}): Promise<{ currentPaths: string[]; historicalPaths: string[] }>;
export declare function reconcilePublicPageHistory(options: {
  env: Record<string, unknown>;
  siteId: string;
  distDir: string;
  inventory?: DistributionInventory | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  reserveReceiptFile?: boolean;
  maxFiles?: number;
  errorFactory?: (message: string) => Error;
  log?: ((line: string) => void) | null;
}): Promise<{
  currentPaths: string[];
  historicalPaths: string[];
  missingPaths: string[];
  stubPaths: string[];
  stubRoutes: string[];
  fileCount: number;
  remainingFileCapacity: number;
}>;
export declare function seedHistory(options: {
  env: Record<string, unknown>;
  siteId: string;
  folder?: string;
  paths?: string[] | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  errorFactory?: (message: string) => Error;
}): Promise<{
  applied: boolean;
  preserved: boolean;
  paths: string[];
  submittedPaths: string[];
}>;
export declare function runSeedCli(
  argv: string[],
  options?: { stdout?: { write(value: string): unknown }; env?: Record<string, unknown>; fetchImpl?: typeof fetch },
): Promise<Record<string, unknown>>;
