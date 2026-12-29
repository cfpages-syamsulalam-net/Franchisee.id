import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { D1FranchiseRowSchema } from "../src/lib/shared-schemas";
import {
  getCapitalRouteEntries,
  getCategoryRouteEntries,
  getCityRouteEntries,
  renderCapitalIndexPage,
  renderCapitalLandingPage,
  renderCategoryIndexPage,
  renderCategoryLandingPage,
  renderCityIndexPage,
  renderCityLandingPage,
  renderDetailPage,
  renderListingPage,
} from "../src/lib/franchise-static";
import { listingProjectionDigest } from "../src/lib/listing-build-projection.mjs";
import { compareFranchises } from "./d1-page-renderer";
import { validateRowsForBuild } from "./d1-build-core";
import { artifactForRoute, parseArtifact } from "./page-address.mjs";

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertNoSymlinkSegments(targetPath: string) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new Error("path is invalid");
  }
  if (targetPath.split(/[\\/]/).includes("..")) {
    throw new Error(`path must not contain traversal segments: ${targetPath}`);
  }
  const resolved = path.resolve(targetPath);
  const parts = resolved.split(path.sep);
  let current = parts[0] + path.sep;
  for (let i = 1; i < parts.length; i += 1) {
    if (!parts[i]) continue;
    current = path.join(current, parts[i]);
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`path crosses a symlink or junction: ${resolved}`);
      }
    }
  }
  return resolved;
}

const ALLOWED_FLAGS = new Set(["export-file", "out-dir"]);

function parseArgs(argv: string[]) {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error("invalid argument syntax");
    const name = token.slice(2);
    if (!ALLOWED_FLAGS.has(name)) throw new Error(`unknown argument: ${token}`);
    if (Object.prototype.hasOwnProperty.call(values, name)) throw new Error(`duplicate argument: ${token}`);
    const next = argv[i + 1];
    if (next === undefined || next === "" || next.startsWith("--")) throw new Error(`missing value for ${token}`);
    values[name] = next;
    i += 1;
  }
  if (!values["export-file"] || !values["out-dir"]) {
    throw new Error("usage: render-expected-distribution.ts --export-file <path> --out-dir <path>");
  }
  return {
    exportFile: values["export-file"],
    outDir: values["out-dir"],
  };
}

function main() {
  const { exportFile, outDir } = parseArgs(process.argv.slice(2));
  const resolvedExport = assertNoSymlinkSegments(exportFile);
  const resolvedOut = assertNoSymlinkSegments(outDir);
  if (!fs.existsSync(resolvedExport)) throw new Error("staged export file is missing");
  const stat = fs.lstatSync(resolvedExport);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("staged export file is invalid");
  if (stat.size > 50 * 1024 * 1024) throw new Error("staged export file exceeds size limit");

  const parsed = JSON.parse(fs.readFileSync(resolvedExport, "utf8"));
  const rows = z.array(D1FranchiseRowSchema).parse(parsed);
  validateRowsForBuild(rows, "expected render export");
  const sorted = [...rows].sort(compareFranchises);

  fs.mkdirSync(resolvedOut, { recursive: true, mode: 0o700 });
  const directoryHtml = renderListingPage(sorted);
  const directoryBytes = Buffer.from(directoryHtml, "utf8");
  const directoryOut = path.join(resolvedOut, "peluang-usaha", "index.html");
  fs.mkdirSync(path.dirname(directoryOut), { recursive: true, mode: 0o700 });
  fs.writeFileSync(directoryOut, directoryBytes, { mode: 0o600 });

  const routes: Array<Record<string, unknown>> = [
    {
      route: "/peluang-usaha/",
      artifact: "peluang-usaha/index.html",
      kind: "directory",
      sha256: sha256Hex(directoryBytes),
      size: directoryBytes.length,
    },
  ];
  const addPageRoute = (route: string, artifact: string, html: string, kind: string) => {
    const address = parseArtifact(artifact);
    if (address.route !== route || address.kind !== kind) throw new Error(`expected distribution address mismatch for ${artifact}`);
    const bytes = Buffer.from(html, "utf8");
    const outPath = path.join(resolvedOut, ...artifact.split("/"));
    fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(outPath, bytes, { mode: 0o600 });
    routes.push({ route, artifact, kind, sha256: sha256Hex(bytes), size: bytes.length });
  };
  for (const [route, html, kind] of [
    ["/peluang-usaha/kategori/", renderCategoryIndexPage(sorted), "category-index"],
    ["/peluang-usaha/kota/", renderCityIndexPage(sorted), "city-index"],
    ["/peluang-usaha/modal/", renderCapitalIndexPage(sorted), "capital-index"],
  ] as const) {
    addPageRoute(route, artifactForRoute(route), html, kind);
  }
  for (const entry of getCategoryRouteEntries(sorted)) {
    addPageRoute(entry.canonicalPath, artifactForRoute(entry.canonicalPath), renderCategoryLandingPage(entry, sorted), "category");
  }
  for (const entry of getCityRouteEntries(sorted)) {
    addPageRoute(entry.canonicalPath, artifactForRoute(entry.canonicalPath), renderCityLandingPage(entry, sorted), "city");
  }
  for (const entry of getCapitalRouteEntries(sorted)) {
    addPageRoute(entry.canonicalPath, artifactForRoute(entry.canonicalPath), renderCapitalLandingPage(entry, sorted), "capital");
  }
  const digestPairs: Array<{ id: string; slug: string; digest: string }> = [];
  for (const row of sorted) {
    const html = renderDetailPage(row);
    const bytes = Buffer.from(html, "utf8");
    const route = `/peluang-usaha/${row.slug}`;
    const artifact = artifactForRoute(route);
    const address = parseArtifact(artifact);
    if (address.route !== route || address.kind !== "detail") throw new Error(`expected distribution address mismatch for ${artifact}`);
    const outPath = path.join(resolvedOut, ...artifact.split("/"));
    fs.writeFileSync(outPath, bytes, { mode: 0o600 });
    const contentDigest = listingProjectionDigest(row);
    digestPairs.push({ id: row.id, slug: row.slug, digest: contentDigest });
    routes.push({
      route,
      artifact,
      kind: "detail",
      id: row.id,
      slug: row.slug,
      content_digest: contentDigest,
      sha256: sha256Hex(bytes),
      size: bytes.length,
    });
  }
  digestPairs.sort((a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id));
  const manifest = {
    schema_version: 1,
    export_digest: sha256Hex(JSON.stringify(digestPairs)),
    row_count: sorted.length,
    routes,
  };
  const manifestPath = path.join(resolvedOut, "expected-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`${JSON.stringify({ ok: true, row_count: sorted.length, routes: routes.length, manifest: manifestPath })}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
