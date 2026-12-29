import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { D1FranchiseRowSchema, type D1FranchiseRow } from "../src/lib/shared-schemas";
import {
  isPublicListingRow,
  isReservedListingSlug,
  isValidListingSlug,
} from "../src/lib/public-listing.js";
import {
  BUILD_LISTING_SQL,
  BUILD_SITE_ID as PROJECTION_BUILD_SITE_ID,
  REMOVED_LISTING_SLUGS_SQL,
  buildRemovedListingSlugsSql,
} from "../src/lib/listing-build-projection.mjs";
import {
  parseRemovedListingSlugRows,
  renderRemovedListingPage,
} from "../src/lib/listing-removed-stub.mjs";

export const BUILD_SITE_ID = PROJECTION_BUILD_SITE_ID;

export const BUILD_SQL = BUILD_LISTING_SQL;

export { REMOVED_LISTING_SLUGS_SQL, buildRemovedListingSlugsSql, renderRemovedListingPage };

export interface D1TransportInfo {
  status?: number;
  ok?: boolean;
  redirected?: boolean;
}

interface D1StatementMeta {
  changes: number;
  rows_read: number;
  truncated?: boolean;
}

export interface BuildOutput {
  path: string;
  content: string;
}

export interface BuildRemoval {
  path: string;
  marker?: string;
}

export interface StageOptions {
  simulateFailureAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertMeta(meta: unknown, label: string): D1StatementMeta {
  if (!isRecord(meta)) throw new Error(`${label}: D1 meta is missing`);
  if (meta.truncated === true) throw new Error(`${label}: D1 result is truncated`);
  if (!Number.isSafeInteger(meta.changes) || (meta.changes as number) < 0) throw new Error(`${label}: D1 meta.changes is missing or malformed`);
  if (!Number.isSafeInteger(meta.rows_read) || (meta.rows_read as number) < 0) throw new Error(`${label}: D1 meta.rows_read is missing or malformed`);
  return {
    changes: meta.changes as number,
    rows_read: meta.rows_read as number,
    truncated: meta.truncated === true,
  };
}

function validateEnvelope(envelope: unknown, label: string, seenMeta: D1StatementMeta[]): unknown[] {
  if (!isRecord(envelope)) throw new Error(`${label}: D1 statement envelope is invalid`);
  if (envelope.success !== true) throw new Error(`${label}: D1 statement did not succeed`);
  if (!Array.isArray(envelope.results)) throw new Error(`${label}: D1 statement results are missing`);
  const meta = assertMeta(envelope.meta, label);
  seenMeta.push(meta);
  return envelope.results;
}

export function validateD1HttpPayload(payload: unknown, transport: D1TransportInfo = {}): D1FranchiseRow[] {
  const label = "D1 HTTP query";
  if (transport.status !== 200 || transport.ok === false || transport.redirected === true) {
    throw new Error(`${label} failed: HTTP ${transport.status ?? "invalid"}`);
  }
  if (!isRecord(payload)) throw new Error(`${label}: response is not an object`);
  if (payload.success !== true) throw new Error(`${label}: response success is not true`);
  if (Array.isArray(payload.errors) && payload.errors.length > 0) throw new Error(`${label}: response reported errors`);
  if (!Array.isArray(payload.result) || payload.result.length !== 1) throw new Error(`${label}: response result shape is invalid`);
  const meta: D1StatementMeta[] = [];
  const rawRows = validateEnvelope(payload.result[0], label, meta);
  const rows = z.array(D1FranchiseRowSchema).parse(rawRows);
  return validateRowsForBuild(rows, `${label} rows`);
}

export function extractD1WranglerRows(output: unknown, label = "D1 wrangler query"): unknown[] {
  if (typeof output !== "string" || !output.trim()) throw new Error(`${label}: output is empty`);
  let parsed: unknown[] | null = null;
  for (let start = 0; start < output.length && parsed === null; start += 1) {
    if (output[start] !== "[") continue;
    for (let end = output.length - 1; end > start; end -= 1) {
      if (output[end] !== "]") continue;
      try {
        const candidate: unknown = JSON.parse(output.slice(start, end + 1));
        if (Array.isArray(candidate) && candidate.some((item) => isRecord(item) && "results" in item)) {
          parsed = candidate;
          break;
        }
      } catch {
        // keep scanning for the JSON envelope
      }
    }
  }
  if (!parsed) throw new Error(`${label}: no JSON result envelope found`);
  const meta: D1StatementMeta[] = [];
  const rawRows: unknown[] = [];
  for (const envelope of parsed) {
    if (!isRecord(envelope)) continue;
    if (!("results" in envelope)) continue;
    rawRows.push(...validateEnvelope(envelope, label, meta));
  }
  if (meta.length === 0) throw new Error(`${label}: no statement result metadata found`);
  return rawRows;
}

export function validateD1WranglerOutput(output: unknown): D1FranchiseRow[] {
  const label = "D1 wrangler query";
  const rows = z.array(D1FranchiseRowSchema).parse(extractD1WranglerRows(output, label));
  return validateRowsForBuild(rows, `${label} rows`);
}

export function validateRemovedListingSlugRows(rows: unknown, label = "removed listing slugs"): string[] {
  return parseRemovedListingSlugRows(rows, label);
}

export function validateRowsForBuild(rows: unknown, label = "build rows"): D1FranchiseRow[] {
  if (!Array.isArray(rows)) throw new Error(`${label}: rows are not an array`);
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) throw new Error(`${label}: row is not an object`);
    const candidate = row as unknown as D1FranchiseRow;
    if (row.publication_status !== "published") throw new Error(`${label}: non-public row reached the build: ${String(row.id)}`);
    if (!isPublicListingRow(row)) throw new Error(`${label}: ineligible listing status reached the build: ${String(row.id)}`);
    if (!isValidListingSlug(String(row.slug ?? ""))) {
      if (isReservedListingSlug(String(row.slug ?? ""))) throw new Error(`${label}: listing slug collides with a reserved route: ${String(row.slug)}`);
      throw new Error(`${label}: invalid listing slug: ${String(row.slug)}`);
    }
    if (seen.has(String(row.slug))) throw new Error(`${label}: duplicate listing route: ${String(row.slug)}`);
    seen.add(String(row.slug));
    void candidate;
  }
  return rows as D1FranchiseRow[];
}

export function validateBuildOutputs(
  rows: D1FranchiseRow[],
  detailHtmlBySlug: Map<string, string>,
  indexHtml: string | null | undefined,
  stubHtmlBySlug: Map<string, string> = new Map(),
): { routeCount: number; stubCount: number } {
  const slugs = new Set(rows.map((row) => row.slug));
  if (detailHtmlBySlug.size !== slugs.size) throw new Error("build outputs do not cover every listing route once");
  for (const slug of slugs) {
    const html = detailHtmlBySlug.get(slug);
    if (typeof html !== "string" || html.length === 0) throw new Error(`missing detail output for ${slug}`);
    if (!html.includes(`slug=${slug}`)) throw new Error(`detail output marker mismatch for ${slug}`);
    if (rows.length > 0 && indexHtml && !indexHtml.includes(`/peluang-usaha/${slug}`)) {
      throw new Error(`directory index does not link to generated route ${slug}`);
    }
  }
  for (const key of detailHtmlBySlug.keys()) {
    if (!slugs.has(key)) throw new Error(`unexpected detail output route ${key}`);
  }
  const expectedStubHtml = renderRemovedListingPage();
  for (const [slug, html] of stubHtmlBySlug) {
    if (slugs.has(slug)) throw new Error(`removed listing stub collides with a public listing route: ${slug}`);
    if (isReservedListingSlug(slug)) throw new Error(`removed listing stub uses a reserved route: ${slug}`);
    if (!isValidListingSlug(slug)) throw new Error(`removed listing stub uses an invalid slug: ${slug}`);
    if (typeof html !== "string" || html !== expectedStubHtml) throw new Error(`removed listing stub output mismatch for ${slug}`);
    if (detailHtmlBySlug.has(slug)) throw new Error(`removed listing stub duplicates a detail output route: ${slug}`);
  }
  return { routeCount: slugs.size, stubCount: stubHtmlBySlug.size };
}

export function stageAndPromote(
  rootDir: string,
  outputs: BuildOutput[],
  removals: BuildRemoval[] = [],
  options: StageOptions = {},
): { written: number; removed: number } {
  const root = path.resolve(rootDir);
  const stagingDir = fs.mkdtempSync(path.join(root, ".d1-build-staging-"));
  const backupDir = fs.mkdtempSync(path.join(root, ".d1-build-backup-"));
  const actions: Array<{ target: string; backup: string | null; existed: boolean }> = [];
  const removalActions: Array<{ target: string; backup: string }> = [];
  const resolveInside = (relativePath: string): string => {
    if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath) || relativePath.includes("..")) {
      throw new Error(`output path escapes the build root: ${String(relativePath)}`);
    }
    const absolute = path.resolve(root, relativePath);
    if (absolute !== root && !absolute.startsWith(root + path.sep)) {
      throw new Error(`output path escapes the build root: ${String(relativePath)}`);
    }
    let current = root;
    for (const part of path.relative(root, absolute).split(path.sep)) {
      if (!part) continue;
      current = path.join(current, part);
      if (fs.existsSync(current)) {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error(`output path crosses a symlink or junction: ${String(relativePath)}`);
      }
    }
    return absolute;
  };
  try {
    const stagedFiles = outputs.map((output, index) => {
      const target = resolveInside(output.path);
      const staged = path.join(stagingDir, `${String(index).padStart(5, "0")}`);
      fs.writeFileSync(staged, output.content, "utf8");
      const written = fs.readFileSync(staged, "utf8");
      if (written !== output.content) throw new Error(`staged output changed unexpectedly: ${output.path}`);
      return { target: String(target), staged: String(staged), display: String(output.path) };
    });
    let writeIndex = 0;
    for (const file of stagedFiles) {
      if (options.simulateFailureAt === `write:${writeIndex}`) throw new Error(`simulated promotion failure at ${file.display}`);
      fs.mkdirSync(path.dirname(file.target), { recursive: true });
      const existed = fs.existsSync(file.target);
      if (existed) {
        const backup = path.join(backupDir, `file-${String(writeIndex).padStart(5, "0")}`);
        fs.copyFileSync(file.target, backup);
        actions.push({ target: file.target, backup: String(backup), existed: true });
      } else {
        actions.push({ target: file.target, backup: null, existed: false });
      }
      fs.copyFileSync(file.staged, file.target);
      writeIndex += 1;
    }
    let removalIndex = 0;
    for (const removal of removals) {
      const target = resolveInside(removal.path);
      if (!fs.existsSync(target)) continue;
      const content = fs.readFileSync(target, "utf8");
      if (removal.marker && !content.includes(removal.marker)) continue;
      if (options.simulateFailureAt === `remove:${removalIndex}`) throw new Error(`simulated removal failure at ${String(removal.path)}`);
      const backup = path.join(backupDir, `remove-${String(removalIndex).padStart(5, "0")}`);
      fs.copyFileSync(target, backup);
      removalActions.push({ target: String(target), backup: String(backup) });
      fs.rmSync(target, { force: true });
      removalIndex += 1;
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    return { written: stagedFiles.length, removed: removalActions.length };
  } catch (error) {
    for (let index = removalActions.length - 1; index >= 0; index -= 1) {
      const action = removalActions[index];
      try { fs.copyFileSync(action.backup, action.target); } catch { /* best effort restore below */ }
    }
    for (let index = actions.length - 1; index >= 0; index -= 1) {
      const action = actions[index];
      try {
        if (action.existed && action.backup) fs.copyFileSync(action.backup, action.target);
        else if (!action.existed) fs.rmSync(action.target, { force: true });
      } catch { /* preserve the original failure */ }
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
}
