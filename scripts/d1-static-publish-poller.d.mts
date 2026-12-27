export declare class PollerError extends Error {
  code: string;
  constructor(message: string, code?: string);
}
export declare class ConflictError extends PollerError {}
export declare const ATTEMPT_COLUMNS: string;
export declare function validateConfiguration(env: any, options?: any): any;
export declare function d1Request(env: any, sql: string, params?: unknown[], fetchImpl?: typeof fetch): Promise<any>;
export declare function queryD1(env: any, sql: string, params?: unknown[], fetchImpl?: typeof fetch): Promise<any[]>;
export declare function mutateD1(env: any, sql: string, params?: unknown[], fetchImpl?: typeof fetch, expectedChanges?: number): Promise<any>;
export declare function run(env: any, fetchImpl?: typeof fetch, options?: any): Promise<any>;
export declare function dispatchHook(env: any, fetchImpl?: typeof fetch, options?: any): Promise<any>;
export declare function reserveAttempt(env: any, fetchImpl?: typeof fetch, options?: any): Promise<any>;
export declare function prepareReceiptTemplate(env: any, distDir: string, options?: any): Promise<any>;
export declare function sealDistribution(env: any, distDir: string, options?: any): Promise<any>;
export declare function verifyBuiltReceipt(env: any, distDir: string, options?: any): Promise<any>;
export declare function dispatchDirect(env: any, fetchImpl?: typeof fetch, options?: any): Promise<any>;
export declare function finalizeAttempt(env: any, fetchImpl?: typeof fetch, options?: any): Promise<any>;
export declare function markFailed(env: any, fetchImpl?: typeof fetch, message?: string, options?: any): Promise<any>;
export declare function captureHostHookContext(env: any, fetchImpl?: typeof fetch): Promise<any>;
export declare function prepareHostReceipt(env: any, context: any, distDir: string, options?: any): Promise<any>;
export declare function sealHostDistribution(env: any, context: any, distDir: string, options?: any): Promise<any>;
export declare function isProductionHostBuild(env: any): boolean;
export declare function classifyHostBuild(env: any): 'normal' | 'preview' | 'production';
export declare function computeReceiptDigest(receipt: any): string;
export declare function validateReceipt(receipt: any, expected: any, options?: any): any;
export declare function normalizeAstroWrapper(bytes: Buffer | Uint8Array): Buffer;
