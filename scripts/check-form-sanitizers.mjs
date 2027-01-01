/**
 * No form without the sanitizer (owner rule, 2026-12-30). Fails when
 *  1. a typed field in any form has no name, or its name has no rule in js/form-rules.js;
 *  2. a built page with a form does not load js/form-sanitizer.js (after `pnpm run build`);
 *  3. a server endpoint reads submitted text without functions/_sanitize.js.
 * Run: node scripts/check-form-sanitizers.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const walk = (dir, ext, out = []) => {
  if (!fs.existsSync(path.join(ROOT, dir))) return out;
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(file, ext, out);
    else if (ext.test(entry.name)) out.push(file);
  }
  return out;
};
// package.json is CommonJS for Node, so the browser module is loaded from its text.
const { hasRule } = await import("data:text/javascript;base64," + Buffer.from(read("js/form-rules.js")).toString("base64"));
const problems = [];

// 1. every typed field is named and has a rule
const SOURCES = [...walk("js", /\.js$/), ...walk("src", /\.(astro|ts|mjs)$/), "daftar/index.html", "index.html",
  "login/index.html", "templates/peluang-usaha-tpl.html"].filter((file) => fs.existsSync(path.join(ROOT, file)));
const NOT_TYPED = /^(hidden|submit|button|radio|checkbox|file|date)$/;
const TAG = /<(input|textarea|select)\b((?:\$\{[^}]*\}|\{[^}]*\}|"[^"]*"|'[^']*'|[^>"'{}])*)>/g;
// Controls that only filter or pick on screen and never send typed text.
const PICKERS = /data-(franchise-select|compare-select|lead-status|publication-status|outreach-[a-z-]+|bp-[a-z-]+|progressive-trigger|support-extra)\b|id="claim-brand-search"|id="profile-password-view"/;
let fields = 0;
for (const file of SOURCES) {
  const text = read(file);
  for (const [, tag, attrs] of text.matchAll(TAG)) {
    const type = /\btype=["']([a-z-]+)/.exec(attrs)?.[1] || tag;
    if (NOT_TYPED.test(type) || PICKERS.test(attrs)) continue;
    fields += 1;
    const name = /\bname="([^"]*)"/.exec(attrs)?.[1];
    if (!name) problems.push(`${file}: a ${type} field has no name, so no rule can apply: <${tag}${attrs.slice(0, 80)}>`);
    else if (!name.includes("${") && !hasRule(name)) problems.push(`${file}: field "${name}" has no rule in js/form-rules.js`);
  }
  // fields drawn by the profile helpers
  for (const [, name] of text.matchAll(/\b(?:field|textarea|readonlyIdentity)\(\s*"[^"]*",\s*"([a-z_]+)"/g)) {
    fields += 1;
    if (!hasRule(name)) problems.push(`${file}: field "${name}" has no rule in js/form-rules.js`);
  }
}

// 2. built pages load the sanitizer
let pages = 0;
for (const file of walk("dist", /\.html$/)) {
  const html = read(file);
  if (!/<(form|input|textarea)\b/i.test(html)) continue;
  pages += 1;
  if (!html.includes("/js/form-sanitizer.js")) problems.push(`${file}: has a form but does not load /js/form-sanitizer.js`);
}

// 3. endpoints clean what they are sent
const EXEMPT = {
  "functions/dashboard-data.js": "staff actions with their own schema; carries OCR text that must not be rewritten",
  "functions/auth-sync.js": "role choice from a fixed list", "functions/user-role.js": "role choice from a fixed list",
  "functions/sync-clerk-metadata.js": "identifiers only", "functions/ocr-worker.js": "internal job runner",
  "functions/premium-email-worker.js": "internal job runner", "functions/premium-event.js": "click counting, fixed values",
  "functions/product-event.js": "click counting, fixed values", "functions/payment-method-upload.js": "staff image upload",
  "functions/profile-upload.js": "file upload; its two values are checked against fixed lists",
  "functions/clerk-webhook.js": "signed message from the sign-in provider",
  "functions/_brand-proof-preparation.js": "reply of the signed checker job: strict schema, sealed by a receipt that rewriting would break", "functions/_strict-json.js": "the parser itself",
};
for (const file of walk("functions", /\.js$/)) {
  const text = read(file);
  if (!/request\.(json|text|formData)\(\)|parseStrictJsonObject\(/.test(text)) continue;
  if (EXEMPT[file] || text.includes("sanitizeBody(")) continue;
  problems.push(`${file}: reads submitted input without sanitizeBody() from functions/_sanitize.js`);
}

if (problems.length) {
  console.error("Form sanitizer check FAILED:\n  " + problems.join("\n  "));
  process.exit(1);
}
console.log(`Form sanitizer check passed: ${fields} fields have rules, ${pages} built pages with forms load it.`);
