export declare function planLegacySettlement(env: Record<string, string | undefined>, fetchImpl?: typeof fetch): Promise<Record<string, any>>;
export declare function applyLegacySettlement(env: Record<string, string | undefined>, fetchImpl?: typeof fetch, options?: { digest?: string }): Promise<Record<string, any>>;
export declare function readbackLegacySettlement(env: Record<string, string | undefined>, fetchImpl?: typeof fetch): Promise<Record<string, any>>;
