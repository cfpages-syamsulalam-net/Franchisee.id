import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(__dirname, "..");
const TSC = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
const DEADLINE_MS = 120000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;

const BASELINE_FILES = [
  "scripts/check-auth-status.ts",
  "scripts/check-brand-match.ts",
  "scripts/check-dashboard-high-volume.ts",
  "scripts/check-event-order-ties.ts",
  "scripts/check-google-contacts.ts",
  "scripts/check-owner-edit-review.ts",
  "scripts/check-profile-boundaries.ts",
  "scripts/check-step-navigation.ts",
];

const BASELINE_EXPECTED = [
  "scripts/check-auth-status.ts|TS1470|The 'import.meta' meta-property is not allowed in files which will build into CommonJS output.",
  "scripts/check-auth-status.ts|TS7016|Could not find a declaration file for module '../functions/_clerk-auth.js'. './functions/_clerk-auth.js' implicitly has an 'any' type.",
  "scripts/check-auth-status.ts|TS1470|The 'import.meta' meta-property is not allowed in files which will build into CommonJS output.",
  "scripts/check-auth-status.ts|TS2749|'DatabaseSync' refers to a value, but is being used as a type here. Did you mean 'typeof DatabaseSync'?",
  "scripts/check-auth-status.ts|TS2339|Property 'length' does not exist on type 'never'.",
  "scripts/check-auth-status.ts|TS2339|Property 'includes' does not exist on type 'never'.",
  "scripts/check-auth-status.ts|TS18047|'captured' is possibly 'null'.",
  "scripts/check-auth-status.ts|TS7006|Parameter 'statement' implicitly has an 'any' type.",
  "scripts/check-auth-status.ts|TS18047|'captured' is possibly 'null'.",
  "scripts/check-auth-status.ts|TS7016|Could not find a declaration file for module './asset-cleanup-drain.mjs'. './scripts/asset-cleanup-drain.mjs' implicitly has an 'any' type.",
  "scripts/check-auth-status.ts|TS7016|Could not find a declaration file for module '../functions/_profile-schemas.js'. './functions/_profile-schemas.js' implicitly has an 'any' type.",
  "scripts/check-auth-status.ts|TS7016|Could not find a declaration file for module './render-signature.mjs'. './scripts/render-signature.mjs' implicitly has an 'any' type.",
  "scripts/check-auth-status.ts|TS7006|Parameter 'second' implicitly has an 'any' type.",
  "scripts/check-brand-match.ts|TS7016|Could not find a declaration file for module '../functions/brand-match.js'. './functions/brand-match.js' implicitly has an 'any' type.",
  "scripts/check-dashboard-high-volume.ts|TS7016|Could not find a declaration file for module '../functions/_dashboard-queries.js'. './functions/_dashboard-queries.js' implicitly has an 'any' type.",
  "scripts/check-event-order-ties.ts|TS7016|Could not find a declaration file for module '../functions/_clerk-auth.js'. './functions/_clerk-auth.js' implicitly has an 'any' type.",
  "scripts/check-google-contacts.ts|TS7016|Could not find a declaration file for module '../functions/_google-contacts.js'. './functions/_google-contacts.js' implicitly has an 'any' type.",
  "scripts/check-google-contacts.ts|TS7016|Could not find a declaration file for module '../functions/_google-contacts-oauth.js'. './functions/_google-contacts-oauth.js' implicitly has an 'any' type.",
  "scripts/check-google-contacts.ts|TS7016|Could not find a declaration file for module '../functions/_ocr-credential-crypto.js'. './functions/_ocr-credential-crypto.js' implicitly has an 'any' type.",
  "scripts/check-google-contacts.ts|TS7006|Parameter 'r' implicitly has an 'any' type.",
  "scripts/check-google-contacts.ts|TS7006|Parameter 'r' implicitly has an 'any' type.",
  "scripts/check-owner-edit-review.ts|TS7016|Could not find a declaration file for module '../functions/_profile-owner-review.js'. './functions/_profile-owner-review.js' implicitly has an 'any' type.",
  "scripts/check-profile-boundaries.ts|TS7016|Could not find a declaration file for module '../functions/_profile-read-model.js'. './functions/_profile-read-model.js' implicitly has an 'any' type.",
  "scripts/check-profile-boundaries.ts|TS7016|Could not find a declaration file for module '../functions/profile-data.js'. './functions/profile-data.js' implicitly has an 'any' type.",
  "scripts/check-step-navigation.ts|TS2554|Expected 1 arguments, but got 3.",
  "scripts/check-step-navigation.ts|TS2554|Expected 1 arguments, but got 2.",
  "scripts/check-step-navigation.ts|TS2554|Expected 1 arguments, but got 2.",
  "scripts/check-step-navigation.ts|TS2339|Property 'data' does not exist on type '{}'.",
  "scripts/check-step-navigation.ts|TS2339|Property 'data' does not exist on type '{}'.",
];

function normalizeCause(cause: string) {
  const rootPattern = ROOT.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return cause
    .replace(/\\\\/g, "/")
    .replace(/\\/g, "/")
    .replace(new RegExp(rootPattern + "/?", "gi"), "./")
    .replace(/\.\/\.\//g, "./");
}

function parseDiagnostics(output: string) {
  const diagnostics: Array<{ file: string; code: string; cause: string; key: string }> = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith(" ")) continue;
    const match = /^(.+?)\(\d+,\d+\): error (TS\d+): (.*)$/.exec(line);
    if (!match) throw new Error(`unexpected compiler output line: ${line.slice(0, 200)}`);
    const file = match[1].replace(/\\/g, "/");
    const code = match[2];
    const cause = normalizeCause(match[3]);
    diagnostics.push({ file, code, cause, key: `${file}|${code}|${cause}` });
  }
  return diagnostics;
}

function counts(values: string[]) {
  const map = new Map<string, number>();
  for (const value of values) map.set(value, (map.get(value) || 0) + 1);
  return map;
}

function main() {
  const result = spawnSync(process.execPath, [TSC, "--noEmit", "--pretty", "false"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: DEADLINE_MS,
    maxBuffer: OUTPUT_LIMIT,
    windowsHide: true,
  });
  if (result.error) throw new Error(`compiler could not run: ${result.error.message}`);
  if (result.signal) throw new Error(`compiler killed by signal ${result.signal}`);
  if (result.status !== 0 && result.status !== 1 && result.status !== 2) {
    throw new Error(`unexpected compiler exit code ${result.status}`);
  }
  if (result.status !== 0 && !(result.stdout || "").trim()) {
    throw new Error(`compiler exited ${result.status} without diagnostics`);
  }
  if ((result.stdout || "").length > OUTPUT_LIMIT || (result.stderr || "").length > OUTPUT_LIMIT) {
    throw new Error("compiler output exceeded the bounded limit");
  }
  if ((result.stderr || "").trim()) {
    throw new Error(`compiler wrote to stderr: ${(result.stderr || "").slice(0, 200)}`);
  }
  const diagnostics = parseDiagnostics(result.stdout || "");
  const scoped = diagnostics.filter((item) => !BASELINE_FILES.includes(item.file));
  assert.deepEqual(scoped.map((item) => item.file + ":" + item.code), [], "no diagnostics outside the comparison baseline");

  const actualCounts = counts(diagnostics.map((item) => item.key));
  const expectedCounts = counts(BASELINE_EXPECTED);
  const newKeys: string[] = [];
  for (const [key, count] of actualCounts) {
    const allowed = expectedCounts.get(key) || 0;
    if (count > allowed) newKeys.push(key);
  }
  assert.deepEqual(newKeys, [], "no new diagnostics beyond the F11 baseline");

  for (const [key, count] of expectedCounts) {
    assert.equal(actualCounts.get(key) || 0, count, `baseline diagnostic count changed for ${key}`);
  }
  assert.equal(diagnostics.length, BASELINE_EXPECTED.length, "diagnostic total matches the F11 baseline");
  console.log(`part 2a type check passed: 0 scoped diagnostics, 0 new errors, ${diagnostics.length} baseline diagnostics, full-project tsc exit code ${result.status}`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
