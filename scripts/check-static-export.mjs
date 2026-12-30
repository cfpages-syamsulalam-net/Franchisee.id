import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isPublicLegacyFile } from "./static-export-policy.mjs";
import { FRAMED_PAGES } from "../src/lib/site-shell.mjs";

for (const path of ["json/d1-franchise-static-data.json", "json/d1-generated-pages-manifest.json", "json/site-page-history.json", ".publish-export-stage/public-export.json", "json/public-export.json", "json/future-private.json", "css/.env", "js/notes.md", "wp-content/config.php"]) {
  assert.equal(isPublicLegacyFile(path), false, path);
}
for (const path of ["json/unclaimed-brands.json", "json/country-metadata.json", "json/data-kota-id.json", "css/legacy-shell.css", "js/auth-clerk.js"]) {
  assert.equal(isPublicLegacyFile(path), true, path);
}

const root = mkdtempSync(join(tmpdir(), "franchisee-export-check-"));
try {
  for (const dir of ["scripts", "json", "dist/json", "css"]) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ["copy-legacy-static.mjs", "static-export-policy.mjs"]) copyFileSync(new URL(name, import.meta.url), join(root, "scripts", name));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  copyFileSync(new URL("../src/lib/phone-account-links.mjs", import.meta.url), join(root, "src/lib/phone-account-links.mjs"));
  copyFileSync(new URL("../src/lib/site-shell.mjs", import.meta.url), join(root, "src/lib/site-shell.mjs"));
  mkdirSync(join(root, "templates"), { recursive: true });
  writeFileSync(join(root, "templates/peluang-usaha-tpl.html"), '<html><head><title>Frame</title></head><body class="frame"><header id="masthead">top</header><div>listing</div><footer id="colophon">end</footer></body></html>');
  for (const name of FRAMED_PAGES) {
    mkdirSync(join(root, "dist", name, ".."), { recursive: true });
    writeFileSync(join(root, "dist", name), '<html><head><title>Own</title></head><body class="own"><header>old bar</header><main>content</main></body></html>');
  }
  writeFileSync(join(root, "index.html"), '<html><head></head><body><nav><ul id="menu-1-66d02b6"><li><a href="/">Home</a><ul class="sub-menu"><li></li></ul></li></ul></nav><footer></footer></body></html>');
  writeFileSync(join(root, "json/d1-franchise-static-data.json"), '{"private":"fixture"}');
  writeFileSync(join(root, "dist/json/d1-franchise-static-data.json"), '{"stale":"fixture"}');
  writeFileSync(join(root, "json/site-page-history.json"), '{"private":"history"}');
  writeFileSync(join(root, "json/public-export.json"), '[]');
  mkdirSync(join(root, ".publish-export-stage"), { recursive: true });
  writeFileSync(join(root, ".publish-export-stage/public-export.json"), '[]');
  writeFileSync(join(root, "json/unclaimed-brands.json"), '[]');
  writeFileSync(join(root, "css/.env"), 'PRIVATE=fixture');
  const run = spawnSync(process.execPath, [join(root, "scripts/copy-legacy-static.mjs")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(join(root, "dist/json/d1-franchise-static-data.json")), false);
  assert.equal(existsSync(join(root, "dist/json/site-page-history.json")), false);
  assert.equal(existsSync(join(root, "dist/json/public-export.json")), false);
  assert.equal(existsSync(join(root, "dist/.publish-export-stage/public-export.json")), false);
  assert.equal(existsSync(join(root, "dist/css/.env")), false);
  assert.equal(readFileSync(join(root, "dist/json/unclaimed-brands.json"), "utf8"), '[]');
  assert.match(readFileSync(join(root, "dist/index.html"), "utf8"), /href="\/css\/legacy-shell\.css\?v=[0-9a-f]{8}"/);
  const home = readFileSync(join(root, "dist/index.html"), "utf8");
  assert.match(home, /<\/ul><\/li><li[^>]*fr-phone-account[^>]*><a href="\/login"[^>]*>.*Masuk<\/a><\/li><li[^>]*fr-phone-account[^>]*><a href="\/login\/\?mode=register"[^>]*>.*Daftar<\/a><\/li><\/ul>\s*<\/nav>/, "the phone menu carries the sign-in links, after its last item");
  for (const name of FRAMED_PAGES) {
    const framed = readFileSync(join(root, "dist", name), "utf8");
    assert.match(framed, /<body class="fr-framed own frame">/, name);
    assert.match(framed, /id="masthead"[\s\S]*<main>content<\/main>[\s\S]*id="colophon"/, name);
    assert.match(framed, /<title>Own<\/title>/, name);
    assert.doesNotMatch(framed, /<title>Frame<\/title>|old bar|listing/, name);
  }
  console.log("Static export privacy and legacy shell checks passed.");
} finally {
  // root is the exact directory returned by mkdtempSync, never a supplied path.
  rmSync(root, { recursive: true, force: true });
}
