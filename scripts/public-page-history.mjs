import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchD1QueryBounded, ORDINARY_D1_MAX_BYTES } from './d1-public-export.mjs';
import { renderRemovedListingPage } from '../src/lib/listing-removed-stub.mjs';
import { isTechnicalHtmlPath, parseArtifact, TECHNICAL_HTML_PATHS } from './page-address.mjs';

export const MAX_DEPLOYMENT_FILES = 20000;
export const MAX_PAGE_HISTORY_PATHS = 20000;
export const MAX_PAGE_HISTORY_BYTES = 1048576;
export const PUBLIC_PAGE_HISTORY_MERGE_SQL = `UPDATE site_page_history
SET paths = (
  SELECT json_group_array(value)
  FROM (
    SELECT value FROM json_each(site_page_history.paths)
    UNION
    SELECT value FROM json_each(?)
  )
)
WHERE site_id = ?
  AND json_array_length(site_page_history.paths) > 0
RETURNING paths`;
export const PUBLIC_PAGE_HISTORY_SEED_SQL = `INSERT INTO site_page_history (site_id, paths, updated_at)
VALUES (?, ?, CURRENT_TIMESTAMP)
ON CONFLICT(site_id) DO UPDATE SET paths = excluded.paths, updated_at = CURRENT_TIMESTAMP
WHERE json_array_length(site_page_history.paths) = 0
RETURNING paths`;
export const PUBLIC_PAGE_HISTORY_READ_SQL = `SELECT paths FROM site_page_history WHERE site_id = ?`;
export const SITE_PAGE_HISTORY_SEED_NOTICE = 'Seed site_page_history from a verified local deployment inventory before the first production build.';

const STUB_BYTES = Buffer.from(renderRemovedListingPage(), 'utf8');
const SITE_ID_RE = /^[a-z0-9_]{1,80}$/;
export { TECHNICAL_HTML_PATHS, isTechnicalHtmlPath };

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ordinalCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertSiteId(siteId) {
  if (typeof siteId !== 'string' || !SITE_ID_RE.test(siteId)) throw new Error('invalid site id');
}

function assertHistoryByteLimit(serialized, label = 'page history') {
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PAGE_HISTORY_BYTES) throw new Error(`${label}: exceeds byte limit`);
}

function assertNotSymlink(absPath, label) {
  if (fs.existsSync(absPath)) {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) throw new Error(`${label}: path crosses a symlink`);
  }
}

function parseStorablePath(entry, label) {
  const address = parseArtifact(entry, label);
  if (address.kind === 'technical') throw new Error(`${label}: technical page is not stored`);
  return address;
}

export function normalizePageHistoryPaths(value, label = 'page history paths') {
  if (!Array.isArray(value)) throw new Error(`${label}: paths are not an array`);
  if (value.length > MAX_PAGE_HISTORY_PATHS) throw new Error(`${label}: too many paths`);
  const unique = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error(`${label}: path is not a string`);
    parseStorablePath(entry, label);
    unique.add(entry);
  }
  const sorted = [...unique].sort(ordinalCompare);
  assertHistoryByteLimit(JSON.stringify(sorted), label);
  return sorted;
}

export function inventoryDistribution(rootDir, { label = 'public HTML inventory' } = {}) {
  if (typeof rootDir !== 'string' || !rootDir || !fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`${label}: directory is missing`);
  }
  const root = path.resolve(rootDir);
  const files = [];
  const htmlEntries = [];
  const existingStubPaths = [];
  const technicalHtmlPaths = [];
  const walk = (directory, relPrefix) => {
    assertNotSymlink(directory, 'inventory');
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => ordinalCompare(a.name, b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error('inventory: symlink is not allowed');
      if (stat.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (!stat.isFile()) throw new Error('inventory: unsupported filesystem entry');
      files.push(relative);
      if (!entry.name.endsWith('.html')) continue;
      const bytes = fs.readFileSync(absolute);
      const address = parseArtifact(relative, label);
      const isStub = bytes.equals(STUB_BYTES);
      const isTechnical = address.kind === 'technical';
      htmlEntries.push({ relative, absolute, address, isStub, isTechnical, bytes });
      if (isStub) existingStubPaths.push(relative);
      else if (isTechnical) technicalHtmlPaths.push(relative);
    }
  };
  walk(root, '');
  files.sort(ordinalCompare);
  htmlEntries.sort((a, b) => ordinalCompare(a.relative, b.relative));
  const publicHtmlPaths = normalizePageHistoryPaths(
    htmlEntries.filter((entry) => !entry.isStub && !entry.isTechnical).map((entry) => entry.relative),
    label,
  );
  return {
    rootDir: root,
    files,
    fileSet: new Set(files),
    fileCount: files.length,
    htmlEntries,
    publicHtmlPaths,
    existingStubs: existingStubPaths.sort(ordinalCompare),
    technicalHtmlPaths: technicalHtmlPaths.sort(ordinalCompare),
  };
}

export function collectPublicHtmlPaths(rootDir, { label = 'public HTML inventory' } = {}) {
  return inventoryDistribution(rootDir, { label }).publicHtmlPaths;
}

function resolveInsideDist(distDir, relPath) {
  const root = path.resolve(distDir);
  const absolute = path.resolve(root, ...relPath.split('/'));
  if (absolute !== root && !absolute.startsWith(root + path.sep)) throw new Error('page history path escapes the distribution');
  let current = root;
  for (const segment of relPath.split('/')) {
    current = path.join(current, segment);
    assertNotSymlink(current, 'page history path');
  }
  return absolute;
}

export function computeMissingPaths(historicalPaths, currentPaths) {
  const currentKeys = new Set(currentPaths.map((entry) => parseArtifact(entry, 'current public path').key));
  return historicalPaths
    .filter((candidate) => !currentKeys.has(parseArtifact(candidate, 'historical page path').key))
    .sort(ordinalCompare);
}

export function assertDeploymentFileBudget(inventoryOrDir, stubWritePaths, { reserveReceiptFile = false, maxFiles = MAX_DEPLOYMENT_FILES } = {}) {
  const inventory = typeof inventoryOrDir === 'string'
    ? inventoryDistribution(inventoryOrDir, { label: 'deployment' })
    : inventoryOrDir;
  if (!inventory || !Array.isArray(inventory.files)) throw new Error('deployment inventory is invalid');
  const existing = inventory.fileSet instanceof Set ? inventory.fileSet : new Set(inventory.files);
  let count = existing.size;
  const toAdd = new Set();
  for (const stubPath of stubWritePaths) {
    if (!existing.has(stubPath)) toAdd.add(stubPath);
  }
  count += toAdd.size;
  if (reserveReceiptFile && !existing.has('publish-receipt.json')) count += 1;
  if (count > maxFiles) throw new Error(`deployment would contain ${count} files; limit is ${maxFiles}`);
  return { fileCount: count, remainingFileCapacity: maxFiles - count };
}

function parseHistoryRow(row, label, errorFactory, { requireNonEmpty = true } = {}) {
  if (!isRecord(row) || Object.keys(row).length !== 1 || typeof row.paths !== 'string') {
    throw errorFactory(`${label} row is invalid`);
  }
  if (Buffer.byteLength(row.paths, 'utf8') > MAX_PAGE_HISTORY_BYTES) throw errorFactory(`${label} exceeds byte limit`);
  let parsed;
  try {
    parsed = JSON.parse(row.paths);
  } catch {
    throw errorFactory(`${label} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) throw errorFactory(`${label}: paths are not an array`);
  if (new Set(parsed).size !== parsed.length) throw errorFactory(`${label} contains duplicate paths`);
  let paths;
  try {
    paths = normalizePageHistoryPaths(parsed, label);
  } catch (error) {
    throw errorFactory(error instanceof Error ? error.message : `${label} is invalid`);
  }
  if (requireNonEmpty && paths.length === 0) throw errorFactory(`${label} is empty`);
  return paths;
}

export async function mergePageHistory({
  env,
  siteId,
  currentPaths,
  fetchImpl = fetch,
  timeoutMs = 15000,
  errorFactory = (message) => new Error(message),
}) {
  assertSiteId(siteId);
  const normalizedCurrent = normalizePageHistoryPaths(currentPaths, 'current public paths');
  const serializedCurrent = JSON.stringify(normalizedCurrent);
  assertHistoryByteLimit(serializedCurrent, 'current public paths');
  const result = await fetchD1QueryBounded({
    env,
    sql: PUBLIC_PAGE_HISTORY_MERGE_SQL,
    params: [serializedCurrent, siteId],
    fetchImpl,
    timeoutMs,
    maxBytes: ORDINARY_D1_MAX_BYTES,
    label: 'D1 page history',
    errorFactory,
  });
  if (result.rows.length !== 1) throw errorFactory(`page history seed is missing or duplicated; ${SITE_PAGE_HISTORY_SEED_NOTICE}`);
  const historicalPaths = parseHistoryRow(result.rows[0], 'D1 page history', errorFactory);
  const historicalSet = new Set(historicalPaths);
  for (const submitted of normalizedCurrent) {
    if (!historicalSet.has(submitted)) throw errorFactory(`D1 page history response is missing submitted path: ${submitted}`);
  }
  return { currentPaths: normalizedCurrent, historicalPaths };
}

function validateMissingTargets(distDir, missingPaths) {
  const root = path.resolve(distDir);
  const writePaths = [];
  const existingStubs = [];
  for (const relPath of missingPaths) {
    const absolute = resolveInsideDist(root, relPath);
    if (fs.existsSync(absolute)) {
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`page history path is a symlink: ${relPath}`);
      if (stat.isDirectory()) throw new Error(`page history path is a directory: ${relPath}`);
      const bytes = fs.readFileSync(absolute);
      if (!bytes.equals(STUB_BYTES)) throw new Error(`missing historical path already contains a different page: ${relPath}`);
      existingStubs.push(relPath);
      continue;
    }
    let current = root;
    for (const segment of relPath.split('/').slice(0, -1)) {
      current = path.join(current, segment);
      if (fs.existsSync(current)) {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error(`page history path crosses a symlink: ${relPath}`);
        if (!stat.isDirectory()) throw new Error(`page history parent is not a directory: ${relPath}`);
      }
    }
    writePaths.push(relPath);
  }
  return { writePaths, existingStubs };
}

export async function reconcilePublicPageHistory({
  env,
  siteId,
  distDir,
  inventory = null,
  fetchImpl = fetch,
  timeoutMs = 15000,
  reserveReceiptFile = false,
  maxFiles = MAX_DEPLOYMENT_FILES,
  errorFactory = (message) => new Error(message),
  log = null,
}) {
  const currentInventory = inventory || inventoryDistribution(distDir, { label: 'current public HTML' });
  const currentPaths = currentInventory.publicHtmlPaths;
  const merged = await mergePageHistory({ env, siteId, currentPaths, fetchImpl, timeoutMs, errorFactory });
  const missingPaths = computeMissingPaths(merged.historicalPaths, merged.currentPaths);
  const { writePaths, existingStubs } = validateMissingTargets(distDir, missingPaths);
  const budget = assertDeploymentFileBudget(currentInventory, writePaths, { reserveReceiptFile, maxFiles });
  const root = path.resolve(distDir);
  for (const relPath of writePaths) {
    const absolute = resolveInsideDist(root, relPath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    assertNotSymlink(path.dirname(absolute), 'stub parent');
    try {
      fs.writeFileSync(absolute, STUB_BYTES, { flag: 'wx' });
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      const existing = fs.readFileSync(absolute);
      if (!existing.equals(STUB_BYTES)) throw new Error(`missing historical path already contains a different page: ${relPath}`);
    }
  }
  const stubPaths = [...existingStubs, ...writePaths].sort(ordinalCompare);
  const stubRoutes = [...new Set(stubPaths.map((stubPath) => parseArtifact(stubPath, 'stub path').route))].sort(ordinalCompare);
  const result = {
    currentPaths: merged.currentPaths,
    historicalPaths: merged.historicalPaths,
    missingPaths,
    stubPaths,
    stubRoutes,
    fileCount: budget.fileCount,
    remainingFileCapacity: budget.remainingFileCapacity,
  };
  if (typeof log === 'function') {
    log(`page_history current=${result.currentPaths.length} historical=${result.historicalPaths.length} stubs=${result.stubRoutes.length} files=${result.fileCount} remaining=${result.remainingFileCapacity}`);
  }
  return result;
}

export async function seedHistory({
  env,
  siteId,
  folder,
  paths = null,
  fetchImpl = fetch,
  timeoutMs = 15000,
  errorFactory = (message) => new Error(message),
}) {
  assertSiteId(siteId);
  let inputPaths;
  if (typeof folder === 'string') {
    inputPaths = collectPublicHtmlPaths(folder, { label: 'seed deployment inventory' });
  } else if (Array.isArray(paths)) {
    inputPaths = normalizePageHistoryPaths(paths, 'seed deployment inventory');
  } else {
    throw new Error('seed deployment inventory is missing');
  }
  if (inputPaths.length === 0) throw new Error('seed deployment inventory contains no public HTML pages');
  assertNoRedirectedPaths(inputPaths);
  const serialized = JSON.stringify(inputPaths);
  assertHistoryByteLimit(serialized, 'seed deployment inventory');
  const result = await fetchD1QueryBounded({
    env,
    sql: PUBLIC_PAGE_HISTORY_SEED_SQL,
    params: [siteId, serialized],
    fetchImpl,
    timeoutMs,
    maxBytes: ORDINARY_D1_MAX_BYTES,
    label: 'D1 page history seed',
    errorFactory,
  });
  if (result.rows.length > 1) throw errorFactory('D1 page history seed returned multiple rows');
  if (result.rows.length === 1) {
    const stored = parseHistoryRow(result.rows[0], 'D1 page history seed', errorFactory);
    const storedSet = new Set(stored);
    for (const submitted of inputPaths) {
      if (!storedSet.has(submitted)) throw errorFactory(`D1 page history seed response is missing submitted path: ${submitted}`);
    }
    return { applied: true, preserved: false, paths: stored, submittedPaths: inputPaths };
  }
  const existing = await fetchD1QueryBounded({
    env,
    sql: PUBLIC_PAGE_HISTORY_READ_SQL,
    params: [siteId],
    fetchImpl,
    timeoutMs,
    maxBytes: ORDINARY_D1_MAX_BYTES,
    label: 'D1 page history',
    errorFactory,
  });
  if (existing.rows.length !== 1) throw errorFactory(`page history seed row is missing or duplicated; ${SITE_PAGE_HISTORY_SEED_NOTICE}`);
  const stored = parseHistoryRow(existing.rows[0], 'D1 page history', errorFactory);
  return { applied: false, preserved: true, paths: stored, submittedPaths: inputPaths };
}

const REDIRECTS_FILE = fileURLToPath(new URL('../public/_redirects', import.meta.url));

// Pages redirects a matching address even where a file exists, so a stub there could never be verified.
function assertNoRedirectedPaths(paths) {
  const rules = fs.readFileSync(REDIRECTS_FILE, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const source = line.split(/\s+/)[0];
      if (!source.startsWith('/')) throw new Error(`public/_redirects: unsupported rule source: ${source}`);
      const pattern = source
        .split(/(\*|:[A-Za-z]\w*)/)
        .map((part, index) => (index % 2 ? (part === '*' ? '.*' : '[^/]+') : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('');
      return new RegExp(`^${pattern}$`);
    });
  const redirected = paths.filter((entry) => {
    const { route } = parseArtifact(entry, 'seed deployment inventory');
    return rules.some((rule) => rule.test(route));
  });
  if (redirected.length > 0) {
    throw new Error(`seed deployment inventory holds ${redirected.length} path(s) that public/_redirects redirects; remove them before seeding: ${redirected.slice(0, 20).join(', ')}`);
  }
}

function parseSeedArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  if (command !== 'seed') throw new Error('usage: node scripts/public-page-history.mjs seed --site-id <id> --root <html-folder> [--apply]');
  const values = {};
  let apply = false;
  while (args.length > 0) {
    const token = args.shift();
    if (token === '--apply') {
      if (apply) throw new Error('duplicate argument: --apply');
      apply = true;
      continue;
    }
    if (!token.startsWith('--')) throw new Error('invalid argument syntax');
    const value = args.shift();
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${token}`);
    values[token.slice(2)] = value;
  }
  const allowed = new Set(['site-id', 'root']);
  for (const key of Object.keys(values)) if (!allowed.has(key)) throw new Error(`unknown argument: --${key}`);
  if (!values['site-id'] || !values.root) throw new Error('seed requires --site-id and --root');
  return { ...values, apply };
}

export async function runSeedCli(argv, { stdout = process.stdout, env = process.env, fetchImpl = fetch } = {}) {
  const values = parseSeedArgs(argv);
  assertSiteId(values['site-id']);
  const paths = collectPublicHtmlPaths(values.root, { label: 'seed deployment inventory' });
  if (paths.length === 0) throw new Error('seed deployment inventory contains no public HTML pages');
  assertNoRedirectedPaths(paths);
  const serialized = JSON.stringify(paths);
  assertHistoryByteLimit(serialized, 'seed deployment inventory');
  if (!values.apply) {
    const remaining = MAX_PAGE_HISTORY_PATHS - paths.length;
    stdout.write(`seed inventory valid paths=${paths.length} bytes=${Buffer.byteLength(serialized, 'utf8')} remaining=${remaining}\n`);
    return { applied: false, validated: true, paths, remainingFileCapacity: remaining };
  }
  const result = await seedHistory({ env, siteId: values['site-id'], paths, fetchImpl });
  const stored = new Set(result.paths);
  const missing = paths.filter((entry) => !stored.has(entry));
  if (missing.length > 0) {
    throw new Error(`seed not applied: the stored history is already populated and lacks ${missing.length} of ${paths.length} inventory paths`);
  }
  stdout.write(`${result.applied ? 'seed applied' : 'seed preserved'} paths=${result.paths.length}\n`);
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runSeedCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'seed failed'}\n`);
    process.exitCode = 1;
  });
}
