// A folder page is served with a trailing slash, so its canonical address must end with one.
// Run after a build; reads dist/.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const wrong = [];
let checked = 0;
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name === "index.html") {
      const tag = fs.readFileSync(file, "utf8").match(/<link\b[^>]*\brel=["']canonical["'][^>]*>/i);
      const href = tag && tag[0].match(/\bhref=["']([^"']*)["']/i);
      if (!href) continue;
      checked += 1;
      if (!new URL(href[1], "https://franchisee.id").pathname.endsWith("/")) wrong.push(path.relative("dist", file));
    }
  }
})("dist");

assert.ok(checked > 0, "no folder pages found: build first");
assert.deepEqual(wrong, [], "folder pages whose canonical address redirects");
console.log(`Folder canonicals passed for ${checked} pages.`);
