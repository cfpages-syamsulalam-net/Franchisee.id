// Fails the build when a server address in functions/ has no declared limit.
// A new address is listed in REQUEST_LIMITS (functions/_request-limits.js), goes through the sign-in
// check, or is named below with the reason it needs neither.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const functions = join(root, "functions");
// Read as text: the server modules are not loadable by plain Node in this repository.
const table = readFileSync(join(functions, "_request-limits.js"), "utf8").match(/export const REQUEST_LIMITS = \{([\s\S]*?)\n\};/)?.[1] || "";
const REQUEST_LIMITS = new Set([...table.matchAll(/^\s*"([a-z-]+)":/gm)].map((match) => match[1]));

const EXEMPT = {
  "clerk-webhook.js": "accepts only messages signed by the sign-in service",
  "ocr-worker.js": "accepts only the scheduled job's key",
  "premium-email-worker.js": "accepts only the scheduled job's key",
  "google-contacts-callback.js": "accepts only a return that an admin started",
  "peluang-usaha/index.js": "redirects old addresses; no database",
};
const SIGN_IN = /\b(requireD1User|requireD1UserFast|syncD1User)\(/;

function routes(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith("_")) return [];
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return routes(path);
    return /\.(js|mjs|ts)$/.test(entry.name) ? [path] : [];
  });
}

const problems = [];
const named = new Set();
const all = routes(functions);
for (const path of all) {
  const name = relative(functions, path).split(sep).join("/");
  const source = readFileSync(path, "utf8");
  const limited = [...source.matchAll(/limitRequest\(request, env, "([a-z-]+)"\)/g)].map((match) => match[1]);
  for (const limit of limited) {
    named.add(limit);
    if (!REQUEST_LIMITS.has(limit)) problems.push(`${name} uses an undeclared limit "${limit}"`);
  }
  if (!limited.length && !SIGN_IN.test(source) && !EXEMPT[name]) problems.push(`${name} has no request limit`);
  if (/\.formData\(\)|parseReceiptUpload\(/.test(source) && !/uploadCapReached\(request, env, actor\)|requiredRole: "admin"/.test(source)) {
    problems.push(`${name} takes a file without the upload limit`);
  }
}
for (const limit of REQUEST_LIMITS) {
  if (limit !== "signed-in" && limit !== "upload" && !named.has(limit)) problems.push(`the limit "${limit}" is declared but no address uses it`);
}
for (const name of Object.keys(EXEMPT)) {
  if (!all.some((path) => relative(functions, path).split(sep).join("/") === name)) problems.push(`${name} is exempt but does not exist`);
}
if (!/accountCapReached\(request, env, payload\.sub\)/.test(readFileSync(join(functions, "_clerk-auth.js"), "utf8"))) {
  problems.push("the sign-in check no longer applies the account limit");
}

if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  process.exit(1);
}
console.log(`Request limits: ${all.length} server addresses covered.`);
