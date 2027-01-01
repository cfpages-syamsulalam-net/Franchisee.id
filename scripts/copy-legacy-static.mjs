#!/usr/bin/env node

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPublicLegacyFile } from "./static-export-policy.mjs";
import { addPhoneAccountLinks } from "../src/lib/phone-account-links.mjs";
import { FRAMED_PAGES, useSiteShell } from "../src/lib/site-shell.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = join(ROOT_DIR, "dist");
const CLERK_JS_SOURCE_DIR = join(ROOT_DIR, "node_modules", "@clerk", "clerk-js", "dist");
const CLERK_JS_TARGET_DIR = join(DIST_DIR, "clerk");

const SKIP_TOP_LEVEL = new Set([
  ".agents",
  ".astro",
  ".context",
  ".git",
  ".github",
  ".grok",
  "abjad",
  "anak-balita",
  "bisnis-jasa",
  "category",
  "direktori-franchise",
  "fnb",
  "furnitur-konstruksi-properti",
  "hiburan-hobi",
  "jasa-layanan",
  "kategori",
  "kesehatan-kecantikan",
  "komputer-teknologi",
  "lainnya",
  "laundry-jasa-kebersihan",
  "makanan-minuman",
  "makanan-minuman-fb",
  "otomotif",
  "pendidikan-kursus-pelatihan",
  "penginapan-agen-travel",
  "perhotelan-travel",
  "populer",
  "properti-furniture",
  "csv",
  "dist",
  "docs",
  "functions",
  "migrations",
  "node_modules",
  "peluang-usaha",
  "progress",
  "public",
  "rekomendasi",
  "retail-minimarket",
  "scripts",
  "src",
  "templates",
  "teknologi-digital",
]);

const CANONICAL_ROUTE_MAP = new Map([
  ["/direktori-franchise", "/peluang-usaha"],
  ["/rekomendasi", "/peluang-usaha?sort=rekomendasi"],
  ["/populer", "/peluang-usaha?sort=populer"],
  ["/abjad", "/peluang-usaha?sort=abjad"],
  ["/kategori", "/peluang-usaha/kategori/"],
  ["/category", "/peluang-usaha/kategori/"],
  ["/anak-balita", "/peluang-usaha/kategori/anak-balita"],
  ["/bisnis-jasa", "/peluang-usaha/kategori/bisnis-jasa"],
  ["/fnb", "/peluang-usaha/kategori/makanan-minuman"],
  ["/furnitur-konstruksi-properti", "/peluang-usaha/kategori/furnitur-konstruksi-properti"],
  ["/hiburan-hobi", "/peluang-usaha/kategori/hiburan-hobi"],
  ["/jasa-layanan", "/peluang-usaha/kategori/jasa-layanan"],
  ["/kesehatan-kecantikan", "/peluang-usaha/kategori/kesehatan-kecantikan"],
  ["/komputer-teknologi", "/peluang-usaha/kategori/komputer-teknologi"],
  ["/lainnya", "/peluang-usaha/kategori/lainnya"],
  ["/laundry-jasa-kebersihan", "/peluang-usaha/kategori/laundry-jasa-kebersihan"],
  ["/makanan-minuman", "/peluang-usaha/kategori/makanan-minuman"],
  ["/makanan-minuman-fb", "/peluang-usaha/kategori/makanan-minuman"],
  ["/otomotif", "/peluang-usaha/kategori/otomotif"],
  ["/pendidikan-kursus-pelatihan", "/peluang-usaha/kategori/pendidikan-kursus-pelatihan"],
  ["/penginapan-agen-travel", "/peluang-usaha/kategori/penginapan-agen-travel"],
  ["/perhotelan-travel", "/peluang-usaha/kategori/penginapan-agen-travel"],
  ["/properti-furniture", "/peluang-usaha/kategori/furnitur-konstruksi-properti"],
  ["/retail-minimarket", "/peluang-usaha/kategori/retail-minimarket"],
  ["/teknologi-digital", "/peluang-usaha/kategori/komputer-teknologi"],
]);

const DIRECTORY_COUNTS = readDirectoryCounts();

const ROOT_FILE_NAMES = new Set(["robots.txt", "main-sitemap.xsl"]);
const ROOT_FILE_EXTENSIONS = new Set([".html", ".xml", ".xsl"]);

const LEGAL_FOOTER_LINKS = `<div class="fr-legal-footer-links" style="background:#050505;border-top:4px solid #ffc03d;margin:0;padding:18px 20px;text-align:center;color:#ffffff;font-size:14px;">
  <a href="/privacy-policy" style="color:#ffffff;text-decoration:none;font-weight:700;">Privacy Policy</a>
  <span aria-hidden="true" style="display:inline-block;margin:0 10px;color:#ffc03d;">|</span>
  <a href="/terms-of-service" style="color:#ffffff;text-decoration:none;font-weight:700;">Terms of Service</a>
</div>`;

const stats = {
  directories: 0,
  filesCopied: 0,
  filesSkipped: 0,
};

if (!existsSync(DIST_DIR)) {
  throw new Error("dist does not exist. Run Astro build before copying legacy static files.");
}

for (const entry of readdirSync(ROOT_DIR, { withFileTypes: true })) {
  const name = entry.name;
  if (name.startsWith(".")) continue;

  const sourcePath = join(ROOT_DIR, name);
  const targetPath = join(DIST_DIR, name);

  if (entry.isDirectory()) {
    if (SKIP_TOP_LEVEL.has(name)) continue;
    copyDirectoryNoOverwrite(sourcePath, targetPath);
    continue;
  }

  if (entry.isFile() && shouldCopyRootFile(name)) {
    copyFileNoOverwrite(sourcePath, targetPath);
  }
}

if (existsSync(CLERK_JS_SOURCE_DIR)) {
  copyDirectoryOverwrite(CLERK_JS_SOURCE_DIR, CLERK_JS_TARGET_DIR);
}

framePages();
bakeSignInKey();

console.log("Legacy static copy:");
console.log(`- directories_scanned=${stats.directories}`);
console.log(`- files_copied=${stats.filesCopied}`);
console.log(`- files_skipped=${stats.filesSkipped}`);
console.log(`- sign_in_key=${stats.signInKey ? "built in" : "asked at run time"}`);
console.log(`- clerk_assets=${existsSync(CLERK_JS_TARGET_DIR) ? "copied" : "missing"}`);
console.log("- skipped_routes=peluang-usaha,category,kategori,rekomendasi,populer,abjad,direktori-franchise,category-aliases");

function preparePage(html) {
  return addPhoneAccountLinks(applyBrandName(applyDirectoryCounts(addLegacyLegalFooterLinks(sanitizeLegacyWordPressRuntime(rewriteLegacyHtmlLinks(html))))));
}

// Pages written on their own get the same top bar and footer as the rest of the site.
// Only a publishable key is ever written: it is the public half that every visitor's browser receives.
function bakeSignInKey() {
  const key = (process.env.PUBLIC_CLERK_PUBLISHABLE_KEY || "").trim();
  if (!/^pk_(live|test)_[A-Za-z0-9+/=_$-]+$/.test(key)) return;
  const path = join(DIST_DIR, "js", "auth-clerk-core.js");
  const source = readFileSync(path, "utf8");
  const empty = 'const PUBLIC_CLERK_PUBLISHABLE_KEY = "";';
  if (!source.includes(empty)) throw new Error("The sign-in script has no place for the public key.");
  writeFileSync(path, source.replace(empty, () => `const PUBLIC_CLERK_PUBLISHABLE_KEY = ${JSON.stringify(key)};`));
  stats.signInKey = true;
}

function framePages() {
  const template = readFileSync(join(ROOT_DIR, "templates", "peluang-usaha-tpl.html"), "utf8");
  const frame = preparePage(template);
  for (const name of FRAMED_PAGES) {
    const path = join(DIST_DIR, name);
    if (!existsSync(path)) {
      // A full site build (it has Astro's _astro folder) must contain every framed page. A copy step
      // run on its own, as the tests do, has only some of them.
      if (existsSync(join(DIST_DIR, "_astro"))) throw new Error(`framed page missing from the build: ${name}`);
      continue;
    }
    const page = readFileSync(path, "utf8");
    if (!page.includes("fr-framed")) writeFileSync(path, useSiteShell(page, frame));
  }
}

// Counts shown on the static pages come from the same snapshot the directory is built from.
function readDirectoryCounts() {
  const path = join(ROOT_DIR, "json", "d1-franchise-static-data.json");
  if (!existsSync(path)) return null;
  const rows = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(rows)) return null;
  return { brand: rows.length, category: new Set(rows.map((row) => row.category).filter(Boolean)).size };
}

function applyDirectoryCounts(html) {
  if (!DIRECTORY_COUNTS) return html;
  return html.replace(/(<span data-fr-count="(brand|category)">)\d+(<\/span>)/g, (_match, open, key, close) => `${open}${DIRECTORY_COUNTS[key]}${close}`);
}

// The old site used another name. Capital F only, so file addresses in lower case stay as they are.
function applyBrandName(html) {
  // %20 covers the name inside encoded share links.
  return html.replace(/(\b|%20)Franchise\.id\b/g, "$1Franchisee.id");
}

function shouldCopyRootFile(fileName) {
  if (ROOT_FILE_NAMES.has(fileName)) return true;
  return ROOT_FILE_EXTENSIONS.has(fileName.slice(fileName.lastIndexOf(".")).toLowerCase());
}

function copyDirectoryNoOverwrite(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  stats.directories += 1;

  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);

    if (entry.isDirectory()) {
      copyDirectoryNoOverwrite(sourcePath, targetPath);
      continue;
    }

    if (entry.isFile()) {
      copyFileNoOverwrite(sourcePath, targetPath);
    }
  }
}

function copyFileNoOverwrite(sourcePath, targetPath) {
  if (!isPublicLegacyFile(relative(ROOT_DIR, sourcePath))) {
    // Remove an exact formerly exported file when copy runs on an existing dist.
    if (existsSync(targetPath) && statSync(targetPath).isFile()) unlinkSync(targetPath);
    stats.filesSkipped += 1;
    return;
  }
  if (existsSync(targetPath)) {
    stats.filesSkipped += 1;
    return;
  }

  const sourceStats = statSync(sourcePath);
  if (!sourceStats.isFile()) return;

  mkdirSync(dirname(targetPath), { recursive: true });
  if (sourcePath.toLowerCase().endsWith(".html")) {
    writeFileSync(targetPath, preparePage(readFileSync(sourcePath, "utf8")));
  } else {
    copyFileSync(sourcePath, targetPath);
  }
  stats.filesCopied += 1;
}

function copyDirectoryOverwrite(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });

  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);

    if (entry.isDirectory()) {
      copyDirectoryOverwrite(sourcePath, targetPath);
      continue;
    }

    if (entry.isFile()) {
      mkdirSync(dirname(targetPath), { recursive: true });
      copyFileSync(sourcePath, targetPath);
    }
  }
}

function rewriteLegacyHtmlLinks(html) {
  return html.replace(/\bhref=(["'])(\/[^"'#?]*)(\/)?(\?[^"']*)?(#[^"']*)?\1/g, (match, quote, path, slash, query = "", hash = "") => {
    const normalizedPath = normalizePath(path, slash);
    const mapped = mapCanonicalHref(normalizedPath);
    if (!mapped) return match;
    return `href=${quote}${mapped}${hash}${quote}`;
  });
}

function sanitizeLegacyWordPressRuntime(html) {
  if (!html.includes('href="/css/legacy-shell.css"')) {
    html = html.replace("</head>", '<link rel="stylesheet" href="/css/legacy-shell.css">\n</head>');
  }
  return html
    .replace(/<script\b[^>]*>\s*window\._wpemojiSettings[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\bsrc=(["'])[^"']*wp-emoji-release\.min\.js[^"']*\1[^>]*>\s*<\/script>/gi, "")
    .replace(/<script\b[^>]*\bid=(["'])latepoint-main-front-js-extra\1[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\bsrc=(["'])[^"']*latepoint\/public\/javascripts\/(?:vendor-front|front)\.js[^"']*\1[^>]*>\s*<\/script>/gi, "")
    .replace(/<script\b[^>]*\bid=(["'])analyticswp-js-extra\1[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\bsrc=(["'])[^"']*analyticswp\.min\.js[^"']*\1[^>]*>\s*<\/script>/gi, "")
    .replace(/\\?\/wp-admin\\?\/admin-ajax\.php/g, "");
}

function addLegacyLegalFooterLinks(html) {
  if (html.includes("/privacy-policy") || html.includes("/terms-of-service")) return html;
  if (!/<\/footer>/i.test(html)) return html;

  return html.replace(/<\/footer>/i, `${LEGAL_FOOTER_LINKS}\n</footer>`);
}

function normalizePath(path, slash = "") {
  const normalized = `${path}${slash || ""}`.replace(/\/+$/, "");
  return normalized || "/";
}

function mapCanonicalHref(path) {
  if (CANONICAL_ROUTE_MAP.has(path)) return CANONICAL_ROUTE_MAP.get(path);

  const categoryMatch = path.match(/^\/(?:kategori|category)\/([^/]+)$/);
  if (categoryMatch) {
    const aliases = new Map([
      ["fnb", "makanan-minuman"],
      ["makanan-minuman-fb", "makanan-minuman"],
      ["perhotelan-travel", "penginapan-agen-travel"],
      ["properti-furniture", "furnitur-konstruksi-properti"],
      ["teknologi-digital", "komputer-teknologi"],
    ]);
    const slug = aliases.get(categoryMatch[1]) || categoryMatch[1];
    return `/peluang-usaha/kategori/${encodeURIComponent(slug)}`;
  }

  return "";
}
