// Runs first in the site build. A failed build keeps the previous deployment live, so a dummy value
// copied from a review folder can never replace a real setting on the site.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", ".github", "node_modules", "dist", "scripts", ".astro", ".context"]);
const TEXT = /\.(js|mjs|cjs|ts|astro|html|css|json|toml)$/i;
const MARKERS = [
  new RegExp(["placeholder", "review"].join("_"), "i"),
  /\b(pk|sk)_(placeholder|dummy|review|removed)/i,
  /data-[a-z-]*token="removed"/i,
  /REDACTED_(FOR|BY)_REVIEW/,
];

const found = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = statSync(file);
    if (stat.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(file);
      continue;
    }
    if (!TEXT.test(name) || name.includes(".example.") || stat.size > 5_000_000) continue;
    const text = readFileSync(file, "utf8");
    if (MARKERS.some((marker) => marker.test(text))) found.push(path.relative(root, file));
    if (name === "wrangler.toml") {
      for (const [, id] of text.matchAll(/^database_id\s*=\s*"([^"]*)"/gm)) {
        if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) || /^0{8}-/.test(id)) found.push(`${name}: database_id`);
      }
    }
  }
}
walk(root);

if (found.length) {
  console.error("Dummy values found. This build is stopped:\n  " + found.join("\n  "));
  process.exit(1);
}
console.log("no review dummy values in site files");
