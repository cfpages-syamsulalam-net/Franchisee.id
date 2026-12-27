export declare function runHostPublishBuild(options?: {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  distDir?: string;
  log?: (line: string) => void;
  runSiteBuild?: (env: Record<string, string | undefined>) => void | Promise<void>;
}): Promise<{ mode: string; receipt: null | Record<string, unknown>; attemptId?: string }>;
