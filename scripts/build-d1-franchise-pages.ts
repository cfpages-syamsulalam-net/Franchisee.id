import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { D1FranchiseRowSchema, type D1FranchiseRow } from "../src/lib/shared-schemas";
import { buildListingHtml, buildUnclaimedItems, compareFranchises, renderDetailPage, sha256, stableJson } from "./d1-page-renderer";
import {
  validateD1HttpPayload,
  validateD1WranglerOutput,
  validateRowsForBuild,
  validateRemovedListingSlugRows,
  extractD1WranglerRows,
  BUILD_SQL,
  BUILD_SITE_ID,
  buildRemovedListingSlugsSql,
  renderRemovedListingPage,
  stageAndPromote,
  validateBuildOutputs,
} from "./d1-build-core";
import {
  fetchPublicExportBounded,
  fetchRemovedListingSlugsBounded,
  stagedRemovedListingSlugsPath,
} from "./d1-public-export.mjs";
import { resolveRemovedListingStubSlugs } from "../src/lib/listing-removed-stub.mjs";

const ROOT_DIR = resolve(__dirname, "..");
const DETAIL_TEMPLATE_PATH = join(ROOT_DIR, "templates", "detail-franchise-tpl.html");
const LISTING_TEMPLATE_PATH = join(ROOT_DIR, "templates", "peluang-usaha-tpl.html");
const OUTPUT_DIR = join(ROOT_DIR, "peluang-usaha");
const JSON_DIR = join(ROOT_DIR, "json");
const MANIFEST_PATH = join(JSON_DIR, "d1-generated-pages-manifest.json");
const UNCLAIMED_JSON_PATH = join(JSON_DIR, "unclaimed-brands.json");
const STATIC_DATA_PATH = join(JSON_DIR, "d1-franchise-static-data.json");
const REMOVED_SLUGS_PATH = join(JSON_DIR, "d1-removed-listing-slugs.json");
const SITE_ID = "site_franchisee_id";
const DEFAULT_ACCOUNT = "franchise-network";
const DEFAULT_CLOUDFLARE_ACCOUNT_ID = "0ba63b7f0096bc267a93fe5c80b1f571";
const DEFAULT_D1_DATABASE_ID = "812cd8ac-edd0-45d9-981f-c9a15358317b";
const GENERATOR_NAME = "d1-franchise-pages";
const GENERATED_MARKER = "<!-- d1-generated:franchisee.id";
const FETCH_TIMEOUT_MS = 30000;

const ManifestSchema = z.object({
  generator: z.string(),
  site_id: z.string(),
  generated_at: z.string(),
  index: z
    .object({
      path: z.string(),
      hash: z.string(),
    })
    .optional(),
  pages: z.record(
    z.string(),
    z.object({
      franchise_id: z.string(),
      slug: z.string(),
      path: z.string(),
      hash: z.string(),
      data_hash: z.string(),
      generated_at: z.string(),
    }),
  ),
});

type Manifest = z.infer<typeof ManifestSchema>;

interface BuildOptions {
  account: string;
  dryRun: boolean;
  prune: boolean;
  writeBridgePages: boolean;
  limit: number | null;
  fromJson: string;
  removedSlugsFromJson: string;
  exportStagingOut: string;
}

interface BuildStats {
  fetched: number;
  detailWritten: number;
  detailSkipped: number;
  detailPruned: number;
  stubSlugs: number;
  stubWritten: number;
  indexWritten: boolean;
  indexSkipped: boolean;
  unclaimedWritten: boolean;
}

function toRepoPath(filePath: string) {
  return filePath.replace(ROOT_DIR, "").replace(/^[\\/]/, "").replace(/\\/g, "/");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const rows = options.fromJson ? loadRowsFromJson(options.fromJson) : await fetchRowsFromD1(options);
  validateRowsForBuild(rows);
  const franchises = options.limit ? rows.slice(0, options.limit) : rows;
  validateRowsForBuild(franchises);
  const removedSlugRows = options.fromJson
    ? loadRemovedSlugRowsFromJson(options.removedSlugsFromJson)
    : await fetchRemovedListingSlugsFromD1(options);
  const removedListingSlugs = validateRemovedListingSlugRows(removedSlugRows, "removed listing slugs");
  const stubSlugs = resolveRemovedListingStubSlugs(removedListingSlugs, franchises.map((row) => row.slug));
  const shouldRenderBridgePages = options.writeBridgePages || options.dryRun;
  const previousManifest = shouldRenderBridgePages ? loadManifest() : null;
  const template = shouldRenderBridgePages ? readFileSync(DETAIL_TEMPLATE_PATH, "utf8") : "";
  const listingTemplate = shouldRenderBridgePages ? readFileSync(LISTING_TEMPLATE_PATH, "utf8") : "";

  const now = new Date().toISOString();
  const nextManifest: Manifest = {
    generator: GENERATOR_NAME,
    site_id: SITE_ID,
    generated_at: now,
    pages: {},
  };

  const stats: BuildStats = {
    fetched: franchises.length,
    detailWritten: 0,
    detailSkipped: 0,
    detailPruned: 0,
    stubSlugs: stubSlugs.length,
    stubWritten: 0,
    indexWritten: false,
    indexSkipped: false,
    unclaimedWritten: false,
  };

  const sorted = [...franchises].sort(compareFranchises);
  const listingHtml = shouldRenderBridgePages ? buildListingHtml(sorted, listingTemplate) : "";
  const detailHtmlBySlug = new Map<string, string>();
  const outputs: Array<{ path: string; content: string }> = [];

  if (shouldRenderBridgePages) {
    for (const row of sorted) {
      const html = renderDetailPage(row, template);
      const hash = sha256(html);
      const pagePath = join(OUTPUT_DIR, `${row.slug}.html`);
      const relativePath = toRepoPath(pagePath);
      const previous = previousManifest?.pages[row.slug];
      nextManifest.pages[row.slug] = {
        franchise_id: row.id,
        slug: row.slug,
        path: relativePath,
        hash,
        data_hash: sha256(stableJson(row)),
        generated_at: now,
      };
      detailHtmlBySlug.set(row.slug, html);
      if (previous?.hash === hash && existsSync(pagePath)) {
        stats.detailSkipped++;
        continue;
      }
      stats.detailWritten++;
      outputs.push({ path: relativePath, content: html });
    }
    const stubHtmlBySlug = new Map<string, string>();
    for (const slug of stubSlugs) {
      const html = renderRemovedListingPage();
      stubHtmlBySlug.set(slug, html);
      stats.stubWritten++;
      outputs.push({ path: toRepoPath(join(OUTPUT_DIR, `${slug}.html`)), content: html });
    }
    const indexHtml = listingHtml;
    const indexPath = join(OUTPUT_DIR, "index.html");
    nextManifest.index = { path: toRepoPath(indexPath), hash: sha256(indexHtml) };
    if (previousManifest?.index?.hash === sha256(indexHtml) && existsSync(indexPath)) {
      stats.indexSkipped = true;
    } else {
      stats.indexWritten = true;
      outputs.push({ path: toRepoPath(indexPath), content: indexHtml });
    }
    validateBuildOutputs(sorted, detailHtmlBySlug, indexHtml, stubHtmlBySlug);
  }

  const unclaimed = buildUnclaimedItems(sorted);
  const unclaimedContent = JSON.stringify(unclaimed);
  const existingUnclaimed = existsSync(UNCLAIMED_JSON_PATH) ? readFileSync(UNCLAIMED_JSON_PATH, "utf8") : null;
  if (existingUnclaimed !== unclaimedContent) {
    stats.unclaimedWritten = true;
    outputs.push({ path: toRepoPath(UNCLAIMED_JSON_PATH), content: unclaimedContent });
  }
  outputs.push({ path: toRepoPath(STATIC_DATA_PATH), content: `${JSON.stringify(sorted, null, 2)}\n` });
  outputs.push({ path: toRepoPath(REMOVED_SLUGS_PATH), content: `${JSON.stringify(stubSlugs, null, 2)}\n` });
  if (options.writeBridgePages) {
    outputs.push({ path: toRepoPath(MANIFEST_PATH), content: `${JSON.stringify(nextManifest, null, 2)}\n` });
  }

  const removals: Array<{ path: string; marker: string }> = [];
  if (options.writeBridgePages && options.prune && previousManifest) {
    const currentSlugs = new Set(sorted.map((row) => row.slug));
    const stubSlugSet = new Set(stubSlugs);
    for (const [slug, page] of Object.entries(previousManifest.pages)) {
      if (stubSlugSet.has(slug)) continue;
      if (currentSlugs.has(slug) && nextManifest.pages[slug]?.path === page.path) continue;
      const pagePath = resolve(ROOT_DIR, page.path);
      const relative = toRepoPath(pagePath);
      if (relative.startsWith("..") || !existsSync(pagePath)) continue;
      removals.push({ path: relative, marker: GENERATED_MARKER });
      stats.detailPruned++;
    }
  }

  if (!options.dryRun) {
    stageAndPromote(ROOT_DIR, outputs, removals);
  }
  const exportStagingPath = options.exportStagingOut || process.env.PUBLISH_EXPORT_STAGING_FILE || "";
  if (exportStagingPath) {
    writeStagedExport(exportStagingPath, sorted);
    writeStagedRemovedSlugs(exportStagingPath, stubSlugs);
  }

  printStats(stats, options);
}

function writeStagedExport(targetPath: string, rows: D1FranchiseRow[]) {
  writeStagedJson(targetPath, rows, "public-export");
}

function writeStagedRemovedSlugs(targetPath: string, slugs: string[]) {
  writeStagedJson(stagedRemovedListingSlugsPath(targetPath), slugs, "removed-listing-slugs");
}

function writeStagedJson(targetPath: string, value: unknown, label: string) {
  if (typeof targetPath !== "string" || !targetPath.trim()) throw new Error("export staging path is invalid");
  const rawParts = targetPath.split(/[\\/]/);
  if (rawParts.includes("..")) throw new Error("export staging path must not contain traversal segments");
  const resolved = resolve(targetPath);
  const parts = resolved.split(/[\\/]/);
  if (parts.includes("..")) throw new Error("export staging path must not contain traversal segments");
  let current = resolved.match(/^[A-Za-z]:\\/) ? resolved.slice(0, 3) : "/";
  const rel = resolved.slice(current.length).split(/[\\/]/).filter(Boolean);
  for (const seg of rel) {
    current = join(current, seg);
    if (existsSync(current)) {
      const { lstatSync } = require("node:fs");
      if (lstatSync(current).isSymbolicLink()) throw new Error("export staging path crosses a symlink or junction");
    }
  }
  const { mkdirSync, renameSync, rmSync, writeFileSync } = require("node:fs");
  const parent = dirname(resolved);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tempPath = join(parent, `.public-${label}-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(tempPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tempPath, resolved);
  } finally {
    if (existsSync(tempPath)) rmSync(tempPath, { force: true });
  }
}

function parseArgs(args: string[]): BuildOptions {
  const options: BuildOptions = {
    account: DEFAULT_ACCOUNT,
    dryRun: false,
    prune: true,
    writeBridgePages: false,
    limit: null,
    fromJson: "",
    removedSlugsFromJson: "",
    exportStagingOut: "",
  };

  const seenFlags = new Set<string>();
  const requireValue = (flag: string, idx: number): string => {
    if (seenFlags.has(flag)) throw new Error(`Duplicate argument: ${flag}`);
    seenFlags.add(flag);
    const val = args[idx];
    if (val === undefined || val === "" || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run" || arg === "--no-prune" || arg === "--write-bridge-pages") {
      if (seenFlags.has(arg)) throw new Error(`Duplicate argument: ${arg}`);
      seenFlags.add(arg);
      if (arg === "--dry-run") options.dryRun = true;
      else if (arg === "--no-prune") options.prune = false;
      else options.writeBridgePages = true;
    } else if (arg === "--account") options.account = requireValue(arg, ++i);
    else if (arg === "--limit") {
      const rawLimit = requireValue(arg, ++i);
      if (!/^\d+$/.test(rawLimit)) throw new Error("--limit must be a positive integer");
      options.limit = Number.parseInt(rawLimit, 10);
    }
    else if (arg === "--from-json") options.fromJson = requireValue(arg, ++i);
    else if (arg === "--removed-slugs-from-json") options.removedSlugsFromJson = requireValue(arg, ++i);
    else if (arg === "--export-staging-out") options.exportStagingOut = requireValue(arg, ++i);
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.limit !== null && (!Number.isInteger(options.limit) || options.limit < 1)) {
    throw new Error("--limit must be a positive integer");
  }
  if (options.fromJson && !options.removedSlugsFromJson) {
    throw new Error("--from-json requires --removed-slugs-from-json so removed listings cannot be skipped");
  }
  if (options.removedSlugsFromJson && !options.fromJson) {
    throw new Error("--removed-slugs-from-json requires --from-json");
  }

  return options;
}

function printHelp() {
  console.log(`Usage:
  pnpm run build:d1:franchises:dry
  pnpm run build:d1:franchises

Options:
  --dry-run           Query/parse/render without writing files
  --write-bridge-pages
                      Also write legacy root /peluang-usaha/*.html bridge files and manifest
  --no-prune          Do not delete previously D1-generated pages missing from D1
  --account <alias>   cfman account alias, defaults to franchise-network
  --limit <number>    Render only the first N D1 rows
  --from-json <path>  Build from a saved D1 row JSON array instead of querying remote D1
  --removed-slugs-from-json <path>
                      Offline removed-slug rows; required with --from-json
`);
}

async function fetchRowsFromD1(options: BuildOptions): Promise<D1FranchiseRow[]> {
  const sql = BUILD_SQL;
  const token = resolveOptionalCloudflareToken(options.account);
  if (token) {
    return fetchRowsFromD1Http(sql, token);
  }

  return fetchRowsFromD1Wrangler(sql, options);
}

async function fetchRowsFromD1Http(sql: string, token: string): Promise<D1FranchiseRow[]> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_CLOUDFLARE_ACCOUNT_ID;
  const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID || DEFAULT_D1_DATABASE_ID;
  const result = await fetchPublicExportBounded({
    env: {
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_D1_DATABASE_ID: databaseId,
      CLOUDFLARE_API_TOKEN: token,
    },
    sql,
    fetchImpl: fetch,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  return validateD1HttpPayload(result.payload, { status: 200, ok: true, redirected: false });
}

function runWranglerD1Query(sql: string, options: BuildOptions): string {
  const token = resolveCloudflareToken(options.account);
  const result =
    process.platform === "win32"
      ? spawnSync(resolvePowerShell(), ["-NoProfile", "-Command", windowsWranglerCommand(sql)], {
          cwd: ROOT_DIR,
          encoding: "utf8",
          env: { ...process.env, CLOUDFLARE_API_TOKEN: token },
          maxBuffer: 20 * 1024 * 1024,
          timeout: FETCH_TIMEOUT_MS,
          windowsHide: true,
        })
      : spawnSync("pnpm", ["exec", "wrangler", "d1", "execute", "franchise_db", "--remote", "--command", sql], {
          cwd: ROOT_DIR,
          encoding: "utf8",
          env: { ...process.env, CLOUDFLARE_API_TOKEN: token },
          maxBuffer: 20 * 1024 * 1024,
          timeout: FETCH_TIMEOUT_MS,
          windowsHide: true,
        });

  if (result.error) throw new Error(`D1 query failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`D1 query failed:\n${result.stdout || ""}\n${result.stderr || ""}`);
  }
  return result.stdout || "";
}

function fetchRowsFromD1Wrangler(sql: string, options: BuildOptions): D1FranchiseRow[] {
  return validateD1WranglerOutput(runWranglerD1Query(sql, options));
}

async function fetchRemovedListingSlugsFromD1(options: BuildOptions): Promise<unknown[]> {
  const sql = buildRemovedListingSlugsSql(BUILD_SITE_ID);
  const token = resolveOptionalCloudflareToken(options.account);
  if (token) {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_CLOUDFLARE_ACCOUNT_ID;
    const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID || DEFAULT_D1_DATABASE_ID;
    const result = await fetchRemovedListingSlugsBounded({
      env: {
        CLOUDFLARE_ACCOUNT_ID: accountId,
        CLOUDFLARE_D1_DATABASE_ID: databaseId,
        CLOUDFLARE_API_TOKEN: token,
      },
      sql,
      fetchImpl: fetch,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    return result.rows;
  }
  return extractD1WranglerRows(runWranglerD1Query(sql, options), "D1 wrangler removed listing slugs query");
}

function resolveOptionalCloudflareToken(account: string) {
  return readCfmanToken(account) || process.env.CLOUDFLARE_API_TOKEN || "";
}

function resolveCloudflareToken(account: string) {
  const tokenFromCfman = readCfmanToken(account);
  if (tokenFromCfman) return tokenFromCfman;
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  throw new Error(`No Cloudflare token found for cfman account "${account}" and CLOUDFLARE_API_TOKEN is not set`);
}

function readCfmanToken(account: string) {
  const configPath =
    process.platform === "win32"
      ? process.env.APPDATA
        ? join(process.env.APPDATA, "cfman", "tokens.json")
        : ""
      : process.env.HOME
        ? join(process.env.HOME, ".config", "cfman", "tokens.json")
        : "";

  if (!configPath || !existsSync(configPath)) return "";

  const parsed = JSON.parse(readFileSync(configPath, "utf8"));
  const token = parsed?.[account];
  return typeof token === "string" ? token : "";
}

function resolvePowerShell() {
  const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  return existsSync(pwsh) ? pwsh : "powershell.exe";
}

function windowsWranglerCommand(sql: string) {
  return `pnpm exec wrangler d1 execute franchise_db --remote --command @'
${sql}
'@`;
}

function loadRowsFromJson(filePath: string): D1FranchiseRow[] {
  const resolved = resolve(ROOT_DIR, filePath);
  const parsed = JSON.parse(readFileSync(resolved, "utf8"));
  return z.array(D1FranchiseRowSchema).parse(parsed);
}

function loadRemovedSlugRowsFromJson(filePath: string): unknown {
  if (!filePath) throw new Error("removed listing slugs file is required");
  const resolved = resolve(ROOT_DIR, filePath);
  const parsed: unknown = JSON.parse(readFileSync(resolved, "utf8"));
  if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
    return parsed.map((slug) => ({ slug }));
  }
  return parsed;
}

function loadManifest(): Manifest | null {
  if (!existsSync(MANIFEST_PATH)) return null;
  const parsed = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const manifest = ManifestSchema.parse(parsed);
  if (manifest.generator !== GENERATOR_NAME || manifest.site_id !== SITE_ID) return null;
  return manifest;
}

function printStats(stats: BuildStats, options: BuildOptions) {
  console.log("D1 franchise page build:");
  console.log(`- fetched=${stats.fetched}`);
  console.log(`- bridge_pages=${options.writeBridgePages ? "written" : options.dryRun ? "validated_dry_run" : "disabled"}`);
  console.log(`- detail_written=${stats.detailWritten}`);
  console.log(`- detail_skipped=${stats.detailSkipped}`);
  console.log(`- detail_pruned=${stats.detailPruned}`);
  console.log(`- removed_listing_stub_slugs=${stats.stubSlugs}`);
  console.log(`- removed_listing_stubs_written=${stats.stubWritten}`);
  console.log(`- index_written=${stats.indexWritten ? 1 : 0}`);
  console.log(`- index_skipped=${stats.indexSkipped ? 1 : 0}`);
  console.log(`- unclaimed_json_written=${stats.unclaimedWritten ? 1 : 0}`);
  if (options.dryRun) console.log("- dry_run=1");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
